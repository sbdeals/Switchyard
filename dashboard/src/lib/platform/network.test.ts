import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { domainStatusNetwork } from "../domain-status-network";
import { assertPublicUrl, publicAddresses, publicRequest } from "./network";

vi.mock("server-only", () => ({}));
const clients = vi.hoisted(() => ({ http: vi.fn(), https: vi.fn() }));
vi.mock("node:http", () => ({ request: clients.http }));
vi.mock("node:https", () => ({ request: clients.https }));

beforeEach(() => {
  vi.spyOn(domainStatusNetwork, "resolve").mockResolvedValue(["8.8.8.8"]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("workflow and publisher URL validation", () => {
  it.each([
    "file:///etc/passwd", "data:text/plain,hello", "gopher://example.com", "ftp://example.com",
    "https://user:secret@example.com/", "https://@example.com", "https://example.com/#",
    "https://example.com/#secret", "https://user%40example.com@other.example/",
    "https://example.com:0", "https://example.com:90000", "https://example.com//other.example",
    "https://example.com\\@other.example", "https://example.com/\r\nHost: localhost",
    "https://example.com/\u0000", "https:////example.com", "https://example.com/" + "a".repeat(2029),
    "https://example.com/" + "é".repeat(340), "https://docker", "https://localhost",
    "https://sub.localhost.", "http://sub.LOCALHOST/",
    "https://metadata.google.internal", "http://host.docker.internal", "http://router.home.arpa",
    "https://db.local", "https://.example.com", "https://localhost%2e", "https://127%2E1",
    "http://2130706433", "http://0177.0.0.1", "http://0x7f000001", "http://127.1.",
    "http://0", "http://10.0.0.0", "http://100.100.100.200", "http://127.9.9.9",
    "http://168.63.129.16", "http://169.254.169.254/latest/meta-data", "http://172.16.1.1",
    "http://172.31.255.255", "http://192.168.0.2", "http://192.0.2.1", "http://198.18.0.1",
    "http://203.0.113.1", "http://224.0.0.1", "http://255.255.255.255", "http://[::1]",
    "http://[::]", "http://[fe80::1%25en0]", "http://[fe80::1]", "http://[fd00:ec2::254]",
    "http://[fc00::1]", "http://[::ffff:168.63.129.16]", "http://[::ffff:a9fe:a9fe]",
    "http://[64:ff9b::a9fe:a9fe]", "http://[2002:7f00:1::]", "http://[2001:db8::1]",
  ])("rejects unsafe or ambiguous URL %s without opening a socket", async (input) => {
    expect(() => assertPublicUrl(input)).toThrow("Use a public HTTP or HTTPS address");
    await expect(publicRequest(input)).rejects.toThrow("Use a public HTTP or HTTPS address");
    expect(domainStatusNetwork.resolve).not.toHaveBeenCalled();
    expect(clients.http).not.toHaveBeenCalled();
    expect(clients.https).not.toHaveBeenCalled();
  });

  it("canonicalizes DNS and IP URLs without network access", () => {
    expect(assertPublicUrl("https://EXAMPLE.com:443/health").href).toBe("https://example.com/health");
    expect(assertPublicUrl("http://8.8.8.8").hostname).toBe("8.8.8.8");
    expect(assertPublicUrl("https://[2606:4700:4700::1111]/").hostname).toBe("[2606:4700:4700::1111]");
    expect(domainStatusNetwork.resolve).not.toHaveBeenCalled();
  });

  it.each([
    [], ["8.8.8.8", "127.0.0.1"], ["10.0.0.1", "8.8.8.8"], ["169.254.169.254"],
    ["::ffff:127.0.0.1"], ["2606:4700:4700::1111", "fe80::1"], ["fc00::1"],
    ["0:0:0:0:0:ffff:a83f:8110"], ["168.63.129.16"], ["invalid"],
  ].map((addresses) => ({ addresses })))("rejects the entire DNS set $addresses", async ({ addresses }) => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "10.0.0.1");
    vi.mocked(domainStatusNetwork.resolve).mockResolvedValue(addresses);
    await expect(publicRequest("https://example.com/path?token=secret")).rejects.toThrow(/^Use a public HTTP/);
    expect(clients.https).not.toHaveBeenCalled();
  });

  it("applies the same guard when inspecting DNS results independently", async () => {
    await expect(publicAddresses("localhost")).rejects.toThrow();
    await expect(publicAddresses("127.0.0.1")).rejects.toThrow();
    await expect(publicAddresses("metadata.google.internal")).rejects.toThrow();
    expect(domainStatusNetwork.resolve).not.toHaveBeenCalled();
    await expect(publicAddresses("example.com")).resolves.toEqual(["8.8.8.8"]);
  });
});

function fakeConnection(statusCode: number | null, headers = {}) {
  const response = { statusCode, headers, destroy: vi.fn() };
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  function request(_options: unknown, callback: (res: typeof response) => void) {
    req.end.mockImplementation(() => {
      if (statusCode !== null) queueMicrotask(() => callback(response));
    });
    return req;
  }
  return { request, req, response };
}

describe("public HTTP transport", () => {
  it.each(["host", "Content-Length", "Transfer-Encoding", "X-Forwarded-Host", "Proxy-Authorization", "cookie"])(
    "rejects webhook header overrides before DNS (%s)", async name => {
      await expect(publicRequest("https://example.com", {
        method: "POST", headers: { [name]: "internal" }, body: "{}",
      })).rejects.toThrow();
      expect(domainStatusNetwork.resolve).not.toHaveBeenCalled();
      expect(clients.https).not.toHaveBeenCalled();
    },
  );

  it("passes configured webhook credentials only to the pinned address, never to a redirect", async () => {
    const connection = fakeConnection(307, { location: "http://localhost/private" });
    clients.https.mockImplementation(connection.request);
    const result = await publicRequest("https://example.com/notify", {
      method: "POST", body: "{}", headers: { Authorization: "Bearer webhook-canary" },
    });
    expect(result.status).toBe(307);
    expect(clients.https).toHaveBeenCalledOnce();
    expect(clients.https.mock.calls[0][0]).toMatchObject({
      hostname: "8.8.8.8", headers: { Host: "example.com", Authorization: "Bearer webhook-canary" },
    });
    expect(clients.http).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("webhook-canary");
  });

  it("pins a single vetted address, preserving the TLS name and routing but no ambient cookies", async () => {
    const connection = fakeConnection(200, { "strict-transport-security": "max-age=31536000; includeSubDomains" });
    clients.https.mockImplementation(connection.request);
    vi.mocked(domainStatusNetwork.resolve).mockResolvedValueOnce(["8.8.8.8", "1.1.1.1"]).mockResolvedValue(["::1"]);
    const body = '{"message":"héllo"}';
    const result = await publicRequest("https://EXAMPLE.com:8443/hook?event=1", { method: "POST", body });
    expect(result).toMatchObject({ status: 200, hasHsts: true, latencyMs: expect.any(Number) });
    expect(domainStatusNetwork.resolve).toHaveBeenCalledExactlyOnceWith("example.com", 3000);
    expect(clients.https.mock.calls[0][0]).toEqual({
      hostname: "8.8.8.8", port: "8443", servername: "example.com", rejectUnauthorized: true,
      agent: false, method: "POST", path: "/hook?event=1",
      headers: { Host: "example.com:8443", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    });
    expect(connection.req.end).toHaveBeenCalledWith(body);
    expect(connection.response.destroy).toHaveBeenCalledOnce();
    expect(connection.req.destroy).toHaveBeenCalledOnce();
    await expect(publicRequest("https://example.com")).rejects.toThrow();
    expect(clients.https).toHaveBeenCalledOnce();
  });

  it.each([
    [301, "https://www.example.com/path?token=secret", "https://www.example.com"],
    [308, "/new/path", "http://example.com"],
    [301, "http://169.254.169.254", undefined],
    [301, "https://access:secret@example.com", undefined],
    [302, "https://login.example.com", undefined],
  ] as const)("does not follow %i redirects to %s", async (status, location, redirectOrigin) => {
    const connection = fakeConnection(status, { location, "strict-transport-security": "max-age=1" });
    clients.http.mockImplementation(connection.request);
    const result = await publicRequest("http://example.com/health", { method: "HEAD" });
    expect(result).toMatchObject({ status, hasHsts: false, redirectOrigin });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(clients.http).toHaveBeenCalledOnce();
    expect(clients.https).not.toHaveBeenCalled();
  });

  it.each(["max-age=0", "max-age=000", "max-age=-1", "max-age=3; MAX-AGE=0", "max-age=1m"])(
    "reports HSTS off for %s", async (hsts) => {
      clients.https.mockImplementation(fakeConnection(200, { "strict-transport-security": hsts }).request);
      await expect(publicRequest("https://example.com")).resolves.toMatchObject({ hasHsts: false });
    },
  );

  it("rejects oversized data, GET bodies and arbitrary methods before DNS", async () => {
    await expect(publicRequest("https://example.com", { method: "POST", body: "é".repeat(32769) })).rejects.toThrow();
    await expect(publicRequest("https://example.com", { body: "unexpected" })).rejects.toThrow();
    await expect(publicRequest("https://example.com", { method: "CONNECT" as "GET" })).rejects.toThrow();
    expect(domainStatusNetwork.resolve).not.toHaveBeenCalled();
  });

  it("hides socket and resolver diagnostics from callers", async () => {
    const target = "https://example.com/path?token=secret";
    vi.mocked(domainStatusNetwork.resolve).mockRejectedValueOnce(new Error("secret"));
    await expect(publicRequest(target)).rejects.toThrow(/^Could not complete the public request\.$/);
    const connection = fakeConnection(null);
    clients.https.mockImplementation(connection.request);
    const result = publicRequest(target);
    await vi.waitFor(() => expect(connection.req.end).toHaveBeenCalled());
    connection.req.emit("error", new Error("secret"));
    await expect(result).rejects.toThrow(/^Could not complete the public request\.$/);
  });

  it("enforces a wall-clock deadline even when a peer never finishes headers", async () => {
    vi.useFakeTimers();
    const connection = fakeConnection(null);
    clients.https.mockImplementation(connection.request);
    const result = expect(publicRequest("https://example.com")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(connection.req.destroy).toHaveBeenCalledOnce();
  });
});
