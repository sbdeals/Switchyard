/** Changing what is there: settings, power, going back, going public, deleting. */
import "server-only";
import { isPrivateIpv4, onTheInternet } from "../../auto-domains";
import { moment } from "../../backup/words";
import { currentGroup } from "../../core/grouping";
import { Refusal } from "../../core/route";
import { getSettings } from "../../core/settings";
import { serviceDeleteImpact } from "../../delete-impact";
import { findContainerId, runExec } from "../../docker";
import { readRunState } from "../../docker-tasks";
import { isValidDomainHost } from "../../domain-status";
import { checkDomainStatus } from "../../domain-status-network";
import {
  createDomain, createProject, domainHttpsConfigured, readMounts, removeMount, removeProject, rollbackToDeployment, updateDomain,
  type Application, type Database, type Engine, type Mount, type Service,
} from "../../dokploy";
import { stripAnsi } from "../../log-export";
import { entryLogSecrets, isSecretLogKey } from "../../log-secret-policy";
import { clearLeftovers } from "../../leftovers";
import { whatGetsLost } from "../../loss";
import { variableValues } from "../../shared-variables";
import { keepFolders } from "../../storage";
import { readProject } from "../../walls/projects";
import { namesOf } from "../../walls/words";
import { waitForPage, type PageCheck } from "../../watch/page-check";
import { deployAndCheck, lifecycle, seeWhetherItWorks } from "../deploy";
import { looksMadeUp, soundsSecret } from "../cover";
import { learnContainer } from "../known-values";
import { STAYS, withLoss, withWhatIsGone } from "../losing";
import { checkNewName } from "../new-app";
import { ownPorts, reachOf, reachWords } from "../places";
import { decidedBy, ownPort } from "../reach";
import { quotedOutput } from "../redact";
import { tool } from "../registry";
import { originOf, rememberTyped } from "../typed";
import type { PlanWithStamp, Tool, ToolResult } from "../types";
import { changeVariables, checkName, typeOf, variableNames } from "../variables";
import { domainsOf, findApp, findProject, forgetWorkspace, stateOf, targetOf, visible } from "../workspace";
import { appInput } from "./look";
import { folderBefore } from "./folder";
import { changePage, isPage, needsStart, pageBefore } from "./pages";

