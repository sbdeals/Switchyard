import type { ActiveBrain } from "./types";

/** Keep a conversation addressed to a particular pairing even if two engines call their model "default". */
export const PEER_PREFIX = "switchyard-paired-";
export function relayName(brain: ActiveBrain): string {
  return brain.id === "peer" ? PEER_PREFIX + brain.peerId : brain.model;
}
