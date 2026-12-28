/** What this part does while nobody is looking. Called once, when the server starts. */
import "server-only";
import { subscribe } from "../core/live";
import { hasSystemCredentials } from "../dokploy";
import { startTraffic } from "../traefik-metrics";
import { lookAtApps } from "./apps";
import { guardDisk, judgeDisk, judgeMemory } from "./computer";
import { followDocker, judgeCrashes } from "./crashes";
import { every } from "./every";
import { readMachine } from "./machine";
import { beEager, lookSoon, watch } from "./memory";
import { startNotices } from "./notify";
import { askOtherAddresses, askPages } from "./pages";

async function lookWhenDue(): Promise<void> {
  const w = watch();
  const now = Date.now();
  if (now < w.lookAt) return;
  w.lookAt = now + 5_000; // If it fails.
  await lookAtApps();
  w.lookAt = Date.now() + 30_000;
}

/** Somebody did something with an app: its page may change, and it isn't settled yet. */
function noticeChanges(): void {
  subscribe((event) => {
    if (event.type !== "activity" || /^(look|incident|watch)\./.test(event.entry.action)) return;
    const app = event.entry.target && watch().apps.get(event.entry.target.id);
    if (app) {
      app.changedAt = Date.now();
      beEager(app);
    }
    lookSoon();
  });
}

export function startWatch(): void {
  const w = watch();
  if (w.running) return;
  w.running = true;
  every(10_000, "the numbers of this computer", async () => { w.machine = await readMachine(); });
  every(10_000, "the disk", judgeDisk);
  every(1_000, "what the assistant's computer takes", guardDisk);
  every(10_000, "the memory", judgeMemory);
  startTraffic();
  if (!hasSystemCredentials()) {
    console.warn("[watch] nobody looks after the apps: DOKPLOY_EMAIL and DOKPLOY_PASSWORD are missing.");
    return;
  }
  startNotices();
  noticeChanges();
  every(1_000, "the list of apps", lookWhenDue);
  every(1_000, "the pages", askPages);
  every(60_000, "the certificates", askOtherAddresses);
  every(3_000, "the crashes", judgeCrashes);
  void followDocker();
}
