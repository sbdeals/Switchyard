import { isIP } from "node:net";

import { UserError } from "./errors.js";
import { requestDashboard, type RecoveryRequest } from "./recovery-transport.js";

// The CLI is distributed independently. These are the public fields it consumes
// from /api/dr-backups, excluding audit data and free text from the server.
const kinds = ["postgres", "redis", "volume"] as const;
const stages = ["generated", "dual-key", "verified", "cutover", "revoked"] as const;
const statuses = ["waiting", "running", "verified", "failed"] as const;
const labels = ["Backup chain", "Checksums", "Coverage", "Restore time", "Free space"] as const;

type BackupKind = typeof kinds[number];
interface Schedule {
  kind: BackupKind;
  target: string;
  cron: string;
  enabled: boolean;
  keep: number;
  status: typeof statuses[number];
}
interface Rotation {
  name: string;
  stage: typeof stages[number];
  activeVersion: number;
}
interface RestoreInput {
  kind: BackupKind;
  targetTime: string;
  availableBytes: number;
  chain: {
    id: string;
    parentId: string | null;
    type: "snapshot" | "wal" | "incremental";
    start: string;
    end: string;
    bytes: number;
    sha256: string;
    observedSha256: string;
  }[];
}
interface RestoreReport {
  dryRun: true;
  ready: boolean;
  availableBytes: number;
  requiredBytes: number;
  segments: number;
  checks: { label: typeof labels[number]; passed: boolean }[];
}

function object(value: unknown, allowed?: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (!allowed || Object.keys(value).every(key => allowed.includes(key)));
}

function integer(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(value) &&
    !value.includes("..") && !Object.hasOwn(Object.prototype, value);
}

function member<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === "string" && allowed.some(item => item === value);
}

function schedule(value: unknown): value is Schedule {
  return object(value) && member(kinds, value.kind) && identifier(value.target) &&
    typeof value.enabled === "boolean" && typeof value.cron === "string" &&
    /^[a-zA-Z0-9*,/ \t-]{1,256}$/.test(value.cron) && value.cron.trim().split(/\s+/).length === 5 &&
    integer(value.keep, 1) && value.keep <= 100 && member(statuses, value.status);
}

function rotation(value: unknown): value is Rotation {
  return object(value) && typeof value.name === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(value.name) &&
    member(stages, value.stage) && integer(value.activeVersion, 0);
}

function report(value: unknown, input: RestoreInput): value is RestoreReport {
  if (!object(value) || value.dryRun !== true || value.availableBytes !== input.availableBytes ||
      !integer(value.requiredBytes, 1) || !integer(value.segments, 1) || value.segments > input.chain.length ||
      !Array.isArray(value.checks) || value.checks.length !== labels.length) return false;
  const checks: unknown[] = value.checks;
  return labels.every(label => checks.some(c => object(c) && c.label === label && typeof c.passed === "boolean")) &&
    checks.some(c => object(c) && c.label === "Free space" && c.passed === (input.availableBytes >= Number(value.requiredBytes))) &&
    value.ready === checks.every(c => object(c) && c.passed === true);
}

// Only send manifest fields. Never forward backup contents or extra credentials
// accidentally piped into stdin. The dashboard verifies the chain and checksums.
function manifest(value: unknown): value is RestoreInput {
  const utc = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v);
  const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/i.test(v);
  const fields = ["id", "parentId", "type", "start", "end", "bytes", "sha256", "observedSha256"];
  return object(value, ["kind", "targetTime", "availableBytes", "chain"]) && member(kinds, value.kind) &&
    utc(value.targetTime) && integer(value.availableBytes, 0) && Array.isArray(value.chain) &&
    value.chain.length > 0 && value.chain.length <= 512 && value.chain.every((part: unknown) =>
      object(part, fields) && identifier(part.id) && (part.parentId === null || identifier(part.parentId)) &&
      member(["snapshot", "wal", "incremental"], part.type) && utc(part.start) && utc(part.end) &&
      integer(part.bytes, 1) && hash(part.sha256) && hash(part.observedSha256));
}

type Bytes = AsyncIterable<Uint8Array | string>;

async function readJson(stream: Bytes, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) throw new Error("Input too large.");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

function dashboardOrigin(env: NodeJS.ProcessEnv): string {
  const raw = env.SWITCHYARD_DASHBOARD_URL;
  if (raw && /^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(raw) && URL.canParse(raw)) {
    const { hostname, origin, port } = new URL(raw);
    if (port !== "0" && hostname.length <= 253 && hostname.includes(".") && !isIP(hostname) &&
        hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        !/\.(?:localhost|local|internal|home|lan|home\.arpa)$/.test(hostname) &&
        env.NODE_TLS_REJECT_UNAUTHORIZED !== "0") return origin;
  }
  throw new UserError("Set SWITCHYARD_DASHBOARD_URL to a trusted HTTPS dashboard origin, such as https://dashboard.example.com.");
}

export function recoveryClient(env: NodeJS.ProcessEnv, send: RecoveryRequest = requestDashboard) {
  const origin = dashboardOrigin(env);
  const token = env.SWITCHYARD_SESSION_COOKIE;
  if (!token || !/^[A-Za-z0-9_-]{40,8192}$/.test(token)) {
    throw new UserError("Set SWITCHYARD_SESSION_COOKIE to the sealed value of your switchyard_session cookie.");
  }
  const cookie = `switchyard_session=${token}`;
  const invalid = () => new UserError("The dashboard returned an invalid recovery response.");

  async function request(input?: RestoreInput): Promise<unknown> {
    let response: Awaited<ReturnType<RecoveryRequest>>;
    try {
      response = await send(`${origin}/api/dr-backups${input ? "/pitr" : ""}`, {
        method: input ? "POST" : "GET",
        headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
        body: input ? JSON.stringify(input) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new UserError("Cannot reach the dashboard. Check the HTTPS dashboard origin and connection.");
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel?.().catch(() => {});
      if (response.status === 401) throw new UserError("Sign in again and refresh SWITCHYARD_SESSION_COOKIE.");
      if (response.status === 403) throw new UserError("Recovery requires dashboard owner or admin access.");
      if (response.status === 400 && input) throw new UserError("The dashboard rejected the restore manifest.");
      throw new UserError(`Dashboard recovery request failed (HTTP ${response.status}).`);
    }
    try {
      const result = await readJson(response.body, 1024 * 1024);
      if (JSON.stringify(result).includes(token!)) throw invalid();
      if (object(result) && "auditIntact" in result && result.auditIntact !== true) throw invalid();
      return result;
    } catch {
      throw invalid();
    }
  }

  return {
    async schedules(): Promise<Schedule[]> {
      const data = await request();
      if (!object(data) || !Array.isArray(data.schedules) || !data.schedules.every(schedule)) throw invalid();
      return data.schedules;
    },
    async rotations(): Promise<Rotation[]> {
      const data = await request();
      if (!object(data) || !Array.isArray(data.rotations) || !data.rotations.every(rotation)) throw invalid();
      return data.rotations;
    },
    async dryRun(stream: Bytes): Promise<RestoreReport> {
      let input: unknown;
      try {
        input = await readJson(stream, 128 * 1024);
        if (!manifest(input)) throw new Error();
      } catch {
        throw new UserError("Pipe a valid JSON restore manifest (up to 128 KiB) with kind, targetTime, availableBytes and chain.");
      }
      const data = await request(input);
      if (!report(data, input)) throw invalid();
      return data;
    },
  };
}