const APP = appInput.properties.app;
const many = (count: number, one: string, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;

/** The address under which each kind of database introduces itself. */
const ADDRESS_VARIABLE: Record<Engine, string> = {
  postgres: "DATABASE_URL", mysql: "MYSQL_URL", mariadb: "MYSQL_URL", mongo: "MONGO_URL", redis: "REDIS_URL",
};

/** Settings that get another value. */
interface Goes {
  /** What they are now, so that somebody can put it back. */
  old: [string, string][];
  /** The same of those that the owner typed. No assistant reads them. */
  typed: [string, string][];
  /** The names of passwords and keys. What they are is never written down. */
  secret: string[];
}

function whatGoes({ id }: Service, now: Readonly<Record<string, string>>, set: Readonly<Record<string, string>> = {}, remove: readonly string[] = []): Goes {
  const goes: Goes = { old: [], typed: [], secret: [] };
  const secrets = entryLogSecrets(Object.entries(now)), originIs = originOf();
  for (const name of new Set([...Object.keys(set), ...remove])) {
    const value = now[name];
    if (!value || value === set[name]) continue;
    const origin = originIs(id, name);
    if (origin === "secret" || isSecretLogKey(name) || soundsSecret(name) || looksMadeUp(value) || secrets.some((one) => value.includes(one))) goes.secret.push(name);
    else goes[origin ?? "old"].push([name, value]);
  }
  return goes;
}

/** Nobody could undo that, so the owner is always asked. */
function withSecretsThatGo(names: readonly string[], plan: PlanWithStamp): PlanWithStamp {
  if (!names.length) return plan;
  return {
    ...plan, risk: "danger", final: true, stamp: JSON.stringify([plan.stamp ?? plan.lines, names]),
    why: `Nobody can put back what ${namesOf(names)} ${names.length > 1 ? "are" : "is"} now: passwords and keys are never written down.`,
  };
}

/** For the list of what was done: short in its line, all of it below, where assistants don't read. */
function noteOld({ old, typed, secret }: Goes): { short: string; was: string } {
  const line = ([name, value]: [string, string]) => `${name} was “${value}” before.`;
  currentGroup()?.lines.push(...[...typed, ...old].map(line));
  const isOne = old.length + typed.length + secret.length === 1;
  const start = (value: string) => value.replace(/\s+/g, " ").replace(/^(.{60}).+$/, "$1…");
  return {
    short: old.length ? ` (before: ${old.map(([name, value]) => `${isOne ? "" : `${name} `}“${start(value)}”`).join(", ")})` : "",
    was: [...old.map(line), ...(typed.length ? [`What ${namesOf(typed.map(([name]) => name))} ${typed.length > 1 ? "were" : "was"} before stands under Activity, where only the owner reads it.`] : [])].join("\n"),
  };
}

const connect = tool<{ app: string; database: string; variable?: string }>({
  name: "connect", title: "Link an app to a database", risk: "change",
  description: "Links an app to a database: puts its connection string with the password into the app, unseen, and restarts the app.",
  input: {
    type: "object", required: ["app", "database"],
    properties: {
      app: APP, database: { type: "string", description: "Name as list_apps shows it", maxLength: 120 },
      variable: { type: "string", description: "Default DATABASE_URL, for Redis REDIS_URL", maxLength: 80 },
    },
  },
  doing: ({ app, database }) => `Linking ${app} to ${database}`,
  async plan(input, { actor }) {
    const { service, database, variable, reference } = await whatToConnect(input, actor);
    return withSecretsThatGo(whatGoes(service, variableValues(service.env ?? ""), { [variable]: reference }).secret, {
      title: `Link “${service.name}” to the database “${database.name}”`, target: targetOf(service), risk: "change", verb: "Link them",
      lines: [`Give ${service.name} the address and the password of ${database.name}, in its setting ${variable}`, "I don't get to see the password", `Start ${service.name} again`],
    });
  },
  async run(input, context) {
    const { service, database, variable, reference } = await whatToConnect(input, context.actor);
    let noted: ReturnType<typeof noteOld> | undefined;
    // An app can serve its page even if the database never started.
    const report = async (result: ToolResult): Promise<ToolResult> => {
      if (!result.ok) return result;
      const run = database.serverId ? null : await readRunState(database).catch(() => null);
      const status = !run ? `Could not check whether ${database.name} is running`
        : !run.running ? `${database.name} is not running` : "";
      if (status) return {
        ...result, ok: false, summary: `${result.summary}. ${status}`,
        text: `Connection settings saved. ${status}. The connection is unverified.\n${result.text.replace(/^DONE\. /, "")}`,
      };
      return { ...result, text: `${result.text} ${database.name} is running. The app's database login was not tested.` };
    };
    const link = async (address: string) => {
      const set = { [variable]: address };
      const { before, undo } = await changeVariables(service, { set });
      const { short, was } = noted ??= noteOld(whatGoes(service, before, set));
      let pending = false;
      const result = await deployAndCheck(await findApp(service.id, context.actor), {
        ...context, later(work) { pending = true; context.later(work.then(report)); },
      }, { title: `Configured ${service.name} to use ${database.name}${short}`, undo, was });
      return pending ? result : report(result);
    };
    const result = await link(reference);
    if (result.ok || database.engine !== "postgres" || !/SSL is not enabled on the server/i.test(result.text)) return result;
    // Many apps insist on encryption unless they are told that this is a private network.
    context.note("It asks for encryption, which a private network doesn't have. Trying without");
    return link(`${reference}?sslmode=disable`);
  },
});

async function whatToConnect({ app, database: words, variable }: { app: string; database: string; variable?: string }, actor: Parameters<typeof findApp>[1]) {
  const [service, database] = await Promise.all([findApp(app, actor), findApp(words, actor)]);
  if (database.kind !== "database") throw new Refusal(`"${database.name}" is not a database. Apps in the same project reach it by its name, ${database.appName}.`);
  if (service.kind === "database") throw new Refusal(`"${service.name}" is a database itself. Give the app first and then the database.`);
  if (service.projectId !== database.projectId) throw new Refusal(`${service.name} and ${database.name} are in different projects, and those keep to themselves. Add a database to ${service.projectName} instead.`);
  if (service.environmentId !== database.environmentId) throw new Refusal(`${service.name} and ${database.name} are in different environments of ${service.projectName}, so they can't be linked this way.`);
  return {
    service, database: database as Database, reference: `\${{${database.appName}.${ADDRESS_VARIABLE[database.engine]}}}`,
    variable: checkName(variable ?? (database.engine === "redis" ? "REDIS_URL" : database.engine === "mongo" ? "MONGO_URL" : "DATABASE_URL")),
  };
}

interface SetVariables { app: string; set?: Record<string, string>; remove?: string[] }

/** What a small model writes when it doesn't know the key: nothing, stars, a gap to fill in, or even the name of the tool for it. */
const IS_NO_SECRET = /^(?:|[*.x]{3,}|<.*>|\[.*\]|\{\{.*\}\}|(?:ask|asked|get|add)_[a-z_]+|(?:your|my|the|insert|enter|replace)[-_ ].*(?:key|token|secret|password|here).*)$/i;

const setVariables = tool<SetVariables>({
  name: "set_variables", title: "Change an app's settings", risk: "change",
  description: "Sets or removes environment variables (settings) of an app and restarts it. For a password or key use ask_for_secret.",
  input: {
    type: "object", required: ["app"],
    properties: {
      app: APP,
      set: { type: "object", additionalProperties: { type: "string" }, description: "{\"NAME\": \"value\"}" },
      remove: { type: "array", items: { type: "string" }, description: "Names to remove" },
    },
  },
  doing: ({ app }) => `Changing the settings of ${app}`,
  async plan({ app, set = {}, remove = [] }, { actor }) {
    const service = await findApp(app, actor);
    if (!Object.keys(set).length && !remove.length) throw new Refusal('Say what to change, for example set: {"NAME": "value"}.');
    const there = new Set(variableNames(service.env));
    const unknown = remove.filter((name) => !there.has(name));
    if (unknown.length) throw new Refusal(`${service.name} has no variable ${unknown.join(", ")}. It has: ${[...there].join(", ") || "none"}.`);
    for (const [name, value] of Object.entries(set)) {
      checkName(name);
      if (/[\r\n]/.test(value)) throw new Refusal(`The value of ${name} may only have one line.`);
      // An empty or made-up one would wipe out what the owner typed.
      if (isSecretLogKey(name) && IS_NO_SECRET.test(value.trim())) throw new Refusal(`Only the owner knows ${name}. Use ask_for_secret: it shows them a card for it.`);
    }
    const decides = (names: string[]) => (service.kind === "compose" && names.length ? decidedBy(service.composeFile, names, variableValues(service.env ?? "")) : []);
    const reach = decides([...Object.keys(set), ...remove]);
    const later = { ...variableValues(service.env ?? ""), ...set };
    for (const name of remove) delete later[name];
    const taken = service.kind === "compose" && reach.length ? ownPort(service.composeFile, await ownPorts(), later) : null;
    if (taken) throw new Refusal(`With that, ${service.name} would take port ${taken} of this computer, and that one belongs to Switchyard.`);
    return withSecretsThatGo(whatGoes(service, variableValues(service.env ?? ""), set, remove).secret, {
      title: `Change the settings of “${service.name}”`, target: targetOf(service), risk: "change", verb: "Change them",
      lines: [
        ...Object.entries(set).map(([name, value]) => `${there.has(name) ? "Change" : "Add"} ${name}${isSecretLogKey(name) && !decides([name]).length ? "" : `: ${value.slice(0, 200) || "(empty)"}`}`),
        ...remove.map((name) => `Remove ${name}`), ...(reach.length ? [`This decides ${namesOf(reach)}, and with it what ${service.name} reaches on this computer`] : []), `Start ${service.name} again`,
      ],
      ...(reach.length ? { risk: "danger", final: true } : {}),
      stamp: JSON.stringify([service.id, set, remove]),
    });
  },
  async run({ app, set, remove }, context) {
    const service = await findApp(app, context.actor);
    const { changed, removed, before, undo } = await changeVariables(service, { set, remove });
    const names = [...changed, ...removed].join(", ");
    if (!names) {
      // Dokploy can go away before it starts the app. Of databases nobody knows what they were started with.
      const isUsed = service.pendingChanges?.count === 0;
      return {
        ok: true, target: targetOf(service), summary: `Looked at the settings of ${service.name}: nothing to change`,
        text: `Nothing to change: it was already like that.${isUsed ? "" : ` If ${service.name} doesn't run with it yet, use deploy_again.`}`,
      };
    }
    const { short, was } = noteOld(whatGoes(service, before, set, remove));
    return deployAndCheck(service, context, { title: `Changed ${names} of ${service.name}${short}`, undo, was });
  },
});

/** The field on the card has one line, so a key that is pasted there loses its line breaks. No program reads it without them. */
const keyLines = (value: string): string => (/[\r\n]/.test(value) ? value : value.replace(/(-----BEGIN [A-Z\d ]+-----)([A-Za-z\d+/=\s]+)(-----END [A-Z\d ]+-----)\s*/g,
  (_, begin: string, body: string, end: string) => `${[begin, ...body.replace(/\s/g, "").match(/.{1,64}/g) ?? [], end].join("\n")}\n`).replace(/\n$/, ""));

const askForSecret = tool<{ app: string; name: string; why: string }>({
  name: "ask_for_secret", title: "Ask you for a password or key", risk: "change",
  description: "When an app needs a password, API key or token that the owner has: they type it into a card, and it goes straight into the app, unseen by you. Never ask for one in the conversation.",
  input: {
    type: "object", required: ["app", "name", "why"],
    properties: {
      app: APP, name: { type: "string", description: "Name of the variable, as the app wants it", maxLength: 80 },
      why: { type: "string", description: "One sentence: what it is for and where to find it", maxLength: 300 },
    },
  },
  doing: ({ app, name }) => `Asking you for ${name} of ${app}`,
  async plan({ app, name, why }, { actor }) {
    const service = await findApp(app, actor);
    checkName(name);
    return {
      title: `Give “${service.name}” its ${name}`, why, target: targetOf(service), risk: "change", verb: "Save it",
      lines: [`Save it in ${service.name} and nowhere else. ${actor.name} doesn't get it. If ${service.name} writes it into its log, ${actor.name} reads *** there`, `Start ${service.name} again`],
      fields: [{ key: name, label: name, secret: true }],
    };
  },
  async run({ app, name }, context) {
    const service = await findApp(app, context.actor);
    const value = keyLines(context.fields[name] ?? "");
    if (!value) throw new Refusal("The owner didn't give it.");
    rememberTyped(service.id, [name], "secret");
    const { undo } = await changeVariables(service, { set: { [name]: value } });
    return deployAndCheck(service, context, {
      title: `Gave ${service.name} its ${name}`, undo,
      next: `The owner entered ${name} privately on the card. Switchyard saved it in ${service.name} without sharing the value with the assistant.`,
    });
  },
});

type Power = "start" | "stop" | "restart";
const POWER: Record<Power, { doing: string; done: string; verb: string }> = {
  start: { doing: "Starting", done: "Started", verb: "Start it" },
  stop: { doing: "Stopping", done: "Stopped", verb: "Stop it" },
  restart: { doing: "Restarting", done: "Restarted", verb: "Restart it" },
};

const appPower = tool<{ app: string; action: Power }>({
  name: "app_power", title: "Start, stop or restart an app", risk: "danger",
  description: "Turns an app that is here already off or on (stop, start), or restarts it, when the owner tells you to.",
  input: { type: "object", required: ["app", "action"], properties: { app: APP, action: { type: "string", enum: ["start", "stop", "restart"], description: "What to do" } } },
  doing: ({ app, action }) => `${POWER[action].doing} ${app}`,
  async plan({ app, action }, { actor }) {
    const service = await findApp(app, actor);
    const { up, off } = stateOf(service);
    if (action === "start" && up) throw new Refusal(`${service.name} is running already. Use check_app to see whether it works.`);
    if (action === "stop" && off) throw new Refusal(`${service.name} is already off.`);
    const users = action === "start" ? [] : await usersOf(service, actor);
    const plan: PlanWithStamp = {
      title: `${POWER[action].verb.split(" ")[0]} “${service.name}”`, target: targetOf(service), risk: action === "stop" ? "danger" : "change", verb: POWER[action].verb,
      lines: action === "stop"
        ? [`${service.name} goes off until somebody starts it again`, STAYS, ...(users.length ? [`These use it and will have trouble: ${users.join(", ")}`] : [])]
        : action === "restart" ? [`${service.name} is away for a few seconds`, STAYS] : [`${service.name} starts with its last settings`],
    };
    return action === "start" ? plan : withLoss(service, "stop", plan);
  },
  async run({ app, action }, context) {
    const service = await findApp(app, context.actor);
    const loss = await whatGetsLost(service, "stop");
    if (action === "stop") {
      await lifecycle(service, "stop");
      forgetWorkspace();
      const stays = loss.state === "nothing" && !loss.early ? " Its data is still there." : "";
      return withWhatIsGone({ ok: true, target: targetOf(service), text: `DONE. ${service.name} is off.${stays}`, summary: `Stopped ${service.name}` }, service, loss);
    }
    // Dokploy's start keeps an app that is running as it is, so a restart is a stop and a start.
    if (action === "restart" && !stateOf(service).off) {
      context.note("Stopping it");
      await lifecycle(service, "stop");
    }
    const since = Date.now();
    context.note("Starting it");
    await lifecycle(service, "start");
    forgetWorkspace();
    const works = await seeWhetherItWorks(await findApp(service.id, context.actor, { maxAgeMs: 0 }), context, { since, waitMs: 60_000 });
    const started = works.ok || Boolean(works.pageUnverified && works.run?.running);
    return withWhatIsGone({
      ok: started, target: targetOf(service), text: `${works.ok ? "DONE" : works.pageUnverified ? "PAGE UNVERIFIED" : "NOT WORKING"}. ${works.text}`,
      summary: started ? `${POWER[action].done} ${service.name}: ${works.short}` : `${service.name} failed its check after ${action}: ${works.short}`,
    }, service, loss);
  },
});

async function usersOf(service: Service, actor: Parameters<typeof visible>[0]): Promise<string[]> {
  const { buildServiceReferenceGraph } = await import("../../service-references");
  const { services } = await visible(actor);
  return [...new Set(buildServiceReferenceGraph(services).edges.filter(({ target }) => target === service.id).map(({ source }) => source))]
    .map((id) => services.find((other) => other.id === id)?.name).filter((name): name is string => Boolean(name));
}

const deployAgain = tool<{ app: string }>({
  name: "deploy_again", title: "Deploy an app again", risk: "change",
  description: "Redeploys an app: gets its newest image or source code (update), builds it and starts it.",
  input: appInput,
  doing: ({ app }) => `Deploying ${app} again`,
  async plan({ app }, { actor }) {
    const service = await findApp(app, actor);
    const from = service.kind === "application" ? service.sourceType === "docker" ? service.dockerImage : service.repository : service.kind === "database" ? service.dockerImage : null;
    return {
      title: `Deploy “${service.name}” again`, target: targetOf(service), risk: "change", verb: "Deploy it",
      lines: [from ? `Download the newest version of ${from} and start it` : "Start it with its saved settings", STAYS],
    };
  },
  run: async ({ app }, context) => {
    const service = await findApp(app, context.actor);
    return deployAndCheck(service, context, { title: `Deployed ${service.name} again` });
  },
});

const rollBack = tool<{ app: string }>({
  name: "roll_back", title: "Go back to the version before", risk: "change",
  description: "Rollback: puts the previous version of an app or page back, for example after a bad update.",
  input: appInput,
  doing: ({ app }) => `Taking ${app} back to the version before`,
  async plan({ app }, { actor }) {
    const service = await findApp(app, actor);
    const { page, earlier } = await whatCameBefore(service);
    const plan: PlanWithStamp = {
      title: `Take “${service.name}” back to the version before`, target: targetOf(service), risk: "change", verb: "Go back",
      lines: [page ? "Put the text from before the last change back" : `Start the version from ${moment(earlier)} again`, "The version from now is kept too"],
    };
    return page && !needsStart(page.mounts, page.files) ? plan : withLoss(service, "deploy", plan);
  },
  async run({ app }, context) {
    const service = await findApp(app, context.actor);
    const { page, rollbackId, folder } = await whatCameBefore(service);
    if (page) return changePage(page.service, page.mounts, page.files, context, "Took back");
    if (folder) return folder.put(context);
    return deployAndCheck(service, context, { title: `Took ${service.name} back to the version before`, start: () => rollbackToDeployment(rollbackId!), unrecorded: true });
  },
});

interface Earlier {
  /** When it was made. */
  earlier: number;
  page?: { service: Application; mounts: Mount[]; files: Record<string, string> };
  folder?: NonNullable<Awaited<ReturnType<typeof folderBefore>>>;
  rollbackId?: string | null;
}

/** Says why, if there is nothing to go back to. */
export async function whatCameBefore(service: Service): Promise<Earlier> {
  if (service.kind === "application") {
    const mounts = await readMounts("application", service.id);
    if (isPage(mounts)) {
      const before = pageBefore(service.id, mounts);
      if (!before) throw new Refusal(`${service.name} has no earlier version.`);
      return { page: { service, mounts, files: before.files }, earlier: before.at };
    }
    const folder = service.sourceType === "drop" ? await folderBefore(service) : null;
    if (folder) return { folder, earlier: folder.at };
    const done = service.deployments.filter(({ status }) => status === "done").sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
    const before = done.slice(1).find(({ rollbackId }) => rollbackId);
    if (before) return { rollbackId: before.rollbackId, earlier: Date.parse(before.createdAt ?? "") };
    if (service.sourceType === "drop") throw new Refusal(`${service.name} has no earlier version that worked, so there is nothing to go back to.`);
  }
  throw new Refusal(`${service.name} doesn't keep its old versions, so there is nothing to go back to. Set the version it should have, for example with an older image tag, and deploy it again.`);
}

const addressOf = (service: Service, host: string) => (service.kind === "database" ? undefined : service.domains.find((one) => one.host.toLowerCase() === host));

/** What is still missing until an address opens, as far as somebody can see that from here. */
async function whatIsMissing(service: Application, host: string, port: number, page: PageCheck): Promise<string> {
  const ip = process.env.SWITCHYARD_HOST_IP?.trim(), reach = reachOf(host);
  const { dns } = await checkDomainStatus({
    serviceType: "application", serviceId: service.id, domainId: host, host, https: reach === "internet", path: "/", expectedIps: ip && !service.serverId ? [ip] : [],
  });
  const isAtHome = Boolean(ip && isPrivateIpv4(ip)), there = namesOf(dns.addresses);
  const problem = dns.error === "dns-not-found" ? "leads nowhere yet" : dns.matchesExpected === false ? `leads to ${there}, and that isn't this computer`
    : isAtHome && dns.addresses.some(isPrivateIpv4) ? `leads to ${there}, and that only works in their home or office` : null;
  if (reach === "internet" && problem) {
    const target = isAtHome ? "the public address of their internet connection" : `this computer${ip ? ` (${ip})` : ""}`;
    return `. ${host} ${problem}. The owner has to point it at ${target} where they bought the domain${isAtHome ? ", and their router has to pass ports 80 and 443 on to this computer" : ""}. It can take an hour until that works.`;
  }
  const later = "Later, check_app says whether it opens.";
  const broken = `The address is right. Use check_app to find out what goes wrong in ${service.name}.`;
  const noEmail = page.state === "certificate" && !await domainHttpsConfigured().catch(() => true);
  const next: Partial<Record<PageCheck["state"], string>> = {
    certificate: `${noEmail ? "Dokploy needs an email address for certificates first. The owner can enter one in Dokploy itself, under Settings, Web Server. " : ""}${onTheInternet()
      ? "The free service Let's Encrypt usually needs a few minutes for the certificate."
      : "The free service Let's Encrypt has to reach this computer to make the certificate: the owner's router has to pass ports 80 and 443 on to it."} ${later}`,
    silent: stateOf(service).up ? `It leads to port ${port} of ${service.name}. If ${service.name} listens on another one, call make_public again with that port.` : broken,
    broken,
    unknown: `The router that leads visitors to the apps doesn't know it yet. ${later}`,
  };
  return `: ${page.words}. ${next[page.state] ?? later}`;
}

const makePublic = tool<{ app: string; domain: string; port?: number }>({
  name: "make_public", title: "Put an app on your own domain", risk: "danger", advanced: true,
  description: "Gives an app a custom domain, such as shop.example.com, with an https certificate. The domain has to point to this computer first.",
  input: {
    type: "object", required: ["app", "domain"],
    properties: { app: APP, domain: { type: "string", description: "Without https://", maxLength: 253 }, port: { type: "integer", description: "The port the app listens on, if its address from before doesn't lead there" } },
  },
  doing: ({ app, domain }) => `Opening ${app} at ${domain}`,
  async plan({ app, domain, port }, { actor }) {
    const service = await findApp(app, actor);
    const host = readHost(domain);
    if (service.kind !== "application") throw new Refusal(`Only the owner can do this for ${service.name}: under its Networking tab in Switchyard.`);
    const { services } = await visible({ kind: "system", name: "Switchyard" });
    // Also one that is switched off: it can be switched on again.
    const taken = services.find((other) => addressOf(other, host)), now = addressOf(service, host);
    if (port !== undefined && !(port >= 1 && port <= 65_535)) throw new Refusal(`${port} can't be a port.`);
    if (taken && taken.id !== service.id) throw new Refusal(`Another app already uses ${host}.`);
    if (now?.off) throw new Refusal(`${service.name} has this address, but somebody switched it off in Dokploy. Only the owner can switch it on again there.`);
    if (now && (port === undefined || port === now.port)) throw new Refusal(`${service.name} already has this address.`);
    const reach = reachOf(host);
    return {
      title: `Open “${service.name}” at ${host}`, target: targetOf(service), risk: "danger", final: reach === "internet", verb: "Open it", why: reachWords[reach],
      lines: [now ? `${host} shows what ${service.name} has at port ${port}, no longer port ${now.port}` : `${host} shows ${service.name}`, reach === "internet"
        ? "With a secure connection (https). The free service Let's Encrypt makes the certificate for it"
        : "Without a secure connection (https): nobody can get one for an address that only works in your home or office"],
    };
  },
  async run({ app, domain, port: wanted }, context) {
    const service = await findApp(app, context.actor) as Application;
    const host = readHost(domain), now = addressOf(service, host);
    const open = reachOf(host) === "internet";
    const port = wanted ?? service.suggestedDomainPort ?? 80;
    if (now) await updateDomain(now.domainId, { applicationId: service.id, expectedPort: now.port!, port });
    else await createDomain(service.id, { host, port, https: open, certificateType: open ? "letsencrypt" : "none" });
    forgetWorkspace();
    context.note("Opening it");
    // The router needs a moment until it knows it, and the certificate a little longer.
    const page = await waitForPage({ host, https: open, path: "/" }, { forMs: 60_000, signal: context.signal });
    const target = targetOf(service);
    if (!page.ok) {
      return {
        ok: true, target, summary: `Gave ${service.name} the address ${host}, which doesn't open yet`,
        text: `SAVED. ${service.name} now listens to ${host}, but that address doesn't open yet${await whatIsMissing(service, host, port, page)}`,
      };
    }
    return {
      ok: true, target, summary: `Opened ${service.name} at ${host}`,
      // With https, its certificate proves that the name leads here.
      text: reachOf(host) === "home" ? `DONE. ${page.url} ${page.words} here. Other devices also have to know that this name leads to this computer. The owner can set that in their router.`
        : `DONE. ${page.url} ${page.words}.`,
    };
  },
});

function readHost(domain: string): string {
  const host = domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!isValidDomainHost(host) || !host.includes(".")) throw new Refusal(`"${domain.slice(0, 100)}" isn't an address. It should look like shop.example.com.`);
  return host;
}

