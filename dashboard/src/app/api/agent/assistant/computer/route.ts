import { changeComputer, computerInfo } from "@/agent/lib/assistant/computer";
import { answer, bodyOf, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => answer(await computerInfo()));

/** `{ "internet": true }` or `{ "restart": true }` */
export const POST = (request: Request) => forOwner(request, async () => answer(await changeComputer(await bodyOf(request))));
