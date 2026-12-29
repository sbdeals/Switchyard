/** Papers that the owner put in on the page: reading one takes a while, and several wait in line. */
import "server-only";
import { recordActivity } from "../core/activity";
import { newId } from "../core/ids";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import type { Actor } from "../core/types";
import { addPaper, linkTo } from "./papers";
import { partState, type Here } from "./state";
import type { Incoming } from "./types";

const KEEP = 60;
/** `app`: the one it went into. */
type Entry = Incoming & { app: string | null };
const g = globalThis as unknown as { __switchyardIncoming?: Map<string, Entry> };
const incoming = (g.__switchyardIncoming ??= new Map());
const appNow = (): string | null => (partState("papers") as Here | null)?.composeId ?? null;

/** The newest first. When their app is gone, so are they. */
export const incomingPapers = (): Incoming[] => [...incoming.values()].filter(({ app }) => app === appNow()).reverse();

/** Returns when it is handed over. How the reading goes is in the list. */
export async function takePaper(name: string, bytes: Buffer, by: Actor): Promise<Incoming> {
  const { read } = await addPaper(name, bytes);
  const entry: Entry = { id: newId("paper"), name, state: "reading", title: "", url: "", problem: "", app: appNow() };
  const say = (change: Partial<Incoming>) => { incoming.set(entry.id, { ...entry, ...change }); publish({ type: "settings", area: "papers" }); };
  say({});
  for (const old of [...incoming.values()].filter(({ state }) => state !== "reading").slice(0, -KEEP)) incoming.delete(old.id);
  void read.then(({ id, title, already }) => {
    say({ state: already ? "already" : "in", title, url: linkTo(id) });
    if (!already) recordActivity({ actor: by, action: "papers.add", title: `Added “${title}” to the papers`, result: "done" });
  }).catch((error) => {
    if (!(error instanceof Refusal)) console.error("[kits] a paper:", error instanceof Error ? error.message : error);
    say({ state: "failed", problem: error instanceof Refusal ? error.message : "That didn't work. Try this one again." });
  });
  return entry;
}
