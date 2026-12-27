import "server-only";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { invokeCli } from "../agent-runtime/driver-cli";
import { runModel } from "../agent-runtime/driver-http";
import { listDrivers } from "../agent-runtime/drivers";
import { toolReply } from "../agent-runtime/tools/protocol";
import { builtinDriver, isRegistryDriver, type AgentDriverSpec, type ConnectedDriverId,
  type DriverAvailability, type RegistryDriverId } from "../agent-runtime/types";
import type { CompletionPurpose, DirectCompletionPurpose } from "../ai-completion";
import { isAiModel } from "../ai-node";
import { chatWithNode } from "../ai-nodes/chat";
import { probeAiNode } from "../ai-probe";
import { contextRedactor } from "../context-graph/redact";
import { asAiNode, ConnectionError, containsCredential, saved, selected, type Choice, type RecordWithKey } from "./store";
import type { Discovery, PoolModel } from "./types";

type Option = AgentDriverSpec & DriverAvailability;

const local = [
  { name: "Ollama", port: 11434, kind: "ollama" },
  { name: "LM Studio", port: 1234, kind: "compatible" },
  { name: "llama.cpp", port: 8080, kind: "compatible" },
  { name: "vLLM", port: 8000, kind: "compatible" },
] as const;

/** No arbitrary subnet scan, ambient credentials, user prompts or model downloads. */
async function discoverLocal() {
  const hosts = ["127.0.0.1"];
  if (existsSync("/.dockerenv")) hosts.push("host.docker.internal");
  const probes = hosts.flatMap(host => local.map(async ({ name, port, kind }) => {
    const url = `http://${host}:${port}`;
    const probe = await probeAiNode(asAiNode({ name, url, kind, model: "" }), undefined, 1800);
    return probe.models.filter(id => !containsCredential(id)).slice(0, 32).map(model => ({ name, url, kind, model }));
  }));
  return (await Promise.all(probes)).flat();
}

function poolId(org: string, project: string, model: string): PoolModel["id"] {
  const digest = createHash("sha256").update(JSON.stringify([org, project, model])).digest("hex");
  return `pool-${digest.slice(0, 32)}`;
}

async function poolModels(org: string, projectId?: string): Promise<PoolModel[]> {
  if (!projectId) return [];
  const { deviceModels } = await import("../devices/inference");
  const models = await deviceModels(org, projectId);
  return [...new Set(models.filter(id => isAiModel(id) && !containsCredential(id)))]
    .map(model => ({ model, id: poolId(org, projectId, model) }));
}

export async function discover(org: string, actor: string, projectId?: string): Promise<Pick<Discovery, "drivers" | "pool" | "found">> {
  const [drivers, found, pool] = await Promise.all([listDrivers(actor), discoverLocal(), poolModels(org, projectId)]);
  return {
    found, pool,
    drivers: drivers.map(({ id, name, available, authMode }) =>
      ({ id: id as RegistryDriverId, name, available, subscription: authMode === "subscription" })),
  };
}

export async function resolveChoice(org: string, actor: string, id: unknown, projectId?: string): Promise<Choice> {
  if (id === "builtin") return { id };
  if (isRegistryDriver(id)) {
    if ((await listDrivers(actor)).some(driver => driver.id === id && driver.available)) return { id };
    throw new ConnectionError("This server connection is unavailable for your account.", 409);
  }
  if (typeof id === "string" && id.startsWith("ai-")) return { id: (await saved(org, id)).id };
  if (projectId && typeof id === "string" && id.startsWith("pool-")) {
    const pool = await poolModels(org, projectId);
    const choice = pool.find(item => item.id === id);
    if (choice) return choice;
  }
  throw new ConnectionError("Choose a connection available for this scope.", 409);
}

async function runSaved(record: RecordWithKey, instructions: string, prompt: string, purpose: DirectCompletionPurpose, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { key } = record;
  const answer = await chatWithNode(asAiNode(record), key, instructions, prompt, purpose, signal);
  if (!key) return answer;
  // The text redactor masks all JSON. Preserve a valid request for the
  // driver's per-turn gate only after checking for an echoed provider key.
  const request = toolReply(answer, purpose === "tools", key);
  if (request) return request.call ? answer : request.text;
  return contextRedactor([key])(answer);
}

async function runPool(org: string, projectId: string, choice: PoolModel, instructions: string, prompt: string,
  purpose: CompletionPurpose, signal?: AbortSignal) {
  const body = instructions + "\n" + prompt;
  if (body.length > 64_000 || poolId(org, projectId, choice.model) !== choice.id) throw new Error();
  const { runDeviceModel } = await import("../devices/inference");
  signal?.throwIfAborted();
  return runDeviceModel(org, projectId, choice.model, body, signal, purpose);
}

export async function testConnection(org: string, actor: string, id: unknown, projectId?: string, signal?: AbortSignal) {
  const started = performance.now();
  const instructions = "Reply in plain text. Do not use tools.";
  const prompt = "Reply with just the word OK.";
  try {
    signal?.throwIfAborted();
    let answer: string;
    if (isRegistryDriver(id)) {
      answer = id === "local-ollama" || id === "openai-compatible"
        ? await runModel(id, instructions, prompt, "probe", signal)
        : await invokeCli(id, actor, instructions + "\n" + prompt, signal);
    } else if (typeof id === "string" && id.startsWith("ai-")) {
      answer = await runSaved(await saved(org, id), instructions, prompt, "probe", signal);
    } else {
      const choice = await resolveChoice(org, actor, id, projectId);
      if (!projectId || !("model" in choice)) throw new ConnectionError("Choose a model to test.");
      answer = await runPool(org, projectId, choice, instructions, prompt, "probe", signal);
    }
    // Provider text and diagnostics stay out of the admin API and test history.
    signal?.throwIfAborted();
    if (!answer.trim()) throw new Error();
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    if (signal?.aborted) throw new ConnectionError("Connection test cancelled.", 409);
    if (error instanceof ConnectionError) throw error;
    throw new ConnectionError("No valid text reply. Check the loaded model, credentials and network access, then retry.", 502);
  }
}

export async function preference(org: string, projectId?: string): Promise<Option | RegistryDriverId | undefined> {
  const { choice, model, override } = await selected(org, projectId);
  if (!choice && !projectId) return;
  if (!choice || choice.id === "builtin") return builtinDriver;
  if (isRegistryDriver(choice.id)) return choice.id;
  const spec = {
    ...builtinDriver,
    id: choice.id,
    authDescription: override ? "Project AI" : "Switchyard AI",
  };
  if ("model" in choice) {
    return { ...spec, name: `Device pool · ${choice.model}`, detail: "Uses an approved device in this project." };
  }
  if (!model) return builtinDriver;
  return { ...spec, name: `${model.name} · ${model.model}`, authMode: "custom", detail: new URL(model.url).host };
}

/** Session IDs pin the exact immutable model. Re-read the verified project's
 * choice for every turn. A removed or reassigned model may only fail locally. */
export async function runSelected(
  org: string, projectId: string, id: ConnectedDriverId, instructions: string, prompt: string, signal?: AbortSignal,
  tools?: true,
) {
  const { choice, model } = await selected(org, projectId);
  if (choice?.id !== id) throw new Error();
  if ("model" in choice) return runPool(org, projectId, choice, instructions, prompt, "answer", signal);
  if (!model || model.id !== id) throw new Error();
  return runSaved(model, instructions, prompt, tools ? "tools" : "answer", signal);
}
