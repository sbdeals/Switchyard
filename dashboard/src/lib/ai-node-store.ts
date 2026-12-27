import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeAiEndpoint } from "./ai-endpoint";
import { aiProviderLabels, isAiModel, type AiNode, type AiProviderType, type AiScope } from "./ai-node";
import { findAiPreset, parseAiPlan } from "./ai-nodes/catalog";
import { openAiSecret, sealAiSecret } from "./ai-secret";
import { containsSwitchyardCredential } from "./credential-pattern";
import { exclusive, metadataDirectory, writeMetadata } from "./metadata-file";

export class AiNodeError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface AiRecord {
  node: AiNode;
  sealedKey?: string;
}

function fileFor({ projectId, environmentId }: AiScope): string {
  const directory = process.env.SWITCHYARD_AI_NODES_DIR?.trim() || metadataDirectory("ai-nodes");
  const identity = JSON.stringify([process.env.DOKPLOY_URL ?? "", projectId, environmentId]);
  return join(/* turbopackIgnore: true */ directory, `${createHash("sha256").update(identity).digest("hex")}.json`);
}

function keyContext({ projectId, environmentId, id, endpointUrl }: AiNode) {
  return JSON.stringify(["node", projectId, environmentId, id, endpointUrl]);
}

export function aiKey({ node, sealedKey }: AiRecord): string | undefined {
  if (!sealedKey) return;
  try {
    return openAiSecret(sealedKey, keyContext(node));
  } catch {
    throw new AiNodeError("Could not open the saved key. Replace or clear it before retrying.", 409);
  }
}

function position(value: unknown): AiNode["position"] {
  if (value == null) return;
  if (typeof value === "object" && Object.keys(value).length === 2 && "x" in value && "y" in value &&
      typeof value.x === "number" && typeof value.y === "number" &&
      Math.abs(value.x) <= 1_000_000 && Math.abs(value.y) <= 1_000_000) {
    return { x: value.x, y: value.y };
  }
  throw new AiNodeError("Invalid canvas position.");
}

function configuration(data: Record<string, unknown>) {
  const { name, providerType, defaultModel, fallbackModel } = data;
  if (typeof name !== "string" || !name.trim() || name.length > 100 || /\p{Cc}/u.test(name)) {
    throw new AiNodeError("Enter a node name of up to 100 characters.");
  }
  if (typeof providerType !== "string" || !Object.hasOwn(aiProviderLabels, providerType)) {
    throw new AiNodeError("Choose a supported AI provider.");
  }
  if (!isAiModel(defaultModel) || (fallbackModel != null && fallbackModel !== "" && !isAiModel(fallbackModel))) {
    throw new AiNodeError("Enter a model ID of up to 256 characters without spaces or environment expressions.");
  }
  let endpointUrl: string;
  try {
    endpointUrl = normalizeAiEndpoint(data.endpointUrl);
  } catch {
    throw new AiNodeError("Use a valid HTTP(S) base URL without credentials, query, fragment or metadata hosts.");
  }
  const plan = parseAiPlan(data.plan);
  if (data.plan != null && (!plan || !findAiPreset(plan.presetId)?.modelId)) {
    throw new AiNodeError("Choose a chat model or clear the AI plan.");
  }
  if (plan && plan.tier !== "local" && !endpointUrl.startsWith("https://")) {
    throw new AiNodeError("Use an HTTPS address for a cloud privacy goal.");
  }
  return {
    name: name.trim(), providerType: providerType as AiProviderType, endpointUrl,
    ...(plan && { plan }),
    defaultModel, fallbackModel: fallbackModel || undefined, position: position(data.position),
  };
}

