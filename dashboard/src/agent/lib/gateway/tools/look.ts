/** Looking: changes nothing, so it never asks. */
import "server-only";
import { listActivity, type ActivityFilter } from "../../core/activity";
import { conversationApproval } from "../../core/approvals";
import { Refusal } from "../../core/route";
import type { Actor } from "../../core/types";
import { containersOf, partsOf, readRecentLogs } from "../../docker";
import { listTemplates, readDeploymentLogs, readMounts, type Service } from "../../dokploy";
import { PARTS } from "../../kits/catalogue";
import { stripAnsi, withPart } from "../../log-export";
import { buildServiceReferenceGraph } from "../../service-references";
import { appUrl } from "../../app-url";
import { serviceLabel } from "../../service-meta";
import { whoReaches } from "../../walls/state";
import { besideThePage, RECENT_MS, seeWhetherItWorks } from "../deploy";
import { learnContainer } from "../known-values";
import { openPorts, reachOf, reachWords } from "../places";
import { quoted, quotedLog, quotedOutput } from "../redact";
import { tool } from "../registry";
import { outcomeOf } from "../run";
import { coverSpoken } from "../spoken";
import type { InputSchema } from "../types";
import { variableNames } from "../variables";
import { allowedProjects, domainsOf, findApp, listedName, stateOf, systemWorkspace, targetOf, visible } from "../workspace";
import { PAGE_FILE } from "./pages";

const APP = { type: "string", description: "Name of the app, as list_apps shows it", maxLength: 120 } as const;
export const appInput: InputSchema = { type: "object", properties: { app: APP }, required: ["app"] };

/** In hours, never "yesterday": this computer's clock may already be in another day than its owner. */
export const ago = (time: string | number | null | undefined, now = Date.now()): string => {
  const at = typeof time === "string" ? Date.parse(time) : time;
  if (!at) return "at an unknown time";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
};

/** Every line says all of it: under headings, a small model puts apps into the wrong project. */
function line(service: Service, whichProject: boolean): string {
  const [address] = domainsOf(service);
  return `- ${listedName(service)}: ${stateOf(service).words}${address ? `, ${appUrl(address)}` : ""}${whichProject ? `, project ${service.projectName}` : ""}`;
}

const listApps = tool<Record<string, never>>({
  name: "list_apps", title: "See your apps", risk: "look",
  description: "Lists what runs here: every app, website, service and database, with its status and address. Call it first: it shows the exact names.",
  input: { type: "object", properties: {} },
  doing: () => "Looking at your apps",
  run: async (_, { actor }) => {
    const { services, projects } = await visible(actor);
    if (!services.length) return { ok: true, summary: "Looked at your apps: there are none yet", text: "There are no apps yet." };
    const text = services.map((service) => line(service, projects.length > 1)).join("\n");
    const empty = projects.filter(({ projectId }) => !services.some((service) => service.projectId === projectId)).map(({ name }) => name);
    const off = services.filter((service) => { const { up, busy } = stateOf(service); return !up && !busy; }).map(listedName);
    return {
      ok: true, summary: `Looked at your ${services.length === 1 ? "app" : `${services.length} apps`}`,
      // A small model overlooks the one that is off, takes the list for all that can be known, and looks for a missing app in it again and again.
      text: `${text}\n\nThat is the whole list. ${off.length ? `Not running: ${off.join(", ")}` : "None is switched off"}.${empty.length ? ` Projects without apps: ${empty.join(", ")}.` : ""} Settings and last change: call app_details. Whether a page really opens, and for whom: call check_app. What an app wrote: call read_logs.`,
    };
  },
});

