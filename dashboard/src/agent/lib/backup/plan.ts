/** What putting something back will do, worked out before it is done. The page and the assistant's question show the same. */
import "server-only";
import { Refusal } from "../core/route";
import type { Service } from "../dokploy";
import { systemWorkspace } from "../gateway/workspace";
import { getCopy, hasSettings, keepsBeside, listCopies, missingIn, missingOf, nameIn, ownersOf, viewOf, withSharing } from "./copies";
import { settingsReadable } from "./present";
import type { Copy, RestorePlan } from "./types";
import { atStart, besideWords, list, moment, SETTINGS } from "./words";

/** The app reaches it by this name, wherever that is written down. */
const uses = (service: Service, database: string) =>
  `${service.env ?? ""}\n${service.kind === "compose" ? service.composeFile ?? "" : ""}`.includes(database);

/** What can't be copied of how it is now, or couldn't when that was tried last. */
async function unreadable(apps: readonly string[]): Promise<string[]> {
  const last = listCopies().find(({ only, startedAt }) => startedAt <= Date.now() && (!only.length || (apps.length > 0 && apps.every((app) => only.includes(app)))));
  const missing = missingOf(last?.parts.filter(({ kind, owner }) => kind === "missing" && (!apps.length || ownersOf(owner).some((app) => apps.includes(app)))) ?? []).filter((one) => !/^dokploy(-secrets)?$/.test(one));
  return [...(apps.length || await settingsReadable() ? [] : ["dokploy"]), ...missing];
}

/** That how it is now is copied first, and what that is worth. */
function wayBack(without: readonly string[], nameOf: (app: string) => string, what: string): string {
  if (!without.length) return `First, a copy of how ${what} now is made. With it you can undo this`;
  const others = without.filter((one) => one !== "dokploy");
  return [
    `First, how ${what} now is copied`,
    ...(others.length < without.length ? [`${atStart(SETTINGS)} can't be read anymore, so this can't be undone as a whole: only single apps can be put back from that copy`] : []),
    ...(others.length ? [`${atStart(list(missingIn(others, nameOf)))} couldn't be copied last time. If it is like that again, what was saved there since then is gone for good`] : []),
  ].join(". ");
}

export interface Planned extends RestorePlan {
  copy: Copy;
  /** What was asked for. Empty: everything. */
  apps: string[];
  names: string[];
  /** Deleted since. */
  gone: string[];
}

