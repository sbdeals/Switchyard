/**
 * Claude Code and Codex in the assistant's own computer: getting them, signing
 * in, and letting one of them do a job.
 *
 * They are their makers' own programs, unchanged, and the owner signs in to
 * them in a terminal. They work in the closed box like the assistant itself,
 * but as a user of their own (helper-home.ts), and the door lets each of them
 * reach its maker and nothing else, unless the owner opened the internet.
 */
import "server-only";
import { removeDisposableBox, runInBox, type Ran } from "../containers";
import { finishActivity, recordActivity } from "../core/activity";
import { actAs, currentActor, SYSTEM } from "../core/actor";
import { all, one, run } from "../core/db";
import { endPrograms } from "../core/end-programs";
import { jobEnd, listJobs, runningJob, startJob, stopJob, type JobHandle } from "../core/jobs";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import type { Shell } from "../core/terminals";
import type { Job } from "../core/types";
import { activeBrain } from "../models/brain";
import { listen, type Heard } from "./coder-lines";
import { CODER_IDS, CODERS } from "./coder-list";
import { coderServer, serverWords } from "./coder-server";
import { coderWorkerName, isJobFolderName, withCoderWorker } from "./coder-worker";
import { syncDoor, withDoorTo } from "./door";
import { cameBack } from "./engine";
import { HELPER, HELPER_TEMP, shareWorkspace } from "./helper-home";
import { ASSISTANT, DOOR, HELPER_HOME as HOME, HELPER_WORKSPACE, WORKSPACE } from "./home";
import { connected, refreshTools } from "./runtime";
import { tokenFor } from "./tokens";
import type { CoderId, CoderInfo, CodersInfo } from "./types";
import { lasting } from "./words";

const PREFIX = `${HOME}/.local`;
/** The variable that finds everything a job has started (see end-programs.ts). */
const NAME = "SWITCHYARD_JOB";
/** One that is still not done has lost its way. */
const LONGEST_MS = 2 * 3_600_000;
const RESTING = "Private mode is on: nothing leaves this computer, and these programs think at their makers'. Switch it off under Brain first.";

const homeOnly = () => getSettings("brain").private;

// ---- running something in the box ---------------------------------------------------------------------------------

interface Lent { model: string; env: Record<string, string>; flags: string[]; settings?: string; url?: string }

/** What it thinks with when nobody signed in: the brain the owner chose, if it speaks its language. The key stays outside, and what it shows at our door opens nothing but this brain. */
async function brainFor(id: CoderId): Promise<Lent | null> {
  const brain = await activeBrain();
  const door = `http://${DOOR}:8080`;
  if (id === "claude" && brain?.speaks === "anthropic") {
    return { model: brain.model, env: { ANTHROPIC_BASE_URL: `${door}/anthropic`, ANTHROPIC_AUTH_TOKEN: tokenFor("helper") }, flags: ["--model", brain.model] };
  }
  // A custom model must explicitly offer Responses in addition to the assistant's chat API.
  if (id === "codex" && (brain?.speaks === "codex" || brain?.speaks === "responses" || brain?.responsesPath)) {
    const url = `${door}/${brain.responsesPath ?? (brain.speaks === "codex" ? "codex" : "v1")}`;
    const settings = `model_provider = "switchyard"

[model_providers.switchyard]
name = "Switchyard"
base_url = "${url}"
wire_api = "responses"
env_key = "SWITCHYARD_KEY"
`;
    return { model: brain.model, env: { SWITCHYARD_KEY: tokenFor("helper") }, flags: ["-p", "switchyard", `--model=${brain.model}`], settings, url };
  }
  return null;
}

/** Right before it starts, when nobody signed in. Codex reads from a file of its own where our door is. */
async function lendBrain(id: CoderId): Promise<Lent | null> {
  const lent = await brainFor(id);
  if (lent?.settings) {
    const { code, err } = await runInBox(ASSISTANT, ["sh", "-c", 'mkdir -p "$(dirname "$1")" && exec cat > "$1"', "sh", `${HOME}/.codex/switchyard.config.toml`], { user: HELPER, input: Buffer.from(lent.settings) });
    if (code !== 0) throw new Error(`${CODERS[id].name}'s settings couldn't be written: ${err.slice(0, 200)}`);
  }
  return lent;
}