const foldersIn = (path: string) => [...new Set(path.split(/[\s,]+/).filter(Boolean))];

const addStorage = tool<{ app: string; path: string }>({
  name: "add_storage", title: "Give an app storage that stays", risk: "change", advanced: true,
  description: "Keeps one folder of an app (a persistent volume) through restarts and deployments.",
  input: { type: "object", required: ["app", "path"], properties: { app: APP, path: { type: "string", description: "Folder inside the app, like /app/data. Several: with a space between them", maxLength: 400 } } },
  doing: ({ app, path }) => `Keeping ${path} of ${app}`,
  async plan({ app, path }, { actor }) {
    const service = await findApp(app, actor);
    const folders = foldersIn(path), there = (await readMounts(typeOf(service), service.id)).map(({ mountPath }) => mountPath);
    if (service.kind === "compose") throw new Refusal(`${service.name} is made from a compose file: its storage belongs in that file.`);
    for (const folder of folders.length ? folders : [path]) {
      if (!/^\/[\w.-]+(?:\/[\w.-]+)*$/.test(folder) || folder.includes("..") || /^\/(?:proc|sys|dev|etc)(?:\/|$)/.test(folder)) throw new Refusal(`"${folder.slice(0, 100)}" can't be kept. Give the full folder inside the app, like /app/data.`);
      if (there.includes(folder)) throw new Refusal(`${service.name} already keeps ${folder}.`);
    }
    const names = namesOf(folders), taken = stateOf(service).up && !service.serverId ? ", also what is in there now" : "";
    return withLoss(service, "deploy", {
      title: `Keep the ${folders.length > 1 ? "folders" : "folder"} ${names} of “${service.name}”`, target: targetOf(service), risk: "change", verb: folders.length > 1 ? "Keep them" : "Keep it",
      lines: [`Files in ${names} stay through restarts and new versions${taken}`, `Start ${service.name} again`],
    }, folders);
  },
  async run({ app, path }, context) {
    const service = await findApp(app, context.actor);
    const type = typeOf(service), since = Date.now(), title = `Gave ${service.name} storage that stays`;
    const folders = foldersIn(path), names = namesOf(folders);
    const loss = await whatGetsLost(service, "deploy", folders);
    const kept = await keepFolders({ ...service, type }, folders, { note: context.note });
    if (kept !== "saved") {
      const works = await seeWhetherItWorks(await findApp(service.id, context.actor, { maxAgeMs: 0 }), context, { since, waitMs: 60_000 });
      const copied = kept === "copied";
      return withWhatIsGone({
        ok: works.ok || Boolean(works.pageUnverified && works.run?.running), target: targetOf(service), summary: `${title}${copied ? `, with what was in ${names}` : ""}: ${works.short}`,
        text: `${works.ok ? "DONE" : works.pageUnverified ? "PAGE UNVERIFIED" : "NOT WORKING"}. ${works.text}${copied ? `\nWhat was in ${names} until now was copied and is in its storage.` : ""}${works.ok || works.pageUnverified ? ""
          : "\nIf the storage is the reason, the owner can remove it under Volumes & mounts on the app's page. Then deploy it again. What is in the storage stays."}`,
      }, service, loss);
    }
    return deployAndCheck(service, context, {
      title, undo: async () => { for (const { mountId, mountPath } of await readMounts(type, service.id)) if (folders.includes(mountPath)) await removeMount(mountId); },
    });
  },
});

