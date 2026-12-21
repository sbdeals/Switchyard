import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ http: vi.fn(), https: vi.fn(), resolve4: vi.fn(), resolve6: vi.fn(), cancel: vi.fn() }));
vi.mock("node:http", () => ({ request: mocks.http }));
vi.mock("node:https", () => ({ request: mocks.https }));
vi.mock("node:dns/promises", () => ({ Resolver: class {
  resolve4 = mocks.resolve4;
  resolve6 = mocks.resolve6;
  cancel = mocks.cancel;
} }));

import { publicGitRequest, validatePublicGitUrl } from "./dockerfile-git-http";

function respond(statusCode: number, body = "okay", headers: Record<string, string> = {}) {
  return (_options: unknown, callback: (incoming: EventEmitter & { statusCode: number; headers: Record<string, string>; destroy: () => void }) => void) => {
    const incoming = Object.assign(new EventEmitter(), { statusCode, headers, destroy: vi.fn() });
    const req = Object.assign(new EventEmitter(), {
      end: vi.fn(() => queueMicrotask(() => {
        callback(incoming);
        if (!incoming.destroy.mock.calls.length) {
          incoming.emit("data", Buffer.from(body));
          incoming.emit("end");
        }
      })),
    });
    return req;
  };
}

const options = () => ({ signal: new AbortController().signal, maxBytes: 1024 });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "");
  mocks.resolve4.mockResolvedValue(["8.8.8.8"]);
  mocks.resolve6.mockResolvedValue([]);
  mocks.https.mockImplementation(respond(200));
  mocks.http.mockImplementation(respond(200));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("public-only Git transport", () => {
  it("pins DNS while retaining the requested TLS identity and enabling certificate validation", async () => {
    const result = await publicGitRequest(new URL("https://code.example.org:8443/repo/info/refs?service=git-upload-pack"), options());
    expect(result.body.toString()).toBe("okay");
    const request = mocks.https.mock.calls[0][0];
    expect(request).toMatchObject({ hostname: "code.example.org", port: "8443", family: 4, rejectUnauthorized: true, agent: false, path: "/repo/info/refs?service=git-upload-pack" });
    const callback = vi.fn();
    request.lookup("attacker-changed-DNS", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "8.8.8.8", 4);
    expect(mocks.resolve4).toHaveBeenCalledOnce();
    expect(request.headers).not.toHaveProperty("Authorization");
    expect(request.headers).not.toHaveProperty("Cookie");
  });

  it.each([
    ["127.0.0.1"], ["169.254.169.254"], ["172.17.0.1"], ["10.0.0.1"], ["192.168.0.1"],
    ["::1"], ["fc00::1"], ["::ffff:127.0.0.1"], ["8.8.8.8", "127.0.0.1"], [],
  ])("blocks private, mixed and empty DNS answers: %j", async (...addresses) => {
    mocks.resolve4.mockResolvedValue(addresses);
    await expect(publicGitRequest(new URL("https://code.example.org/repo"), options())).rejects.toThrow(/not public|DNS lookup failed/);
    expect(mocks.https).not.toHaveBeenCalled();
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it("does not permit the dashboard's configured host IP as a private destination", async () => {
    const saved = process.env.SWITCHYARD_HOST_IP;
    process.env.SWITCHYARD_HOST_IP = "172.17.0.1";
    try {
      mocks.resolve4.mockResolvedValue(["172.17.0.1"]);
      await expect(publicGitRequest(new URL("https://code.example.org/repo"), options())).rejects.toThrow("not public");
    } finally {
      if (saved === undefined) delete process.env.SWITCHYARD_HOST_IP;
      else process.env.SWITCHYARD_HOST_IP = saved;
    }
  });

  it("revalidates DNS at every redirect and blocks redirection into a private network", async () => {
    mocks.https.mockImplementationOnce(respond(302, "", { location: "https://internal.example.org/repo" }));
    mocks.resolve4.mockResolvedValueOnce(["8.8.8.8"]).mockResolvedValueOnce(["10.0.0.4"]);
    await expect(publicGitRequest(new URL("https://code.example.org/repo"), options())).rejects.toThrow("not public");
    expect(mocks.https).toHaveBeenCalledOnce();
  });

  it.each(["http://public.example.org/repo", "https://user:password@public.example.org/repo", "http://127.0.0.1/repo", "file:///etc/passwd"])("rejects unsafe redirect %s", async (location) => {
    mocks.https.mockImplementationOnce(respond(302, "", { location }));
    await expect(publicGitRequest(new URL("https://code.example.org/repo"), options())).rejects.toThrow();
    expect(mocks.https).toHaveBeenCalledOnce();
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it("follows bounded public redirects and retains the canonical URL", async () => {
    mocks.https.mockImplementationOnce(respond(301, "", { location: "/canonical/repo/info/refs?service=git-upload-pack" }));
    const result = await publicGitRequest(new URL("https://code.example.org/repo/info/refs?service=git-upload-pack"), options());
    expect(result.url.pathname).toBe("/canonical/repo/info/refs");
    expect(mocks.resolve4).toHaveBeenCalledTimes(2);
    mocks.https.mockImplementation(respond(302, "", { location: "/loop" }));
    await expect(publicGitRequest(new URL("https://code.example.org/repo"), options())).rejects.toThrow("redirect");
    expect(mocks.https).toHaveBeenCalledTimes(6);
  });

  it("allows method-preserving RPC redirects but never rewrites POST as GET", async () => {
    mocks.https.mockImplementationOnce(respond(307, "", { location: "/canonical/git-upload-pack" }));
    const body = Buffer.from("request");
    await publicGitRequest(new URL("https://code.example.org/git-upload-pack"), { ...options(), body });
    expect(mocks.https.mock.calls[1][0].method).toBe("POST");
    mocks.https.mockImplementationOnce(respond(302, "", { location: "/elsewhere" }));
    await expect(publicGitRequest(new URL("https://code.example.org/git-upload-pack"), { ...options(), body })).rejects.toThrow("redirect");
  });

  it.each([
    { body: "x".repeat(1025), headers: {} },
    { body: "", headers: { "content-length": "1025" } },
    { body: "gzip", headers: { "content-encoding": "gzip" } },
  ])("rejects oversized or unexpectedly compressed responses", async ({ body, headers }) => {
    mocks.https.mockImplementationOnce(respond(200, body, headers));
    await expect(publicGitRequest(new URL("https://code.example.org/repo"), options())).rejects.toThrow("size limit");
  });

  it("cancels pending DNS when the shared detection deadline expires", async () => {
    let reject4!: (error: Error) => void;
    let reject6!: (error: Error) => void;
    mocks.resolve4.mockImplementation(() => new Promise((_, reject) => { reject4 = reject; }));
    mocks.resolve6.mockImplementation(() => new Promise((_, reject) => { reject6 = reject; }));
    mocks.cancel.mockImplementation(() => { reject4(new Error("cancelled")); reject6(new Error("cancelled")); });
    const controller = new AbortController();
    const result = publicGitRequest(new URL("https://code.example.org/repo"), { ...options(), signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(mocks.cancel).toHaveBeenCalledOnce();
    expect(mocks.https).not.toHaveBeenCalled();
  });
});

describe("operator Git detection host allowlist", () => {
  it.each([undefined, ""])("defaults to blocking LAN URLs when the allowlist is %s", async (value) => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", value);
    await expect(publicGitRequest(new URL("http://10.142.0.2:8418/repo.git"), options())).rejects.toThrow("not public");
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it("allows an exact LAN IP with a port while retaining DNS pinning", async () => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "10.142.0.2,git.lan");
    const url = "http://10.142.0.2:8418/dockerfile-go.git";
    expect(validatePublicGitUrl(url).href).toBe(url);
    await expect(publicGitRequest(new URL(url), options())).resolves.toMatchObject({ status: 200 });
    const request = mocks.http.mock.calls[0][0];
    expect(request).toMatchObject({ hostname: "10.142.0.2", port: "8418", family: 4, agent: false });
    const callback = vi.fn();
    request.lookup("changed-host", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "10.142.0.2", 4);
    expect(mocks.resolve4).not.toHaveBeenCalled();
    await expect(publicGitRequest(new URL("http://10.142.0.3/repo.git"), options())).rejects.toThrow("not public");
    expect(mocks.http).toHaveBeenCalledOnce();
  });

  it("normalizes exact hostname case, surrounding whitespace and a final DNS dot", async () => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", " , GIT.LAN. , ");
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    mocks.resolve6.mockResolvedValue(["fd00::2"]);
    await expect(publicGitRequest(new URL("https://GiT.LaN./repo.git"), options())).resolves.toMatchObject({ status: 200 });
    expect(mocks.resolve4).toHaveBeenCalledWith("git.lan");
    expect(mocks.https.mock.calls[0][0]).toMatchObject({ rejectUnauthorized: true, agent: false });
  });

  it.each(["git.local", "localhost"])("allows reserved hostname %s only when explicitly listed", async (hostname) => {
    const url = new URL(`http://${hostname}./repo.git`);
    await expect(publicGitRequest(url, options())).rejects.toThrow("not public");
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", hostname);
    mocks.resolve4.mockResolvedValue(["127.0.0.1"]);
    await expect(publicGitRequest(url, options())).resolves.toMatchObject({ status: 200 });
  });

  it.each(["FD00:0000:0000:0000:0000:0000:0000:0001", "[fd00::1]"])("normalizes exact IPv6 allowlist entry %s", async (entry) => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", entry);
    await expect(publicGitRequest(new URL("https://[fd00::1]:8443/repo.git"), options())).resolves.toMatchObject({ status: 200 });
    const callback = vi.fn();
    mocks.https.mock.calls[0][0].lookup("other", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "fd00::1", 6);
    await expect(publicGitRequest(new URL("https://[fd00::2]/repo.git"), options())).rejects.toThrow("not public");
  });

  it("permits only the configured IP in DNS answers, with other private answers still blocked", async () => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "10.142.0.2");
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    await expect(publicGitRequest(new URL("https://git.example.org/repo.git"), options())).resolves.toMatchObject({ status: 200 });
    mocks.resolve4.mockResolvedValue(["10.142.0.2", "10.142.0.3"]);
    await expect(publicGitRequest(new URL("https://git.example.org/repo.git"), options())).rejects.toThrow("not public");
    expect(mocks.https).toHaveBeenCalledOnce();
  });

  it.each(["other.lan", "sub.git.lan", "git.lan.attacker.example", "notgit.lan"])("does not extend hostname exceptions to %s", async (hostname) => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "git.lan");
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    await expect(publicGitRequest(new URL(`https://${hostname}/repo.git`), options())).rejects.toThrow("not public");
    expect(mocks.https).not.toHaveBeenCalled();
  });

  it.each([
    "*", "*.lan", "http://git.lan", "git.lan:8418", "user@git.lan", "git.lan/path", "git.lan?x", "git.lan#x",
    "10.0.0.0/8", "[fd00::1]:443", "fd00::1.", "git.lan..", "git..lan", "0x0a8e0002", "10.2162690",
  ])("invalid allowlist entry %s grants no exception", async (entry) => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", entry);
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    for (const url of ["https://git.lan/repo.git", "http://10.142.0.2/repo.git", "http://[fd00::1]/repo.git"]) {
      await expect(publicGitRequest(new URL(url), options())).rejects.toThrow("not public");
    }
    expect(mocks.https).not.toHaveBeenCalled();
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it("does not transfer a hostname exception to a private redirect target", async () => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "git.lan");
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    mocks.https.mockImplementationOnce(respond(302, "", { location: "https://unlisted.lan/repo.git" }));
    await expect(publicGitRequest(new URL("https://git.lan/repo.git"), options())).rejects.toThrow("not public");
    expect(mocks.https).toHaveBeenCalledOnce();
  });

  it("checks redirect destinations against their own explicit exception", async () => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "git.lan,10.142.0.3");
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    mocks.https.mockImplementationOnce(respond(307, "", { location: "https://10.142.0.3/repo.git" }));
    await expect(publicGitRequest(new URL("https://git.lan/repo.git"), options())).resolves.toMatchObject({ status: 200 });
    expect(mocks.https).toHaveBeenCalledTimes(2);
  });

  it.each(["https://user:password@git.lan/repo.git", "file://git.lan/repo.git", "ftp://git.lan/repo.git"])("does not allow unsafe URL %s even on a listed host", async (url) => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "git.lan");
    await expect(publicGitRequest(new URL(url), options())).rejects.toThrow("without credentials");
    expect(mocks.https).not.toHaveBeenCalled();
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it("rejects credential redirects even between listed hosts", async () => {
    vi.stubEnv("SWITCHYARD_GIT_DETECT_ALLOW_HOSTS", "git.lan,other.lan");
    mocks.resolve4.mockResolvedValue(["10.142.0.2"]);
    mocks.https.mockImplementationOnce(respond(302, "", { location: "https://user:password@other.lan/repo.git" }));
    await expect(publicGitRequest(new URL("https://git.lan/repo.git"), options())).rejects.toThrow("without credentials");
    expect(mocks.https).toHaveBeenCalledOnce();
  });
});
