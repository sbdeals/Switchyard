import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRecovery, RecoveryError, removeSchedule, runDueBackups, saveSchedule } from "./index";
import { changeRecovery } from "./state";
import type { BackupAdapter } from "./types";

vi.mock("server-only", () => ({}));

const input = { kind: "postgres", target: "orders-db", cron: "0 * * * *", keep: 1, enabled: true };
const sha256 = "a".repeat(64);
const receipt = { sha256, observedSha256: sha256 };
const first = new Date("2026-01-01T01:00:00Z");
const second = new Date("2026-01-01T02:00:00Z");
const third = new Date("2026-01-01T03:00:00Z");

function adapter() {
  return {
    create: vi.fn<BackupAdapter["create"]>().mockResolvedValue(receipt),
    remove: vi.fn<BackupAdapter["remove"]>().mockResolvedValue(undefined),
  };
}
let scope: string;
beforeEach(() => {
  scope = randomUUID();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "schedule-test");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:42:00Z"));
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("automatic encrypted backup schedules", () => {
  it.each(["postgres", "redis", "volume"])("saves, pauses and removes a %s schedule for one account", async kind => {
    const schedule = await saveSchedule(scope, { ...input, kind });
    expect(schedule).toMatchObject({
      kind, checksum: "SHA-256", encryption: "AES-256-GCM", nextRun: first.toISOString(),
      status: "waiting", retained: 0,
    });
    const id = schedule.id;
    const paused = await saveSchedule(scope, { ...input, kind, id, enabled: false });
    expect(paused.nextRun).toBeNull();
    const provider = adapter();
    await runDueBackups(scope, provider, first);
    expect(provider.create).not.toHaveBeenCalled();
    await expect(removeSchedule("someone-else", id)).rejects.toThrow(RecoveryError);
    await expect(saveSchedule("someone-else", { ...input, kind, id })).rejects.toThrow(RecoveryError);
    await expect(saveSchedule(scope, { ...input, kind, id, target: "other" })).rejects.toThrow(RecoveryError);
    await removeSchedule(scope, id);
    expect((await getRecovery(scope)).schedules).toEqual([]);
    expect(provider.remove).not.toHaveBeenCalled();
  });

  it.each([
    { cron: "* * * * *;rm" }, { cron: "0 1 31 2 *" }, { target: "file:///home" },
    { target: "a..b" }, { target: "db\n" }, { target: "-option" }, { target: "__proto__" },
    { target: "constructor" }, { target: "$(echo)" }, { kind: "mysql" },
    { keep: 0 }, { keep: 1.1 }, { keep: 101 }, { enabled: 1 }, { exporter: "/bin/sh" },
    JSON.parse('{"__proto__":{"polluted":true}}'),
  ])("rejects unsafe settings %j", async change => {
    await expect(saveSchedule(scope, { ...input, ...change })).rejects.toThrow(RecoveryError);
    expect((await getRecovery(scope)).schedules).toEqual([]);
  });

  it("claims a due schedule once and retains only verified copies", async () => {
    const provider = adapter();
    const { id } = await saveSchedule(scope, input);
    await runDueBackups(scope, provider, new Date(first.getTime() - 1));
    expect(provider.create).not.toHaveBeenCalled();
    await Promise.all([runDueBackups(scope, provider, first), runDueBackups(scope, provider, first)]);
    expect(provider.create).toHaveBeenCalledTimes(1);
    const copyId = provider.create.mock.calls[0][2];
    expect((await getRecovery(scope)).schedules[0]).toMatchObject({
      status: "verified", retained: 1, nextRun: second.toISOString(), latest: { id: copyId, sha256 },
    });
    await runDueBackups(scope, provider, third);
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect(provider.remove).toHaveBeenCalledExactlyOnceWith(scope, expect.objectContaining({ id }), copyId);
    expect((await getRecovery(scope)).schedules[0].retained).toBe(1);
  });

  it("prevents edits and deletes during export while allowing status inspection", async () => {
    const provider = adapter();
    const { id } = await saveSchedule(scope, input);
    let running = "";
    let changed = false;
    provider.create.mockImplementationOnce(async () => {
      running = (await getRecovery(scope)).schedules[0].status;
      await expect(removeSchedule(scope, id)).rejects.toThrow(RecoveryError);
      await expect(saveSchedule(scope, { ...input, id, keep: 2 })).rejects.toThrow(RecoveryError);
      changed = true;
      return receipt;
    });
    await runDueBackups(scope, provider, first);
    expect(running).toBe("running");
    expect(changed).toBe(true);
  });

  it("does not prune verified copies after a mismatch or expose exporter errors", async () => {
    const provider = adapter();
    await saveSchedule(scope, input);
    await runDueBackups(scope, provider, first);
    provider.create.mockResolvedValueOnce({ ...receipt, observedSha256: "0".repeat(64) });
    await runDueBackups(scope, provider, second);
    provider.create.mockRejectedValueOnce(new Error("secret-file-path"));
    await runDueBackups(scope, provider, third);
    const snapshot = await getRecovery(scope, { outcome: "failure" });
    expect(snapshot.audit).toHaveLength(2);
    expect(snapshot.schedules[0]).toMatchObject({ status: "failed", retained: 1 });
    expect(provider.remove).not.toHaveBeenCalled();
    expect(JSON.stringify(snapshot)).not.toContain("secret-file-path");
  });

  it("retries failed retention before creating additional copies", async () => {
    const provider = adapter();
    await saveSchedule(scope, input);
    await runDueBackups(scope, provider, first);
    provider.remove.mockRejectedValueOnce(new Error("locked")).mockRejectedValueOnce(new Error("locked"));
    await runDueBackups(scope, provider, second);
    expect((await getRecovery(scope)).schedules[0]).toMatchObject({ status: "failed", retained: 2 });
    await runDueBackups(scope, provider, third);
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect((await getRecovery(scope)).schedules[0]).toMatchObject({ status: "failed", retained: 2 });
    await runDueBackups(scope, provider, new Date("2026-01-01T04:00:00Z"));
    expect(provider.remove).toHaveBeenCalledTimes(4);
    expect((await getRecovery(scope)).schedules[0]).toMatchObject({ status: "verified", retained: 1 });
  });

  it("never prunes a reduced retention policy before a verified export", async () => {
    const provider = adapter();
    const { id } = await saveSchedule(scope, { ...input, keep: 2 });
    await runDueBackups(scope, provider, first);
    await runDueBackups(scope, provider, second);
    await saveSchedule(scope, { ...input, id });
    provider.create.mockRejectedValueOnce(new Error("unavailable"));
    await runDueBackups(scope, provider, third);
    expect(provider.remove).not.toHaveBeenCalled();
    expect((await getRecovery(scope)).schedules[0]).toMatchObject({ status: "failed", retained: 2 });
  });

  it("stops a retention retry when another worker takes the lease during storage I/O", async () => {
    const provider = adapter();
    await saveSchedule(scope, input);
    await runDueBackups(scope, provider, first);
    provider.remove.mockRejectedValueOnce(new Error("locked"));
    await runDueBackups(scope, provider, second);
    provider.remove.mockImplementationOnce(async () => {
      await changeRecovery(scope, state => {
        state.schedules[0].lease = { runId: randomUUID(), expires: third.getTime() + 3_600_000 };
      });
    });
    await runDueBackups(scope, provider, third);
    expect(provider.remove).toHaveBeenCalledTimes(2);
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect((await getRecovery(scope)).schedules[0].status).toBe("running");
  });

  it("reclaims an interrupted export only once its lease expires", async () => {
    const provider = adapter();
    await saveSchedule(scope, input);
    await changeRecovery(scope, state => {
      state.schedules[0].lease = { runId: randomUUID(), expires: second.getTime() };
    });
    await runDueBackups(scope, provider, first);
    expect(provider.create).not.toHaveBeenCalled();
    await runDueBackups(scope, provider, second);
    expect(provider.create).toHaveBeenCalledTimes(1);
  });
});
