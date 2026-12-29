/**
 * The programs that run a model on the owner's computer. On Linux it is our
 * own, in a closed box. A Mac or a Windows computer only lets its own programs
 * use the graphics chip, so there we work with one the owner has.
 */
import "server-only";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import { bringEngine, dropPieces, endedForMemory, engineAddress, freeInStore, hasStore, restEngine, withKeeper } from "./box";
import { CONTEXT, isOwnName, LEAST_CONTEXT, MODELS, nameOf, ownName, type Model } from "./catalog";
import { COMPUTER, lookAtMachine } from "./machine";
import { DownloadError, getModel, listHere, loadedNow, loadModel, makeModel, passesOn, removeModel, unloadModel, versionOf } from "./ollama";
import type { EngineKind } from "./types";
import { ask, linesOf, open, textOf } from "./web";

export interface Found {
  id: string;
  name: string;
  /** Null: it doesn't say. */
  bytes: number | null;
  vision: boolean;
  /** Why it can't be the assistant's brain, for the owner. */
  whyNot?: string;
}

export interface Hooks {
  signal: AbortSignal;
  /** `checking`: all of it is here and is being looked over. */
  progress(bytes: number, checking: boolean): void;
  note(text: string): void;
}

export interface Engine {
  kind: EngineKind;
  name: string;
  there(): Promise<boolean>;
  /** What it has that can hold a conversation. */
  found(): Promise<Found[]>;
  /** Gets a model. Null: that is done in the program itself. */
  get: ((model: Model, hooks: Hooks) => Promise<void>) | null;
  /** Under which name a model that is here is asked, with everything prepared for that. */
  take(id: string): Promise<string>;
  /** Loads it, with room for long conversations. */
  wake(model: string, needs: number, how: { signal?: AbortSignal; note?(text: string): void }): Promise<void>;
  /** Null: the engine isn't there (anymore). */
  awake(model: string): Promise<boolean | null>;
  /** The owner works with another model there, so ours shouldn't push it out. */
  taken?(model: string): Promise<boolean>;
  /** The address for /chat/completions, for this model. */
  chat(model: string): Promise<string>;
  /** Gives the memory back. */
  rest(model: string): Promise<void>;
  /** `id`: as `found` tells it. */
  remove(id: string): Promise<void>;
}

/** Where they answer, seen from a container on a Mac or a Windows computer. */
export const PLACES = { ollama: `http://${COMPUTER}:11434`, lmstudio: `http://${COMPUTER}:1234`, docker: "http://model-runner.docker.internal" };

const LEAST_FREE = 1024 ** 3;
const LOOK_AT_DISK_MS = 5_000;
/** Seconds. As long as something arrives, it begins again with the first one. */
const PAUSES = [2, 5, 10, 20, 30];
export const patience = { unit: 1_000 };

const NO_TOOLS = "It can't use tools, so it can't look after your apps.";
const TOO_SHORT = "It forgets too quickly: it can't hold a long enough conversation.";
const PASSES_ON = "It isn't on this computer: Ollama passes the questions on to its own servers.";

const pause = (seconds: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, seconds * patience.unit);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/** Goes on where it broke off. `free` and `drop`: where the disk is ours to look after. */
async function download(at: string, { id, bytes }: Model, { signal, progress, note }: Hooks, disk?: { free(): Promise<number | null>; drop(): Promise<void> }): Promise<void> {
  const full = new AbortController();
  const watch = disk && setInterval(() => void disk.free().then((free) => { if (free !== null && free < LEAST_FREE) full.abort(); }), LOOK_AT_DISK_MS);
  let tries = 0;
  let most = 0;
  try {
    for (;;) {
      try {
        return await getModel(at, id, bytes, {
          signal: AbortSignal.any([signal, full.signal]),
          onProgress(now, checking) { if (now > most) { most = now; tries = 0; } progress(now, checking); },
        });
      } catch (error) {
        signal.throwIfAborted();
        if (full.signal.aborted || (error instanceof DownloadError && /disk/.test(error.message))) {
          if (disk) { await disk.drop(); progress(0, false); }
          throw new Refusal(`Your disk is nearly full, so the download was stopped${disk ? " and what was here already is gone again" : ""}. Make some room, then get it again.`);
        }
        if (!(error instanceof DownloadError)) throw error;
        if (!error.again || tries >= PAUSES.length) throw new Refusal(error.message);
        note("The connection broke off. Trying again");
        await pause(PAUSES[tries++], signal);
      }
    }
  } finally {
    clearInterval(watch);
  }
}

