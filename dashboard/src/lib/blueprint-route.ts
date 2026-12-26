import "server-only";
import { request as dokployRequest, roleForSession, verifySessionForRequest, withVerifiedSession } from "./dokploy";
import { apiSessionFailure, authorizationFailure } from "./api-auth";
import type { AiNode } from "./ai-node";
import { findAiNode } from "./ai-node-api";
import { canEditWorkspace } from "./workspace-access";
import { AiNodeError, readAiNodes } from "./ai-node-store";
import { bindBlueprintAi, recordBlueprintAi } from "./blueprint-ai";
import { OTHER_PAGE_MESSAGE } from "./action-call";
import { isDashboardMutation } from "./request-origin";
import { BlueprintError, defaultEnvironmentId, planBlueprint, prepareBlueprint, type BlueprintEvent } from "./blueprint";
import { prepareApply } from "./blueprint/apply";
import { invalid, isRecord, parseBlueprint } from "./blueprint/schema";

const headers = { "Cache-Control": "no-store" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const forbidden = (error = "Unknown project or environment.") => json({ error, code: "forbidden" }, 403);
const actionFields = { generate: ["prompt", "llm"], plan: ["blueprint"], apply: ["blueprint", "autoDeploy"] };

async function bodyFor(request: Request, plan: boolean): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) invalid("$", "Missing request body.");
  let body = "";
  let bytes = 0;
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 1_000_000) {
      await reader.cancel();
      invalid("$", "Request too large.");
    }
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  let data: unknown;
  try { data = JSON.parse(body); }
  catch {
    if (plan && /yaml|text\/plain/.test(request.headers.get("content-type") ?? "")) return { blueprint: body };
    invalid("$", "Invalid JSON request.");
  }
  if (plan && (typeof data === "string" || isRecord(data) && "version" in data)) return { blueprint: data };
  if (!isRecord(data)) invalid("$", "Expected a JSON object.");
  return data;
}

function streamApply(run: ReturnType<typeof prepareApply>) {
  let connected = true;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      function emit(event: BlueprintEvent) {
        if (connected) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      }
      try {
        const result = await run(dokployRequest, (step) => emit({ type: "step", step }));
        emit({ type: "done", result });
      } finally {
        if (connected) controller.close();
      }
    },
    // Do not stop midway through provisioning just because a tab closes.
    cancel() { connected = false; },
  });
  return new Response(stream, {
    headers: { ...headers, "Content-Type": "application/x-ndjson", "X-Accel-Buffering": "no" },
  });
}

export async function blueprintRoute(request: Request, action: "generate" | "plan" | "apply") {
  if (!isDashboardMutation(request, { requireMatchingOrigin: true })) return forbidden(OTHER_PAGE_MESSAGE);
  try {
    const verified = await verifySessionForRequest(request);
    const { tree } = verified;
    const body = await bodyFor(request, action === "plan");
    const { projectId, environmentId, blueprint, inputs, autoDeploy, aiNodeId } = body;
    let target: string | undefined;
    if (action === "apply" || projectId !== undefined || environmentId !== undefined) {
      if (typeof projectId !== "string" || !projectId.trim()) invalid("projectId", "Choose a project.");
      if (environmentId !== undefined && (typeof environmentId !== "string" || !environmentId.trim())) {
        invalid("environmentId", "Choose an environment.");
      }
      const matches = tree.filter((project) => project.projectId === projectId);
      if (matches.length !== 1 || matches[0].environments.some((env) =>
        env.projectId !== undefined && env.projectId !== projectId)) return forbidden();
      target = defaultEnvironmentId(matches[0].environments, environmentId);
      // Dokploy creates resources by environment ID alone.
      if (!target || tree.some((project) => project !== matches[0] &&
          project.environments.some((env) => env.environmentId === target))) return forbidden();
    }
    const fields = ["projectId", "environmentId", "inputs", "aiNodeId", ...actionFields[action]];
    if (Object.keys(body).some((key) => !fields.includes(key))) invalid("$", "Unknown request field.");

    // A readable project is insufficient for provisioning, using a saved
    // connection or sending prompts over the dashboard's network.
    const role = await roleForSession(verified);
    const canApply = canEditWorkspace(role);
    const usesModel = action === "generate" && (body.llm !== undefined || !!process.env.SWITCHYARD_BLUEPRINT_LLM_URL);
    if (!canApply && (action === "apply" || usesModel || aiNodeId !== undefined ||
        (role !== "member" && role !== "viewer"))) return forbidden("Access denied.");
    let node: AiNode | undefined;
    if (aiNodeId !== undefined) {
      if (typeof projectId !== "string" || !target || target !== environmentId) return forbidden();
      if (typeof aiNodeId !== "string" || !aiNodeId) invalid("aiNodeId", "Choose an AI node.");
      node = findAiNode(await readAiNodes({ projectId, environmentId: target }), aiNodeId).node;
      if (action === "generate" && node.providerType === "anthropic-compatible") {
        invalid("aiNodeId", "For Anthropic, import a blueprint with an ANTHROPIC_BASE_URL input. The built-in connector supports Ollama and OpenAI-compatible APIs.");
      }
    }
    if (action !== "apply") {
      const preview = await prepareBlueprint(action === "generate" ? {
        prompt: body.prompt, inputs, llm: body.llm,
        aiEndpoint: node && (node.providerType === "ollama" ? "OLLAMA_BASE_URL" : "OPENAI_API_BASE_URL"),
      } : { blueprint, inputs });
      if (!node) return json({ ...preview, canApply });
      const binding = bindBlueprintAi(preview.blueprint, node, inputs);
      const plan = planBlueprint(preview.blueprint, binding.inputs);
      plan.warnings = [...new Set([...preview.plan.warnings, ...plan.warnings])];
      return json({ ...preview, plan, aiInputs: binding.aiInputs, canApply });
    }
    if (!target || typeof projectId !== "string") return forbidden();
    if (autoDeploy !== undefined && typeof autoDeploy !== "boolean") invalid("autoDeploy", "Expected a boolean.");
    const binding = node && bindBlueprintAi(parseBlueprint(blueprint), node, inputs, true);
    const apply = prepareApply({
      environmentId: target, blueprint, inputs: binding?.inputs ?? inputs, autoDeploy,
      scope: { projectId, projects: tree },
    });
    const run: typeof apply = async (request, report) => {
      const result = await withVerifiedSession(verified, () => apply(request, report));
      if (node && binding) await recordBlueprintAi(node, binding.consumers, result);
      return result;
    };
    if (request.headers.get("accept")?.includes("application/x-ndjson")) return streamApply(run);
    let status: number | undefined;
    const result = await run(async (path, init) => {
      try { return await dokployRequest(path, init); }
      catch (error) {
        status = apiSessionFailure(error)?.status;
        throw error;
      }
    });
    return json(result, result.ok ? 200 : status ?? 502);
  } catch (error) {
    if (error instanceof AiNodeError) return json({ error: error.message }, error.status);
    if (error instanceof BlueprintError) return json({ error: error.message, errors: error.errors }, 400);
    return authorizationFailure(error);
  }
}
