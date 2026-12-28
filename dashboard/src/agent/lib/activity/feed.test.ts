import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversation, deleteConversation } from "../assistant/conversations";
import { recordActivity } from "../core/activity";
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import type { Actor } from "../core/types";
import { choices, feed } from "./feed";
import { ALL } from "./filters";

vi.mock("server-only", () => ({}));
const dokploy = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../dokploy", () => dokploy);

const ME = ["sam@example.test", "Sam"];
const friday: Actor = { kind: "assistant", name: "Friday" };
const done = (actor: Actor, title: string, app?: { id: string; name: string; project?: string }, kind: "application" | "database" | "project" = "application") =>
  recordActivity({ actor, action: "x", title, result: "done", target: app ? { kind, ...app } : null });

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  dokploy.request.mockReset().mockResolvedValue([]);
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

describe("the feed", () => {
  it("says whether there is more, and goes on where the page ended", () => {
    for (let i = 0; i < 5; i++) done(friday, `${i}`);
    const first = feed(ALL, ME, { limit: 2 });
    expect(first).toMatchObject({ entries: [{ title: "4" }, { title: "3" }], older: true });
    const second = feed(ALL, ME, { limit: 3, before: first.entries[1].id });
    expect(second).toMatchObject({ entries: [{ title: "2" }, { title: "1" }, { title: "0" }], older: false });
    expect(feed(ALL, ME, { before: second.entries[2].id })).toEqual({ entries: [], older: false, me: ME });
  });

  it("leads only to conversations that are still there", () => {
    const kept = createConversation().id;
    const gone = createConversation().id;
    done({ ...friday, conversationId: kept }, "kept");
    done({ ...friday, conversationId: gone }, "gone");
    deleteConversation(gone);
    expect(feed(ALL, ME).entries.map(({ actor }) => actor.conversationId)).toEqual([undefined, kept]);
  });
});

describe("what one can choose from", () => {
  it("names everybody once: you, the assistant by its name of today, then the others", async () => {
    changeSettings("assistant", { name: "Jarvis" });
    for (const actor of [friday, { kind: "assistant", name: "Jarvis" }, { kind: "owner", name: "Sam" }, { kind: "owner", name: "sam@example.test" },
      { kind: "owner", name: "Alex" }, { kind: "system", name: "Switchyard" }, { kind: "system", name: "GitHub" }, { kind: "agent", name: "Codex" }] as Actor[]) done(actor, "x");
    expect((await choices(ME)).people).toEqual([
      { who: "me", name: "You" }, { who: "assistant", name: "Jarvis" }, { who: "owner:Alex", name: "Alex" },
      { who: "agent:Codex", name: "Codex" }, { who: "system:GitHub", name: "GitHub" }, { who: "system:Switchyard", name: "Switchyard" },
    ]);
  });

  it("knows the apps of today by the name of today, and the deleted ones by their last", async () => {
    done(friday, "x", { id: "a1", name: "old name", project: "Home" });
    done(friday, "x", { id: "gone", name: "first" });
    done(friday, "x", { id: "gone", name: "test-shop", project: "Home" });
    done(friday, "x", { id: "p1", name: "Home" }, "project");
    dokploy.request.mockResolvedValue([{ name: "Home", environments: [
      { applications: [{ applicationId: "a1", name: "shop" }], compose: [{ composeId: "c1", name: "films" }], postgres: [{ postgresId: "d1", name: "db" }], redis: [] },
    ] }]);
    expect((await choices(ME)).apps).toEqual([
      { id: "d1", name: "db", here: true }, { id: "c1", name: "films", here: true },
      { id: "a1", name: "shop", here: true }, { id: "gone", name: "test-shop", here: false },
    ]);
  });

  it("tells two apps with the same name apart by their project", async () => {
    dokploy.request.mockResolvedValue(["Home", "Office"].map((name) => ({ name, environments: [{ postgres: [{ postgresId: name, name: "db" }] }] })));
    expect((await choices(ME)).apps.map(({ name }) => name)).toEqual(["db (Home)", "db (Office)"]);
  });

  it("calls no app deleted when it can't ask", async () => {
    done(friday, "x", { id: "a1", name: "shop" });
    dokploy.request.mockRejectedValue(new Error("down"));
    expect((await choices(ME)).apps).toEqual([{ id: "a1", name: "shop", here: true }]);
  });
});
