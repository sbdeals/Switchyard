import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listPgContainers, runPsqlCsv } from "../docker";

const mocks = vi.hoisted(() => ({
  listContainers: vi.fn(), getContainer: vi.fn(), exec: vi.fn(), demuxStream: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    listContainers = mocks.listContainers;
    getContainer = mocks.getContainer;
  },
}));

const target = { id: "task", identity: { user: "worker", db: "shop", password: "test-secret" } };
const options = { nullMarker: "NULL", readOnly: true, localOnly: true };
const sql = 'SELECT "stage" FROM ONLY "public"."events"';

// Model the demultiplexed buffers delivered by Docker. End the raw stream
// after listeners are attached, without opening a socket or using a timer.
function frames(stdout: Buffer[], stderr = "") {
  mocks.demuxStream.mockImplementation((stream: PassThrough, out: PassThrough, err: PassThrough) => {
    queueMicrotask(() => {
      for (const chunk of stdout) out.write(chunk);
      if (stderr) err.write(stderr);
      stream.resume();
      stream.end();
    });
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getContainer.mockReturnValue({ exec: mocks.exec, modem: { demuxStream: mocks.demuxStream } });
  mocks.exec.mockResolvedValue({
    start: async () => new PassThrough(),
    inspect: async () => ({ ExitCode: 0 }),
  });
  frames([]);
});

describe("Flowprint managed Postgres container", () => {
  const owner = "com.docker.swarm.service.name";
  const task = { Id: "task", Names: ["/shop.1.xyz"], State: "running", Image: "postgres:16", Labels: { [owner]: "shop" } };

  it("pins the exact Swarm service, even alongside a stack or Compose project with the same name", async () => {
    mocks.listContainers.mockResolvedValue([
      task,
      { ...task, Id: "other", Labels: { [owner]: "shop-old" } },
      { ...task, Id: "redis", Image: "redis:7" },
      { ...task, Id: "stack", Labels: { "com.docker.stack.namespace": "shop" } },
      { ...task, Id: "compose", Labels: { "com.docker.compose.project": "shop" } },
    ]);
    expect((await listPgContainers("shop", true)).map((item) => item.id)).toEqual(["task"]);
    expect(mocks.listContainers).toHaveBeenCalledWith({ all: false });
    expect((await listPgContainers("shop")).map((item) => item.id)).toEqual(["task", "stack", "compose"]);
  });

  it("leaves legacy name fallback to the existing Data tab", async () => {
    mocks.listContainers.mockResolvedValue([{ ...task, Labels: {} }]);
    expect(await listPgContainers("shop", true)).toEqual([]);
    expect(await listPgContainers("shop")).toHaveLength(1);
  });
});

describe("Flowprint local read-only psql", () => {
  it("pins the socket, disables service overrides and runs one bounded command without a shell", async () => {
    await runPsqlCsv(target, sql, options);
    expect(mocks.getContainer).toHaveBeenCalledExactlyOnceWith(target.id);
    const { Cmd, Env } = mocks.exec.mock.calls[0][0] as { Cmd: string[]; Env: string[] };
    expect(Cmd.slice(0, Cmd.indexOf("psql") + 1)).toEqual(["env", "-u", "PGSERVICE", "-u", "PGHOSTADDR", "psql"]);
    expect(Cmd).toEqual(expect.arrayContaining(["--host=/var/run/postgresql", "--port=5432", "-w", "-X"]));
    expect(Cmd.slice(-2)).toEqual(["--command", "/* Read-only query */\n" + sql]);
    expect(Cmd.join(" ")).not.toContain(target.identity.password);
    const settings = Env.find((item) => item.startsWith("PGOPTIONS="));
    for (const setting of ["default_transaction_read_only=on", "search_path=pg_catalog",
      "statement_timeout=5000", "lock_timeout=1000", "DateStyle=ISO", "TimeZone=UTC", "client_encoding=UTF8"]) {
      expect(settings).toContain(setting);
    }
  });

  it("refuses writes and libpq connection options before touching Docker", async () => {
    expect(await runPsqlCsv(target, sql, { ...options, readOnly: false })).toBeNull();
    for (const field of [{ db: "host=remote" }, { db: "postgresql://remote/db" }, { user: "--host=remote" }]) {
      const identity = { ...target.identity, ...field };
      expect(await runPsqlCsv({ ...target, identity }, sql, options)).toBeNull();
    }
    expect(mocks.getContainer).not.toHaveBeenCalled();
  });

  it("preserves split UTF-8 code points up to the exact byte budget", async () => {
    const text = "🚲,Réparé";
    const bytes = Buffer.from(text);
    frames(Array.from(bytes, (byte) => Buffer.from([byte])));
    expect(await runPsqlCsv(target, sql, { ...options, maxBytes: bytes.length }))
      .toEqual({ stdout: text, stderr: "", exitCode: 0, truncated: false });
  });

  it("limits combined stdout and stderr even when a single frame crosses the cap", async () => {
    frames([Buffer.from("123")], "456789");
    expect(await runPsqlCsv(target, sql, { ...options, maxBytes: 5 }))
      .toMatchObject({ stdout: "123", stderr: "45", truncated: true });
  });

  it.each(["close", "error"])("rejects a premature stream %s even if psql exited successfully", async (event) => {
    mocks.demuxStream.mockImplementation((stream: PassThrough, out: PassThrough) => {
      queueMicrotask(() => {
        out.write("incomplete");
        stream.destroy(event === "error" ? new Error("interrupted") : undefined);
      });
    });
    expect(await runPsqlCsv(target, sql, options)).toMatchObject({ exitCode: 0, truncated: true });
  });
});