const LONGEST_RUN_MS = 60_000;

const runInApp = tool<{ app: string; command: string }>({
  name: "run_in_app", title: "Run a command inside an app", risk: "danger", advanced: true,
  description: "Run a shell command inside an app's container and return its output. For a routine health check, check_app tests the live site and read_logs shows errors without shell access.",
  input: { type: "object", required: ["app", "command"], properties: { app: APP, command: { type: "string", description: "For sh, at most one minute", maxLength: 2_000 } } },
  doing: ({ app }) => `Running a command in ${app}`,
  async plan({ app, command }, { actor }) {
    const service = await findApp(app, actor);
    if (!stateOf(service).up) throw new Refusal(`${service.name} isn't running, so nothing can be run in it.`);
    if (/[^\P{C}\n\t]/u.test(command)) throw new Refusal("The command has characters that can't be seen. Write it without them.");
    return {
      title: `Run a command inside “${service.name}”`, target: targetOf(service), risk: "danger", final: true, verb: "Run it",
      why: "It can read and change everything in this app, including its data.", lines: [command],
    };
  },
  async run({ app, command }, context) {
    const service = await findApp(app, context.actor);
    // `timeout` ends the command itself. Without it, it would go on after we stop listening.
    const done = await runExec(service.appName, ["sh", "-c", `if command -v timeout >/dev/null 2>&1; then exec timeout ${LONGEST_RUN_MS / 1000} sh -c "$0"; else exec sh -c "$0"; fi`, command], { timeoutMs: LONGEST_RUN_MS + 5_000, maxBytes: 200_000 });
    if (!done) throw new Refusal(`${service.name} isn't running anymore.`);
    await learnContainer(await findContainerId(service.appName).catch(() => null), service.id);
    const { exitCode, stdout, stderr, truncated } = done;
    const said = stripAnsi([stdout, stderr].filter(Boolean).join("\n")).trimEnd();
    const ok = exitCode === 0;
    return {
      ok, target: targetOf(service), summary: `Ran a command in ${service.name}${ok ? "" : exitCode === 124 ? ", but it took too long" : `, but it failed (code ${exitCode ?? "unknown"})`}`,
      text: `${ok ? "DONE" : exitCode === 124 || exitCode === null ? "STOPPED after a minute" : `FAILED with code ${exitCode}`}.${said ? `\n${quotedOutput(`what the command printed in ${service.name}`, said)}` : " It printed nothing."}${truncated ? "\nThe rest is left out." : ""}`,
    };
  },
});

