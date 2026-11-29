import "server-only";

import { request, requireServiceOwnership, updateDomain, type AppDomain } from "./dokploy";
import { readRecentLogs, readServiceListeningPorts } from "./docker";
import { diagnoseListeningPorts, diagnoseRuntimePort, type ApplicationPortDiagnosis } from "./runtime-port-diagnosis";

interface ApplicationPortState {
  applicationId: string;
  appName: string;
  applicationStatus: string;
  serverId?: string | null;
  domains?: DomainState[];
}

type DomainState = Pick<AppDomain, "domainId" | "host"> & Partial<Omit<AppDomain, "domainId" | "host">>;

export class PortDiagnosisError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value);
}

async function readState(applicationId: string): Promise<{
  domains: DomainState[];
  diagnoses: ApplicationPortDiagnosis[];
}> {
  if (!validId(applicationId)) throw new PortDiagnosisError("Invalid application ID.", 400);
  // This must precede metadata, Docker and log access on every request.
  await requireServiceOwnership("application", applicationId);
  const app = await request<ApplicationPortState>(
    `application.one?applicationId=${encodeURIComponent(applicationId)}`,
  );
  if (app.applicationId !== applicationId) throw new PortDiagnosisError("Application unavailable.", 404);
  const domains = app.domains ?? [];
  // The local Docker socket cannot diagnose a remote Dokploy server. Running
  // tasks are selected by readRecentLogs; stopped/deployment-history logs are
  // never used, even if Dokploy still labels the last deploy successful.
  if (app.applicationStatus !== "done" || app.serverId || !app.appName || domains.length === 0) {
    return { domains, diagnoses: [] };
  }
  const allowed = new Set([app.appName]);
  const sockets = await readServiceListeningPorts(app.appName, allowed);
  // An available snapshot takes precedence over logs, which can describe a
  // process that exited earlier in the lifetime of this same container.
  const lines = sockets === null ? await readRecentLogs(app.appName, 300, allowed) : [];
  const log = lines.map((line) => line.text).join("\n");
  const diagnoses = domains.flatMap((domain) => {
    if (!validId(domain.domainId) || typeof domain.port !== "number") return [];
    const mismatch = sockets === null
      ? diagnoseRuntimePort(log, domain.port)
      : diagnoseListeningPorts(sockets, domain.port);
    return mismatch ? [{ ...mismatch, domainId: domain.domainId }] : [];
  });
  return { domains, diagnoses };
}

/** Expose only validated ports and owned domain IDs, never raw runtime logs. */
export async function readApplicationPortDiagnosis(applicationId: string): Promise<ApplicationPortDiagnosis[]> {
  return (await readState(applicationId)).diagnoses;
}

/** Re-resolve the current hint and stored domain settings before applying it. */
export async function applyDetectedApplicationPort(applicationId: string, domainId: string, port: number): Promise<void> {
  if (!validId(domainId) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PortDiagnosisError("Invalid domain or container port.", 400);
  }
  const { domains, diagnoses } = await readState(applicationId);
  const diagnosis = diagnoses.find((item) => item.domainId === domainId && item.listeningPort === port);
  const domain = domains.find((item) => item.domainId === domainId);
  if (!diagnosis || !domain) {
    throw new PortDiagnosisError("The port hint has changed. Refresh the diagnosis and try again.", 409);
  }
  await updateDomain(domainId, {
    host: domain.host,
    port,
    https: domain.https === true,
    certificateType: domain.certificateType ?? "none",
    path: domain.path ?? "/",
  });
}
