/**
 * What the backup program says while it works (backup/backup.sh): one thing per
 * line, words with tabs between them, times in seconds.
 */
import "server-only";
import type { Copy, CopyApp, CopyPart, CopyPlace, CopyReason, CopyTest } from "./types";

export interface Problem { kind: string; owner: string; name: string; why: string }

export interface Heard {
  /** The copy that is being made, and why. */
  copy: { id: string; reason: CopyReason } | null;
  /** The copy that something is put back from, and what. No apps: everything. */
  from: { copy: string; apps: string[] } | null;
  /** How much there is to copy, and how much is copied. */
  need: number;
  bytes: number;
  /** What it is busy with. */
  doing: { what: string; owner: string; name: string } | null;
  /** How many things it did or tested so far, with the one it is busy with. */
  done: number;
  tests: number;
  made: { copy: string; bytes: number; missing: number } | null;
  tested: Omit<CopyTest, "at"> | null;
  failed: { what: string; about: string[] } | null;
  problems: Problem[];
  /** Deleted apps whose settings are back in Dokploy. */
  settings: string[];
  /** The files of the copy have taken the place of those that were there. */
  changed: boolean;
  /** Apps of which nothing runs or could run, so they have to be put online. */
  gone: string[];
  /** The apps that are as they were, or an empty list: everything is. */
  back: string[] | null;
  /** Apps that were newer than the copy when everything was put back. */
  newer: string[];
  /** Everything was being put back, and not all of it is done. `before`: the copy of how it was until then. `failed`: what went wrong at last, if anybody knows. */
  unfinished: { copy: string; before: string; since: number; done: string[]; failed: Heard["failed"] } | null;
  copies: Copy[];
  /** Said at the end of a list, so it is also the sign that there was one. */
  folder: Pick<CopyPlace, "disk"> & { free: number; size: number } | null;
}

const number = (text: string | undefined) => { const value = Number(text); return Number.isFinite(value) ? value : 0; };
const moment = (text: string | undefined) => number(text) * 1000;
const test = ([state, servers, tables, files, what = "", why = ""]: string[]): Omit<CopyTest, "at"> =>
  ({ state: state as CopyTest["state"], servers: number(servers), tables: number(tables), files: number(files), what, why });

const NOTHING = () => ({ copy: null, from: null, need: 0, bytes: 0, doing: null, done: 0, tests: 0, made: null, tested: null, failed: null, problems: [], settings: [], gone: [], back: null, newer: [], unfinished: null, copies: [], folder: null });

export function listen() {
  const heard: Heard = { ...NOTHING(), changed: false };
  const line = (text: string) => {
    const [first, ...rest] = text.split("\t");
    const [a = "", b = "", c = "", d = "", e = ""] = rest;
    const last = heard.copies.at(-1);
    switch (first) {
      case "started": heard.copy = { id: a, reason: b as CopyReason }; break;
      // It says this first, and once more when it goes on after a power cut. What it did until then is as it is.
      case "from": Object.assign(heard, NOTHING(), { from: { copy: a, apps: rest.slice(1) } }); break;
      case "room": heard.need = number(a); break;
      case "at": heard.bytes = number(a); break;
      case "doing":
        heard.doing = { what: a, owner: b, name: c };
        heard.done++;
        if (a === "settings") heard.settings.push(b);
        break;
      case "testing": heard.doing = { what: `test ${a}`, owner: b, name: c }; heard.tests++; break;
      case "made": heard.made = { copy: a, bytes: number(b), missing: number(c) }; break;
      case "tested": heard.tested = test(rest); break;
      case "failed": heard.failed = { what: a, about: rest.slice(1) }; break;
      case "problem": heard.problems.push({ kind: a, owner: b, name: c, why: d }); break;
      case "changed": heard.changed = true; break;
      case "gone": heard.gone.push(a); break;
      case "back": heard.back = rest.filter(Boolean); break;
      case "newer": heard.newer.push(b); break;
      case "unfinished": heard.unfinished = { copy: a, before: b, since: moment(c), done: d.split(",").filter(Boolean), failed: e ? { what: e, about: rest.slice(5) } : null }; break;
      case "copy":
        heard.copies.push({ id: a, reason: b as CopyReason, startedAt: moment(c), finishedAt: moment(d), bytes: number(e), only: (rest[5] ?? "").split(" ").filter(Boolean), parts: [], apps: [], test: null });
        break;
      case "part": last?.parts.push({ kind: a as CopyPart["kind"], owner: b, name: c, bytes: number(d), info: e }); break;
      case "app": last?.apps.push({ app: a, kind: b, id: c, name: d, project: e } satisfies CopyApp); break;
      case "test": if (last) last.test = { ...test([a, ...rest.slice(2)]), at: moment(b) }; break;
      case "folder": heard.folder = { free: number(a), size: number(b), disk: c === "same" || c === "other" ? c : "unknown" }; break;
    }
  };
  return { heard, line };
}