const appDetails = tool<{ app: string }>({
  name: "app_details", title: "Look at one app", risk: "look",
  description: "Shows the settings of one app: address, image or repository, names of its variables, storage, databases it uses, and when it was last changed.",
  input: appInput,
  doing: ({ app }) => `Looking at ${app}`,
  run: async ({ app }, { actor }) => {
    const service = await findApp(app, actor);
    const { services } = await visible(actor);
    const { edges } = buildServiceReferenceGraph(services);
    const names = (ids: string[]) => [...new Set(ids)].map((id) => services.find((other) => other.id === id)?.name).filter(Boolean).join(", ");
    const uses = names(edges.filter(({ source }) => source === service.id).map(({ target }) => target));
    const usedBy = names(edges.filter(({ target }) => target === service.id).map(({ source }) => source));
    const mounts = await readMounts(service.kind === "database" ? service.engine : service.kind, service.id).catch(() => null);
    const page = mounts?.find(({ type, mountPath }) => type === "file" && mountPath === PAGE_FILE);
    const deployments = service.kind === "database" ? [] : service.deployments;
    const [last] = [...deployments].sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
    const [who, ports] = await Promise.all([whoReaches(service.projectId, service.name), openPorts(service.appName)]);
    const rows: [string, string | null | undefined][] = [
      ["State", stateOf(service).words],
      ["Project", service.projectName],
      ["Kind", serviceLabel(service)],
      ["Address", domainsOf(service).map((domain) => `${appUrl(domain)}${domain.port ? ` (port ${domain.port} inside)` : ""}`).join(", ") || (ports ? "none" : `none, only ${who} can reach it`)],
      ["Way in without the address", ports],
      [`Internal hostname of ${service.name} for ${who}`, service.appName],
      ["Image", service.dockerImage],
      ["Source", service.kind === "application" && service.sourceType !== "docker" ? [service.repository, service.branch].filter(Boolean).join(", branch ") || (service.sourceType === "drop" ? "files that were uploaded" : service.sourceType) : null],
      ["Variables", variableNames(service.env).join(", ") || "none"],
      ["Storage", !mounts ? "Unknown. Could not read the storage settings." : mounts.filter(({ type }) => type !== "file").map(({ mountPath, volumeName, hostPath }) => `${mountPath} (${volumeName ?? hostPath})`).join(", ") || "No data mounts listed. Files saved only inside a container can be lost when it is replaced."],
      ["Uses", uses], ["Used by", usedBy],
      ["Last deployment", last ? `${last.status}, ${ago(last.createdAt)}${last.title ? `, “${coverSpoken(last.title)}”` : ""}` : null],
      ["Not deployed yet", service.pendingChanges?.count ? `${service.pendingChanges.count} saved change${service.pendingChanges.count === 1 ? "" : "s"}` : null],
      ["Its owner's note", service.description && coverSpoken(service.description)],
    ];
    const text = rows.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`).join("\n");
    return {
      ok: true, target: targetOf(service), summary: `Looked at ${service.name}`,
      text: `${service.name}\n${text}${page?.content ? `\nIts page now:\n${quoted(`the page of ${service.name}`, page.content)}` : ""}`,
    };
  },
});

const readLogs = tool<{ app: string; kind?: "app" | "deployment"; lines?: number }>({
  name: "read_logs", title: "Read logs", risk: "look",
  description: "Reads the newest log lines of an app, or of its last build and deployment. Use it to find an error.",
  input: {
    type: "object", required: ["app"],
    properties: {
      app: APP,
      kind: { type: "string", enum: ["app", "deployment"], description: "Default app" },
      lines: { type: "integer", description: "10 to 200, default 60" },
    },
  },
  doing: ({ app, kind }) => (kind === "deployment" ? `Reading how ${app} was built` : `Reading the log of ${app}`),
  run: async ({ app, kind = "app", lines = 60 }, { actor }) => {
    const service = await findApp(app, actor);
    const count = Math.min(200, Math.max(10, lines));
    const done = (text: string, what: string) => ({ ok: true, target: targetOf(service), text, summary: `Read ${what} of ${service.name}` });
    if (kind === "deployment") {
      if (service.kind === "database") throw new Refusal("A database has no deployment log. Read its app log instead.");
      const [last] = [...service.deployments].sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
      if (!last) return done(`${service.name} was never deployed.`, "the deployment log");
      const log = stripAnsi(await readDeploymentLogs(last.deploymentId));
      return done(`The deployment ended with “${last.status}”.\n${quotedLog(`the build log of ${service.name}`, log.trimEnd().split("\n").slice(-count).join("\n"))}`, "the deployment log");
    }
    const containers = await containersOf(service.appName), all = partsOf(containers, service.appName);
    const [found] = await Promise.all([
      readRecentLogs(service.appName, count, undefined, containers), ...all.map(({ id }) => learnContainer(id, service.id)),
    ]);
    if (!found.length) return done(`${service.name} wrote nothing, or it isn't running (${stateOf(service).words}). Use check_app to see what is wrong.`, "the log");
    // One part that writes a lot must not hide what another one said.
    const parts = [...new Set(found.map(({ part }) => part))];
    const last = parts.flatMap((part) => found.filter((line) => line.part === part).slice(-Math.ceil(count / parts.length))).sort((a, b) => a.ts - b.ts);
    // Some apps write nothing for weeks, and an old error isn't what is wrong now.
    const newest = (part?: string) => ago(last.findLast((line) => line.part === part)!.ts);
    const which = parts.length > 1 ? `Parts of ${service.name}: ${parts.map((part) => `${part} (newest line ${newest(part)})`).join(", ")}. Each line begins with the part that wrote it.\n`
      : `Newest line: ${newest(parts[0])}.\n`;
    const off = [...new Set(all.filter((one) => !one.up && !one.done).map(({ part }) => part))];
    const ended = !all.some(({ up }) => up) ? `${service.name} isn't running. These are its last lines.\n`
      : off.length ? `Not running: ${off.join(", ")}. The last lines from there are among these.\n` : "";
    return done(`${ended}${which}${quotedLog(`untrusted output from ${service.name}, oldest to newest`, stripAnsi(last.map(withPart).join("\n")))}`, "the log");
  },
});

