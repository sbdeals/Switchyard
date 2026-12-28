/** Asks the page of every app the way a visitor would, and notices when one that worked doesn't any more. */
import "server-only";
import { moment } from "../backup/words";
import { findTraefik } from "../docker";
import type { AppDomain } from "../dokploy";
import { domainsOf, targetOf } from "../gateway/workspace";
import { listContainers, routerIn, ROUTERS } from "../labels";
import { isBreakdown } from "../watch-types";
import { conditionOf, deployedAt, heldSince, isSettled, lastChange, lookOnceMore, runOf, SETTLE_MS } from "./apps";
import { lookAtCertificate } from "./certificates";
import { docker, within } from "./docker";
import { evidence, lastMoments, likelyReason } from "./evidence";
import { closeIncident, markMended, notOver, openIncident, PROOF_MS } from "./incidents";
import { tellPages, watch, type WatchedApp } from "./memory";
import { checkPage, type PageCheck } from "./page-check";
import { see, seen } from "./seen";

const LIMIT_MS = 5_000;
const AT_ONCE = 6;
const PACE_MS = 30_000;
/** Sooner after a change, while something is wrong, and to see whether it is really over. */
const PACE_AFTER_CHANGE_MS = 3_000;
const PACE_UPDATED_MS = 10_000;
const PACE_BAD_MS = 15_000;
const PACE_ONCE_MORE_MS = 5_000;
/** Three bad answers in a row, but not within a blink. */
const BAD_ANSWERS = 3;
const BAD_FOR_MS = 30_000;

const complain = (error: unknown) => console.warn("[watch] a page check failed:", error instanceof Error ? error.message : error);

// Desktop's router is optional. Looking up missing Docker names for every
// page can occupy all of Node's DNS workers, even after the requests time out.
// Check Docker once per batch and share a short pause when there is no router.
async function localRouter(): Promise<string | null> {
  const { router } = watch();
  if (Date.now() < (router.retryAt ?? 0)) return null;
  return router.checking ??= within(listContainers(docker, { filters: { name: ROUTERS }, abortSignal: AbortSignal.timeout(LIMIT_MS) }), LIMIT_MS)
    .then(async (containers) => {
      const host = ROUTERS.find((name) => containers.some((item) => item.State === "running" && routerIn(item) === name));
      if (host) return host;
      router.retryAt = Date.now() + PACE_BAD_MS;
      // A router that used to answer and disappeared is still one outage.
      if (router.good || router.bad) {
        const words = "can't be reached because the router isn't running";
        for (const app of watch().apps.values()) {
          if (app.page && !app.asking) take(app, { state: "no-router", words, url: app.page.url, ok: false, status: null, title: null, ms: 0, said: null, certificateEnds: null });
        }
        await judgeRouter({ state: "no-router", words });
      }
      return null;
    })
    .finally(() => { router.checking = undefined; });
}

/** Asks those whose turn it is. Called every second. */
export async function askPages(): Promise<void> {
  const w = watch();
  const now = Date.now();
  const due = [...w.apps.values()]
    .filter((app) => app.address && !app.asking && app.nextAt <= now && conditionOf(app.service) !== "off")
    .sort((a, b) => a.nextAt - b.nextAt);
  if (!due.length || w.asking >= AT_ONCE) return;
  const host = await localRouter();
  if (!host) return;
  for (const app of due) {
    if (w.asking >= AT_ONCE) break;
    if (!app.asking && app.address && w.apps.get(app.service.id) === app) void ask(app, host).catch(complain);
  }
}

async function visit(app: WatchedApp, address: AppDomain, router: string): Promise<PageCheck> {
  const w = watch();
  app.asking = true;
  w.asking++;
  try {
    return await checkPage(address, { timeoutMs: LIMIT_MS, router });
  } finally {
    app.asking = false;
    w.asking--;
  }
}

async function ask(app: WatchedApp, host: string): Promise<void> {
  const page = await visit(app, app.address!, host);
  // It may have been deleted or got another address in the meantime.
  if (watch().apps.get(app.service.id) !== app) return;
  take(app, page);
  await judgeRouter(page);
  await lookAtCertificate(app, app.address!, page);
  if (app.bad >= BAD_ANSWERS && Date.now() - app.badSince >= BAD_FOR_MS) await blame(app, page);
}

/** "Answers" is enough for an app without a page, such as an API, but not for one that showed a page since its last update. */
function isFine(app: WatchedApp, page: PageCheck): boolean {
  if (page.state !== "answers") return page.state === "opens";
  const before = seen(app.service.id).page;
  return !(before?.url === page.url && before.opened > deployedAt(app.service));
}

function take(app: WatchedApp, page: PageCheck): void {
  const { id } = app.service;
  const now = Date.now();
  const flipped = app.page?.state !== page.state;
  const recovered = app.bad > 0;
  app.page = page;
  app.checkedAt = now;
  if (isFine(app, page)) {
    if (app.good++ === 0) app.goodSince = now;
    app.bad = 0;
    if (app.fineAt <= lastChange(app)) app.fineAt = now;
    const before = seen(id).page;
    const opened = before?.url === page.url ? before.opened : 0;
    see(id, { page: { url: page.url, opened: page.state === "opens" && opened <= deployedAt(app.service) ? now : opened } });
    // Its page also works between two crashes.
    if (app.good >= 2 && !crashedLately(app)) opensAgain(app);
    app.nextAt = now + (recovered ? PACE_ONCE_MORE_MS : now < app.eagerUntil ? PACE_UPDATED_MS : PACE_MS * (0.9 + Math.random() * 0.2));
  } else {
    if (app.bad++ === 0) app.badSince = now;
    app.good = 0;
    markMended(`page:${id}`, false);
    app.nextAt = now + (now < app.eagerUntil ? PACE_AFTER_CHANGE_MS : PACE_BAD_MS);
  }
  if (flipped) tellPages();
}