const deleteApp = tool<{ app: string }>({
  name: "delete_app", title: "Delete an app", risk: "danger",
  description: "Deletes (removes) an app or database for good. Only if the owner tells you to delete or remove it.",
  input: appInput,
  doing: ({ app }) => `Deleting ${app}`,
  async plan({ app }, { actor }) {
    const service = await findApp(app, actor);
    const mounts = await readMounts(typeOf(service), service.id);
    const volumes = mounts.filter(({ type }) => type === "volume").map(({ volumeName }) => volumeName!).filter(Boolean);
    const impact = serviceDeleteImpact({ ...service, mounts });
    const has = (what: string) => impact.some((line) => new RegExp(`^[1-9]\\d* ${what}`).test(line));
    const users = await usersOf(service, actor);
    const hosts = [...new Set(domainsOf(service).map(({ host }) => host))];
    return withLoss(service, "remove", {
      title: `Delete “${service.name}”`, target: targetOf(service), risk: "danger", final: true, verb: "Delete it", why: "This can't be undone.",
      lines: [
        `The ${service.kind === "database" ? "database" : "app"} ${service.name} in the project ${service.projectName}`,
        ...(hosts.length ? [`${hosts.join(" and ")} ${hosts.length === 1 ? "stops" : "stop"} working`] : []),
        ...(has("environment variable") ? ["Its settings go with it, saved passwords too"] : []),
        ...(has("deployment") ? ["Its earlier versions go with it"] : []),
        ...(volumes.length || service.kind === "compose" ? [`Its files stay on the disk${volumes.length ? ` (${volumes.join(", ")})` : ""}, but nothing uses them anymore`] : []),
        ...(users.length ? [`These use it and will break: ${users.join(", ")}`] : []),
      ],
    });
  },
  async run({ app }, { actor }) {
    const service = await findApp(app, actor);
    await lifecycle(service, "remove");
    forgetWorkspace();
    // If that fails, the daily tidying does it.
    await clearLeftovers().catch((error) => console.warn("[delete]", error instanceof Error ? error.message : error));
    return { ok: true, target: targetOf(service), text: `DONE. ${service.name} is deleted.`, summary: `Deleted ${service.name}` };
  },
});

