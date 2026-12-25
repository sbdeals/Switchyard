import "server-only";
import { request as dokployRequest, verifySessionForRequest } from "./dokploy";
import { apiSessionFailure, authorizationFailure } from "./api-auth";
import { OTHER_PAGE_MESSAGE } from "./action-call";
import { isDashboardMutation } from "./request-origin";
import { BlueprintError, defaultEnvironmentId, prepareBlueprint, type BlueprintEvent } from "./blueprint";
import { prepareApply } from "./blueprint/apply";
import { invalid, isRecord } from "./blueprint/schema";

const headers = { "Cache-Control": "no-store" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const forbidden = (error = "Unknown project or environment.") => json({ error, code: "forbidden" }, 403);

async function bodyFor(request: Request, plan: boolean): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) invalid("$", "Missing request body.");
  let body = "";
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    body += decoder.decode(value, { stream: true });
    if (body.length > 1_000_000) {
      await reader.cancel();
      invalid("$", "Request too large.");
    }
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
  if (!isDashboardMutation(request)) return forbidden(OTHER_PAGE_MESSAGE);
  let tree;
  try {
    ({ tree } = await verifySessionForRequest(request));
  } catch (error) {
    return authorizationFailure(error);
  }

  try {
    const body = await bodyFor(request, action === "plan");
    const { projectId, environmentId, blueprint, inputs, autoDeploy } = body;
    let target: string | undefined;
    if (action === "apply" || projectId !== undefined || environmentId !== undefined) {
      if (typeof projectId !== "string" || !projectId.trim()) invalid("projectId", "Choose a project.");
      if (environmentId !== undefined && (typeof environmentId !== "string" || !environmentId.trim())) {
        invalid("environmentId", "Choose an environment.");
      }
      const matches = tree.filter((project) => project.projectId === projectId);
      if (matches.length !== 1) return forbidden();
      target = defaultEnvironmentId(matches[0].environments, environmentId);
      if (!target) return forbidden();
    }
    if (action === "generate") {
      return json(await prepareBlueprint({ prompt: body.prompt, inputs, llm: body.llm }));
    }
    if (action === "plan") return json(await prepareBlueprint({ blueprint, inputs }));
    if (!target) return forbidden();
    if (autoDeploy !== undefined && typeof autoDeploy !== "boolean") invalid("autoDeploy", "Expected a boolean.");
    const run = prepareApply({ environmentId: target, blueprint, inputs, autoDeploy });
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
    if (error instanceof BlueprintError) return json({ error: error.message, errors: error.errors }, 400);
    return authorizationFailure(error);
  }
}
