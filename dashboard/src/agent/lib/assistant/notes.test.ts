import { describe, expect, it } from "vitest";
import type { Note } from "./link";
import { answerIn, reportsIn } from "./notes";

const told = (name: string, content = "Hello", more: Partial<Note> = {}): Note => ({ role: "user", content, display_metadata: { submission_id: name }, ...more });
const said = (content: string, more: Partial<Note> = {}): Note => ({ role: "assistant", content, ...more });
const tool: Note = { role: "tool", content: "{}" };

describe("an answer in the notes", () => {
  it("is everything between a question and the next thing it was told", () => {
    const notes = [told("a"), said("One."), tool, said("Two."), told("b"), said("Another.")];
    expect(answerIn(notes, "a")).toEqual({ text: "One.\n\nTwo.", how: "whole" });
    expect(answerIn(notes, "b")).toEqual({ text: "Another.", how: "whole" });
    expect(answerIn(notes, "c")).toBeNull();
  });

  it("goes on after a word that the engine puts in by itself", () => {
    expect(answerIn([told("a"), said("One."), { role: "user", content: "Go on." }, said("Two.")], "a")).toEqual({ text: "One.\n\nTwo.", how: "whole" });
  });

  it("is found when the question was taken together with something else", () => {
    const both = told("b", "[Internal notification]…[User message]", { display_metadata: { submission_id: "b", submission_ids: ["b", "c"] } });
    expect(answerIn([both, said("Both.")], "c")).toEqual({ text: "Both.", how: "whole" });
  });

  it("says how it ended", () => {
    const failed = (display_metadata: Note["display_metadata"]) => said("Your request was not processed.", { display_kind: "failed_turn", display_metadata });
    expect(answerIn([told("a"), failed({ error_surface: { code: "billing" } })], "a")).toEqual({ text: "", how: "failed", code: "billing" });
    expect(answerIn([told("a"), said("Half"), tool, failed(null)], "a")).toEqual({ text: "Half", how: "broken" });
    expect(answerIn([told("a"), said("Half an", { display_metadata: { interrupted: true } })], "a")).toEqual({ text: "Half an", how: "broken" });
    expect(answerIn([told("a"), said("(empty)")], "a")).toEqual({ text: "", how: "empty" });
    expect(answerIn([told("a")], "a")).toEqual({ text: "", how: "empty" });
    // Its brain had only something to do and nothing to say at first.
    expect(answerIn([told("a"), said(""), tool, said("Done.")], "a")).toEqual({ text: "Done.", how: "whole" });
  });
});

it("finds what helpers and programs brought back, but nothing that was asked or that we said", () => {
  const notes = [
    told("a"), said("A helper is on it."), told("b", "The shop is down.", { display_kind: "hidden" }), said("I'll look."),
    told('["async_delegation","deleg_1",""]', "[ASYNC DELEGATION BATCH COMPLETE — deleg_1]", { display_kind: "async_delegation_complete", timestamp: 1798326908.6 }), said("Immich fits best."),
  ];
  expect(reportsIn(notes)).toEqual([{ name: '["async_delegation","deleg_1",""]', at: 1798326908600, about: "[ASYNC DELEGATION BATCH COMPLETE — deleg_1]", text: "Immich fits best.", how: "whole" }]);
});