/** Small bites bring back what was read before, but they make a graphics card slow. */
const settings = (card: boolean): Record<string, number> => ({ num_ctx: CONTEXT, ...(card ? {} : { num_batch: 256 }) });

const own: Engine = {
  kind: "own", name: "Switchyard's own engine",
  there: async () => true,
  found: async () => getSettings("brain").here.flatMap((id) => { const model = modelOf(id); return model ? [{ id, name: model.name, bytes: model.bytes, vision: model.vision ?? false }] : []; }),
  async get(model, hooks) {
    const { card } = await lookAtMachine();
    await withKeeper(async (at) => {
      await download(at, model, hooks, { free: freeInStore, drop: dropPieces });
      await makeModel(at, ownName(model.id), model.id, settings(Boolean(card?.usable)));
    }, { signal: hooks.signal, note: hooks.note, onWait: () => hooks.note("Waits until the other one is here") });
    keepInMind(model.id, true);
  },
  take: async (id) => ownName(id),
  async wake(model, needs, { signal, note }) {
    if (await endedForMemory()) await restEngine();
    try {
      // After everything was put back on another computer: copies leave the models out.
      if (!(await hasStore())) {
        changeSettings("brain", { here: [] });
        throw notHere();
      }
      await load(await bringEngine(needs, { note, signal }), model, signal);
    } catch (error) {
      if (error instanceof Refusal && error.status === 404) changeSettings("brain", { here: getSettings("brain").here.filter((id) => ownName(id) !== model) });
      throw error;
    }
  },
  async awake(model) {
    const at = await engineAddress();
    if (!at) return null;
    // The engine doesn't notice, and goes on listing the model.
    if (await endedForMemory()) return false;
    const loaded = await loadedNow(at).catch(() => null);
    return loaded && loaded.some(({ id }) => id === model);
  },
  async chat() {
    const at = await engineAddress();
    if (!at) throw new Refusal("The model isn't awake.", 503);
    return `${at}/v1`;
  },
  rest: () => restEngine(),
  async remove(id) {
    await withKeeper(async (at) => { await removeModel(at, ownName(id)); await removeModel(at, id); });
    keepInMind(id, false);
  },
};

function keepInMind(id: string, here: boolean): void {
  const others = getSettings("brain").here.filter((one) => one !== id);
  changeSettings("brain", { here: here ? [...others, id] : others });
}

const notHere = () => new Refusal("The model isn't here anymore. Get it again.", 404);

async function load(at: string, model: string, signal?: AbortSignal): Promise<void> {
  await loadModel(at, model, signal).catch((error: Error & { status?: number }) => {
    signal?.throwIfAborted();
    if (error.status === 404) throw notHere();
    if (/resource limitations|unexpectedly stopped|system memory/i.test(error.message)) throw new NoMemory();
    throw error;
  });
}

/** There isn't enough memory for it. The message says how much is missing, if that is known. */
export class NoMemory extends Error {
  constructor(numbers = "") { super(numbers); }
}

