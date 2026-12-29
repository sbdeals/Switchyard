/**
 * Makes the assistant be there: a closed network, the door in it, and behind
 * the door its own computer. Asking for the same thing again changes nothing.
 */
import "server-only";
import { createHash } from "node:crypto";
import {
  addressOf, boxState, CORE_NETWORK, dashboardAddress, ensureBox, ensureCoreNetwork, ensureImage, ensureNetwork, ownContainer, putFiles, removeBox, removeImage, removeNetwork, removeVolume,
  restartBox, runInBox, stopBox, type Box, type Notes,
} from "../containers";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { redactErrorMessage } from "../error-redaction";
import { offeredTools, stampOf } from "../gateway/registry";
import "../gateway/tools";
import { activeBrain } from "../models/brain";
import { DOOR_PROGRAM, doorProgram, syncDoor } from "./door";
import { START } from "./engine-files";
import { ASSISTANT, ASSISTANT_USER, CODER_PROXY, DOOR, ETC, HELPER_HOME, HELPER_USER, HELPER_WORKSPACE, homeFiles, SHARED_GROUP, WORKSPACE } from "./home";
import { restFolders } from "./folders";
import { settleHelpers } from "./helper-home";
import { EngineLink, type EngineEvent } from "./link";
import { recoverMemories } from "./memory";
import { tokenFor } from "./tokens";
import { bringTools, toolsNeedRefresh, type Now } from "./tool-line";

/** Hermes Agent 1.1.1. Pinned: the live line uses its inner protocol. Try the tests in runtime.live.test.ts before changing it. */
const IMAGE = process.env.SWITCHYARD_ASSISTANT_IMAGE || "nousresearch/hermes-agent@sha256:ddd4943cdf27b97202d3d045490bc4413cddfffd7d91ba7b04f06964b977ec6f";
export const DATA_VOLUME = "switchyard-assistant-data";
export const HOME_VOLUME = "switchyard-assistant-config";
/** The home of Claude Code and Codex, with the owner's sign-in. */
export const HELPER_VOLUME = "switchyard-assistant-helpers";
export const CODER_PROXY_VOLUME = "switchyard-assistant-proxy";
const CHARACTER = "SOUL.md";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const WAKES_WITHIN_MS = 5 * 60_000;
const LOOK_EVERY_MS = 10_000;
const UNSTICK_EVERY_MS = 10 * 60_000;

interface Listener {
  onEvent(event: EngineEvent): void;
  /** Something about its being there changed. `note`: what it is waiting for. */
  onState(change: { awake: boolean; problem?: string; note?: string }): void;
}

interface Runtime {
  /** The engine module. Kept here because Next runs several copies of this file, and only one of them starts it. */
  listener: Listener | null;
  /** The one attempt that is being made, so that nobody starts a second one. */
  bringing: Promise<void> | null;
  /** Ends that attempt. */
  givingUp: AbortController | null;
  /** It is just being sent home. */
  leaving: Promise<void> | null;
  link: EngineLink | null;
  /** Who has something to say to it as soon as it can hear at all. */
  waiting: (() => void)[];
  loop: NodeJS.Timeout | null;
  /** It is just being given its tools. */
  tools: Promise<void> | null;
  /** When it was last restarted because it had lost them for good. */
  unstuck: number;
  /** Why it isn't there, in the owner's words. Null: it is, or it is on its way. */
  problem: string | null;
}
const g = globalThis as unknown as { __switchyardAssistant?: Runtime };
const state = (g.__switchyardAssistant ??= { listener: null, bringing: null, givingUp: null, leaving: null, link: null, waiting: [], loop: null, tools: null, unstuck: 0, problem: null });

export function listenToRuntime(to: Listener): void { state.listener = to; }
/** How far it is, for the pages. Once it is switched off, nobody wants to hear that any more. */
const say = (change: Parameters<Listener["onState"]>[0]) => { if (getSettings("assistant").on) state.listener?.onState(change); };

