/**
 * The owner's ChatGPT plan as a brain. They sign in on OpenAI's own page with
 * a code, so nobody types a password here. OpenAI lets each renewal of a
 * sign-in happen once, with the paper of the last one: only one renews at a
 * time, and the new paper is put away before anything is done with it.
 */
import "server-only";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { dropSecret, putSecret, takeSecret } from "../core/vault";
import { keyName, type Upstream } from "./brain";
import { knownModel, whyNot, type CloudModel, type Why } from "./clouds";
import { clockTime } from "./state";
import type { SignIn } from "./types";
import { ask, type Answer } from "./web";

export const PLACES = { signIn: "https://auth.openai.com", answers: "https://chatgpt.com/backend-api/codex" };
/** How OpenAI knows programs that sign in this way. */
const CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const NAME = keyName("chatgpt");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A new sign-in is put to use this long before the old one runs out. */
const AHEAD_MS = 10 * MINUTE;
const RENEW_AFTER_MS = 7 * DAY;
const PATIENCE_MS = 20_000;

interface Papers { access: string; refresh: string; /** When they were given out. */ at: number; /** OpenAI doesn't accept them any more. */ ended?: true }
interface Waiting { code: string; page: string; until: number; stop: AbortController }
interface Shared { waiting: Waiting | null; problem: string; renewing: Promise<Papers> | null }
const g = globalThis as unknown as { __switchyardPlan?: Shared };
const shared = (g.__switchyardPlan ??= { waiting: null, problem: "", renewing: null });

const ENDED = "Your ChatGPT sign-in has ended. Sign in again under Brain.";
const OUT = "You aren't signed in to ChatGPT. Sign in under Brain.";

function papers(): Papers | null {
  const text = takeSecret(NAME);
  return text ? JSON.parse(text) as Papers : null;
}
const keep = (one: Papers): Papers => { putSecret(NAME, JSON.stringify(one)); return one; };

interface Claims { exp?: number; "https://api.openai.com/auth"?: { chatgpt_account_id?: string; chatgpt_plan_type?: string; chatgpt_data_residency?: string; chatgpt_compute_residency?: string } }
function claimsOf(token: string): Claims {
  try { return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Claims; } catch { return {}; }
}

/** How it is, for the page. */
export function signIn(): SignIn {
  const { waiting, problem } = shared;
  if (waiting) return { state: "waiting", code: waiting.code, page: waiting.page, until: waiting.until };
  const now = papers();
  const plan = now && claimsOf(now.access)["https://api.openai.com/auth"]?.chatgpt_plan_type;
  return {
    state: !now ? "out" : now.ended ? "ended" : "in", ...(plan ? { plan: plan[0].toUpperCase() + plan.slice(1).replace(/_/g, " ") } : {}),
    ...(now?.ended ? { problem: ENDED } : problem ? { problem } : {}),
  };
}

