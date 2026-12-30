/**
 * What the owner chose. Each area is one small object; anything not chosen yet
 * has the value below, so a new choice never needs a migration.
 */
import "server-only";
import { one, run } from "./db";
import { publish } from "./live";
import type { CoderId, MemoryState } from "../assistant/types";
import type { BrainId, Chosen } from "../models/types";
import type { ModelOptions } from "../models/options";
import type { Care, OpenFolder } from "./types";
import type { CallProvider } from "../voice/providers";

export interface Settings {
  /** Only the owner-facing Memory API changes this. Kept out of the assistant settings response. */
  memory: MemoryState & { imported: boolean; recovering?: string[] };
  assistant: {
    /** The owner switched it on. Whether it runs is another question (see assistant/runtime.ts). */
    on: boolean;
    name: string;
    /** How it addresses the owner. Empty: it doesn't. */
    ownerName: string;
    care: Care;
    /** The projects it may work in. */
    projects: "all" | string[];
    /** The door to the internet of its own computer. */
    internet: boolean;
    /** Folders of this computer it may open. */
    folders: OpenFolder[];
    /** Programs for bigger programming jobs that are in its computer. */
    coders: CoderId[];
    /** Look into a problem by itself and propose a fix. */
    watch: boolean;
    /** The owner's clock, from their browser: "Europe/Berlin". Empty: the clock of this computer. */
    timezone: string;
    /** It has said its first words. */
    greeted: boolean;
    /** Lets a setup page that missed the live greeting recover the right conversation. */
    greeting: string | null;
  };
  brain: {
    /** Null: not chosen yet. */
    id: BrainId | null;
    /** The name its own server knows. */
    model: string | null;
    /** No cloud models or helpers. By default, only a model on this computer may answer. */
    private: boolean;
    /** Only set when the owner explicitly pinned a paired model under Self-hosted only. */
    privatePeer: string | null;
    /** Stop paid models at this many dollars a month. */
    monthlyLimit: number | null;
    /** For "custom": where it is. Its key is in the vault. */
    url: string | null;
    /** The model of each way, so that going back to one needs no new choice. */
    choices: Partial<Record<BrainId, Chosen>>;
    /** Per provider, server and model. A new model always starts with the common defaults. */
    options: Record<string, ModelOptions>;
    /** Ids of the models in our own engine (models/box.ts). It sleeps while another brain answers, so it can't always be asked. */
    here: string[];
    /** Downloads that ended early, by model: how many bytes are here already. */
    pieces: Record<string, number>;
  };
  voice: {
    on: boolean;
    provider: CallProvider;
    voice: string;
    /** Which answers are read out loud: all, those to what was said and not typed, or none. */
    speak: "always" | "spoken" | "never";
  };
  backup: {
    on: boolean;
    /** Hour of the day on the owner's clock. */
    hour: number;
    /** How many to keep. */
    keep: number;
    /** The owner's clock, from their browser: "Europe/Berlin". Empty: the assistant's, or this computer's. */
    timezone: string;
    /** Where they go. Empty: the usual place. */
    folder: string;
    /** Since when copies are expected. 0: Switchyard hasn't run with them yet. */
    since: number;
    /** What apps had saved outside of their storage when the last copy was made. No places: nobody could find out. */
    unkept: { app: string; places: string[]; more: number }[];
  };
  walls: {
    /** Each new project gets a wall. */
    newProjects: boolean;
    /** Projects whose wall the owner took down: they don't get one again by themselves. */
    open: string[];
    /**
     * Private names of apps that already ran with rules for the router from their image when Switchyard learned
     * to keep those out. They stay as they are. Null: nobody has looked yet.
     */
    heeded: string[] | null;
  };
  signIn: {
    /** Two-step sign-in. Browsers that were trusted before this moment are asked for a code again. */
    trustedSince: number;
    /** Sessions that Dokploy called an owner's when it was asked last (owner.ts): their digest, whose each is, and when it began. */
    owners: Record<string, { email: string; since: number }>;
    /** How many of their ten spare codes people have used up here, by email. */
    spareUsed: Record<string, number>;
    /** By email: whoever signed in with a password before this moment is out (session.ts). */
    signedOut: Record<string, number>;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  memory: { enabled: false, memories: [], imported: false },
  assistant: {
    on: false, name: "Friday", ownerName: "", care: "risky", projects: "all", internet: false, folders: [], coders: [], watch: true, timezone: "", greeted: false, greeting: null,
  },
  brain: { id: null, model: null, private: false, privatePeer: null, monthlyLimit: null, url: null, choices: {}, options: {}, here: [], pieces: {} },
  voice: { on: false, voice: "Hadley", speak: "spoken", provider: "agent" },
  backup: { on: true, hour: 3, keep: 7, timezone: "", folder: "", since: 0, unkept: [] },
  walls: { newProjects: true, open: [], heeded: null },
  signIn: { trustedSince: 0, owners: {}, spareUsed: {}, signedOut: {} },
};

export function getSettings<K extends keyof Settings>(area: K): Settings[K] {
  const row = one<{ value: string }>("SELECT value FROM settings WHERE key = ?", area);
  // Merged, not replaced: settings written by an older version lack the newer fields.
  return { ...DEFAULT_SETTINGS[area], ...(row ? (JSON.parse(row.value) as Partial<Settings[K]>) : {}) };
}

export function changeSettings<K extends keyof Settings>(area: K, change: Partial<Settings[K]>): Settings[K] {
  const next = { ...getSettings(area), ...change };
  run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    area, JSON.stringify(next), Date.now(),
  );
  publish({ type: "settings", area });
  return next;
}