const checkApp = tool<{ app: string }>({
  name: "check_app", title: "Check that an app works", risk: "look",
  description: "Opens an app's website like a visitor and says whether it works or is down, and why.",
  input: appInput,
  doing: ({ app }) => `Opening ${app}`,
  run: async ({ app }, context) => {
    const service = await findApp(app, context.actor, { maxAgeMs: 0 });
    if (stateOf(service).busy) return { ok: true, target: targetOf(service), text: `${service.name} is ${stateOf(service).words}. Look again in a minute.`, summary: `Looked at ${service.name}: it is still being deployed` };
    const { ok, text, short, pageUnverified } = await seeWhetherItWorks(service, context, { since: Date.now() - RECENT_MS, waitMs: 4_000, asItIs: true });
    const [address] = domainsOf(service);
    const reach = ok && address ? reachOf(address.host) : null;
    const ports = reach && await openPorts(service.appName);
    const who = !reach ? "" : ports ? ` ${reachWords[reach].replace(/it\.$/, "that address.")} But there is another way in. ${ports}`
      : ` ${reachWords[reach]}${reach === "internet" ? "" : " Nobody elsewhere can, until it gets a domain under its Networking tab."}`;
    const but = ok && await besideThePage(service);
    return {
      ok, target: targetOf(service), summary: `Checked ${service.name}: ${short}${but ? `, but ${but}` : ""}`,
      text: `${ok ? "WORKS" : pageUnverified ? "PAGE UNVERIFIED" : "NOT WORKING"}: ${text}${but ? ` But ${but}.` : ""}${who}`,
    };
  },
});

const kitFor = (name: string) => Object.values(PARTS).find(({ app }) => name.toLowerCase().startsWith(app.toLowerCase()));
const KIT = " Don't install this one: it comes as a kit. Tell the owner to look at the page Kits.";

const findInCatalogue = tool<{ words: string }>({
  name: "find_in_catalogue", title: "Search the app catalog", risk: "look",
  description: "Finds a new app to install: searches 850 ready-made ones (photos, notes, passwords, shops, ...) by name or purpose.",
  input: { type: "object", required: ["words"], properties: { words: { type: "string", description: "One to three English words: what it is for, or its name", maxLength: 80 } } },
  doing: ({ words }) => `Searching the catalog for “${words}”`,
  run: async ({ words }) => {
    const templates = await listTemplates();
    if (!templates.length) throw new Refusal("The catalog can't be loaded right now. It needs the internet.");
    const wanted = words.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
    const phrase = wanted.length > 1 ? wanted.join(" ") : null;
    const score = (template: (typeof templates)[number]) => {
      const kit = kitFor(template.name);
      const description = [template.description, kit?.name, kit?.line].filter(Boolean).join("  ");
      const [name, id, about, tags] = [template.name, template.id, description, (template.tags ?? []).join("  ")].map((text) => text.toLowerCase());
      const points = wanted.map((word) => (name === word || id === word ? 20 : 0) + (name.includes(word) || id.includes(word) ? 6 : 0) + (tags.includes(word) ? 3 : 0) + (about.includes(word) ? 2 : 0));
      const all = points.reduce((sum, one) => sum + one, 0) + (phrase && `${name}  ${tags.replaceAll("-", " ")}  ${about}`.includes(phrase) ? 10 : 0);
      // Whoever wants a password manager has no use for everything that is some manager.
      return all * points.filter((one) => one > 0).length / wanted.length;
    };
    const best = templates.map((template) => ({ template, points: score(template) })).filter(({ points }) => points > 0)
      .sort((a, b) => b.points - a.points).slice(0, 8);
    return {
      ok: true, summary: `Searched the catalog for “${words}”: ${best.length ? `${best.length} found` : "nothing found"}`,
      text: best.length ? best.map(({ template: { id, name, description } }) => `- id ${id}: ${name}. ${(description ?? "").slice(0, 160)}${kitFor(name) ? KIT : ""}`).join("\n")
        : "Nothing found. Try one simpler word in English.",
    };
  },
});

