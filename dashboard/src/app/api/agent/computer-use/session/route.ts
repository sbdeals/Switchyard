import { createHmac, timingSafeEqual } from "node:crypto";
import { confirmDesktop, desktopSession } from "@/agent/lib/computer/session";
import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";
import { isDashboardMutation } from "@/lib/request-origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const status = () => answer({ session: desktopSession() });
export const GET = (request: Request) => forOwner(request, status);

export const POST = (request: Request) => forOwner(request, async () => {
  const denied = () => new Refusal("Only the paired Windows app can confirm desktop control.", 403);
  if (!request.headers.get("origin") || !isDashboardMutation(request, { requireMatchingOrigin: true })) throw denied();
  const { id, action, at } = await bodyOf(request, 1024);
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  const signature = request.headers.get("x-switchyard-desktop");
  if (!secret || !signature || !/^[0-9a-f]{64}$/.test(signature) ||
      typeof id !== "string" || !id || (action !== "ready" && action !== "cancel") ||
      typeof at !== "number" || !Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 5000) throw denied();
  const expected = createHmac("sha256", secret).update(`noca-session-v1:${id}:${action}:${at}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw denied();
  confirmDesktop(id, action, at);
  return status();
});
