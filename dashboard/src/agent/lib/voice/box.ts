/**
 * The container that hears and speaks. Its network has no way out, so what the
 * owner says can't leave this computer. The models are inside of its image:
 * getting it is the only download, once. It sleeps when nobody needs it.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import {
  addressOf, ensureBox, ensureCoreNetwork, ensureImage, ensureJoinedNetwork, hasImage, ownContainer, removeBox, stopBox, CORE_NETWORK,
} from "../containers";
import { jobEnd, runningJob, startJob, stopJob, type JobHandle } from "../core/jobs";
import { Refusal, SEE_LOG } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import type { Job } from "../core/types";
import { redactErrorMessage } from "../error-redaction";
import type { VoiceInfo } from "./types";

/** Its container and its network. */
const VOICE = "switchyard-voice";
const IMAGE = process.env.SWITCHYARD_VOICE_IMAGE || "ghcr.io/sbdeals/switchyard:voice-1";
const PORT = 8880;
const GB = 1024 ** 3;
const WAKES_WITHIN_MS = 60_000;
/** Awake it holds 300 to 400 MB of memory, and it wakes up in about a second. */
const SLEEPS_AFTER_MS = 10 * 60_000;

const TOO_OLD = "The processor of this computer is too old to speak. It still understands you.";
const DID_NOT_START = `Voice didn't start. Try again. ${SEE_LOG}`;

// Docker can fail before the pull starts (HTTP status) or while reading its
// progress stream (message only). Keep registry details out of the UI.
function downloadProblem(error: unknown): string {
  const status = (error as { statusCode?: number } | null)?.statusCode;
  const reason = error instanceof Error ? error.message : "";
  if (status === 404 || /manifest unknown|failed to resolve reference .*not found/i.test(reason)) {
    return "The voice image for this build is missing from the registry. Update Switchyard or install the matching voice image in Docker, then try again.";
  }
  if (status === 403 || status === 401 || /pull access denied|unauthorized/i.test(reason)) {
    return "The registry refused access to the voice image. Check the image permissions and try again.";
  }
  return "Docker couldn't download the voice image. Check its connection to the registry and try again.";
}

type Skill = "hear" | "say";
interface Life {
  /** Where it answers. Null: it sleeps, or nobody knows. */
  address: string | null;
  /** What it is ready for. Hearing comes first, speaking a second later. */
  ready: Record<Skill, boolean>;
  starting: Promise<string> | null;
  /** When somebody needed it last. */
  needed: number;
  /** It was sent to sleep, and nobody has needed it since. */
  asleep: boolean;
  /** It didn't start the last time. */
  failed: boolean;
}
const g = globalThis as unknown as { __switchyardVoice?: Life };
const life = (): Life => (g.__switchyardVoice ??= { address: null, ready: { hear: false, say: false }, starting: null, needed: Date.now(), asleep: false, failed: false });

/** What its program needs to speak. The container shares the processor, so it can be asked before the download. */
export function canSpeak(): boolean {
  if (process.platform !== "linux" || process.arch !== "x64") return true;
  const flags = readFileSync("/proc/cpuinfo", "utf8").match(/^flags\s*:(.*)$/m)?.[1].split(" ") ?? [];
  return ["avx2", "fma", "f16c", "bmi2"].every((flag) => flags.includes(flag));
}

/** Where it lives. A network with no way out can't open a port, and without a container of its own the dashboard needs one (development). */
async function itsNetwork(): Promise<string> {
  if (!(await ownContainer())) {
    await ensureCoreNetwork();
    return CORE_NETWORK;
  }
  await ensureJoinedNetwork(VOICE, { closed: true, who: "Voice" });
  return VOICE;
}

async function start(): Promise<string> {
  // Somebody cleaned this computer up while it slept.
  if (!(await hasImage(IMAGE))) {
    switchVoiceOn();
    throw new Refusal("Voice has to be downloaded again. That takes a few minutes.", 503);
  }
  await ensureBox({ name: VOICE, image: IMAGE, networks: [await itsNetwork()], ports: [PORT], memoryMb: 1024, pids: 128, readOnly: true, stopSeconds: 3 });
  life().asleep = false;
  const address = await addressOf(VOICE, PORT);
  if (!address) throw new Refusal(DID_NOT_START, 503);
  return address;
}

