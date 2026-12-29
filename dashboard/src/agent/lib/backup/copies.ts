/**
 * Which copies there are. The folder with the copies is what counts: this list
 * is written anew whenever the backup program looked there.
 */
import "server-only";
import { all, one, run, transaction } from "../core/db";
import { newId } from "../core/ids";
import type { Service } from "../dokploy";
import type { Heard } from "./told";
import type { Copy, CopyChoice, CopyReason, CopyTest, CopyView } from "./types";
import type { Attempt } from "./when";
import { besideWords, NOTES, SECRETS, SETTINGS } from "./words";

const KEEP_FAILURES_MS = 30 * 86_400_000;
const ASSISTANT = "switchyard-assistant";

interface Row { id: string; started_at: number; finished_at: number; reason: string; bytes: number; parts: string; error: string | null; test_detail: string | null }

function copyOf({ id, started_at, finished_at, reason, bytes, parts, test_detail }: Row): Copy {
  return {
    id, reason: reason as CopyReason, startedAt: started_at, finishedAt: finished_at, bytes,
    ...(JSON.parse(parts) as Pick<Copy, "only" | "parts" | "apps">), test: test_detail ? (JSON.parse(test_detail) as CopyTest) : null,
  };
}

/** The newest first, and last those with a date that is still to come: nobody knows how old they are. */
export const listCopies = (): Copy[] => all<Row>("SELECT * FROM backups WHERE status = 'done' ORDER BY started_at > ?, started_at DESC", Date.now()).map(copyOf);

/** Of everything. */
export const newestCopy = (): Copy | null => listCopies().find(({ only, startedAt }) => !only.length && startedAt <= Date.now()) ?? null;

export function getCopy(id: string): Copy | null {
  const row = one<Row>("SELECT * FROM backups WHERE status = 'done' AND id = ?", id);
  return row ? copyOf(row) : null;
}

/** Every call of the program ends with a list of what there is. If it didn't get that far, nothing is known. */
export function writeDown({ copies, folder }: Pick<Heard, "copies" | "folder">): void {
  if (!folder) return;
  transaction(() => {
    const now = Date.now();
    run("DELETE FROM backups WHERE status = 'done' OR started_at < ? OR started_at > ?", now - KEEP_FAILURES_MS, now);
    for (const { id, reason, startedAt, finishedAt, bytes, only, parts, apps, test } of copies) {
      run(
        "INSERT INTO backups (id, started_at, finished_at, status, reason, folder, bytes, parts, tested_at, test_ok, test_detail) VALUES (?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?)",
        id, startedAt, finishedAt, reason, id, bytes, JSON.stringify({ only, parts, apps }), test?.at ?? null, test ? Number(test.state === "ok") : null, test ? JSON.stringify(test) : null,
      );
    }
    // A copy of everything makes up for what went wrong before it, also when that copy is gone one day.
    run("UPDATE backups SET status = 'over' WHERE status = 'failed' AND started_at < (SELECT max(started_at) FROM backups WHERE status = 'done' AND started_at <= ? AND json_array_length(parts, '$.only') = 0)", now);
  });
}

/** One that nothing came of. `stopped`: because somebody wanted that. */
export function addFailure({ startedAt, reason, why, stopped = false }: { startedAt: number; reason: CopyReason; why: string; stopped?: boolean }): void {
  run("INSERT INTO backups (id, started_at, finished_at, status, reason, folder, error) VALUES (?, ?, ?, ?, ?, '', ?)", newId("copy"), startedAt, Date.now(), stopped ? "stopped" : "failed", reason, why);
}

/** What went wrong at last, unless a copy of everything was made since. */
export function lastFailure(): { at: number; why: string } | null {
  const row = one<Row>("SELECT * FROM backups WHERE status = 'failed' AND started_at <= ? ORDER BY started_at DESC LIMIT 1", Date.now());
  return row ? { at: row.started_at, why: row.error ?? "" } : null;
}

/** Everything is in it, or everything of this app, and it was tried out. */
export const isGood = ({ parts, test }: Copy, app?: string): boolean =>
  test?.state === "ok" && !parts.some(({ kind, owner }) => kind === "missing" && (!app || ownersOf(owner).includes(app)));

/** For the timer: which copies of everything there were. Without room to try one out, another one wouldn't be any better. */
export function attempts(): Attempt[] {
  return [
    ...listCopies().filter(({ only }) => !only.length)
      .map(({ startedAt, reason, parts, test }) => ({ startedAt, good: !parts.some(({ kind }) => kind === "missing") && test?.state !== "failed", night: reason === "night" })),
    // Whoever stopped it doesn't want it to start again in the same night.
    ...all<Row & { status: string }>("SELECT * FROM backups WHERE status <> 'done'").map(({ started_at, reason, status }) => ({ startedAt: started_at, good: status === "stopped", night: reason === "night" })),
  ];
}

/** Everybody who uses it, if several do. */
export const ownersOf = (owner: string): string[] => owner.split(",").filter(Boolean);

