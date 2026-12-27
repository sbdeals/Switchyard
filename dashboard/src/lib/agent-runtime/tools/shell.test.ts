import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceContextNode } from "../../context-graph/types";
import type { ToolContext } from "./contract";

const mocks = vi.hoisted(() => ({
  loadWorkspace: vi.fn(), listContainers: vi.fn(), getContainer: vi.fn(), inspect: vi.fn(),
  exec: vi.fn(), start: vi.fn(), inspectExec: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("../../dokploy", () => ({ loadWorkspace: mocks.loadWorkspace }));
vi.mock("dockerode", () => ({ default: class {
  listContainers = mocks.listContainers;
  getContainer = mocks.getContainer;
} }));
import { shellFingerprint, shellTools } from "./shell";

const run = shellTools.run_in_app;
const app = "Shop";
const command = "printf '%s\\n' \"$HOME\" | head\n\tprintf 'done'";
const input = { app, command };
const id = "c".repeat(64);
const appName = "shop-xyz";
const swarm = "com.docker.swarm.service.name";
const compose = "com.docker.compose.project";
const stack = "com.docker.stack.namespace";
const labels = { [swarm]: appName };
const task = { Id: id, Labels: labels, Names: ["/" + appName], State: "running" };
const detail = {
  Id: id, Config: { Labels: labels, Env: ["CURRENT=hot-runtime-value", "PIN=831"] },
  State: { Running: true, Paused: false, StartedAt: "2026-12-27T12:00:00Z" },
  Name: "/" + appName, HostConfig: { Privileged: false }, Mounts: [],
};
const scope = { projectId: "project", environmentId: "prod" };
const service = { id: "s1", ...scope, appName, kind: "application", serverId: null };
const node: ServiceContextNode = {
  trust: "data-only", serviceId: "s1", name: app, appName, kind: "application", environmentId: scope.environmentId,
  status: "done", health: "running", domains: [], dockerImage: null, sourceType: null, deployments: [],
  envShape: [], pending: { status: "unavailable", count: null },
};
let expectedStamp: string;
function context(target = node): ToolContext {
  const cursor = { graphRevision: "g", policyRevision: "p", sequence: 0, viewId: "v", snapshotId: "s" };
  return {
    ...scope, projectName: "Test", actorId: "user", role: "editor", driverId: "local-ollama", sessionId: "s", callId: "c",
    snapshot: { ...cursor, cursor, scope, services: [target], edges: [], logs: [], pendingChanges: node.pending, asOf: "" },
    service: vi.fn(() => target), environment: () => scope.environmentId, fields: {}, requestStatus: () => undefined,
    expectedStamp, signal: new AbortController().signal, redact: text => text.replaceAll("saved-value", "[REDACTED]"),
  };
}
function frame(body: string | Buffer, channel = 1) {
  const payload = Buffer.from(body);
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.loadWorkspace.mockResolvedValue({ services: [service] });
  mocks.listContainers.mockResolvedValue([task]);
  mocks.getContainer.mockReturnValue({ inspect: mocks.inspect, exec: mocks.exec });
  mocks.inspect.mockResolvedValue(detail);
  mocks.exec.mockResolvedValue({ start: mocks.start, inspect: mocks.inspectExec });
  mocks.start.mockImplementation(async () => Readable.from([frame("done")]));
  mocks.inspectExec.mockResolvedValue({ ExitCode: 0, Running: false, ContainerID: id });
  expectedStamp = await shellFingerprint(input, context());
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

describe("run_in_app scope", () => {
  it.each(["codex-cli", "claude-code", "gemini-cli", "openai-compatible", "local-ollama", "builtin",
    "ai-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "pool-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] as const)(
    "passes the reviewed script as a single sh argument for %s", async driverId => {
      const ctx = { ...context(), driverId };
      const result = await run(input, ctx);
      expect(result.ok).toBe(true);
      expect(result.text).toContain("> done");
      expect(ctx.service).toHaveBeenCalledExactlyOnceWith(app);
      expect(mocks.loadWorkspace).toHaveBeenCalledExactlyOnceWith({ scope, serviceIds: ["s1"], includeRuntime: false });
      expect(mocks.getContainer).toHaveBeenCalledExactlyOnceWith(id);
      expect(mocks.inspect).toHaveBeenCalledTimes(2);
      const signal = mocks.listContainers.mock.calls[0][0].abortSignal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(mocks.exec).toHaveBeenCalledExactlyOnceWith({
        Cmd: ["sh", "-c", expect.stringContaining('timeout -k 2 60 sh -c "$1"'), "sh", command],
        Privileged: false, AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, abortSignal: signal,
      });
      expect(mocks.exec.mock.calls[0][0].Cmd[2]).not.toContain(command);
      expect(mocks.start).toHaveBeenCalledExactlyOnceWith({ hijack: true, stdin: true, abortSignal: signal });
    });

  it.each([{}, { app }, { command }, { ...input, container: id }, { ...input, argv: ["sh"] },
    { app, command: ["echo"] }, { app: 3, command }, { app: " ", command }, { app: "x".repeat(121), command },
    ...["", " ", "a".repeat(2001), "echo x\0", "echo\rfoo", "ls \u202e/data", "a\u200bb"]
      .map(command => ({ app, command }))])("refuses invalid input %#", async value => {
    expect((await run(value, context())).ok).toBe(false);
    expect(mocks.loadWorkspace).not.toHaveBeenCalled();
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  it.each(["unknown", "member", "viewer"] as const)("denies the %s role before lookup", async role => {
    const ctx = { ...context(), role };
    await expect(shellFingerprint(input, ctx)).rejects.toThrow("Access denied");
    expect((await run(input, ctx)).ok).toBe(false);
    expect(mocks.loadWorkspace).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous name, deployment binding or out-of-scope target", async () => {
    const ctx = context();
    expect((await run(input, { ...ctx, service: () => { throw new Error("ambiguous"); } })).ok).toBe(false);
    expect((await run(input, { ...ctx, projectId: "other" })).ok).toBe(false);
    expect((await run(input, { ...ctx, environmentId: "other" })).ok).toBe(false);
    ctx.snapshot.services.push({ ...node, serviceId: "other" });
    expect((await run(input, ctx)).ok).toBe(false);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  it("binds review to the immutable ID and start time, and never launches during review", async () => {
    const ctx = context();
    expect(await shellFingerprint(input, ctx)).toMatch(/^[0-9a-f]{64}$/);
    expect((await run(input, { ...ctx, expectedStamp: undefined })).ok).toBe(false);
    expect((await run({ ...input, command: command + "\necho extra" }, ctx)).ok).toBe(false);
    mocks.inspect.mockResolvedValue({ ...detail, State: { ...detail.State, StartedAt: "2026-12-27T12:01:00Z" } });
    expect((await run(input, ctx)).ok).toBe(false);
    const replacement = "e".repeat(64);
    mocks.listContainers.mockResolvedValue([{ ...task, Id: replacement }]);
    mocks.inspect.mockResolvedValue({ ...detail, Id: replacement });
    expect((await run(input, ctx)).ok).toBe(false);
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("checks the exec is bound to this container before starting", async () => {
    mocks.inspectExec.mockResolvedValueOnce({ ContainerID: "other", Running: false });
    expect((await run(input, context())).ok).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("rejects a same-ID restart during exec creation", async () => {
    mocks.inspect.mockResolvedValueOnce(detail).mockResolvedValueOnce({
      ...detail, State: { ...detail.State, StartedAt: "2026-12-27T12:00:00.123456789Z" },
    });
    expect((await run(input, context())).ok).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("supports a single database container with a tmpfs and no host source", async () => {
    mocks.loadWorkspace.mockResolvedValue({ services: [{ ...service, kind: "database", engine: "postgres" }] });
    mocks.inspect.mockResolvedValue({ ...detail, Mounts: [{ Type: "tmpfs", Source: "", Destination: "/tmp" }] });
    const ctx = context({ ...node, kind: "database", engine: "postgres", health: "degraded" });
    ctx.expectedStamp = await shellFingerprint(input, ctx);
    expect((await run(input, ctx)).ok).toBe(true);
  });

  it.each(["unavailable", "checking", "not-running"] as const)("rejects %s placement despite a successful deploy", async health => {
    expect((await run(input, context({ ...node, health }))).ok).toBe(false);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });

  it.each([[], [service, service], ...[{ id: "other" }, { appName: "different" }, { kind: "compose" },
    { serverId: "remote" }, { serverId: undefined }, { projectId: "other" }, { environmentId: "other" }]
    .map(change => [{ ...service, ...change }])].map(services => ({ services })))(
    "checks fresh Dokploy identity before Docker access %#", async workspace => {
      mocks.loadWorkspace.mockResolvedValue(workspace);
      expect((await run(input, context())).ok).toBe(false);
      expect(mocks.listContainers).not.toHaveBeenCalled();
    });

  it.each([[], [task, { ...task, Id: "d".repeat(64) }], [{ ...task, State: "exited" }],
    [{ ...task, Id: "short" }], [{ ...task, Labels: {} }], [{ ...task, Labels: { [swarm]: appName + "-other" } }],
    [{ ...task, Labels: { ...labels, [stack]: "other" } }]].map(listed => ({ listed })))(
    "never guesses a container from a name, prefix, contradictory label or replica list %#", async ({ listed }) => {
      mocks.listContainers.mockResolvedValue(listed);
      expect((await run(input, context())).ok).toBe(false);
      expect(mocks.getContainer).not.toHaveBeenCalled();
    });

  it.each([{ Id: "d".repeat(64) }, { Name: "/switchyard" }, { State: { Running: false } },
    { State: { Running: true, Paused: true } }, { Config: { Labels: labels } },
    ...[{}, { [swarm]: "other" }, { [compose]: appName }, { ...labels, [stack]: "other" },
      { ...labels, "switchyard.managed": "true" }].map(Labels => ({ Config: { Labels, Env: [] } })),
    { HostConfig: { Privileged: true } }, { HostConfig: { PidMode: "host" } },
    { Mounts: [{ Source: "/var/run/docker.sock", Destination: "/sock" }] },
    { Mounts: [{ Source: "/var/run", Destination: "/host/run" }] },
    { Mounts: [{ Source: "/", Destination: "/host" }] }])("checks the actual container before exec %#", async change => {
    mocks.inspect.mockResolvedValue({ ...detail, ...change });
    expect((await run(input, context())).ok).toBe(false);
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it.each([{ [compose]: appName }, { [swarm]: appName + "_web", [stack]: appName }])(
    "can target one running Compose or stack container %#", async Labels => {
      mocks.loadWorkspace.mockResolvedValue({ services: [{ ...service, kind: "compose" }] });
      mocks.listContainers.mockResolvedValue([{ ...task, Labels }]);
      mocks.inspect.mockResolvedValue({ ...detail, Config: { Labels, Env: [] } });
      const ctx = context({ ...node, kind: "compose" });
      ctx.expectedStamp = await shellFingerprint(input, ctx);
      expect((await run(input, ctx)).ok).toBe(true);
    });
});

describe("run_in_app results", () => {
  it("keeps readable JSON and ordinary assignments while masking credential fields", async () => {
    mocks.start.mockResolvedValue(Readable.from([frame('{"count":42,"token":"sensitive-value"}\nPORT=8080')]));
    const { text } = await run(input, context());
    expect(text).toContain('{"count":42,"token":"[REDACTED]"}');
    expect(text).toContain("PORT=8080");
  });

  it("joins split UTF-8 and secrets within each stream before masking, stripping controls and quoting", async () => {
    const body = Buffer.from("✓ hot-runtime-");
    const bytes = Buffer.concat([frame(body.subarray(0, 1)), frame(body.subarray(1)), frame("saved-value 831", 2),
      frame("value\n\u001b[31merror\u001b[0m")]);
    mocks.start.mockResolvedValue(Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]));
    mocks.inspectExec.mockResolvedValue({ ExitCode: 17, Running: false, ContainerID: id });
    const { text, ok } = await run(input, context());
    expect(ok).toBe(false);
    expect(text).toContain("FAILED with code 17.");
    expect(text).toContain("> ✓ [REDACTED]\n> error\n> [REDACTED] [REDACTED]");
    expect(text).not.toMatch(/saved-value|hot-runtime-|831|\x1b/);
  });

  it("bounds both the input and quoted result without returning a partial raw line", async () => {
    mocks.start.mockResolvedValue(Readable.from([frame("ok\n" + "partial ".repeat(30_000))]));
    const { text } = await run(input, context());
    expect(text).toContain("> ok\nOutput truncated.");
    expect(text).not.toContain("partial");
    mocks.start.mockResolvedValue(Readable.from([frame("yes\n".repeat(45_000))]));
    const quoted = await run(input, context());
    expect(Buffer.byteLength(quoted.text)).toBeLessThanOrEqual(200_000);
    expect(quoted.text).toContain("Output truncated.");
  });

  it.each([{ ContainerID: "another" }, { Running: true }, { ExitCode: null }])(
    "never reports success on an uncertain outcome %#", async change => {
      mocks.inspectExec.mockResolvedValueOnce({ Running: false, ContainerID: id })
        .mockResolvedValueOnce({ ExitCode: 0, Running: false, ContainerID: id, ...change });
      expect((await run(input, context())).ok).toBe(false);
    });

  it("does not forward Docker errors or malformed streams, or retry a started command", async () => {
    mocks.start.mockRejectedValueOnce(new Error("internal-private-value"));
    mocks.start.mockResolvedValueOnce(Readable.from([frame("internal-private-value", 3)]));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run(input, context());
      expect(result.ok).toBe(false);
      expect(result.text).not.toContain("internal-private-value");
    }
    expect(mocks.exec).toHaveBeenCalledTimes(2);
  });

  it("reports the in-container timeout", async () => {
    mocks.inspectExec.mockResolvedValue({ ExitCode: 124, Running: false, ContainerID: id });
    expect(await run(input, context())).toMatchObject({ ok: false, text: expect.stringContaining("STOPPED after a minute") });
  });

  it("never starts a command if cancelled before dispatch or during exec creation", async () => {
    const controller = new AbortController();
    expect((await run(input, { ...context(), signal: AbortSignal.abort() })).ok).toBe(false);
    expect(mocks.listContainers).not.toHaveBeenCalled();
    mocks.exec.mockImplementation(async () => { controller.abort(); return { start: mocks.start }; });
    expect((await run(input, { ...context(), signal: controller.signal })).ok).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it.each(["cancel", "timeout"])("closes a live Docker stream on %s", async cause => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const stream = new PassThrough();
    mocks.start.mockResolvedValue(stream);
    const result = run(input, { ...context(), signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.start).toHaveBeenCalledOnce();
    if (cause === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(65_000);
    expect(await result).toMatchObject({ ok: false, text: expect.stringContaining(cause === "cancel" ? "cancelled" : "Timed out") });
    expect(stream.destroyed).toBe(true);
    expect(mocks.inspectExec).toHaveBeenCalledOnce();
  });

  it("times out a hung lookup and prevents a late response from launching anything", async () => {
    vi.useFakeTimers();
    let resolveLookup!: (result: unknown) => void;
    mocks.loadWorkspace.mockImplementation(() => new Promise(resolve => { resolveLookup = resolve; }));
    const result = run(input, context());
    await vi.advanceTimersByTimeAsync(65_000);
    expect(await result).toMatchObject({ ok: false, text: expect.stringContaining("Timed out") });
    resolveLookup({ services: [service] });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.listContainers).not.toHaveBeenCalled();
  });
});