const BASE = {
  HOME, PATH: `${PREFIX}/bin:/opt/hermes/.venv/bin:/usr/local/bin:/usr/bin:/bin`,
  TMPDIR: HELPER_TEMP, CLAUDE_CODE_TMPDIR: HELPER_TEMP, XDG_RUNTIME_DIR: HELPER_TEMP,
  // No reports about its use, and no updates by itself: the owner gets the newest one with a button.
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};

/**
 * Without a shell in between, so nothing in a job can become a command. Only a
 * job is done in the folder they share: some programs run what they find where
 * they start, and the assistant could have put it there without being asked.
 */
function inBox(words: readonly string[], { env = {}, folder = HOME, ...options }: { env?: Record<string, string>; folder?: string } & Pick<Parameters<typeof runInBox>[2] & object, "signal" | "onLine" | "onInput" | "most"> = {}): Promise<Ran> {
  const variables = Object.entries({ ...BASE, ...env }).map(([name, value]) => `${name}=${value}`);
  const redirect = options.onInput ? "" : " </dev/null";
  return runInBox(ASSISTANT, ["sh", "-c", `umask 002; mkdir -p ${HELPER_TEMP} "$1" && cd "$1" && shift && exec "$@"${redirect}`, "sh", folder, "env", ...variables, ...words], { user: HELPER, ...options });
}

const end = (signal: "TERM" | "KILL", id?: string) => endPrograms({ container: ASSISTANT, user: HELPER, name: NAME, id, signal }).catch(() => {});
/** It may still write down what it knows. Whatever is left after that has to go. */
async function endAll(id?: string): Promise<void> {
  await end("TERM", id);
  await new Promise((resolve) => setTimeout(resolve, process.env.NODE_ENV === "test" ? 0 : 2_000));
  await end("KILL", id);
}

// ---- which ones are there ------------------------------------------------------------------------------------------

interface State { version: string | null; account: string | null; at: number }
/** Somebody may be signing in right now, in a terminal. */
const AGAIN_MS = 60_000;
const g = globalThis as unknown as { __switchyardCoders?: Map<CoderId, State>; __switchyardCoderEnds?: Map<string, string> };
const known = (g.__switchyardCoders ??= new Map());
/** Why a job is ended from outside, by its id. */
const whys = (g.__switchyardCoderEnds ??= new Map());

/** Somebody is about to end the programs of this job, and the owner should read why. */
export function sayWhy(job: string, why: string): void {
  whys.set(job, why);
}

const parsed = (text: string): Record<string, unknown> => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; } };

async function accountOf(id: CoderId): Promise<string | null> {
  const { code, out, err } = await inBox(CODERS[id].status, { signal: AbortSignal.timeout(20_000) });
  if (code !== 0) return null;
  // "Logged in using ChatGPT", "API key configured - sk-abcde***vwxyz": never show a part of the key.
  if (id === "codex") return /api key/i.test(out + err) ? "an API key" : `${out}\n${err}`.match(/logged in using (\S+)/i)?.[1] ?? "its own account";
  const { email, subscriptionType } = parsed(out);
  return [email, subscriptionType].filter((part) => typeof part === "string" && part).join(", ") || "its own account";
}

/** An older Switchyard had it where the assistant could change it, or the files were lost. The owner wanted it, so it comes back by itself. */
function fetchAgain(id: CoderId): void {
  if (homeOnly() || !getSettings("assistant").on || isBusy(id)) return;
  const { id: job } = actAs(SYSTEM, () => fetchCoder(id));
  void jobEnd(job).then((end) => {
    if (end?.state !== "done") changeSettings("assistant", { coders: getSettings("assistant").coders.filter((one) => one !== id) });
  });
}

