/**
 * Server-side metrics/logs collector.
 *
 * Lifecycle: a lazy singleton started on the first workspace render
 * (`ensureCollector()` is called from `app/page.tsx`). It samples container
 * stats and tails logs for verified local services on a fixed interval — tab open
 * or not — so history survives a closed drawer, and it watches the same signal
 * for crash-loops. It runs inside the long-lived Next.js Node server; the
 * `globalThis` guard makes it start exactly once across HMR reloads and repeated
 * imports. It self-disables when neither persistence nor alerting is configured.
 *
 * Nothing here throws to the render path: every tick is wrapped so a Dokploy or
 * Docker hiccup just skips a cycle.
 */
import "server-only";
import { hasSystemCredentials, withSystemSession, loadWorkspace, notifyThroughDokploy, type Service } from "./dokploy";
import { sampleStatsOnce, containerHealth, readRecentLogs } from "./docker";
import { serviceLogSecrets } from "./deployment-log-secrets";
import { redactDeploymentRuntimeLines } from "./deployment-runtime-redaction";
import { serverSecrets } from "./context-graph/redact";
import { createTextRedactor } from "./error-redaction";
import { stripAnsi } from "./log-export";
import { storeEnabled, writeMetric, writeLogs, pruneOld, writeReplayObservation, type ReplayIdentity } from "./store";
import { captureObservation, recordingTargets } from "./replay/capture";
import {
  observe,
  newCrashLoopState,
  DEFAULT_CRASH_LOOP,
  type CrashLoopState,
  type CrashLoopConfig,
} from "./crash-loop";

const num = (v: string | undefined, d: number): number => {
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : d;
};

const INTERVAL_MS = num(process.env.SWITCHYARD_COLLECT_INTERVAL_MS, 20_000);
const METRICS_RETENTION_MS = num(process.env.SWITCHYARD_METRICS_RETENTION_MS, 7 * 24 * 60 * 60_000);
const LOG_RETENTION_MS = num(process.env.SWITCHYARD_LOG_RETENTION_MS, 24 * 60 * 60_000);
const LOG_TAIL = 100;

const ALERT_SELECTOR = process.env.SWITCHYARD_ALERT_NOTIFICATION?.trim() || undefined;
const alertsEnabled = !/^(0|false|off)$/i.test(process.env.SWITCHYARD_ALERTS ?? "");
const crashCfg: CrashLoopConfig = {
  threshold: num(process.env.SWITCHYARD_ALERT_RESTART_THRESHOLD, DEFAULT_CRASH_LOOP.threshold),
  cooldownMs: num(process.env.SWITCHYARD_ALERT_COOLDOWN_MS, DEFAULT_CRASH_LOOP.cooldownMs),
};

interface CollectorRuntime {
  started: boolean;
  timer: NodeJS.Timeout | null;
  crash: Map<string, CrashLoopState>;
  lastLogTs: Map<string, number>;
  lastReplayTs?: number;
  ticks: number;
}

// Survive HMR / multiple imports: one runtime per process.
const g = globalThis as unknown as { __switchyardCollector?: CollectorRuntime };
const rt: CollectorRuntime =
  g.__switchyardCollector ??
  (g.__switchyardCollector = {
    started: false,
    timer: null,
    crash: new Map(),
    lastLogTs: new Map(),
    ticks: 0,
  });

/** Whether the container of an expected-up service looks crash-looping. */
function isUnhealthy(service: Service, state: string | null, running: boolean): boolean {
  // A Dokploy `error` status is itself a crash signal.
  if (service.status === "error") return true;
  // Only services Dokploy expects to be running can be "crash-looping";
  // idle/stopped/one-shot-done services simply aren't.
  if (service.status !== "running") return false;
  if (!running) return true;
  return state === "restarting" || state === "dead" || state === "exited";
}

function targetKey({ projectId, environmentId, kind, id, appName }: ReplayIdentity): string {
  return JSON.stringify([projectId, environmentId, kind, id, appName]);
}

