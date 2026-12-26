import { describe, expect, it } from "vitest";
import { generatePlaybook, sampleProfile, type PlaybookProfile } from "./playbook";

function plan(changes: Partial<PlaybookProfile> = {}) {
  return generatePlaybook({ ...sampleProfile, ...changes });
}

function blockers(changes: Partial<PlaybookProfile>) {
  const book = plan(changes);
  expect(book.ready).toBe(false);
  const checks = book.preflight.filter((item) => item.status === "blocker");
  expect(checks.length).toBeGreaterThan(0);
  for (const check of checks) expect(check.guidance.trim()).not.toBe("");
  return checks.map((item) => item.name).join(" ");
}

describe("cutover planning", () => {
  it("reproduces the self-hosted Supabase rehearsal from its exported profile", () => {
    const book = plan();
    expect(book).toMatchObject({
      dryRun: true, ready: true, method: "logical",
      profile: { target: "postgres-to-supabase" },
    });
    expect(book.preflight.some((check) => check.status === "blocker")).toBe(false);
    expect(generatePlaybook(JSON.parse(JSON.stringify(book.profile)))).toEqual(book);
    expect(book.rollback.length).toBeGreaterThan(0);
    expect(book.abortCriteria.length).toBeGreaterThan(0);
  });

  it("fits the logical rehearsal into the window while accounting for a full verification pass", () => {
    // 64 GiB at 250 MiB/s rounds up to five minutes per pass.
    const rehearsal = { sizeGiB: 64, throughputMiBps: 250, maxFreezeMinutes: 20 };
    const logical = plan(rehearsal);
    const dump = plan({ ...rehearsal, method: "dump" });
    expect(logical.estimate).toMatchObject({ transferMinutes: 5, freezeMinutes: 13 });
    expect(dump.estimate).toMatchObject({ transferMinutes: 5, freezeMinutes: 25 });
    expect(logical.ready).toBe(true);
    expect(dump.ready).toBe(false);
    expect(plan({ ...rehearsal, method: "dump", maxFreezeMinutes: 25 }).ready).toBe(true);
    expect(plan({ ...rehearsal, throughputMiBps: 10 }).ready).toBe(false);
  });

  it.each(["logicalEnabled", "replicaIdentityReady"] as const)(
    "falls back to dump when %s is false and blocks a forced logical cutover", (field) => {
      const profile = { [field]: false, maxFreezeMinutes: 120 };
      expect(plan({ ...profile, method: "auto" })).toMatchObject({ method: "dump", ready: true });
      expect(plan({ ...profile, method: "logical" })).toMatchObject({ method: "logical", ready: false });
      expect(blockers({ ...profile, method: "logical" })).toMatch(/logical|replica|wal/i);
    },
  );

  it.each([
    ["schemaReady", /schema/i],
    ["rolesReady", /role|privilege/i],
    ["rlsReady", /rls|row.level/i],
    ["bucketsReady", /storage|bucket/i],
  ] as const)("requires the %s attestation independently", (field, name) => {
    expect(blockers({ [field]: false })).toMatch(name);
  });

  it("blocks a downgrade or missing extension and allows a target with extra extensions", () => {
    expect(blockers({ sourceMajor: 16, targetMajor: 15 })).toMatch(/version|major/i);
    expect(blockers({ extensions: ["vector", "uuid-ossp"], availableExtensions: ["uuid-ossp"] }))
      .toMatch(/extension/i);
    expect(plan({ extensions: ["pgcrypto"], availableExtensions: ["vector", "pgcrypto"] }).ready).toBe(true);
  });

  it("requires testing the selected pooler and explicitly supports direct connections", () => {
    for (const pooler of ["pgbouncer", "supavisor"] as const) {
      expect(blockers({ pooler, poolerTested: false })).toMatch(/pool/i);
      expect(plan({ pooler, poolerTested: true }).ready).toBe(true);
    }
    expect(plan({ pooler: "direct", poolerTested: false }).ready).toBe(true);
  });

  it("keeps a blue-green app cutover independent of database replication and backup commands", () => {
    const app = plan({ target: "app", method: "auto", logicalEnabled: false, availableExtensions: [] });
    expect(app).toMatchObject({ method: "blue-green", ready: true, estimate: { transferMinutes: 0 } });
    expect(JSON.stringify(app.phases)).not.toMatch(/pg_dump|pg_restore|subscription|psql/i);
    expect(app.rollback.join(" ")).toMatch(/blue|source|previous/i);
    expect(plan({ target: "app", schemaReady: false }).ready).toBe(false);
    expect(plan({ target: "app", maxFreezeMinutes: 1 }).ready).toBe(false);
  });
});

