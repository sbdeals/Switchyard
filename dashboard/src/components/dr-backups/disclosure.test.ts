import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BackupSchedule } from "@/lib/dr-backups/types";
import { BackupCenter } from "./BackupCenter";
import { Schedules } from "./Schedules";
import { AuditLog } from "./AuditLog";

const density = vi.hoisted(() => ({ mode: "simple" }));
vi.mock("@/components/platform/Density", () => ({ useDensity: () => density }));

const schedule: BackupSchedule = {
  id: "schedule", kind: "redis", target: "orders", cron: "0 2 * * SUN", keep: 4, enabled: true,
  nextRun: null, lastRun: null, status: "failed", retained: 0, encryption: "AES-256-GCM", checksum: "SHA-256",
};

function render(schedules: BackupSchedule[]) {
  return renderToStaticMarkup(createElement(Schedules, { schedules, scope: "test", save: vi.fn(), remove: vi.fn() }));
}

describe("backup guidance", () => {
  it("offers a keyboard-selectable mode and a collapsed explanation before recovery records load", () => {
    const html = renderToStaticMarkup(createElement(BackupCenter));
    expect(html).toContain('id="backup-mode"');
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toContain("Back up Everything");
    expect(html).toContain("Back up Data only");
    expect(html).toMatch(/<details><summary[^>]*>What does this store\?<\/summary>/);
    for (const text of ["databases", "file storage (volumes)", "app configuration", "environment variables",
      "workflows", "full logs", "Skipping logs", "smaller and faster"]) expect(html).toContain(text);
  });

  it("explains setup prerequisites and distinguishes an empty log from a failed integrity check", () => {
    const html = render([]);
    expect(html).toContain("Choose what to back up");
    expect(html).toContain("before enabling backups");
    expect(html).toContain("Unregistered targets will fail");
    const audit = (intact: boolean) => renderToStaticMarkup(createElement(AuditLog, { intact, audit: [] }));
    expect(audit(true)).toContain("Your first schedule");
    expect(audit(false)).toContain("Could not verify");
    expect(audit(false)).not.toContain("Your first schedule");
  });

  it("names familiar schedules and preserves custom expressions and failures in both modes", () => {
    for (const mode of ["simple", "pro"]) {
      density.mode = mode;
      const html = render([schedule]);
      expect(html).toContain(mode === "simple" ? "Sundays at 02:00 UTC" : "<code>0 2 * * SUN</code>");
      expect(html).toContain("Check the registered source");
      expect(html).toContain("Edit orders schedule");
      expect(render([{ ...schedule, cron: "33 1 * * 1-4" }])).toContain("<code>33 1 * * 1-4</code>");
    }
  });
});
