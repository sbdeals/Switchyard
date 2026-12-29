import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({
  listContainers: vi.fn(),
  logs: vi.fn(),
  getContainer: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    listContainers = docker.listContainers;
    getContainer = docker.getContainer;
  },
}));

import { followLogs, readRecentLogs, type FollowedLog, type LogLine } from "./docker";
import { taskOf } from "./pretend-task";

type One = { Id: string; Names: string[]; Labels: Record<string, string>; State?: string; Status?: string };
/** What Docker has, the newest first. */
let there: One[] = [];
const part = (name: string, about: Partial<One> = {}): One => ({ Id: name, Names: [`/cloud-${name}-1`], Labels: { "com.docker.compose.project": "cloud", "com.docker.compose.service": name }, ...about });
const ended = (code = 1): Partial<One> => ({ State: "exited", Status: `Exited (${code}) 2 hours ago` });

beforeEach(() => {
  vi.resetAllMocks();
  there = [{ Id: "test-id", Names: ["/logs-download-test.1.abc"], Labels: { "com.docker.swarm.service.name": "logs-download-test" } }];
  docker.listContainers.mockImplementation(async ({ all, filters }: { all?: boolean; filters?: { label?: string[] } } = {}) => there.filter(({ State = "running", Labels }) =>
    (all || State !== "exited") && (filters?.label ?? []).every((one) => Labels[one.split("=")[0]] === one.split("=")[1])).map((one) => ({ State: "running", Status: "Up 2 hours", ...one })));
  docker.getContainer.mockReturnValue({ logs: docker.logs });
});

describe("readRecentLogs exports", () => {
  it("guards the Docker lookup with the supplied ownership set", async () => {
    expect(await readRecentLogs("other-app", 1000, new Set(["logs-download-test"]))).toEqual([]);
    expect(docker.listContainers).not.toHaveBeenCalled();
    expect(docker.logs).not.toHaveBeenCalled();
  });

  it("passes the bounded tail to Docker and keeps timestamp and stream metadata", async () => {
    const body = Buffer.from("2026-10-26T12:34:56.000Z failed\n");
    const header = Buffer.alloc(8);
    header[0] = 2;
    header.writeUInt32BE(body.length, 4);
    docker.logs.mockResolvedValue(Buffer.concat([header, body]));
    expect(await readRecentLogs("logs-download-test", 1000, new Set(["logs-download-test"]))).toEqual([
      { ts: Date.parse("2026-10-26T12:34:56.000Z"), text: "failed", stream: "stderr" },
    ]);
    expect(docker.logs).toHaveBeenCalledWith({ follow: false, stdout: true, stderr: true, tail: 1000, timestamps: true });
  });

  /** What each container wrote, as Docker frames it. */
  const wrote = (logs: Record<string, [time: string, text: string][]>) => docker.getContainer.mockImplementation((id: string) => ({
    logs: async () => Buffer.concat(logs[id].map(([time, text]) => {
      const body = Buffer.from(`2026-12-26T10:00:${time}.000Z ${text}\n`);
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(body.length, 4);
      return Buffer.concat([header, body]);
    })),
  }));
  const read = async (tail?: number) => (await readRecentLogs("cloud", tail)).map(({ part, text }) => [part, text]);

  it("reads every part of an app in the order of time, and says which part it was", async () => {
    there = [part("worker"), part("web")];
    wrote({ worker: [["01", "waiting"], ["04", "job done"]], web: [["02", "GET /"], ["03", "ERROR no memory"]] });
    expect(await read()).toEqual([["worker", "waiting"], ["web", "GET /"], ["web", "ERROR no memory"], ["worker", "job done"]]);
  });

  it("knows the parts of a Swarm stack, too", async () => {
    there = ["web", "db"].map((part, at) => ({ Id: part, ...taskOf(`cloud_${part}`, { "com.docker.stack.namespace": "cloud" }, `cloud_${part}.1.${String(at).repeat(25)}`) }));
    wrote({ web: [["01", "GET /"]], db: [["02", "ready"]] });
    expect(await read()).toEqual([["web", "GET /"], ["db", "ready"]]);
  });

  it("needs no names for the copies of one app, or for an app with a single part", async () => {
    there = [1, 2].map((copy) => ({ Id: `copy-${copy}`, ...taskOf("cloud", {}, `cloud.${copy}.${String(copy).repeat(25)}`) }));
    wrote({ "copy-1": [["02", "second"]], "copy-2": [["01", "first"]] });
    expect(await read()).toEqual([[undefined, "first"], [undefined, "second"]]);
    there = [part("web", { Id: "copy-1" })];
    expect(await read()).toEqual([[undefined, "second"]]);
  });

  it("goes on when one part disappears while it reads", async () => {
    there = [part("web"), part("job")];
    docker.getContainer.mockImplementation((id: string) => ({ logs: async () => {
      if (id === "job") throw Object.assign(new Error("no such container"), { statusCode: 404 });
      return Buffer.from("2026-12-26T10:00:01.000Z GET /\n");
    } }));
    expect(await read()).toEqual([["web", "GET /"]]);
  });

  it("keeps the last words of a part that doesn't run any more, but not those of its older containers", async () => {
    there = [part("web"), part("worker", ended()), part("worker", { Id: "older", ...ended() }), part("web", { Id: "replaced", ...ended() }), part("never", { State: "created" })];
    wrote({ web: [["02", "GET /"]], worker: [["01", "ERROR no database"]] });
    expect(await read()).toEqual([["worker", "ERROR no database"], ["web", "GET /"]]);
  });

  it("tells what an app wrote before it stopped", async () => {
    there = [1, 2].map((round) => ({ Id: `round-${round}`, ...taskOf("cloud", {}, `cloud.1.${String(round).repeat(25)}`), ...ended() }));
    wrote({ "round-1": [["01", "ERROR no database"]] });
    expect(await read()).toEqual([[undefined, "ERROR no database"]]);
  });

  it("returns an empty log when there is no container", async () => {
    there = [];
    expect(await readRecentLogs("logs-download-test")).toEqual([]);
    expect(docker.logs).not.toHaveBeenCalled();
  });
});

