/**
 * Whole programs and bigger sites that an assistant wrote: Switchyard's own one
 * in its computer, others (Claude Code, Codex, ...) in the folder they work in.
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { ASSISTANT, ASSISTANT_USER, WORKSPACE } from "../../assistant/home";
import { readBuilderSelection } from "../../builder-selection-store";
import { runInBox } from "../../containers";
import { Refusal } from "../../core/route";
import type { Actor } from "../../core/types";
import { createUploadApplication, deployUpload, saveAppBuildType, type Application } from "../../dokploy";
import { whatGetsLost } from "../../loss";
import { deployAndCheck } from "../deploy";
import { workPermission } from "../keys";
import { withLoss } from "../losing";
import { earlierApp, openUp, placeForNewApp, planForNewApp } from "../new-app";
import { reachOf, reachWords } from "../places";
import { tool } from "../registry";
import { finishWork } from "../run";
import { aboutLeftOut, buildOf, MOST_PACKED, NOT_ONLINE, unpackSource, zipOf, type Source } from "../source";
import type { PlanWithStamp, ToolContext, ToolResult } from "../types";
import { changeVariables, checkName } from "../variables";
import { contentOf, keepVersion, versionBefore, versionsOf, type Way } from "../versions";
import { domainsOf, findApp, forgetWorkspace, targetOf } from "../workspace";

interface FolderApp { name: string; project?: string; variables?: Record<string, string>; private?: boolean }

const COMMON = {
  name: { type: "string", description: "Short name. The same name again puts a new version online", maxLength: 60 },
  variables: { type: "object", additionalProperties: { type: "string" }, description: "{\"TZ\": \"Europe/London\"}. Never a password: ask_for_secret is for those" },
  project: { type: "string", description: "Leave it out for the usual one", maxLength: 80 },
  private: { type: "boolean", description: "true: only other apps can reach it" },
} as const;

export const NEEDS = "At the top it needs an index.html, a Dockerfile with EXPOSE, or a package.json with a start script. A program has to listen on 0.0.0.0 and the port in PORT.";

/** The app of this name, if it came as a folder before. */
async function earlierFolder({ name, project }: FolderApp, actor: Actor): Promise<Application | null> {
  const found = await earlierApp(name, project, actor);
  if (!found || (found.kind === "application" && found.sourceType === "drop")) return found;
  throw new Refusal(`"${found.name}" already exists and doesn't come from a folder. Choose another name.`);
}

async function planFor(app: FolderApp, actor: Actor, code: string, stamp: string): Promise<PlanWithStamp> {
  const { name, project, variables = {}, private: hidden } = app;
  const names = Object.keys(variables).map(checkName);
  const more = names.length ? [`With the settings ${names.join(", ")}`] : [];
  const earlier = await earlierFolder(app, actor);
  if (!earlier) {
    const plan = await planForNewApp({ name, project, actor, open: !hidden, what: `Build and start ${code}`, more });
    return { ...plan, stamp: JSON.stringify([plan.lines, stamp]) };
  }
  const [address] = domainsOf(earlier);
  return withLoss(earlier, "deploy", {
    title: `Put a new version of “${earlier.name}” online`, target: targetOf(earlier), risk: "change", verb: "Put it online", stamp,
    lines: [`Build and start ${code}`, ...more, "Keep the version from now, so that it can come back", ...(address ? [reachWords[reachOf(address.host)]] : [])],
  });
}

async function putOnline({ name, project, variables, private: hidden }: FolderApp, source: Source, earlier: Application | null, context: ToolContext): Promise<ToolResult> {
  const { build, port, recipe } = buildOf(source.files);
  const zip = await zipOf(recipe ? new Map([...source.files, ["Dockerfile", Buffer.from(recipe)]]) : source.files);
  context.note("Setting it up");
  const id = earlier?.id ?? await createUploadApplication(name.trim(), (await placeForNewApp(project, context.actor)).environmentId);
  forgetWorkspace();
  const service = await findApp(id, context.actor, { maxAgeMs: 0 }) as Application;
  if (variables) await changeVariables(service, { set: variables });
  if (!earlier && !hidden) await openUp(id, name, port, undefined);
  const result = await deployZip(service, zip, { build: build.buildType, port }, context, `Put ${earlier ? `a new version of ${service.name}` : service.name} online`);
  const notes = [
    source.leftOut.length ? aboutLeftOut(source.leftOut) : "",
    recipe && !result.ok ? "It was built with Switchyard's own Dockerfile. If that is the reason, write another one at the top of the folder." : "",
    source.scripts.length && !result.ok ? `Files lose their right to be executed on the way (${source.scripts.slice(0, 5).join(", ")}). Start them with sh.` : "",
  ].filter(Boolean);
  return notes.length ? { ...result, text: `${result.text}\n${notes.join("\n")}` } : result;
}

