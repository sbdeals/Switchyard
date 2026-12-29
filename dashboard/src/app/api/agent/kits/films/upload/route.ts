import { answer, bytesOf, forOwner, nameOfOwner } from "@/agent/lib/core/route";
import { PIECE } from "@/agent/lib/kits/catalogue";
import { takePiece } from "@/agent/lib/kits/films-in";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `?name=The%20Paper%20Boat%20(2026).mp4&size=1048576&at=0` with the next piece
 * of the film as the body. The answer `{ at, done }` says where to go on. With an
 * empty body it only says that.
 */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const asked = new URL(request.url).searchParams;
  return answer(await takePiece({ name: asked.get("name") ?? "", size: Number(asked.get("size")), at: Number(asked.get("at")) }, await bytesOf(request, PIECE), { kind: "owner", name: nameOfOwner(owner) }));
});
