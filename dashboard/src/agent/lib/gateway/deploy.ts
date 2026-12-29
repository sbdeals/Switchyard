/**
 * Deploying, seen to its end. "DONE" is only said when the app really answers;
 * otherwise the reason is given, with the lines that show it.
 */
import "server-only";
import { diagnoseDeployment } from "../deploy-diagnosis";
import { holdImage } from "../docker";
import { applicationAction, composeAction, databaseAction, moveAppPort, readDeploymentLogs, request, type Action, type Service } from "../dokploy";
import { lastWords, readRunState, type RunState } from "../docker-tasks";
import { startIsOver, whatGetsLost } from "../loss";
import { giveStorage, type Given } from "../storage";
import { keptOut } from "../walls/image-rules";
import { whoReaches } from "../walls/state";
import { likelyReason } from "../watch/evidence";
import { checkPage, waitForPage, type PageCheck } from "../watch/page-check";
import { classifyWorkspaceError } from "../workspace-error";
import { learnContainer } from "./known-values";
import { withWhatIsGone } from "./losing";
import { openPorts } from "./places";
import { quotedLog } from "./redact";
import { domainsOf, findApp, forgetWorkspace, stateOf, targetOf } from "./workspace";
import type { ToolContext, ToolResult } from "./types";
import { noteThatItWorks, portToCome } from "./versions";

/** How long an answer may take. A build can take longer; then the conversation hears about it later. */
const PATIENCE_MS = 4 * 60_000;
const LONGEST_MS = 30 * 60_000;
/** An app may need this long from its start until its page opens. */
const PAGE_MS = 75_000;
/** The copy from before may take its time to stop. Docker usually ends it after ten seconds. */
const LEAVING_MS = 45_000;
/** So long at most until Docker starts a copy that it was told to start. It may have to fetch its image first. */
const STARTING_MS = 60_000;
/** An app that breaks usually does so at once. So running for a moment proves little. */
const STAYS_MS = 6_000;
/** What stopped twice in this time doesn't work, although it may run right now. */
export const RECENT_MS = 15 * 60_000;

interface RawDeployment { deploymentId: string; status: string; createdAt: string; errorMessage?: string | null }

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** `port`: where it will listen, if its address doesn't lead there yet. */
export function lifecycle(service: Service, action: Action, port?: number): Promise<void> {
  if (service.kind === "database") return databaseAction(service.engine, service.id, action);
  return service.kind === "application" ? applicationAction(service.id, action, port) : composeAction(service.id, action);
}