const fields = ["name", "providerType", "endpointUrl", "defaultModel", "fallbackModel", "position", "apiKey", "plan"];
export function editAiNode(scope: AiScope, data: Record<string, unknown>, previous?: AiRecord): AiRecord {
  if (containsSwitchyardCredential(JSON.stringify(data))) throw new AiNodeError("Keep Switchyard credentials out of AI settings.");
  if (!Object.keys(data).length || Object.keys(data).some((key) => !fields.includes(key))) {
    throw new AiNodeError("Provide only editable AI node fields.");
  }
  const old = previous?.node;
  if (old && (scope.projectId !== old.projectId || scope.environmentId !== old.environmentId)) {
    throw new AiNodeError("AI node not found in this environment.", 404);
  }
  const config = configuration({ ...old, ...data });
  const { apiKey } = data;
  if (apiKey != null && (typeof apiKey !== "string" || !/^[!-~]{1,4096}$/.test(apiKey))) {
    throw new AiNodeError("Enter a valid key, or explicitly clear the saved key.");
  }
  const sameConnection = old && config.endpointUrl === old.endpointUrl && config.providerType === old.providerType;
  if (old?.hasApiKey && !sameConnection && apiKey === undefined) {
    throw new AiNodeError("Replace or clear the saved key before changing the endpoint or provider.");
  }
  const node: AiNode = {
    projectId: scope.projectId, environmentId: scope.environmentId, id: old?.id ?? randomUUID(), ...config,
    connectedServiceIds: old?.connectedServiceIds ?? [],
    hasApiKey: apiKey === undefined ? !!previous?.sealedKey : apiKey !== null,
    lastProbe: sameConnection && old.defaultModel === config.defaultModel && apiKey === undefined ? old.lastProbe : undefined,
  };
  // Only JSON null clears the key. Omitting it preserves the authenticated envelope.
  const sealedKey = apiKey === undefined ? previous?.sealedKey :
    apiKey === null ? undefined : sealAiSecret(apiKey, keyContext(node));
  return { node, sealedKey };
}

export async function readAiNodes(scope: AiScope): Promise<AiRecord[]> {
  try {
    const records = JSON.parse(await readFile(fileFor(scope), "utf8"));
    if (!Array.isArray(records)) throw new Error();
    const ids = new Set<string>();
    // Explicit projection keeps the public DTO separate even on a corrupted read.
    return records.map(({ node, sealedKey }: AiRecord) => {
      if (node.projectId !== scope.projectId || node.environmentId !== scope.environmentId ||
          typeof node.id !== "string" || !node.id || ids.has(node.id) || !Array.isArray(node.connectedServiceIds) ||
          !node.connectedServiceIds.every((id) => typeof id === "string") ||
          (sealedKey !== undefined && (typeof sealedKey !== "string" || !sealedKey)) ||
          node.hasApiKey !== !!sealedKey) throw new Error();
      ids.add(node.id);
      const probe = node.lastProbe;
      if (probe !== undefined && (!probe || !Array.isArray(probe.models) || !probe.models.every(isAiModel) ||
          !["online", "degraded", "offline"].includes(probe.status) ||
          typeof probe.reachable !== "boolean" || !Number.isFinite(probe.latencyMs) ||
          typeof probe.checkedAt !== "string" || !Number.isFinite(Date.parse(probe.checkedAt)) ||
          (probe.error !== undefined && typeof probe.error !== "string") ||
          (probe.hint !== undefined && typeof probe.hint !== "string"))) throw new Error();
      return {
        sealedKey,
        node: {
          projectId: scope.projectId, environmentId: scope.environmentId,
          id: node.id, ...configuration({ ...node }), hasApiKey: !!sealedKey,
          connectedServiceIds: node.connectedServiceIds,
          lastProbe: probe && {
            status: probe.status, latencyMs: probe.latencyMs, reachable: probe.reachable,
            checkedAt: probe.checkedAt, models: probe.models, error: probe.error, hint: probe.hint,
          },
        },
      };
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw new AiNodeError("Could not read AI nodes. Check dashboard storage.", 503);
  }
}

export function updateAiNodes<T>(
  scope: AiScope, edit: (records: AiRecord[]) => T | Promise<T>, options?: { wiring: boolean },
): Promise<T> {
  const file = fileFor(scope);
  return exclusive(file, async () => {
    const records = await readAiNodes(scope);
    // Check writability before changing an external service. The service and
    // the dashboard's metadata volume cannot share a transaction.
    if (options?.wiring) {
      try { await writeMetadata(file, records); }
      catch { throw new AiNodeError("Could not save connections. Check dashboard storage.", 503); }
    }
    const result = await edit(records);
    try {
      await writeMetadata(file, records);
    } catch {
      if (options?.wiring) {
        throw new AiNodeError("Service variables were applied, but the connection could not be recorded. Check dashboard storage and rewire.", 503);
      }
      throw new AiNodeError("Could not save AI nodes. Check dashboard storage and refresh before retrying.", 503);
    }
    return result;
  });
}
