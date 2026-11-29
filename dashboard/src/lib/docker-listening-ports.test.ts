import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listContainers: vi.fn(), getContainer: vi.fn(), inspect: vi.fn(), exec: vi.fn(), start: vi.fn(), inspectExec: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class {
  listContainers = mocks.listContainers;
  getContainer = mocks.getContainer;
} }));

import { readServiceListeningPorts } from "./docker";

const app = "owned-app";
const labels = { "com.docker.swarm.service.name": app };
const allowed = new Set([app]);
const table = " sl local_address rem_address st\n 0: 00000000:0050 00000000:0000 0A 00000000:00000000\n";
const frame = (text: string) => {
  const body = Buffer.from(text);
  const header = Buffer.alloc(8); header[0] = 1; header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};
const detail = () => ({
  Id: "current", Config: { Labels: labels }, HostConfig: { NetworkMode: "bridge" },
  State: { Running: true, Paused: false, StartedAt: "2026-11-30T00:00:00Z" },
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listContainers.mockResolvedValue([{ Id: "current", Labels: labels, State: "running", Created: 200 }]);
  mocks.getContainer.mockReturnValue({ inspect: mocks.inspect, exec: mocks.exec });
  mocks.inspect.mockResolvedValue(detail());
  mocks.exec.mockResolvedValue({ start: mocks.start, inspect: mocks.inspectExec });
  mocks.start.mockImplementation(async () => Readable.from([frame(table)]));
  mocks.inspectExec.mockResolvedValue({ ExitCode: 0, Running: false });
});
afterEach(() => vi.useRealTimers());

describe("owned runtime listening ports", () => {
  it("reads only fixed procfs paths in a running owned container and rechecks its identity", async () => {
    expect(await readServiceListeningPorts(app, allowed)).toEqual({ listeningPorts: [80], reachablePorts: [80] });
    expect(mocks.listContainers).toHaveBeenCalledWith({ all: false, filters: { label: [`com.docker.swarm.service.name=${app}`] } });
    expect(mocks.exec).toHaveBeenCalledWith({
      Cmd: ["sh", "-c", "cat /proc/net/tcp && { [ ! -r /proc/net/tcp6 ] || cat /proc/net/tcp6; }"],
      AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false,
    });
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
  });

  it("requires the caller's allowlist before any Docker access", async () => {
    expect(await readServiceListeningPorts(app, new Set())).toBeNull();
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  it("selects the newest running exact owner, never prefix or stopped matches", async () => {
    mocks.listContainers.mockResolvedValue([
      { Id: "old", Labels: labels, State: "running", Created: 100 },
      { Id: "unrelated", Labels: { "com.docker.swarm.service.name": `${app}-other` }, State: "running", Created: 400 },
      { Id: "stopped", Labels: labels, State: "exited", Created: 300 },
      { Id: "current", Labels: labels, State: "running", Created: 200 },
    ]);
    await readServiceListeningPorts(app, allowed);
    expect(mocks.getContainer).toHaveBeenCalledExactlyOnceWith("current");
  });

  it.each(["host", "container:someone-else", undefined])("refuses shared or unknown network mode %s", async (mode) => {
    mocks.inspect.mockResolvedValue({ ...detail(), HostConfig: { NetworkMode: mode } });
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it.each([
    { Networks: { host: {} } },
    { SandboxKey: "/var/run/docker/netns/default" },
    { SandboxKey: "/run/docker/netns/default" },
    { SandboxKey: "/proc/1/ns/net" },
  ])("rejects host namespace attachment even with default network mode", async (NetworkSettings) => {
    mocks.inspect.mockResolvedValue({ ...detail(), HostConfig: { NetworkMode: "default" }, NetworkSettings });
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("discards observations if a host network is attached during the read", async () => {
    mocks.inspect.mockResolvedValueOnce(detail())
      .mockResolvedValueOnce({ ...detail(), NetworkSettings: { Networks: { host: {} } } });
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
  });

  it.each([
    { ...detail(), Id: "different" },
    { ...detail(), Config: { Labels: {} } },
    { ...detail(), State: { Running: false } },
    { ...detail(), State: { Running: true, Paused: true } },
  ])("rejects changed identity, ownership or running state before exec", async (state) => {
    mocks.inspect.mockResolvedValue(state);
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("discards observations if the container restarts during the read", async () => {
    mocks.inspect.mockResolvedValueOnce(detail()).mockResolvedValueOnce({ ...detail(), State: { ...detail().State, StartedAt: "later" } });
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
  });

  it("returns unavailable for missing containers, shell or procfs", async () => {
    mocks.listContainers.mockResolvedValueOnce([]);
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
    mocks.exec.mockRejectedValueOnce(new Error("shell unavailable"));
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
    mocks.inspectExec.mockResolvedValueOnce({ ExitCode: 1, Running: false });
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
  });

  it("bounds output without returning partial or raw socket data", async () => {
    mocks.start.mockImplementationOnce(async () => Readable.from([Buffer.alloc(128 * 1024 + 1)]));
    expect(await readServiceListeningPorts(app, allowed)).toBeNull();
    expect(mocks.inspectExec).not.toHaveBeenCalled();
  });

  it("bounds the complete Docker operation at five seconds", async () => {
    vi.useFakeTimers();
    mocks.inspect.mockImplementationOnce(() => new Promise(() => {}));
    const pending = readServiceListeningPorts(app, allowed);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("destroys a stalled procfs stream when the shared deadline expires", async () => {
    vi.useFakeTimers();
    const stream = new Readable({ read() {} });
    mocks.start.mockResolvedValueOnce(stream);
    const pending = readServiceListeningPorts(app, allowed);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    expect(stream.destroyed).toBe(true);
  });
});
