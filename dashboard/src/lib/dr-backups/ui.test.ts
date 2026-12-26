import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLog, filterAudit } from "@/components/dr-backups/AuditLog";
import { BackupCenter, save } from "@/components/dr-backups/BackupCenter";
import { RestoreVerifier, restoreInput } from "@/components/dr-backups/RestoreVerifier";
import { Rotations } from "@/components/dr-backups/Rotations";
import { Schedules, scheduleInput } from "@/components/dr-backups/Schedules";
import type { AuditEvent, BackupSchedule, Rotation } from "./types";

const time = "2026-01-01T01:23:00.000Z";
const scope = "a".repeat(64);
const schedule: BackupSchedule = {
  id: "schedule-1", target: "shop", kind: "postgres", enabled: true, keep: 4, cron: "0 2 * * *",
  lastRun: null, nextRun: time, encryption: "AES-256-GCM", checksum: "SHA-256", status: "verified",
  retained: 1, latest: { id: "archive-1", timestamp: time, sha256: "b".repeat(64) },
};
const event: AuditEvent = {
  action: "backup.run", outcome: "success", actor: scope, sequence: 1, timestamp: time,
  target: "shop", hash: "c".repeat(64), previousHash: "0".repeat(64), metadata: { kind: "postgres" },
};

afterEach(() => vi.unstubAllGlobals());

describe("backup center", () => {
  it("starts in an accessible loading state without recovery data", () => {
    const html = render(createElement(BackupCenter));
    expect(html).toContain('role="status"');
    expect(html).toContain("Checking recovery records");
    expect(html).not.toContain("Generate key");
  });

  it("shows provisioning, retention, verification proof and named schedule controls", () => {
    const html = render(createElement(Schedules, { schedules: [schedule], scope, save: vi.fn(), remove: vi.fn() }));
    for (const text of [scope, "Postgres", "Redis", "Docker volume", "Copies to keep", "1 of 4 copies kept",
      "archive-1", "AES-256-GCM", "SHA-256", schedule.latest!.sha256, "Pause shop schedule", "Edit shop schedule",
      "Remove shop schedule", "Frequency (UTC)"]) expect(html).toContain(text);
    expect(html).toMatch(/<label[^>]*><span[^>]*>Service or volume name<\/span><input /);
  });

  it("submits a pause as a minimal same-origin JSON mutation without archive metadata", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", fetch);
    await save("schedules", { ...scheduleInput(schedule), enabled: false });
    expect(fetch).toHaveBeenCalledWith("/api/dr-backups/schedules", {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
      body: JSON.stringify({ id: schedule.id, kind: "postgres", target: "shop", cron: "0 2 * * *", keep: 4, enabled: false }),
    });
  });

  it.each(["postgres", "volume", "redis"] as const)("preserves UTC, links and independent checksums for %s", (kind) => {
    const form = new FormData();
    form.set("target", "2026-01-01T01:23");
    form.set("available", "5000");
    for (let i = 0; i < 2; i++) {
      form.set(`id-${i}`, `file-${i}`);
      form.set(`start-${i}`, `2026-01-01T0${i}:00`);
      form.set(`end-${i}`, `2026-01-01T0${i + 1}:00`);
      form.set(`bytes-${i}`, "1000");
      form.set(`manifest-${i}`, "b".repeat(64));
      form.set(`scan-${i}`, "e".repeat(64));
    }
    form.set("parent-1", "other");
    form.set("password", "unexpected");
    const payload = restoreInput(kind, 2, form);
    expect(payload.targetTime).toBe(time);
    expect(payload.chain[0]).toMatchObject({ type: "snapshot", parentId: null });
    expect(payload.chain[1]).toMatchObject({
      parentId: "other", type: kind === "postgres" ? "wal" : "incremental", bytes: 1000,
      sha256: "b".repeat(64), observedSha256: "e".repeat(64),
    });
    expect(JSON.stringify(payload)).not.toContain("unexpected");
  });

  it("communicates check failures in text, with no restore button", () => {
    const html = render(createElement(RestoreVerifier, { verify: vi.fn(), clear: vi.fn(), report: {
      dryRun: true, ready: false, segments: 1, requiredBytes: 12, availableBytes: 8,
      checks: [{ label: "Free space", passed: false, detail: "Add space." }],
    } }));
    expect(html).toContain("Dry run found problems");
    expect(html).toContain("Failed · Free space");
    expect(html).toContain("12 bytes needed");
    expect(html).toContain("Run dry check");
    expect(html).not.toContain(">Restore</button>");
  });

  it.each([
    ["generated", "Accept both keys"], ["dual-key", "Verify new key"], ["verified", "Switch to new key"],
    ["cutover", "Revoke old key"], ["revoked", "Start another rotation"],
  ] as const)("only offers the next action for %s, and never displays key bytes", (stage, step) => {
    const rotation: Rotation & { value: string } = {
      stage, name: "SIGNING", activeVersion: 1, updatedAt: time, value: "never-emit-this",
    };
    const html = render(createElement(Rotations, { rotations: [rotation], advance: vi.fn() }));
    expect(html).toContain(`aria-label="${step} for SIGNING"`);
    expect(html.match(/<button /g)).toHaveLength(2);
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(html).not.toContain(rotation.value);
    expect(html).not.toContain('type="password"');
  });

  it("locally combines audit search, action and outcome, hiding unverified rows", () => {
    const events: AuditEvent[] = [event, { ...event, sequence: 2, outcome: "failure" }];
    expect(filterAudit(events, { query: " SHOP ", action: "backup.run", outcome: "failure" })).toEqual([events[1]]);
    expect(filterAudit(events, { query: "run backup", action: "schedule.remove" })).toEqual([]);
    expect(filterAudit(events, { query: "run backup" })).toHaveLength(2);
    const html = render(createElement(AuditLog, { audit: events, intact: false }));
    expect(html).toContain("Could not verify");
    expect(html).not.toContain("shop");
  });

  it("escapes text and only presents allowed audit metadata in a labelled, scrollable table", () => {
    const injected = { ...event, target: "<script>unsafe()</script>", metadata: { kind: event.metadata.kind, token: "private-token" } };
    const html = render(createElement(AuditLog, { audit: [injected], intact: true }));
    expect(html).toContain("&lt;script&gt;unsafe()");
    expect(html).not.toContain("private-token");
    expect(html).toContain('aria-label="Security events"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('scope="col"');
    expect(html).toContain("Event chain verified");
  });
});
