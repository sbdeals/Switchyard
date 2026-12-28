import { CODERS, isCoder } from "@/agent/lib/assistant/coder-list";
import { coderShell } from "@/agent/lib/assistant/coders";
import { computerShell } from "@/agent/lib/assistant/computer";
import { recordActivity } from "@/agent/lib/core/activity";
import { SYSTEM } from "@/agent/lib/core/actor";
import { answer, bodyOf, forPerson, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { openTerminal, type Shell } from "@/agent/lib/core/terminals";
import type { Target } from "@/agent/lib/core/types";
import { findContainerId } from "@/agent/lib/docker";
import { findApp, targetOf } from "@/agent/lib/gateway/workspace";
import { refusalFor } from "./rights";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function appShell(app: string): Promise<Shell> {
  const container = await findContainerId(app);
  if (!container) throw new Refusal("It isn't running, so there is nothing to open a terminal in. Start it first.", 409);
  return { container, command: ["sh", "-c", "command -v bash >/dev/null 2>&1 && exec bash; exec sh"] };
}

interface Place { shell: Shell; key: string; title: string }

async function placeOf(app: string | null, run: unknown, signIn: boolean): Promise<Place> {
  if (app !== null) return { shell: await appShell(app), key: `app:${app}`, title: "Opened a terminal" };
  if (!isCoder(run)) return { shell: computerShell(), key: "computer", title: "Opened a terminal" };
  const { name } = CODERS[run];
  return { shell: await coderShell(run, signIn), key: `computer:${run}${signIn ? ":sign-in" : ""}`, title: signIn ? `Opened the sign-in of ${name}` : `Opened ${name}` };
}

/**
 * `{ "app": "shop-x1b2", "cols": 120, "rows": 30 }`. Without an app: the assistant's own computer.
 * In there, `"run": "claude"` or `"codex"` opens that program, and `"signIn": true` its sign-in.
 */
export const POST = (request: Request) => forPerson(request, async (person) => {
  const { app = null, run = null, signIn, cols, rows } = await bodyOf(request);
  if (app !== null && typeof app !== "string") throw new Refusal("Say which app.");
  if (run !== null && (app !== null || !isCoder(run))) throw new Refusal("Say which program: claude or codex.");
  const refused = await refusalFor(request, app);
  if (refused) return refused;
  const { shell, key, title } = await placeOf(app, run, signIn === true);
  const { id, isNew } = await openTerminal({ ...shell, app, key, who: person.email, cols: Number(cols) || 80, rows: Number(rows) || 24 });
  if (isNew) {
    const target: Target = app === null ? { kind: "computer", id: "computer", name: "its own computer" } : targetOf(await findApp(app, SYSTEM));
    recordActivity({ actor: { kind: "owner", name: nameOfOwner(person) }, action: "terminal.open", title, target, result: "done" });
  }
  return answer({ id });
});
