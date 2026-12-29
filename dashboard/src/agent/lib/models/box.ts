/**
 * Our own engine on a Linux computer, in two containers. One hears the
 * questions: it can't reach anything and can't change a model. The other one
 * gets and removes models: it never hears a question and is gone afterwards.
 */
import "server-only";
import {
  addressOf, boxLog, boxState, CORE_NETWORK, ensureBox, ensureCoreNetwork, ensureImage, ensureJoinedNetwork, hasVolume, ownContainer, putFiles, removeBox, runInBox, stopBox, type Box, type Notes,
} from "../containers";
import { Refusal } from "../core/route";
import { CONTEXT } from "./catalog";
import { giveUpCard, lookAtMachine, rememberCardMemory, type Card } from "./machine";
import { versionOf } from "./ollama";

/** The engine's container and its network. */
export const ENGINE = "switchyard-models";
const STORE = "switchyard-models-store";
const KEEPER = "switchyard-models-download";
const VERSION = "0.40.26";
/** engine/Dockerfile: the official one without what only NVIDIA cards need, 0.7 GB instead of 8.6 GB. */
const IMAGE = process.env.SWITCHYARD_ENGINE_IMAGE || "ghcr.io/sbdeals/switchyard:engine-1";
const FOR_NVIDIA = `ollama/ollama:${VERSION}`;
const PORT = 11434;
const USER = 10_001;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const WAKES_WITHIN_MS = 90_000;

const g = globalThis as unknown as { __switchyardModelKeeper?: { last: Promise<unknown> } };
const keeper = (g.__switchyardModelKeeper ??= { last: Promise.resolve() });

const env = { HOME: "/tmp", OLLAMA_MODELS: "/store/models", OLLAMA_NO_CLOUD: "1", OLLAMA_NOPRUNE: "1" };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Memory for answers it has given before, so that going back to an older conversation is quick. */
const cacheOf = (total: number | null) => (total !== null && total < 15 * GB ? 512 : 1_024);

/** Bytes. What the engine may take with a model that needs `needs`. */
export const roomFor = (needs: number, total: number | null): number => needs + (cacheOf(total) + 512) * MB;

function engineBox(network: string, needs: number, { total, processors, card }: { total: number | null; processors: number; card: Card | null }): Box {
  return {
    name: ENGINE, image: card?.kind === "nvidia" ? FOR_NVIDIA : IMAGE, networks: [network], ports: [PORT],
    env: {
      ...env, OLLAMA_HOST: `0.0.0.0:${PORT}`, OLLAMA_CONTEXT_LENGTH: String(CONTEXT), OLLAMA_KEEP_ALIVE: "-1", OLLAMA_MAX_LOADED_MODELS: "1", OLLAMA_NUM_PARALLEL: "1",
      // A long conversation in half the memory.
      OLLAMA_KV_CACHE_TYPE: "q8_0", LLAMA_ARG_CACHE_RAM: String(cacheOf(total)),
      // Half of the computer stays for the apps. A limit on the container instead would freeze it in the middle of every step.
      LLAMA_ARG_THREADS: String(Math.min(8, Math.max(1, Math.floor(processors / 2)))),
    },
    volumes: { [STORE]: "/store:ro" },
    // An AMD card belongs to root. Everything else that root could do is taken away.
    user: card?.kind === "amd" ? "0:0" : `${USER}:${USER}`,
    readOnly: true, tmpfs: { "/tmp": "size=256m,mode=1777" }, memoryMb: Math.ceil(roomFor(needs, total) / MB), pids: 256, stopSeconds: 5, goesFirst: true,
    ...(card?.kind === "nvidia" ? { gpus: true } : card ? { devices: ["/dev/dri"] } : {}),
  };
}

/** Once in a computer's life: later it is here. */
const getProgram = (image: string, note?: Notes, signal?: AbortSignal): Promise<void> => ensureImage(image, (text) => note?.(`First the program that runs it: ${text}`, null), signal).catch((error: unknown) => {
  signal?.throwIfAborted();
  console.error("[brain] the engine can't be fetched:", error instanceof Error ? error.message : error);
  throw new Refusal("The program that runs the model couldn't be fetched. Look whether this computer has a connection to the internet, then try again.", 503);
});

async function answers(name: string): Promise<string> {
  for (const until = Date.now() + WAKES_WITHIN_MS; Date.now() < until; await pause(300)) {
    const address = await addressOf(name, PORT);
    if (address && await versionOf(`http://${address}`, 2_000)) return `http://${address}`;
    if (address && !(await boxState(name))?.running) await pause(1_000);
  }
  console.error("[brain] the engine doesn't answer:", (await boxLog(name, 20)).slice(-2_000));
  throw new Refusal("The program that runs the model doesn't start. Try again, and look at the logs of Switchyard if it stays that way.", 503);
}

/** Where our engine answers, if it is running. */
export async function engineAddress(): Promise<string | null> {
  if (!(await boxState(ENGINE))?.running) return null;
  const address = await addressOf(ENGINE, PORT);
  return address && `http://${address}`;
}

