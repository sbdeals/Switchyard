/** Startup only maintains the router's connections to Switchyard project networks. */
import "server-only";
import { keepEveryChange } from "../dokploy";
import { redactErrorMessage } from "../error-redaction";
import { look, watchStarts } from "./docker";
import { keeper, own } from "./keeper";
import { ownerOf } from "./names";
import { idleNetworks, removeNetworks } from "./networks";
import { connectRouter } from "./router";
import { forgetWalls } from "./state";

const MINUTE = 60_000;
const LOOKS = [0, MINUTE / 2, 2 * MINUTE];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** The same problem is written down once, not every five minutes. */
const told = new Map<string, string>();
async function attempt(what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
    told.delete(what);
  } catch (error) {
    const problem = redactErrorMessage(error, "failed");
    if (told.get(what) !== problem) console.warn(`[walls] could not ${what}:`, problem);
    told.set(what, problem);
  }
}

// Explicit project changes can include other networks. Wake-up must leave those alone.
async function reconnect(): Promise<void> {
  const { networks, routers } = await look();
  await connectRouter({ routers, networks: networks.filter(({ name, fit }) => fit && ownerOf(name)), places: [] });
}

export function startWalls(): void {
  keepEveryChange(keeper);
  void watchTheRouter();
  void maintainNetworks();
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
      await attempt("connect the router to the walls", reconnect);
      forgetWalls();
    }
    checking = false;
  };
  const schedule = () => void check();
  for (; ; await pause(5_000)) {
    for (const ms of LOOKS) setTimeout(schedule, ms).unref();
    await attempt("follow what Docker starts", () => watchStarts(schedule, schedule));
  }
}

async function maintainNetworks(): Promise<never> {
  let idle: string[] = [];
  for (;;) {
    await attempt("remove idle project networks", () => own(async () => {
      const now = await idleNetworks();
      // Only what was idle five minutes ago as well: something can be on its way there.
      await removeNetworks(now.filter((name) => idle.includes(name)));
      idle = now;
    }));
    await pause(5 * MINUTE);
    await attempt("connect the router to the walls", reconnect);
  }
}
