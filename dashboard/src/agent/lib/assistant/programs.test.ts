import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const box = vi.hoisted(() => ({ root: "", listed: "", ended: [] as object[], killed: [] as string[][] }));
vi.mock("../containers", () => ({
  runInBox: async (_name: string, words: string[], { user }: { user?: string } = {}) => {
    let out = box.listed;
    if (words[0] === "sh") box.killed.push([user!, ...words]);
    // The real script, but the only programs it gets to see are those of this test, and all of them are the assistant's.
    if (words[0] === "python3") out = user === "10001:10001" ? "" : spawnSync("python3", words.slice(1).map((word) => word.replaceAll("/proc/", `${box.root}/proc/`)), { encoding: "utf8" }).stdout;
    return { code: 0, out, err: "", bytes: Buffer.alloc(0) };
  },
}));
vi.mock("../core/end-programs", () => ({ endPrograms: async (what: object) => { box.ended.push(what); } }));

import { atWork, endWork, programs, type Work } from "./programs";

const ENGINE = `      1       0  10000 /sbin/docker-init -- sh -c umask 002 exec /opt/hermes/docker/entrypoint-dispatch.sh "$@" sh gateway run
      7       1  10000 /opt/hermes/.venv/bin/python -P -c import os, site, sys; sys.argv[0]='hermes'; from hermes_cli.main import main; sys.exit(main())
     90       7  10000 sh /opt/hermes/hermes_cli/process_supervisor.sh 7
   2430       0  10000 ps -ww -eo pid=,ppid=,uid=,args=
`;

it("only counts what isn't its engine", async () => {
  box.listed = ENGINE;
  expect(await programs()).toEqual([]);
  box.listed = `${ENGINE}     91       7  10000 /bin/bash -c npm run dev
     95       1  10000 node /opt/data/workspace/hermes_cli.main.js
    120       0  10001 sh -c umask 002; exec claude -p Build a page
`;
  expect(await programs()).toEqual([
    { pid: 91, user: 10_000, command: "/bin/bash -c npm run dev" },
    { pid: 95, user: 10_000, command: "node /opt/data/workspace/hermes_cli.main.js" },
    { pid: 120, user: 10_001, command: "sh -c umask 002; exec claude -p Build a page" },
  ]);
});