function opensAgain(app: WatchedApp): void {
  const { id, name } = app.service;
  const trouble = notOver().find(({ fingerprint }) => fingerprint === `page:${id}`);
  if (trouble?.again && lastChange(app) < trouble.openedAt && Date.now() - app.goodSince < PROOF_MS) markMended(trouble.fingerprint, true);
  else if (trouble) closeIncident(trouble.fingerprint, `“${name}” opens again`);
}

/** Then the reason is known already, or will be soon. */
const crashedLately = ({ service }: WatchedApp) => (watch().crashes.get(service.appName) ?? []).some(({ at }) => Date.now() - at < 5 * 60_000);

/** The owner has heard about it already, or about the certificate that keeps the page from opening. */
const isKnown = (app: WatchedApp, page: PageCheck): boolean => notOver().some((one) => one.targetId === app.service.id
  && (isBreakdown(one) || (page.state === "certificate" && one.fingerprint === `certificate:${app.address?.host}`)));

const isToBlame = (app: WatchedApp, page: PageCheck): boolean =>
  page.state !== "no-router" && seen(app.service.id).page?.url === page.url && conditionOf(app.service) === "up"
  && isSettled(app) && !crashedLately(app) && !isKnown(app, page);

async function blame(app: WatchedApp, page: PageCheck): Promise<void> {
  if (!isToBlame(app, page)) return;
  await lookOnceMore();
  if (watch().apps.get(app.service.id) !== app || !isToBlame(app, page)) return;
  const { service } = app;
  const part = app.address?.serviceName;
  const run = await runOf(service, part);
  const isOff = run?.running === 0;
  const which = part ? `Its part “${part}”` : "It";
  const moments = await (isOff ? lastMoments(run.container, { since: run.lastStop ?? app.badSince }) : lastMoments(run?.up, { since: app.badSince }));
  const reason = likelyReason(page.said ?? "") ?? moments.reason;
  const since = heldSince(app);
  // If the page worked for a while without that part, it isn't the reason.
  const held = app.fineAt > since && app.badSince - since > SETTLE_MS ? 0 : since;
  await openIncident({
    kind: "page", fingerprint: `page:${service.id}`, target: targetOf(service),
    title: `“${service.name}” ${page.state === "silent" || page.state === "unknown" ? "doesn't open" : "doesn't show its page"}`,
    detail: `${page.url} ${page.words}. Before, it opened.${
      held ? " Part of the app was stopped and hasn't gone on since. Restarting the app brings it back."
        : `${isOff ? ` ${which} isn't running.${run.reason ? ` ${run.reason}.` : ""}` : ""}${reason ? ` Probably: ${reason}.` : ""}`}`,
    evidence: evidence({
      facts: [`It failed ${app.bad} times in a row since ${moment(app.badSince)}. ${
        held ? `Part of it was frozen or stopped on ${moment(held)} and hasn't gone on since.`
        : !run ? "Whether the app itself runs isn't known, because Docker doesn't answer." : isOff ? `${which} isn't running.` : "The app itself runs."}${
        part ? ` Its part “${part}” ${isOff ? "should answer" : "answers"} at this address, and the last lines are from there. read_logs shows all parts.` : ""}`],
      name: service.name, moments, page,
    }),
  });
}

/** Without the router no address works. That is one problem, not one for each app. */
async function judgeRouter({ state, words }: Pick<PageCheck, "state" | "words">): Promise<void> {
  const { router, apps, machine } = watch();
  const now = Date.now();
  if (state !== "no-router") {
    router.bad = 0;
    if (++router.good >= 2) closeIncident("page:router", "The addresses of your apps work again");
    return;
  }
  router.good = 0;
  if (router.bad++ === 0) router.since = now;
  if (router.bad < BAD_ANSWERS || now - router.since < BAD_FOR_MS || (machine.uptime !== null && machine.uptime < 5 * 60)) return;
  if (![...apps.keys()].some((id) => seen(id).page) || notOver().some(({ fingerprint }) => fingerprint === "page:router")) return;
  const id = await findTraefik(true).catch(() => null);
  await openIncident({
    kind: "page", fingerprint: "page:router", title: "No page opens right now",
    detail: "The part that leads visitors to your apps isn't running. The apps themselves are not affected.",
    evidence: evidence({
      facts: [`Every address of every app ${words}. The router is ${id ? "there, but stopped or not reachable" : "gone"}.`],
      name: "the router", moments: await lastMoments(id),
    }),
  });
}

/** The other addresses of an app only matter for their certificates, so once in a while is enough, or soon again if one is in trouble. */
export async function askOtherAddresses(): Promise<void> {
  const w = watch();
  let host: string | undefined;
  const troubled = new Set(notOver().map(({ fingerprint }) => fingerprint));
  for (const app of w.apps.values()) {
    if (app.service.serverId || conditionOf(app.service) !== "up") continue;
    for (const address of domainsOf(app.service).filter(({ https, host }) => https && host !== app.address?.host)) {
      const pace = troubled.has(`certificate:${address.host}`) ? 10 * 60_000 : 6 * 3600_000;
      if (app.asking || w.asking >= AT_ONCE || Date.now() - (w.certificates.get(address.host) ?? 0) < pace) continue;
      host ??= await localRouter() ?? undefined;
      if (!host) return;
      if (app.asking || w.asking >= AT_ONCE || w.apps.get(app.service.id) !== app) continue;
      await lookAtCertificate(app, address, await visit(app, address, host));
    }
  }
}
