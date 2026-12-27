import type { RuntimeHealth } from "@/lib/dokploy";
import type { Budgets, DailyDigest, HealthCard, PlaybookOption, SlaAlert } from "./model";

export type Probe = { serviceId: string; at: number; ok: boolean; latencyMs: number };

export interface Telemetry {
  serviceId: string;
  name: string;
  deployment: string;
  runtime?: RuntimeHealth;
  memoryPct: number | null;
  cpuPct: number | null;
  checks: Probe[];
  traffic: { total: number; c5xx: number; p95: number }[];
  logs: string[];
  playbooks: PlaybookOption[];
}

type Diagnosis = Pick<HealthCard, "cause" | "nextStep">;

// Use log text only to select a fixed diagnosis. Never interpolate the match,
// a failing URL, a connection string or a backend exception into the response.
const PATTERNS: [RegExp, string, string][] = [
  [/\boom(?:killed)?\b|out of memory|memory limit exceeded|heap limit|exit code 137/i,
    "The service may have run out of memory.", "Review the memory suggestion and check for a sudden rise in visitors."],
  [/eaddrinuse|address already in use|port (?:is )?already (?:allocated|in use)|bind: address/i,
    "Two services may be trying to use the same connection number.", "Choose an unused port in the service settings, then try again."],
  [/(?:certificate|tls)(?: has| is| already|:)? (?:expired|not yet valid)|cert_has_expired/i,
    "The security certificate for this site may have expired.", "Renew the certificate and check the website address."],
  [/enotfound|eai_again|nxdomain|no such host|failure in name resolution|dns error|(?:dns lookup|name resolution).{0,80}(?:fail|timeout|timed out|error)/i,
    "The service could not find a website or another service by name.", "Check the spelling and the address records with your domain provider."],
  [/too many (?:clients|connections)|remaining connection slots|connection pool.*(?:exhaust|timeout)|pool is full/i,
    "The database appears to have run out of free connections.", "Pause large imports and check whether the app is leaving connections open."],
];

export function rootCause(logs: readonly string[]): Diagnosis | null {
  const sample = logs.slice(-50).map((line) => line.slice(0, 2048));
  for (const [pattern, cause, nextStep] of PATTERNS) {
    if (sample.some((line) => pattern.test(line))) return { cause, nextStep };
  }
  return null;
}

const percent = (n: number, total: number) => total ? n * 100 / total : null;
const rounded = (value: number) => Number(value.toFixed(3));

/** All observations cover the past 24 hours. No traffic does not prove uptime. */
export function healthCard(data: Telemetry, budgets: Budgets): HealthCard {
  const { serviceId, name, memoryPct, cpuPct, playbooks } = data;
  const traffic = data.traffic.filter((point) => point.total > 0 && point.c5xx >= 0 && point.c5xx <= point.total);
  const requests = traffic.reduce((n, point) => n + point.total, 0);
  const errorPct = percent(traffic.reduce((n, point) => n + point.c5xx, 0), requests);
  const checks = data.checks.length;
  const passed = data.checks.filter((probe) => probe.ok);
  const uptimePct = percent(passed.length, checks);
  const times = passed.map((p) => p.latencyMs).sort((a, b) => a - b);
  const peak = traffic.reduce((n, point) => Number.isFinite(point.p95) ? Math.max(n, point.p95) : n, 0);
  const latencyMs = peak || (times[Math.ceil(times.length * 0.95) - 1] ?? null);
  const metrics = { serviceId, name, memoryPct, cpuPct, checks, requests, uptimePct, errorPct, latencyMs, playbooks };
  const warning = (status: string, cause: string, nextStep: string): HealthCard =>
    ({ ...metrics, health: "amber", status, cause, nextStep });
  const diagnosis = rootCause(data.logs);
  const latest = [...data.checks].sort((a, b) => b.at - a.at);
  const down = data.runtime === "not-running";
  const failed = data.deployment === "error" || data.deployment === "failed";
  const deploying = data.deployment === "running" || data.deployment === "queued";
  const failedChecks = latest.length >= 2 && !latest[0].ok && !latest[1].ok;
  if ((down && !deploying) || failedChecks || (failed && !data.runtime)) {
    return {
      ...metrics, health: "red",
      status: failedChecks ? "Site checks failed" : down ? "Stopped" : "Update failed",
      ...(diagnosis ?? {
        cause: failedChecks ? "The last two checks could not reach a working page." : "The service may be unavailable to customers.",
        nextStep: "Check the website and review the last update before restarting.",
      }),
    };
  }
  if (errorPct !== null && errorPct > budgets.errorPct) {
    return {
      ...metrics, health: errorPct >= 10 ? "red" : "amber", status: "Requests failing",
      ...(diagnosis ?? {
        cause: "More customers than expected are getting errors.",
        nextStep: "Check recent changes. If errors started after an update, consider restoring the previous version.",
      }),
    };
  }
  if (diagnosis) return warning("Recent problem", diagnosis.cause, diagnosis.nextStep);
  if (failed) return warning("Update failed", "An older version may still be serving customers.", "Review the last update before trying again.");
  if (deploying) return warning(data.deployment === "queued" ? "Queued" : "Deploying", "An update is pending.", "Check the service again after the update finishes.");
  if (data.runtime === "degraded") return warning("Degraded", "Some containers are missing or unhealthy.", "Check the logs and container health checks before restarting.");
  if (latest[0]?.ok === false || (uptimePct !== null && uptimePct < budgets.uptimePct)) {
    return warning("Some checks failed", "The site was unavailable during one or more checks.", "Check the website and repeat the site check.");
  }
  if (latencyMs !== null && latencyMs > budgets.latencyMs) {
    return warning("Slow responses", "Some visitors are waiting longer than expected.", "Check for busy periods, large uploads or slow database requests.");
  }
  if (memoryPct !== null && memoryPct >= 85) return warning("Memory nearly full", "There is little memory left for more work.", "Review the memory suggestion before the next busy period.");
  if (cpuPct !== null && cpuPct >= 90) return warning("Busy processor", "The service is using most of a processor.", "Check for a spike in visitors or a large background task.");
  if (data.runtime === "checking") return warning("Starting", "The service is still warming up.", "Check again in a few minutes.");
  if (!data.runtime) return warning("Waiting for a check", "Live container status is unknown.", "Check that Docker is reachable on the server.");
  return {
    ...metrics, health: "green", status: "Working",
    cause: "The latest signs look good.", nextStep: "No action needed.",
  };
}

