import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { info, request } = vi.hoisted(() => ({ info: vi.fn(), request: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class { info = info; } }));
vi.mock("./dokploy", () => ({ request }));

import { aboutThis, isNewer, newestVersion } from "./about";

const SERVER = { ServerVersion: "29.1.0", OperatingSystem: "Debian GNU/Linux 13 (trixie)", Architecture: "x86_64", NCPU: 4, MemTotal: 8_221_880_320 };
const fetched = vi.fn();

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_VERSION", "0.4.0");
  vi.stubGlobal("fetch", fetched);
  info.mockResolvedValue(SERVER);
  request.mockResolvedValue("v0.32.0");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe("what runs here", () => {
  it("names the versions and the computer, and nothing that belongs to the owner", async () => {
    expect(await aboutThis()).toEqual({
      version: "0.4.0", engine: "0.32.0", docker: "29.1.0",
      computer: "Debian GNU/Linux 13 (trixie), x86_64, 4 processors, 7.7 GB of memory", desktop: false,
    });
  });

  it("knows a computer with Docker Desktop, where one updates in another way", async () => {
    info.mockResolvedValue({ ...SERVER, OperatingSystem: "Docker Desktop", Architecture: "aarch64" });
    expect(await aboutThis()).toMatchObject({ desktop: true, computer: "Docker Desktop, aarch64, 4 processors, 7.7 GB of memory" });
  });

  it("shows the full installed beta version without checking for updates", async () => {
    vi.stubEnv("SWITCHYARD_VERSION", "1.2.1-beta.12");
    expect((await aboutThis()).version).toBe("1.2.1-beta.12");
    expect(fetched).not.toHaveBeenCalled();
  });

  it("says as much as it can when something doesn't answer", async () => {
    info.mockRejectedValue(new Error("no socket"));
    request.mockRejectedValue(new Error("down"));
    vi.stubEnv("SWITCHYARD_VERSION", "");
    expect(await aboutThis()).toEqual({ version: "dev", engine: null, docker: null, computer: null, desktop: false });
  });
});

describe("a newer version", () => {
  it("compares the numbers, not the letters", () => {
    expect(isNewer("0.10.0", "0.9.9")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
    expect(isNewer("0.4.0", "0.4.0")).toBe(false);
    expect(isNewer("0.3.9", "0.4.0")).toBe(false);
    // Built from the source: nobody can say.
    expect(isNewer("0.4.0", "dev")).toBe(false);
  });

  it("ranks the stable release above its own betas and below the next version's betas", () => {
    expect(isNewer("1.2.1", "1.2.1-beta.0")).toBe(true);
    expect(isNewer("1.2.1", "1.2.1-beta.12")).toBe(true);
    expect(isNewer("1.2.1", "1.2.0-beta.3")).toBe(true);
    expect(isNewer("1.2.1", "1.2.2-beta.1")).toBe(false);
    expect(isNewer("1.2.1", "1.2.1-beta.01")).toBe(false);
    expect(isNewer("1.2.1", "1.2.1-rc.1")).toBe(false);
    expect(isNewer("1.2.1-beta.2", "1.2.1-beta.1")).toBe(false);
  });

  it("asks where Switchyard is published, and tells it nothing", async () => {
    fetched.mockResolvedValue(Response.json({ name: "switchyard-cli", version: "0.4.1" }));
    expect(await newestVersion()).toBe("0.4.1");
    const [address, init] = fetched.mock.calls[0];
    expect(address).toBe("https://registry.npmjs.org/switchyard-cli/latest");
    expect(init.headers).toBeUndefined();
  });

  it("says so when it can't be asked, or answers something else", async () => {
    fetched.mockRejectedValue(new TypeError("fetch failed"));
    await expect(newestVersion()).rejects.toThrow(/connected to the internet/);
    for (const body of [{ version: "<script>" }, { version: "1.2.1-beta.1" }, { nothing: true }, null]) {
      fetched.mockResolvedValue(Response.json(body));
      await expect(newestVersion()).rejects.toThrow(/connected to the internet/);
    }
    fetched.mockResolvedValue(new Response("no", { status: 503 }));
    await expect(newestVersion()).rejects.toThrow(/connected to the internet/);
  });
});
