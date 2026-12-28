/**
 * Turns calls to Dokploy into lines a person understands: "Put shop online".
 *
 * Only ids and names are read from a call. Its other values can hold passwords
 * and never reach the activity list.
 */
import "server-only";
import { following, rememberCall, UNSEEN } from "../activity/calls";
import type { DokployChange } from "../dokploy";
import { reasonOf, recordActivity, type NewActivity } from "./activity";
import { currentActor } from "./actor";
import { currentGroup } from "./grouping";
import { nameOf } from "./names";
import type { Actor, Target, TargetKind } from "./types";

const DATABASES = new Set(["postgres", "mysql", "mariadb", "mongo", "redis", "libsql"]);
const APPS = new Set(["application", "compose", ...DATABASES]);

/** `%` is the name of the app or project. Quiet: housekeeping nobody asked for by name. */
const APP_CHANGES: Record<string, string> = {
  create: "Added %",
  deploy: "Put % online",
  redeploy: "Put % online again",
  dropDeployment: "Put % online",
  start: "Started %",
  stop: "Stopped %",
  reload: "Restarted %",
  delete: "Deleted %",
  remove: "Deleted %",
  move: "Moved %",
  update: "Changed the settings of %",
  saveEnvironment: "Changed the variables of %",
  saveExternalPort: "Changed who can reach %",
  changePassword: "Changed the password of %",
  cancelDeployment: "Canceled an update of %",
  killBuild: "Stopped a build of %",
  deployTemplate: "Added % from the catalog",
  import: "Changed the settings of %",
  refreshToken: "Made a new update link for %",
  saveBuildType: "Changed how % is built",
  updateTraefikConfig: "Changed how % is reached",
  rebuild: "Started % from scratch",
};

const OTHER_CHANGES: Record<string, string> = {
  "project.create": "Made the project %",
  "project.update": "Changed the project %",
  "project.remove": "Deleted the project %",
  "project.duplicate": "Copied the project %",
  "environment.create": "Made the environment %",
  "environment.update": "Changed the environment %",
  "environment.remove": "Deleted the environment %",
  "environment.duplicate": "Copied the environment %",
  "domain.create": "Gave % an address",
  "domain.update": "Changed an address of %",
  "domain.delete": "Removed an address of %",
  "port.create": "Opened a port of %",
  "port.update": "Changed a port of %",
  "port.delete": "Closed a port of %",
  "mounts.create": "Gave % storage",
  "mounts.create file": "Gave % a file",
  "mounts.update": "Changed the storage of %",
  "mounts.update file": "Changed a file of %",
  "mounts.remove": "Removed storage of %",
  "rollback.rollback": "Put an earlier version of % back",
  "redirects.create": "Added a redirect to %",
  "redirects.update": "Changed a redirect of %",
  "redirects.delete": "Removed a redirect of %",
  "security.create": "Put a password in front of %",
  "security.update": "Changed the password in front of %",
  "security.delete": "Removed the password in front of %",
  "backup.create": "Planned a backup of %",
  "backup.update": "Changed a backup of %",
  "backup.remove": "Removed a planned backup of %",
  "schedule.create": "Planned a task for %",
  "schedule.update": "Changed a planned task of %",
  "schedule.delete": "Removed a planned task of %",
  "schedule.runManually": "Ran a planned task of %",
  "volumeBackups.create": "Planned a backup of the files of %",
  "volumeBackups.delete": "Removed a planned backup of the files of %",
  "network.create": "Made a private network",
  "network.remove": "Removed a private network",
  "destination.create": "Added a place for backups",
  "destination.update": "Changed a place for backups",
  "destination.remove": "Removed a place for backups",
  "notification.remove": "Removed an alert",
  "certificates.create": "Added a certificate",
  "certificates.remove": "Removed a certificate",
  "sshKey.create": "Added a key for private code",
  "sshKey.remove": "Removed a key for private code",
  "user.createApiKey": "Made a key for Dokploy",
  "user.deleteApiKey": "Removed a key for Dokploy",
  "settings.updateServer": "Updated Dokploy, which runs the apps",
};

