/** Who does the thinking. Types only, so that the server and the pages can use them. */
import type { ModelOptions } from "./options";

export type BrainId = "local" | "chatgpt" | "openai" | "anthropic" | "openrouter" | "google" | "custom" | "peer";

/** What a company takes for a million tokens (a little fewer words), in dollars. */
export interface Price {
  input: number;
  output: number;
  /** For text it has read before. */
  cached: number;
  /** Dearer once a question is longer than `from` tokens. */
  long?: { from: number; input: number; output: number; cached: number };
}

export interface ModelOption {
  /** The name the model's own server knows. */
  id: string;
  name: string;
  /** One line that helps to choose: "Quick and small. Good for questions and simple jobs." */
  line: string;
  /** What has to be downloaded. */
  sizeBytes?: number;
  /** What it needs while it thinks. */
  needsMemory?: number;
  /** On this computer. "no" is shown with the reason, not hidden. Missing: it can't be known. */
  fits?: "well" | "tight" | "no";
  why?: string;
  installed?: boolean;
  /** A download that ended early: this many bytes are here already. 0: some, nobody knows how many. */
  pieces?: number;
  /** It is loaded right now. */
  running?: boolean;
  recommended?: boolean;
  /** It can look at pictures. */
  vision?: boolean;
  /** It was tried with Switchyard's own tools and handled them. */
  tools?: boolean;
  /** Tokens a second on this computer, measured. */
  writes?: number;
  /** What a usual question costs, in dollars. Null: nobody told us. */
  perQuestion?: number | null;
  /** Something about its licence that an owner should know. */
  licence?: string;
}

/** One way to think that the owner can choose. */
export interface BrainOption {
  id: BrainId;
  /** The program for the saved local model, even if it is offline. */
  engine?: EngineKind;
  /** "On this computer", "Your ChatGPT plan", "OpenAI" */
  name: string;
  kind: "local" | "plan" | "key" | "custom";
  line: string;
  /** Everything it needs is there: an engine with a model, a sign-in, a key. */
  ready: boolean;
  /** Why it can't be used although it was set up. */
  problem?: string;
  /** "sk-p…9f3Q", if there is a key. */
  keyHint?: string;
  /** Where to get a key. */
  keyPage?: string;
  /** The address the owner entered. */
  url?: string;
  /** The model that answers when this way is chosen. */
  model: string | null;
  models: ModelOption[];
}

/** The program that runs a model on this computer. `own`: ours, in its closed box. */
export type EngineKind = "own" | "ollama" | "lmstudio" | "docker";

/** What the owner chose for one of the ways, with what is known about it. */
export interface Chosen {
  /** A paired computer is referenced by its pairing, never by a saved address or key. */
  peerId?: string;
  /** A second endpoint explicitly advertised by this custom model for a coding helper. */
  supportsResponses?: boolean;
  /** The name its server knows. */
  model: string;
  /** "Granite 4" */
  name: string;
  contextLength: number;
  /** The longest answer it can write, in tokens. */
  maxOutput: number | null;
  vision: boolean;
  price: Price | null;
  /** On this computer: what runs it, and its name in the catalogue. */
  engine?: EngineKind;
  from?: string;
  /** Tokens a second on this computer, measured. */
  reads?: number;
  writes?: number;
}

/** What answers right now. */
export interface ActiveBrain {
  peerId?: string;
  /** Only for custom models that also accept the Responses API. Internal to the door. */
  responsesPath?: string;
  id: BrainId;
  /** "Qwen 3 on this computer", "GPT-6 from OpenAI" */
  label: string;
  /** The model runs on this computer, and nobody passes the question on. */
  local: boolean;
  /** The name its own server knows. */
  model: string;
  /** How it wants to be spoken to. */
  speaks: "chat" | "anthropic" | "codex" | "responses";
  contextLength: number;
  /** The longest answer it can write, in tokens. Null: nobody told us. */
  maxOutput?: number | null;
  vision: boolean;
  options: ModelOptions;
}

/** How the brain is, in one line. The same everywhere. */
export interface BrainState {
  stage:
    | "none"
    /** A download. */
    | "getting"
    /** It is being loaded, or it reads its instructions. */
    | "waking"
    | "reading"
    | "answering"
    | "ready"
    /** The last question got no answer. The next one may, and the engine asks again by itself. */
    | "failing"
    /** It had to stop because this computer ran out of memory. */
    | "memory"
    /** What runs it isn't there. */
    | "gone"
    /** A key that isn't accepted, a used-up limit, a sign-in that ended. */
    | "refused";
  text: string;
  progress: number | null;
}

/** Signing in to a ChatGPT plan. */
export interface SignIn {
  state: "out" | "waiting" | "in" | "ended";
  /** What to type in, and where. */
  code?: string;
  page?: string;
  until?: number;
  /** "Plus" */
  plan?: string;
  problem?: string;
}

/** GET /api/agent/brain */
export interface BrainInfo {
  state: BrainState;
  active: (Pick<ActiveBrain, "id" | "peerId" | "label" | "local" | "model" | "speaks" | "options" | "maxOutput"> & { key: string; instructions?: string }) | null;
  /** Who gets the questions, said from what is really set up. */
  leaves: string;
  private: boolean;
  /** Who would answer if private mode was switched to the other side. */
  otherwise: string | null;
  monthlyLimit: number | null;
  month: {
    /** Dollars. */
    cost: number;
    /** Questions whose price nobody told us. */
    unpriced: number;
    by: { brain: BrainId; name: string; questions: number; /** Null: nobody told us. */ cost: number | null }[];
  };
  ways: BrainOption[];
  engine: {
    kind: EngineKind | null;
    /** "Ollama" */
    name: string;
    /** This is a Mac or a Windows computer without a program that can run a model. */
    needsProgram: boolean;
    /** Models are got from here. Otherwise that is done in the program itself. */
    gets: boolean;
    /** A graphics card does the thinking. Null: that can't be seen from here. */
    card: boolean | null;
    /** "This computer has 16 GB of memory, and 9 GB of it are free for a brain. It has no graphics card that can help." */
    computer: string;
  };
  signIn: SignIn;
}
