import { ownContainer } from "@/agent/lib/containers";
import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { accessFrom, createAgentKey, lastWrongKeyAt, listAgentKeys, projectsFrom, type Agents } from "@/agent/lib/gateway/keys";
import { PROGRAMS, rightsText } from "@/agent/lib/gateway/programs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => {
  const self = await ownContainer();
  return answer({ agents: listAgentKeys(), wrongKeyAt: lastWrongKeyAt(), listens: self?.listens ?? null, host: process.env.SWITCHYARD_HOST_IP?.trim() || null } satisfies Agents);
});

/** Lets another assistant in. Its key is in this answer and never shown again. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { name, kind, access, projects } = await bodyOf(request);
  if (typeof name !== "string") throw new Refusal("Give it a name.");
  const made = createAgentKey({ name, kind: PROGRAMS.find((program) => program.kind === kind)?.kind ?? "other", access: accessFrom(access), projects: projectsFrom(projects) });
  recordActivity({
    actor: { kind: "owner", name: nameOfOwner(owner) }, action: "agent.connect", result: "done",
    title: `Let ${made.agent.name} in`, detail: `It ${rightsText(made.agent)}`,
  });
  return answer(made, 201);
});