async function deploymentsOf(service: Service): Promise<RawDeployment[]> {
  if (service.kind === "database") return [];
  const list = await request<RawDeployment[]>(`deployment.allByType?id=${encodeURIComponent(service.id)}&type=${service.kind}`);
  return [...(list ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

interface Options {
  /** "Put opening-hours online": for the line the owner sees. */
  title: string;
  /** Something else than a plain deployment, such as going back to an earlier one. */
  start?: () => Promise<void>;
  /** Where the version that `start` puts online answers, if somebody knows. The address goes along once it is online. */
  port?: number;
  /** Dokploy writes nothing down about this start, so there is no deployment to follow. */
  unrecorded?: true;
  /** Runs after the deployment and before the page is opened. */
  settle?: () => Promise<void>;
  /** A sentence for the AI at the end of a good answer. */
  next?: string;
  /** What was there before, for the AI at the end of every answer. */
  was?: string;
  /**
   * Takes back what was saved for this. Used when the app worked before and
   * doesn't with it: otherwise the next restart would break an app that runs.
   * An app that didn't work before keeps it, it may need several changes.
   */
  undo?: () => Promise<void>;
}

/** Deploy, follow it, open its page, and say what a person would see now. */
export async function deployAndCheck(service: Service, context: ToolContext, options: Options): Promise<ToolResult> {
  const [last] = await deploymentsOf(service);
  // Of a new app nobody asks whether it worked before. Docker also remembers the copies that a restart of this computer
  // ended, so only the last minutes count. A part of a stack can have given up long ago.
  const before = options.undo || last ? await seeWhetherItWorks(service, context, { since: service.kind === "compose" ? 0 : Date.now() - RECENT_MS, asItIs: true }) : null;
  // After a deployment that failed, the version from before may be online, and that isn't the one that is started now.
  const isSame = !last || last.status === "done";
  // Somebody may have mended it on its page since.
  if (before?.ok && isSame) await noteThatItWorks(service);
  const port = options.start ? options.port : await portToCome(service);
  const loss = await whatGetsLost(service, "deploy");
  // New storage would cover what an app has saved there until now.
  const stored = service.kind === "application" && (!before || loss.state === "nothing") ? await giveStorage(service.id) : "nothing";
  const startedAt = Date.now();
  const deployments = await deploymentIds(service);
  const letGo = service.kind === "application" ? await holdImage(service.appName) : async () => {};
  context.note("Starting it");
  const start = options.start ?? (() => lifecycle(service, "deploy", port));
  const work = start()
    .then(() => { forgetWorkspace(); return toTheEnd(service, { deployments, before, stored, port, letGo }, startedAt, context, options); })
    .finally(() => letGo(false).catch(() => {}))
    .then((result) => (result.ok || !before?.ok || !isSame || !options.undo ? result : takenBack(result, service, context, startedAt, options.undo)))
    .then((result) => withWhatIsGone(options.was ? { ...result, text: `${result.text}\n${options.was}` } : result, service, loss));
  const inTime = await Promise.race([work, pause(PATIENCE_MS).then(() => null)]);
  if (inTime) return inTime;
  context.later(work);
  return {
    ok: true, target: targetOf(service), summary: `${options.title}: it is still being built`,
    text: `STILL BUILDING. ${service.name} takes longer than usual. Tell the owner so and stop here. ${context.actor.kind === "agent" ? "Later, check_app says whether it works." : "You will hear as soon as it is ready."}`,
  };
}

/** The app as it was before a change that it doesn't get on with. */
async function takenBack(result: ToolResult, service: Service, context: ToolContext, startedAt: number, undo: () => Promise<void>): Promise<ToolResult> {
  context.note("Taking it back");
  try {
    await undo();
    // Docker usually brings the version from before back by itself, or never gave it up. Not so the parts of a stack.
    const run = service.kind === "compose" ? null : await runStateOf(service, startedAt).catch(() => null);
    const since = run?.running && (run.wentBack || run.upSince! < startedAt) ? Date.now() : await startAgain(service, context);
    const { ok } = await seeWhetherItWorks(await findApp(service.id, context.actor, { maxAgeMs: 0 }), context, { since, waitMs: PAGE_MS });
    return {
      ...result, summary: `${result.summary}, so it was taken back`,
      text: `${result.text.replace(" The version from before is online again.", "")}\nIt was taken back: ${service.name} ${ok ? "works as before" : "has its old settings again, but doesn't work yet. Use check_app to see why"}.`,
    };
  } catch {
    return { ...result, text: `${result.text}\nIt couldn't be taken back and is still saved. Tell the owner that the next restart of ${service.name} would use it again.` };
  }
}

const deploymentIds = async (service: Service) => new Set((await deploymentsOf(service)).map(({ deploymentId }) => deploymentId));

/** With what is saved about it now. The answer is when that began. */
async function startAgain(service: Service, context: ToolContext): Promise<number> {
  const startedAt = Date.now(), before = await deploymentIds(service);
  await lifecycle(service, "deploy");
  await followDeployment(service, before, startedAt, context);
  return startedAt;
}

interface Begun { deployments: Set<string>; before: Verdict | null; stored: Given; port?: number; letGo: (back: boolean) => Promise<void> }

async function toTheEnd(service: Service, { deployments, before, stored, port, letGo }: Begun, startedAt: number, context: ToolContext, { title, settle, next, unrecorded }: Options): Promise<ToolResult> {
  const target = targetOf(service);
  const failed = (text: string, why: string): ToolResult => ({ ok: false, text, summary: `${title}: ${why}`, target });
  const deployment = unrecorded ? await followCopy(service, startedAt) : await followDeployment(service, deployments, startedAt, context);
  if (deployment && deployment.status !== "done") {
    const kept = keptOut(service.appName, startedAt);
    if (kept) return failed(`NOT WORKING: ${kept}`, KEPT_OUT);
    const run = await runStateOf(service, startedAt).catch(() => null);
    if (run && run.stopped > 0) {
      // It was built and started, and then the app itself gave up.
      const { text, short } = await whyNot(service, run, null);
      if (before?.ok) await letGo(true).catch(() => {});
      const back = before?.ok && service.kind !== "compose" && (await seeWhetherItWorks(service, context, { since: Date.now(), waitMs: PAGE_MS })).ok;
      return failed(`NOT WORKING: ${text}${back ? " The version from before is online again." : ""}`, short);
    }
    const log = deployment.deploymentId ? await readDeploymentLogs(deployment.deploymentId).catch(() => "") : "";
    const { plain, cause, fix, excerpt } = diagnoseDeployment(log || deployment.errorMessage || "");
    return failed(
      `NOT WORKING: the deployment of ${service.name} failed. ${cause}.${fix ? ` ${fix}` : ""}\n${quotedLog("the end of its build log", excerpt || log.split("\n").slice(-15).join("\n"))}`,
      plain ? `that failed. ${plain}` : "that failed",
    );
  }
  await settle?.();
  if (port) await moveAppPort(service.id, port);
  // Now its image is here and says it, and nobody has saved anything yet.
  const since = stored === "unknown" && await giveStorage(service.id) === "saved" ? await startAgain(service, context) : startedAt;
  forgetWorkspace();
  const now = await findApp(service.id, context.actor, { maxAgeMs: 0 });
  const works = await seeWhetherItWorks(now, context, { since, waitMs: PAGE_MS });
  if (works.ok) {
    await noteThatItWorks(now);
    const but = service.kind === "compose" && await besideThePage(await findApp(service.id, context.actor, { maxAgeMs: 0 }));
    return {
      ok: true, target, summary: `${title}: ${works.short}${but ? `, but ${but}` : ""}`,
      text: `DONE. ${works.text}${but ? ` But ${but}. Look again in a minute with check_app.` : ""}${next ? ` ${next}` : ""}`,
    };
  }
  // A missing route alone doesn't justify undoing a recorded deployment.
  if (works.pageUnverified) {
    // Dokploy records no deployment for a rollback. followCopy can time out
    // with the original copy still running, or without hearing from Docker.
    const { run } = works;
    if (unrecorded && !(run?.running && !run.wentBack && run.upSince !== null && run.upSince >= startedAt)) {
      return {
        ok: false, target, summary: `Couldn’t confirm the rollback of ${service.name}`,
        text: `ROLLBACK UNVERIFIED. Switchyard couldn't confirm that the previous version started. ${works.text}`,
      };
    }
    return { ok: true, target, summary: `${title}: ${works.short}`, text: `PAGE UNVERIFIED: ${works.text}` };
  }
  if (before && !before.ok && !before.pageUnverified && works.short === `its page ${before.pages[0]?.words}`) {
    return failed(`NOT WORKING: ${works.text} The same check failed before this change.`, `${works.short}, as before`);
  }
  return failed(`NOT WORKING: ${works.text}${!before || before.pageUnverified ? "" : before.ok ? " Before this it worked." : " It didn't work before this either."}`, works.short);
}

/** An open page says nothing about the other parts of a stack. One that keeps stopping is up now and then, too. Null when all of them run. */
export async function besideThePage(service: Service): Promise<string | null> {
  if (service.kind !== "compose") return null;
  if (service.runtime?.health === "degraded") return `${service.name} is ${stateOf(service).words}`;
  const run = await runStateOf(service, Date.now() - STAYS_MS).catch(() => null);
  return run?.stopped ? `a part of ${service.name} doesn't stay on` : null;
}

type Ended = Pick<RawDeployment, "status"> & Partial<RawDeployment>;

/** The deployment that just started, once it has ended. */
async function followDeployment(service: Service, before: Set<string>, startedAt: number, context: ToolContext): Promise<Ended | null> {
  if (service.kind === "database") return followCopy(service, startedAt);
  let seen = false;
  for (;;) {
    const list = await deploymentsOf(service).catch((error: unknown) => {
      // Dokploy can be away for a while, for example because the building keeps the computer busy. It goes on with it.
      if (classifyWorkspaceError(error) === "unreachable") return [];
      throw error;
    });
    const [newest] = list.filter(({ deploymentId }) => !before.has(deploymentId));
    if (newest) {
      seen = true;
      if (!["running", "queued", "idle"].includes(newest.status)) return newest;
    }
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    context.note(seen ? `Building it, ${seconds} s` : "Waiting for its turn");
    if (Date.now() - startedAt > LONGEST_MS) throw new Error("Putting it online takes longer than half an hour.");
    await pause(seconds < 20 ? 700 : 2_000);
  }
}

/**
 * The same for what Dokploy writes nothing down about. Everything looks as it was until Docker
 * begins with it, and again when it has put the version from before back.
 */
async function followCopy(service: Service, startedAt: number): Promise<Ended | null> {
  for (const until = Date.now() + STARTING_MS; Date.now() < until; await pause(500)) {
    const run = await runStateOf(service, startedAt).catch(() => null);
    if (run?.wentBack) return { status: "error" };
    if (run && (run.stopped >= 2 || (run.upSince && run.upSince >= startedAt && Date.now() - run.upSince > STAYS_MS))) break;
  }
  return null;
}

const runStateOf = (service: Service, since: number) =>
  readRunState({ kind: service.kind, appName: service.appName, composeType: service.kind === "compose" ? service.composeType : null }, since, "first");

export interface Verdict {
  ok: boolean;
  /** The route could not be checked and there is no independent evidence of an app failure. */
  pageUnverified?: true;
  /** For the AI, with the evidence. */
  text: string;
  /** For the owner's line: "it opens at shop.localhost". */
  short: string;
  pages: PageCheck[];
  run: RunState | null;
}

const NOTHING_YET = new Set(["silent", "unknown", "broken", "no-router"]);
const KEPT_OUT = "a part of it was kept from starting";
/** Everything about an app that happened before this is over. */
const lastStart = (service: Service) => Math.max(0, ...(service.kind === "compose" ? service.deployments : []).map(({ createdAt }) => Date.parse(createdAt) || 0));

interface Look {
  /** Stops before this don't count. */
  since?: number;
  waitMs?: number;
  /** Whichever version runs is fine. Without it, what was started then has to run. */
  asItIs?: true;
}

/**
 * Looks at the app the way its owner would: does its page open, is it running,
 * and if not, what did it say last?
 */
export async function seeWhetherItWorks(service: Service, context: Watcher, options: Look = {}): Promise<Verdict> {
  const verdict = await verdictOn(service, context, options);
  if (verdict.ok) startIsOver(service.appName);
  return verdict;
}

type Watcher = Pick<ToolContext, "note" | "signal">;

async function verdictOn(service: Service, context: Watcher, { since = 0, waitMs = 0, asItIs }: Look): Promise<Verdict> {
  // The list of apps that this one comes from is older than what is seen from now on.
  forgetWorkspace();
  const look = () => runStateOf(service, since).catch(() => null);
  const [address, ...others] = domainsOf(service);
  if (waitMs) {
    // While both run, an open page proves nothing: it may be the one from before.
    const limit = Date.now() + LEAVING_MS;
    for (let run = await look(); run?.leaving && Date.now() < limit; run = await look()) {
      context.note("Waiting until the version from before is gone");
      await pause(500);
    }
  }
  const until = Date.now() + waitMs;
  const kept = () => keptOut(service.appName, since || lastStart(service));

  const waitForRuntime = async () => {
    context.note("Waiting until it runs");
    let run = await look();
    while (Date.now() < until && !kept() && !(run?.running && run.stopped === 0 && Date.now() - run.upSince! > STAYS_MS) && !(run && (run.stopped >= 2 || run.wentBack))) {
      await pause(1_500);
      run = await look();
    }
    return run;
  };
  if (!address) {
    const run = await waitForRuntime();
    if (!kept() && run && run.running > 0 && (run.wentBack ? asItIs : run.stopped < 2)) {
      const [who, ports] = await Promise.all([whoReaches(service.projectId, service.name), openPorts(service.appName)]);
      return {
        ok: true, short: "it runs", pages: [], run,
        text: `${service.name} runs. It has no address${ports ? `. ${ports} For ${who}, its name is ${service.appName}.` : `, so only ${who} can reach it, as ${service.appName}.`}`,
      };
    }
    return { ok: false, pages: [], run, ...(await whyNot(service, run, kept())) };
  }

  context.note("Waiting for its page to open");
  let page = await checkPage(address);
  let run: RunState | null = null;
  while (!page.routingDisabled && NOTHING_YET.has(page.state) && Date.now() < until && !kept()) {
    run = await look();
    if (run && run.stopped >= 2 && run.running === 0) break; // It won't get better by waiting.
    page = await waitForPage(address, { forMs: Math.min(6_000, Math.max(0, until - Date.now())) });
  }
  // Without a route, still allow Docker time to start a newly deployed or restarted app.
  if (page.routingDisabled && !asItIs && waitMs) run = await waitForRuntime();
  const pages = [page, ...(await Promise.all(others.map((domain) => checkPage(domain))))];
  if (!kept() && (page.ok || page.state === "certificate")) {
    const title = page.title ? ` Its title is “${page.title}”.` : "";
    const rest = pages.slice(1).map((other) => ` ${other.url} ${other.words}.`).join("");
    return {
      ok: true, pages, run,
      short: page.state === "opens" ? `it opens at ${address.host}` : `it ${page.words}`,
      text: `${page.url} ${page.words}.${title}${rest}`,
    };
  }
  run ??= await look();
  const why = await whyNot(service, run, kept(), page);
  return { ok: false, pages, run, ...why };
}

async function whyNot(service: Service, run: RunState | null, kept: string | null, page?: PageCheck): Promise<Pick<Verdict, "text" | "short" | "pageUnverified">> {
  if (kept) return { short: KEPT_OUT, text: kept };
  const about = page ? `${page.url} ${page.words}. ` : "";
  if (run?.reason && run.stopped > 0 && !run.container) {
    return { short: `${run.reason[0].toLowerCase()}${run.reason.slice(1)}`, text: `${about}${service.name} didn't start. ${run.reason}.` };
  }
  if (run?.reason && run.stopped > 0) {
    const [words] = await Promise.all([lastWords(run.container!), learnContainer(run.container, service.id)]);
    const times = run.stopped > 1 ? ` It already happened ${run.stopped} times.` : "";
    const reason = likelyReason(words);
    return {
      short: reason ? `it stops, probably because ${reason}` : `${run.reason[0].toLowerCase()}${run.reason.slice(1)}`,
      text: `${about}${service.name} doesn't stay on. ${run.reason}.${times}${reason ? ` Probably: ${reason}.` : ""}${words ? `\n${quotedLog(`the last lines of ${service.name}`, words)}` : " It left no message."}`,
    };
  }
  if (run && run.running === 0) {
    return { short: "it isn't running", text: `${about}${service.name} is not running (${stateOf(service).words}).` };
  }
  if (page?.state === "no-router") {
    const status = run ? `${service.name} is running.` : `Switchyard couldn't verify whether ${service.name} is running.`;
    return { pageUnverified: true, short: run ? "it runs, page unverified" : "status unknown", text: `${status} ${page.url} ${page.words}.` };
  }
  if (page?.state === "unknown") {
    // Dokploy tells the router about a stack with each deployment, and about an app only when its address is saved.
    const mend = service.kind === "compose" ? `Putting ${service.name} online again tells it.`
      : `Ask the owner to open ${service.name}, and to save this address once more under Domains. That tells it.`;
    return { short: `its page ${page.words}`, text: `${about}${service.name} runs, but the router that leads visitors to the apps doesn't know this address. ${mend}` };
  }
  const port = domainsOf(service)[0]?.port;
  return {
    short: page ? `its page ${page.words}` : "it doesn't answer",
    text: `${about}${service.name} runs, but ${page?.state === "broken" ? "something in it goes wrong"
      : `doesn't answer${port ? ` on port ${port}. Perhaps it listens on another port, or only on 127.0.0.1 inside its container` : ""}`}. Read its log to find out.`,
  };
}
