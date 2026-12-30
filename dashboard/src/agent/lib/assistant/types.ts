import type { Rule } from "./when";
import type { Settings } from "../core/settings";
import type { Care, OpenFolder, Presence } from "../core/types";

/** What every page needs to know about the assistant. GET /api/agent/assistant */
export interface AssistantInfo {
  /** The owner went through the welcome and switched it on. */
  on: boolean;
  /** It was never on before: the owner sees the welcome. */
  isNew: boolean;
  /** Absent until the greeting starts. Null if it predates this field or was deleted. */
  greeting?: string | null;
  name: string;
  ownerName: string;
  presence: Presence;
  /** Why it is in this state, if that helps: "Getting the brain ready, 40%". */
  note: string;
  /** `elsewhere`: what runs the model may use another computer of the owner's for it. `blind`: it can't look at pictures. */
  brain: { label: string; local: boolean; elsewhere?: boolean; blind?: boolean } | null;
  /** From what is really set up, not from a promise: a local model, and a closed door to the internet. */
  privacy: { private: boolean; text: string };
  care: Care;
  /** How many things wait for the owner's OK. */
  waiting: number;
  /** How many things are wrong that the owner hasn't said they know about. */
  wrong: number;
  voice: Pick<Settings["voice"], "on" | "speak"> & { provider?: Settings["voice"]["provider"] };
}

/** What the owner chose for it, and what there is to choose from. GET /api/agent/assistant/settings */
export interface AssistantChoices {
  settings: Settings["assistant"];
  projects: { id: string; name: string }[];
  /** Something of it is on this computer, also while it is asleep. */
  there: boolean;
  /**
   * Copies in which its memory is. `keep`: how many newer ones it takes until the last of them is thrown away.
   * `before`: also in one that was made before something was put back, and those stay longer. Null: there are none.
   */
  copies: { keep: number; nightly: boolean; before: boolean } | null;
}

/** One thing it remembers. */
export interface Memory {
  id: string;
  /** `owner`: about the person. `notes`: about their server and how they like things. */
  kind: "owner" | "notes";
  text: string;
  /** Deleted with this conversation unless explicitly kept. */
  conversationId?: string;
  /** Recovered from an earlier version. Never sent to a model until reviewed. */
  pending?: true;
}

export interface MemoryState {
  enabled: boolean;
  memories: Memory[];
}

export interface Schedule {
  id: string;
  title: string;
  rule: Rule;
  prompt: string;
  on: boolean;
  nextAt: number | null;
  lastAt: number | null;
  /** Null: it didn't run yet, or it is still at it. */
  lastOk: boolean | null;
  /** Where the results are. */
  conversationId: string | null;
}

export interface Schedules {
  schedules: Schedule[];
  /** The owner's clock, which all the times follow: "Europe/Berlin". */
  timezone: string;
}

/** Its own computer: a closed box with its own files, and doors the owner opens. */
export interface ComputerInfo {
  running: boolean;
  since: number | null;
  memory: { used: number; limit: number } | null;
  cpu: number | null;
  disk: number | null;
  internet: boolean;
  /** What can be reached although the internet is closed: the makers of the helpers. */
  hosts: string[];
  files: { path: string; bytes: number; changedAt: number }[];
  visits: { at: number; host: string; allowed: boolean; reason: string }[];
  /** Its last commands and what they said, oldest first. */
  terminal: { at: number; command: string; output: string; ok: boolean | null }[];
}

/** Programs for the bigger programming jobs, which work in its computer. */
export type CoderId = "claude" | "codex";

export interface CoderInfo {
  id: CoderId;
  /** "Claude Code" */
  name: string;
  /** Who makes it, and to whom everything goes that it works on. */
  maker: string;
  /** Null: it isn't there. */
  version: string | null;
  /** To fetch, in words. */
  size: string;
  /** It is there, but its computer is off right now. */
  asleep?: true;
  /** What it thinks with: the owner's own account at its maker, or the brain they chose. Null: it has to be signed in first. */
  with: "account" | "brain" | null;
  /** "sam@example.com, max", as far as it says. */
  account: string | null;
  /** The only addresses that its own door leads to. */
  hosts: readonly string[];
}

export interface CodersInfo {
  coders: CoderInfo[];
  /** Private mode: they think at their makers', so they rest. */
  private: boolean;
}

export interface FolderDoors {
  folders: OpenFolder[];
  /** Whether what it reads in there could also leave this computer. */
  internet: boolean;
}
