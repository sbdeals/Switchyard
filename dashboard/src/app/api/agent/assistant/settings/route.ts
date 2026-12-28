import { changeAssistant } from "@/agent/lib/assistant/change";
import { whatIsThere } from "@/agent/lib/assistant/remove";
import type { AssistantChoices } from "@/agent/lib/assistant/types";
import { answer, bodyOf, forOwner } from "@/agent/lib/core/route";
import { getSettings } from "@/agent/lib/core/settings";
import { systemWorkspace } from "@/agent/lib/gateway/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function choices(): Promise<AssistantChoices> {
  const { projects } = await systemWorkspace().catch(() => ({ projects: [] }));
  return { settings: getSettings("assistant"), projects: projects.map(({ projectId, name }) => ({ id: projectId, name })), ...(await whatIsThere()) };
}

export const GET = (request: Request) => forOwner(request, async () => answer(await choices()));

/** Only what is in the body changes: `{ "care": "everything" }` */
export const POST = (request: Request) => forOwner(request, async () => {
  await changeAssistant(await bodyOf(request));
  return answer(await choices());
});
