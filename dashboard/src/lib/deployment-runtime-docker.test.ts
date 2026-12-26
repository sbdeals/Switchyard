import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOYMENT_RUNTIME_BYTE_LIMIT, DEPLOYMENT_RUNTIME_CONTAINER_LIMIT } from "./deployment-runtime-logs";

const docker = vi.hoisted(() => ({ listContainers: vi.fn(), inspect: vi.fn(), getContainer: vi.fn(), dial: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class {
  listContainers = docker.listContainers;
  getContainer = docker.getContainer;
  modem = { dial: docker.dial };
} }));

import { readDeploymentRuntimeLogs } from "./docker";

const since = Date.parse("2026-11-01T10:00:00.500Z");
const until = Date.parse("2026-11-01T10:10:00.500Z");
const window = { since, until, containersUntil: until, live: false };
const allowed = new Set(["owned"]);
const owned = { Id: "retained", Names: ["/owned.1.retained"], Created: Math.floor(since / 1000) + 1, Labels: { "com.docker.swarm.service.name": "owned" } };
const info = { Created: new Date(since + 1000).toISOString(), Name: "/owned.1.retained", Config: { Labels: owned.Labels } };

beforeEach(() => {
  vi.resetAllMocks();
  docker.listContainers.mockResolvedValue([owned]);
  docker.getContainer.mockReturnValue({ inspect: docker.inspect });
  docker.inspect.mockResolvedValue(info);
  docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([
    Buffer.from("2026-11-01T10:00:00.100Z too early\n2026-11-01T10:00:01Z selected deployment\n2026-11-01T10:10:00.500Z next deployment\n"),
  ])));
});

afterEach(() => vi.useRealTimers());