async function doorBox(): Promise<{ box: Box; program: string }> {
  const [self, program, dashboard] = await Promise.all([ownContainer(), doorProgram(), dashboardAddress()]);
  return {
    program,
    box: {
      name: DOOR, image: self?.image ?? "node:22-alpine", networks: [CORE_NETWORK, ASSISTANT],
      entrypoint: ["node"], command: [DOOR_PROGRAM], user: "1000:1000",
      env: {
        NODE_ENV: "production", DASHBOARD_URL: dashboard, CONTROL_KEY: tokenFor("control"), ASSISTANT_HOST: ASSISTANT,
        TOOLS_KEY_HASH: sha256(`Bearer ${tokenFor("door")}`),
        CODER_PROXY_SOCKET: `${CODER_PROXY}/web.sock`,
        ...(process.env.SWITCHYARD_UPSTREAM_PROXY ? { UPSTREAM_PROXY: process.env.SWITCHYARD_UPSTREAM_PROXY } : {}),
      },
      // Through here the dashboard writes what the assistant can only read.
      volumes: { [HOME_VOLUME]: "/assistant", [CODER_PROXY_VOLUME]: CODER_PROXY },
      first: [{ path: `${CODER_PROXY}/`, content: "", mode: 0o755, owner: 1000 }],
      ports: [9120, 8642, 8099], memoryMb: 128, pids: 64, stopSeconds: 2,
      ...(self ? {} : { hosts: ["host.docker.internal:host-gateway"] }),
      stamp: sha256(program),
    },
  };
}

function assistantBox(): Box {
  const proxy = `http://${DOOR}:3128`;
  const direct = `${DOOR},localhost,127.0.0.1`;
  return {
    name: ASSISTANT, image: IMAGE, networks: [ASSISTANT], entrypoint: ["sh", "-c", START, "sh"],
    // Its complaints quote what its programs answered. In its own log they go with the conversation, but Docker would keep them.
    command: ["gateway", "run", "--quiet"],
    env: {
      API_SERVER_HOST: "0.0.0.0", HERMES_DISABLE_LAZY_INSTALLS: "1",
      // Only ours. Its own hundred recipes need programs and accounts that aren't here, and cost thousands of words in every question.
      HERMES_BUNDLED_SKILLS: "/etc/hermes/skills",
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: direct, http_proxy: proxy, https_proxy: proxy, no_proxy: direct,
    },
    volumes: { [DATA_VOLUME]: "/opt/data", [HOME_VOLUME]: "/etc/hermes:ro", [HELPER_VOLUME]: HELPER_HOME },
    files: [
      // It looks for its character among its own files, but may not rewrite it.
      { volume: HOME_VOLUME, file: CHARACTER, at: `/opt/data/${CHARACTER}` },
      ...Object.keys(ETC).map((file) => ({ volume: HOME_VOLUME, file, at: `/etc/${file}` })),
      // At its own place, too: then nobody in there can take the folder away or put another one there.
      ...[WORKSPACE, HELPER_WORKSPACE].map((at) => ({ volume: DATA_VOLUME, file: "workspace", at, write: true })),
    ],
    first: [
      { path: "/opt/data/", content: "", mode: 0o700, owner: ASSISTANT_USER },
      { path: `${WORKSPACE}/`, content: "", mode: 0o2775, owner: ASSISTANT_USER, group: SHARED_GROUP },
      { path: `${HELPER_HOME}/`, content: "", mode: 0o700, owner: HELPER_USER },
    ],
    // What it only reads when it starts.
    // Restart older engines once to reload the named Responses endpoint and dashboard-managed memory.
    stamp: sha256(JSON.stringify([ETC, tokenFor("api"), tokenFor("session"), "dashboard-memory", "named-responses"])),
    user: `${ASSISTANT_USER}:${ASSISTANT_USER}`, groups: [String(SHARED_GROUP)], readOnly: true,
    // For the assistant alone: what it puts there for a moment isn't for its helpers, and what they put there could be run by it.
    tmpfs: { "/tmp": `uid=${ASSISTANT_USER},gid=${ASSISTANT_USER},mode=700,size=256m` },
    init: true, memoryMb: 2048, pids: 512, stopSeconds: 45,
  };
}

const timezone = () => getSettings("assistant").timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;

async function toolsNow(): Promise<Now> {
  const tools = await offeredTools({ actor: { kind: "assistant", name: "" }, access: "work", basic: (await activeBrain())?.options?.tools === "basic" });
  return { howMany: tools.length, stamp: stampOf(tools) };
}

/** Without its tools it could only say that it can't do anything. */
async function giveTools(link: EngineLink): Promise<void> {
  const are = await bringTools(link, toolsNow);
  if (are === "there" || are === "unverified") return;
  console.warn(`[assistant] its engine doesn't have Switchyard's tools yet (${are})`);
  if (are !== "stuck" || Date.now() - state.unstuck < UNSTICK_EVERY_MS) return; // The next look tries again.
  state.unstuck = Date.now();
  say({ awake: false, note: "Restarting" });
  await restartBox(ASSISTANT);
}

