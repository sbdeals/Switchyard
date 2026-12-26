import { dump } from "js-yaml";
import { composeBlueprint } from "./composer.ts";
import { compileBlueprint } from "./planner.ts";
import { httpUrl, invalid, isRecord } from "./schema.ts";
import type { Blueprint, BlueprintPreview } from "./types.ts";

const instructions = [
  "Return exactly one JSON object for a Switchyard deployment. No Markdown, comments or credentials.",
  "Required: version: 1, name and description strings, databases and services arrays.",
  "Optional: archetype, tags (strings), inputs, connections, postDeployNotes (actionable strings).",
  "Every resource has unique id (letter then alphanumerics or hyphens), name, optional env map of strings and notes.",
  "Database: kind postgres|mysql|mariadb|mongo|redis, optional dockerImage, databaseName, databaseUser.",
  'Service: source {"type":"docker","image":"public-image:tag"} or {"type":"github","repo":"owner/repo"},',
  "role input|ai|worker|api|dashboard|automation|media|web, port number, optional healthCheck {path,intervalSeconds},",
  "volumes [{name,mountPath}], domains [{host,port,https}] only for explicitly requested public endpoints.",
  "Input: key, label, type string|url|domain|email|secret|number|boolean, optional required boolean and nonsecret default.",
  "Use ${{secret:32}} or ${{input.KEY}} in env. Use ${{id.VAR}} to reference a declared service variable or",
  "internal BASE_URL, Postgres DATABASE_URL or Redis REDIS_URL. Never hardcode secrets.",
  "Connections are {from,to,label,envVar} from provider to consumer. No cycles.",
].join("\n");

type AiEndpoint = "OLLAMA_BASE_URL" | "OPENAI_API_BASE_URL";

async function modelBlueprint(prompt: string, config: unknown, aiEndpoint?: AiEndpoint): Promise<Blueprint> {
  if (!isRecord(config) || typeof config.url !== "string") throw new Error();
  const url = httpUrl(config.url);
  if (!url || !/^https?:\/\/[^/?#]+(?:\/(?:v1(?:\/chat\/completions)?\/?)?)?$/i.test(config.url)) throw new Error();
  url.pathname = "/v1/chat/completions";
  const { apiKey, model = "local-model" } = config;
  if (typeof model !== "string" || !model.trim() || model.length > 256 ||
      (apiKey !== undefined && (typeof apiKey !== "string" || /[\r\n]/.test(apiKey)))) throw new Error();
  // Supply only the input names. The configured endpoint and model are private
  // to the target environment and are bound after generation.
  const system = aiEndpoint
    ? `${instructions}\nUse existing inference. Declare a URL input ${aiEndpoint} and string input AI_MODEL. Reference both in a service's env.`
    : instructions;
  const response = await fetch(url.href, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({
      model, temperature: 0, response_format: { type: "json_object" },
      messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
    }),
  });
  if (!response.ok || !response.body) throw new Error();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > 1_000_000) {
      await reader.cancel();
      throw new Error();
    }
  }
  const content: unknown = JSON.parse(text + decoder.decode()).choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error();
  const candidate: unknown = JSON.parse(content);
  if (!isRecord(candidate) || (apiKey && JSON.stringify(candidate).includes(apiKey))) throw new Error();
  const { blueprint, plan, nodes } = compileBlueprint(candidate);
  if (aiEndpoint) {
    const endpoint = blueprint.inputs.find(({ key }) => key === aiEndpoint);
    const modelInput = blueprint.inputs.find(({ key }) => key === "AI_MODEL");
    const connected = blueprint.services.some(({ env }) => {
      const values = Object.values(env ?? {});
      return values.includes(`\${{input.${aiEndpoint}}}`) && values.includes("${{input.AI_MODEL}}");
    });
    if (!connected || endpoint?.type !== "url" || modelInput?.type !== "string") throw new Error();
  }
  // The template itself is exportable. Don't publish a literal model-created
  // password in it, even if the dry run would have masked the value.
  for (const { id, env } of plan.resources) {
    for (const { key, secret } of env) {
      if (secret && !/^\$\{\{[^{}]+\}\}$/.test(nodes.get(id)!.env[key]!)) throw new Error();
    }
  }
  // A generated Compose file could request privileged containers or bind
  // host files. Reserve raw Compose for reviewed imports and bundled modules.
  if (blueprint.services.some((service) => service.source.type === "compose")) throw new Error();
  return blueprint;
}

export async function prepareBlueprint(options: {
  prompt?: unknown; blueprint?: unknown; inputs?: unknown; llm?: unknown; aiEndpoint?: AiEndpoint;
}): Promise<BlueprintPreview> {
  const { prompt, inputs } = options;
  let raw = options.blueprint;
  let fallback = false;
  if ((prompt === undefined) === (raw === undefined)) invalid("$", "Supply exactly one prompt or blueprint.");
  if (prompt !== undefined) {
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 8000) invalid("prompt", "Enter a description up to 8,000 characters.");
    const url = process.env.SWITCHYARD_BLUEPRINT_LLM_URL;
    // Select the entire config together. An explicit endpoint must never
    // inherit the server's bearer token, even if it has the same hostname.
    if (url || options.llm !== undefined) {
      try {
        raw = await modelBlueprint(prompt, options.llm !== undefined ? options.llm : {
          url, model: process.env.SWITCHYARD_BLUEPRINT_LLM_MODEL, apiKey: process.env.SWITCHYARD_BLUEPRINT_LLM_API_KEY,
        }, options.aiEndpoint);
      } catch {
        fallback = true;
      }
    }
    raw ??= composeBlueprint(prompt, options.aiEndpoint);
  }
  const { blueprint, plan } = compileBlueprint(raw, inputs);
  if (fallback) plan.warnings.unshift("The LLM endpoint was unavailable or returned an invalid blueprint. Used the built-in composer.");
  return { blueprint, plan, yaml: dump(blueprint, { noRefs: true, lineWidth: -1 }) };
}
