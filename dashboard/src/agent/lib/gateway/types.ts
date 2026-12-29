/**
 * What an assistant can do in Switchyard, one tool per ability.
 *
 * The same tools serve the assistant on the front page and every other one the
 * owner lets in (Claude Code, Codex, ...). A tool only describes and does its
 * job. Whether it may run, whether the owner is asked first, and what is
 * written down is decided in one place for all of them: run.ts.
 */
import type { Actor, Plan, Risk, Target } from "../core/types";

export interface Property {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object";
  /** For the AI: short, with an example where one helps. */
  description: string;
  enum?: readonly string[];
  /** Arrays hold text, objects hold text values. Small models get nothing deeper right. */
  items?: { type: "string" };
  additionalProperties?: { type: "string" };
  /** Longest text. Default 4,000, and 50,000 for a whole object. */
  maxLength?: number;
}

/** Plain JSON Schema, as MCP sends it. */
export interface InputSchema {
  type: "object";
  properties: Readonly<Record<string, Property>>;
  required?: readonly string[];
}

export interface ToolContext {
  actor: Actor;
  /** Aborted when nobody waits for the answer any more. */
  signal: AbortSignal;
  /** Said beside the step while it runs: "Waiting for its page to open". */
  note(text: string): void;
  /**
   * For work that takes longer than an answer may: what comes of it is told in
   * the conversation when it is there.
   */
  later(outcome: Promise<ToolResult>): void;
  /** What the owner typed into the card. Kept in memory only, and never given to an AI. */
  fields: Readonly<Record<string, string>>;
  /** How long an answer may be waited for that the owner still owes. */
  checkMs?: number;
  /** This call reads like the last one, but it brings something new, such as other code in the same folder. It is no loop. */
  isNew?(): void;
}

export interface ToolResult {
  ok: boolean;
  /** For the AI. Secrets are taken out before it gets there. */
  text: string;
  /** For the owner, one line in the past tense: "Put opening-hours online". */
  summary: string;
  target?: Target;
}

export interface Tool<I = Record<string, unknown>> {
  /** snake_case, the name the AI uses. */
  name: string;
  /** For the owner, in the list of what it can do: "Delete an app". */
  title: string;
  /** For the AI: when to use it and what comes back. Two sentences at most. */
  description: string;
  input: InputSchema;
  /** The highest risk it can have. `plan` may say less for a harmless case. */
  risk: Risk;
  /** Only for Switchyard's own assistant, or only for the others. Left out: for all of them. */
  only?: "assistant" | "agent";
  /**
   * The project of the one app that this tool is about. Then only those have it who may work there. Null: that app
   * is in no project here, so only those have it who may work in all. Left out: the tool looks after that itself.
   */
  project?: string | null;
  /** Omitted from the basic tool list. */
  advanced?: true;
  /** While it runs: "Reading the logs of shop". */
  doing(input: I): string;
  /**
   * Exactly what `run` will do, worked out from the real state of things.
   * Required unless the risk is "look". Throw a Refusal for something that
   * cannot work; its text goes to the AI.
   */
  plan?(input: I, context: ToolContext): Promise<PlanWithStamp>;
  run(input: I, context: ToolContext): Promise<ToolResult>;
}

export interface PlanWithStamp extends Plan {
  /**
   * Changes when what the owner agreed to is no longer what would happen, for
   * example the app got another image or more folders. Left out: the title and
   * the lines. It is never shown.
   */
  stamp?: string;
}

/** What a key of another assistant allows. */
export type Access = "look" | "work";
