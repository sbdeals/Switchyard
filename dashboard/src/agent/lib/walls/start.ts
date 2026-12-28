/** What this part does while nobody is looking. Called once, when the server starts. */
import "server-only";
import { recordActivity } from "../core/activity";
import { SYSTEM } from "../core/actor";
import { keepEveryChange } from "../dokploy";
import { redactErrorMessage } from "../error-redaction";
import { systemWorkspace, targetOf } from "../gateway/workspace";
import { clearLeftovers } from "../leftovers";
import { bePatient, endSpareCopies, startAgain, watchStarts } from "./docker";
import { keepOut, tellApps } from "./image-rules";
import { keeper, own } from "./keeper";
import { idleNetworks, makeReady, removeNetworks } from "./networks";
import { connectRouter } from "./router";
import { forgetWalls } from "./state";
import { stopNightlyCleanUp, tidy } from "./tidy";

const MINUTE = 60_000;
/** Docker starts one thing after the other, and gives up on some only after a while. */
const LOOKS = [0, MINUTE / 2, 2 * MINUTE];
const TELL = "tell Dokploy to keep the rules of images from the router";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** The same problem is written down once, not every five minutes. */
const told = new Map<string, string>();
async function attempt(what: string, work: () => Promise<void>): Promise<boolean> {
  try {
    await work();
    told.delete(what);
    return true;
  } catch (error) {
    const problem = redactErrorMessage(error, "failed");
    if (told.get(what) !== problem) console.warn(`[walls] could not ${what}:`, problem);
    told.set(what, problem);
    return false;
  }
}

export function startWalls(): void {
  keepEveryChange(keeper);
  void watchTheRouter();
  void lookAfterThings();
}

/** An update of Switchyard and a restart of the computer make the router again, and nobody asks us first. */
async function watchTheRouter(): Promise<never> {
  let asked = false;
  let checking = false;
  const check = async () => {
    asked = true;
    if (checking) return;
    checking = true;
    while (asked) {
      // Things rarely start alone.
      await pause(1_000);
      asked = false;
      await attempt("start again what Docker gave up on", () => startAgain((ids) => own(() => makeReady(({ id }) => ids.includes(id)))));
      await attempt("connect the router to the walls", connectRouter);
      forgetWalls();
    }
    checking = false;
  };
  // One after the other: two at a time would both find the same container.
  let turn = Promise.resolve();
  const keep = () => {
    turn = turn.then(async () => {
      while (!await attempt("keep out rules that come with an image", keepOut)) await pause(5_000);
      await attempt(TELL, tellApps);
    });
  };
  for (; ; await pause(5_000)) {
    // Also when Docker itself was started again, and with it everything else.
    for (const ms of LOOKS) setTimeout(() => { keep(); void check(); }, ms).unref();
    await attempt("follow what Docker starts", () => watchStarts(() => void check(), keep));
  }
}

async function lookAfterThings(): Promise<never> {
  let idle: string[] = [];
  for (let round = 0; ; round += 1) {
    if (round > 0) await attempt("connect the router to the walls", connectRouter);
    await attempt(TELL, tellApps);
    await attempt("switch off the clean-up of Dokploy", () => own(stopNightlyCleanUp));
    await attempt("have Docker wait longer for a busy computer", async () => {
      if (await bePatient()) recordActivity({
        actor: SYSTEM, action: "walls.patience", title: "Apps go on running now when this computer is very busy", result: "done",
        detail: "Before, Docker took the computer for dead when it hadn't answered for 15 seconds, and started all apps again from scratch.",
      });
    });
    await attempt("end second copies of apps", async () => {
      const twice = await endSpareCopies();
      const services = twice.length ? await systemWorkspace().then((all) => all.services, () => []) : [];
      for (const appName of twice) {
        const service = services.find((one) => one.appName === appName);
        recordActivity({
          actor: SYSTEM, action: "walls.twice", title: `Ended a second copy of ${service?.name ?? appName}`, target: service ? targetOf(service) : null, result: "done",
          detail: "Docker had started it while a new version took the place of one that stopped by itself, and left both running.",
        });
      }
    });
    await attempt("remove networks that nobody uses", () => own(async () => {
      const now = await idleNetworks();
      // Only what was idle five minutes ago as well: something can be on its way there.
      await removeNetworks(now.filter((name) => idle.includes(name)));
      idle = now;
    }));
    // Ten minutes after the start and then once a day: a computer at home isn't on every night.
    if (round % (24 * 12) === 2) {
      await attempt("clear away what nobody uses", tidy);
      await attempt("clear away what is left of deleted apps", () => own(clearLeftovers));
    }
    await pause(5 * MINUTE);
  }
}