/** One at a time, and the last one with what is true now. */
export function refreshTools(): Promise<void> {
  const { link } = state;
  if (!link?.connected) return Promise.resolve();
  const before = state.tools ?? Promise.resolve();
  const mine: Promise<void> = before.then(() => giveTools(link))
    // Without the line there is nothing to say: it asks again when it is back.
    .catch((error) => { if (link.connected) console.warn("[assistant] its tools:", redactErrorMessage(error, "failed")); })
    .finally(() => { if (state.tools === mine) state.tools = null; });
  return (state.tools = mine);
}

/** Who it is and what it may do, written where it can only read. It notices changes by itself. */
export async function writeHome(): Promise<void> {
  const brain = await activeBrain();
  const files = homeFiles({ settings: getSettings("assistant"), brain, token: tokenFor("door"), engine: { api: tokenFor("api"), session: tokenFor("session") }, timezone: timezone() });
  // Its character is also shown at a second place, one that only follows the old file when it is written over.
  const character = files.find(({ path }) => path === CHARACTER)!;
  const written = await runInBox(DOOR, ["sh", "-c", `cat > /assistant/${CHARACTER}`], { user: String(ASSISTANT_USER), input: Buffer.from(character.content) }).catch(() => ({ code: 1 }));
  await putFiles(DOOR, [
    { path: "/assistant/", content: "", owner: ASSISTANT_USER, mode: 0o700 },
    ...files.filter((file) => written.code !== 0 || file !== character)
      .map((file) => ({ mode: file === character ? 0o644 : 0o444, ...file, path: `/assistant/${file.path}`, owner: ASSISTANT_USER })),
  ]);
}

async function isAwake(): Promise<boolean> {
  const address = await addressOf(DOOR, 9120);
  if (!address) return false;
  const response = await fetch(`http://${address}/api/status`, { headers: { Authorization: `Bearer ${tokenFor("session")}` }, signal: AbortSignal.timeout(5_000) }).catch(() => null);
  return response?.ok ?? false;
}

