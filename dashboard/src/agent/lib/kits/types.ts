/** What the page about the kits is told. GET /api/agent/kits */
import type { FilmFolder, KitId, PartId } from "./catalogue";

/** What a kit takes, what this computer has left (in bytes), and what stands in the way. */
export interface Room {
  /** On the disk, and in memory while nobody does much. For each part that isn't there yet. */
  needs: Partial<Record<PartId, { disk: number; memory: number }>>;
  /** Null: this computer didn't say. */
  free: { disk: number | null; memory: number };
  /** Whether a computer like this one can have it at all. */
  possible: boolean;
}

export interface PartView {
  id: PartId;
  /** `half`: setting it up was begun and didn't come to its end. */
  state: "none" | "half" | "ready";
  /** `theirs`: one of the owner's own, somewhere else. */
  where: "here" | "theirs";
  /** What an earlier one had in it is still on this computer. */
  left: boolean;
  /** To open it. */
  url: string | null;
  /** Its page among the apps. */
  appId: string | null;
  /** It was started a moment ago and can't be used yet. */
  starting: boolean;
  /** What is wrong with it right now. Empty: nothing. */
  trouble: string;
  /** What theirs calls itself. */
  called: string;
  /** Folders of this computer whose films are shown. */
  folders: FilmFolder[];
  /** What one types into a television. */
  screens: string | null;
}

export interface KitView { id: KitId; room: Room; parts: PartView[] }
/** `at`: when this was looked up. A job that ended later isn't in it. */
export interface KitsView { at: number; kits: KitView[] }

/** Who can sign in to an app of a kit. POST /api/agent/kits/account */
export interface KitAccount { name: string; password: string; line: string }

/** A paper that was put in on the page. GET /api/agent/kits/papers */
export interface Incoming {
  id: string;
  /** Of the file. */
  name: string;
  state: "reading" | "in" | "already" | "failed";
  /** What the paper is called now, and where to see it. */
  title: string;
  url: string;
  problem: string;
}
