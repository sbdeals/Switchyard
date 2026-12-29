/**
 * Every deployment is told once, with its real end.
 *
 * Dokploy answers a call with "yes, later". The deployment starts when its turn
 * comes, takes seconds or minutes, and can fail. A push to GitHub, or somebody
 * in Dokploy's own panel, starts one without Switchyard. All of them are in
 * Dokploy's list, and nothing in there says for sure which are ours: code from
 * Git gets the words of its last commit as its title once it is over. So
 * Switchyard remembers what it asked for, and pairs that with the list.
 */
import "server-only";
import { finishActivity, recordActivity, type NewActivity } from "../core/activity";
import { SYSTEM } from "../core/actor";
import { all, one, run, transaction } from "../core/db";
import { diagnoseDeployment } from "../deploy-diagnosis";
import { changesOnTheirWay, readDeploymentLogs, request } from "../dokploy";
import { UNSEEN } from "./calls";

/** One line of Dokploy's list. */
interface Deployment {
  deploymentId: string; title: string; description: string | null; status: "running" | "done" | "error" | "cancelled";
  createdAt: string; finishedAt: string | null; errorMessage: string | null;
  /** Neither: a planned task or a backup, which this is not about. */
  applicationId: string | null; composeId: string | null;
  application: App | null; compose: App | null;
}
interface App { name: string; environment?: { project?: { name: string } } }
interface Row { id: number; service_id: string; called_at: number | null; title: string | null; entry_id: string | null; dokploy_id: string | null; action: string | null }
type End = Pick<NewActivity, "result" | "error" | "ms"> & { detail?: string };

/** Both clocks belong to the same computer. */
const CLOCK_MS = 1_000;
/** A call that has neither a place in the queue nor a deployment after this time won't get one. */
const LOST_MS = 60_000;
/** The same, when Dokploy doesn't say what is in its queue. */
const LOST_WITHOUT_QUEUE_MS = 60 * 60_000;
/** With code. The command line says before it sends it that it comes, and gives up after two minutes. */
const isUpload = ({ action }: Row) => action === "application.dropDeployment";
const LOST_ON_THE_WAY_MS = 3 * 60_000;

