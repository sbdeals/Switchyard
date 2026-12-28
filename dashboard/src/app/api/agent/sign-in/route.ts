import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { HOST_ORIGIN } from "@/agent/lib/dokploy";
import { sessionFromRequest } from "@/agent/lib/session";
import { confirmTwoStep, endTwoStep, keepSession, spareLeft, startTwoStep } from "@/agent/lib/two-step";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const typed = (value: unknown, otherwise: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Refusal(otherwise);
  return value;
};

/**
 * `byKey`: the desktop app's window. For some things it has to say first whose it is.
 * `people`: where Dokploy lets the owner invite somebody. It only opens on the computer itself.
 */
export const GET = (request: Request) => forOwner(request, ({ twoStep, email }) => answer({
  on: !!twoStep, ...(twoStep && { spareLeft: spareLeft(email) }), email, people: `${HOST_ORIGIN}/settings/users`, ...(sessionFromRequest(request)?.dokployKey && { byKey: true }),
}));

/** The picture to scan and the spare codes. It isn't on yet. */
export const POST = (request: Request) => forOwner(request, async ({ twoStep }) => {
  // Dokploy would take a new secret at once, and the codes on the phone would be wrong from then on.
  if (twoStep) throw new Refusal("Two-step sign-in is on already. To use another phone, turn it off and on again.", 409);
  const { password } = await bodyOf(request);
  return answer(await startTwoStep(sessionFromRequest(request)!, typed(password, "Type your password.")));
});

/** On with a code from the phone, off with the password and a code. */
export const PATCH = (request: Request) => forOwner(request, async (owner) => {
  const { on, password, code } = await bodyOf(request);
  if (typeof on !== "boolean") throw new Refusal("Say on or off.");
  const from = sessionFromRequest(request)!;
  if (on !== !!owner.twoStep) {
    const session = on
      ? await confirmTwoStep(from.dokployCookie, owner.email, typed(code, "Type the code your phone shows."))
      : await endTwoStep(from, typed(password, "Type your password."), typed(code, "Type a code from your phone, or a spare code."));
    await keepSession(session, owner.email);
    recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "sign-in.two-step", title: `Turned ${on ? "on" : "off"} two-step sign-in`, result: "done" });
  }
  return answer({ on, email: owner.email });
});
