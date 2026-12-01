export interface RuntimePortMismatch {
  listeningPort: number;
  routedPort: number;
  /** Absent for log-only hints; socket evidence reflects the live container. */
  evidence?: "sockets";
}

export interface ApplicationPortDiagnosis extends RuntimePortMismatch {
  domainId: string;
}

const LOCAL_ADDRESS = String.raw`(?:localhost|0\.0\.0\.0|127\.0\.0\.1|\[::\]|\[::1\])`;
const URL_LISTENER = new RegExp(
  String.raw`\b(?:listening\s+(?:on|at)|(?:uvicorn|server|app(?:lication)?)\s+running\s+on|ready\s+(?:on|at))\s+https?://${LOCAL_ADDRESS}:(\d{1,5})(?=[/\s?#);,\]]|$)`,
  "ig",
);
const PORT_LISTENER = new RegExp(
  String.raw`\blistening\s+(?:on|at)\s+(?:port\s+|${LOCAL_ADDRESS}:|:)?(\d{1,5})(?=[\s!);,\]]|\.(?=\s|$)|$)`,
  "ig",
);

/** A conservative hint from current runtime logs, never a socket health claim. */
export function diagnoseRuntimePort(log: string, routedPort: number): RuntimePortMismatch | null {
  if (!Number.isInteger(routedPort) || routedPort < 1 || routedPort > 65535) return null;
  const ports = new Set<number>();
  const clean = log.slice(-65_536)
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "");
  for (const line of clean.split(/\r?\n/).slice(-300)) {
    // Inspector ports and failed/negative startup messages are not app listeners.
    if (/\b(?:debugger|inspector|failed|unable|error)\b|\b(?:not|never)\s+listening\b/i.test(line)) continue;
    for (const pattern of [URL_LISTENER, PORT_LISTENER]) {
      for (const match of line.matchAll(pattern)) {
        const port = Number(match[1]);
        if (port >= 1 && port <= 65535) ports.add(port);
      }
    }
  }
  // Any evidence of the routed port suppresses the hint. Multiple other ports
  // are ambiguous (e.g. HTTP and a metrics server), so do not guess a fix.
  if (ports.has(routedPort) || ports.size !== 1) return null;
  return { listeningPort: [...ports][0], routedPort };
}

/** Prefer actual current sockets over stale startup logs, including loopback. */
export function diagnoseListeningPorts(
  sockets: { listeningPorts: readonly number[]; reachablePorts: readonly number[] },
  routedPort: number,
): RuntimePortMismatch | null {
  const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!validPort(routedPort) || sockets.listeningPorts.includes(routedPort)) return null;
  const candidates = [...new Set(sockets.reachablePorts)].filter(validPort);
  if (candidates.length !== 1 || !sockets.listeningPorts.includes(candidates[0])) return null;
  return { listeningPort: candidates[0], routedPort, evidence: "sockets" };
}
