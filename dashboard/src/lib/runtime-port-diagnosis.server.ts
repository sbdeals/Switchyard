import "server-only";

import { request, requireServiceOwnership, updateDomain, type AppDomain } from "./dokploy";
import { readServicePortEvidence } from "./docker";
import { readContainerLogTail } from "./project-logs";
import { diagnoseListeningPorts, diagnoseRuntimePort, type ApplicationPortDiagnosis } from "./runtime-port-diagnosis";

interface ApplicationPortState {
  applicationId: string;
  appName: string;
  applicationStatus: string;
  serverId?: string | null;
  domains?: (Pick<AppDomain, "domainId" | "port"> & { enabled?: boolean | null })[];
}

export class PortDiagnosisError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value);
}

/** Expose only validated ports and owned domain IDs, never raw runtime logs. */
export async function readApplicationPortDiagnosis(applicationId: string): Promise<ApplicationPortDiagnosis[]> {
  if (!validId(applicationId)) throw new PortDiagnosisError("Invalid application ID.", 400);
  // This must precede metadata, Docker and log access on every request.
  await requireServiceOwnership("application", applicationId);
  const app = await request<ApplicationPortState>(
    `application.one?applicationId=${encodeURIComponent(applicationId)}`,
  );
  if (app.applicationId !== applicationId) throw new PortDiagnosisError("Application unavailable.", 404);
  const domains = (app.domains ?? []).filter((domain) => domain.enabled !== false);
  // The local Docker socket cannot diagnose a remote Dokploy server. Running
  // tasks are selected by exact Swarm ownership for both sockets and logs.
  if (app.applicationStatus !== "done" || app.serverId || !app.appName || domains.length === 0) {
    return [];
  }
  const allowed = new Set([app.appName]);
  const evidence = await readServicePortEvidence(app.appName, allowed, readContainerLogTail);
  if (!evidence) return [];
  const log = "logs" in evidence ? evidence.logs.join("\n") : "";
  return domains.flatMap((domain) => {
    if (!validId(domain.domainId) || typeof domain.port !== "number") return [];
    const mismatch = "sockets" in evidence
      ? diagnoseListeningPorts(evidence.sockets, domain.port)
      : diagnoseRuntimePort(log, domain.port);
    return mismatch ? [{ ...mismatch, domainId: domain.domainId }] : [];
  });
}

/** Re-resolve the current hint and stored domain settings before applying it. */
export async function applyDetectedApplicationPort(applicationId: string, domainId: string, port: number, expectedPort: number): Promise<void> {
  if (!validId(domainId) || ![port, expectedPort].every((value) => Number.isInteger(value) && value >= 1 && value <= 65535)) {
    throw new PortDiagnosisError("Invalid domain or container port.", 400);
  }
  const diagnoses = await readApplicationPortDiagnosis(applicationId);
  if (!diagnoses.some((item) => item.domainId === domainId && item.listeningPort === port && item.routedPort === expectedPort)) {
    throw new PortDiagnosisError("The port hint has changed. Refresh the diagnosis and try again.", 409);
  }
  await updateDomain(domainId, {
    applicationId,
    expectedPort,
    port,
  });
}