const ollama: Engine = {
  kind: "ollama", name: "Ollama",
  there: async () => (await versionOf(PLACES.ollama)) !== null,
  found: async () => (await listHere(PLACES.ollama)).filter(({ id }) => !isOwnName(id)).map(({ id, bytes, vision, tools, contextLength, passesOn: away }) => ({
    id, name: nameOf(id), bytes, vision, ...(away ? { whyNot: PASSES_ON } : !tools ? { whyNot: NO_TOOLS } : contextLength && contextLength < LEAST_CONTEXT ? { whyNot: TOO_SHORT } : {}),
  })),
  get: (model, hooks) => download(PLACES.ollama, model, hooks),
  async take(id) {
    if (await passesOn(PLACES.ollama, id)) throw new Refusal(PASSES_ON);
    await makeModel(PLACES.ollama, ownName(id), id, settings(true));
    return ownName(id);
  },
  async wake(model, _, { signal }) {
    await load(PLACES.ollama, model, signal);
    const now = (await loadedNow(PLACES.ollama)).find(({ id }) => id === model);
    if (now && now.contextLength < LEAST_CONTEXT) throw new Refusal("Ollama gives this model too little room for a conversation. Choose another one.");
    if (now && now.onCard < now.bytes / 2) {
      await makeModel(PLACES.ollama, model, model, settings(false));
      await load(PLACES.ollama, model, signal);
    }
  },
  awake: (model) => loadedNow(PLACES.ollama).then((loaded) => loaded.some(({ id }) => id === model), () => null),
  taken: async (model) => (await loadedNow(PLACES.ollama)).some(({ id }) => id !== model),
  async chat(model) {
    // Also when another one was put in its place since.
    if (await passesOn(PLACES.ollama, model)) throw new Refusal(`${nameOf(model)} isn't here anymore, or it would pass your questions on. Get it again, or choose another one.`, 409);
    return `${PLACES.ollama}/v1`;
  },
  rest: (model) => unloadModel(PLACES.ollama, model),
  async remove(id) {
    // Once its name is gone, nobody could send it to sleep any more.
    await unloadModel(PLACES.ollama, ownName(id)).catch(() => {});
    await removeModel(PLACES.ollama, ownName(id));
    await removeModel(PLACES.ollama, id);
  },
};

interface StudioModel { type: string; key: string; display_name?: string; size_bytes?: number; loaded_instances?: { id: string; config?: { context_length?: number } }[]; max_context_length?: number; capabilities?: { vision?: boolean; trained_for_tool_use?: boolean } }

async function studio<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const { status, json, text } = await ask<T>(PLACES.lmstudio + path, { body, signal, ...(body ? {} : { timeoutMs: 5_000 }) });
  if (status === 401) throw new Refusal("LM Studio asks for a token. Switch that off in its settings for the local server, then try again.");
  if (status >= 300 || !json) throw new Error(`LM Studio answered ${status}: ${text.slice(0, 300)}`);
  return json;
}
const studioModels = async () => (await studio<{ models?: StudioModel[] }>("/api/v1/models")).models ?? [];

const lmstudio: Engine = {
  kind: "lmstudio", name: "LM Studio", get: null,
  there: async () => { const answer = await ask(`${PLACES.lmstudio}/api/v1/models`, { timeoutMs: 3_000 }).catch(() => null); return answer?.status === 401 || Array.isArray((answer?.json as { models?: unknown } | null)?.models); },
  found: async () => (await studioModels()).filter(({ type }) => type === "llm").map(({ key, display_name, size_bytes, max_context_length, capabilities }) => ({
    id: key, name: display_name ?? key, bytes: size_bytes ?? null, vision: capabilities?.vision ?? false,
    ...(capabilities?.trained_for_tool_use === false ? { whyNot: NO_TOOLS } : max_context_length && max_context_length < LEAST_CONTEXT ? { whyNot: TOO_SHORT } : {}),
  })),
  take: async (id) => id,
  async wake(model, _, { signal }) {
    const instances = (await studioModels()).find(({ key }) => key === model)?.loaded_instances ?? [];
    if (instances.some(({ config }) => (config?.context_length ?? 0) >= LEAST_CONTEXT)) return;
    for (const { id } of instances) await studio("/api/v1/models/unload", { instance_id: id });
    await studio("/api/v1/models/load", { model, context_length: CONTEXT }, signal);
  },
  // The owner may have opened it by hand, with the little room that LM Studio usually gives. Then it has to be loaded again.
  awake: (model) => studioModels().then((models) => (models.find(({ key }) => key === model)?.loaded_instances ?? [])
    .some(({ config }) => (config?.context_length ?? LEAST_CONTEXT) >= LEAST_CONTEXT), () => null),
  chat: async () => `${PLACES.lmstudio}/v1`,
  async rest(model) {
    for (const { id } of (await studioModels()).find(({ key }) => key === model)?.loaded_instances ?? []) await studio("/api/v1/models/unload", { instance_id: id });
  },
  remove: async () => { throw new Refusal("Remove it in LM Studio."); },
};

