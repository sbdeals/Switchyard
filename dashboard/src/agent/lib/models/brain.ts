/** Which brain answers, and where it is asked. */
import "server-only";
import { createHash } from "node:crypto";
import { getSettings } from "../core/settings";
import { takeSecret } from "../core/vault";
import { COMPANIES, headersOf, isCompany, knownModel } from "./clouds";
import { DEFAULT_OPTIONS } from "./options";
import type { ActiveBrain, BrainId, Chosen } from "./types";

/** With everything that is known about it. */
export interface Brain extends ActiveBrain, Pick<Chosen, "price" | "engine"> {
  /** Without where it is: "Granite 4" */
  name: string;
}

export interface Upstream { url: string; headers: Record<string, string>; /** The owner typed the address in. */ own?: true }

/** Every question carries the whole conversation. A longer one than this costs more than it helps. */
const LONGEST = 200_000;

/** A key belongs to its address: another address, another key. */
export const keyName = (id: BrainId, url: string | null = null): string => (id === "custom" ? `brain.custom:${url}` : `brain.${id}`);

const WHERE = { local: "on this computer", custom: "on your own server", chatgpt: "from your ChatGPT plan", peer: "on a paired computer" } as const;
export const whereItIs = (id: BrainId): string => (isCompany(id) ? `from ${COMPANIES[id].name}` : WHERE[id]);

function chosenFor(id: BrainId): Chosen | null {
  const { id: now, model, choices } = getSettings("brain");
  const known = choices[id];
  if (id === "peer") return now === id && known?.peerId && known.model === model ? known : null;
  if (known && (id !== now || known.model === model)) return known;
  if (id !== now || !model || id === "local") return null;
  const facts = isCompany(id) ? knownModel(id, model) : null;
  return { model, name: facts?.name ?? model, contextLength: facts?.contextLength ?? 128_000, maxOutput: facts?.maxOutput ?? null, vision: facts?.vision ?? false, price: facts?.price ?? null };
}

export function modelKey({ id, peerId, model, engine }: Pick<Brain, "id" | "peerId" | "model" | "engine">): string {
  return JSON.stringify([id, id === "custom" ? getSettings("brain").url : id === "peer" ? peerId : engine, model]);
}

export function asBrain(id: BrainId, { peerId, model, name, contextLength, maxOutput, vision, price, engine, supportsResponses }: Chosen): Brain {
  // LM Studio can let another computer of the owner's do the work, and doesn't say so.
  const where = engine === "lmstudio" ? "in LM Studio" : whereItIs(id);
  const key = modelKey({ id, peerId, model, engine });
  return {
    id, model, name, vision, price, engine, local: id === "local", label: `${name} ${where}`,
    ...(id === "peer" ? { peerId } : {}),
    // A running helper must not silently follow a switch to another server with the same model name.
    ...(id === "custom" && supportsResponses ? { responsesPath: `v1/custom/${createHash("sha256").update(key).digest("hex")}` } : {}),
    // Older local choices stored a limit inferred from speed, not a limit reported by the model.
    maxOutput: id === "local" ? null : maxOutput,
    speaks: isCompany(id) ? COMPANIES[id].speaks : id === "chatgpt" ? "codex" : "chat", contextLength: Math.min(LONGEST, contextLength),
    options: getSettings("brain").options[key] ?? DEFAULT_OPTIONS,
  };
}

/** One of the ways, as it would answer. Null: nothing is chosen there, or private mode forbids it. */
export function brainOf(id: BrainId): Brain | null {
  const { private: homeOnly, privatePeer, url } = getSettings("brain");
  // Also an address at home can pass a question on, and nobody can see that from here.
  if ((homeOnly && id !== "local" && !(id === "peer" && privatePeer)) || (id === "custom" && !url)) return null;
  const chosen = chosenFor(id);
  if (homeOnly && id === "peer" && chosen?.peerId !== privatePeer) return null;
  return chosen && asBrain(id, chosen);
}

/** Never fall back to a cloud provider if the pinned worker goes away. */
export function chosenBrain(): Brain | null {
  const { id, private: homeOnly, privatePeer } = getSettings("brain");
  return homeOnly ? brainOf(privatePeer ? "peer" : "local") : id && brainOf(id);
}

export const activeBrain = async (): Promise<Brain | null> => chosenBrain();
export const activePeerId = (): string | undefined => chosenBrain()?.peerId;

/** Where a company or an address of the owner's is asked. Null: there is no key. */
export function upstreamOf({ id }: Pick<ActiveBrain, "id">): Upstream | null {
  const { url } = getSettings("brain");
  const key = takeSecret(keyName(id, url));
  if (isCompany(id)) return key ? { url: COMPANIES[id].base, headers: headersOf(id, key) } : null;
  return id === "custom" && url ? { url, headers: key ? { authorization: `Bearer ${key}` } : {}, own: true } : null;
}
