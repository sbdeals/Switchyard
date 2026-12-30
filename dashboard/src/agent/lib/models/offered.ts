/** The models of the ways that lead outside, as far as the owner's key or sign-in may use them. */
import "server-only";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { takeSecret } from "../core/vault";
import { hostOf } from "./address";
import { keyName } from "./brain";
import { CONTEXT, LEAST_CONTEXT } from "./catalog";
import { COMPANIES, companyModels, isCompany, knownModels, type CloudModel } from "./clouds";
import { planModels } from "./plan";
import type { BrainId } from "./types";
import { ask, type Answer } from "./web";

/** Paired computers are selected separately, with explicit consent in Settings. */
export type Outside = Exclude<BrainId, "local" | "peer">;
export const isOutside = (id: unknown): id is Outside => id === "chatgpt" || id === "custom" || isCompany(id);

/** They change every few weeks. */
const KEEP_MS = 6 * 60 * 60_000;
const g = globalThis as unknown as { __switchyardOffers?: Map<Outside, { at: number; models: CloudModel[] }> };
const kept = (g.__switchyardOffers ??= new Map());

export const rememberOffer = (id: Outside, models: CloudModel[]): CloudModel[] => { kept.set(id, { at: Date.now(), models }); return models; };
/** The key or the address was changed. */
export const forgetOffer = (id: Outside): void => void kept.delete(id);
/** For tests. */
export const forgetOffers = (): void => kept.clear();

/** Asks for the list, if it wasn't asked for lately. */
export async function offered(id: Outside): Promise<CloudModel[]> {
  const last = kept.get(id);
  if (last && Date.now() - last.at < KEEP_MS) return last.models;
  if (id === "chatgpt") return rememberOffer(id, await planModels());
  const { url } = getSettings("brain");
  const key = takeSecret(keyName(id, url));
  if (id === "custom") return url ? rememberOffer(id, await ownModels(url, key)) : [];
  if (!key) throw new Refusal(`There is no key for ${COMPANIES[id].name} yet. Enter one first.`, 409);
  return rememberOffer(id, await companyModels(id, key));
}

/** What can be said without asking anybody. */
export const offeredBefore = (id: Outside): CloudModel[] => kept.get(id)?.models ?? (isCompany(id) ? knownModels(id) : []);

interface Listed {
  data?: { id?: string; name?: string; context_length?: number; max_model_len?: number; context_window?: number; meta?: { n_ctx?: number } | null; architecture?: { input_modalities?: string[] }; supported_endpoints?: string[] }[];
}

export const headersFor = (key: string | null): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});
export const tooSmall = (room: number): string => `It is set up there for short conversations only: its context length is ${room.toLocaleString("en-US")}. The assistant needs ${LEAST_CONTEXT.toLocaleString("en-US")} or more.`;

/** What answers at an address of the owner's. */
export async function ownModels(at: string, key: string | null): Promise<CloudModel[]> {
  let answer: Answer<Listed>;
  try {
    answer = await ask<Listed>(`${at}/models`, { own: true, headers: headersFor(key), timeoutMs: 10_000 });
  } catch { throw new Refusal(`Nothing answers at ${hostOf(at)}. Is it switched on, and does it let other computers in?`, 502); }
  if (answer.status === 401 || answer.status === 403) throw new Refusal(key ? "It didn't accept this key." : "It wants a key.", 400);
  if (answer.status !== 200 || !Array.isArray(answer.json?.data)) throw new Refusal("Something answers there, but it isn't a brain that Switchyard can talk to.", 502);
  return answer.json.data.flatMap(({ id, name, context_length, max_model_len, context_window, meta, architecture, supported_endpoints }) => {
    if (!id) return [];
    const room = context_length ?? max_model_len ?? context_window ?? meta?.n_ctx;
    return [{
      id, name: name ?? id, line: room && room < LEAST_CONTEXT ? tooSmall(room) : "", contextLength: room ?? CONTEXT, maxOutput: null, vision: architecture?.input_modalities?.includes("image") ?? false, price: null,
      ...(Array.isArray(supported_endpoints) && supported_endpoints.some((path) => ["/v1/responses", "/responses", "responses"].includes(path)) ? { supportsResponses: true } : {}),
    }];
  });
}
