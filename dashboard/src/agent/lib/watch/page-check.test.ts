import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

/** The router of these tests is a small server on a free port. The code under test asks for port 80 and 443. */
const router = vi.hoisted(() => ({ port: 0, down: false, certificate: { authorized: true, error: "", ends: "Jan  1 00:00:00 2099 GMT" }, asked: [] as { port: number; host: string; path: string; cookie?: string }[] }));
vi.mock("server-only", () => ({}));
const listContainers = vi.hoisted(() => vi.fn());
vi.mock("dockerode", () => ({ default: class { listContainers = listContainers; } }));
vi.mock("node:http", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:http")>();
  const request = (options: import("node:http").RequestOptions, read: (response: import("node:http").IncomingMessage) => void) => {
    const headers = options.headers as Record<string, string>;
    router.asked.push({ port: Number(options.port), host: headers.Host, path: String(options.path), ...(headers.Cookie ? { cookie: headers.Cookie } : {}) });
    return real.request({ ...options, hostname: "127.0.0.1", port: router.down ? 1 : router.port }, read);
  };
  return { ...real, default: { ...real, request }, request };
});
vi.mock("node:https", async () => {
  const { request } = await import("node:http");
  const { EventEmitter } = await import("node:events");
  return { request: (options: import("node:https").RequestOptions, read: (response: import("node:http").IncomingMessage) => void) => {
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.servername).toBe("shop.example.com");
    if (!router.certificate.authorized) {
      const req = new EventEmitter();
      const socket = Object.assign(new EventEmitter(), { getPeerCertificate: () => ({ raw: Buffer.of(1), valid_to: router.certificate.ends }) });
      return Object.assign(req, { end() {
        req.emit("socket", socket);
        socket.emit("secure");
        req.emit("error", Object.assign(new Error("Certificate rejected"), { code: router.certificate.error }));
      } });
    }
    return request(options, (response) => {
      Object.assign(response.socket, {
        getPeerCertificate: () => ({ valid_to: router.certificate.ends }),
      });
      read(response);
    });
  } };
});

import { ownVisits } from "./own-visits";
import { checkPage, waitForPage } from "./page-check";