/** Makes the engine be there with room for a model that needs `needs` bytes. Asking again changes nothing. */
export async function bringEngine(needs: number, { note, signal }: { note?: Notes; signal?: AbortSignal } = {}): Promise<string> {
  const { total, processors, card } = await lookAtMachine();
  const helper = card?.usable ? card : null;
  // A network with no way out can't open a port, and without a container of its own the dashboard needs one (development).
  const closed = (await ownContainer()) !== null;
  if (closed) await ensureJoinedNetwork(ENGINE, { closed, who: "The brain on this computer" }); else await ensureCoreNetwork();
  const box = engineBox(closed ? ENGINE : CORE_NETWORK, needs, { total, processors, card: helper });
  await getProgram(box.image, note, signal);
  try {
    await ensureBox(box);
  } catch (error) {
    if (!helper) throw error;
    console.warn("[brain] the graphics card can't be used:", error instanceof Error ? error.message : "no reason given");
    giveUpCard();
    return bringEngine(needs, { note, signal });
  }
  const address = await answers(ENGINE);
  if (helper?.kind === "nvidia" && !helper.memory) await askForCardMemory();
  return address;
}

async function askForCardMemory(): Promise<void> {
  const { code, out } = await runInBox(ENGINE, ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"]).catch(() => ({ code: 1, out: "" }));
  const biggest = Math.max(0, ...out.split("\n").map(Number).filter(Number.isFinite));
  if (code === 0 && biggest) rememberCardMemory(biggest * MB);
}

export const restEngine = (): Promise<void> => stopBox(ENGINE);

/** Bytes. How much memory it takes right now. Newer systems keep that in other files than older ones. Asked from inside: Docker needs two seconds for an answer. */
export async function engineUse(): Promise<number> {
  const files = ["memory.current", "memory.stat", "memory/memory.usage_in_bytes", "memory/memory.stat"].map((file) => `/sys/fs/cgroup/${file}`);
  const { out } = await runInBox(ENGINE, ["cat", ...files]).catch(() => ({ out: "" }));
  return Math.max(0, Number(/^\d+/.exec(out)?.[0] ?? 0) - Number(/^inactive_file (\d+)$/m.exec(out)?.[1] ?? 0));
}

/** A model fell over because there was no memory left. That is known until the engine is started again. */
export const endedForMemory = async (): Promise<boolean> => (await boxState(ENGINE))?.outOfMemory ?? false;

// ---- getting and removing models ------------------------------------------------------------------------------------

/**
 * Runs `work` with the one that may change models. One after the other: two
 * downloads at once would both be slower, and could fill the disk together.
 */
export function withKeeper<T>(work: (address: string) => Promise<T>, { note, signal, onWait }: { note?: Notes; signal?: AbortSignal; onWait?: () => void } = {}): Promise<T> {
  let waits = true;
  const mine = keeper.last.then(async () => {
    waits = false;
    signal?.throwIfAborted();
    try {
      return await work(await bringKeeper(note, signal));
    } finally {
      await removeBox(KEEPER);
    }
  });
  keeper.last = mine.catch(() => {});
  void Promise.resolve().then(() => { if (waits) onWait?.(); });
  return mine;
}

/** Where this computer itself only gets out through another proxy. One that listens on the computer alone can't be reached from a network of Docker's. */
function wayOut(): { networks: string[]; env: Record<string, string>; at?: string } {
  const proxy = process.env.SWITCHYARD_UPSTREAM_PROXY;
  if (!proxy) return { networks: [CORE_NETWORK], env: {} };
  const beside = /^(127\.|localhost$)/.test(new URL(proxy).hostname);
  return { networks: [beside ? "host" : CORE_NETWORK], env: { HTTPS_PROXY: proxy }, ...(beside ? { at: "127.0.0.1:41434" } : {}) };
}

/** Without it no model was ever got on this computer, and the engine can't even start. */
export const hasStore = (): Promise<boolean> => hasVolume(STORE);

/** A new volume belongs to root, but a folder in it can belong to somebody else. */
const giveStore = (name: string) => putFiles(name, [{ path: "models/", content: "", owner: USER }], "/store");

async function bringKeeper(note?: Notes, signal?: AbortSignal): Promise<string> {
  const { networks, env: way, at } = wayOut();
  await ensureCoreNetwork();
  await getProgram(IMAGE, note, signal);
  await removeBox(KEEPER);
  await ensureBox({
    name: KEEPER, image: IMAGE, networks, ports: at ? [] : [PORT], env: { ...env, ...way, OLLAMA_HOST: at ?? `0.0.0.0:${PORT}` }, volumes: { [STORE]: "/store" },
    user: `${USER}:${USER}`, readOnly: true, tmpfs: { "/tmp": "size=64m,mode=1777" }, memoryMb: 1_024, pids: 256, stopSeconds: 2,
  }, giveStore);
  if (!at) return answers(KEEPER);
  for (const until = Date.now() + WAKES_WITHIN_MS; Date.now() < until; await pause(300)) if (await versionOf(`http://${at}`)) return `http://${at}`;
  throw new Refusal("The program that gets the model doesn't start.", 503);
}

/** Bytes free where the models are. Only while the keeper is there. */
export async function freeInStore(): Promise<number | null> {
  const { out } = await runInBox(KEEPER, ["df", "-B1", "--output=avail", "/store"]).catch(() => ({ out: "" }));
  return Number(out.trim().split("\n").at(-1)) || null;
}

/** Throws the pieces of unfinished downloads away. They are kept as long as they can be of use. */
export async function dropPieces(): Promise<void> {
  await runInBox(KEEPER, ["sh", "-c", "rm -f /store/models/blobs/*-partial*"]);
}

/** Left behind when Switchyard ended in the middle of a download. */
export const removeKeeper = (): Promise<void> => removeBox(KEEPER);
