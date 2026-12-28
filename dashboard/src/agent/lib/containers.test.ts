import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const remove = vi.hoisted(() => vi.fn<(id: string, options: object) => Promise<void>>().mockResolvedValue());
/** A pretend Docker, as the real ones were seen: 26 writes the option down and ignores it, 27 refuses it, 28 does it. */
const docker = vi.hoisted(() => ({ version: "28.0.4", api: "1.48", platform: "Docker Engine - Community", networks: new Map<string, object>(), made: 0, download: [] as object[], box: null as { State: { Running: boolean } } | null }));
vi.mock("dockerode", async () => {
  const { default: Modem } = await import("docker-modem");
  return { default: class {
    modem = new Modem();
    pull = async () => Readable.from(docker.download.map((line) => Buffer.from(`${JSON.stringify(line)}\r\n`)));
    version = async () => ({ ApiVersion: docker.api, Version: docker.version, Platform: { Name: docker.platform } });
    createContainer = async (Config: object) => { docker.box = { Config, State: { Running: true }, NetworkSettings: { Networks: {} } } as never; return { start: async () => {} }; };
    getContainer = (name?: string) => ({
      inspect: async () => (name === "switchyard-box" && docker.box) || Promise.reject(Object.assign(new Error("no such container"), { statusCode: 404 })),
      remove: (options: object) => remove(name!, options),
      start: async () => { throw Object.assign(new Error("container already started"), { statusCode: 304 }); },
    });
    getNetwork = (name: string) => ({ inspect: async () => docker.networks.get(name) ?? Promise.reject(Object.assign(new Error("no such network"), { statusCode: 404 })) });
    createNetwork = async ({ Name, Internal, Options = {} }: { Name: string; Internal: boolean; Options?: Record<string, string> }) => {
      docker.made++;
      const isolated = docker.api >= "1.48" && Object.keys(Options).length > 0;
      docker.networks.set(Name, { Name, Internal, Options, IPAM: { Config: [{ Subnet: "172.19.0.0/16", ...(isolated ? {} : { Gateway: "172.19.0.1" }) }] } });
    };
  } };
});

import { ensureBox, ensureNetwork, pullImage, removeDisposableBox } from "./containers";

const ISOLATED = { "com.docker.network.bridge.gateway_mode_ipv4": "isolated", "com.docker.network.bridge.gateway_mode_ipv6": "isolated" };
const close = (who?: string) => ensureNetwork("switchyard-test", { closed: true, who });

beforeEach(() => { Object.assign(docker, { version: "28.0.4", api: "1.48", platform: "Docker Engine - Community", made: 0 }); docker.networks.clear(); });

describe("a closed network", () => {
  it("is made once", async () => {
    expect(await close()).toMatchObject({ Internal: true, Options: ISOLATED });
    await close();
    expect(docker.made).toBe(1);
  });

  it("isn't even tried with a Docker that can't close it, and the owner reads what to do", async () => {
    Object.assign(docker, { version: "27.3.1", api: "1.47" });
    await expect(close("The assistant")).rejects.toMatchObject({
      name: "Refusal",
      message: "The assistant needs Docker 28 or newer, and this computer has Docker 27.3.1. With an older one it could reach the other programs here. Update Docker, then it can start.",
    });
    Object.assign(docker, { version: "26.1.4", api: "1.45", platform: "" });
    await expect(close()).rejects.toThrow("This needs Docker 28 or newer, and this computer has Docker 26.1.4.");
    expect(docker.made).toBe(0);
  });

  it("names Docker Desktop by the number that its owner sees", async () => {
    Object.assign(docker, { version: "27.4.0", api: "1.47", platform: "Docker Desktop 4.37.1 (178610)" });
    await expect(close("The assistant")).rejects.toThrow("The assistant needs Docker Desktop 4.39 or newer, and this computer has 4.37.1. With an older one it could reach the other programs here. Update it in its settings, under Software updates, then it can start.");
  });

  it("is what it says, also when it was there before", async () => {
    const says = (network: object) => { docker.networks.set("switchyard-test", { Internal: true, Options: ISOLATED, IPAM: { Config: [{ Subnet: "172.19.0.0/16" }] }, ...network }); };
    says({});
    await expect(close()).resolves.toBeDefined();
    // One that Docker 26 made keeps this computer in it after the update.
    says({ IPAM: { Config: [{ Subnet: "172.19.0.0/16", Gateway: "172.19.0.1" }] } });
    await expect(close()).rejects.toThrow("There is a network called switchyard-test on this computer that isn't closed off, so nothing was started in it. Remove it with “docker network rm switchyard-test”. Switchyard makes a new one.");
    for (const open of [{ Internal: false }, { Options: {} }, { Options: undefined }]) {
      says(open);
      await expect(close()).rejects.toThrow("isn't closed off");
    }
    expect(docker.made).toBe(0);
  });
});