const PUSHED_BY: Record<string, string> = { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket", gitea: "Gitea" };
/** Titles that say nothing more than "Put shop online" does. */
const PLAIN = /^(Manual deployment|Rebuild deployment|Deployment)$/;
/** What backup.sh says when it puts everything back, and `switchyard up` when it repairs an app. Nobody here can remember those, because Switchyard may be off. */
const BY_SWITCHYARD = /^(Put back from the copy of |Made again by Switchyard, )/;

const serviceOf = (record: { applicationId?: unknown; composeId?: unknown }) => String(record.applicationId ?? record.composeId ?? "");
/** The address for updates was called. Dokploy only says so until the deployment is over. */
const isPush = ({ description }: Deployment) => /^Hash:/.test(description ?? "");
/** Ours first, then what others did, the latest first. */
const openRows = () => all<Row>(`
  SELECT id, service_id, called_at, title, entry_id, dokploy_id, (SELECT action FROM activity WHERE activity.id = entry_id) AS action
  FROM deployments WHERE over = 0 ORDER BY called_at IS NULL, called_at, id DESC`);
/** The first time there can be a history of hundreds. Whoever waits for something that runs now must not wait for that. */
const AT_ONCE = 50;

const linesThatSay = (result: "waiting" | "unknown") =>
  all<{ id: string }>("SELECT id FROM activity WHERE result = ? AND id IN (SELECT entry_id FROM deployments WHERE over = 0)", result);

/** Nobody can look any more, at least for now: what is over by now must not be said to be under way. */
export function loseSight(): void {
  for (const { id } of linesThatSay("waiting")) finishActivity(id, UNSEEN);
}

/** One look at Dokploy's list. True: something runs or waits for its turn, so look again soon. */
export async function look(): Promise<boolean> {
  // The queue first: whatever has left it by now is in the list that is read next.
  const queue = openRows().some(({ dokploy_id }) => !dokploy_id) ? await queued() : null;
  const list = (await request<Deployment[]>("deployment.allCentralized"))
    .filter((record) => serviceOf(record)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const byId = new Map(list.map((record) => [record.deploymentId, record]));
  pair(list, queue);
  for (const row of openRows().filter(({ dokploy_id }) => dokploy_id).slice(0, AT_ONCE)) await follow(row, byId.get(row.dokploy_id!));
  if (list.length) {
    run("DELETE FROM deployments WHERE over = 1 AND (dokploy_id IS NULL OR dokploy_id NOT IN (SELECT value FROM json_each(?)))", JSON.stringify([...byId.keys()]));
  }
  for (const { id } of linesThatSay("unknown")) finishActivity(id, { result: "waiting", error: null });
  return openRows().length > 0;
}

/** The apps with a deployment that hasn't had its turn. Null: Dokploy doesn't say. */
async function queued(): Promise<Set<string> | null> {
  try {
    return new Set((await request<{ data: object }[]>("deployment.queueList")).map(({ data }) => serviceOf(data)));
  } catch {
    return null;
  }
}

/**
 * Finds out which of our calls each new deployment comes from. One that fits
 * none is somebody else's, but only when no call is left that it could belong to.
 */
function pair(list: Deployment[], queue: Set<string> | null): void {
  transaction(() => {
    const known = new Set(all<{ dokploy_id: string }>("SELECT dokploy_id FROM deployments WHERE dokploy_id IS NOT NULL").map((row) => row.dokploy_id));
    const calls = openRows().filter((row) => !row.dokploy_id);
    const fresh = new Set(list.filter((record) => !known.has(record.deploymentId)));
    const sent = new Set([...changesOnTheirWay].map(({ body }) => serviceOf(Object(body))));
    const callsFor = (record: Deployment) =>
      calls.filter((call) => call.service_id === serviceOf(record) && call.called_at! <= Date.parse(record.createdAt) + CLOCK_MS);
    const join = (call: Row, record: Deployment) => {
      calls.splice(calls.indexOf(call), 1);
      fresh.delete(record);
      run("UPDATE deployments SET dokploy_id = ?, over = ? WHERE id = ?", record.deploymentId, call.entry_id ? 0 : 1, call.id);
    };

    for (const record of fresh) {
      // In the order they were made. But code can stop on the way, and then whoever sent it begins again.
      const fits = callsFor(record).filter(({ title }) => title === record.title);
      const call = fits.find((one) => !isUpload(one)) ?? fits.at(-1);
      if (call) join(call, record);
    }
    for (const record of fresh) {
      const [call] = callsFor(record);
      if (call && /^Commit:/.test(record.description ?? "")) join(call, record);
      else if (isPush(record) || !(call || sent.has(serviceOf(record)))) {
        run("INSERT INTO deployments (service_id, dokploy_id) VALUES (?, ?)", serviceOf(record), record.deploymentId);
      }
    }
    for (const call of [...calls]) {
      const age = Date.now() - call.called_at!;
      const patience = isUpload(call) ? LOST_ON_THE_WAY_MS : LOST_MS;
      if (queue ? queue.has(call.service_id) || age < patience : age < LOST_WITHOUT_QUEUE_MS) continue;
      const record = [...fresh].find((other) => callsFor(other).includes(call));
      if (record) join(call, record);
      else { finish(call, null); calls.splice(calls.indexOf(call), 1); }
    }
  });
}

/** Writes down what is new about a deployment. `record` is missing when Dokploy doesn't have it any more. */
async function follow(row: Row, record: Deployment | undefined): Promise<void> {
  const end = !record ? null : record.status === "running" ? undefined : await endOf(record, row.called_at);
  if (row.entry_id || !record) return end === undefined ? undefined : finish(row, end);
  const { title, detail, name } = await story(record);
  const app = record.application ?? record.compose;
  const entry: NewActivity = {
    actor: { kind: "system", name }, action: record.applicationId ? "application.deploy" : "compose.deploy", title,
    target: {
      kind: record.applicationId ? "application" : "compose", id: row.service_id, name: app?.name ?? "an app",
      ...(app?.environment?.project ? { project: app.environment.project.name } : {}),
    },
    result: "waiting", ...end, detail: bothOf(detail, end?.detail),
    found: { at: Date.parse(record.createdAt), key: record.deploymentId },
  };
  transaction(() => run("UPDATE deployments SET entry_id = ?, over = ? WHERE id = ?", recordActivity(entry).id, end ? 1 : 0, row.id));
}

/** Where it came from, and what helps now that it failed. */
const bothOf = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n");

/** Null: Dokploy has no record of it. */
function finish({ id, entry_id }: Row, end: End | null): void {
  run("UPDATE deployments SET over = 1 WHERE id = ?", id);
  if (!entry_id) return;
  const line = one<{ detail: string; result: string }>("SELECT detail, result FROM activity WHERE id = ?", entry_id);
  if (end) finishActivity(entry_id, { ...end, detail: bothOf(line?.detail, end.detail) });
  // A line from a time when nobody could look says so already.
  else if (line?.result === "waiting") {
    finishActivity(entry_id, { result: "failed", error: "Dokploy has no record of how this ended. Perhaps it was canceled before its turn came." });
  }
}

/** The log can hold passwords, so only what is known about such an error is written down. */
async function endOf(record: Deployment, calledAt: number | null): Promise<End> {
  const ms = record.finishedAt ? Math.max(0, Date.parse(record.finishedAt) - (calledAt ?? Date.parse(record.createdAt))) : null;
  if (record.status === "done") return { result: "done", error: null, ms };
  if (record.status === "cancelled") return { result: "failed", error: "It was stopped before it was done.", ms };
  const log = await readDeploymentLogs(record.deploymentId).catch(() => "");
  const { plain, cause, fix } = diagnoseDeployment(log || record.errorMessage || "");
  if (plain) return { result: "failed", error: plain, detail: `${cause}. ${fix}`, ms };
  const what = /task: non-zero exit/.test(log) ? "It was started, but stopped by itself right away" : "Something went wrong while it was made ready";
  return { result: "failed", error: `${what}. Open the app to read what it said.`, ms };
}

/** Who started a deployment that isn't ours, and with what words. */
async function story(record: Deployment): Promise<{ title: string; detail: string; name: string }> {
  const app = (record.application ?? record.compose)?.name ?? "an app";
  const words = record.title.split("\n")[0].trim();
  const title = `Put ${app} online${words === "Rebuild deployment" ? " again" : ""}${words && !PLAIN.test(words) ? `: “${words.length > 90 ? `${words.slice(0, 89)}…` : words}”` : ""}`;
  if (BY_SWITCHYARD.test(words) && !record.description) return { title, name: SYSTEM.name, detail: "" };
  if (!isPush(record)) return { title, name: "Dokploy", detail: "Not started from this Switchyard, or from before it kept this list." };
  const path = record.applicationId ? `application.one?applicationId=${encodeURIComponent(record.applicationId)}` : `compose.one?composeId=${encodeURIComponent(record.composeId!)}`;
  const source = await request<{ sourceType?: string }>(path).then(({ sourceType }) => PUSHED_BY[sourceType ?? ""], () => undefined);
  return { title, name: source ?? "Update link", detail: source ? "Somebody pushed new code." : "Something called the address for its updates." };
}
