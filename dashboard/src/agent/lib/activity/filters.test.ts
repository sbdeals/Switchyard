import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listActivity, recordActivity } from "../core/activity";
import { closeDb } from "../core/db";
import type { Actor } from "../core/types";
import { feed } from "./feed";
import { ALL, addressOf, filterFrom, fits, nameFor, whoOf, type Filter } from "./filters";

vi.mock("server-only", () => ({}));
vi.mock("../dokploy", () => ({ request: vi.fn() }));

beforeEach(() => vi.stubEnv("SWITCHYARD_DB", ":memory:"));
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

const ME = ["sam@example.test", "Sam"];

describe("a view that can be linked", () => {
  it.each<[Partial<Filter>, string]>([
    [{}, ""],
    [{ who: "me" }, "?who=me"],
    [{ who: "agent:Claude Code", failed: true }, "?who=agent%3AClaude+Code&failed=1"],
    [{ app: "a1", looks: true }, "?app=a1&looks=1"],
    [{ who: "owner:A & B: \u201cx\u201d?" }, "?who=owner%3AA+%26+B%3A+%E2%80%9Cx%E2%80%9D%3F"],
  ])("%o is %s, and back", (change, address) => {
    const filter = { ...ALL, ...change };
    expect(addressOf(filter)).toBe(address);
    expect(filterFrom(new URLSearchParams(address))).toEqual(filter);
  });

  it.each(["?who=nobody:x&failed=yes&looks=&other=1", "?who=agent", "?who=system:"])("shows everything for an address that means nothing: %s", (address) => {
    expect(filterFrom(new URLSearchParams(address))).toEqual(ALL);
  });
});

describe("who did it", () => {
  it("is You for the person who looks, by name or by address, and the name for everybody else", () => {
    expect(nameFor({ kind: "owner", name: "sam@example.test" }, ME)).toBe("You");
    expect(nameFor({ kind: "owner", name: "Sam" }, ME)).toBe("You");
    expect(nameFor({ kind: "owner", name: "Alex" }, ME)).toBe("Alex");
    // An assistant that calls itself like the owner is still not the owner.
    expect(nameFor({ kind: "agent", name: "Sam" }, ME)).toBe("Sam");
    expect(whoOf({ kind: "owner", name: "Sam" }, ME)).toBe("me");
    expect(whoOf({ kind: "assistant", name: "Friday" }, ME)).toBe("assistant");
    expect(whoOf({ kind: "agent", name: "Sam" }, ME)).toBe("agent:Sam");
  });
});

describe("the page and the server", () => {
  it("agree about every entry under every filter", () => {
    const actors: Actor[] = [
      { kind: "owner", name: "sam@example.test" }, { kind: "owner", name: "Sam" }, { kind: "owner", name: "Alex" },
      { kind: "assistant", name: "Friday" }, { kind: "assistant", name: "Jarvis" }, { kind: "agent", name: "Claude Code" },
      { kind: "agent", name: "Sam" }, { kind: "system", name: "Switchyard" }, { kind: "system", name: "GitHub" },
    ];
    for (const actor of actors) {
      for (const [action, result, app] of [["application.deploy", "done", "a1"], ["application.deploy", "failed", "a2"], ["look.read_logs", "done", "a1"], ["look.read_logs", "failed", null], ["x", "waiting", null], ["x", "refused", "a1"]] as const) {
        recordActivity({ actor, action, title: `${actor.name} ${action}`, result, target: app ? { kind: "application", id: app, name: app } : null });
      }
    }
    const everything = listActivity({ looks: true, limit: 200 });
    expect(everything).toHaveLength(54);
    for (const who of ["", "me", "owner:Alex", "owner:Sam", "assistant", "agent:Sam", "agent:Nobody", "system:GitHub"]) {
      for (const app of ["", "a1", "a2", "a3"]) for (const failed of [false, true]) for (const looks of [false, true]) {
        const filter = { who, app, failed, looks };
        expect(feed(filter, ME, { limit: 100 }).entries.map(({ id }) => id), JSON.stringify(filter))
          .toEqual(everything.filter((entry) => fits(entry, filter, ME)).map(({ id }) => id));
      }
    }
  });
});