describe("what is at work there", () => {
  const MB = 1e6;
  let started: ChildProcess[] = [];
  const begin = (script: string, env: Record<string, string>) => new Promise<void>((resolve) => {
    const one = spawn("sh", ["-c", `${script}; echo written; exec sleep 60`], { cwd: box.root, env: { PATH: process.env.PATH!, ...env } });
    started.push(one);
    symlinkSync(`/proc/${one.pid}`, path.join(box.root, "proc", String(one.pid)));
    one.stdout.once("data", () => resolve());
  });
  /** A program as Linux describes it. */
  const pretend = (pid: number, parent: number, written: number, environ = "", name = "a (strange) name") => {
    const place = path.join(box.root, "proc", String(pid));
    mkdirSync(path.join(place, "fd"), { recursive: true });
    for (const [file, text] of Object.entries({
      stat: `${pid} (${name}) S ${parent} ${"0 ".repeat(17)}100 0 0`, io: `rchar: 1\nwrite_bytes: ${written}\ncancelled_write_bytes: 0\n`, environ,
    })) writeFileSync(path.join(place, file), text);
    symlinkSync(box.root, path.join(place, "cwd"));
    return place;
  };
  beforeEach(() => {
    box.root = mkdtempSync(path.join(tmpdir(), "programs-"));
    mkdirSync(path.join(box.root, "proc"));
    const uptime = path.join(box.root, "proc", "uptime");
    if (process.platform === "linux") symlinkSync("/proc/uptime", uptime);
    else writeFileSync(uptime, "1.00 0.00\n");
    Object.assign(box, { ended: [], killed: [] });
    started = [];
  });
  afterEach(() => {
    for (const one of started) one.kill("SIGKILL");
    rmSync(box.root, { recursive: true, force: true });
  });

  it("is told apart by the name it was started with, with what has already ended", async () => {
    if (process.platform === "linux") {
      const write = (name: string, mb: number) => `dd if=/dev/zero of=${name} bs=1000000 count=${mb} conv=fsync 2>/dev/null`;
      await begin(`${write("a.bin", 3)}; ${write("b.bin", 2)}`, { SWITCHYARD_JOB: "job_1" });
      await begin(`exec 8>>log.txt; ${write("log.txt", 2)}`, { SWITCHYARD_JOB: "job_1" });
      await begin(write("c.bin", 1), { SWITCHYARD_TERMINAL: "term_1" });
      await begin(write("d.bin", 1), { HERMES_SESSION_CHAT_ID: "local-a" });
      await begin("true", {});
    } else {
      // macOS has no /proc. Give the same reader the Linux entries and a real file to measure.
      pretend(8, 7, 5 * MB, "SWITCHYARD_JOB=job_1\0", "sleep");
      const writer = pretend(9, 7, 2 * MB, "SWITCHYARD_JOB=job_1\0");
      const log = path.join(box.root, "log.txt");
      writeFileSync(log, Buffer.alloc(2 * MB, 1));
      symlinkSync(log, path.join(writer, "fd", "8"));
      mkdirSync(path.join(writer, "fdinfo"));
      writeFileSync(path.join(writer, "fdinfo", "8"), "flags: 02001\n");
      pretend(10, 7, MB, "SWITCHYARD_TERMINAL=term_1\0");
      pretend(11, 7, MB, "HERMES_SESSION_CHAT_ID=local-a\0");
      pretend(12, 7, 0);
    }
    // The first program and the engine have written everything that anybody there ever has.
    pretend(1, 0, 900 * MB);
    pretend(7, 1, 800 * MB);
    pretend(4_194_301, 1, 50 * MB, "HERMES_SESSION_CHAT_ID=local-b\0");
    const all = await atWork();
    const seen = (kind: Work["kind"], id?: string) => all.find((one) => one.kind === kind && (!id || one.id === id))!;
    expect(all.map(({ kind, id }) => `${kind} ${kind === "unknown" ? "" : id}`).sort()).toEqual(["job job_1", "talk local-a", "talk local-b", "terminal term_1", "unknown "]);
    expect(seen("job").written / MB).toBeCloseTo(7, 0);
    expect(seen("job")).toMatchObject({ id: "job_1", user: "10000", program: "sleep", folder: box.root, file: { path: path.join(box.root, "log.txt") } });
    expect(seen("job").file!.bytes / MB).toBeCloseTo(2, 0);
    expect(Math.abs(Date.now() - seen("job").since)).toBeLessThan(30_000);
    expect(seen("terminal").written / MB).toBeCloseTo(1, 0);
    expect(seen("terminal").file).toBeNull();
    expect(seen("talk", "local-b")).toMatchObject({ written: 50 * MB, program: "a (strange) name" });
    expect(seen("unknown").written).toBe(0);
  });

  it("is ended under its name, and whatever has none by its number", async () => {
    const work: Work = { kind: "job", id: "job_1", user: "10001:10001", program: "dd", written: 1, since: 0, file: null, folder: "/workspace/shop" };
    expect(await endWork(work)).toBe(true);
    expect(box.ended).toEqual([{ container: "switchyard-assistant", user: "10001:10001", name: "SWITCHYARD_JOB", id: "job_1", signal: "KILL" }]);
    expect(await endWork({ ...work, kind: "unknown", id: "4194302", user: "10000" })).toBe(true);
    expect(box.killed).toEqual([["10000", "sh", "-c", 'kill -KILL "$1"', "sh", "4194302"]]);
    // It is still there, however often it is told.
    pretend(4_194_302, 1, 5);
    pretend(7, 1, 5);
    expect(await endWork({ ...work, kind: "unknown", id: "4194302", user: "10000" })).toBe(false);
  });
});
