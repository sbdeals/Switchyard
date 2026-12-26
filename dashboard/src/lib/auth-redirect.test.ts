import { beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_doesMiddlewareMatch as runsFor } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import type { ReactElement, ReactNode } from "react";

import { config, proxy } from "../proxy";
import { OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE, signInHref } from "./action-call";
import { GET as expireSession } from "../app/api/session/expired/route";
import LoginPage from "../app/login/page";
import { LoginForm } from "../app/login/LoginForm";
import { loginAction, signupAction } from "../app/login/actions";

const mocks = vi.hoisted(() => ({
  getCookie: vi.fn(),
  setCookie: vi.fn(),
  openSession: vi.fn(),
  sealSession: vi.fn(() => "sealed-test-session"),
  signIn: vi.fn(async () => "test-session"),
  signUp: vi.fn(async () => undefined),
  redirect: vi.fn((path: string): never => { throw new Error(`Redirect: ${path}`); }),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: mocks.getCookie, set: mocks.setCookie }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/dokploy", () => ({
  signInToDokploy: mocks.signIn,
  signUpToDokploy: mocks.signUp,
}));
vi.mock("@/lib/session", () => ({
  SESSION_COOKIE: "switchyard_session",
  SESSION_MAX_AGE: 604800,
  openSession: mocks.openSession,
  sealSession: mocks.sealSession,
}));

const deepLink = "/?project=project-1&service=service-1&tab=logs";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openSession.mockReturnValue(null);
  mocks.getCookie.mockReturnValue(undefined);
});

describe("login request gate", () => {
  it("preserves the requested path and query in the login redirect", () => {
    const response = proxy(new NextRequest(`http://localhost:3067${deepLink}`));
    const location = new URL(response.headers.get("location")!);
    expect(response.status).toBe(307);
    expect(location.origin).toBe("http://localhost:3067");
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("next")).toBe(deepLink);
  });

  it.each([
    new NextRequest("http://localhost:3067/api/services"),
    new NextRequest("http://localhost:3067/", {
      method: "POST",
      headers: { "next-action": "test-action", origin: "http://localhost:3067" },
    }),
  ])("keeps unauthenticated APIs and server actions as 401 responses", async (request) => {
    const response = proxy(request);
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBeNull();
    if (request.headers.has("next-action")) {
      expect(response.headers.get("content-type")).toBe("text/plain");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe(SESSION_EXPIRED_MESSAGE);
    } else {
      expect(await response.json()).toEqual({ error: "Unauthorized. Sign in at /login." });
    }
  });

  it("allows login and authenticated page requests through", () => {
    for (const request of [
      new NextRequest(`http://localhost:3067/login?next=${encodeURIComponent(deepLink)}`),
      new NextRequest(`http://localhost:3067${deepLink}`, {
        headers: { cookie: "switchyard_session=test-session" },
      }),
    ]) {
      const response = proxy(request);
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.get("location")).toBeNull();
    }
  });
});

