import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boxState, removeBox, runInBox, startOnce, type BoxState } from "../containers";
import { withCoderWorker, type CoderWorker } from "./coder-worker";

vi.mock("server-only", () => ({}));
vi.mock("../containers", () => ({ boxState: vi.fn(), removeBox: vi.fn(), runInBox: vi.fn(), startOnce: vi.fn() }));
vi.mock("./runtime", () => ({ DATA_VOLUME: "data", HELPER_VOLUME: "helpers", CODER_PROXY_VOLUME: "proxy" }));

const ready = { running: true, image: "local:latest", imageId: "sha256:running-image" } as BoxState;
const job = { jobId: "job_id", folder: "My site", signal: new AbortController().signal };
const ran = (out: string, code = 0, err = "") => ({ code, out, err, bytes: Buffer.from(out) });
const identity = "0 12:987654321012345678 99:1234\n";
const mounted = () => vi.mocked(startOnce).mock.calls[0][0];
const run = vi.mocked(runInBox);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(boxState).mockResolvedValue(ready);
  vi.mocked(removeBox).mockResolvedValue();
  vi.mocked(startOnce).mockResolvedValue();
  run.mockImplementation(async (_name, words) => ran(words[0] === "python3" ? identity : "saved"));
});

describe("a coding worker", () => {
  it("runs commands only in a disposable offline container with one writable folder and the vendor executable", async () => {
    const command = ["sh", "-c", "printf '%s' 'a value'"];
    const input = Buffer.from("temporary input");
    const result = await withCoderWorker(job, async (worker) => {
      expect(worker.folder).toBe("/workspace/My site");
      return worker.run({ command, cwd: "src", input });
    });
    expect(result.out).toBe("saved");
    const box = mounted();
    expect(box).toMatchObject({
      image: ready.imageId, user: "10001:10001", groups: ["10002"], readOnly: true,
      networks: ["none"], autoRemove: true, init: true,
      tmpfs: { "/tmp": "uid=10001,gid=10001,mode=700,size=256m" },
      files: [
        { volume: "data", file: "workspace/My site", at: "/workspace/My site", write: true },
        { volume: "helpers", file: ".local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex", at: "/usr/local/bin/apply_patch", write: false },
      ],
    });
    for (const key of ["volumes", "folders", "capabilities", "ports", "devices", "hosts"]) expect(box).not.toHaveProperty(key);
    expect(Object.keys(box.env!).sort()).toEqual(["HOME", "LANG", "PATH", "TMPDIR", "XDG_RUNTIME_DIR"]);
    expect(JSON.stringify(box)).not.toMatch(/temporary input|\/home\/helper|SWITCHYARD_KEY|printf/);
    expect(run.mock.calls.map(([name]) => name)).toEqual(["switchyard-assistant", box.name, box.name]);
    const [, words, options] = run.mock.calls[2];
    expect(words.slice(0, 2)).toEqual(["env", "-i"]);
    expect(words.slice(-5)).toEqual(["/workspace/My site", "/workspace/My site/src", ...command]);
    expect(options).toMatchObject({ user: "10001:10001", input });
    expect(removeBox).toHaveBeenCalledWith(box.name);
  });

  it("selects only the allowed native ARM executable when the helper runs on arm64", async () => {
    run.mockResolvedValueOnce(ran("1" + identity.slice(1)));
    await withCoderWorker(job, async () => {});
    expect(mounted().files?.[1].file).toContain("codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex");
  });

  it("mounts only the door's web socket on a grant and keeps the worker off every network", async () => {
    await withCoderWorker({ ...job, internet: true }, async (worker) => {
      expect(worker.internet).toBe(true);
      return worker.run({ command: ["pwd"] });
    });
    const box = mounted();
    expect(box.networks).toEqual(["none"]);
    expect(box.volumes).toEqual({ proxy: "/coder-proxy:ro" });
    expect(box.entrypoint).toEqual(["node"]);
    expect(box.command![1]).toContain("/coder-proxy/web.sock");
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
      expect(box.env![key]).toBe("http://127.0.0.1:3128");
      expect(run.mock.calls[2][1]).toContain(`${key}=http://127.0.0.1:3128`);
    }
    expect(JSON.stringify(box)).not.toMatch(/SWITCHYARD_KEY|CONTROL_KEY|OPENAI_API_KEY|switchyard-assistant|\/home\/helper/);
  });

  it("refuses an unverified folder, executable, mount identity or architecture", async () => {
    const work = vi.fn();
    for (const invalid of [ran("", 1), ran("2 1:2 3:4"), ran("1 path")]) {
      run.mockResolvedValueOnce(invalid);
      await expect(withCoderWorker(job, work)).rejects.toThrow(/verified/);
    }
    expect(startOnce).not.toHaveBeenCalled();
    for (const changed of [identity.replace("12:", "10:"), identity.replace(":1234", ":1235")]) {
      run.mockResolvedValueOnce(ran(identity)).mockResolvedValueOnce(ran(changed));
      await expect(withCoderWorker(job, work)).rejects.toThrow(/changed/);
    }
    expect(work).not.toHaveBeenCalled();
    expect(removeBox).toHaveBeenCalledTimes(2);
  });

  it("doesn't start with an offline assistant or a mutable image reference alone", async () => {
    for (const state of [null, { ...ready, running: false }, { ...ready, imageId: "" }]) {
      vi.mocked(boxState).mockResolvedValueOnce(state);
      await expect(withCoderWorker(job, vi.fn())).rejects.toThrow(/not running/);
    }
    expect(startOnce).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("blocks path traversal, sibling folders and invalid arguments before launching commands", async () => {
    for (const folder of ["", "..", "other/app", "/workspace/site", "here\\else", "bad\0name", "a\nb", "a".repeat(61)]) {
      await expect(withCoderWorker({ ...job, folder }, vi.fn())).rejects.toThrow(/single folder/);
    }
    expect(run).not.toHaveBeenCalled();
    await withCoderWorker(job, async (worker) => {
      for (const cwd of ["../another", "/workspace/My site other", "/tmp", "here\\else", "bad\0name"]) {
        await expect(worker.run({ command: ["pwd"], cwd })).rejects.toThrow(/job folder/);
      }
      for (const command of [[], ["sh", "x\0y"]]) await expect(worker.run({ command })).rejects.toThrow(/command/);
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("removes the worker on failure and refuses later use", async () => {
    let saved!: CoderWorker;
    await expect(withCoderWorker(job, async (worker) => {
      saved = worker;
      throw new Error("stopped early");
    })).rejects.toThrow("stopped early");
    await expect(saved.run({ command: ["pwd"] })).rejects.toThrow(/already stopped/);
    expect(removeBox).toHaveBeenCalledTimes(1);
  });

  it.each(["job", "command"])("kills children immediately on %s cancellation", async (where) => {
    const stop = new AbortController();
    const signal = where === "job" ? stop.signal : job.signal;
    await expect(withCoderWorker({ ...job, signal }, async (worker) => {
      run.mockImplementationOnce(async () => {
        stop.abort(new Error("cancelled"));
        expect(removeBox).toHaveBeenCalledWith(mounted().name);
        return ran("late result");
      });
      return worker.run({ command: ["pwd"], signal: where === "command" ? stop.signal : undefined });
    })).rejects.toThrow("cancelled");
    expect(removeBox).toHaveBeenCalledTimes(1);
  });

  it("checks cancellation both before launching and after startup", async () => {
    const stop = new AbortController();
    const work = vi.fn();
    vi.mocked(startOnce).mockImplementationOnce(async () => stop.abort(new Error("cancelled")));
    const request = { ...job, signal: stop.signal };
    await expect(withCoderWorker(request, work)).rejects.toThrow("cancelled");
    await expect(withCoderWorker(request, work)).rejects.toThrow("cancelled");
    expect(startOnce).toHaveBeenCalledTimes(1);
    expect(removeBox).toHaveBeenCalledTimes(1);
    expect(work).not.toHaveBeenCalled();
  });
});

// Exercise the actual Linux directory checks against disposable files. The fake
// ELF header is only inspected. No Docker daemon or installed provider is used.
describe.runIf(process.platform === "linux")("worker path checks", () => {
  let root = "";
  const at = (path: string) => join(root, path);
  const patch = () => at("package/codex");
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "coder-worker-"));
    mkdirSync(at("workspace"));
    mkdirSync(dirname(patch()));
    writeFileSync(patch(), Buffer.from([127, 69, 76, 70]));
    chmodSync(patch(), 0o755);
    run.mockImplementation(async (_name, words, options) => {
      const [program, ...args] = words.map((word) => {
        if (word.startsWith("/home/helper/") || word === "/usr/local/bin/apply_patch") return patch();
        return word.startsWith("/workspace/") ? at(word) : word;
      });
      const { status, stdout, stderr } = spawnSync(program, args, { encoding: "utf8", input: options?.input });
      return ran(stdout ?? "", status ?? -1, stderr ?? "");
    });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("creates a new folder, writes stdin there and rejects a linked working directory", async () => {
    await withCoderWorker(job, async (worker) => {
      const command = ["python3", "-I", "-c", "import sys; open('saved.txt', 'wb').write(sys.stdin.buffer.read())"];
      const saved = await worker.run({ command, input: Buffer.from("file content") });
      expect(saved.code, saved.err).toBe(0);
      expect(readFileSync(at("workspace/My site/saved.txt"), "utf8")).toBe("file content");
      symlinkSync(root, at("workspace/My site/link"));
      expect((await worker.run({ command: ["pwd"], cwd: "link" })).code).not.toBe(0);
    });
  });

  it("rejects linked workspaces and executable paths", async () => {
    const folder = at("workspace/My site");
    symlinkSync(root, folder);
    await expect(withCoderWorker(job, vi.fn())).rejects.toThrow(/verified/);
    rmSync(folder);
    rmSync(patch());
    symlinkSync(process.execPath, patch());
    await expect(withCoderWorker(job, vi.fn())).rejects.toThrow(/verified/);
    expect(startOnce).not.toHaveBeenCalled();
  });
});