const makeProject = tool<{ name: string }>({
  name: "make_project", title: "Make a new project", risk: "change", advanced: true,
  description: "Makes an empty project. Apps in one project belong together.",
  input: { type: "object", required: ["name"], properties: { name: { type: "string", description: "Its name", maxLength: 60 } } },
  doing: ({ name }) => `Making the project ${name}`,
  async plan({ name }, { actor }) {
    const wanted = checkNewName(name);
    if (await findProject(wanted, actor).catch(() => null)) throw new Refusal(`There already is a project "${wanted}".`);
    return { title: `Make the project “${wanted}”`, risk: "change", verb: "Make it", lines: [
      "An empty project for apps that belong together", ...(getSettings("walls").newProjects ? ["With a wall around it: apps in other projects can't reach them"] : []),
    ] };
  },
  async run({ name }, { actor }) {
    const wanted = checkNewName(name);
    await createProject(wanted);
    forgetWorkspace();
    const made = await findProject(wanted, actor).catch(() => null);
    return {
      ok: true, summary: `Made the project ${wanted}`, text: `DONE. The project ${wanted} is there.${made ? "" : " The owner has to let you work in it first."}`,
      ...(made ? { target: { kind: "project" as const, id: made.projectId, name: wanted } } : {}),
    };
  },
});

