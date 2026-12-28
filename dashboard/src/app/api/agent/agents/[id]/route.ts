import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { accessFrom, changeAgentKey, listAgentKeys, projectsFrom, renewAgentKey, revokeAgentKey } from "@/agent/lib/gateway/keys";
import { rightsText } from "@/agent/lib/gateway/programs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const find = (id: string) => {
  const agent = listAgentKeys().find((one) => one.id === id);
  if (!agent) throw new Refusal("This assistant isn't connected anymore.", 404);
  return agent;
};

export const PATCH = (request: Request, { params }: RouteContext<"/api/agent/agents/[id]">) => forOwner(request, async (owner) => {
  const before = find((await params).id);
  const { name, access, projects } = await bodyOf(request);
  if (name !== undefined && typeof name !== "string") throw new Refusal("Give it a name.");
  changeAgentKey(before.id, {
    ...(name !== undefined ? { name } : {}),
    ...(access !== undefined ? { access: accessFrom(access) } : {}),
    ...(projects !== undefined ? { projects: projectsFrom(projects) } : {}),
  });
  const after = find(before.id);
  const note = (title: string, detail = "") => recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "agent.change", result: "done", title, detail });
  if (after.name !== before.name) note(`Renamed ${before.name} to ${after.name}`);
  if (after.access !== before.access || String(after.projects) !== String(before.projects)) note(`Changed what ${after.name} may do`, `It ${rightsText(after)}`);
  return answer({ agents: listAgentKeys() });
});

/** The same assistant with a new key, for whoever lost the line to copy. The old key stops working. */
export const POST = (request: Request, { params }: RouteContext<"/api/agent/agents/[id]">) => forOwner(request, async (owner) => {
  const agent = find((await params).id);
  const made = renewAgentKey(agent);
  recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "agent.connect", result: "done", title: `Made a new key for ${agent.name}`, detail: "The old one doesn't work anymore" });
  return answer(made, 201);
});

export const DELETE = (request: Request, { params }: RouteContext<"/api/agent/agents/[id]">) => forOwner(request, async (owner) => {
  const agent = find((await params).id);
  revokeAgentKey(agent.id);
  recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "agent.disconnect", result: "done", title: `Took the key of ${agent.name} back` });
  return answer({ agents: listAgentKeys() });
});
