import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NEW_PASSWORD, SHOW_PASSWORD, spareCodesFile, spareWords, WAY_BACK } from "./sign-in-words";

it("tells people to type what the guide tells them, too", () => {
  const guide = readFileSync(new URL("../../../../../docs/agent/safety.md", import.meta.url), "utf8").split(/\r?\n/);
  for (const line of [WAY_BACK, NEW_PASSWORD, SHOW_PASSWORD]) expect(guide).toContain(line);
});

describe("the file with the spare codes", () => {
  const text = spareCodesFile({ codes: ["a1B2c-D3e4F", "g5H6i-J7k8L"], email: "ada@example.test", address: "http://192.168.1.5:3001", day: new Date("2026-12-26T12:00:00Z") });
  it("says whose they are, what they are for and how they are used", () => {
    expect(text).toContain("Switchyard");
    expect(text).toContain("ada@example.test");
    expect(text).toContain("http://192.168.1.5:3001/login");
    expect(text).toContain("26");
    expect(text).toMatch(/works once/);
  });
  it("has each code on a line of its own, so that it can be copied with a double click", () => {
    expect(text.split("\n")).toEqual(expect.arrayContaining(["a1B2c-D3e4F", "g5H6i-J7k8L"]));
  });
  it("has the way back for somebody who used them all", () => {
    expect(text).toContain("reset-2fa.mjs");
    expect(text).toMatch(/On Linux, put sudo in front/);
  });
});

it("says how many spare codes are left once one was used", () => {
  expect([undefined, 10, 8, 1, 0].map(spareWords)).toEqual(["", "", "8 of the ten are left. ", "1 of the ten is left. ", "All ten are used up, so make new ones now. "]);
});
