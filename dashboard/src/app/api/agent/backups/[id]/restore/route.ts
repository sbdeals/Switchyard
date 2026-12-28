import { actAs } from "@/agent/lib/core/actor";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { planRestore } from "@/agent/lib/backup/plan";
import type { RestorePlan } from "@/agent/lib/backup/types";
import { lostFor } from "@/agent/lib/backup/unkept";
import { goOn, putBack } from "@/agent/lib/backup/work";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** Dokploy may be what is broken. */
const LAST_KNOWN = { lastKnown: true };

/** What would happen: ?app=shop&app=shop-db, or everything. */
export const GET = (request: Request, { params }: Params) => forOwner(request, async () => {
  const plan = await planRestore((await params).id, new URL(request.url).searchParams.getAll("app"));
  const { title, why, verb, also, without } = plan;
  return answer({ title, why, lines: [...plan.lines, ...await lostFor(plan)], verb, also, without } satisfies RestorePlan);
}, LAST_KNOWN);

/** `goOn`: only what is missing since putting everything back was cut off. `without`: what the plan said can't be copied of how it is now. */
export const POST = (request: Request, { params }: Params) => forOwner(request, async (owner) => {
  const { apps, everything, goOn: rest, without = [] } = await bodyOf(request);
  const some = names(apps) && apps.length > 0;
  // "Nothing chosen" must never mean "everything".
  if (some === (everything === true) || !names(without)) throw new Refusal("Say what should be put back.");
  const { id } = await params;
  return answer({ job: await actAs({ kind: "owner", name: nameOfOwner(owner) }, () => (rest === true && !some ? goOn(id) : putBack(id, some ? apps : [], without))) }, 202);
}, LAST_KNOWN);

const names = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string");
