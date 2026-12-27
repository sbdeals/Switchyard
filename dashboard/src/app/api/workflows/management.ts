import { json, platformRoute, readJson } from "@/lib/platform/api";
import { WorkflowError } from "@/lib/workflows";

export type WorkflowContext = { params: Promise<{ id: string }> };

export function manage(request: Request, handler: (scope: string) => Promise<Response>) {
  return platformRoute(request, "manage", async ({ scope }) => {
    try {
      return await handler(scope);
    } catch (error) {
      if (error instanceof WorkflowError) return json({ error: error.message }, error.status);
      throw error;
    }
  });
}

export function manageWorkflow(
  request: Request,
  context: WorkflowContext,
  handler: (scope: string, id: string) => Promise<Response>,
) {
  return manage(request, async (scope) => {
    const { id } = await context.params;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
      return json({ error: "Invalid workflow ID." }, 400);
    }
    return handler(scope, id);
  });
}

export async function readOptions(request: Request, allowed: string[]): Promise<Record<string, unknown>> {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new WorkflowError("Check the workflow options.");
  }
  return body as Record<string, unknown>;
}