async function deployZip(service: Application, zip: Buffer, way: Way, context: ToolContext, title: string): Promise<ToolResult> {
  if ((await versionsOf(service.id))[0]?.content !== contentOf(zip)) context.isNew?.();
  // Somebody may have chosen another way to build it since.
  if (way.build && (await readBuilderSelection(service.id))?.mode !== "chosen") await saveAppBuildType(service.id, { buildType: way.build });
  return deployAndCheck(service, context, {
    title, port: way.port,
    async start() {
      await deployUpload(service.id, zip, way.port);
      await keepVersion(service.id, zip, way);
    },
  });
}

export async function folderBefore(service: Application): Promise<{ at: number; put(context: ToolContext): Promise<ToolResult> } | null> {
  const before = await versionBefore(service.id);
  return before && {
    at: before.at, put: async (context) => deployZip(service, await before.read(), before.way, context, `Took ${service.name} back to the version before`),
  };
}

// ---- from the assistant's own computer ----------------------------------------------------------------------------

const LEAVE_OUT = NOT_ONLINE.map((name) => `--exclude=${name}`);
// Check the physical directory after entering it. A link in the workspace could point at the assistant's keys.
const PACK = 'cd -P "$1" 2>/dev/null || exit 9; case "$(pwd -P)" in "$2"/*) ;; *) exit 9 ;; esac; most=$3; shift 3; tar "$@" -czf - . | head -c "$most"';

async function fromItsComputer(folder: string, signal: AbortSignal): Promise<Source> {
  const place = path.posix.resolve(WORKSPACE, folder);
  if (!place.startsWith(`${WORKSPACE}/`) || /[\\\0\r\n]|^[a-z]:/i.test(folder)) {
    throw new Refusal("Only a folder inside your workspace can go online. Copy it there first.");
  }
  const { code, bytes } = await runInBox(
    ASSISTANT, ["sh", "-c", PACK, "sh", place, WORKSPACE, String(MOST_PACKED + 1), ...LEAVE_OUT],
    { user: String(ASSISTANT_USER), signal, most: MOST_PACKED + 1 },
  );
  if (code !== 0) throw new Refusal("There is no folder with that name inside your workspace.");
  return unpackSource(bytes);
}

// Keep just the fingerprint while waiting. Approval re-plans in a fresh context before running.
const checked = new WeakMap<ToolContext, { stamp: string; earlier?: string }>();

export const publishFolder = tool<FolderApp & { folder: string }>({
  name: "publish_folder", title: "Put something it built online", risk: "danger", only: "assistant", advanced: true,
  description: `Deploys a folder from your own computer as an app, or as its new version. ${NEEDS}`,
  input: {
    type: "object", required: ["name", "folder"],
    properties: { name: COMMON.name, folder: { type: "string", description: `Inside ${WORKSPACE}, like shop`, maxLength: 400 }, variables: COMMON.variables, project: COMMON.project, private: COMMON.private },
  },
  doing: ({ name }) => `Putting “${name}” online`,
  async plan({ folder, ...app }, context) {
    const { files, stamp } = await fromItsComputer(folder, context.signal);
    const { words } = buildOf(files);
    const plan = await planFor(app, context.actor, `its ${files.size === 1 ? "file" : `${files.size} files`} from ${folder}, ${words}`, stamp);
    checked.set(context, { stamp, earlier: plan.target?.id });
    return plan;
  },
  async run({ folder, ...app }, context) {
    const expected = checked.get(context);
    const source = await fromItsComputer(folder, context.signal);
    const earlier = await earlierFolder(app, context.actor);
    if (expected?.stamp !== source.stamp || expected.earlier !== earlier?.id) {
      throw new Refusal("The folder or the app changed while preparing the deployment. Check it and ask again.");
    }
    return putOnline(app, source, earlier, context);
  },
});

/** The built-in assistant can deploy its workspace directly. Only external agents receive an upload address. */
export const deployWorkspaceFolder = {
  ...publishFolder, name: "deploy_folder", title: "Deploy a workspace folder",
  description: "Deploy an existing workspace folder as an app or update it. Use a folder relative to your workspace.",
};

// ---- from where another assistant works ---------------------------------------------------------------------------

/** Stands in a text for Switchyard's address, the way the one who reads it reaches Switchyard. */
export const HERE = "{{switchyard}}";
const VALID_MS = 60 * 60_000;
/**
 * `unpackSource` leaves these out as well, but Switchyard may be far away. Builds copy an example, which ends in .example,
 * .sample, .template or .dist. tar knows no exceptions, so the last letters of a name decide.
 * In quotes, because the shell of a Mac doesn't run a line with a star that fits no file.
 */
