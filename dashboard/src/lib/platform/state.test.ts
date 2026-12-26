import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const pg = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
  release: vi.fn(),
}));
vi.mock("pg", () => ({
  Pool: class {
    query = pg.query;
    on() {}
    async connect() { return { query: pg.transaction, release: pg.release }; }
  },
}));

import { listScopes, readState, updateState } from "./state";

const initial = () => ({ count: 0, secret: "private-value" });
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_STORE_URL", undefined);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("process-local platform state", () => {
  it("isolates actors and feature namespaces without creating entries during reads", async () => {
    expect(await readState("schedule", "alice", initial)).toEqual(initial());
    expect(await listScopes("schedule")).toEqual([]);
    const result = await updateState("schedule", "alice", initial, draft => {
      draft.count = 3;
      return draft;
    });
    result.count = 9;
    const snapshot = await readState("schedule", "alice", initial);
    expect(snapshot.count).toBe(3);
    snapshot.count = 5;
    expect((await readState("schedule", "alice", initial)).count).toBe(3);
    expect(await readState("schedule", "bob", initial)).toEqual(initial());
    expect(await readState("schedules", "alice", initial)).toEqual(initial());
    expect(await listScopes("schedule")).toEqual(["alice"]);
    expect(await listScopes("schedules")).toEqual([]);
  });

  it("queues same-row writes, exposes only committed reads and rolls back on error", async () => {
    const updates = Array.from({ length: 12 }, () => updateState("queue", "actor", initial, async draft => {
      draft.count++;
      const previous = await readState("queue", "actor", initial);
      expect(previous.count).toBe(draft.count - 1);
      return draft.count;
    }));
    expect(await Promise.all(updates)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    await expect(updateState("queue", "actor", initial, draft => {
      draft.count = 99;
      throw new Error("Rejected update");
    })).rejects.toThrow("Rejected update");
    expect(await updateState("queue", "actor", initial, draft => ++draft.count)).toBe(13);
  });

  it("isolates actors even when a caller reuses nested initial defaults", async () => {
    const template = { entries: [] as string[] };
    await updateState("defaults", "alice", () => template, draft => draft.entries.push("private"));
    expect((await readState("defaults", "bob", () => template)).entries).toEqual([]);
    expect((await readState("defaults", "alice", () => template)).entries).toEqual(["private"]);
  });

  it("uses an ephemeral key in development and rejects a key change without overwriting state", async () => {
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", undefined);
    await updateState("temporary", "actor", initial, draft => ++draft.count);
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "different-key");
    await expect(updateState("temporary", "actor", initial, vi.fn())).rejects.toThrow("Platform storage is unavailable.");
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", undefined);
    expect((await readState("temporary", "actor", initial)).count).toBe(1);
  });

  it.each(["", "a/b", "a\0b", "../other", "a".repeat(257)])("rejects unsafe or ambiguous keys (%j)", async key => {
    await expect(readState("work", key, initial)).rejects.toThrow("Invalid platform state key");
    await expect(updateState(key, "actor", initial, vi.fn())).rejects.toThrow("Invalid platform state key");
    await expect(listScopes(key)).rejects.toThrow("Invalid platform state key");
  });
});

describe("Postgres platform state", () => {
  beforeEach(() => {
    vi.stubEnv("SWITCHYARD_STORE_URL", "postgres://example.invalid");
    pg.query.mockResolvedValue({ rows: [] });
    pg.transaction.mockImplementation(async (sql: string) => ({ rowCount: sql.startsWith("INSERT") ? 1 : 0 }));
  });

  async function insert() {
    await updateState("ops", "alice", initial, draft => ++draft.count);
    const call = pg.transaction.mock.calls.filter(([sql]) => sql.startsWith("UPDATE")).at(-1)!;
    return call[1][2] as Buffer;
  }

  it("persists encrypted bytes with a fresh nonce and authenticates the row identity", async () => {
    const envelope = await insert();
    expect(Buffer.isBuffer(envelope)).toBe(true);
    expect(envelope.includes("private-value")).toBe(false);
    expect(await insert()).not.toEqual(envelope);
    expect(pg.transaction.mock.calls[0][0]).toBe("BEGIN");
    expect(pg.transaction.mock.calls[1][0]).toContain("ON CONFLICT DO NOTHING");
    expect(pg.transaction.mock.calls.at(-1)?.[0]).toBe("COMMIT");
    expect(pg.release).toHaveBeenCalledWith(false);
    pg.query.mockResolvedValue({ rows: [{ envelope }] });
    expect((await readState("ops", "alice", initial)).count).toBe(1);
    await expect(readState("ops", "bob", initial)).rejects.toThrow("Platform storage is unavailable.");
    await expect(readState("dr", "alice", initial)).rejects.toThrow("Platform storage is unavailable.");
    envelope[envelope.length - 1] ^= 1;
    await expect(readState("ops", "alice", initial)).rejects.toThrow("Platform storage is unavailable.");
  });

  it("locks existing records before editing and rolls back rejected changes", async () => {
    const envelope = await insert();
    pg.transaction.mockClear().mockResolvedValue({ rowCount: 0, rows: [{ envelope }] });
    await expect(updateState("ops", "alice", initial, draft => {
      expect(draft.count).toBe(1);
      throw new Error("Denied.");
    })).rejects.toThrow("Denied.");
    expect(pg.transaction.mock.calls[2][0]).toContain("FOR UPDATE");
    expect(pg.transaction.mock.calls[3][0]).toBe("ROLLBACK");
    expect(pg.transaction).toHaveBeenCalledTimes(4);
    expect(pg.release).toHaveBeenCalledTimes(2);
  });

  it("enumerates only the requested namespace using bound parameters", async () => {
    pg.query.mockResolvedValue({ rows: [{ scope: "alice" }, { scope: "bob" }] });
    expect(await listScopes("dr")).toEqual(["alice", "bob"]);
    expect(pg.query).toHaveBeenLastCalledWith(expect.stringContaining("WHERE namespace = $1"), ["dr"]);
  });

  it("fails closed on missing keys, storage failures and failed rollback", async () => {
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", undefined);
    const callback = vi.fn();
    await expect(updateState("dr", "alice", initial, callback)).rejects.toThrow("Platform storage is unavailable.");
    expect(callback).not.toHaveBeenCalled();
    expect(pg.transaction).toHaveBeenLastCalledWith("ROLLBACK");
    pg.transaction.mockRejectedValue(new Error("private-driver-message"));
    await expect(updateState("dr", "alice", initial, callback)).rejects.toThrow("Platform storage is unavailable.");
    expect(pg.release).toHaveBeenLastCalledWith(true);
    pg.query.mockRejectedValue(new Error("private-driver-message"));
    await expect(readState("dr", "alice", initial)).rejects.toThrow("Platform storage is unavailable.");
  });
});