async function collectOne(service: Service, now: number, previousTs: number, target: ReplayIdentity): Promise<void> {
  const app = target.appName;
  const identity = targetKey(target);
  const secrets = [...serviceLogSecrets(service), ...serverSecrets()];
  let runtimeSecrets: string[] = [];

  if (storeEnabled()) {
    // Each source can fail independently. A stopped container or a failed
    // stats request must still leave replica evidence and allow alert checks.
    const sample = await sampleStatsOnce(app).catch(() => null);
    if (sample) await writeMetric(app, sample);

    const lines = await readRecentLogs(app, LOG_TAIL, undefined, values => { runtimeSecrets = values; }).catch(() => null);
    const since = rt.lastLogTs.get(identity) ?? 0;
    if (lines?.some(line => line.ts > since)) {
      // Mask before persistence. The deployment's credentials may already
      // have rotated by the time someone downloads this history. Redact
      // across the entire tail before slicing through a multiline PEM.
      const fresh = redactDeploymentRuntimeLines(lines, [...secrets, ...runtimeSecrets])
        .filter(line => line.ts > since).map(({ ts, text }) => ({ ts, text }));
      await writeLogs(app, fresh);
      rt.lastLogTs.set(identity, fresh[fresh.length - 1].ts);
    }

    const observation = captureObservation(service, now, sample, lines, INTERVAL_MS, previousTs);
    await writeReplayObservation(target, observation).catch(() => {});
  }

  if (alertsEnabled) {
    const health = await containerHealth(app);
    let st = rt.crash.get(identity);
    if (!st) {
      st = newCrashLoopState();
      rt.crash.set(identity, st);
    }
    const unhealthy = isUnhealthy(service, health.state, health.running);
    const fire = observe(st, { unhealthy, restartCount: health.restartCount }, crashCfg, now);
    if (fire) {
      const text =
        `🚨 Switchyard: "${service.name}" (${app}) appears to be crash-looping — ` +
        `Dokploy status "${service.status}", container ${health.state ?? "missing"}` +
        `${health.restartCount != null ? `, restarts ${health.restartCount}` : ""}. ` +
        `Project ${service.projectName} / ${service.environmentName}.`;
      const redact = createTextRedactor([...secrets, ...runtimeSecrets], "Switchyard crash-loop alert");
      const res = await notifyThroughDokploy(redact(stripAnsi(text)), ALERT_SELECTOR);
      // Channel names and upstream diagnostics can contain webhook credentials.
      console.warn(res.sent ? "[collector] crash-loop alert sent" : "[collector] crash-loop alert delivery failed");
    }
  }
}

async function tick(): Promise<void> {
  rt.ticks += 1;
  let services: Service[];
  try {
    ({ services } = await loadWorkspace());
  } catch {
    return; // Dokploy unreachable this cycle — try again next tick.
  }
  // All replica observations in a workspace share one server timestamp.
  const now = services.find((s) => s.runtimeObservedAt)?.runtimeObservedAt ?? Date.now();
  const previousTs = rt.lastReplayTs ?? 0;
  rt.lastReplayTs = now;
  // The local Docker socket cannot establish ownership for remote services,
  // ambiguous names, or incomplete details. Apply one scope to every source.
  const targets = recordingTargets(services);
  const seen = new Set<string>();
  for (const [service, target] of targets) {
    seen.add(targetKey(target));
    try {
      await collectOne(service, now, previousTs, target);
    } catch {
      console.warn("[collector] service sample unavailable");
    }
  }
  // Forget state for services that no longer exist.
  for (const key of rt.crash.keys()) if (!seen.has(key)) rt.crash.delete(key);
  for (const key of rt.lastLogTs.keys()) if (!seen.has(key)) rt.lastLogTs.delete(key);

  // Prune roughly hourly.
  if (storeEnabled() && rt.ticks % Math.max(1, Math.round(3_600_000 / INTERVAL_MS)) === 0) {
    await pruneOld(METRICS_RETENTION_MS, LOG_RETENTION_MS, now).catch(() => {});
  }
}

/**
 * Start once with configured system credentials. Main inherited the first
 * rendering user's request cookie; that could sample without env credentials
 * while that request/session remained usable. Intentionally disable that unsafe
 * fallback. CLI and desktop launches both provide these env credentials.
 */
export function ensureCollector(): void {
  if (rt.started) return;
  if (!storeEnabled() && !alertsEnabled) return;
  rt.started = true;
  if (!hasSystemCredentials()) {
    console.warn("[collector] disabled: DOKPLOY_EMAIL and DOKPLOY_PASSWORD are required for background metrics and alerts.");
    return;
  }
  const loop = () => {
    // Explicit background credentials; never inherit the rendering user's cookie.
    void withSystemSession(tick).catch(() => {});
  };
  loop(); // prime immediately so history starts filling
  rt.timer = setInterval(loop, INTERVAL_MS);
  // Don't let the collector keep the process alive on shutdown.
  rt.timer.unref?.();
  console.warn(
    `[collector] started (interval ${INTERVAL_MS}ms, store ${storeEnabled() ? "on" : "off"}, alerts ${alertsEnabled ? "on" : "off"})`,
  );
}
