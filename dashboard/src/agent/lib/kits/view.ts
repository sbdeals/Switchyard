/** What the page about the kits shows. */
import "server-only";
import { appUrl } from "../app-url";
import type { Service } from "../dokploy";
import { reachOf } from "../gateway/places";
import { domainsOf, stateOf } from "../gateway/workspace";
import { KIT_IDS, KITS, PARTS, type PartId } from "./catalogue";
import { hasData, roomFor } from "./machine";
import { answersAt } from "./reach";
import { noticeRemoved } from "./remove";
import { kitState, type PartState } from "./state";
import type { KitsView, PartView } from "./types";

const KEY = "It doesn't accept your assistant's key anymore.";

async function partView(id: PartId, state: PartState | undefined, services: Service[]): Promise<PartView> {
  const { app } = PARTS[id];
  const nothing: PartView = { id, state: "none", where: "here", left: false, url: null, appId: null, starting: false, trouble: "", called: "", folders: [], screens: null };
  if (!state) return { ...nothing, left: await hasData(id).catch(() => false) };
  if (state.where === "elsewhere") {
    const there = await answersAt(id, state.call);
    return {
      ...nothing, state: "ready", where: "theirs", url: state.address, called: state.name,
      trouble: !there ? `It doesn't answer at ${state.address} right now. Is it switched on?` : state.refused ? `${KEY} Disconnect it, then connect it again with a new key.` : "",
    };
  }
  const service = services.find((one) => one.id === state.composeId);
  if (state.state === "making" || !service) return { ...nothing, state: "half", appId: service?.id ?? null };
  const { up, busy } = stateOf(service);
  const [address] = domainsOf(service);
  return {
    ...nothing, state: "ready", url: address ? appUrl(address) : null, appId: service.id, folders: state.folders,
    // A television can't open what only this computer can.
    screens: state.screens ?? (id === "films" && address && reachOf(address.host) !== "computer" ? appUrl(address) : null),
    starting: busy && !up,
    trouble: !up ? busy ? "" : `${app} isn't running.` : !address ? `${app} has no address anymore, so neither you nor the assistant can open it.` : state.refused ? KEY : "",
  };
}

export async function kitsView(): Promise<KitsView> {
  const at = Date.now();
  const services = await noticeRemoved();
  return { at, kits: await Promise.all(KIT_IDS.map(async (id) => {
    const { parts } = kitState(id);
    const missing = KITS[id].parts.filter((part) => parts[part]?.state !== "ready");
    return { id, room: await roomFor(id, missing), parts: await Promise.all(KITS[id].parts.map((part) => partView(part, parts[part], services))) };
  })) };
}
