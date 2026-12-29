import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { readRegistryImageExposedPorts, readRegistryImageVolumes } from "./image-exposed-ports";

const configDigest = `sha256:${"a".repeat(64)}`;
const manifestDigest = `sha256:${"b".repeat(64)}`;
const token = () => Response.json({ token: "anonymous-token" });
const manifest = () => Response.json({ config: { digest: configDigest } });
const config = () => Response.json({ config: { ExposedPorts: { "80/tcp": {}, "443/tcp": {}, "53/udp": {} } } });

afterEach(() => vi.useRealTimers());

describe("public image EXPOSE metadata", () => {
  it.each([
    ["traefik/whoami", "https://auth.docker.io/token", "https://registry-1.docker.io", "traefik/whoami"],
    ["ghcr.io/owner/image", "https://ghcr.io/token", "https://ghcr.io", "owner/image"],
  ])("reads image config before %s has been pulled", async (image, auth, registry, repository) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(config());
    expect(await readRegistryImageExposedPorts(image, { fetcher })).toEqual(["80/tcp", "443/tcp", "53/udp"]);
    expect(String(fetcher.mock.calls[0][0]).split("?")[0]).toBe(auth);
    expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.get("scope")).toBe(`repository:${repository}:pull`);
    expect(fetcher.mock.calls[0][1]?.headers).toBeUndefined();
    expect(fetcher.mock.calls[1][0]).toBe(`${registry}/v2/${repository}/manifests/latest`);
    expect(fetcher.mock.calls[2][0]).toBe(`${registry}/v2/${repository}/blobs/${configDigest}`);
    expect(new Headers(fetcher.mock.calls[2][1]?.headers).get("Authorization")).toBe("Bearer anonymous-token");
    for (const [index, [, init]] of fetcher.mock.calls.entries()) {
      expect(init).toMatchObject({ method: "GET", redirect: index === 2 ? "manual" : "error", credentials: "omit", cache: "no-store" });
    }
  });

  it("reads the folders that an image wants to keep, and tells none from unknown", async () => {
    const said = async (last: Response) => readRegistryImageVolumes("nginx", {
      fetcher: vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest()).mockResolvedValueOnce(last),
    });
    expect(await said(Response.json({ config: { Volumes: { "/var/opt/memos": {} } } }))).toEqual(["/var/opt/memos"]);
    expect(await said(config())).toEqual([]);
    expect(await said(new Response(null, { status: 429 }))).toBeNull();
    expect(await readRegistryImageVolumes("quay.io/owner/image", { fetcher: vi.fn() })).toBeNull();
  });

  it("asks once for the ports and the folders of a new app", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(Response.json({ config: { ExposedPorts: { "5230/tcp": {} }, Volumes: { "/var/opt/memos": {} } } }));
    vi.stubGlobal("fetch", fetcher);
    try {
      expect(await readRegistryImageVolumes("neosmemo/memos:stable")).toEqual(["/var/opt/memos"]);
      expect(await readRegistryImageExposedPorts("neosmemo/memos:stable")).toEqual(["5230/tcp"]);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("selects the host's Linux architecture from an image index, skipping attestations", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(Response.json({ manifests: [
        { digest: configDigest, platform: { os: "unknown", architecture: "unknown" } },
        { digest: configDigest, platform: { os: "linux", architecture: "amd64" } },
        { digest: manifestDigest, platform: { os: "linux", architecture: "arm64" } },
      ] }))
      .mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(config());
    expect(await readRegistryImageExposedPorts("traefik/whoami:v1", { fetcher, architecture: "arm64" })).toContain("80/tcp");
    expect(fetcher.mock.calls[2][0]).toBe(`https://registry-1.docker.io/v2/traefik/whoami/manifests/${manifestDigest}`);
  });

  it("supports images pinned by digest", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest()).mockResolvedValueOnce(config());
    await readRegistryImageExposedPorts(`nginx@${manifestDigest}`, { fetcher });
    expect(fetcher.mock.calls[1][0]).toBe(`https://registry-1.docker.io/v2/library/nginx/manifests/${manifestDigest}`);
  });

  it.each([
    ["nginx", "production.cloudfront.docker.com"],
    ["nginx", "production.cloudflare.docker.com"],
    ["ghcr.io/owner/image", "pkg-containers.githubusercontent.com"],
  ])("reads %s config through one trusted CDN redirect without forwarding credentials", async (image, host) => {
    const location = `https://${host}/signed/config?signature=opaque`;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: location } }))
      .mockResolvedValueOnce(config());
    expect(await readRegistryImageExposedPorts(image, { fetcher })).toContain("80/tcp");
    expect(fetcher.mock.calls[2][1]?.redirect).toBe("manual");
    expect(fetcher.mock.calls[3][0]).toBe(location);
    expect(fetcher.mock.calls[3][1]).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(fetcher.mock.calls[3][1]?.headers).toBeUndefined();
  });

  it.each([
    "http://production.cloudfront.docker.com/blob",
    "https://production.cloudfront.docker.com:444/blob",
    "https://username:password@production.cloudfront.docker.com/blob",
    "https://production.cloudfront.docker.com.evil.test/blob",
    "https://evil.test/production.cloudfront.docker.com/blob",
    "https://127.0.0.1/blob",
    "https://pkg-containers.githubusercontent.com/blob",
    "/relative/blob",
    "not a URL",
  ])("rejects untrusted Docker blob redirects to %s", async (location) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: location } }));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not follow a second redirect from the CDN", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://production.cloudfront.docker.com/blob" } }))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://other.test/blob" } }));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[3][1]?.redirect).toBe("error");
  });

  it.each(["localhost:5000/image", "registry.example/image", "docker.io:443/nginx", "https://docker.io/nginx", "../image"])(
    "does not contact an arbitrary registry or invalid reference %s", async (image) => {
      const fetcher = vi.fn<typeof fetch>();
      expect(await readRegistryImageExposedPorts(image, { fetcher })).toEqual([]);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([{}, { config: {} }, { config: { ExposedPorts: null } }])("leaves images without EXPOSE to the caller's fallback", async (body) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest()).mockResolvedValueOnce(Response.json(body));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
  });

  it("rejects invalid ports in untrusted config", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(Response.json({ config: { ExposedPorts: {
        "80/tcp": {}, "0/tcp": {}, "65536/tcp": {}, "8000/http": {}, "3000": {}, "1e3/tcp": {},
      } } }));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual(["80/tcp"]);
  });

  it.each([
    { manifests: [{ digest: "../../escape", platform: { os: "linux", architecture: "amd64" } }] },
    { manifests: [{ digest: manifestDigest, platform: { os: "windows", architecture: "amd64" } }] },
    { config: { digest: "https://untrusted.example/secret" } },
  ])("never fetches a path from malformed or incompatible metadata", async (body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json(body));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher, architecture: "amd64" })).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 404, 429, 500])("falls back for registry HTTP %s", async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
  });

  it("contains network errors and invalid JSON without leaking details", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("sensitive details"));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
    fetcher.mockResolvedValueOnce(new Response("invalid json"));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
  });

  it("caps advertised and chunked metadata size", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("{}", { headers: { "content-length": "1048577" } }));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
    const cancel = vi.fn();
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(600_000)); }, cancel,
    })));
    expect(await readRegistryImageExposedPorts("nginx", { fetcher })).toEqual([]);
    expect(cancel).toHaveBeenCalled();
  });

  it("bounds the entire lookup and cannot start more requests after timeout", async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const pending = readRegistryImageExposedPorts("nginx", { fetcher });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual([]);
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    release(token());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("shares one five-second budget across token and image requests", async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockImplementationOnce(() => new Promise(() => {}));
    const pending = readRegistryImageExposedPorts("nginx", { fetcher });
    await vi.advanceTimersByTimeAsync(4000);
    release(token());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual([]);
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });
});