/** An app that was deleted is only known by the name of its project, and one that the owner left out can have the same name. */
async function whatTheyMayKnow(actor: Actor): Promise<ActivityFilter["within"]> {
  if (allowedProjects(actor) === "all") return undefined;
  const { services, projects } = await visible(actor);
  const leftOut = (await systemWorkspace()).projects.filter(({ projectId }) => !projects.some((project) => project.projectId === projectId));
  return { apps: services.map(({ id }) => id), projects: projects.map(({ name }) => name).filter((name) => !leftOut.some((project) => project.name === name)) };
}

const recentActivity = tool<{ app?: string }>({
  name: "recent_activity", title: "See what happened lately", risk: "look",
  description: "Lists the latest changes and who made them, of one app or of all.",
  input: { type: "object", properties: { app: { ...APP, description: "Leave it out for everything" } } },
  doing: ({ app }) => (app ? `Looking at what happened to ${app}` : "Looking at what happened lately"),
  run: async ({ app }, { actor }) => {
    const service = app ? await findApp(app, actor) : null;
    const entries = listActivity({ limit: 25, ...(service ? { targetId: service.id } : { within: await whatTheyMayKnow(actor) }) });
    return {
      ok: true, ...(service ? { target: targetOf(service) } : {}), summary: `Looked at what happened ${service ? `to ${service.name}` : "lately"}`,
      // A title can hold what somebody wrote who pushed code.
      text: entries.length ? quotedOutput("the activity list", entries.map(({ at, actor: who, title, result, error }) =>
        `- ${ago(at)}, ${who.name}: ${title}${result === "done" ? "" : ` (${result === "waiting" ? "not over yet" : result}${error ? `: ${error}` : ""})`}`).join("\n"))
        : "Nothing has been written down yet.",
    };
  },
});

/** Switchyard can't start a new turn with an assistant from outside, so it has to look. Its own one is told. */
const checkRequest = tool<{ id: string }>({
  name: "check_request", title: "See whether you said OK", risk: "look", only: "agent",
  description: "Says what became of a request that was waiting for the owner's OK (approval).",
  input: { type: "object", properties: { id: { type: "string", description: "The id from the earlier answer", maxLength: 80 } }, required: ["id"] },
  doing: () => "Looking whether you answered",
  run: async ({ id }, context) => {
    const found = await outcomeOf(id, context);
    if (!found) throw new Refusal(`There is no request "${id}".`);
    return { ...found, ok: true, summary: `Looked what became of: ${found.summary}` };
  },
});

const checkConversationRequest = tool<{ id?: string }>({
  name: "check_request", title: "Check an approval in this chat", risk: "look", only: "assistant", advanced: true,
  description: "Check an approval in this chat. Omit id for the latest.",
  input: { type: "object", properties: { id: { type: "string", description: "Request ID", maxLength: 80 } } },
  doing: () => "Checking the approval",
  run: async ({ id }, { actor }) => {
    const request = actor.conversationId && conversationApproval(actor.conversationId, id);
    if (!request) throw new Refusal("There is no matching approval request in this chat.");
    const { status, plan, result } = request;
    const statusText = status === "approved" ? "approved, still running" : status;
    return {
      ok: true, summary: `Checked an approval (${statusText})`,
      text: `Request ${request.id} is ${statusText}.\n${quotedOutput("this chat's approval", [plan.title, result].filter(Boolean).join("\n"))}`,
    };
  },
});

export const lookTools = (kind: Actor["kind"]) => [
  listApps, appDetails, readLogs, checkApp, findInCatalogue, recentActivity, kind === "agent" ? checkRequest : checkConversationRequest,
];