describe("requests that change something", () => {
  const send = (path: string, headers: Record<string, string>, method = "POST") =>
    proxy(new NextRequest(`http://192.168.1.5:3001${path}`, { method, headers: { host: "192.168.1.5:3001", ...headers } }));
  const signedIn = { cookie: "switchyard_session=test-session" };
  const elsewhere: [string, Record<string, string>][] = [
    ["a request without either origin signal", {}],
    ["a navigation without an origin", { "sec-fetch-site": "none" }],
    ["a foreign origin with no fetch initiator", { "sec-fetch-site": "none", origin: "https://other.test" }],
    ["a cross-site request with a matching origin", { "sec-fetch-site": "cross-site", origin: "http://192.168.1.5:3001" }],
    ["a same-site request without an origin", { "sec-fetch-site": "same-site" }],
    ["an opaque origin despite fetch metadata", { "sec-fetch-site": "same-origin", origin: "null" }],
    ["a non-HTTP scheme", { origin: "ftp://192.168.1.5:3001" }],
    ["an origin with a path", { origin: "http://192.168.1.5:3001/untrusted" }],
    ["plain HTTP on an HTTPS proxy", { origin: "http://dash.test", host: "dash.test", "x-forwarded-proto": "https" }],
    ["HTTPS on an HTTP proxy", { origin: "https://dash.test", host: "dash.test", "x-forwarded-proto": "http" }],
    ["a different public port", { origin: "https://dash.test", "x-forwarded-host": "dash.test:8443" }],
    ["a later forwarded host", { origin: "https://other.test", "x-forwarded-host": "dash.test, other.test" }],
    ["another website", { "sec-fetch-site": "cross-site", origin: "https://other.test" }],
    ["another port of this server", { "sec-fetch-site": "same-site", origin: "http://192.168.1.5:3000" }],
    ["another website over plain HTTP", { origin: "http://other.test" }],
    ["another port over plain HTTP", { origin: "http://192.168.1.5:3000" }],
    ["a page without an address", { origin: "null" }],
    ["something that is not an address", { origin: "not-a-url" }],
  ];

  it.each<[string, Record<string, string>]>([
    ["its own page", { "sec-fetch-site": "same-origin", origin: "http://192.168.1.5:3001" }],
    ["a same-origin browser without Origin", { "sec-fetch-site": "same-origin" }],
    ["the browser itself with a matching origin", { "sec-fetch-site": "none", origin: "http://192.168.1.5:3001" }],
    ["its own page over plain HTTP", { origin: "http://192.168.1.5:3001" }],
    ["its own page behind an HTTPS proxy that keeps the host", { origin: "https://dash.test", host: "dash.test" }],
    ["its own page behind an HTTPS proxy that forwards the host", { origin: "https://dash.test", "x-forwarded-host": "dash.test, inner.test" }],
    ["a proxy spelling out the default port", { origin: "https://dash.test", "x-forwarded-host": "DASH.test:443, inner.test", "x-forwarded-proto": "https, http" }],
    ["its own page behind an HTTPS proxy that drops the host", { "sec-fetch-site": "same-origin", origin: "https://dash.test" }],
    ["the public request URL with rewritten headers", { origin: "http://192.168.1.5:3001", host: "internal", "x-forwarded-host": "internal" }],
  ])("accepts them from %s", (_from, headers) => {
    for (const [path, more] of [
      ["/api/services/exec", signedIn],
      ["/api/environments/duplicate", signedIn],
      ["/", { ...signedIn, "next-action": "test-action" }],
      ["/login", { "next-action": "test-action" }],
    ] as const) {
      expect(send(path, { ...headers, ...more }).headers.get("x-middleware-next"), path).toBe("1");
    }
  });

  it("forwards the verified public host for Next's own Server Action check", () => {
    const response = send("/", {
      ...signedIn, "next-action": "test", origin: "https://dash.test", "sec-fetch-site": "same-origin",
      host: "internal", "x-forwarded-host": "internal",
    });
    expect(response.headers.get("x-middleware-request-x-forwarded-host")).toBe("dash.test");
    expect(response.headers.has("x-forwarded-host")).toBe(false);
  });

  it.each([
    ["POST", "/api/ai-nodes"], ["PATCH", "/api/ai-nodes/node"], ["DELETE", "/api/ai-nodes/node"],
    ["POST", "/api/ai-nodes/node/probe"], ["POST", "/api/ai-nodes/node/wire"],
    ["POST", "/api/blueprints/plan"], ["POST", "/api/blueprints/apply"], ["POST", "/api/blueprints/generate"],
  ])("gates %s %s before routing, even with an action header", (method, path) => {
    expect(runsFor({ config, url: path })).toBe(true);
    for (const [, headers] of elsewhere) {
      expect(send(path, { ...signedIn, ...headers, "next-action": "test" }, method).status).toBe(403);
    }
    const origin = "http://192.168.1.5:3001";
    expect(send(path, { origin, "next-action": "test" }, method).status).toBe(401);
    expect(send(path, { origin, ...signedIn }, method).headers.get("x-middleware-next")).toBe("1");
  });

  it("blocks a cookie-authenticated POST with neither origin signal and no action header", () => {
    expect(send("/api/services/exec", signedIn).status).toBe(403);
  });

  it.each(elsewhere)("refuses them from %s, signed in or not", async (_from, headers) => {
    for (const path of ["/api/services/exec", "/api/environments/duplicate", "/api/health", "/", "/login"]) {
      for (const session of [{}, signedIn]) {
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          const response = send(path, { ...headers, ...session, "next-action": "test-action" }, method);
          expect(response.status, `${method} ${path}`).toBe(403);
          expect(response.headers.get("x-middleware-next")).toBeNull();
          const text = path.startsWith("/api/") ? (await response.json()).error : await response.text();
          expect(text).toBe(OTHER_PAGE_MESSAGE);
          // Next's action client shows the text only for this exact content type.
          if (!path.startsWith("/api/")) expect(response.headers.get("content-type")).toBe("text/plain");
        }
      }
    }
  });

  it.each(elsewhere)("still opens pages for a link from %s", (_from, headers) => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(send(deepLink, { ...headers, ...signedIn }, method).headers.get("x-middleware-next")).toBe("1");
    }
  });

  it("looks at every path except static files", () => {
    const covered = (path: string) => runsFor({ config, url: path });
    for (const path of ["/", "/login", "/api/services/exec", "/nowhere", "/favicon.ico.html", "/_next/images", "/_next/statics"]) {
      expect(covered(path), path).toBe(true);
    }
    for (const path of ["/favicon.ico", "/_next/image", "/_next/image?url=%2Flogo.png", "/_next/static/chunks/main.js"]) {
      expect(covered(path), path).toBe(false);
    }
  });
});

