import { describe, expect, it } from "vitest";
import { sitesByDay } from "./sites";

const at = (text: string) => Date.parse(text);
const visit = (when: string, host: string, reason = "") => ({ at: at(when), host, allowed: !reason, reason });

describe("the sites the assistant's computer asked for", () => {
  // Newest first, as the notebook gives them.
  const visits = [
    visit("2026-12-26T00:30:00Z", "pypi.org"), visit("2026-12-26T00:20:00Z", "192.168.1.4", "This is inside your home network."),
    visit("2026-12-25T23:50:00Z", "github.com"), visit("2026-12-25T22:50:00Z", "pypi.org"), visit("2026-12-25T21:00:00Z", "pypi.org"),
  ];

  it("counts them per day of the person who looks, the last one first", () => {
    expect(sitesByDay(visits, "Europe/Rome").map(({ sites }) => sites.map(({ host, times }) => `${host} ${times}`))).toEqual([
      ["pypi.org 1", "192.168.1.4 1", "github.com 1"], ["pypi.org 2"],
    ]);
    expect(sitesByDay(visits, "America/New_York").map(({ sites }) => sites.map(({ host, times }) => `${host} ${times}`))).toEqual([
      ["pypi.org 3", "192.168.1.4 1", "github.com 1"],
    ]);
  });

  it("keeps what was refused apart from what was allowed, with the reason", () => {
    const [day] = sitesByDay([visit("2026-12-26T10:00:00Z", "x.test"), visit("2026-12-26T09:00:00Z", "x.test", "The internet is closed.")], "UTC");
    expect(day.sites).toEqual([
      { host: "x.test", allowed: true, reason: "", times: 1, last: at("2026-12-26T10:00:00Z") },
      { host: "x.test", allowed: false, reason: "The internet is closed.", times: 1, last: at("2026-12-26T09:00:00Z") },
    ]);
  });

  it("falls back to the time of the world for a zone nobody knows", () => {
    expect(sitesByDay(visits, "Mars/Olympus")).toEqual(sitesByDay(visits, "UTC"));
  });
});