/** Asks the programs themselves. */
async function look(id: CoderId): Promise<State> {
  const { code, out } = await inBox(["cat", `${PREFIX}/lib/node_modules/${CODERS[id].pack}/package.json`]);
  const version = code === 0 ? String(parsed(out).version ?? "") || null : null;
  const state = { version, account: version ? await accountOf(id) : null, at: Date.now() };
  const before = known.get(id);
  known.set(id, state);
  // Whoever has just signed in wants to hand something over now, not after the next look at the tools.
  if (!before || Boolean(before.account) !== Boolean(state.account)) void refreshTools();
  if (!version && isThere(id)) fetchAgain(id);
  return state;
}

const isThere = (id: CoderId) => getSettings("assistant").coders.includes(id);
const isBusy = (id: CoderId) => runningJob("coding", id) !== null || runningJob("coder", id) !== null;
const stateOf = (id: CoderId): Promise<State> => {
  const state = known.get(id);
  return state && (state.account || Date.now() - state.at < AGAIN_MS) ? Promise.resolve(state) : look(id);
};

async function infoOf(id: CoderId, { version, account }: Omit<State, "at">): Promise<CoderInfo> {
  const { name, maker, size, hosts } = CODERS[id];
  return { id, name, maker, size, hosts, version, account, with: !version ? null : account ? "account" : await brainFor(id) ? "brain" : null };
}

/** For the owner's page: as it is now. */
export async function codersInfo(): Promise<CodersInfo> {
  const nothing = { version: null, account: null };
  const coders = await Promise.all(CODER_IDS.map(async (id): Promise<CoderInfo> => {
    if (!isThere(id)) return infoOf(id, nothing);
    return look(id).then((state) => infoOf(id, state), async () => ({ ...await infoOf(id, nothing), asleep: true }));
  }));
  return { private: homeOnly(), coders };
}

/** The ones that could start right now. */
export async function readyCoders(): Promise<CoderId[]> {
  if (homeOnly()) return [];
  // One that can't be asked must not take all the other tools away.
  const ready = await Promise.all(CODER_IDS.map(async (id) => isThere(id) && await stateOf(id).then((state) => infoOf(id, state)).then((info) => info.with !== null, () => false)));
  return CODER_IDS.filter((_, i) => ready[i]);
}

/** What the owner does with them. The rest is written down where it happens. */
function note(title: string): void {
  const actor = currentActor();
  if (actor) recordActivity({ actor, action: "coder.door", title, target: { kind: "computer", id: "computer", name: "its own computer" }, result: "done" });
}

/** Keep a borrowed server's identity separate from its public display name. */
export async function thinksWith(id: CoderId): Promise<{ line: string; responsesPath?: string }> {
  const { account } = await stateOf(id);
  if (account) return { line: `With your account at ${CODERS[id].maker} (${account}). What it works on goes there.` };
  const brain = await activeBrain();
  return { line: `With ${brain?.label ?? "your brain"}.`, responsesPath: brain?.responsesPath };
}

// ---- getting and removing ------------------------------------------------------------------------------------------

/** What npm keeps on the way: each time a place of its own, because it is thrown away while another one may still be fetched. */
const cacheOf = (job: string) => `${HELPER_TEMP}/npm-${job}`;
const npm = (words: string[], signal?: AbortSignal, job = "") =>
  inBox(["npm", ...words, "--no-fund", "--no-audit", "--no-update-notifier"], { signal, env: { NPM_CONFIG_PREFIX: PREFIX, NPM_CONFIG_CACHE: cacheOf(job), [NAME]: job } });

