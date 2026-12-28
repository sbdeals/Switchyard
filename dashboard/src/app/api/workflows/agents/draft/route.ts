import { agentApi, checkedScope, driverId, identity } from "@/lib/agent-runtime/api";
import { isRegistryDriver } from "@/lib/agent-runtime/types";
import { asAiNode, selected } from "@/lib/ai-connections/store";
import { aiKey, readAiNodes } from "@/lib/ai-node-store";
import { contextRedactor, serverSecrets } from "@/lib/context-graph/redact";
import { json } from "@/lib/platform/api";
import { draftWorkflow, reviewDraft } from "@/lib/workflows/agent-draft";
import { readOptions } from "../../management";

export const runtime = "nodejs";

const nodeFields = ["nodeId", "projectId", "environmentId", "defaultModel", "endpointUrl", "providerType"];

export function POST(request: Request) {
  // Use one verified membership for the workflow role, launcher and node scope.
  return agentApi(request, async principal => {
    const { actor, canManage, connectionOrg } = await identity(principal);
    if (!canManage || !actor) return json({ error: "Access denied." }, 403);
    const input = await readOptions(request, ["draft", "goal", "driverId", ...nodeFields]).catch(() => null);
    if (!input) return json({ error: "Check the workflow options." }, 400);
    const { goal, draft } = input;
    const secrets = [...serverSecrets(), ...principal.secrets];
    if ("draft" in input) {
      if (Object.keys(input).length !== 1 || typeof draft !== "string" || draft.length > 32_768) {
        return json({ error: "Paste one JSON draft up to 32,768 characters." }, 400);
      }
      return reviewDraft(draft, secrets);
    }
    if (typeof goal !== "string" || !goal.trim() || goal.length > 1024 ||
        contextRedactor(secrets, true)(goal) !== goal) {
      return json({ error: "Describe the goal in up to 1,024 characters without URLs, code or credentials." }, 400);
    }

    if ("driverId" in input && Object.keys(input).length === 2) {
      const driver = driverId(input.driverId);
      if (isRegistryDriver(driver)) return draftWorkflow(goal, { driver, actor }, secrets);
      const model = connectionOrg && (await selected(connectionOrg)).model;
      if (!model || model.id !== driver) return json({ error: "This connection changed. Refresh before drafting." }, 409);
      return draftWorkflow(goal, { node: asAiNode(model), key: model.key }, secrets);
    }
    if ("driverId" in input || !nodeFields.every(key => typeof input[key] === "string" && input[key])) {
      return json({ error: "Choose one agent or saved provider." }, 400);
    }
    const { projectId, environmentId } = checkedScope(principal, input);
    if (!environmentId) return json({ error: "Choose an environment." }, 400);
    const records = await readAiNodes({ projectId, environmentId });
    const record = records.find(({ node }) => node.id === input.nodeId);
    // Client metadata is a precondition, never a source of connection details.
    if (!record || record.node.defaultModel !== input.defaultModel ||
        record.node.endpointUrl !== input.endpointUrl || record.node.providerType !== input.providerType) {
      return json({ error: "This provider changed. Refresh your connections before sending a goal." }, 409);
    }
    return draftWorkflow(goal, { node: record.node, key: aiKey(record) }, secrets);
  });
}