async function bring(signal: AbortSignal): Promise<void> {
  await ensureNetwork(ASSISTANT, { closed: true, who: "The assistant" }).catch(async (error) => {
    // Docker starts them by itself after a restart, whatever has become of their network, and doesn't remove one that is in use.
    if (error instanceof Refusal) for (const name of [ASSISTANT, DOOR]) await stopBox(name);
    throw error;
  });
  const downloading = (what: string): Notes => (text) => say({ awake: false, note: `${what}: ${text}` });
  say({ awake: false, note: "Getting ready" });
  const { box, program } = await doorBox();
  await ensureCoreNetwork();
  await ensureImage(box.image, downloading("Getting the door"), signal);
  await ensureBox(box, (name) => putFiles(name, [{ path: DOOR_PROGRAM, content: program }]));
  await writeHome();
  await ensureImage(IMAGE, downloading("Getting its own computer"), signal);
  signal.throwIfAborted();
  const settle = () => settleHelpers().catch((error) => { console.warn("[assistant] the home of its helpers:", redactErrorMessage(error, "failed")); });
  await ensureBox(assistantBox());
  await settle();
  say({ awake: false, note: "Waking up" });
  for (const until = Date.now() + WAKES_WITHIN_MS; !(await isAwake());) {
    signal.throwIfAborted();
    if (Date.now() > until) throw new Refusal("It doesn't wake up. Restart it, and look at its log if that doesn't help.");
    // It ran when it was looked at, but could have been about to end.
    if (await ensureBox(assistantBox()) !== "unchanged") await settle();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  await recoverMemories().catch(() => console.warn("[assistant] Earlier notes could not be recovered. Will retry on the next start."));
  await syncDoor();
  signal.throwIfAborted();
  state.link ??= new EngineLink({
    address: () => addressOf(DOOR, 9120), token: tokenFor("session"),
    onEvent: (event) => state.listener?.onEvent(event),
    onState(awake) {
      if (!awake) return say({ awake: false, note: "Waking up" });
      // Its tools can take a while. What the owner has stopped doesn't wait for them.
      for (const go of state.waiting.splice(0)) go();
      void refreshTools().then(() => { if (state.link?.connected) say({ awake: true }); });
    },
  });
  if (!state.link.connected) await state.link.start();
  await state.tools;
  // The line says this by itself only when it was away.
  if (state.link.connected) say({ awake: true });
}

const refuseIfOff = () => { if (!getSettings("assistant").on) throw new Refusal("Your assistant is asleep. Wake it up under Settings first.", 409); };

/** Resolves when it can be talked to. */
export async function bringAssistant(): Promise<void> {
  refuseIfOff();
  if (state.bringing && !state.givingUp?.signal.aborted) return state.bringing;
  // Switched off a moment ago: first it has to be gone, or it would be sent away again right after.
  const before = Promise.allSettled([state.leaving, state.bringing]);
  const { signal } = state.givingUp = new AbortController();
  const mine: Promise<void> = before.then(() => { signal.throwIfAborted(); refuseIfOff(); return bring(signal); }).then(
    () => { state.problem = null; },
    (error) => {
      if (signal.aborted || !getSettings("assistant").on) throw new Refusal("Your assistant was switched off.", 409);
      const problem = error instanceof Refusal ? error.message : `It couldn't be started: ${redactErrorMessage(error, "no useful message")}`;
      // It is tried again every few seconds.
      if (problem !== state.problem) console.error("[assistant]", redactErrorMessage(error, "could not be started"));
      state.problem = problem;
      say({ awake: false, problem });
      throw error instanceof Refusal ? error : new Refusal(problem, 503);
    },
  ).finally(() => { if (state.bringing === mine) state.bringing = null; });
  return (state.bringing = mine);
}

/** The line to ask it something. Wakes it up if need be, and waits until it has its tools. */
export async function connected(): Promise<EngineLink> {
  for (;;) {
    if (!state.link?.connected) await bringAssistant();
    await state.tools;
    if (state.link?.connected) return state.link;
  }
}

/** The line as soon as there is one, with or without its tools. Doesn't wake it up, so this can take for ever. */
export async function line(): Promise<EngineLink> {
  while (!state.link?.connected) await new Promise<void>((resolve) => { state.waiting.push(resolve); });
  return state.link;
}

/** The engine deletes what it knows of a conversation. False: it can't right now, for example because it is still answering there. */
export async function forgetSession(session: string): Promise<boolean> {
  const address = await addressOf(DOOR, 8642);
  if (!address) return false;
  const response = await fetch(`http://${address}/api/sessions/${encodeURIComponent(session)}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${tokenFor("api")}` }, signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  return response !== null && (response.ok || (response.status === 404 && (await response.text()).includes("session_not_found")));
}

export const isConnected = (): boolean => state.link?.connected ?? false;
export const runtimeProblem = (): string | null => state.problem;

/** Keeps it there while it is switched on, and its door as the owner wants it. */
export function keepAssistant(): void {
  clearInterval(state.loop ?? undefined);
  let busy = false;
  const look = async () => {
    if (busy || !getSettings("assistant").on) return;
    busy = true;
    try {
      if (!state.link?.connected) return await bringAssistant();
      await syncDoor();
      if (!state.tools && await toolsNeedRefresh(state.link, await toolsNow())) await refreshTools();
    } catch { /* bringAssistant has said why; the next look tries again */ } finally { busy = false; }
  };
  state.loop = setInterval(look, LOOK_EVERY_MS);
  state.loop.unref();
  // Also when it is still there because it was only switched off for a moment: then this says that it is.
  void bringAssistant().catch(() => {});
}

/** The owner's "Turn it off and on again". Its files and memory stay. */
export async function restartAssistant(): Promise<void> {
  refuseIfOff();
  say({ awake: false, note: "Restarting" });
  await restartBox(ASSISTANT);
  await bringAssistant();
}

/** Nobody talks to it any more, and what was just being fetched or started isn't. */
export async function letGo(): Promise<void> {
  state.givingUp?.abort();
  state.link?.close();
  await state.bringing?.catch(() => {});
  state.link = null;
}

export function sendAssistantHome(): Promise<void> {
  return (state.leaving ??= goHome().finally(() => { state.leaving = null; }));
}

async function goHome(): Promise<void> {
  await letGo();
  await stopBox(ASSISTANT);
  await stopBox(DOOR);
  await restFolders();
}

/** For good: its computer with everything in it, its door, and its programs. False: these are still there, because something else uses them. */
export async function throwAway(): Promise<boolean> {
  // It may be made from an older one than today's.
  const images = new Set([IMAGE, (await boxState(ASSISTANT))?.image ?? IMAGE]);
  for (const name of [ASSISTANT, DOOR]) await removeBox(name);
  for (const name of [DATA_VOLUME, HELPER_VOLUME, HOME_VOLUME, CODER_PROXY_VOLUME]) await removeVolume(name);
  await removeNetwork(ASSISTANT);
  let gone = true;
  for (const image of images) gone = await removeImage(image) && gone;
  return gone;
}