/** The newest one, whether there is one already or not. */
export function fetchCoder(id: CoderId): Job {
  if (homeOnly()) throw new Refusal(RESTING, 409);
  if (!getSettings("assistant").on) throw new Refusal("Switch your assistant on first: it works in the assistant's computer.", 409);
  if (runningJob("coding", id)) throw new Refusal(`${CODERS[id].name} is working. Wait until it is done, or stop it first.`, 409);
  const { name, pack, program, size } = CODERS[id];
  return startJob({ kind: "coder", subject: id, title: `Getting ${name}` }, async (job) => {
    await connected();
    job.progress(null, `about ${size}`);
    try {
      const { code, err } = await withDoorTo(["registry.npmjs.org"], () =>
        npm(["i", "-g", ...(id === "claude" ? [`--allow-scripts=${pack}`] : []), `${pack}@latest`], job.signal, job.id));
      // npm says nothing when the part for this kind of computer is missing.
      const { code: runs, err: problem } = code === 0 ? await inBox([program, "--version"], { signal: job.signal }) : { code, err };
      if (runs !== 0) {
        console.warn(`[coders] ${name}:`, problem.slice(-1_000));
        throw new Refusal(whys.get(job.id) ?? `${name} couldn't be fetched. Check that this computer is online, and try again.`, 502);
      }
    } finally {
      if (job.signal.aborted) await endAll(job.id);
      // What it needed on the way is as big as the program itself.
      await inBox(["rm", "-rf", cacheOf(job.id)]).catch(() => {});
    }
    const { version } = await look(id);
    if (!version) throw new Refusal(`${name} was fetched but isn't there. Look at the logs of Switchyard for the reason.`, 502);
    changeSettings("assistant", { coders: [...new Set([...getSettings("assistant").coders, id])] });
    await syncDoor();
    void refreshTools();
    note(`Got ${name} ${version}`);
    return `${name} ${version}`;
  });
}

/** Its maker should forget this computer, too. Without a connection the files go anyway. */
const signOutOf = (id: CoderId) => inBox(CODERS[id].signOut, { signal: AbortSignal.timeout(15_000) }).catch(() => {});

/** With its sign-in and its conversations. What it built stays. */
export async function removeCoder(id: CoderId): Promise<void> {
  const { name, pack, keeps } = CODERS[id];
  if (isBusy(id)) throw new Refusal(`${name} is busy right now. Stop it first.`, 409);
  await connected();
  await signOutOf(id);
  await npm(["rm", "-g", pack]);
  await inBox(["rm", "-rf", ...keeps.map((path) => `${HOME}/${path}`)]);
  run("DELETE FROM coder_jobs WHERE coder = ?", id);
  known.delete(id);
  changeSettings("assistant", { coders: getSettings("assistant").coders.filter((one) => one !== id) });
  await syncDoor();
  void refreshTools();
  note(`Removed ${name}, with its sign-in`);
}

/** Before their computer goes, with everything in it. */
export async function leaveCoders(): Promise<void> {
  const working = listJobs().filter(({ kind, state }) => state === "running" && (kind === "coder" || kind === "coding"));
  for (const { id } of working) stopJob(id);
  await Promise.all(working.map(({ id }) => jobEnd(id)));
  await Promise.all(getSettings("assistant").coders.map(signOutOf));
  known.clear();
}

/** For a live terminal: the program itself, or its own way to sign in. */
export async function coderShell(id: CoderId, signIn: boolean): Promise<Shell> {
  const { name, program, signIn: signingIn } = CODERS[id];
  if (homeOnly()) throw new Refusal(RESTING, 409);
  if (!isThere(id)) throw new Refusal(`${name} isn't there yet.`, 409);
  known.delete(id); // Whoever comes back from there may have signed in or out.
  const brain = signIn || (await look(id)).account ? null : await lendBrain(id);
  if (!signIn) await shareWorkspace();
  return {
    container: ASSISTANT, user: HELPER, folder: signIn ? HOME : HELPER_WORKSPACE,
    command: ["sh", "-c", 'umask 002; exec "$@"', "sh", ...(signIn ? signingIn : [program, ...(brain?.flags ?? [])])],
    env: { ...BASE, ...brain?.env },
  };
}

// ---- working -------------------------------------------------------------------------------------------------------

export interface Report {
  state: "finished" | "stopped" | "failed";
  /** What it says about its work. */
  said: string;
  /** Why it failed, for the owner. */
  problem: string;
  /** What it wrote or changed, newest first. */
  files: string[];
  ms: number;
}

export interface Work { id: CoderId; folder: string; job: string; conversationId?: string }