const deleteProject = tool<{ project: string }>({
  name: "delete_project", title: "Delete an empty project", risk: "danger", advanced: true,
  description: "Deletes a project that has no apps in it anymore.",
  input: { type: "object", required: ["project"], properties: { project: { type: "string", description: "Its name", maxLength: 80 } } },
  doing: ({ project }) => `Deleting the project ${project}`,
  async plan({ project }, { actor }) {
    const found = await emptyProject(project, actor);
    return {
      title: `Delete the empty project “${found.name}”`, risk: "danger", final: true, lines: ["Nothing else is deleted: there is nothing in it"], verb: "Delete it",
      target: { kind: "project", id: found.projectId, name: found.name },
    };
  },
  async run({ project }, { actor }) {
    const found = await emptyProject(project, actor);
    await removeProject(found.projectId);
    forgetWorkspace();
    return { ok: true, text: `DONE. The project ${found.name} is deleted.`, summary: `Deleted the project ${found.name}` };
  },
});

/** Dokploy deletes all that is in a project along with it, also kinds of databases that Switchyard doesn't show. */
async function emptyProject(words: string, actor: Parameters<typeof findProject>[1]) {
  const found = await findProject(words, actor);
  if (!found) throw new Refusal(`There is no project "${words}".`);
  const { apps } = await readProject(found.projectId);
  if (apps.length) {
    throw new Refusal(`${found.name} still has ${many(apps.length, "app")} in it: ${apps.map(({ name, kind }) => (kind === "libsql" ? `${name} (a libSQL database, which the owner can only delete in Dokploy)` : name)).join(", ")}. If the owner wants them gone as well, delete each with delete_app first.`);
  }
  return found;
}

/** These start an app anew, with other settings or another version. */
const startsAnew = (one: Tool): Tool => ({
  ...one, plan: async (input, context) => withLoss(await findApp(String(input.app), context.actor), "deploy", await one.plan!(input, context)),
});

export const changeTools = [
  ...[connect, setVariables, askForSecret, deployAgain].map(startsAnew), appPower, rollBack, makePublic, addStorage, runInApp, deleteApp, makeProject, deleteProject,
];