describe("database operator runbooks", () => {
  it("includes Supabase-specific access and storage checks", () => {
    const checks = JSON.stringify(plan().preflight);
    for (const evidence of [
      /anon/i, /authenticated/i, /service_role/i, /superuser|rolsuper/i,
      /pg_policies|pg_policy/i, /buckets/i, /supavisor/i, /pg_extension/i,
    ]) expect(checks).toMatch(evidence);
  });

  it("requires replication evidence and sequence synchronization for the logical path", () => {
    const phases = JSON.stringify(plan({ method: "logical" }).phases);
    expect(phases).toMatch(/publication/i);
    expect(phases).toMatch(/subscription/i);
    expect(phases).toMatch(/lsn/i);
    expect(phases).toMatch(/sequence/i);
  });

  it("uses a portable backup and restore for standard Postgres without passwords in commands", () => {
    const book = plan({ target: "postgres-to-postgres", method: "dump", maxFreezeMinutes: 60 });
    expect(book).toMatchObject({ ready: true, method: "dump" });
    const commands = book.phases.flatMap((phase) => phase.commands).join("\n");
    expect(commands).toMatch(/pg_dump[\s\S]+pg_restore/);
    expect(commands).toMatch(/--no-owner/);
    expect(commands).not.toMatch(/CREATE SUBSCRIPTION|CREATE PUBLICATION|postgres(?:ql)?:\/\/|PGPASSWORD|--clean/i);
  });

  it.each(["logical", "dump"] as const)("gates %s traffic on row counts and content checksums", (method) => {
    const book = plan({ method, maxFreezeMinutes: 60 });
    const sql = book.verification.map((check) => check.sql).join("\n");
    expect(sql).toMatch(/count\s*\(\s*\*\s*\)/i);
    expect(sql).toMatch(/sha256|digest|md5/i);
    expect(sql).not.toMatch(/\b(?:update|insert|delete|truncate|drop|alter)\b/i);
    expect(book.abortCriteria.join(" ")).toMatch(/hash|checksum|count/i);
  });

  it("distinguishes a fast switch back to source from reconciliation after target writes", () => {
    const rollback = plan().rollback.join(" ");
    expect(rollback).toMatch(/source/i);
    expect(rollback).toMatch(/target/i);
    expect(rollback).toMatch(/reconcil|reverse/i);
    expect(rollback).toMatch(/write/i);
  });

  it("stops the logical stream and accounts for retained WAL before source writers resume", () => {
    const rollback = plan({ method: "logical" }).rollback;
    const stop = rollback.findIndex(step => /disable.*subscription.*workers.*slot.*WAL/i.test(step));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(stop).toBeLessThan(rollback.findIndex(step => step.includes("restore its writer access")));
    expect(plan({ method: "dump" }).rollback.join(" ")).not.toContain("sy_cutover");
  });
});

describe("profile input boundary", () => {
  it("rejects incomplete profiles, non-objects, prototype keys and extra properties", () => {
    const polluted = JSON.parse('{"__proto__":{"rolesReady":true}}');
    for (const input of [
      null, [], "postgres-to-supabase", {}, Object.create(sampleProfile),
      { ...sampleProfile, ...polluted }, { ...sampleProfile, constructor: {} },
      { ...sampleProfile, url: "https://127.0.0.1" },
    ]) {
      expect(() => generatePlaybook(input)).toThrow();
    }
    expect(Object.hasOwn(Object.prototype, "rolesReady")).toBe(false);
  });

  it("rejects coercions and non-finite or out-of-range estimates", () => {
    for (const invalid of [
      { logicalEnabled: "false" }, { rolesReady: 1 }, { bucketsReady: null },
      { sizeGiB: 0 }, { sizeGiB: 1_048_577 }, { sizeGiB: Infinity },
      { throughputMiBps: 0 }, { throughputMiBps: "10" }, { throughputMiBps: 65_537 },
      { maxFreezeMinutes: -1 }, { maxFreezeMinutes: 10_081 }, { maxFreezeMinutes: NaN },
      { sourceMajor: 13 }, { targetMajor: 100 }, { targetMajor: 15.1 },
    ]) {
      expect(() => generatePlaybook({ ...sampleProfile, ...invalid })).toThrow();
    }
  });

  it("never interpolates injected SQL, shell text or credentials into a playbook or diagnostic", () => {
    const marker = "private-canary";
    for (const invalid of [
      { target: "app; echo " + marker }, { method: "$(echo " + marker + ")" },
      { pooler: "pgbouncer\n" + marker }, { extensions: ["vector", "x'; SELECT '" + marker] },
      { availableExtensions: [{ value: marker }] },
      { connection: "postgres://operator:" + marker + "@localhost/db" },
    ]) {
      expect(() => generatePlaybook({ ...sampleProfile, ...invalid }))
        .toThrowError(expect.objectContaining({ message: expect.not.stringContaining(marker) }));
    }
  });
});