/** Wakes it up if it sleeps, and waits until it can do this. Where it answers then. */
async function awake(skill: Skill, signal?: AbortSignal): Promise<string> {
  const now = life();
  now.needed = Date.now();
  if (now.address && now.ready[skill]) return now.address;
  try {
    const address = await (now.starting ??= start().finally(() => { now.starting = null; }));
    for (const until = Date.now() + WAKES_WITHIN_MS; ; await pause(100, undefined, { signal })) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(2_000);
      const health = await fetch(`http://${address}/health`, { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
        .then((response) => response.json() as Promise<{ hear: boolean; speak: boolean; problem: string | null }>).catch(() => null);
      signal?.throwIfAborted();
      if (health) {
        now.address = address;
        now.ready = { hear: health.hear, say: health.speak };
        if (now.ready[skill]) { now.failed = false; return address; }
      }
      if (health?.problem || Date.now() > until) throw new Error(health?.problem ?? "no answer");
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Refusal) throw error;
    console.error("[voice] didn't start:", error instanceof Error ? error.message : error);
    now.failed = true;
    throw new Refusal(DID_NOT_START, 503);
  }
}

/** Its memory is worth more than the second it needs to wake up. */
export async function restVoice(): Promise<void> {
  const now = life();
  if (now.asleep || now.starting || runningJob("voice") || Date.now() - now.needed < SLEEPS_AFTER_MS) return;
  now.address = null;
  await stopBox(VOICE);
  now.asleep = true;
}

async function prepareVoice({ signal, progress }: JobHandle): Promise<void> {
  // A computer that can't close it off needs no download.
  await itsNetwork();
  signal.throwIfAborted();
  if (await hasImage(IMAGE)) return;
  const { bavail, bsize } = await statfs("/");
  // Some room has to stay: a full disk stops every app.
  if (bavail * bsize < 2 * GB) throw new Refusal(`Only ${(bavail * bsize / GB).toFixed(1)} GB of disk space are free. The voice needs 1 GB, and some has to stay free. Make room first.`);
  signal.throwIfAborted();
  await ensureImage(IMAGE, (note, value) => progress(value, note), signal).catch((error) => {
    signal.throwIfAborted();
    console.error("[voice] download:", redactErrorMessage(error, "Voice image pull failed."));
    throw new Refusal(downloadProblem(error));
  });
}

/** Gets it, starts it, and switches voice on when it works. */
export function switchVoiceOn(): Job {
  return startJob({ kind: "voice", subject: VOICE, title: "Getting the voice" }, async (job) => {
    const { signal, progress } = job;
    const speaks = canSpeak();
    let starting = false;
    try {
      await prepareVoice(job);
      signal.throwIfAborted();
      progress(null, "Starting it");
      starting = true;
      await awake(speaks ? "say" : "hear", signal);
      signal.throwIfAborted();
    } catch (error) {
      if (starting || signal.aborted) await forget();
      throw error;
    }
    changeSettings("voice", { on: true, ...(speaks ? {} : { speak: "never" }) });
    return speaks ? "You can talk to it now" : `It understands you now. ${TOO_OLD}`;
  });
}

async function forget(): Promise<void> {
  life().address = null;
  await removeBox(VOICE);
}

/** What it downloaded stays, so that switching it on again takes seconds. */
export async function switchVoiceOff(): Promise<void> {
  const getting = runningJob("voice");
  changeSettings("voice", { on: false });
  life().failed = false;
  if (getting) {
    // Let setup remove its own container, even if Docker is still creating it.
    stopJob(getting.id);
    await jobEnd(getting.id);
  } else await forget();
}

/** At the start of Switchyard: a new version can need a new one. */
export async function refreshVoice(): Promise<void> {
  if (getSettings("voice").on && !(await hasImage(IMAGE))) switchVoiceOn();
}

/** What it heard, or the sound of what it says. A Refusal tells the person why not. */
export async function askVoice(skill: Skill, body: Uint8Array<ArrayBuffer> | string, signal: AbortSignal): Promise<Response> {
  if (!getSettings("voice").on) throw new Refusal("Voice is switched off. You can switch it on in the settings.", 409);
  if (skill === "say" && !canSpeak()) throw new Refusal(TOO_OLD, 503);
  const failure = skill === "hear" ? "Speech recognition failed." : "Speech synthesis failed.";
  for (let again = true; ; again = false) {
    if (signal.aborted) throw new Refusal("Interrupted.", 499);
    const address = await awake(skill, signal).catch((error) => {
      if (signal.aborted) throw new Refusal("Interrupted.", 499);
      throw error;
    });
    const response = await fetch(`http://${address}/${skill}`, { method: "POST", body, signal, cache: "no-store" }).catch(() => {
      if (signal.aborted) throw new Refusal("Interrupted.", 499);
      console.warn("[voice]", failure);
      return null;
    });
    if (response?.ok) return response;
    await response?.body?.cancel();
    if (response?.status === 413) throw new Refusal("That was too long. Say it in parts.", 413);
    if (response && response.status !== 503) throw new Refusal(failure, response.status);
    // Somebody stopped it or started it anew. Look for it, once.
    life().address = null;
    if (!again) throw new Refusal(failure, 503);
  }
}

export function voiceInfo(): VoiceInfo {
  const { on, speak, voice } = getSettings("voice");
  return { speak, voice, canSpeak: canSpeak(), state: runningJob("voice") ? "getting" : !on ? "off" : life().failed ? "problem" : "on" };
}