describe("the log of an app that somebody looks at", () => {
  /** What each container writes. `write` goes to whoever follows it, `end` cuts them off. */
  const pens = new Map<string, { lines: string[]; readers: PassThrough[] }>();
  const at = (stamp: string) => { const [seconds, nanos = ""] = stamp.split("."); return `2026-12-26T10:00:${seconds}.${nanos.padEnd(9, "0")}Z`; };
  const pen = (id: string) => pens.get(id) ?? pens.set(id, { lines: [], readers: [] }).get(id)!;
  const write = (id: string, stamp: string, text: string) => { const line = `${at(stamp)} ${text}\n`; pen(id).lines.push(line); for (const one of pen(id).readers) one.write(line); };
  const end = (id: string) => { for (const one of pen(id).readers.splice(0)) one.end(); };
  const isUp = (id: string) => (there.find(({ Id }) => Id === id)?.State ?? "running") === "running";
  let shown: string[], stop: () => void;
  const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

  async function look(kept: LogLine[] = []) {
    stop = followLogs("cloud", 100, (log: FollowedLog) => {
      log.stream.on("data", (piece) => { for (const line of String(piece).split("\n").filter(Boolean)) {
        const [stamp, ...words] = line.split(" ");
        log.last = stamp;
        shown.push(`${log.stored ? "kept" : log.part ?? "-"}: ${words.join(" ")}`);
      } });
    }, async () => kept);
    await pass(1);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    pens.clear();
    shown = [];
    docker.getContainer.mockImplementation((id: string) => ({
      inspect: async () => ({ Config: { Tty: true } }),
      logs: async ({ since }: { since?: string }) => {
        const out = new PassThrough();
        const after = since ? at(new Date(Number(since.split(".")[0]) * 1000).toISOString().slice(17, 19) + "." + since.split(".")[1]) : "";
        for (const line of pen(id).lines) if (line >= after) out.write(line);
        if (isUp(id)) pen(id).readers.push(out);
        else out.end();
        return out;
      },
    }));
  });
  afterEach(() => { stop(); vi.useRealTimers(); });

  it("goes on when a part starts again and again, without saying anything twice or stopping the others", async () => {
    there = [part("web"), part("worker", { State: "restarting", Status: "Restarting (1) 5 seconds ago" })];
    write("worker", "01", "ERROR no database");
    await look();
    write("web", "02", "GET /");
    there[1].State = "running";
    write("worker", "03.000000001", "trying again");
    await pass(6);
    write("worker", "03.000000002", "ERROR no database");
    there[1].State = "restarting";
    end("worker");
    await pass(6);
    there[1].State = "running";
    write("worker", "04", "ready");
    await pass(6);
    write("web", "05", "GET /cart");
    await pass(1);
    expect(shown).toEqual(["worker: ERROR no database", "web: GET /", "worker: trying again", "worker: ERROR no database", "worker: ready", "web: GET /cart"]);
  });

  it("shows what starts later, and what takes the place of another one", async () => {
    there = [part("web")];
    write("web", "01", "hello");
    await look();
    there = [part("web", { Id: "web-2" }), part("db"), part("web", ended(0))];
    end("web");
    write("web-2", "02", "hello from the new version");
    write("db", "03", "ready");
    await pass(6);
    expect(shown).toEqual(["-: hello", "web: hello from the new version", "db: ready"]);
  });

  it("says when the app or a part of it doesn't run, with its last words, and goes on when it does again", async () => {
    there = [part("web"), part("worker", ended()), part("setup", ended(0))];
    write("worker", "01", "ERROR no database");
    write("setup", "00", "all set");
    await look();
    expect(shown.sort()).toEqual(["setup: all set", "worker: (It isn't running right now.)", "worker: ERROR no database"]);
    shown = [];
    there[0] = part("web", ended());
    end("web");
    await pass(20);
    expect(shown).toEqual(["-: (It isn't running right now.)"]);
    there = [part("web"), part("worker"), part("setup", ended(0))];
    write("web", "10", "GET /");
    write("worker", "11", "ready");
    await pass(6);
    expect(shown.slice(1)).toEqual(["web: GET /", "worker: ready"]);
  });

  it("goes on after Docker didn't answer for a while", async () => {
    there = [part("web")];
    await look();
    const { listContainers } = docker, answers = listContainers.getMockImplementation()!;
    listContainers.mockRejectedValue(new Error("connect ENOENT /var/run/docker.sock"));
    end("web");
    await pass(20);
    expect(shown).toEqual(["-: (Docker doesn't answer right now, so what comes can't be shown.)"]);
    listContainers.mockImplementation(answers);
    write("web", "10", "GET /");
    await pass(6);
    expect(shown.slice(1)).toEqual(["-: GET /"]);
  });

  it("asks Docker for nothing more once nobody looks", async () => {
    there = [part("web")];
    await look();
    stop();
    docker.listContainers.mockClear();
    await pass(60);
    expect(docker.listContainers).not.toHaveBeenCalled();
    expect(pen("web").readers.every(({ destroyed }) => destroyed)).toBe(true);
  });

  it("shows what was kept of an app that is gone, once, and goes on when it is back", async () => {
    there = [];
    await look([{ ts: 1, text: "ERROR no database" }]);
    await pass(20);
    expect(shown).toEqual(["kept: ERROR no database", "-: (It isn't running right now.)"]);
    there = [part("web")];
    write("web", "10", "GET /");
    await pass(6);
    expect(shown.slice(2)).toEqual(["-: GET /"]);
  });

  it("has the last words of an app that ran for less than a moment", async () => {
    there = [part("web", ended())];
    await look();
    write("web", "10", "ERROR no database");
    await pass(6);
    expect(shown).toContain("-: ERROR no database");
  });
});