/** The folder of a job, right below the workspace. */
export function jobFolder(folder: string): string {
  const name = folder.trim().replace(/^(\/opt\/data)?\/workspace\//, "").replace(/\/+$/, "");
  if (!isJobFolderName(name)) throw new Refusal(`Give the folder a short name of its own, like recipes. It is made in ${WORKSPACE}.`);
  return name;
}

const RULES = (folder: string, internet: boolean): string => {
  return `You work in the folder ${HELPER_WORKSPACE}/${folder} of a closed computer. Stay in this folder. Nobody can answer questions while you work, so decide small things yourself.
- ${internet ? "You can use the internet. The home network is closed." : "The internet is closed: use what is installed here (Node.js, Python, git). A Dockerfile may fetch packages, because it is built later, where the internet is open."}
- This folder is later put online as it is. For that it needs, at its top, an index.html, a Dockerfile with EXPOSE, or a package.json with a start script. A program has to listen on 0.0.0.0 and the port in PORT. Don't put it online yourself, and never write a password or key into a file.
- Try what you built before you say that it works. Leave no program running. Temporary files belong in $TMPDIR: /tmp is closed.
- End with a short report in plain words: what is there now, how you tried it, and what is still open.

The job:
`;
};

const lastSession = (id: CoderId, folder: string): string | null =>
  one<{ session: string }>("SELECT session FROM coder_jobs WHERE coder = ? AND folder = ? AND session IS NOT NULL ORDER BY id DESC LIMIT 1", id, folder)?.session ?? null;

/** Who worked in this folder last. */
export const lastCoder = (folder: string): CoderId | null =>
  one<{ coder: CoderId }>("SELECT coder FROM coder_jobs WHERE folder = ? ORDER BY id DESC LIMIT 1", folder)?.coder ?? null;

/** Its words for one job. The owner's connections at its maker, such as their mail, stay out of it. */
function wordsFor(id: CoderId, text: string, session: string | null, flags: readonly string[]): string[] {
  if (id === "claude") {
    return ["claude", "-p", text, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--dangerously-skip-permissions", ...flags, ...(session ? ["--resume", session] : [])];
  }
  return ["codex", "exec", ...flags, "--sandbox", "workspace-write", "--disable", "apps", ...(session ? ["resume"] : []), "--json", "--skip-git-repo-check", ...(session ? [session] : []), text];
}

/** Both helpers run as their own user in the assistant's closed computer. */
async function attempt(id: CoderId, folder: string, text: string, session: string | null, job: JobHandle, signal: AbortSignal, internet: boolean): Promise<{ ran: Ran; heard: Heard }> {
  const brain = (await stateOf(id)).account ? null : await lendBrain(id);
  const progress = (doing: string) => job.progress(null, doing);
  const remember = (value: string) => { run("UPDATE coder_jobs SET session = ? WHERE id = ?", value, job.id); };
  const env = { ...brain?.env, [NAME]: job.id };
  // Probe with a fixed command before starting the model. Never retry a real job with different permissions.
  if (id === "codex") {
    const probe = await inBox(["codex", "sandbox", "-c", 'sandbox_mode="workspace-write"', "--", "node", "--version"], {
      env: { [NAME]: job.id }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    if (probe.code !== 0 && /bubblewrap|\bbwrap\b/i.test(probe.err)) {
      const online = internet && getSettings("assistant").internet && !homeOnly();
      return withCoderWorker({ folder, jobId: job.id, signal, internet: online }, async (worker) => {
        const server = coderServer({ worker, signal, text, model: brain?.model, session, progress, remember });
        const ran = await inBox(serverWords(brain?.url), { signal, env, most: 64_000, onLine: server.onLine, onInput: server.onInput });
        return server.finish(ran);
      });
    }
  }
  const { line, heard } = listen(id, progress);
  const ran = await inBox(wordsFor(id, text, session, brain?.flags ?? []), {
    folder: `${HELPER_WORKSPACE}/${folder}`, signal, most: 64_000, env,
    onLine(text) {
      const { session: before } = heard;
      line(text);
      // Written down at once, so that it can go on after whatever happens.
      if (heard.session && heard.session !== before) remember(heard.session);
    },
  });
  return { ran, heard };
}

const LOST_SESSION = /no conversation found|no rollout found/i;
const SIGN_IN = /not logged in|\/login|codex login|sign in again|invalid api key|authentication|unauthorized|\b401\b/i;

function whyFailed(id: CoderId, { ran, heard }: { ran: Ran; heard: Heard }): string {
  const { name } = CODERS[id];
  const last = ran.err.trim().split("\n").at(-1)?.replace(/^Error: /, "").slice(0, 400);
  const said = heard.problem ?? (last || (ran.code === 137 ? "it was ended from outside, most likely because its computer ran out of memory." : `it ended with the number ${ran.code}.`));
  if (!SIGN_IN.test(said)) return `${name} stopped: ${said}`;
  known.delete(id);
  return `${name} has to be signed in again. The owner does that beside the conversation, under Computer. (${said})`;
}

async function changedFiles(folder: string, since: number): Promise<string[]> {
  const script = `cd "$1" && find . \\( -name node_modules -o -name .git -o -name __pycache__ \\) -prune -o -type f -newermt "@$2" -printf '%T@\\t%P\\n' | sort -rn | cut -f2- | head -30`;
  const { out } = await runInBox(ASSISTANT, ["sh", "-c", script, "sh", `${HELPER_WORKSPACE}/${folder}`, String(Math.floor(since / 1000))], { user: HELPER, signal: AbortSignal.timeout(10_000) }).catch(() => ({ out: "" }));
  return out.split("\n").filter(Boolean);
}

async function doWork({ id, folder, job: text }: Work, job: JobHandle, internet: boolean): Promise<Report> {
  const startedAt = Date.now();
  const tooLong = AbortSignal.timeout(LONGEST_MS);
  const signal = AbortSignal.any([job.signal, tooLong]);
  const done = async (state: Report["state"], said = "", problem = ""): Promise<Report> => ({ state, said, problem, files: await changedFiles(folder, startedAt), ms: Date.now() - startedAt });
  try {
    await shareWorkspace();
    // The assistant knows that folder by another name.
    const whole = `${RULES(folder, internet)}${text.replaceAll(WORKSPACE, HELPER_WORKSPACE)}`;
    const earlier = lastSession(id, folder);
    let tried = await attempt(id, folder, whole, earlier, job, signal, internet);
    if (earlier && LOST_SESSION.test(`${tried.heard.problem} ${tried.ran.err}`)) tried = await attempt(id, folder, whole, null, job, signal, internet);
    const { ran, heard } = tried;
    if (ran.code !== 0 || heard.problem) return await done("failed", heard.said, whys.get(job.id) ?? whyFailed(id, tried));
    const report = await done("finished", heard.said);
    // The CLI may exit zero after a refused patch, or recover by writing the file another way.
    if (heard.patchFailed && !report.files.length) {
      return { ...report, state: "failed", problem: "Codex couldn't apply the file change. No changed files were found." };
    }
    return report;
  } catch (error) {
    if (job.signal.aborted) return done("stopped");
    if (tooLong.aborted) return done("failed", "", `${CODERS[id].name} worked for two hours without an end, so it was stopped.`);
    console.warn("[coders]", error instanceof Error ? error.message : error);
    return done("failed", "", `${CODERS[id].name} was cut off, because the assistant's computer was restarted.`);
  } finally {
    await endAll(job.id);
    await shareWorkspace();
  }
}

/** Starts a job and comes back at once. `report` never fails: it says so when something went wrong. */
export async function letWork(work: Work): Promise<{ job: Job; report: Promise<Report> }> {
  const { id, conversationId } = work;
  const { name } = CODERS[id];
  if (homeOnly()) throw new Refusal(RESTING, 409);
  const folder = jobFolder(work.folder);
  const { internet } = getSettings("assistant");
  if (!(await readyCoders()).includes(id)) throw new Refusal(`${name} isn't there, or nobody is signed in to it. The owner can change that beside the conversation, under Computer.`, 409);
  const busy = runningJob("coding", id);
  if (busy) throw new Refusal(`${busy.title}, and it does one job at a time. Wait until that is done, or tell the owner that they can stop it.`, 409);
  let tellReport: (report: Report) => void;
  const report = new Promise<Report>((resolve) => { tellReport = resolve; });
  const job = startJob({ kind: "coding", subject: id, title: `${name} is working on ${folder}`, conversationId }, async (handle) => {
    run("INSERT INTO coder_jobs (id, coder, folder, conversation_id, started_at) VALUES (?, ?, ?, ?, ?)", handle.id, id, folder, conversationId ?? null, Date.now());
    run("DELETE FROM coder_jobs WHERE id NOT IN (SELECT id FROM coder_jobs ORDER BY id DESC LIMIT 500)");
    // As the assistant's: the owner may have let in a Claude Code of their own.
    const line = recordActivity({
      actor: { kind: "agent", name: `${getSettings("assistant").name}'s ${name}`, conversationId }, action: "coder.work", target: { kind: "computer", id: "computer", name: "its own computer" },
      title: `Work on ${folder}`, result: "waiting",
    });
    const result = await doWork({ ...work, folder }, handle, internet);
    run("UPDATE coder_jobs SET finished_at = ? WHERE id = ?", Date.now(), handle.id);
    const { state, problem, ms, files } = result;
    finishActivity(line.id, {
      title: state === "failed" ? `Couldn't finish ${folder}` : state === "finished" ? `Worked on ${folder} for ${lasting(ms)}` : `Was stopped after it worked on ${folder} for ${lasting(ms)}`,
      detail: files.length ? `Changed: ${files.join(", ")}` : "", ms,
      result: state === "failed" ? "failed" : "done", error: problem || null,
    });
    tellReport(result);
    if (state === "failed") throw new Refusal(problem);
    return `${folder} is finished`;
  });
  return { job, report };
}

/** A helper remembers its jobs, too. Where one of them came from a conversation that is deleted now, it begins anew. What was built there stays. */
export async function forgetJobs(): Promise<void> {
  const gone = all<{ coder: CoderId; folder: string }>("SELECT DISTINCT coder, folder FROM coder_jobs WHERE finished_at IS NOT NULL AND conversation_id IS NOT NULL AND conversation_id NOT IN (SELECT id FROM conversations)");
  for (const { coder, folder } of gone) {
    if (isBusy(coder) || !(await stateOf(coder)).version) continue;
    const sessions = all<{ session: string }>("SELECT DISTINCT session FROM coder_jobs WHERE coder = ? AND folder = ? AND session IS NOT NULL", coder, folder).map(({ session }) => session);
    for (const words of sessions.length ? CODERS[coder].forget(`${HELPER_WORKSPACE}/${folder}`, sessions) : []) {
      const { code, err } = await inBox(words, { signal: AbortSignal.timeout(60_000) });
      if (code !== 0) console.warn(`[coders] ${CODERS[coder].name} couldn't forget its jobs in ${folder}:`, err.trim().slice(0, 200));
    }
    run("UPDATE coder_jobs SET session = NULL, conversation_id = NULL WHERE coder = ? AND folder = ? AND finished_at IS NOT NULL", coder, folder);
  }
}

/** A restart of Switchyard cuts a job off. Its line in the activity says so (lib/activity/start.ts), and whoever waits for it hears about it. */
export async function startCoders(): Promise<void> {
  const cut = all<{ id: string; coder: CoderId; folder: string; conversation_id: string | null; started_at: number }>("SELECT id, coder, folder, conversation_id, started_at FROM coder_jobs WHERE finished_at IS NULL");
  if (!cut.length) return;
  // A dashboard restart loses the worker's abort listener. Stop its commands
  // before reporting the interruption or releasing the workspace for reuse.
  await Promise.all([endAll(), ...cut.filter(({ coder }) => coder === "codex").map(({ id }) => removeDisposableBox(coderWorkerName(id)))]);
  for (const { id } of cut) run("UPDATE coder_jobs SET finished_at = ? WHERE id = ? AND finished_at IS NULL", Date.now(), id);
  await shareWorkspace();
  for (const { coder, folder, conversation_id, started_at } of cut) {
    if (!conversation_id) continue;
    const event = `Switchyard was restarted while ${CODERS[coder].name} was working on ${folder}, so it was cut off. What it wrote is still there, and it remembers the job.`;
    await cameBack(conversation_id, started_at, { event, text: `${event} Tell the owner in one sentence, and give it the rest of the job with give_to_coder if they still want it.` });
  }
}
