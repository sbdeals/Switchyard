import { describe, expect, it } from "vitest";
import { aboutProblem, ago, bytes, clock, duration, nextTimeText } from "./words";

const at = (text: string) => Date.parse(text);
/** Newer systems put a narrow space before AM and PM. */
const plain = (text: string) => text.replace(/\s/g, " ");

describe("words for times and sizes", () => {
  it("writes a time the way it is written there", () => {
    expect(plain(clock("18:05", "en-US"))).toBe("6:05 PM");
    expect(clock("08:00", "de-DE")).toBe("08:00");
  });

  it("says when something comes next, on the owner's clock", () => {
    const now = at("2026-12-26T22:30:00Z");
    const next = (time: string, zone: string) => plain(nextTimeText(at(time), now, zone, "en-US"));
    expect(next("2026-12-27T07:00:00Z", "Europe/Berlin")).toBe("tomorrow at 8:00 AM");
    // In Berlin it is still the 26th at that moment, in Tokyo already the 27th.
    expect(next("2026-12-26T22:45:00Z", "Europe/Berlin")).toBe("today at 11:45 PM");
    expect(next("2026-12-27T07:00:00Z", "Asia/Tokyo")).toBe("today at 4:00 PM");
    expect(next("2026-12-28T08:00:00Z", "Europe/Berlin")).toMatch(/^Monday, Dec 28 at 9:00 AM$/);
  });

  it("rounds what nobody needs to know exactly", () => {
    expect([duration(300), duration(14_200), duration(125_000), duration(1_200_000)]).toEqual(["< 1 s", "14 s", "2 min 5 s", "20 min"]);
    expect([duration(59_700), duration(119_700), duration(3_599_000), duration(5_400_000), duration(86_400_000)]).toEqual(["1 min", "2 min", "59 min", "1 h 30 min", "24 h"]);
    expect([bytes(41), bytes(423_000_000), bytes(1_450_000_000)]).toEqual(["41 B", "423 MB", "1.4 GB"]);
    const now = new Date(2026, 11, 26, 12).getTime();
    expect([ago(now - 10_000, now), ago(now - 300_000, now), ago(now - 3 * 3_600_000, now), ago(now - 20 * 3_600_000, now)]).toEqual(["just now", "5 min ago", "3 h ago", "yesterday"]);
  });
});

it("tells of an app that runs again, not of what was wrong with it", () => {
  const problem = {
    id: "trouble_1", kind: "crash", state: "looking", title: "“shop” keeps stopping", detail: "It stopped by itself 3 times in 5 minutes.", target: { kind: "service", id: "a", name: "shop" },
    openedAt: 0, updatedAt: 0, closedAt: null, conversationId: null,
  } as const;
  expect(aboutProblem(problem)).toEqual({ title: "“shop” keeps stopping", detail: "It stopped by itself 3 times in 5 minutes." });
  expect(aboutProblem({ ...problem, mended: true })).toMatchObject({ title: "“shop” runs again" });
  expect(aboutProblem({ ...problem, kind: "page", mended: true })).toMatchObject({ title: "“shop” opens again" });
});