describe("login return path", () => {
  it.each([deepLink, "//outside.example/path", "https://outside.example/path", "//evil.com", "https://evil.com", "/\\outside.example/path"])(
    "validates the next field on both sign-in and sign-up: %s",
    async (nextPath) => {
      const form = new FormData();
      form.set("name", "Test User");
      form.set("email", "test@example.test");
      form.set("password", "Test-password-1");
      form.set("next", nextPath);
      const expected = nextPath === deepLink ? deepLink : "/";

      for (const action of [loginAction, signupAction]) {
        await expect(action({}, form)).rejects.toThrow(`Redirect: ${expected}`);
        expect(mocks.redirect).toHaveBeenLastCalledWith(expected);
        expect(mocks.setCookie).toHaveBeenLastCalledWith(
          "switchyard_session",
          "sealed-test-session",
          expect.objectContaining({ httpOnly: true, sameSite: "lax", path: "/" }),
        );
      }
    },
  );

  it("defaults to the workspace when the form has no return path", async () => {
    const form = new FormData();
    form.set("email", "test@example.test");
    form.set("password", "Test-password-1");
    await expect(loginAction({}, form)).rejects.toThrow("Redirect: /");
    expect(mocks.redirect).toHaveBeenLastCalledWith("/");
  });

  it.each([
    [deepLink, deepLink],
    ["//outside.example/path", "/"],
    [[deepLink, "/other"], "/"],
  ])("validates return paths for existing sessions: %s", async (nextPath, expected) => {
    mocks.openSession.mockReturnValue({ email: "test@example.test" });
    await expect(LoginPage({ searchParams: Promise.resolve({ next: nextPath }) }))
      .rejects.toThrow(`Redirect: ${expected}`);
    expect(mocks.redirect).toHaveBeenLastCalledWith(expected);
  });

  it.each([[deepLink, deepLink], ["//outside.example/path", "/"]])(
    "passes the validated return path to the login form: %s",
    async (nextPath, expected) => {
      const page = await LoginPage({ searchParams: Promise.resolve({ next: nextPath }) });
      function findForm(node: ReactNode): ReactElement<{ nextPath: string }> | undefined {
        if (Array.isArray(node)) return node.map(findForm).find(Boolean);
        if (!node || typeof node !== "object" || !("props" in node)) return undefined;
        const element = node as ReactElement<{ children?: ReactNode }>;
        if (element.type === LoginForm) return element as ReactElement<{ nextPath: string }>;
        return findForm(element.props.children);
      }
      expect(findForm(page)?.props.nextPath).toBe(expected);
    },
  );
});


describe("session recovery redirects", () => {
  it.each([deepLink, "//evil.com", "https://evil.com"])("clears the stale cookie and validates next: %s", (nextPath) => {
    const request = new Request(`http://localhost:3067/api/session/expired?next=${encodeURIComponent(nextPath)}`);
    const response = expireSession(request);
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!, "http://localhost:3067");
    expect(location.origin).toBe("http://localhost:3067");
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("expired")).toBe("1");
    expect(location.searchParams.get("next")).toBe(nextPath === deepLink ? deepLink : "/");
    expect(response.cookies.get("switchyard_session")?.value).toBe("");
    expect(response.headers.get("set-cookie")).toContain("Expires=Thu, 01 Jan 1970");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("reuses the cookie-clearing route for a recovery sign-in, retaining the drawer and fragment", () => {
    const nextPath = `${deepLink}#editor`;
    const href = new URL(signInHref(nextPath), "http://localhost:3067");
    expect(href.pathname).toBe("/api/session/expired");
    expect(href.searchParams.get("next")).toBe(nextPath);
    const response = expireSession(new Request(href));
    const location = new URL(response.headers.get("location")!, href);
    expect(location.searchParams.get("next")).toBe(nextPath);
  });

  it("keeps the address that people use, which the server doesn't know in its container", () => {
    const response = expireSession(new Request("http://0.0.0.0:3001/api/session/expired"));
    expect(response.headers.get("location")).toBe("/login?expired=1");
  });
});

describe("auth gate cannot be bypassed with headers or public-path prefixes", () => {
  it.each(["/api", "/api/services", "/api/health/private", "/api/session/expired/private", "/login/private", "/"])(
    "requires a session for %s even with Bearer and Next-Action headers",
    async (pathname) => {
      const request = new NextRequest(`http://localhost:3067${pathname}`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "next-action": "test-action", origin: "http://localhost:3067" },
      });
      const response = proxy(request);
      expect(response.status).toBe(401);
      expect(response.headers.get("x-middleware-next")).toBeNull();
      expect(response.headers.get("location")).toBeNull();
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        expect(await response.json()).toEqual({ error: "Unauthorized. Sign in at /login." });
      } else {
        expect(await response.text()).toBe(SESSION_EXPIRED_MESSAGE);
      }
    },
  );

  it("does not treat a Bearer token as a page session", () => {
    const response = proxy(new NextRequest("http://localhost:3067/", {
      headers: { authorization: "Bearer test-token" },
    }));
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
    expect(response.headers.get("x-middleware-next")).toBeNull();
  });

  it("retains main's 401 for a non-POST request carrying Next-Action", () => {
    const response = proxy(new NextRequest("http://localhost:3067/", {
      headers: { "next-action": "test-action" },
    }));
    expect(response.status).toBe(401);
    expect(response.headers.get("x-middleware-next")).toBeNull();
  });
});
