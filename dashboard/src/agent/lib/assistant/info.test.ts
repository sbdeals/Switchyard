import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askOwner } from "../core/approvals";
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { closeIncident, ignoreIncident, openIncident } from "../watch/incidents";
import { createConversation, deleteConversation } from "./conversations";
import { assistantInfo, privacyOf } from "./info";

vi.mock("server-only", () => ({}));
vi.mock("./engine", () => ({ report: vi.fn() }));

beforeEach(() => vi.stubEnv("SWITCHYARD_DB", ":memory:"));
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

it("recovers the greeting by ID and keeps older or deleted greetings out of setup", () => {
  expect(assistantInfo().greeting).toBeUndefined();
  changeSettings("assistant", { on: true, greeted: true });
  expect(assistantInfo()).toMatchObject({ isNew: false, greeting: null });
  const { id } = createConversation({ title: "Hello" });
  changeSettings("assistant", { greeting: id });
  createConversation({ title: "Hello" });
  expect(assistantInfo().greeting).toBe(id);
  deleteConversation(id);
  expect(assistantInfo()).toMatchObject({ isNew: false, greeting: null });
});

it("counts what waits for the owner and what is wrong, but not what they know about or what is over", async () => {
  expect(assistantInfo()).toMatchObject({ waiting: 0, wrong: 0 });
  askOwner({ actor: { kind: "assistant", name: "Friday" }, tool: "delete_app", input: {}, plan: { title: "Delete shop", lines: [], risk: "danger" } });
  const [, known] = [
    await openIncident({ kind: "crash", fingerprint: "a", title: "shop keeps stopping", detail: "" }),
    await openIncident({ kind: "disk", fingerprint: "b", title: "The disk is full", detail: "" }),
    await openIncident({ kind: "page", fingerprint: "c", title: "blog doesn't open", detail: "" }),
  ];
  expect(assistantInfo()).toMatchObject({ waiting: 1, wrong: 3 });
  ignoreIncident(known.id);
  closeIncident("c");
  expect(assistantInfo()).toMatchObject({ waiting: 1, wrong: 1 });
});

it("counts all of them, also on a very bad day", async () => {
  for (let i = 0; i < 60; i++) {
    askOwner({ actor: { kind: "assistant", name: "Friday" }, tool: "delete_app", input: { app: i }, plan: { title: `Delete app ${i}`, lines: [], risk: "danger" } });
    await openIncident({ kind: "crash", fingerprint: `crash:${i}`, title: `app ${i} keeps stopping`, detail: "" });
  }
  expect(assistantInfo()).toMatchObject({ waiting: 60, wrong: 60 });
});

const here = { label: "Granite on this computer", local: true };
const there = { label: "GPT-6 from OpenAI", local: false };

describe("what the top of the page says about privacy", () => {
  it("is private only when nothing can leave this computer", () => {
    expect(privacyOf(here, { internet: false, coders: [] })).toEqual({ private: true, text: "Private · nothing leaves this computer" });
    expect(privacyOf(here, { internet: true, coders: [] }).private).toBe(false);
    expect(privacyOf(there, { internet: false, coders: [] })).toEqual({ private: false, text: "Thinks with GPT-6 from OpenAI" });
    expect(privacyOf(null, { internet: false, coders: [] }).private).toBe(false);
  });

  it("doesn't forget the helpers, which think at their makers'", () => {
    expect(privacyOf(here, { internet: false, coders: ["claude"] })).toEqual({ private: false, text: "Thinks here, Claude Code at Anthropic" });
    expect(privacyOf(here, { internet: false, coders: ["claude", "codex"] })).toEqual({ private: false, text: "Thinks here, its helpers at their makers’" });
  });
});
