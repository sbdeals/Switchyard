import { UserError } from "./errors.js";
import type { Application } from "./link.js";
import { saveConfig, type SwitchyardConfig } from "./config.js";
import { generatePassword, isStrongPassword, sleep } from "./util.js";

/**
 * Minimal Dokploy client shared by the installer and deployment commands.
 * Requests require an Origin header (CSRF) — same as the dashboard's BFF
 * client in dashboard/src/lib/dokploy.ts.
 */

function headers(base: string): Record<string, string> {
  return { "Content-Type": "application/json", Origin: base };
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

/** Dokploy allows three sign-ins in ten seconds, for all people together. After more, wait once. */
async function postSignIn(base: string, email: string, password: string, patient = true): Promise<Response> {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: headers(base),
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(15000),
  });
  const seconds = Number(res.headers.get("x-retry-after") ?? 10);
  if (res.status !== 429 || !patient || !(seconds <= 15)) return res;
  await sleep((seconds + 1) * 1000);
  return postSignIn(base, email, password, false);
}

export async function signInProbe(base: string, email: string, password: string): Promise<SignInResult> {
  try {
    const res = await postSignIn(base, email, password);
    return res.ok ? "ok" : "invalid";
  } catch {
    return "unreachable";
  }
}

/**
 * Sign in and return the session cookie header value ("name=value; ..."), or
 * null when the credentials are rejected or Dokploy is unreachable. Undici
 * folds multiple Set-Cookie headers into one comma-joined string; split on
 * commas that start a new cookie-pair (Expires dates also contain commas).
 */
export async function signInCookie(
  base: string,
  email: string,
  password: string,
): Promise<string | null> {
  try {
    const res = await postSignIn(base, email, password);
    if (!res.ok) return null;
    const setCookie = res.headers.get("set-cookie");
    if (!setCookie) return null;
    return setCookie
      .split(/,(?=\s*[^\s=;,]+=)/)
      .map((c) => (c.split(";")[0] ?? "").trim())
      .filter(Boolean)
      .join("; ");
  } catch {
    return null;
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
  const res = await fetch(`${base}/api/${path}`, {
    method: init.method ?? "GET",
    headers: { ...headers(base), Cookie: cookie },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new DokployAccessError(res.status);
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new Error(`Dokploy ${path} failed (${res.status}): ${body}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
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
  const form = new FormData();
  form.set("applicationId", applicationId);
  form.set("zip", new Blob([new Uint8Array(archive)], { type: "application/zip" }), "source.zip");
  form.set("dropBuildPath", "");

  let res: Response;
  try {
    res = await fetch(`${base}/api/application.dropDeployment`, {
      method: "POST",
      // fetch supplies Content-Type together with the multipart boundary.
      headers: { Origin: base, Cookie: cookie },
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
    throw new UserError("Not logged in to Dokploy (401). Run `switchyard up` to sign in again.");
  }
  if (res.status === 403) {
    throw new UserError("Dokploy denied permission to deploy this application (403).");
  }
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
      signal: AbortSignal.timeout(120_000), // Dokploy looks up its address first. That takes 80 s where outside DNS is blocked.
    });
    if (res.ok) return { status: "created" };
    const body = (await res.text()).slice(0, 300);
    return { status: "rejected", message: `${res.status}: ${body}` };
  } catch (e) {
    return { status: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

/** Whether this Dokploy has no account yet. If it doesn't say, assume that it has one. */
export async function hasNoAdmin(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/api/trpc/settings.isAdminPresent`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    const body = await res.json() as { result?: { data?: { json?: unknown } } } | null;
    return res.ok && body?.result?.data?.json === false;
  } catch {
    return false;
  }
}

/**
 * Switchyard 0.2.0 generated passwords that Dokploy refuses for a new account
 * since 0.31.5, which left installs without an admin. Those get a new password.
 * With an account, the stored one can be the only copy of one that works.
 */
export async function replaceWeakPassword(cfg: SwitchyardConfig, base: string, path: string): Promise<boolean> {
  if (isStrongPassword(cfg.adminPassword) || !(await hasNoAdmin(base))) return false;
  cfg.adminPassword = generatePassword();
  saveConfig(cfg, path); // Before it's used: the account can exist even if Dokploy's answer gets lost.
  return true;
}
