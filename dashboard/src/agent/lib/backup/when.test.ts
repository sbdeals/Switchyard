import { describe, expect, it } from "vitest";
import { isDue, isZone, lastDue, nextDue, type Attempt } from "./when";

const at = (text: string) => Date.parse(text);
const HOUR = 3_600_000;

describe("the time for a copy", () => {
  it("is the owner's hour, wherever the computer thinks it is", () => {
    expect(lastDue(at("2026-07-10T12:00:00Z"), 3, "Europe/Berlin")).toBe(at("2026-07-10T01:00:00Z"));
    expect(nextDue(at("2026-07-10T12:00:00Z"), 3, "Europe/Berlin")).toBe(at("2026-07-11T01:00:00Z"));
    expect(lastDue(at("2026-07-10T00:30:00Z"), 3, "Europe/Berlin")).toBe(at("2026-07-09T01:00:00Z"));
    expect(lastDue(at("2026-07-10T12:00:00Z"), 22, "America/New_York")).toBe(at("2026-07-10T02:00:00Z"));
    expect(nextDue(at("2026-12-31T20:00:00Z"), 0, "Asia/Kolkata")).toBe(at("2027-01-01T18:30:00Z"));
    expect(lastDue(at("2026-07-10T01:00:00Z"), 3, "Europe/Berlin")).toBe(at("2026-07-10T01:00:00Z"));
  });

  it("comes once a night when the clocks change", () => {
    // Berlin: 02:00 doesn't exist on 28 March 2027, and exists twice on 25 October 2026.
    const spring = nextDue(at("2027-03-27T12:00:00Z"), 2, "Europe/Berlin");
    expect([at("2027-03-28T00:00:00Z"), at("2027-03-28T01:00:00Z")]).toContain(spring);
    const autumn = nextDue(at("2026-10-24T12:00:00Z"), 2, "Europe/Berlin");
    expect([at("2026-10-25T00:00:00Z"), at("2026-10-25T01:00:00Z")]).toContain(autumn);
    expect(nextDue(autumn, 2, "Europe/Berlin")).toBe(at("2026-10-26T01:00:00Z"));
  });

  it("falls back to this computer's clock for a zone nobody knows", () => {
    expect(lastDue(at("2026-07-10T12:00:00Z"), 3, "Middle/Earth")).toBeLessThanOrEqual(at("2026-07-10T12:00:00Z"));
    expect(["Europe/Berlin", "UTC", "Middle/Earth", "", null, 3].map(isZone)).toEqual([true, true, false, false, false, false]);
  });
});

describe("whether a copy has to be made now", () => {
  const now = at("2026-07-10T12:00:00Z"); // due at 01:00 UTC
  const ask = (attempts: Attempt[], change: Partial<Parameters<typeof isDue>[0]> = {}) => isDue({ now, on: true, hour: 3, zone: "Europe/Berlin", since: at("2026-07-01T00:00:00Z"), attempts, ...change });
  const good = (text: string): Attempt => ({ startedAt: at(text), good: true, night: true });
  const bad = (text: string): Attempt => ({ startedAt: at(text), good: false, night: true });

  it("a missed night is made up for, a night that worked is not repeated", () => {
    expect(ask([])).toBe(true);
    expect(ask([good("2026-07-09T01:00:10Z")])).toBe(true);
    expect(ask([good("2026-07-10T01:00:10Z")])).toBe(false);
    expect(ask([], { on: false })).toBe(false);
  });

  it("a copy the owner made after that time counts as well", () => {
    expect(ask([{ startedAt: at("2026-07-10T09:00:00Z"), good: true, night: false }])).toBe(false);
  });

  it("nobody missed a night before Switchyard was there", () => {
    expect(ask([], { since: at("2026-07-10T08:00:00Z") })).toBe(false);
    expect(ask([], { since: at("2026-07-10T08:00:00Z"), now: at("2026-07-11T01:00:30Z") })).toBe(true);
  });

  it("a date that is still to come says nothing: the clock was wrong, or it is now", () => {
    expect(ask([good("2027-06-01T01:00:10Z")])).toBe(true);
    expect(ask([bad("2027-06-01T01:00:10Z"), bad("2027-06-01T04:01:00Z")])).toBe(true);
    expect(ask([], { since: at("2027-06-01T08:00:00Z") })).toBe(true);
  });

  it("one that failed is tried once more, some hours later", () => {
    expect(ask([bad("2026-07-10T10:30:00Z")])).toBe(false);
    expect(ask([bad("2026-07-10T01:00:10Z")])).toBe(true);
    expect(ask([bad("2026-07-10T01:00:10Z"), bad("2026-07-10T04:01:00Z")])).toBe(false);
    expect(ask([bad("2026-07-10T01:00:10Z"), bad("2026-07-10T04:01:00Z")], { now: now + 14 * HOUR })).toBe(true);
    // What the owner tried by hand is not one of the two.
    expect(ask([bad("2026-07-10T01:00:10Z"), { startedAt: at("2026-07-10T04:01:00Z"), good: false, night: false }])).toBe(true);
  });
});