/** These apps, and all others that keep things in the same place: they go back together. */
export const withSharing = ({ parts }: Pick<Copy, "parts">, apps: readonly string[]): string[] =>
  [...new Set([...apps, ...parts.filter(({ kind, owner }) => kind === "volume" && ownersOf(owner).some((app) => apps.includes(app))).flatMap(({ owner }) => ownersOf(owner))])];
/** They are part of everything, and have nothing that could be put back by itself. */
const isOwn = (app: string) => /^(dokploy|switchyard)(-|$)/.test(app) && app !== ASSISTANT;

/** All that Dokploy knows is in it: which apps there are, and how each is made and started. */
export const hasSettings = ({ parts }: Pick<Copy, "parts">): boolean =>
  parts.some(({ kind }) => kind === "dokploy") && !parts.some(({ kind, owner }) => kind === "missing" && owner === "dokploy");

/** A stack can keep things in a folder beside its file. A copy has them with the settings of all apps, and only everything brings those back. */
export const keepsBeside = (service: Service): boolean => service.kind === "compose" && !!service.composeFile?.includes("../files");

/** To whom parts belong that aren't in a copy: "dokploy", "switchyard" or an app. */
export const missingOf = (parts: readonly { owner: string; name: string }[]): string[] => [...new Set(parts.flatMap(({ owner, name }) => (owner ? ownersOf(owner) : [name])))];

/** The same as the owner calls it. */
export const missingIn = (missing: readonly string[], nameOf: (app: string) => string): string[] =>
  missing.map((one) => (one === "dokploy" ? SETTINGS : one === "dokploy-secrets" ? SECRETS : one === "switchyard" ? NOTES : nameOf(one)));

/** What the owner calls an app: as it is called today, or as it was called then. */
export function nameIn({ apps }: Pick<Copy, "apps">, services: readonly Service[] | null): (app: string) => string {
  return (app) => app === ASSISTANT ? "Your assistant’s memory and files"
    : services?.find(({ appName }) => appName === app)?.name ?? apps.find((one) => one.app === app)?.name ?? (isOwn(app) ? "Switchyard" : app);
}

/** `services`: what there is today. Null: nobody knows. */
export function viewOf(copy: Copy, services: readonly Service[] | null): CopyView {
  const { parts, apps, test, ...rest } = copy;
  const nameOf = nameIn(copy, services);
  const saved = new Map<string, number>();
  for (const { kind, owner, bytes } of parts) {
    if (kind === "database" || kind === "volume") for (const app of ownersOf(owner)) saved.set(app, (saved.get(app) ?? 0) + bytes);
  }
  const known: CopyChoice[] = apps.map(({ app, kind, project }) => ({
    app, name: nameOf(app), project, kind: kind === "application" || kind === "compose" ? "app" : "database",
    bytes: saved.get(app) ?? 0, data: saved.has(app), gone: services !== null && !services.some(({ appName }) => appName === app),
  }));
  // Somebody may have started something without Dokploy. Or what Dokploy knows isn't in this copy, and with that none of the names.
  const others: CopyChoice[] = [...saved].filter(([app]) => !isOwn(app) && !apps.some((one) => one.app === app)).map(([app, bytes]) => ({
    app, name: nameOf(app), project: services?.find(({ appName }) => appName === app)?.projectName ?? "",
    kind: parts.some(({ kind, owner }) => kind === "database" && ownersOf(owner).includes(app)) ? "database" : "app", bytes, data: true, gone: false,
  }));
  const whole = !copy.only.length && hasSettings(copy);
  const beside = whole ? known.filter(({ app, data }) => !data && services?.some((one) => one.appName === app && keepsBeside(one))) : [];
  const missing = missingOf(parts.filter(({ kind }) => kind === "missing"));
  const empty = known.filter((one) => !one.data && !(one.gone && whole) && !beside.includes(one) && !missing.includes(one.app));
  const failedAt = parts.find(({ name }) => name === test?.what)?.owner;
  return {
    ...rest, whole, ahead: copy.startedAt > Date.now(),
    test: test && { ...test, what: failedAt ? ownersOf(failedAt).map(nameOf).join(", ") : test.what && nameOf(test.what) },
    choices: [...known.filter(({ data, gone }) => data || (gone && whole)).sort((a, b) => a.name.localeCompare(b.name)), ...others],
    beside: beside.length ? besideWords(beside.map(({ name }) => name)) : "",
    empty: empty.map(({ name }) => name).sort((a, b) => a.localeCompare(b)),
    missing: missingIn(missing, nameOf),
    tooBig: parts.filter(({ kind, info }) => kind === "outside" && info === "big").map(({ owner, name }) => (owner ? `${name} (${ownersOf(owner).join(", ")})` : name)),
    outside: parts.filter(({ kind, owner, info }) => kind === "outside" && info !== "big" && !isOwn(owner)).map(({ owner, name }) => ({ app: nameOf(owner), folder: name })),
  };
}