const shop = { host: "shop.localhost", https: false, path: "/" };
let server: Server;
let app: RequestListener;
beforeAll(async () => {
  server = createServer((request, response) => app(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  router.port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  listContainers.mockReset();
  router.asked = [];
  router.down = false;
  router.certificate = { authorized: true, error: "", ends: "Jan  1 00:00:00 2099 GMT" };
  delete (globalThis as { __switchyardRouter?: unknown }).__switchyardRouter;
  (globalThis as { __switchyardOwnVisits?: Map<unknown, number> }).__switchyardOwnVisits?.clear();
});
afterEach(() => vi.unstubAllEnvs());

const html = (body: string, status = 200): RequestListener => (_, response) => {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body);
};
const plain = (body: string, status: number): RequestListener => (_, response) => {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(body);
};
/** As Traefik 3.8 sends them. Its own server adds the date and the length at the end. */
const routerKnowsNothing: RequestListener = (_, response) => {
  response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", Date: "Sat, 26 Dec 2026 21:57:09 GMT", "Content-Length": 19 }).end("404 page not found\n");
};
/** The same from an app that is written in Go: what the router passes on comes in alphabetical order. */
const goKnowsNothing: RequestListener = (_, response) => {
  response.writeHead(404, { "Content-Length": 19, "Content-Type": "text/plain; charset=utf-8", Date: "Sat, 26 Dec 2026 21:57:09 GMT", "X-Content-Type-Options": "nosniff" }).end("404 page not found\n");
};
/** One answer per path; `to` sends the visitor on. */
const site = (pages: Record<string, { to: string; cookie?: string } | RequestListener>): RequestListener => {
  const routes = new Map(Object.entries(pages));
  return (request, response) => {
    const page = routes.get(request.url ?? "") ?? html("nothing here", 404);
    if (typeof page === "function") return page(request, response);
    response.writeHead(302, { location: page.to, ...(page.cookie ? { "set-cookie": page.cookie } : {}) }).end();
  };
};

it("opens like it would for a visitor, with its own address", async () => {
  app = html("<title>My  shop</title><h1>Hello</h1>");
  expect(await checkPage(shop)).toMatchObject({ state: "opens", ok: true, status: 200, title: "My shop", words: "opens", url: "http://shop.localhost" });
  expect(router.asked).toEqual([{ port: 80, host: "shop.localhost", path: "/" }]);
});

it("shows where a long text was cut, and leaves no half password there", async () => {
  app = html(`<h1>${"gone ".repeat(200)}</h1>`, 500);
  expect((await checkPage(shop)).said).toBe(`${"gone ".repeat(120)}…`);
  app = html(`<title>${"shop ".repeat(100)}</title><h1>Hello</h1>`);
  expect((await checkPage(shop)).title).toBe(`${"shop ".repeat(40)}…`);
  app = html(`<h1>${"gone ".repeat(118)}Plum-Cake-7741-tray</h1>`, 500);
  expect((await checkPage(shop)).said).toBe(`${"gone ".repeat(118)}…`);
});

it("is asked under the port that a browser would use on a Mac", async () => {
  vi.stubEnv("SWITCHYARD_APPS_PORT", "8080");
  app = html("<h1>Hello</h1>");
  expect(await checkPage(shop)).toMatchObject({ state: "opens", url: "http://shop.localhost:8080" });
  expect(router.asked[0].host).toBe("shop.localhost:8080");
});

it("follows the app to its sign-in page and judges what is there", async () => {
  app = site({ "/": { to: "/login" }, "/login": html("<title>Sign in</title>") });
  expect(await checkPage(shop)).toMatchObject({ state: "opens", title: "Sign in" });

  app = site({ "/": { to: "http://shop.localhost/login?next=1" }, "/login?next=1": html("Oh no: <b>database</b> is <i>gone</i>", 500) });
  expect(await checkPage(shop)).toMatchObject({ state: "broken", ok: false, status: 500, words: "answers with an error (500: a problem inside the app)", said: "Oh no: database is gone" });
});

it("reports only visible text from an error page", async () => {
  app = html('<head><style>hidden</style></head><div title="1 > 0">Port <b>8</b>0 &amp; 443</div><iframe>omit this</iframe><script>hidden', 500);
  expect((await checkPage(shop)).said).toBe("Port 80 & 443");
});

it("keeps the cookies on the way, because some apps send everybody round until they have one", async () => {
  app = (request, response) => request.headers.cookie === "seen=1"
    ? response.writeHead(200, { "content-type": "text/html" }).end("<h1>Welcome</h1>")
    : response.writeHead(302, { location: "/", "set-cookie": "seen=1; Path=/; HttpOnly" }).end();
  expect(await checkPage(shop)).toMatchObject({ state: "opens" });
});

it("notices visitors being sent around in circles", async () => {
  app = site({ "/": { to: "/a" }, "/a": { to: "/" } });
  expect(await checkPage(shop)).toMatchObject({ state: "broken", ok: false, words: "sends its visitors around in circles" });
});

it("doesn't follow an app to somebody else's page", async () => {
  app = site({ "/": { to: "https://login.example.com/start" } });
  expect(await checkPage(shop)).toMatchObject({ state: "opens", words: "opens and sends visitors on to login.example.com" });
  expect(router.asked).toHaveLength(1);
});

it("says that a page is empty instead of calling it fine", async () => {
  app = html(" \n");
  expect(await checkPage(shop)).toMatchObject({ state: "broken", ok: false, words: "opens, but it is empty" });
  app = (_, response) => response.writeHead(204).end();
  expect(await checkPage(shop)).toMatchObject({ state: "answers", ok: true, words: "answers, but there is nothing to see at its start address" });
});

it("tells the router's own answers from the app's", async () => {
  app = routerKnowsNothing;
  expect(await checkPage(shop)).toMatchObject({ state: "unknown", ok: false });
  const nothingThere = { state: "answers", ok: true, words: "answers, but there is nothing at its start address (404)" };
  app = goKnowsNothing;
  expect(await checkPage(shop)).toMatchObject(nothingThere);
  // Another way to write one in Go, without the line break and the warning to browsers.
  app = plain("404 page not found", 404);
  expect(await checkPage(shop)).toMatchObject(nothingThere);
  app = html("<h1>Not here</h1>", 404);
  expect(await checkPage(shop)).toMatchObject({ state: "answers", ok: true });
  // It doesn't say what kind of answer this is.
  app = (_, response) => { response.writeHead(502).end("Bad Gateway"); };
  expect(await checkPage(shop)).toMatchObject({ state: "silent", ok: false, words: "doesn't answer (502)" });
  app = html("<h1>Closed for maintenance</h1>", 503);
  expect(await checkPage(shop)).toMatchObject({ state: "broken", words: "answers with an error (503: not ready, or too busy)", said: "Closed for maintenance" });
  app = html("<h1>Bad Gateway</h1>", 502);
  expect(await checkPage(shop)).toMatchObject({ state: "broken", words: "answers with an error (502: a part of it doesn't answer)" });
  app = html("Not now", 507);
  expect(await checkPage(shop)).toMatchObject({ state: "broken", words: "answers with an error (507)" });
});

it("counts a sign-in question as a page", async () => {
  app = html("", 401);
  expect(await checkPage(shop)).toMatchObject({ state: "opens", words: "opens and asks for a sign-in" });
});

it("doesn't take a closed door for a page", async () => {
  // A web server without a start page answers like this.
  app = html("<h1>403 Forbidden</h1>", 403);
  expect(await checkPage(shop)).toMatchObject({ state: "answers", ok: true, words: "answers, but doesn't let visitors in (403)" });
});

it("gives up on an app that never answers", async () => {
  app = () => {};
  expect(await checkPage(shop, { timeoutMs: 1_000 })).toMatchObject({ state: "silent", ok: false, status: null, words: "doesn't answer within 1 second" });
});

it("opens although the rest of it takes its time", async () => {
  app = (_, response) => { response.writeHead(200, { "content-type": "text/html" }); response.write("<title>Radio</title><h1>On air</h1>"); };
  expect(await checkPage(shop, { timeoutMs: 700 })).toMatchObject({ state: "opens", title: "Radio" });
});

it("remembers its own visits, so that nobody takes them for visitors", async () => {
  const page = `<title>Big</title>${"x".repeat(300_000)}`;
  app = site({ "/": { to: "/big" }, "/big": html(page) });
  expect(await checkPage(shop)).toMatchObject({ state: "opens", title: "Big" });
  expect(ownVisits()).toMatchObject([{ host: "shop.localhost", status: 302, bytes: 0 }, { host: "shop.localhost", status: 200, bytes: page.length }]);
});

it("says when the router itself is gone", async () => {
  router.down = true;
  expect(await checkPage(shop)).toMatchObject({ state: "no-router", ok: false, words: expect.stringContaining("couldn't reach the router") });
});

it("skips DNS and retries when Desktop routing is disabled and no other router is running", async () => {
  vi.stubEnv("SWITCHYARD_LOCAL_INGRESS", "off");
  listContainers.mockResolvedValue([]);
  expect(await waitForPage(shop, { forMs: 60_000 })).toMatchObject({
    state: "no-router", ok: false, routingDisabled: true, words: expect.stringContaining("local routing is disabled"),
  });
  expect(listContainers).toHaveBeenCalledTimes(1);
  expect(router.asked).toHaveLength(0);
});

it("can still use an existing Dokploy router with Desktop routing disabled", async () => {
  vi.stubEnv("SWITCHYARD_LOCAL_INGRESS", "off");
  listContainers.mockResolvedValue([{ Names: ["/dokploy-traefik"], State: "running", Labels: {} }]);
  app = html("<h1>Hello</h1>");
  expect(await checkPage(shop)).toMatchObject({ state: "opens", ok: true });
  expect(router.asked).toHaveLength(1);
});

it("doesn't assume routing is disabled when the Docker inventory fails", async () => {
  vi.stubEnv("SWITCHYARD_LOCAL_INGRESS", "off");
  listContainers.mockRejectedValue(new Error("Docker unavailable"));
  const page = await checkPage(shop);
  expect(page.state).toBe("no-router");
  expect(page.routingDisabled).toBeUndefined();
  expect(router.asked).toHaveLength(0);
});

it("does not try absent router names when the watch selected one running router", async () => {
  vi.stubEnv("SWITCHYARD_LOCAL_INGRESS", "off");
  router.down = true;
  expect(await checkPage(shop, { router: "switchyard-traefik" })).toMatchObject({ state: "no-router" });
  expect(router.asked).toHaveLength(1);
  expect(listContainers).not.toHaveBeenCalled();
});

it("knows until when the certificate is good, and what is wrong with it", async () => {
  app = html("<h1>Hello</h1>");
  const secure = { ...shop, host: "shop.example.com", https: true };
  expect(await checkPage(secure)).toMatchObject({ state: "opens", certificateEnds: Date.UTC(2099, 0, 1) });
  expect(router.asked[0].port).toBe(443);
  router.certificate = { authorized: false, error: "CERT_HAS_EXPIRED", ends: "Jan  1 00:00:00 2020 GMT" };
  expect(await checkPage(secure)).toMatchObject({
    state: "certificate", ok: false, status: null, certificateEnds: Date.UTC(2020, 0, 1), words: "opens only after a security warning, because its certificate has ended",
  });
  router.certificate = { authorized: false, error: "DEPTH_ZERO_SELF_SIGNED_CERT", ends: "Jan  1 00:00:00 2099 GMT" };
  // This one is the router's stopgap. Its end means nothing.
  expect(await checkPage(secure)).toMatchObject({ certificateEnds: null, words: expect.stringContaining("no valid certificate yet") });
  router.certificate.error = "ERR_TLS_CERT_ALTNAME_INVALID";
  expect(await checkPage(secure)).toMatchObject({ state: "certificate", status: null, certificateEnds: null });
  expect(router.asked).toHaveLength(1);
  expect(await checkPage(shop)).toMatchObject({ certificateEnds: null });
});
