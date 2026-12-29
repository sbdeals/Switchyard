/** Everything the yard shows besides the list of apps. From memory: nobody waits for a check. */
import "server-only";
import { isBreakdown, type AppHealth, type Yard } from "../watch-types";
import { healthOf } from "./apps";
import { listIncidents, notOver } from "./incidents";
import { watch } from "./memory";

export async function getYard(): Promise<Yard> {
  const { apps, machine, walled } = watch();
  const health: Record<string, AppHealth> = {};
  for (const [id, app] of apps) {
    const one = healthOf(app);
    if (one) health[id] = one;
  }
  return {
    health, machine, walled, problems: listIncidents({ open: true }),
    ignored: notOver().flatMap((one) => (one.ignored && one.targetId && isBreakdown(one) ? [one.targetId] : [])),
  };
}