/** Calls that only look, or that Switchyard makes on the way to something else. */
const QUIET = /^(ai\.|patch\.|github\.|sensitiveAction\.)|\.(test\w*Connection|testRegistry\w*|validateDomain|generateDomain|previewTemplate|processTemplate|fetchSourceType|cleanQueues|clearDeployments|importPreview|markRunning|changeStatus|toggleTemplateBookmark)$/;

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

function targetOf(router: string, body: Record<string, unknown>, answer: unknown): Target | null {
  const created = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const find = (field: string) => text(body[field]) ?? text(created[field]);
  const known = (kind: TargetKind, id: string): Target => {
    const saved = nameOf(id);
    // A rename or a new app carries its name; everything else only its id.
    const name = (APPS.has(router) || router === "project" ? text(body.name) : undefined) ?? saved?.name ?? text(created.name);
    return { kind, id, name: name ?? "an app", ...(saved?.project ? { project: saved.project } : {}) };
  };
  for (const type of APPS) {
    const id = find(`${type}Id`);
    if (id) return known(DATABASES.has(type) ? "database" : (type as "application" | "compose"), id);
  }
  const project = find("projectId");
  if (project && router === "project") {
    return { kind: "project", id: project, name: text(body.name) ?? nameOf(project)?.name ?? "a project" };
  }
  return null;
}

/** null: nothing worth telling. */
export function describeChange(path: string, body: unknown, answer?: unknown): { action: string; title: string; target: Target | null } | null {
  const action = path.split("?")[0];
  if (QUIET.test(action)) return null;
  const [router, verb = ""] = action.split(".");
  const values = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const target = targetOf(router, values, answer);
  let phrase = (typeof values.content === "string" && OTHER_CHANGES[`${action} file`]) || OTHER_CHANGES[action];
  if (!phrase && APPS.has(router)) {
    phrase = APP_CHANGES[verb] ?? (/^save\w+Provider$/.test(verb) ? "Changed where % comes from" : "Changed %");
  }
  if (!phrase && router === "notification") phrase = "Changed the alerts";
  if (!phrase && verb.startsWith("manualBackup")) phrase = "Made a backup of a database";
  phrase ??= "Changed something in Dokploy, which runs the apps";
  const name = target?.name ?? text(values.name) ?? (router === "project" || router === "environment" ? "" : "an app");
  return { action, title: phrase.replaceAll("%", () => name).trim(), target };
}

/** What Dokploy calls a deployment that comes without a title. Only these go on after the answer. */
const DEPLOYS: Record<string, string> = { deploy: "Manual deployment", redeploy: "Rebuild deployment", dropDeployment: "Manual deployment" };

/** No answer in time isn't a no. */
const unanswered = (error: unknown) => error instanceof Error && error.cause instanceof Error && /^(Timeout|Abort)Error$/.test(error.cause.name);

/** Listener for `onDokployChange`. */
export function writeDownChange({ path, body, answer, error, email, ms, quiet }: DokployChange): void {
  const change = describeChange(path, body, answer);
  if (!change) return;
  const [router, verb] = change.action.split(".");
  const late = unanswered(error);
  const goesOn = (router === "application" || router === "compose") && Object.hasOwn(DEPLOYS, verb) && change.target && (!error || late);
  const remember = (entryId: string | null) => {
    if (goesOn) rememberCall({ serviceId: change.target!.id, calledAt: Date.now() - ms, title: text(Object(body).title) ?? DEPLOYS[verb], entryId });
  };
  if (quiet) return remember(null);
  const group = currentGroup();
  if (group) {
    // One action of the assistant is one entry; what it took is the small print.
    group.lines.push(error ? `${change.title}: failed` : change.title);
    group.target ??= change.target;
    remember(null);
    return;
  }
  const actor: Actor = currentActor() ?? (email ? { kind: "owner", name: email } : { kind: "system", name: "Switchyard" });
  const end: Pick<NewActivity, "result" | "error"> = goesOn ? (following.active ? { result: "waiting" } : UNSEEN)
    : error ? { result: late ? "unknown" : "failed", error: reasonOf(error) } : { result: "done" };
  remember(recordActivity({ actor, action: change.action, title: change.title, target: change.target, ms: goesOn ? null : ms, ...end }).id);
}
