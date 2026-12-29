/** What no copy has: whatever an app writes outside of its storage is only in its container (../loss.ts). */
import "server-only";
import { changeSettings, getSettings } from "../core/settings";
import type { Service } from "../dokploy";
import { lossWords, placesOf } from "../gateway/losing";
import { systemWorkspace } from "../gateway/workspace";
import { forSeveral, keepsContainers, whatGetsLost } from "../loss";
import { withSharing } from "./copies";
import type { Planned } from "./plan";
import type { Unkept } from "./types";

/** For the copy that was just made. */
export async function lookOutside(): Promise<void> {
  const looks = await forSeveral((await systemWorkspace({ maxAgeMs: 60_000 })).services, async (service) => ({ app: service.appName, ...await whatGetsLost(service, "copy") }));
  changeSettings("backup", { unkept: looks.flatMap(({ app, state, places, more }) => (state === "nothing" ? [] : [{ app, places, more }])) });
}

/** The apps that are still there, as they are called today. */
export const unkeptOf = (services: readonly Service[]): Unkept[] => getSettings("backup").unkept.flatMap(({ app, ...places }) =>
  services.filter(({ appName }) => appName === app).map(({ name }) => ({ app, name, where: placesOf(places) || "Switchyard couldn't look into it" })));

export const unkeptWords = (unkept: readonly Unkept[]): string => unkept.length ? `What apps had saved outside of their storage isn't in it: ${unkept.map(({ name, where }) => `${name} (${where})`).join(", ")}` : "";

/** Putting something back starts apps anew, and the copy of how they are now can't bring this back. One line for each. */
export async function lostFor({ copy, apps }: Pick<Planned, "copy" | "apps">): Promise<string[]> {
  const services = await systemWorkspace({ maxAgeMs: 10_000 }).then((all) => all.services, () => null);
  if (!services) return ["What your apps have saved outside of their storage gets lost. Which ones have, Switchyard can't say without Dokploy"];
  const wanted = withSharing(copy, apps);
  return (await forSeveral(apps.length ? services.filter(({ appName }) => wanted.includes(appName)) : services, async (service) => {
    // Among some, a stack is only stopped. With everything it is made anew, too.
    const loss = await whatGetsLost(service, apps.length && keepsContainers(service) ? "stop" : "copy");
    return loss.state === "nothing" ? [] : [lossWords(loss, "gets lost, because it isn't in that copy", `“${service.name}”`)];
  })).flat();
}