const STAYS_THERE = [
  ...NOT_ONLINE, ".svn", ".hg", ".vscode", ".idea", ".cursor", ".claude", ".codex",
  ".env", ...["[!et]", "[!lt]e", "[!p]le", "[!m]ple", "[!a]mple", "[!a]te", "[!l]ate", "[!p]late", "[!s]t", "[!i]st", "[!d]ist"].map((end) => `.env*${end}`),
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".terraform", ".netrc", ".pgpass", ".my.cnf", ".s3cfg", ".pypirc", ".git-credentials", ".dev.vars", ".mcp.json",
].map((name) => `--exclude='${name}'`).join(" ");

/** `earlier`: the app that gets a new version. Null: the owner knows that there will be a new one. `loses`: they know that, too. */
interface Ticket { actor: Actor; app: FolderApp; earlier: string | null; loses: boolean; until: number; used: boolean; check: () => void }
const g = globalThis as unknown as { __switchyardUploads?: Map<string, Ticket> };
const tickets = (g.__switchyardUploads ??= new Map());
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const wouldLose = async (app: Application | null) => app !== null && (await whatGetsLost(app, "deploy")).state !== "nothing";

export const deployFolder = tool<FolderApp>({
  name: "deploy_folder", title: "Put a folder it works in online", risk: "danger", only: "agent",
  description: "Deploys the project folder you are working in as an app, or as its new version. Answers with a command that you run in that folder.",
  input: { type: "object", required: ["name"], properties: COMMON },
  doing: ({ name }) => `Getting ready for the code of “${name}”`,
  plan: (app, { actor }) => planFor(app, actor, `the code that ${actor.name} sends`, actor.keyId ?? ""),
  async run(app, { actor, isNew }) {
    // Whoever repairs a program asks for this after each change.
    isNew?.();
    const check = workPermission(actor.keyId);
    const now = await earlierFolder(app, actor);
    const loses = await wouldLose(now);
    check();
    const token = randomBytes(32).toString("base64url");
    const at = Date.now();
    for (const [key, { until }] of tickets) if (until < at) tickets.delete(key);
    tickets.set(hashOf(token), { actor, app, earlier: now?.id ?? null, loses, until: at + VALID_MS, used: false, check });
    return {
      ok: true, summary: `Got ready for the code of ${app.name.trim()}`,
      text: `READY. Nothing is online yet. Run this in the project folder. It sends the folder, shows how it goes, and ends with DONE or with what is wrong. The address works once, for an hour.

tar -czf - ${STAYS_THERE} . | curl -sSN -T - ${HERE}/api/agent/mcp/upload/${token}

${NEEDS} Files like .env stay here: the app gets its passwords with ask_for_secret.
In PowerShell, exclude directory junctions first. Windows tar can follow them outside the project. Write the archive to a file outside the folder and send it with curl.exe -sSN -T ../app.tgz <the address>`,
    };
  },
});

/** A long upload can outlive the key or the project permissions that authorized it. */
function checkTicket(ticket: Ticket | undefined): asserts ticket is Ticket {
  if (ticket && ticket.until >= Date.now()) {
    try { return ticket.check(); } catch (error) { if (!(error instanceof Refusal)) throw error; }
  }
  throw new Refusal("This address was already used, or it is too old. Call deploy_folder again.", 404);
}

/** The code arrives. `body` is only read for somebody who was given this address. */
export async function receiveFolder(token: string, body: () => Promise<Buffer>): Promise<{ files: number; putOnline(note: (text: string) => void): Promise<ToolResult> }> {
  const ticket = tickets.get(hashOf(token));
  checkTicket(ticket);
  if (ticket.used) throw new Refusal("The code is already on its way.", 409);
  ticket.used = true;
  let source: Source;
  try {
    source = await unpackSource(await body());
    buildOf(source.files);
  } catch (error) {
    ticket.used = false; // Nothing happened yet: they can send it again.
    throw error;
  }
  tickets.delete(hashOf(token));
  checkTicket(ticket);
  const { actor, app, earlier, loses } = ticket;
  return {
    files: source.files.size,
    putOnline: (note) => finishWork({ actor, tool: "deploy_folder", title: `Put ${app.name.trim()} online` }, async (context) => {
      const now = await earlierFolder(app, actor);
      if ((now?.id ?? null) !== earlier) throw new Refusal(`"${app.name}" was added or deleted since you asked. Call deploy_folder again.`);
      if (!loses && await wouldLose(now)) throw new Refusal(`${app.name} may have saved something since you asked, and that would get lost. Call deploy_folder again, so that the owner is asked first.`);
      checkTicket(ticket);
      return putOnline(app, source, now, context);
    }, note),
  };
}
