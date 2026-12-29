import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readLogTail: vi.fn(), getExec: vi.fn(), listContainers: vi.fn(), getContainer: vi.fn(), inspect: vi.fn(), exec: vi.fn(), start: vi.fn(), inspectExec: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class {
  listContainers = mocks.listContainers;
  getContainer = mocks.getContainer;
  getExec = mocks.getExec;
} }));

import { readServicePortEvidence } from "./docker";
import { taskOf } from "./pretend-task";

const app = "owned-app";
const { Names, Labels: labels } = taskOf(app);
const allowed = new Set([app]);
const readEvidence = (allowlist = allowed) => readServicePortEvidence(app, allowlist, mocks.readLogTail);
const table = " sl local_address rem_address st\n 0: 00000000:0050 00000000:0000 0A 00000000:00000000\n";
const frame = (text: string) => {
  const body = Buffer.from(text);
  const header = Buffer.alloc(8); header[0] = 1; header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};
const detail = () => ({
  Id: "current", Config: { Labels: labels }, HostConfig: { NetworkMode: "bridge" },
  State: { Running: true, Paused: false, StartedAt: "2026-11-30T00:00:00.123456789Z" },
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.readLogTail.mockResolvedValue({ lines: [], truncated: false });
  mocks.listContainers.mockResolvedValue([{ Id: "current", Names, Labels: labels, State: "running", Created: 200 }]);
  mocks.getContainer.mockReturnValue({ inspect: mocks.inspect, exec: mocks.exec });
  mocks.inspect.mockResolvedValue(detail());
  mocks.exec.mockResolvedValue({ start: mocks.start, inspect: mocks.inspectExec });
  mocks.start.mockImplementation(async () => Readable.from([frame(table)]));
  mocks.inspectExec.mockResolvedValue({ ExitCode: 0, Running: false });
});
afterEach(() => vi.useRealTimers());

