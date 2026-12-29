/** When the owner is asked first. One small function, so that it is easy to check. */
import type { Care, Plan } from "../core/types";

export function needsOk(care: Care, plan: Pick<Plan, "risk" | "final" | "fields">): boolean {
  // Whatever was chosen: deleting, going public, spending, and anything the owner has to type.
  if (plan.final || plan.fields?.length) return true;
  if (plan.risk === "look") return false;
  return care === "everything" || (care === "risky" && plan.risk === "danger");
}