/** `apps`: as Dokploy calls them. None: everything. */
export async function planRestore(id: string, apps: readonly string[]): Promise<Planned> {
  const copy = getCopy(id);
  if (!copy) throw new Refusal("This copy isn't there anymore.", 404);
  const services = await systemWorkspace({ maxAgeMs: 10_000 }).then((all) => all.services, () => null);
  const { choices, missing, startedAt, test, ahead } = viewOf(copy, services);
  const nameOf = nameIn(copy, services);
  const when = moment(startedAt);
  const trust = [...(ahead ? ["The date of this copy is still to come, so nobody knows how old it is"] : []), ...(!test ? ["This copy was never tested"] : test.state === "skipped" ? ["This copy wasn't tested, because there was no room for it"]
    : test.state === "failed" ? [`This copy failed its test${test.what ? `: “${test.what}” couldn't be opened` : ""}`] : [])];

  if (!apps.length) {
    if (copy.only.length) throw new Refusal(`This is a copy only of ${list(copy.only.map(nameOf))}.`);
    if (!hasSettings(copy)) throw new Refusal("The settings of all your apps aren't in this copy, so everything can't be put back from it. Single apps can.");
    const newer = (services ?? []).filter(({ appName }) => !copy.apps.some(({ app }) => app === appName)).map(({ name }) => name);
    const without = await unreadable([]);
    return {
      copy, apps: [], names: [], gone: [], also: [], without,
      title: `Put everything back as it was on ${when}`, why: "What was changed or saved since then will be gone.", verb: "Put everything back",
      lines: [
        ...trust,
        // The day this is for is also the one when Dokploy is broken.
        ...(services ? [] : ["Dokploy, the program that runs your apps, doesn't answer. So Switchyard can't say which apps are newer than the copy. Those will be deleted"]),
        ...(newer.length ? [`${list(newer)} ${newer.length > 1 ? "are" : "is"} newer than the copy and will be deleted`] : []),
        ...(missing.length ? [`${atStart(list(missing))} ${missing.length > 1 ? "aren't" : "isn't"} in this copy and may be missing afterwards`] : []),
        wayBack(without, nameOf, "everything is"),
        "Accounts and passwords are those from then, too. Whoever you have removed since can sign in again",
        "All apps are off for some minutes, and so is this page. It comes back by itself. If you have to sign in again, use the password from that day, and with two-step sign-in the phone or a spare code from then",
      ],
    };
  }

  if (!services) throw new Refusal("Dokploy, the program that runs your apps, doesn't answer right now, and without it a single app can't be put back. Try again in a minute. If it stays like this, put everything back.", 503);
  const beside = services.filter((service) => apps.includes(service.appName) && keepsBeside(service));
  const wanted = [...new Set(apps)].map((app) => choices.find((one) => one.app === app) ?? app);
  const unknown = wanted.find((one) => typeof one === "string");
  if (typeof unknown === "string") {
    throw new Refusal(hasSettings(copy) && beside.some(({ appName }) => appName === unknown) ? besideWords([nameOf(unknown)]) : `“${nameOf(unknown)}” has no saved data in this copy, so there is nothing to put back.`);
  }
  const chosen = wanted.filter((one) => typeof one !== "string");
  const names = chosen.map(({ name }) => name);
  const gone = chosen.filter((one) => one.gone);
  const many = chosen.length > 1;
  // The settings of the apps are with Dokploy, and only a copy of everything has that.
  const dataOnly = !hasSettings(copy) && gone.length > 0;
  const sharing = withSharing(copy, apps).filter((app) => !apps.includes(app) && !app.startsWith("switchyard")).map(nameOf);
  const databases = choices.filter(({ app, kind, data }) => kind === "database" && data && !apps.includes(app) && services.some((service) => apps.includes(service.appName) && uses(service, app)));
  const without = await unreadable(apps);
  return {
    copy, without, apps: chosen.map(({ app }) => app), names, gone: gone.map(({ app }) => app), also: databases.map(({ app, name }) => ({ app, name })),
    title: `Put ${dataOnly ? `what was saved in ${list(names)}` : list(names)} back as ${many && !dataOnly ? "they were" : "it was"} on ${when}`,
    why: gone.length === chosen.length ? "" : `What was saved in ${many ? "them" : "it"} since then will be gone.`,
    verb: many ? "Put them back" : "Put it back",
    lines: [
      ...trust,
      ...gone.map(({ name, data }) => (dataOnly ? `“${name}” was deleted since, and this copy only has what was saved in it. The app itself doesn't come back. A complete copy has both`
        : `“${name}” was deleted since. It comes back with its settings and is put online again${data ? "" : missing.includes(name) ? ". What it had saved couldn't be copied then, so it comes back empty" : ". It had nothing saved"}`)),
      ...(sharing.length ? [`${list(sharing)} ${sharing.length > 1 ? "use" : "uses"} the same saved data, so ${sharing.length > 1 ? "they go" : "it goes"} back, too`] : []),
      ...(beside.length ? [`What ${list(beside.map(({ name }) => name))} ${beside.length > 1 ? "have in the folders beside their compose files" : "has in the folder beside its compose file"} (../files) stays as it is now, unless it is a database. Only putting everything back brings that back, too`] : []),
      ...(gone.length === chosen.length ? [] : [`${many ? "Their" : "Its"} settings stay as they are now`, wayBack(without, nameOf, many ? "they are" : "it is"), `${many ? "They are" : "It is"} off for a few minutes`]),
    ],
  };
}