describe("owned runtime listening ports", () => {
  it("reads only fixed procfs paths in a running owned container and rechecks its identity", async () => {
    expect(await readEvidence()).toEqual({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
    expect(mocks.readLogTail).not.toHaveBeenCalled();
    expect(mocks.listContainers).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal), all: false, filters: { label: [`com.docker.swarm.service.name=${app}`] } });
    expect(mocks.exec).toHaveBeenCalledWith({
      Cmd: ["sh", "-c", "cat /proc/net/tcp && { [ ! -r /proc/net/tcp6 ] || cat /proc/net/tcp6; }"],
      AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, abortSignal: expect.any(AbortSignal),
    });
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
  });

  it("requires the caller's allowlist before any Docker access", async () => {
    expect(await readEvidence(new Set())).toBeNull();
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  it("shares an overlapping read only with authorized callers", async () => {
    const [first, denied, second] = await Promise.all([readEvidence(), readEvidence(new Set()), readEvidence()]);
    expect(first).toEqual({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
    expect(denied).toBeNull();
    expect(second).toEqual(first);
    expect(mocks.exec).toHaveBeenCalledTimes(1);
  });

  it("selects the newest running exact owner, never prefix or stopped matches", async () => {
    mocks.listContainers.mockResolvedValue([
      { Id: "old", Names, Labels: labels, State: "running", Created: 100 },
      { Id: "unrelated", ...taskOf(`${app}-other`), State: "running", Created: 400 },
      { Id: "stopped", Names, Labels: labels, State: "exited", Created: 300 },
      { Id: "current", Names, Labels: labels, State: "running", Created: 200 },
    ]);
    await readEvidence();
    expect(mocks.getContainer).toHaveBeenCalledExactlyOnceWith("current");
  });

  it.each(["host", "container:someone-else", undefined])("refuses shared or unknown network mode %s", async (mode) => {
    mocks.inspect.mockResolvedValue({ ...detail(), HostConfig: { NetworkMode: mode } });
    expect(await readEvidence()).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it.each([
    { Networks: { host: {} } },
    { SandboxKey: "/var/run/docker/netns/default" },
    { SandboxKey: "/run/docker/netns/default" },
    { SandboxKey: "/proc/1/ns/net" },
  ])("rejects host namespace attachment even with default network mode", async (NetworkSettings) => {
    mocks.inspect.mockResolvedValue({ ...detail(), HostConfig: { NetworkMode: "default" }, NetworkSettings });
    expect(await readEvidence()).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("discards observations if a host network is attached during the read", async () => {
    mocks.inspect.mockResolvedValueOnce(detail())
      .mockResolvedValueOnce({ ...detail(), NetworkSettings: { Networks: { host: {} } } });
    expect(await readEvidence()).toBeNull();
  });

  it.each([
    { ...detail(), Id: "different" },
    { ...detail(), Config: { Labels: {} } },
    { ...detail(), State: { Running: false } },
    { ...detail(), State: { Running: true, Paused: true } },
  ])("rejects changed identity, ownership or running state before exec", async (state) => {
    mocks.inspect.mockResolvedValue(state);
    expect(await readEvidence()).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("discards observations if the container restarts during the read", async () => {
    mocks.inspect.mockResolvedValueOnce(detail()).mockResolvedValueOnce({ ...detail(), State: { ...detail().State, StartedAt: "later" } });
    expect(await readEvidence()).toBeNull();
  });

  it("returns unavailable for missing containers, shell or procfs", async () => {
    mocks.listContainers.mockResolvedValueOnce([]);
    expect(await readEvidence()).toBeNull();
    mocks.exec.mockRejectedValueOnce(new Error("shell unavailable"));
    expect(await readEvidence()).toBeNull();
    mocks.inspectExec.mockResolvedValueOnce({ ExitCode: 1, Running: false });
    expect(await readEvidence()).toBeNull();
  });

  it("reads fallback logs only from the selected task's current start", async () => {
    mocks.exec.mockRejectedValue(new Error("No shell"));
    const lines = ["Listening on 5006"];
    mocks.readLogTail.mockResolvedValue({ lines, truncated: false });
    expect(await readEvidence()).toEqual({ logs: lines });
    expect(mocks.readLogTail).toHaveBeenCalledWith("current", "1795996800.123456789", expect.any(AbortSignal));
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
  });

  it("does not read fallback logs from stopped, Compose, or legacy same-name containers", async () => {
    mocks.listContainers.mockResolvedValue([
      { Id: "stopped", Names, Labels: labels, State: "exited" },
      { Id: "compose", Labels: { "com.docker.compose.project": app }, State: "running" },
      { Id: "unlabelled", Labels: {}, Names: [`/${app}`], State: "running" },
    ]);
    expect(await readEvidence()).toBeNull();
    expect(mocks.readLogTail).not.toHaveBeenCalled();
  });

  it("discards incomplete logs and logs from a container that just restarted", async () => {
    mocks.exec.mockRejectedValue(new Error("No shell"));
    const lines = ["Listening on 5006"];
    mocks.readLogTail.mockResolvedValueOnce({ lines, truncated: true });
    expect(await readEvidence()).toBeNull();
    mocks.readLogTail.mockResolvedValueOnce({ lines, truncated: false });
    mocks.inspect.mockResolvedValueOnce(detail()).mockResolvedValueOnce({ ...detail(), State: { ...detail().State, StartedAt: "later" } });
    expect(await readEvidence()).toBeNull();
  });

  it("bounds output without returning partial or raw socket data", async () => {
    mocks.start.mockImplementationOnce(async () => Readable.from([Buffer.alloc(128 * 1024 + 1)]));
    expect(await readEvidence()).toBeNull();
    expect(mocks.inspectExec).not.toHaveBeenCalled();
  });

  it("bounds the complete Docker operation at five seconds", async () => {
    vi.useFakeTimers();
    mocks.inspect.mockImplementationOnce(() => new Promise(() => {}));
    const pending = readEvidence();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("avoids starting another probe when an earlier Docker exec outlived its request", async () => {
    const command = "cat /proc/net/tcp && { [ ! -r /proc/net/tcp6 ] || cat /proc/net/tcp6; }";
    mocks.inspect.mockResolvedValue({ ...detail(), ExecIDs: ["previous"] });
    mocks.getExec.mockReturnValue({ inspect: async () => ({ Running: true, ProcessConfig: { arguments: ["-c", command] } }) });
    expect(await readEvidence()).toBeNull();
    expect(mocks.exec).not.toHaveBeenCalled();
    mocks.getExec.mockReturnValue({ inspect: async () => ({ Running: true, ProcessConfig: { arguments: [] } }) });
    expect(await readEvidence()).toEqual({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
  });

  it("destroys an exec stream that arrives after the request has timed out", async () => {
    vi.useFakeTimers();
    const stream = new Readable({ read() {} });
    let finishStart!: () => void;
    mocks.start.mockImplementation(() => new Promise((resolve) => { finishStart = () => resolve(stream); }));
    const pending = readEvidence();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    finishStart();
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.destroyed).toBe(true);
  });

  it("destroys a stalled procfs stream when the shared deadline expires", async () => {
    vi.useFakeTimers();
    const stream = new Readable({ read() {} });
    mocks.start.mockResolvedValueOnce(stream);
    const pending = readEvidence();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    expect(stream.destroyed).toBe(true);
  });
});
