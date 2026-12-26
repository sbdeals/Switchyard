import "server-only";
import { lookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isAiAddressAllowed, normalizeAiEndpoint, openAiBaseUrl } from "./ai-endpoint";
import { isAiModel, type AiNode, type AiProbe } from "./ai-node";

const TIMEOUT_MS = 6000;
const MAX_BYTES = 1024 * 1024;
const MAX_MODELS = 512;

// Resolve at connect time using the OS (including Docker's /etc/hosts). Give
// the socket only checked addresses, preserving the original Host and TLS SNI.
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, answers) => {
    if (error || !answers.length || answers.some(({ address }) => !isAiAddressAllowed(address))) {
      return callback(error ?? new Error("Disallowed AI endpoint"), "");
    }
    if (options.all) callback(null, answers);
    else callback(null, answers[0].address, answers[0].family);
  });
};

function requestModels(node: AiNode, signal: AbortSignal, apiKey?: string): Promise<IncomingMessage> {
  const url = new URL(node.providerType === "ollama"
    ? `${normalizeAiEndpoint(node.endpointUrl)}/api/tags`
    : `${openAiBaseUrl(node.endpointUrl)}/models`);
  const headers: Record<string, string> = { Accept: "application/json", "Accept-Encoding": "identity" };
  if (node.providerType === "anthropic-compatible") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  // Never redirect, reuse a connection, or forward the dashboard's headers.
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, { headers, lookup: checkedLookup, signal, agent: false, rejectUnauthorized: true }, resolve);
    req.on("error", reject);
    // An upgrade bypasses the normal response callback.
    req.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new InvalidModelList());
    });
    req.end();
  });
}

class InvalidModelList extends Error {}

async function readModels(response: IncomingMessage, node: AiNode, apiKey?: string): Promise<string[]> {
  const encoding = response.headers["content-encoding"];
  if ((encoding && encoding !== "identity") || Number(response.headers["content-length"]) > MAX_BYTES) {
    throw new InvalidModelList();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new InvalidModelList();
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const ollama = node.providerType === "ollama";
  const rows = ollama ? body?.models : body?.data;
  if (!Array.isArray(rows)) throw new InvalidModelList();
  const models = new Set<string>();
  for (const row of rows) {
    const id = ollama ? (isAiModel(row?.name) ? row.name : row?.model) : row?.id;
    // Only model IDs leave this boundary. Discard reflected credentials.
    if (!isAiModel(id) || (apiKey && id.includes(apiKey))) continue;
    // Keep the selected model visible even at the end of a large catalog.
    if (models.size < MAX_MODELS) models.add(id);
    else if (id === node.defaultModel && !models.has(id)) return [...models].slice(0, -1).concat(id);
  }
  return [...models];
}

export async function probeAiNode(node: AiNode, apiKey?: string): Promise<AiProbe> {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: IncomingMessage | undefined;
  const timing = () => ({
    reachable: Boolean(response),
    latencyMs: Math.round(performance.now() - start),
    checkedAt: new Date().toISOString(),
  });
  const offline = (error: string, hint: string): AiProbe => ({
    ...timing(), status: "offline", models: [], error, hint,
  });
  try {
    response = await requestModels(node, controller.signal, apiKey);
    const status = response.statusCode ?? 0;
    if (status === 401 || status === 403) {
      return offline(`Authentication failed (HTTP ${status}).`, "Check the API key and its permission to list models.");
    }
    if (status < 200 || status >= 300) {
      return offline(`Model discovery failed (HTTP ${status}).`, "Check the provider and use its direct base URL without redirects.");
    }
    const models = await readModels(response, node, apiKey);
    if (!models.includes(node.defaultModel)) {
      return {
        ...timing(), models, status: "degraded",
        error: models.length ? "Default model not found." : "No models loaded.",
        hint: models.length ? "Choose a discovered model or load the default model." : "Load a model on the provider and test again.",
      };
    }
    return { ...timing(), models, status: "online" };
  } catch (error) {
    // Upstream errors and parse failures may contain URLs, headers or bodies.
    if (controller.signal.aborted) return offline("Connection timed out.", "Check network access and provider load, then retry.");
    if (error instanceof InvalidModelList || error instanceof SyntaxError) {
      return offline("Invalid model list.", "Check the provider and endpoint. Use uncompressed JSON up to 1 MiB.");
    }
    return offline("Cannot reach the provider.", "Check the port, Docker host or Tailscale connection from the dashboard.");
  } finally {
    clearTimeout(timer);
    response?.destroy();
  }
}
