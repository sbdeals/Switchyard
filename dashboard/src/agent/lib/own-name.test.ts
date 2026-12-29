// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { isOwnName } from "./own-address";
import { giveTicket, ownName, takeTicket } from "./own-name";

beforeEach(() => { vi.stubEnv("SWITCHYARD_SESSION_SECRET", "own-name-test-secret"); });

it("each account has a name that stays the same and that nobody else can work out", () => {
  const name = ownName("Sam@example.test ");
  expect(isOwnName(name)).toBe(true);
  expect(ownName("sam@example.test")).toBe(name);
  // Whoever may sign in as well learns only their own.
  expect(ownName("kim@example.test")).not.toBe(name);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "another");
  expect(ownName("sam@example.test")).not.toBe(name);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "");
  expect(() => ownName("sam@example.test")).toThrow(/SWITCHYARD_SESSION_SECRET/);
});

it("a ticket works once, and only for a minute", () => {
  vi.useFakeTimers();
  const who = { session: "a=b", trusted: "c=d", email: "sam@example.test" };
  const there = new Headers({ host: `${ownName(who.email)}:3001` });
  const ticket = giveTicket(who);
  expect(ticket).toMatch(/^[\w-]{40,}$/);
  expect(takeTicket(ticket, there)).toEqual(who);
  expect(takeTicket(ticket, there)).toBeNull();
  for (const wrong of ["", "nonsense", null]) expect(takeTicket(wrong, there)).toBeNull();
  const late = giveTicket(who);
  vi.advanceTimersByTime(60_001);
  expect(takeTicket(late, there)).toBeNull();
  vi.useRealTimers();
});

it("a ticket in somebody else's link doesn't sign a browser in as them", () => {
  const who = { session: "a=b", email: "sam@example.test" };
  const come = (host: string, site?: string) => takeTicket(giveTicket(who), new Headers({ host, ...(site && { "sec-fetch-site": site }) }));
  expect(come(`${ownName(who.email)}:3001`, "cross-site")).toEqual(who);
  // A browser that can't open such a name stays where the sign-in page is. Older ones don't say where they come from.
  expect(come("localhost:3001", "same-origin")).toEqual(who);
  expect(come("127.0.0.1:3001")).toEqual(who);
  const lured: [string, string?][] = [
    ["localhost:3001", "cross-site"], ["localhost:3001", "same-site"], ["localhost:3001", "none"], [`${ownName("kim@example.test")}:3001`, "cross-site"],
    // No ticket is ever given for another address, and there browsers don't say where they come from.
    ["192.168.1.20:3001"], ["switchyard.example.com", "same-origin"], [""],
  ];
  for (const [host, site] of lured) expect(come(host, site), `${host} ${site}`).toBeNull();
});