const plainDocker = (id: string) => id.replace(/^docker\.io\//, "");

const docker: Engine = {
  kind: "docker", name: "Docker's model runner",
  there: async () => /Docker Model Runner/.test((await ask(`${PLACES.docker}/`, { timeoutMs: 3_000 }).catch(() => null))?.text ?? ""),
  async found() {
    const { json } = await ask<{ data?: { id: string }[] }>(`${PLACES.docker}/engines/v1/models`, { timeoutMs: 10_000 });
    return (json?.data ?? []).map(({ id }) => {
      const model = modelOf(plainDocker(id));
      return { id: model?.id ?? plainDocker(id), name: model?.name ?? plainDocker(id), bytes: model?.bytes ?? null, vision: model?.vision ?? false };
    });
  },
  async get(model, { signal, progress }) {
    if (!model.docker) throw new Refusal("Docker's library doesn't have this model.");
    const answer = await open(`${PLACES.docker}/models/create`, { body: { from: model.docker }, headers: { accept: "application/json" }, signal });
    if (answer.statusCode !== 200) throw new Refusal(`Docker can't get this model. It says: ${(await textOf(answer)).trim().slice(0, 200)}`);
    const parts = new Map<string, number>();
    let last = "";
    for await (const line of linesOf(answer)) {
      if (!line.trim()) continue;
      const { type, message, layer } = JSON.parse(line) as { type: string; message?: string; layer?: { id: string; current: number } };
      last = type;
      if (type === "error") throw new Refusal(`Docker can't get this model. It says: ${message ?? "nothing more"}`);
      if (layer) parts.set(layer.id, layer.current);
      progress(Math.min(model.bytes, [...parts.values()].reduce((sum, one) => sum + one, 0)), type === "success");
    }
    if (last !== "success") throw new Refusal("The download broke off. What is here already stays, so it goes on from there when you get it again.");
  },
  take: async (id) => modelOf(id)?.docker ?? id,
  async wake(model, _, { signal }) {
    const { status, text } = await ask(`${PLACES.docker}/engines/_configure`, { body: { model, "context-size": CONTEXT }, signal });
    if (status >= 300) throw new Error(`Docker's model runner answered ${status}: ${text.slice(0, 300)}`);
  },
  // It lets a model sleep after a few minutes, and wakes it with the next question by itself.
  awake: () => docker.there().then((there) => there || null),
  chat: async () => `${PLACES.docker}/engines/v1`,
  rest: async (model) => { await ask(`${PLACES.docker}/engines/unload`, { body: { models: [model] } }); },
  async remove(id) {
    const { status, text } = await ask(`${PLACES.docker}/models/${modelOf(id)?.docker ?? id}`, { method: "DELETE" });
    if (status >= 300 && status !== 404) throw new Error(`Docker's model runner answered ${status}: ${text.slice(0, 300)}`);
  },
};

export const ENGINES: Record<EngineKind, Engine> = { own, ollama, lmstudio, docker };

/** The one to work with. Null: this is a Mac or a Windows computer without any. */
export async function findEngine(): Promise<Engine | null> {
  if (!(await lookAtMachine()).inside) return own;
  const there = (await Promise.all([ollama, lmstudio, docker].map(async (engine) => ((await engine.there()) ? engine : null)))).filter((engine) => engine !== null);
  // One that can get models, or at least has some.
  for (const engine of there) if (engine.get || (await engine.found().catch(() => [])).some(({ whyNot }) => !whyNot)) return engine;
  return there[0] ?? null;
}

export const modelOf = (id: string): Model | undefined => MODELS.find((model) => model.id === id || model.docker === id);
