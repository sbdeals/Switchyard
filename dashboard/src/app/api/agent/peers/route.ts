import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { activePeerId } from "@/agent/lib/models/brain";
import { changePeer, checkPeers, peers } from "@/agent/lib/peers";
import type { PeerResponse } from "@/agent/lib/peers/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function report(extra: Pick<PeerResponse, "check" | "warning"> = {}) {
  return answer({ peers: await peers(), activePeerId: activePeerId(), ...extra } satisfies PeerResponse);
}

export const GET = (request: Request) => forOwner(request, () => report());

export const POST = (request: Request) => forOwner(request, async owner => {
  const body = await bodyOf(request, 1024);
  const actor = { kind: "owner", name: nameOfOwner(owner) } as const;
  if (body.action === "check") {
    const entry = { actor, action: "peers.check", title: "Checked shared computing" };
    const check = await checkPeers().catch(error => {
      recordActivity({ ...entry, result: "failed", error: error instanceof Refusal ? error.message : "The check failed." });
      throw error;
    });
    const parts = check.workers.map(w => `${w.name} (${w.shards})`).join(", ");
    recordActivity({ ...entry, result: "done", ms: check.elapsedMs,
      detail: `Verified ${check.count} numbers across ${check.shards} parts. ${check.retries} retries. ${parts}` });
    return report({ check });
  }
  const { link: { id, name }, title, warning } = await changePeer(body);
  recordActivity({ actor, action: `peers.${body.action}`, title, target: { kind: "computer", id, name },
    result: warning ? "unknown" : "done", detail: warning });
  return report({ warning });
});