describe("a download", () => {
  const layer = { id: "a1b2", status: "Downloading", progressDetail: { current: 1_000_000, total: 4_000_000 } };

  it("says how far it is", async () => {
    docker.download = [{ status: "Pulling from library/alpine", id: "3" }, layer, { id: "a1b2", status: "Pull complete" }, { status: "Status: Downloaded newer image for alpine:3" }];
    const note = vi.fn();
    await pullImage("alpine:3", note);
    expect(note.mock.calls.map(([words]) => words)).toEqual(["1 MB of 4 MB", "Unpacking it"]);
  });

  // Docker has said "200, here it comes" long before that.
  it("that breaks off isn't finished", async () => {
    docker.download = [layer, { errorDetail: { message: "write /var/lib/docker: no space left on device" }, error: "write /var/lib/docker: no space left on device" }];
    await expect(pullImage("alpine:3")).rejects.toThrow("no space left on device");
  });
});

it("a container that somebody else has just started runs", async () => {
  const box = { name: "switchyard-box", image: "alpine:3", networks: ["none"] };
  expect(await ensureBox(box)).toBe("created");
  // Between the two halves of a restart.
  docker.box!.State.Running = false;
  expect(await ensureBox(box)).toBe("started");
});

it("only has the check of its image when it does what the image is for", async () => {
  const checkOf = async (more: object) => {
    docker.box = null;
    await ensureBox({ name: "switchyard-box", image: "alpine:3", networks: ["none"], ...more });
    return (docker.box as unknown as { Config: { Healthcheck?: object } }).Config.Healthcheck;
  };
  expect(await checkOf({})).toBeUndefined();
  expect(await checkOf({ entrypoint: ["node"] })).toEqual({ Test: ["NONE"] });
});

it("makes an open network with any Docker", async () => {
  Object.assign(docker, { version: "24.0.9", api: "1.43" });
  expect(await ensureNetwork("switchyard-test")).toMatchObject({ Internal: false, Options: {} });
});

it("removes a disposable worker by its inspected ID only and tolerates Docker's automatic removal", async () => {
  const name = "switchyard-box";
  const info = {
    Id: "worker-id", Name: "/" + name, State: { Running: true },
    Config: { Labels: { "switchyard.managed": "true" } }, HostConfig: { AutoRemove: true, NetworkMode: "none" },
  };
  docker.box = null;
  await removeDisposableBox(name);
  for (const other of [
    { ...info, Config: { Labels: {} } }, { ...info, Name: "/" + name + "-old" },
    { ...info, HostConfig: { AutoRemove: false, NetworkMode: "none" } },
    { ...info, HostConfig: { AutoRemove: true, NetworkMode: "bridge" } },
  ]) {
    docker.box = other;
    await expect(removeDisposableBox(name)).rejects.toThrow();
  }
  expect(remove).not.toHaveBeenCalled();
  docker.box = info;
  await removeDisposableBox(name);
  expect(remove.mock.calls).toEqual([["worker-id", { force: true }]]);
  remove.mockRejectedValueOnce({ statusCode: 404 });
  await removeDisposableBox(name);
  docker.box = null;
});
