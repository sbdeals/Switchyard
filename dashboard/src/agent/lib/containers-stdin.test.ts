import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { BoxInput } from "./containers";

const mock = vi.hoisted(() => ({ platform: "win32", exec: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("node:os", async (load) => ({ ...await load<typeof import("node:os")>(), platform: () => mock.platform }));
vi.mock("dockerode", () => ({ default: class {
  modem = { demuxStream() {} };
  getContainer = () => ({ inspect: async () => ({ Config: { Labels: { "switchyard.managed": "true" } } }), exec: mock.exec });
} }));

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); mock.exec.mockReset(); });

const command = ["node", "read.js", "a b", "$(printf literal)", ""];
async function execute(platform: string, socket: string, input?: Buffer, failure?: Error, onInput?: BoxInput) {
  mock.platform = platform;
  vi.stubEnv("DOCKER_SOCKET", socket);
  const { runInBox } = await import("./containers");
  const pipe = Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
  mock.exec.mockResolvedValue({
    start: async () => {
      setImmediate(() => failure ? pipe.emit("error", failure) : pipe.emit("end"));
      return pipe;
    },
    inspect: async () => ({ ExitCode: 17 }),
  });
  const result = await runInBox("test", command, { input, user: "65534:65534", onInput });
  expect(result.code).toBe(17);
  expect(mock.exec).toHaveBeenCalledOnce();
  return { pipe, options: mock.exec.mock.calls[0][0] };
}

it.each(["//./pipe/dockerDesktopLinuxEngine", "\\\\.\\pipe\\docker_engine"])("ends only the child's input on %s", async (socket) => {
  const input = Buffer.from("private bytes\0東京");
  const { pipe, options } = await execute("win32", socket, input);
  expect(options).toMatchObject({ AttachStdin: true, User: "65534:65534" });
  expect(options.Cmd.slice(-command.length - 1)).toEqual([String(input.length), ...command]);
  expect(JSON.stringify(options)).not.toContain("private bytes");
  expect(pipe.write).toHaveBeenCalledWith(input);
  expect(pipe.end).not.toHaveBeenCalled();
  expect(pipe.destroy).toHaveBeenCalledOnce();
});

it("distinguishes empty input from no input on a named pipe", async () => {
  const { options } = await execute("win32", "//./pipe/docker_engine", Buffer.alloc(0));
  expect(options.Cmd.slice(-command.length - 1)).toEqual(["0", ...command]);
});

it.each(["win32", "linux"])("leaves commands without input alone on %s", async (platform) => {
  const { pipe, options } = await execute(platform, platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock");
  expect(options).toMatchObject({ Cmd: command, AttachStdin: false });
  expect(pipe.write).not.toHaveBeenCalled();
});

it("uses the ordinary half-close on a Linux socket", async () => {
  const { pipe, options } = await execute("linux", "/var/run/docker.sock", Buffer.from("bytes"));
  expect(options).toMatchObject({ Cmd: command, AttachStdin: true });
  expect(pipe.end).toHaveBeenCalledOnce();
});

it("does not replay a command after a named pipe failure", async () => {
  await expect(execute("win32", "//./pipe/docker_engine", Buffer.from("bytes"), new Error("pipe lost"))).rejects.toThrow("pipe lost");
  expect(mock.exec).toHaveBeenCalledOnce();
});

it.each(["win32", "linux"])("delivers interactive lines on stdin, keeping them out of argv on %s", async (platform) => {
  const { pipe, options } = await execute(platform, platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock", undefined, undefined, (send) => {
    send("first");
    send("second");
    send(null);
  });
  expect(options).toMatchObject({ Cmd: command, AttachStdin: true });
  expect(pipe.write.mock.calls).toEqual([["first\n"], ["second\n"]]);
  expect(pipe.end).toHaveBeenCalledOnce();
  expect(pipe.destroy).toHaveBeenCalledOnce();
});

it("rejects attempts to frame and interact in the same call", async () => {
  await expect(execute("linux", "/var/run/docker.sock", Buffer.from("a"), undefined, vi.fn())).rejects.toThrow("either");
  expect(mock.exec).not.toHaveBeenCalled();
});
