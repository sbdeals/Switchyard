import { UserError } from "./errors.js";
import type { Application } from "./link.js";
import { generatePassword, isStrongPassword, sleep } from "./util.js";
import { configPath, normalizeDokployUrl, saveConfig, type SwitchyardConfig } from "./config.js";
import { clearSession, readSession, writeSession, withSessionLock, type DokploySession } from "./dokploy-session.js";

/**
 * Minimal Dokploy client shared by the installer and deployment commands.
 * Requests require an Origin header (CSRF) — same as the dashboard's BFF
 * client in dashboard/src/lib/dokploy.ts.
 */

function endpoint(raw: string): string {
  const base = normalizeDokployUrl(raw);
  if (!base) throw new UserError("A Dokploy endpoint URL is required.");
  return base;
}

function headers(base: string): Record<string, string> {
  return { "Content-Type": "application/json", Origin: new URL(base).origin };
}

/** Messages in this class never include response bodies, credentials, or cookies. */
export class DokployAuthError extends UserError {
  constructor(message: string, public readonly reason: "invalid" | "rate-limit" | "unreachable" | "session" | "two-factor", public readonly retryAfterSeconds?: number) {
    super(message);
  }
}

export class DokployHttpError extends UserError {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

function proxyRetryAfterSeconds(value: string): number {
  if (value && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const seconds = Math.ceil(Number(value));
    return Number.isSafeInteger(seconds) ? seconds : 60;
  }
  if (value && /[a-z]/i.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  return 60;
}

function retryAfterSeconds(headers: Headers, grace = 0): number {
  const header = headers.get("x-retry-after")?.trim();
  const proxy = headers.get("retry-after");
  if (header === undefined && proxy !== null) return proxyRetryAfterSeconds(proxy) + grace;
  // Dokploy reports seconds. Bound the whole delay, including the sign-in
  // grace period, and fall back to its ten-second window on invalid input.
  const seconds = header ? Number(header) : NaN;
  return Math.min(30, Math.max(1, (Number.isFinite(seconds) ? Math.ceil(seconds) : 10) + grace));
}

function rateLimitError(res: Response, action: "sign-ins" | "requests" | "registrations"): DokployAuthError {
  const seconds = retryAfterSeconds(res.headers);
  return new DokployAuthError(
    `Dokploy is rate limiting ${action}; retry in ${seconds} s`,
    "rate-limit", seconds,
  );
}

async function signInSession(base: string, email: string, password: string, patient = true): Promise<DokploySession> {
  let res: Response;
  try {
    res = await fetch(`${base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: headers(base),
      body: JSON.stringify({ email, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new DokployAuthError(`Cannot reach Dokploy at ${base}. Check that the platform is running (\`switchyard up\`).`, "unreachable");
  }
  void res.body?.cancel().catch(() => {});
  if (res.status === 429) {
    const limit = rateLimitError(res, "sign-ins");
    if (!patient || (limit.retryAfterSeconds ?? 60) > 15) throw limit;
    // `up` and the new dashboard already need two.
    const delay = retryAfterSeconds(res.headers, 1);
    console.error(`Dokploy allows three sign-ins in ten seconds. Trying again in ${delay} s.`);
    await sleep(delay * 1000);
    return signInSession(base, email, password, false);
  }
  if ([400, 401, 403].includes(res.status)) { // 400: not an email address, says Dokploy.
    throw new DokployAuthError("Not logged in: Dokploy rejected the configured credentials. Check the admin email and password in your CLI config.", "invalid");
  }
  if (!res.ok) {
    throw new DokployAuthError(`Dokploy sign-in is unavailable at ${base} (HTTP ${res.status}). Check that the platform is running.`, "unreachable");
  }

  // Undici may fold Set-Cookie headers; Expires dates contain commas too.
  const values = (res.headers.get("set-cookie") ?? "").split(/,(?=\s*[^\s=;,]+=)/);
  const cookies: string[] = [];
  const expiries: number[] = [];
  for (const value of values) {
    const [pair = "", ...attributes] = value.split(";");
    if (!/^[^=\s;,]+=[^;\r\n]+$/.test(pair.trim())) continue;
    let expires: number | undefined;
    let maxAge: number | undefined;
    for (const attribute of attributes) {
      const index = attribute.indexOf("=");
      const name = attribute.slice(0, index).trim().toLowerCase();
      const contents = attribute.slice(index + 1).trim();
      if (name === "max-age" && /^-?\d+$/.test(contents)) maxAge = Number(contents);
      if (name === "expires" && Number.isFinite(Date.parse(contents))) expires = Date.parse(contents);
    }
    if (maxAge !== undefined) expires = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + maxAge * 1000);
    if (expires !== undefined && expires <= Date.now()) continue;
    cookies.push(pair.trim());
    if (expires !== undefined) expiries.push(expires);
  }
  if (cookies.some((cookie) => /^[^=]*two_factor=/.test(cookie))) {
    throw new DokployAuthError("Dokploy requires two-step sign-in. Complete sign-in in the Switchyard dashboard.", "two-factor");
  }
  if (cookies.length === 0) {
    throw new DokployAuthError("Dokploy sign-in did not return a usable session cookie. Check the Dokploy authentication configuration.", "session");
  }
  return {
    schemaVersion: 1,
    base,
    email,
    cookie: cookies.join("; "),
    // Cookies with no lifetime get a conservative local cache expiry.
    expiresAt: expiries.length ? Math.min(...expiries) : Date.now() + 60 * 60_000,
  };
}

export interface DokployClientOptions {
  base: string;
  email: string;
  password: string;
  configPath?: string;
}

export interface DokployClient {
  request<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T>;
  upload(applicationId: string, archive: Uint8Array): Promise<void>;
}

/** Reuse the owner-only on-disk session across processes; retry once on 401 only. */
export async function connectDokployClient(options: DokployClientOptions): Promise<DokployClient> {
  const base = endpoint(options.base);
  const path = options.configPath ?? configPath();
  let session = readSession(path, base, options.email);
  let renewalFailure: unknown;

  const renew = (rejected?: DokploySession): Promise<DokploySession> =>
    withSessionLock(path, async (writable) => {
      if (renewalFailure) throw renewalFailure;
      // A different request/process may already have refreshed this cookie.
      const cached = writable ? readSession(path, base, options.email) : session;
      if (cached && cached.expiresAt > Date.now() && cached.cookie !== rejected?.cookie) {
        session = cached;
        return cached;
      }
      if (writable && cached) clearSession(path);
      session = undefined;
      try {
        if (!options.email || !options.password) {
          throw new DokployAuthError("Not logged in: no Dokploy credentials in the CLI config. Configure adminEmail and adminPassword with `switchyard config set`.", "invalid");
        }
        const value = await signInSession(base, options.email, options.password);
        if (writable) writeSession(path, value);
        session = value;
        return value;
      } catch (error) {
        // A polling caller must not hammer sign-in after a failed refresh.
        renewalFailure = error;
        throw error;
      }
    });
  if (!session) await renew();

  const authenticated = async <T>(operation: (cookie: string) => Promise<T>): Promise<T> => {
    const first = session && session.expiresAt > Date.now() ? session : await renew();
    try {
      return await operation(first.cookie);
    } catch (error) {
      if (!(error instanceof DokployHttpError) || error.status !== 401) throw error;
    }
    const retry = await renew(first);
    try {
      return await operation(retry.cookie);
    } catch (error) {
      if (!(error instanceof DokployHttpError) || error.status !== 401) throw error;
      const rejected = new DokployAuthError("Not logged in: Dokploy rejected the renewed session (401). Check the Dokploy authentication configuration.", "session");
      await withSessionLock(path, async (writable) => {
        if (writable && readSession(path, base, options.email)?.cookie === retry.cookie) clearSession(path);
        if (session?.cookie === retry.cookie) {
          session = undefined;
          renewalFailure = rejected;
        }
      });
      throw rejected;
    }
  };
  return {
    request: <T>(path: string, init = {}) => authenticated((cookie) => apiRequest<T>(base, cookie, path, init)),
    upload: (applicationId, archive) => authenticated((cookie) => uploadApplication(base, cookie, applicationId, archive)),
  };
}

/** What Dokploy tells everybody, or undefined if nothing or something else answers. */
async function publicSetting(base: string, name: string): Promise<unknown> {
  try {
    const res = await fetch(`${base}/api/trpc/settings.${name}`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    const body = await res.json() as { result?: { data?: { json?: unknown } } } | null;
    return res.ok ? body?.result?.data?.json : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Dokploy answers here, and not another program that uses the port. */
export async function httpReady(base: string): Promise<boolean> {
  const health = await publicSetting(base, "health") as { status?: unknown } | null | undefined;
  return typeof health?.status === "string"; // "ok", or "not_cloud" in older versions.
}

/** Whether this Dokploy has no account yet. If it doesn't say, assume that it has one. */
export async function hasNoAdmin(base: string): Promise<boolean> {
  return (await publicSetting(base, "isAdminPresent")) === false;
}

/** Poll until Dokploy serves HTTP (mirrors scripts/lib.sh:wait_dokploy_http). */
export async function waitHttpReady(
  base: string,
  timeoutMs: number,
  onTick?: (elapsedMs: number) => void,
): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (await httpReady(base)) return true;
    const elapsed = Date.now() - start;
    if (elapsed >= timeoutMs) return false;
    onTick?.(elapsed);
    await sleep(3000);
  }
}

export type SignInResult = "ok" | "invalid" | "unreachable" | "two-factor";

export async function signInProbe(base: string, email: string, password: string, configFilePath?: string): Promise<SignInResult> {
  try {
    // The installer passes this password to the dashboard. A live bearer
    // session cannot prove that the configured password still works.
    base = endpoint(base);
    const path = configFilePath ?? configPath();
    return await withSessionLock(path, async (writable): Promise<SignInResult> => {
      try {
        const session = await signInSession(base, email, password);
        if (writable) writeSession(path, session);
        return "ok";
      } catch (error) {
        // The password was accepted. A challenge isn't a session or permission to run commands.
        if (!(error instanceof DokployAuthError) || error.reason !== "two-factor") throw error;
        if (writable) clearSession(path);
        return "two-factor";
      }
    });
  } catch (error) {
    if (error instanceof DokployAuthError && error.reason === "invalid") return "invalid";
    if (error instanceof DokployAuthError && error.reason === "unreachable") return "unreachable";
    throw error;
  }
}

/**
 * Sign in and return the session cookie header value ("name=value; ..."), or
 * null when credentials are rejected or Dokploy is unreachable. New callers
 * should use connectDokployClient so sessions are persisted and refreshed.
 */
export async function signInCookie(
  base: string,
  email: string,
  password: string,
): Promise<string | null> {
  try {
    return (await signInSession(endpoint(base), email, password)).cookie;
  } catch (error) {
    if (error instanceof DokployAuthError && error.reason !== "rate-limit") return null;
    throw error;
  }
}

/** Log tails are line-limited by Dokploy; a single build line can still be huge. */
async function readLogResponse(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new UserError("Dokploy build log tail exceeds 8 MiB.");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

export class DokployAccessError extends UserError {
  constructor(readonly status: 401 | 403) {
    super(status === 401
      ? "Not logged in: the Dokploy session expired. Sign in again with `switchyard up`."
      : "Dokploy denied permission for this request (403).");
  }
}

/** Authenticated JSON request against Dokploy's REST-mapped API procedures. */
export async function apiRequest<T = unknown>(
  base: string,
  cookie: string,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<T> {
  base = endpoint(base);
  let res: Response;
  try {
    res = await fetch(`${base}/api/${path}`, {
      method: init.method ?? "GET",
      headers: { ...headers(base), Cookie: cookie },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new DokployAuthError(`Cannot reach Dokploy at ${base}. Check that the platform is running (\`switchyard up\`).`, "unreachable");
  }
  const procedure = path.split("?")[0];
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    if (res.status === 429) throw rateLimitError(res, "requests");
    if (res.status >= 500 && !(procedure === "deployment.readLogs" && res.status === 501)) {
      throw new DokployAuthError(`Dokploy is unavailable at ${base} (HTTP ${res.status}). Check that the platform is running.`, "unreachable");
    }
    throw new DokployHttpError(`Dokploy ${procedure} failed (HTTP ${res.status}).`, res.status);
  }
  try {
    const text = procedure === "deployment.readLogs" ? await readLogResponse(res) : await res.text();
    return (text ? JSON.parse(text) : null) as T;
  } catch (error) {
    if (error instanceof UserError) throw error;
    // JSON.parse and transport exceptions can include upstream response data.
    throw new UserError(`Could not read the Dokploy ${procedure} response.`);
  }
}

/** A missing field on a partial response cannot safely stand in for an empty env. */
export function applicationEnv(application: Application): string {
  if (typeof application.env !== "string" && application.env !== null) {
    throw new UserError("Dokploy did not return the application's environment.");
  }
  return application.env ?? "";
}

/** saveEnvironment enforces envVars:write and also requires the current build fields. */
export function environmentPayload(applicationId: string, application: Application, env: string) {
  const { buildArgs, buildSecrets, createEnvFile } = application;
  if ((typeof buildArgs !== "string" && buildArgs !== null) ||
      (typeof buildSecrets !== "string" && buildSecrets !== null) ||
      (typeof createEnvFile !== "boolean" && createEnvFile !== null)) {
    throw new UserError("Dokploy did not return the application's build environment settings.");
  }
  return { applicationId, env, buildArgs: buildArgs ?? "", buildSecrets: buildSecrets ?? "", createEnvFile: createEnvFile ?? false };
}

/**
 * Dokploy v0.30.10 expects a ZIP in multipart form data. dropDeployment sets
 * sourceType to "drop" and queues a deploy itself; do not call deploy again.
 */
export async function uploadApplication(
  base: string,
  cookie: string,
  applicationId: string,
  archive: Uint8Array,
): Promise<void> {
  base = endpoint(base);
  const form = new FormData();
  form.set("applicationId", applicationId);
  form.set("zip", new Blob([new Uint8Array(archive)], { type: "application/zip" }), "source.zip");
  form.set("dropBuildPath", "");

  let res: Response;
  try {
    res = await fetch(`${base}/api/application.dropDeployment`, {
      method: "POST",
      // fetch supplies Content-Type together with the multipart boundary.
      headers: { Origin: new URL(base).origin, Cookie: cookie },
      body: form,
      redirect: "manual",
      signal: AbortSignal.timeout(120000),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new UserError("Upload timed out. Check the dashboard before retrying; Dokploy may have accepted the deployment.");
    }
    throw new UserError(`Cannot upload to Dokploy at ${base}. Check that the platform is running (\`switchyard up\`).`);
  }
  void res.body?.cancel().catch(() => {});
  if (res.status === 413) {
    throw new UserError("Upload too large for Dokploy or its proxy. Exclude more files with .gitignore or .dockerignore and retry.");
  }
  if (res.status === 401) {
    throw new DokployHttpError("Not logged in to Dokploy (401). Run `switchyard up` to sign in again.", 401);
  }
  if (res.status === 403) {
    throw new UserError("Dokploy denied permission to deploy this application (403).");
  }
  if (res.status === 429) throw rateLimitError(res, "requests");
  if (!res.ok) {
    throw new UserError(`Dokploy upload failed (HTTP ${res.status}). Check the deployment in the dashboard before retrying.`);
  }
}

export type SignUpResult =
  | { status: "created" }
  | { status: "rejected"; message: string }
  | { status: "unreachable"; message: string };

/**
 * Register the first admin — the call documented (and hand-tested) in
 * docs/getting-started.md: POST /api/auth/sign-up/email {name,email,password}.
 * Dokploy rejects it once an admin exists / registration is closed.
 */
export async function signUp(
  base: string,
  name: string,
  email: string,
  password: string,
): Promise<SignUpResult> {
  base = endpoint(base);
  try {
    const res = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: headers(base),
      body: JSON.stringify({ name, email, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(120_000), // Dokploy looks up its address first. That takes 80 s where outside DNS is blocked.
    });
    void res.body?.cancel().catch(() => {});
    if (res.ok) return { status: "created" };
    if (res.status === 429) throw rateLimitError(res, "registrations");
    if (res.status >= 500 || res.status < 400) return { status: "unreachable", message: `Registration endpoint returned HTTP ${res.status}.` };
    return { status: "rejected", message: `HTTP ${res.status}` };
  } catch (e) {
    if (e instanceof DokployAuthError) throw e;
    return { status: "unreachable", message: "Could not reach the Dokploy registration endpoint." };
  }
}

/**
 * Switchyard 0.2.0 generated passwords that Dokploy refuses for a new account
 * since 0.31.5, which left installs without an admin. Those get a new password.
 * With an account, the stored one can be the only copy of one that works.
 */
export async function replaceWeakPassword(cfg: SwitchyardConfig, base: string, path?: string): Promise<boolean> {
  if (isStrongPassword(cfg.adminPassword) || !(await hasNoAdmin(base))) return false;
  cfg.adminPassword = generatePassword();
  if (path) saveConfig(cfg, path); // Keep first-install credentials if the registration response is lost.
  return true;
}