describe("readDeploymentRuntimeLogs", () => {
  it("checks the authorization set before touching Docker", async () => {
    expect(await readDeploymentRuntimeLogs("foreign", window, allowed)).toEqual({ lines: [], containers: 0, truncated: false });
    expect(docker.listContainers).not.toHaveBeenCalled();
  });

  it("reads retained tasks with exact time bounds and no follow stream", async () => {
    const result = await readDeploymentRuntimeLogs("owned", window, allowed);
    expect(result).toEqual({ lines: [{ ts: since + 500, text: "selected deployment", stream: "unknown" }], containers: 1, truncated: false });
    expect(docker.listContainers).toHaveBeenCalledWith(expect.objectContaining({ all: true }));
    expect(docker.dial).toHaveBeenCalledWith(expect.objectContaining({
      path: "/containers/retained/logs?", method: "GET", isStream: true,
      options: expect.objectContaining({ follow: false, since: Math.floor(since / 1000), until: Math.ceil(until / 1000), tail: 2000 }),
    }), expect.any(Function));
  });

  it("never falls back to the older running container for a failed deployment", async () => {
    docker.listContainers.mockResolvedValue([{ ...owned, Created: Math.floor(since / 1000) - 300, State: "running" }]);
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.inspect).not.toHaveBeenCalled();
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rejects an older container from the same second after inspecting precise creation time", async () => {
    docker.listContainers.mockResolvedValue([{ ...owned, Created: Math.floor(since / 1000) }]);
    docker.inspect.mockResolvedValue({ ...info, Created: new Date(since - 100).toISOString() });
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rejects later rollout containers and containers with foreign ownership labels", async () => {
    docker.listContainers.mockResolvedValue([
      { ...owned, Created: Math.ceil(until / 1000) },
      { ...owned, Id: "foreign", Labels: { "com.docker.swarm.service.name": "owned-other" } },
    ]);
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rechecks exact ownership on inspect", async () => {
    docker.inspect.mockResolvedValue({ ...info, Config: { Labels: { "com.docker.swarm.service.name": "foreign" } } });
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it.each([
    ["before it is read", 404, "inspect"], ["while it is read", 404, "logs"], ["with its removal under way", 409, "logs"],
  ])("still shows the current container when Docker removes an old one %s", async (_when, statusCode, step) => {
    const gone = Object.assign(new Error("container unavailable"), { statusCode });
    docker.listContainers.mockResolvedValue([owned, { ...owned, Id: "removed", Created: owned.Created + 1 }]);
    docker.getContainer.mockImplementation((id) => ({ inspect: async () => {
      if (id === "removed" && step === "inspect") throw gone;
      return info;
    } }));
    const answer = docker.dial.getMockImplementation()!;
    docker.dial.mockImplementation((options, callback) => options.path.includes("removed") ? callback(gone) : answer(options, callback));
    expect(await readDeploymentRuntimeLogs("owned", window, allowed)).toMatchObject({ lines: [{ text: "selected deployment" }], containers: 1 });

    docker.listContainers.mockResolvedValue([{ ...owned, Id: "removed" }]);
    expect(await readDeploymentRuntimeLogs("owned", window, allowed)).toMatchObject({ lines: [], containers: 0 });
  });

  it("still reports other Docker errors", async () => {
    docker.dial.mockImplementation((_options, callback) => callback(Object.assign(new Error("log read failed"), { statusCode: 500 })));
    await expect(readDeploymentRuntimeLogs("owned", window, allowed)).rejects.toThrow("log read failed");
  });

  it("retains the selected task's resolved and historical env solely as server-side redaction inputs", async () => {
    docker.inspect.mockResolvedValue({ ...info, Config: {
      Labels: owned.Labels,
      Env: ["TOKEN=historical-secret", "SHARED_SECRET=resolved=shared-value", "PRIVATE_MULTILINE=first-line\nsecond-line", "EMPTY=", "UNSET",
        "NODE_ENV=production", "PORT=8080", "APP_NAME=node-express", "START_COMMAND=node server.js", "AUTH_MODE=production",
        "DATABASE_URL=postgres://postgres:historical-db-password@database:5432/app"],
    } });
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).secrets).toEqual([
      "historical-secret", "resolved=shared-value", "first-line\nsecond-line", "first-line", "second-line", "historical-db-password",
    ]);
  });

  it("limits context evidence to running tasks and masks ordinary and short resolved values", async () => {
    docker.inspect.mockResolvedValue({ ...info, Config: {
      Labels: owned.Labels, Env: ["PORT=8080", "PIN=2", "STRING=a=b", "UNSET", "EMPTY="],
    } });
    const result = await readDeploymentRuntimeLogs("owned", window, allowed, undefined, "context-graph");
    expect(docker.listContainers).toHaveBeenCalledWith(expect.objectContaining({ all: false }));
    expect(docker.dial).toHaveBeenCalledTimes(1);
    expect(result.secrets).toEqual(["8080", "2", "a=b"]);
  });

  it("requires a container ownership label for context even when the legacy name matches", async () => {
    docker.listContainers.mockResolvedValueOnce([{ ...owned, Labels: {} }]);
    const read = () => readDeploymentRuntimeLogs("owned", window, allowed, undefined, "context-graph");
    expect((await read()).containers).toBe(0);
    expect(docker.inspect).not.toHaveBeenCalled();
    docker.inspect.mockResolvedValueOnce({ ...info, Config: { Labels: {} } });
    expect((await read()).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rejects conflicting ownership labels on list and inspect while retaining actual stack tasks", async () => {
    const conflict = { ...owned.Labels, "com.docker.compose.project": "other" };
    const stack = { "com.docker.stack.namespace": "owned", "com.docker.swarm.service.name": "owned_worker" };
    const read = () => readDeploymentRuntimeLogs("owned", window, allowed, undefined, "context-graph");
    docker.listContainers.mockResolvedValueOnce([{ ...owned, Labels: conflict }]);
    expect((await read()).containers).toBe(0);
    expect(docker.inspect).not.toHaveBeenCalled();
    docker.inspect.mockResolvedValueOnce({ ...info, Config: { Labels: conflict } });
    expect((await read()).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
    docker.listContainers.mockResolvedValueOnce([{ ...owned, Labels: stack }]);
    docker.inspect.mockResolvedValueOnce({ ...info, Config: { Labels: stack } });
    expect((await read()).containers).toBe(1);
  });

  it("bounds bytes and drops a truncated credential-bearing log line", async () => {
    docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([
      Buffer.from(`2026-11-01T10:00:01Z TOKEN=${"secret".repeat(DEPLOYMENT_RUNTIME_BYTE_LIMIT)}`),
    ])));
    const result = await readDeploymentRuntimeLogs("owned", window, allowed);
    expect(result.truncated).toBe(true);
    expect(result.lines).toEqual([]);
  });

  it("omits partial context lines and bounds the claimed frame length before buffering payloads", async () => {
    const read = () => readDeploymentRuntimeLogs("owned", window, allowed, undefined, "context-graph");
    docker.dial.mockImplementationOnce((_options, callback) => callback(null, Readable.from([
      Buffer.from("2026-11-01T10:00:01Z healthy\n2026-11-01T10:00:02Z partial-credential"),
    ])));
    expect(await read()).toMatchObject({ truncated: true, lines: [{ text: "healthy" }] });
    docker.dial.mockImplementationOnce((_options, callback) => callback(null, Readable.from([
      Buffer.from([1, 0, 0, 0, 255, 255, 255, 255]),
    ])));
    await expect(read()).rejects.toThrow("Log frame too large.");
  });

  describe("when a log is too long to show", () => {
    type Line = { at: number; text: string; stderr?: boolean; unfinished?: boolean };
    const numbered = (count: number, width: number, name = "line", start = since + 1000): Line[] =>
      Array.from({ length: count }, (_, index) => ({ at: start + index, text: `${name} ${index + 1} ${"x".repeat(width)}` }));
    const tooLong = (at: number, bytes = DEPLOYMENT_RUNTIME_BYTE_LIMIT): Line => ({ at, text: "x".repeat(bytes) });
    const nameOf = ({ text }: { text: string }) => text.split(" ", 2).join(" ");

    /** Answers like Docker: cuts lines into pieces of 16 KB with the same time, takes the last
     * pieces, then sends the oldest of them first. A TTY has one stream, and no frames. */
    function serveLogs(logs: Record<string, Line[]>, tty = false) {
      docker.listContainers.mockResolvedValue(Object.keys(logs).map((Id, index) => ({ ...owned, Id, Created: owned.Created + index })));
      docker.dial.mockImplementation(({ path, options }, callback) => {
        const pieces = logs[path.split("/")[2]].flatMap(({ text, unfinished, ...line }) =>
          (`${text}${unfinished ? "" : "\n"}`.match(/[^]{1,16384}/g) ?? []).map((piece) => ({ ...line, piece })));
        const answer = Buffer.concat(pieces.slice(-options.tail)
          .filter(({ at }) => at >= options.since * 1000 && at <= options.until * 1000)
          .map(({ at, stderr, piece }) => {
            const content = Buffer.from(`${new Date(at).toISOString().replace("Z", "000000Z")} ${piece}`);
            const header = Buffer.from([stderr ? 2 : 1, 0, 0, 0, 0, 0, 0, 0]);
            header.writeUInt32BE(content.length, 4);
            return tty ? content : Buffer.concat([header, content]);
          }));
        // The network cuts the answer anywhere, also inside a frame's header.
        const chunks = Array.from({ length: Math.ceil(answer.length / 9_973) }, (_, index) => answer.subarray(index * 9_973, (index + 1) * 9_973));
        callback(null, Readable.from(chunks));
      });
    }
    const read = async () => {
      const result = await readDeploymentRuntimeLogs("owned", window, allowed);
      return { ...result, names: result.lines.map(nameOf) };
    };

    it.each([500, 1_000, 2_000])("keeps the newest lines (%i characters each)", async (width) => {
      serveLogs({ one: numbered(2_500, width) });
      const { names, truncated } = await read();
      expect(truncated).toBe(true);
      expect(names).toEqual(numbered(2_500, 0).slice(-names.length).map(nameOf));
      expect(names.length * width).toBeGreaterThan(DEPLOYMENT_RUNTIME_BYTE_LIMIT / 2);
    });

    it("asks Docker for older lines only when the newest ones leave room", async () => {
      const tails = () => docker.dial.mock.calls.map(([{ options }]) => options.tail);
      serveLogs({ one: numbered(400, 16_000) });
      const { names } = await read();
      expect(names).toEqual(numbered(400, 0).slice(-names.length).map(nameOf));
      expect(names.length * 16_000).toBeGreaterThan(DEPLOYMENT_RUNTIME_BYTE_LIMIT / 2);
      expect(tails()).toEqual([200]);

      docker.dial.mockClear();
      serveLogs({ one: numbered(400, 1_000) });
      expect((await read()).names).toHaveLength(400);
      expect(tails()).toEqual([200, 2_000]);
    });

    it("keeps older lines when the newest ones start with the rest of a line that is too long", async () => {
      serveLogs({ one: [...numbered(300, 3_000, "early"), tooLong(since + 3_000), ...numbered(170, 4_000, "late", since + 5_000)] });
      const { names } = await read();
      expect(names.slice(-170)).toEqual(numbered(170, 0, "late").map(nameOf));
      expect(names.filter((name) => name.startsWith("early")).length).toBeGreaterThan(100);
    });

    it("keeps the newest lines of every container, and gives unused room to the newest one", async () => {
      serveLogs({ first: numbered(20, 100, "first"), second: numbered(500, 200, "second", since + 5_000), third: numbered(2_500, 1_000, "third", since + 9_000) });
      const { names } = await read();
      for (const name of ["first 1", "first 20", "second 1", "second 500", "third 2500"]) expect(names).toContain(name);
      // An equal share would be room for 330 lines.
      expect(names.filter((name) => name.startsWith("third")).length).toBeGreaterThan(400);
    });

    it("keeps the newest lines when they are much longer than the older ones", async () => {
      serveLogs({ one: [...numbered(1_900, 50, "short"), ...numbered(100, 16_000, "long", since + 5_000)] });
      const { names } = await read();
      expect(names.at(-1)).toBe("long 100");
      expect(names.length).toBeGreaterThan(40);
    });

    it("keeps the newest lines before the next deployment started", async () => {
      serveLogs({ one: [...numbered(2_500, 1_000), ...numbered(600, 1_000, "later", until + 5_000)] });
      const { names } = await read();
      expect(names.at(-1)).toBe("line 2500");
      expect(names.length).toBeGreaterThan(400);
    });

    const early = numbered(10, 10, "early");
    const late = numbered(100, 10, "late", since + 5_000);
    it.each<[string, Line[]]>([
      ["first", [tooLong(since + 3_000), ...late]],
      ["in the middle", [...early, tooLong(since + 3_000), ...late]],
      ["last", [...early, ...late, tooLong(since + 9_000)]],
      ["last, without a line break", [...early, ...late, { ...tooLong(since + 9_000), unfinished: true }]],
    ])("shows all other lines when a line that is too long comes %s", async (_where, lines) => {
      for (const tty of [false, true]) {
        serveLogs({ one: lines }, tty);
        const { names, truncated } = await read();
        expect(truncated).toBe(true);
        expect(names).toEqual(lines.filter(({ text }) => text.includes(" ")).map(nameOf));
      }
    });

    it("shows the lines after a long one in each of several containers", async () => {
      const crash = (name: string, start: number) => [tooLong(start, 400_000), ...numbered(100, 10, name, start + 1)];
      serveLogs({ first: crash("first", since + 1_000), second: crash("second", since + 5_000), third: crash("third", since + 9_000) });
      const { names } = await read();
      expect(names.filter((name) => !name.startsWith("x")))
        .toEqual(["first", "second", "third"].flatMap((name) => numbered(100, 0, name).map(nameOf)));
    });

    it("keeps the newest line when it has no line break, or is the only one on its stream", async () => {
      const last = { at: since + 9_000, text: "Error: connect ECONNREFUSED" };
      for (const line of [{ ...last, unfinished: true }, { ...last, stderr: true }, { ...last, stderr: true, unfinished: true }]) {
        serveLogs({ one: [...numbered(2_500, 1_000), line] });
        const { names } = await read();
        expect(names.slice(-2)).toEqual(["line 2500", "Error: connect"]);
      }
    });
  });

  it("shows the container's lines when Docker sends a message of its own between them", async () => {
    const frame = (type: number, text: string) => {
      const header = Buffer.from([type, 0, 0, 0, 0, 0, 0, 0]);
      header.writeUInt32BE(text.length, 4);
      return Buffer.concat([header, Buffer.from(text)]);
    };
    docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([
      frame(3, "Error grabbing logs: unexpected EOF\n"), frame(1, "2026-11-01T10:00:01Z ready\n"),
      frame(3, "Error grabbing logs: unexpected EOF\n"), frame(2, "2026-11-01T10:00:02Z stopped\n"),
    ])));
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).lines.map(({ text }) => text)).toEqual(["ready", "stopped"]);
  });

  it("does not assign a timestamp to unscoped malformed log records", async () => {
    docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([Buffer.from("missing timestamp\n")])));
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).lines).toEqual([]);
  });

  it("cancels without contacting Docker when the request was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readDeploymentRuntimeLogs("owned", window, allowed, controller.signal)).rejects.toThrow("cancelled");
    expect(docker.listContainers).not.toHaveBeenCalled();
  });

  it("rejects a socket closed before the log response ends", async () => {
    docker.dial.mockImplementation((_options, callback) => {
      const stream = new PassThrough();
      callback(null, stream);
      setTimeout(() => stream.destroy(), 0);
    });
    await expect(readDeploymentRuntimeLogs("owned", window, allowed)).rejects.toThrow("closed before completion");
  });

  it("caps retained task reads and reports omitted tasks", async () => {
    docker.listContainers.mockResolvedValue(Array.from({ length: DEPLOYMENT_RUNTIME_CONTAINER_LIMIT + 5 }, (_, index) => ({
      ...owned, Id: `task-${index}`,
    })));
    const result = await readDeploymentRuntimeLogs("owned", window, allowed);
    expect(result.containers).toBe(DEPLOYMENT_RUNTIME_CONTAINER_LIMIT);
    expect(result.truncated).toBe(true);
    expect(new Set(docker.dial.mock.calls.map(([{ path }]) => path)).size).toBe(DEPLOYMENT_RUNTIME_CONTAINER_LIMIT);
  });

  it("aborts an in-flight response and destroys its socket stream", async () => {
    const controller = new AbortController();
    const stream = new PassThrough();
    docker.dial.mockImplementation((_options, callback) => {
      callback(null, stream);
      setTimeout(() => controller.abort(), 0);
    });
    await expect(readDeploymentRuntimeLogs("owned", window, allowed, controller.signal)).rejects.toThrow("cancelled");
    expect(stream.destroyed).toBe(true);
  });

  it("enforces one overall timeout and aborts a stalled Docker request", async () => {
    vi.useFakeTimers();
    docker.listContainers.mockImplementation(() => new Promise(() => {}));
    const read = readDeploymentRuntimeLogs("owned", window, allowed);
    const assertion = expect(read).rejects.toThrow("timed out");
    await vi.runAllTimersAsync();
    await assertion;
    expect(docker.listContainers.mock.calls[0][0].abortSignal.aborted).toBe(true);
    expect(docker.dial).not.toHaveBeenCalled();
  });
});