const asked = async <T>(path: string, body: unknown, form = false): Promise<Answer<T>> => {
  try {
    return await ask<T>(PLACES.signIn + path, {
      body: form ? new URLSearchParams(body as Record<string, string>).toString() : body, headers: { "user-agent": agent(), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, timeoutMs: PATIENCE_MS,
    });
  } catch { throw new Refusal("OpenAI can't be reached right now. Is this computer connected to the internet?", 503); }
};
/** Programs have to say who they are. */
const agent = () => `Switchyard/${process.env.SWITCHYARD_VERSION || "dev"}`;

/** Gets a code from OpenAI and waits until the owner has typed it in there. `onIn` runs once they are signed in. */
export async function startSignIn(onIn: () => Promise<void>): Promise<SignIn> {
  cancelSignIn();
  shared.problem = "";
  const { status, json } = await asked<{ device_auth_id?: string; user_code?: string; interval?: string | number; expires_at?: string }>("/api/accounts/deviceauth/usercode", { client_id: CLIENT });
  if (status === 429) throw new Refusal("OpenAI wants a break after so many tries. Wait a few minutes, then try again.", 429);
  if (status !== 200 || !json?.device_auth_id || !json.user_code) throw new Refusal("OpenAI didn't give a code. Try again in a few minutes.", 502);
  const until = Math.min(Date.parse(json.expires_at ?? "") || Infinity, Date.now() + 15 * MINUTE);
  const waiting: Waiting = { code: json.user_code, page: `${PLACES.signIn}/codex/device`, until, stop: new AbortController() };
  shared.waiting = waiting;
  // The page shows the code until it hears that something is different.
  void wait(waiting, json.device_auth_id, Math.max(3, Number(json.interval) || 5) * 1_000 * patience.unit, onIn).finally(() => publish({ type: "settings", area: "brain" }));
  return signIn();
}

/** For tests: how long a second is. */
export const patience = { unit: 1 };

async function wait(waiting: Waiting, id: string, every: number, onIn: () => Promise<void>): Promise<void> {
  const { signal } = waiting.stop;
  let problem = "The code has run out. Get a new one, and type it in within 15 minutes.";
  try {
    while (Date.now() < waiting.until) {
      await new Promise((resolve) => { const timer = setTimeout(resolve, every); timer.unref(); signal.addEventListener("abort", resolve, { once: true }); });
      if (signal.aborted) return;
      const answer = await asked<{ authorization_code?: string; code_verifier?: string; error?: { code?: string } }>("/api/accounts/deviceauth/token", { device_auth_id: id, user_code: waiting.code }).catch(() => null);
      // The line was down for a moment, or OpenAI has a lot to do.
      if (!answer || answer.status === 429 || answer.status >= 500) continue;
      if (answer.status === 200 && answer.json?.authorization_code) {
        if (signal.aborted) return;
        const made = await exchange(answer.json.authorization_code, answer.json.code_verifier ?? "");
        if (signal.aborted) return;
        keep(made);
        shared.waiting = null;
        // They are signed in, whatever comes now.
        return void await onIn().catch((error: unknown) => { shared.problem = sentence(error); });
      }
      const why = answer.json?.error?.code ?? "";
      if (![403, 404].includes(answer.status) || (why && !/pending|slow_down/.test(why))) {
        problem = /expired/.test(why) ? problem : "OpenAI didn't accept the sign-in. Your ChatGPT settings may not allow signing in with a code: look there under Security, then try again.";
        break;
      }
    }
  } catch (error) { problem = sentence(error); }
  if (shared.waiting === waiting) Object.assign(shared, { waiting: null, problem });
}

function sentence(error: unknown): string {
  if (error instanceof Refusal) return error.message;
  console.error("[brain] signing in to ChatGPT:", error instanceof Error ? error.message : "failed");
  return "The sign-in didn't work. Try again.";
}

async function exchange(code: string, verifier: string): Promise<Papers> {
  const { status, json } = await asked<{ access_token?: string; refresh_token?: string }>("/oauth/token", {
    grant_type: "authorization_code", code, redirect_uri: `${PLACES.signIn}/deviceauth/callback`, client_id: CLIENT, code_verifier: verifier,
  }, true);
  if (status !== 200 || !json?.access_token || !json.refresh_token) throw new Refusal("OpenAI didn't finish the sign-in. Try again.", 502);
  return { access: json.access_token, refresh: json.refresh_token, at: Date.now() };
}

export function cancelSignIn(): void {
  shared.waiting?.stop.abort();
  shared.waiting = null;
}

export function signOut(): void {
  cancelSignIn();
  shared.problem = "";
  dropSecret(NAME);
}

function renew(old: Papers): Promise<Papers> {
  return (shared.renewing ??= (async () => {
    const { status, json } = await asked<{ access_token?: string; refresh_token?: string }>("/oauth/token", { grant_type: "refresh_token", refresh_token: old.refresh, client_id: CLIENT }, true);
    // The owner may have signed out since, or in again.
    const now = papers();
    if (!now) throw new Refusal(OUT, 401);
    if (now.refresh !== old.refresh) return now;
    if (status === 200 && json?.access_token) return keep({ access: json.access_token, refresh: json.refresh_token || old.refresh, at: Date.now() });
    if (status >= 400 && status < 500 && status !== 429 && status !== 408) {
      keep({ ...old, ended: true });
      throw new Refusal(ENDED, 401);
    }
    throw new Refusal("OpenAI can't renew your sign-in right now. Try again in a few minutes.", 503);
  })().finally(() => { shared.renewing = null; }));
}

/** Where the plan is asked, with papers that are good right now. `refused`: the ones OpenAI has just turned down. */
export async function planWay(refused?: string): Promise<Upstream & { papers: string }> {
  let now = papers();
  if (!now) throw new Refusal(OUT, 401);
  if (now.ended) throw new Refusal(ENDED, 401);
  const left = (claimsOf(now.access).exp ?? Infinity) * 1_000 - Date.now();
  // Somebody else may have renewed them in the meantime.
  if (refused === now.access) now = await renew(now);
  else if (left < AHEAD_MS) {
    const old = now;
    now = await renew(old).catch((error: unknown) => { if (left > 0 && error instanceof Refusal && error.status === 503) return old; throw error; });
  }
  const { chatgpt_account_id: account, chatgpt_data_residency, chatgpt_compute_residency } = claimsOf(now.access)["https://api.openai.com/auth"] ?? {};
  const residency = chatgpt_data_residency || chatgpt_compute_residency;
  return {
    url: PLACES.answers, papers: now.access,
    headers: {
      authorization: `Bearer ${now.access}`, originator: "switchyard", "user-agent": agent(),
      ...(account ? { "chatgpt-account-id": account } : {}), ...(residency ? { "x-openai-internal-codex-residency": residency } : {}),
    },
  };
}

/** A sign-in that nobody uses for weeks runs out. */
export async function keepSignedIn(): Promise<void> {
  const now = papers();
  if (now && !now.ended && Date.now() - now.at > RENEW_AFTER_MS) await renew(now).catch(() => {});
}

interface Listed { models?: { slug?: string; display_name?: string; description?: string; context_window?: number; priority?: number; visibility?: string; input_modalities?: string[] }[] }

/** What the plan may use, the one OpenAI suggests first. */
export async function planModels(): Promise<CloudModel[]> {
  // It hides what an older program couldn't handle, so we say that we are new. "0.0.0" is for the day it doubts that.
  for (const version of ["99.0.0", "0.0.0"]) {
    let way = await planWay();
    const list = () => ask<Listed>(`${way.url}/models?client_version=${version}`, { headers: way.headers, timeoutMs: PATIENCE_MS }).catch(() => { throw new Refusal("ChatGPT can't be reached right now. Is this computer connected to the internet?", 503); });
    let answer = await list();
    if (answer.status === 401) { way = await planWay(way.papers); answer = await list(); }
    if (answer.status !== 200) throw new Refusal(whyPlanNot(answer.status, answer.text).text, 502);
    const models = (answer.json?.models ?? []).filter(({ slug, visibility }) => slug && !/^hid/i.test(visibility ?? "")).sort((a, b) => (a.priority ?? 10_000) - (b.priority ?? 10_000));
    if (models.length) return models.map(({ slug, display_name, description, context_window, input_modalities }, place) => {
      const facts = knownModel("openai", slug!);
      return {
        id: slug!, name: facts?.name ?? display_name ?? slug!, line: facts?.line || description || "", contextLength: context_window ?? 272_000, maxOutput: null,
        vision: input_modalities?.includes("image") ?? true, price: null, ...(place === 0 ? { recommended: true } : {}),
      };
    });
  }
  throw new Refusal("Your ChatGPT plan offers no model for this. It has to be a paid one, such as Plus or Pro.", 502);
}

/** Why the plan said no, for the owner. */
export function whyPlanNot(status: number, said: string): Why {
  let error: { type?: string; code?: string; resets_at?: number; resets_in_seconds?: number } = {};
  try { error = (JSON.parse(said) as { error?: typeof error }).error ?? {}; } catch { /* a page, not an answer */ }
  const kind = `${error.type} ${error.code}`;
  if (/usage_limit|usage_not_included/.test(kind)) {
    if (/usage_not_included/.test(kind)) return { code: "billing", text: "Your ChatGPT plan doesn't include this. It has to be a paid one, such as Plus or Pro." };
    const until = error.resets_at ? error.resets_at * 1_000 : error.resets_in_seconds ? Date.now() + error.resets_in_seconds * 1_000 : null;
    return { code: "billing", ...(until ? { until } : {}), text: `The part of your ChatGPT plan that is meant for this is used up for now. It is free again ${until ? clockTime(until) : "after a few hours"}. Until then, another brain can answer.` };
  }
  if (status === 401) return { code: "auth", text: ENDED };
  return whyNot(status, said, "ChatGPT");
}

/** For tests. */
export function forgetPlan(): void { signOut(); Object.assign(shared, { waiting: null, problem: "", renewing: null }); }
