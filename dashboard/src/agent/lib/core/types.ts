/**
 * The words the whole of Switchyard uses for "who did what to which app".
 * Types only, so that both the server and the pages can use them.
 */
import type { BrainState } from "../models/types";

/** Who does something. `agent` is another assistant the owner let in, such as Claude Code. */
export type ActorKind = "owner" | "assistant" | "agent" | "system";

export interface Actor {
  kind: ActorKind;
  /** What the owner sees: their own name or email, "Friday", "Claude Code", "Switchyard". */
  name: string;
  /** The key another assistant came in with. */
  keyId?: string;
  /** The conversation this belongs to, if there is one. */
  conversationId?: string;
}

export type TargetKind = "application" | "compose" | "database" | "project" | "kit" | "model" | "assistant" | "computer";

export interface Target {
  kind: TargetKind;
  id: string;
  name: string;
  project?: string;
}

/** look: changes nothing. change: can be undone. danger: can lose data, cost money or open a door. */
export type Risk = "look" | "change" | "danger";

/** A folder of this computer that the owner opened for the assistant. */
export interface OpenFolder {
  /** Its name in conversations: "Documents". No two have the same. */
  name: string;
  /** Where it is, as the owner wrote it. */
  path: string;
  /** What is in it may also be changed, moved and thrown away. Otherwise only read. */
  write: boolean;
  /** The person it belongs to. Nothing is done with more rights than theirs. */
  uid: number;
  gid: number;
}

/** How often the owner wants to be asked. */
export type Care =
  /** Before anything changes. */
  | "everything"
  /** Before something that can go wrong. */
  | "risky"
  /** Only before deleting, going public or spending. */
  | "final";

/** Something only the owner may type. It goes straight to the app and never through an AI. */
export interface OwnerField {
  key: string;
  label: string;
  secret: boolean;
  placeholder?: string;
}

/** What will happen, in the owner's words. Shown before it happens. */
export interface Plan {
  /** "Delete “test-shop” and its files?" without the question mark. */
  title: string;
  /** One sentence that helps to decide: what is lost, who can see it, what it costs. */
  why?: string;
  /** Exactly what will be done, one line per thing. */
  lines: string[];
  risk: Risk;
  /**
   * Why the owner is asked even when they want few questions:
   * it cannot be undone, it opens something to the internet, or it costs money.
   */
  final?: boolean;
  target?: Target;
  fields?: OwnerField[];
  /** The word on the button: "Delete it", "Put it online". */
  verb?: string;
}

export type ApprovalStatus = "waiting" | "approved" | "refused" | "expired" | "done" | "failed";

export interface Approval {
  id: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  actor: Actor;
  tool: string;
  plan: Plan;
  decidedAt: number | null;
  decidedBy: string | null;
  /** What came of it, in one line. */
  result: string | null;
}

/** waiting: it has begun and isn't over yet. unknown: nobody could see how it ended. */
export type ActivityResult = "done" | "failed" | "refused" | "waiting" | "unknown";

export interface ActivityEntry {
  id: string;
  at: number;
  actor: Actor;
  /** For filters and icons: "application.deploy", "assistant.look". */
  action: string;
  /** "Put opening-hours online" */
  title: string;
  detail: string;
  target: Target | null;
  result: ActivityResult;
  error: string | null;
  ms: number | null;
  approvalId: string | null;
}

/** One line in the quiet list under an answer: "Opened its page: it works · 1 s". */
export interface Step {
  id: string;
  title: string;
  state: "running" | "done" | "failed" | "waiting" | "refused";
  startedAt: number;
  ms: number | null;
  detail?: string;
  target?: Target;
  approvalId?: string;
  /** Of a step that is to change something. What it wanted, when it was turned down before anything was changed. False: it got further than that. */
  undone?: string | false;
  /** Switchyard itself does this, so a restart cuts it off. */
  ours?: true;
  /** Which helper of its own does this. The helper's own line has this as its id. It goes on after the answer. */
  helper?: string;
  /** On the helper's own line: where the engine notes how it ended. */
  job?: string;
}

export type MessageStatus = "streaming" | "done" | "stopped" | "failed";

export interface Message {
  id: string;
  conversationId: string;
  /** `event` is Switchyard telling the assistant something, for example that an app stopped. */
  role: "owner" | "assistant" | "event";
  content: string;
  steps: Step[];
  status: MessageStatus;
  model: string | null;
  createdAt: number;
  finishedAt: number | null;
  /** Why it failed or stopped, in plain words. */
  problem?: string;
}

export type ConversationSource = "chat" | "voice" | "schedule" | "alert";

export interface Conversation {
  id: string;
  title: string;
  source: ConversationSource;
  createdAt: number;
  updatedAt: number;
}

export type IncidentKind = "crash" | "page" | "disk" | "memory" | "backup" | "certificate";
export type IncidentState = "open" | "looking" | "fixed" | "ignored";

export interface Incident {
  id: string;
  kind: IncidentKind;
  state: IncidentState;
  title: string;
  detail: string;
  target: Target | null;
  openedAt: number;
  updatedAt: number;
  closedAt: number | null;
  conversationId: string | null;
  /** The app runs again since somebody did something about it. This is over once it has stayed on for a while. */
  mended?: boolean;
}

/** What the assistant is doing, for the line above the message box. */
export type Presence = "off" | "starting" | "ready" | "thinking" | "working" | "waiting" | "speaking" | "listening" | "problem";

/** Everything the pages hear about while they are open (GET /api/agent/live). */
export type LiveEvent =
  | { type: "activity"; entry: ActivityEntry }
  | { type: "approval"; approval: Approval }
  | { type: "presence"; presence: Presence; note?: string }
  | { type: "message"; message: Message }
  /** `at`: how long the message was before this piece, so that a page notices one it missed or already has. */
  | { type: "delta"; conversationId: string; messageId: string; at: number; text: string }
  | { type: "step"; conversationId: string; messageId: string; step: Step }
  | { type: "conversation"; conversation: Conversation }
  | { type: "incident"; incident: Incident }
  /** A long job: getting a model, installing a kit, making a backup. */
  | { type: "job"; job: Job }
  /** Something about the apps changed: load the list again. */
  | { type: "apps" }
  /** Settings of one area changed: load them again. */
  | { type: "settings"; area: string }
  /** How the brain is: getting ready, reading, answering, out of memory, gone. */
  | { type: "brain"; state: BrainState };

export interface Job {
  id: string;
  kind: "model" | "assistant" | "voice" | "kit" | "backup" | "restore" | "walls"
    /** Claude Code or Codex is being fetched, or does a job. */
    | "coder" | "coding";
  /** What is being made ready: the id of the model, kit or backup. */
  subject: string;
  title: string;
  state: "running" | "done" | "failed" | "stopped";
  /** 0 to 1, or null when nobody can say. */
  progress: number | null;
  /** "1.2 of 2.6 GB", "Checking that it answers" */
  note: string;
  startedAt: number;
  finishedAt: number | null;
  error?: string;
  /** The conversation it was started from. */
  conversationId?: string;
}
