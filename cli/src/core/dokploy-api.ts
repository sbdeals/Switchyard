import { UserError } from "./errors.js";
import { sleep } from "./util.js";
import { configPath } from "./config.js";
import { clearSession, readSession, writeSession, type DokploySession } from "./dokploy-session.js";

/**
 * Minimal Dokploy client shared by the installer and deployment commands.
 * Requests require an Origin header (CSRF) — same as the dashboard's BFF
 * client in dashboard/src/lib/dokploy.ts.
 */

function headers(base: string): Record<string, string> {
  return { "Content-Type": "application/json", Origin: new URL(base).origin };
}

/** Messages in this class never include response bodies, credentials, or cookies. */
export class DokployAuthError extends UserError {
  constructor(message: string, public readonly reason: "invalid" | "rate-limit" | "unreachable" | "session") {
    super(message);
  }
}

class DokployHttpError extends UserError {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

function retryAfterSeconds(value: string | null): number {
  if (value && /^\d+(?:\.\d+)?$/.test(value.trim())) return Math.ceil(Number(value));
  if (value) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  return 60;
}

function rateLimitError(res: Response, signIn: boolean): DokployAuthError {
  return new DokployAuthError(
    `Dokploy is rate limiting ${signIn ? "sign-ins" : "requests"}; retry in ${retryAfterSeconds(res.headers.get("retry-after"))} s`,
    "rate-limit",
  );
}

async function signInSession(base: string, email: string, password: string): Promise<DokploySession> {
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
  if (res.status === 429) throw rateLimitError(res, true);
  if (res.status === 401 || res.status === 403) {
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
    if (maxAge !== undefined) expires = Date.now() + maxAge * 1000;
    if (expires !== undefined && expires <= Date.now()) continue;
    cookies.push(pair.trim());
    if (expires !== undefined) expiries.push(expires);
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
  const base = options.base.replace(/\/+$/, "");
  const path = options.configPath ?? configPath();
  let session = readSession(path, base, options.email);
  let renewalFailure: unknown;
  const renew = async (): Promise<DokploySession> => {
    if (renewalFailure) throw renewalFailure;
    if (!options.email || !options.password) {
      throw new DokployAuthError("Not logged in: no Dokploy credentials in the CLI config. Configure adminEmail and adminPassword with `switchyard config set`.", "invalid");
    }
    try {
      const value = await signInSession(base, options.email, options.password);
      writeSession(path, value);
      session = value;
      return value;
    } catch (error) {
      // A polling caller must not hammer sign-in after a failed refresh.
      renewalFailure = error;
      throw error;
    }
  };
  if (!session) await renew();

  const authenticated = async <T>(operation: (cookie: string) => Promise<T>): Promise<T> => {
    if (!session || session.expiresAt <= Date.now()) await renew();
    try {
      return await operation(session!.cookie);
    } catch (error) {
      if (!(error instanceof DokployHttpError) || error.status !== 401) throw error;
      clearSession(path);
      session = undefined;
      await renew();
      try {
        return await operation(session!.cookie);
      } catch (retryError) {
        if (retryError instanceof DokployHttpError && retryError.status === 401) {
          clearSession(path);
          session = undefined;
          renewalFailure = new DokployAuthError("Not logged in: Dokploy rejected the renewed session (401). Check the Dokploy authentication configuration.", "session");
          throw renewalFailure;
        }
        throw retryError;
      }
    }
  };
  return {
    request: <T>(path: string, init = {}) => authenticated((cookie) => apiRequest<T>(base, cookie, path, init)),
    upload: (applicationId, archive) => authenticated((cookie) => uploadApplication(base, cookie, applicationId, archive)),
  };
}

export async function httpReady(base: string): Promise<boolean> {
  try {
    const res = await fetch(base, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  }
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

export type SignInResult = "ok" | "invalid" | "unreachable";

export async function signInProbe(base: string, email: string, password: string, configFilePath?: string): Promise<SignInResult> {
  try {
    const client = await connectDokployClient({ base, email, password, configPath: configFilePath });
    await client.request("project.all");
    return "ok";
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
    return (await signInSession(base, email, password)).cookie;
  } catch (error) {
    if (error instanceof DokployAuthError && error.reason !== "rate-limit") return null;
    throw error;
  }
}

/** Authenticated JSON request against Dokploy's REST-mapped API procedures. */
export async function apiRequest<T = unknown>(
  base: string,
  cookie: string,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<T> {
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
  if (res.status === 429) throw rateLimitError(res, false);
  if (res.status >= 500) {
    throw new DokployAuthError(`Dokploy is unavailable at ${base} (HTTP ${res.status}). Check that the platform is running.`, "unreachable");
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new DokployHttpError(`Dokploy ${path} failed (${res.status}): ${body}`, res.status);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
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
  if (res.status === 413) {
    throw new UserError("Upload too large for Dokploy or its proxy. Exclude more files with .gitignore or .dockerignore and retry.");
  }
  if (res.status === 401) {
    throw new DokployHttpError("Not logged in to Dokploy (401). Run `switchyard up` to sign in again.", 401);
  }
  if (res.status === 403) {
    throw new UserError("Dokploy denied permission to deploy this application (403).");
  }
  if (res.status === 429) throw rateLimitError(res, false);
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new UserError(`Dokploy upload failed (${res.status}): ${body}`);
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
  try {
    const res = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: headers(base),
      body: JSON.stringify({ name, email, password }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) return { status: "created" };
    const body = (await res.text()).slice(0, 300);
    return { status: "rejected", message: `${res.status}: ${body}` };
  } catch (e) {
    return { status: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}
