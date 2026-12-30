import { describe, expect, it } from "vitest";
import type { CopyTest } from "@/agent/lib/backup/types";
import { andList, copyReason, copyTime, testedWhat, testText } from "./backup-words";

const NOW = Date.parse("2026-12-26T09:00:00Z");
// ago() uses the viewer's calendar. Keep both times on the same local day.
const noon = new Date(2026, 11, 26, 12).getTime();
const test = (change: Partial<CopyTest> = {}): CopyTest => ({ state: "ok", at: noon - 3 * 3_600_000, servers: 3, tables: 83, files: 1, what: "", why: "", ...change });

describe("what the page says about copies", () => {
  it("when", () => {
    expect(copyTime(Date.parse("2026-12-26T02:00:00Z"), NOW, "Europe/Berlin", "en-US")).toBe("today at 3:00 AM");
    expect(copyTime(Date.parse("2026-12-25T02:00:00Z"), NOW, "Europe/Berlin", "en-US")).toBe("yesterday at 3:00 AM");
    // The same moment is another day somewhere else.
    expect(copyTime(Date.parse("2026-12-26T02:00:00Z"), NOW, "America/New_York", "en-US")).toBe("yesterday at 9:00 PM");
    expect(copyTime(Date.parse("2026-12-20T02:00:00Z"), NOW, "UTC", "en-US")).toBe("Sunday, Dec 20 at 2:00 AM");
    // Without the year, one with a wrong clock looks like one from last summer.
    expect(copyTime(Date.parse("2027-06-01T03:00:00Z"), NOW, "UTC", "en-US")).toBe("Tuesday, Jun 1, 2027 at 3:00 AM");
    expect(copyTime(Date.parse("2025-12-30T03:00:00Z"), NOW, "UTC", "en-US")).toBe("Tuesday, Dec 30, 2025 at 3:00 AM");
    expect(copyTime(Date.parse("2026-12-31T20:00:00Z"), Date.parse("2026-12-31T23:30:00Z"), "Europe/Berlin", "en-US")).toBe("yesterday at 9:00 PM");
  });

  it("whether it was tested, and never that it is fine when it wasn't", () => {
    expect(testText(test(), noon)).toEqual({ good: true, text: "Tested: put back and opened, 3 h ago" });
    expect(testText(null, NOW)).toEqual({ good: null, text: "Not tested yet" });
    expect(testText(test({ state: "skipped" }), NOW).good).toBeNull();
    expect(testText(test({ state: "failed", what: "Shop database" }), NOW)).toEqual({ good: false, text: "The test failed: “Shop database” couldn't be opened" });
    expect(testText(test({ state: "failed" }), NOW).text).toBe("The test failed: it is damaged");
    expect(testedWhat(test(), true)).toBe("3 databases with 83 tables and 1 database file opened for the test, Switchyard’s own among them");
    expect(testedWhat(test({ servers: 0, tables: 0, files: 2 }), false)).toBe("2 database files opened for the test");
    expect(testedWhat(test({ servers: 0, tables: 0, files: 0 }), true)).toBe("");
  });

  it("why there is one", () => {
    const choices = [{ app: "shop-1", name: "Shop", project: "", kind: "app" as const, bytes: 1, gone: false, data: true }];
    expect(copyReason({ reason: "night", only: [], choices })).toBe("");
    expect(copyReason({ reason: "owner", only: [], choices })).toBe("made by hand");
    expect(copyReason({ reason: "before", only: [], choices })).toBe("how everything was before something was put back");
    expect(copyReason({ reason: "before", only: ["shop-1", "db"], choices })).toBe("how “Shop” and “db” were before something was put back");
    expect(andList(["a", "b", "c"])).toBe("a, b and c");
  });
});
