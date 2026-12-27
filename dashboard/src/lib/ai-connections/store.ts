import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { validateDriverEndpoint } from "../agent-runtime/driver-http";
import { isAgentDriver, type AgentDriverId } from "../agent-runtime/types";
import { normalizeAiEndpoint } from "../ai-endpoint";
import { isAiModel } from "../ai-node";
import { openAiSecret, sealAiSecret } from "../ai-secret";
import { containsSwitchyardCredential } from "../credential-pattern";
import { exclusive, metadataDirectory, writeMetadata } from "../metadata-file";
import type { ConnectionsView, Endpoint, PoolModel, SavedModel } from "./types";

export class ConnectionError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export type RecordWithKey = SavedModel & { key?: string };
export type Choice = { id: Exclude<AgentDriverId, PoolModel["id"]> } | PoolModel;
type Preference = { projectId?: string; choice: Choice };
interface State {
  models: RecordWithKey[];
  preferences: Preference[];
}

function fileFor(org: string) {
  const directory = metadataDirectory("ai-connections");
  const id = createHash("sha256").update(JSON.stringify([process.env.DOKPLOY_URL, org])).digest("hex");
  return join(/* turbopackIgnore: true */ directory, id + ".json");
}

const context = (org: string) => JSON.stringify(["ai-connections", 1, org]);

export function asAiNode({ model, url, kind }: Endpoint) {
  const providers = {
    ollama: "ollama", compatible: "openai-compatible", messages: "anthropic-compatible",
  } as const;
  return { defaultModel: model, endpointUrl: url, providerType: providers[kind] };
}

// Labels and discovered IDs are visible outside the connection form.
export function containsCredential(value: string) {
  return containsSwitchyardCredential(value) || /\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{20,}/i.test(value);
}

// Seal the full record so swapping a destination, key, model or choice between
// workspaces fails authentication. Read/write only encrypted envelopes on disk.
async function read(org: string): Promise<State> {
  let bytes: string;
  try {
    bytes = await readFile(fileFor(org), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { models: [], preferences: [] };
    throw error;
  }
  try {
    const envelope = JSON.parse(bytes);
    if (typeof envelope !== "string") throw new Error();
    return JSON.parse(openAiSecret(envelope, context(org)));
  } catch {
    throw new ConnectionError("Could not open AI connections. Check dashboard storage and the session secret.", 503);
  }
}

function change<T>(org: string, edit: (state: State) => T): Promise<T> {
  const file = fileFor(org);
  return exclusive(file, async () => {
    // Next processes sharing a volume must agree on one writer before
    // reading the snapshot. Otherwise a stale selection can restore a key
    // that another writer has already removed. Never steal an orphaned lock.
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const lock = file + ".lock";
    const handle = await open(lock, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new ConnectionError("AI settings are busy. Refresh and try again.", 409);
      throw error;
    });
    try {
      await handle.close();
      const state = await read(org);
      const result = edit(state);
      await writeMetadata(file, sealAiSecret(JSON.stringify(state), context(org)));
      return result;
    } finally {
      await unlink(lock);
    }
  });
}

export function endpoint(input: unknown, key?: string): string {
  try {
    const url = new URL(normalizeAiEndpoint(input));
    if (url.protocol === "https:") return url.href.replace(/\/+$/, "");
    // HTTP is only for literal private hosts or Docker's local gateway.
    if (url.hostname !== "host.docker.internal") {
      url.hostname = validateDriverEndpoint(url.origin).hostname;
    }
    if (key && !["127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new ConnectionError("Use HTTPS or a private IP without credentials, query or fragment. Keys require HTTPS or loopback.");
  }
}

export function parseModel(input: Record<string, unknown>): RecordWithKey {
  const { kind, name, model, key } = input;
  if (kind !== "ollama" && kind !== "compatible" && kind !== "messages") throw new ConnectionError("Choose a supported protocol.");
  if (!isAiModel(model)) throw new ConnectionError("Enter the model ID without spaces, up to 256 characters.");
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new ConnectionError("Choose a display name up to 80 characters.");
  }
  if (key !== undefined && (typeof key !== "string" || !/^[!-~]{1,4096}$/.test(key) || containsSwitchyardCredential(key))) {
    throw new ConnectionError("Enter a provider key without spaces or line breaks.");
  }
  const url = endpoint(input.url, key);
  if ([name, model, url].some(text => containsCredential(text) || (key && text.includes(key)))) {
    throw new ConnectionError("Keep the key out of the displayed fields.");
  }
  return { id: `ai-${randomBytes(16).toString("hex")}`, name: name.trim(), url, model, kind, key, hasKey: !!key };
}

export function publicModel({ id, kind, name, model, url, hasKey }: SavedModel): SavedModel {
  return { id, kind, name, model, url, hasKey };
}

export async function view(org: string, projects: { projectId: string; name: string }[]): Promise<ConnectionsView> {
  const { models, preferences } = await read(org);
  const selection = (id?: string) => preferences.find(item => item.projectId === id)?.choice;
  return {
    models: models.map(publicModel),
    defaultId: selection()?.id,
    projects: projects.map(({ projectId, name }) => {
      const choice = selection(projectId);
      return { projectId, name, id: choice?.id, poolModel: choice && "model" in choice ? choice.model : undefined };
    }),
  };
}

export async function selected(org: string, projectId?: string) {
  const state = await read(org);
  const override = projectId && state.preferences.find(item => item.projectId === projectId);
  const choice = (override || state.preferences.find(item => !item.projectId))?.choice;
  return { choice, model: state.models.find(item => item.id === choice?.id), override: !!override };
}

export async function saved(org: string, id: string) {
  const record = (await read(org)).models.find(item => item.id === id);
  if (!record) throw new ConnectionError("Connection unavailable. Refresh the list.", 409);
  return record;
}

export function connect(org: string, record: RecordWithKey) {
  return change(org, state => {
    if (state.models.length >= 128) throw new ConnectionError("Remove an unused connection before adding another.");
    if (state.models.some(item => item.name === record.name && item.model === record.model)) {
      throw new ConnectionError("That name and model are already saved. Choose another name.", 409);
    }
    state.models.push(record);
    return publicModel(record);
  });
}

export function remove(org: string, id: string) {
  return change(org, state => {
    const index = state.models.findIndex(item => item.id === id);
    if (index < 0) throw new ConnectionError("Connection unavailable. Refresh the list.", 409);
    state.models.splice(index, 1);
    // Never fall through to an inherited external model after removal.
    for (const item of state.preferences) if (item.choice.id === id) item.choice = { id: "builtin" };
  });
}

export function select(org: string, projectId: string | undefined, choice: Choice | null) {
  return change(org, state => {
    if (choice && (!isAgentDriver(choice.id) || (choice.id.startsWith("pool-") && !projectId) ||
        (choice.id.startsWith("ai-") && !state.models.some(item => item.id === choice.id)))) {
      throw new ConnectionError("Choose an available model.", 409);
    }
    state.preferences = state.preferences.filter(item => item.projectId !== projectId);
    if (choice) state.preferences.push({ projectId, choice });
  });
}
