/** Speaks with Ollama: our own, or the one the owner has on their Mac or Windows computer. */
import "server-only";
import { ask, linesOf, open, textOf } from "./web";

const QUICKLY = 10_000;

interface Entry {
  name: string; size: number; remote_host?: string; remote_model?: string; capabilities?: string[];
  details?: { context_length?: number };
}

export interface Here {
  id: string;
  bytes: number;
  vision: boolean;
  tools: boolean;
  contextLength: number;
  /** It isn't on this computer: the question goes on to somebody else's. */
  passesOn: boolean;
}

/** "x" and "x:latest" are the same one. */
export const plain = (name: string): string => name.replace(/:latest$/, "");

/** Null: there is no Ollama. */
export async function versionOf(base: string, timeoutMs = 3_000): Promise<string | null> {
  const answer = await ask<{ version?: unknown }>(`${base}/api/version`, { timeoutMs }).catch(() => null);
  return answer?.status === 200 && typeof answer.json?.version === "string" ? answer.json.version : null;
}

async function entries(base: string): Promise<Entry[]> {
  const { status, json } = await ask<{ models?: Entry[] }>(`${base}/api/tags`, { timeoutMs: QUICKLY });
  if (status !== 200 || !Array.isArray(json?.models)) throw new Error(`The engine answered ${status} when it was asked for its models.`);
  return json.models;
}

const isRemote = ({ name, remote_host, remote_model }: Entry) => Boolean(remote_host || remote_model) || /[:-]cloud$/.test(plain(name));

/** Everything that can hold a conversation. */
export async function listHere(base: string): Promise<Here[]> {
  return (await entries(base))
    .filter(({ capabilities }) => !capabilities || capabilities.includes("completion"))
    .map((entry) => ({
      id: plain(entry.name), bytes: entry.size, vision: entry.capabilities?.includes("vision") ?? false, tools: entry.capabilities?.includes("tools") ?? true,
      contextLength: entry.details?.context_length ?? 0, passesOn: isRemote(entry),
    }));
}

/** Whether a question to this model leaves the computer. When in doubt: yes. */
export async function passesOn(base: string, model: string): Promise<boolean> {
  const found = (await entries(base)).filter(({ name }) => plain(name) === plain(model));
  return found.length !== 1 || isRemote(found[0]);
}

export class DownloadError extends Error {
  /** Trying again can help. What is here already stays, and it goes on from there. */
  constructor(message: string, readonly again: boolean) { super(message); }
}

function explain(error: string): DownloadError {
  if (/file does not exist|not found/i.test(error)) return new DownloadError("This model isn't in the library (anymore).", false);
  if (/no space left|disk quota/i.test(error)) return new DownloadError("The disk is full.", false);
  if (/newer version of ollama/i.test(error)) return new DownloadError("Your Ollama is too old for this model. Update it, then get the model again.", false);
  return new DownloadError("The download broke off. What is here already stays, so it goes on from there when you get it again.", true);
}

export interface Getting { signal?: AbortSignal; /** `checking`: everything is here and is being looked over. */ onProgress?(bytes: number, checking: boolean): void }

/** `bytes`: how much it will be, as far as is known. Resolves when the model is complete. */
export async function getModel(base: string, model: string, bytes: number, { signal, onProgress }: Getting): Promise<void> {
  const parts = new Map<string, number>();
  let last = "";
  try {
    const answer = await open(`${base}/api/pull`, { body: { model }, signal });
    if (answer.statusCode !== 200) throw explain(await textOf(answer));
    for await (const line of linesOf(answer)) {
      if (!line.trim()) continue;
      const { status = "", error, digest, completed = 0 } = JSON.parse(line) as { status?: string; error?: string; digest?: string; completed?: number };
      if (error) throw explain(error);
      last = status;
      if (digest) parts.set(digest, Math.max(parts.get(digest) ?? 0, completed));
      const checking = !digest && parts.size > 0;
      // It doesn't always tell the last bit.
      onProgress?.(checking ? bytes : Math.min(bytes, [...parts.values()].reduce((sum, one) => sum + one, 0)), checking);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error instanceof DownloadError ? error : explain(String(error));
  }
  if (last !== "success") throw explain("it ended early");
}

async function change(url: string, body: unknown, method?: string, signal?: AbortSignal): Promise<void> {
  const { status, text } = await ask(url, { method, body, signal });
  if (status !== 200) throw Object.assign(new Error(`The engine answered ${status}: ${text.slice(0, 300)}`), { status });
}

/** The same model under a name of ours, with settings the normal way of asking can't carry. Takes no extra room. */
export const makeModel = (base: string, name: string, from: string, parameters: Record<string, number>): Promise<void> =>
  change(`${base}/api/create`, { model: name, from, parameters, stream: false });

/** Reads it from the disk into the memory. There it stays, also after questions that don't say how long: otherwise it would sleep after five minutes and forget what it has read. */
export const loadModel = (base: string, model: string, signal?: AbortSignal): Promise<void> => change(`${base}/api/generate`, { model, keep_alive: -1, stream: false }, undefined, signal);

/** Gives the memory back. */
export const unloadModel = (base: string, model: string): Promise<void> => change(`${base}/api/generate`, { model, keep_alive: 0, stream: false });

export async function removeModel(base: string, model: string): Promise<void> {
  await change(`${base}/api/delete`, { model }, "DELETE").catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
}

export interface Loaded { id: string; bytes: number; /** Bytes of it on a graphics card. */ onCard: number; contextLength: number }

export async function loadedNow(base: string): Promise<Loaded[]> {
  const { json } = await ask<{ models?: { name: string; size: number; size_vram?: number; context_length?: number }[] }>(`${base}/api/ps`, { timeoutMs: QUICKLY });
  return (json?.models ?? []).map(({ name, size, size_vram, context_length }) => ({ id: plain(name), bytes: size, onCard: size_vram ?? 0, contextLength: context_length ?? 0 }));
}
