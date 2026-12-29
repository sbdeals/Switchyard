/** Words for copies that both the server and the page use. */
import type { Trouble } from "../core/db";

export type CopyReason =
  /** The nightly one. */
  | "night"
  /** Somebody asked for it. */
  | "owner"
  /** How things were right before something was put back. */
  | "before";

export interface CopyPart {
  /**
   * database: a dump. volume: files. dokploy, files, notes: what Dokploy and Switchyard know.
   * outside: a folder of this computer that an app uses, or films. These aren't copied. missing: it didn't work.
   */
  kind: "dokploy" | "files" | "database" | "volume" | "notes" | "outside" | "missing";
  /** The names Dokploy gave to the apps that use it, with commas between them. */
  owner: string;
  name: string;
  bytes: number;
  /** database: which kind. volume: how many milliseconds its app stood still. missing: why. outside: "big" for what another program on this computer keeps. */
  info: string;
}

/** An app of Dokploy as it was called when the copy was made. */
export interface CopyApp { app: string; kind: string; id: string; name: string; project: string }

export interface CopyTest {
  /** skipped: there wasn't enough room to try it. */
  state: "ok" | "failed" | "skipped";
  at: number;
  /** How many database servers, tables and database files were opened. */
  servers: number;
  tables: number;
  files: number;
  /** What couldn't be opened, and what was said about it. */
  what: string;
  why: string;
}

export interface Copy {
  /** The name of its folder: "2026-12-26T03-00-00Z". */
  id: string;
  reason: CopyReason;
  startedAt: number;
  finishedAt: number;
  bytes: number;
  /** Only these apps are in it. Empty: everything. */
  only: string[];
  parts: CopyPart[];
  apps: CopyApp[];
  test: CopyTest | null;
}

/** Something that can be put back by itself. */
export interface CopyChoice {
  app: string;
  name: string;
  project: string;
  /** "database" for a database of its own. */
  kind: "app" | "database";
  bytes: number;
  /** Deleted since: its settings come back, too. */
  gone: boolean;
  /** It has saved data in this copy. Without, there is something to put back only if it is gone. */
  data: boolean;
}

export interface CopyView extends Omit<Copy, "parts" | "apps"> {
  /** Everything can be put back from it: it has what Dokploy knows about all apps. */
  whole: boolean;
  /** Its date is still to come, so nobody knows when it was made. */
  ahead: boolean;
  choices: CopyChoice[];
  /** Which apps aren't among the choices, because only everything brings back what they have saved, and why. */
  beside: string;
  /** Apps that had saved nothing. They come back only if they were deleted. */
  empty: string[];
  /** What isn't in it although it should be: names, in the owner's words. */
  missing: string[];
  /** Folders of this computer that its apps use, and films: they have to be copied some other way. */
  outside: { app: string; folder: string }[];
  /** What other programs keep in Docker, and is too big to go along: its name, and who uses it. */
  tooBig: string[];
}

/** An app that had saved something outside of its storage when the last copy was made. `where`: "/srv/orders.txt and 2 more". */
export interface Unkept { app: string; name: string; where: string }

/** Everything was being put back from a copy, and not all of it is done. */
export interface Unfinished {
  copy: string;
  /** From when that copy is, and the one of how it was before. Null: it isn't there anymore. */
  at: number | null;
  before: number | null;
  why: string;
  back: string[];
  missing: string[];
}

export interface CopyPlace {
  /** As the owner would look for it. */
  shown: string;
  /** The owner chose it. */
  chosen: boolean;
  /** Docker keeps it among its own files, where nobody finds it. */
  hidden: boolean;
  /** Whether it is on the disk that everything else is on. */
  disk: "same" | "other" | "unknown";
  free: number | null;
  size: number | null;
}

/** GET /api/agent/backups */
export interface BackupsAnswer {
  settings: { on: boolean; hour: number; keep: number; folder: string };
  /** The clock that "hour" is about, and whether anybody chose it. */
  zone: string;
  zoneChosen: boolean;
  /** When the next one is made. Null: switched off. */
  next: number | null;
  place: CopyPlace;
  copies: CopyView[];
  /** What isn't in the newest copy of everything, and in no other. */
  unkept: Unkept[];
  unfinished: Unfinished | null;
  /** The last attempt, if nothing came of it. */
  failed: { at: number; why: string } | null;
}

/** While Switchyard's own notes can't be used. `busy`: what is going on right now. `copy`: where good ones are. Only an owner learns more than that. */
export interface NotesAnswer { trouble: Trouble | null; owner: boolean; busy: string; why: string; copy: { id: string; at: number } | null }

/** What will happen when it is put back, before it happens. */
export interface RestorePlan {
  /** What can't be copied of how it is now, as the program calls it. The page sends it back with a yes. */
  without: string[];
  title: string;
  why: string;
  lines: string[];
  verb: string;
  /** Databases these apps keep things in, and that are in the copy as well. */
  also: { app: string; name: string }[];
}
