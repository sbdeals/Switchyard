/** The accounts that a kit made. Their passwords leave the vault only when the owner asks, and that is written down. */
import "server-only";
import { recordActivity } from "../core/activity";
import { Refusal } from "../core/route";
import type { Actor } from "../core/types";
import { KITS, PARTS, type PartId } from "./catalogue";
import { partState, readSecret } from "./state";
import type { KitAccount } from "./types";

export function accountsOf(part: PartId, by: Actor): KitAccount[] {
  const { app, kit } = PARTS[part];
  const password = readSecret(part, "owner");
  if (partState(part)?.where !== "here" || !password) throw new Refusal(`Switchyard has no account for ${app}.`, 404);
  const family = part === "films" ? readSecret(part, "family") : null;
  recordActivity({ actor: by, action: "kit.account", title: `Looked at the password for ${app}`, target: { kind: "kit", id: kit, name: KITS[kit].name }, result: "done" });
  return [
    { name: "owner", password, line: family ? "For you. It can change everything." : "For you." },
    ...(family ? [{ name: "Family", password: family, line: "For televisions and everybody at home. It can watch, and change nothing." }] : []),
  ];
}