export function evaluateAlerts(cards: HealthCard[], budgets: Budgets, date: string, acknowledged: string[]): SlaAlert[] {
  const seen = new Set(acknowledged);
  const alerts: SlaAlert[] = [];
  for (const card of cards) {
    const add = (metric: keyof Budgets, message: string) => {
      const id = [date, card.serviceId, metric, budgets[metric]].join(":");
      alerts.push({ id, serviceId: card.serviceId, name: card.name, metric, message, acknowledged: seen.has(id) });
    };
    if (card.uptimePct !== null && card.uptimePct < budgets.uptimePct) {
      add("uptimePct", `Only ${rounded(card.uptimePct)}% of checks passed. The goal is at least ${budgets.uptimePct}%.`);
    }
    if (card.latencyMs !== null && card.latencyMs > budgets.latencyMs) {
      add("latencyMs", `Response time reached ${card.latencyMs} ms. The limit is ${budgets.latencyMs} ms.`);
    }
    if (card.errorPct !== null && card.errorPct > budgets.errorPct) {
      add("errorPct", `${rounded(card.errorPct)}% of requests failed. The limit is ${budgets.errorPct}%.`);
    }
  }
  return alerts;
}

export function dailyDigest(cards: HealthCard[], alerts: SlaAlert[], date: string): DailyDigest {
  const count = (health: HealthCard["health"]) => cards.filter((card) => card.health === health).length;
  const open = alerts.filter((alert) => !alert.acknowledged).length;
  const summary = cards.length
    ? `${count("green")} working, ${count("amber")} to review, ${count("red")} urgent. ${open} unacknowledged alerts.`
    : "No services are visible in this workspace.";
  const title = `Daily service report for ${date} (UTC)`;
  const details = [...cards].sort((a, b) => Number(b.health === "red") - Number(a.health === "red"))
    .map((card) => `- ${card.name}: ${card.status}. ${card.cause} ${card.nextStep}`);
  const changes = alerts.map((a) => `- ${a.name}: ${a.message}${a.acknowledged ? " Acknowledged." : ""}`);
  const render = (md: boolean) => [
    (md ? "# " : "") + title,
    summary,
    "Based on available checks and requests from the last 24 hours.",
    details.join("\n"),
    ...(changes.length ? [(md ? "## " : "") + "Service goals", changes.join("\n")] : []),
  ].filter(Boolean).join("\n\n");
  return { date, summary, text: render(false), markdown: render(true) };
}
