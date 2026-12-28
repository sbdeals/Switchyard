/**
 * "Connect the one you have": a Home Assistant or a Jellyfin that runs on
 * another computer already. The owner's key is used once, to make a user with
 * few rights for the assistant, and kept nowhere.
 */
import "server-only";
import { refreshTools } from "../assistant/runtime";
import { isHostIpv4 } from "../auto-domains";
import { CORE_NETWORK, ensureCoreNetwork } from "../containers";
import { actAs } from "../core/actor";
import { asOneAction } from "../core/grouping";
import { startJob } from "../core/jobs";
import { Refusal } from "../core/route";
import type { Actor, Job } from "../core/types";
import { reachOf } from "../gateway/places";
import { KITS, PARTS, type PartId } from "./catalogue";
import { countFilms, giveFilmsKeyBack } from "./films";
import { countDevices, giveHomeKeyBack } from "./home";
import { oneAtATime, runProgram } from "./install";
import { isDesktop } from "./machine";
import { changePart, keepSecret, partState } from "./state";

/** Papers are kept here or not at all. */
export type Theirs = Exclude<PartId, "papers">;
export const isTheirs = (part: unknown): part is Theirs => part === "films" || part === "lights";

const THERE: Record<Theirs, { do: string; sees(signal: AbortSignal): Promise<string>; giveKeyBack(): Promise<unknown> }> = {
  films: {
    do: "connectFilms", giveKeyBack: giveFilmsKeyBack,
    sees: async (signal) => { const count = await countFilms(signal); return count ? `sees ${count} ${count === 1 ? "film" : "films and series"} there` : "sees no films there yet"; },
  },
  lights: {
    do: "connectLights", giveKeyBack: giveHomeKeyBack,
    sees: async (signal) => { const count = await countDevices(signal); return count ? `sees ${count} ${count === 1 ? "device" : "devices"} there` : "sees no devices there yet: open them to it in Home Assistant under Settings, Voice assistants, Expose"; },
  },
};

/** Takes what people copy from the top of their browser. `call`: how it is reached from in here. */
export async function addressFrom(part: Theirs, words: string): Promise<{ address: string; call: string }> {
  const { port } = PARTS[part];
  const example = `http://192.168.1.50:${port}`;
  const said = words.trim();
  const plain = !/^https?:\/\//i.test(said);
  const full = plain ? `http://${said}` : said;
  if (!URL.canParse(full)) throw new Refusal(`That isn't an address. It looks like ${example}.`);
  const url = new URL(full);
  const { hostname } = url;
  const reach = reachOf(hostname);
  if (reach === "computer") {
    // Everything in here has a "localhost" of its own.
    if (!(await isDesktop())) throw new Refusal(`This address only works on the computer itself. Use the one it has in your network, such as ${example}.`);
    return { address: url.origin, call: url.origin.replace(hostname, "host.docker.internal") };
  }
  const isNumber = /^[\d.]+$/.test(hostname);
  // Without a dot it would be one of the programs in here. 169.254: where a rented server keeps its own secrets.
  if (!hostname.includes(".") || (isNumber && (!isHostIpv4(hostname) || hostname.startsWith("169.254.")))) throw new Refusal(`That isn't an address in your network. It looks like ${example}.`);
  if (reach === "internet") {
    if (plain) url.protocol = "https:";
    else if (url.protocol === "http:") throw new Refusal("With http:// everybody on the way could read your key. Use its https:// address, or the one it has at home.");
  } else if (isNumber && url.protocol === "http:" && !/:\d+(\/|$)/.test(said.replace(/^http:/i, ""))) url.port = String(port);
  return { address: url.origin, call: url.origin };
}

export async function connectPart(part: Theirs, wishes: { address: string; key: string }, by: Actor): Promise<Job> {
  const { app, kit } = PARTS[part];
  const { address, call } = await addressFrom(part, wishes.address);
  const key = wishes.key.replace(/\s/g, "");
  if (!key) throw new Refusal("Paste the key as well. Without it nobody gets in.");
  oneAtATime(kit);
  const now = partState(part);
  if (now) throw new Refusal(now.where === "here" ? `${app} is set up here already. Take it off first.` : `${app} is connected already. Disconnect it first.`, 409);
  const target = { kind: "kit", id: kit, name: KITS[kit].name } as const;

  return startJob({ kind: "kit", subject: kit, title: `Connecting ${app}` }, (job) => actAs(by, async () => {
    job.progress(null, `asking at ${address}`);
    const { value: { name, replaced } } = await asOneAction({ actor: by, action: "kit.connect", title: `Connected ${app} at ${address}`, target }, async () => {
      await ensureCoreNetwork();
      const { key: own, me, ...found } = await runProgram(part, [CORE_NETWORK], { do: THERE[part].do, at: call, key }, { signal: job.signal });
      keepSecret(part, "key", own as string);
      // Of one that was here before.
      keepSecret(part, "familyKey", null);
      changePart(part, { where: "elsewhere", state: "ready", address, call, name: String(found.name), ids: me ? { me: String(me) } : {} });
      return found;
    });
    await refreshTools();
    return `${name} is connected. Your assistant ${await THERE[part].sees(job.signal)}.${replaced ? " The key you pasted isn't needed anymore, so you can delete it." : ""}`;
  }));
}

/** The key stops working there, too, if somebody answers. */
export async function disconnectPart(part: Theirs, by: Actor): Promise<void> {
  const { app, kit } = PARTS[part];
  const state = partState(part);
  if (state?.where !== "elsewhere") throw new Refusal(`${app} isn't connected.`, 404);
  oneAtATime(kit);
  await actAs(by, () => asOneAction({ actor: by, action: "kit.disconnect", title: `Disconnected ${app} at ${state.address}`, target: { kind: "kit", id: kit, name: KITS[kit].name } }, async () => {
    await THERE[part].giveKeyBack().catch(() => {});
    changePart(part, null);
    keepSecret(part, "key", null);
  }));
  void refreshTools();
}
