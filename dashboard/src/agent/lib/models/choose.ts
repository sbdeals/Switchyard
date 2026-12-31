/** What the owner decides about the brain: looked at, put into effect, and written down. */
import "server-only";
import { z } from "zod";
import { settle } from "../assistant/change";
import { recordActivity } from "../core/activity";
import { runningJob, startJob, type JobHandle } from "../core/jobs";
import { Refusal } from "../core/route";
import { changeSettings, getSettings, type Settings } from "../core/settings";
import type { Actor, Job } from "../core/types";
import { dropSecret, putSecret, takeSecret } from "../core/vault";
import { ownAddress } from "./address";
import { dropPieces, withKeeper } from "./box";
import { asBrain, chosenBrain, keyName, modelKey, upstreamOf, type Upstream } from "./brain";
import { CONTEXT, downloadSize, LEAST_CONTEXT, nameOf, type Model } from "./catalog";
import { COMPANIES, companyModels, headersOf, isCompany, whoseKey, whyNot, type CloudModel, type Company, type Why } from "./clouds";
import { findEngine, modelOf, type Engine, type Found } from "./engines";
import { switchyardTools } from "./first-words";
import { modelsHere, roomHere } from "./info";
import { follow, forgetWords, tryOut } from "./local";
import { forgetOffer, headersFor, offered, ownModels, rememberOffer, tooSmall, type Outside } from "./offered";
import { plain } from "./ollama";
import { EFFORTS, WITH_BUDGET } from "./options";
import { pairedModel } from "./peer";
import { cancelSignIn, planModels, planWay, signOut, startSignIn, whyPlanNot } from "./plan";
import { knock, Refused, say, usesTool } from "./say";
import { clearProblem, noteProblem, stopOutside, tellState, timeLeft } from "./state";
import type { BrainId, Chosen, ModelOption, SignIn } from "./types";
import { ask } from "./web";
import { cloudVoice } from "../voice/providers";

/** What the owner wanted last: a model of this computer by its id, or one of the other ways. A download can take an hour, and they may think of something else. */
const g = globalThis as unknown as { __switchyardBrainWish?: { last: string | null } };
const wish = (g.__switchyardBrainWish ??= { last: null });
/** For tests. */
export const forgetWishes = (): void => { wish.last = null; };

/** How much of getting a model is the download. */
const DOWNLOAD = 0.8;
/** Some think before they use a tool. */
const TRY_MOST = 2_000;
const HIGHEST_LIMIT = 100_000;

const written = (owner: Actor, action: string, title: string, detail = "") => void recordActivity({ actor: owner, action, title, detail, result: "done" });

/** Something about the brain is different now. */
async function changed(): Promise<void> {
  clearProblem();
  void follow();
  tellState();
  // It is decided, also when the assistant can't hear of it right now. It looks when it wakes up.
  await settle().catch((error: unknown) => console.warn("[brain] telling the assistant:", error instanceof Error ? error.message : error));
}

async function answerWith(owner: Actor, id: BrainId, chosen: Chosen, more: Partial<Settings["brain"]> = {}): Promise<void> {
  const before = getSettings("brain");
  changeSettings("brain", { ...more, id, model: chosen.model, choices: { ...before.choices, [id]: chosen }, ...(id === "local" ? { privatePeer: null } : {}) });
  if (before.id !== id || before.model !== chosen.model || before.choices[id]?.peerId !== chosen.peerId) written(owner, "brain.choose", `Chose ${asBrain(id, chosen).label}`);
  await changed();
}

// ---- a model on this computer --------------------------------------------------------------------------------------

const isIt = (chosen: Chosen | undefined, kind: string, id: string): chosen is Chosen => chosen?.engine === kind && (chosen.from ?? chosen.model) === id;
const setPieces = (id: string, bytes: number | undefined) => {
  const pieces = { ...getSettings("brain").pieces };
  delete pieces[id];
  changeSettings("brain", { pieces: bytes === undefined ? pieces : { ...pieces, [id]: bytes } });
};

/** Gets a model if it isn't here yet, tries it out, and lets it answer. Null: it was ready, so there is nothing to wait for. */
export async function chooseLocal(owner: Actor, id: string): Promise<Job | null> {
  const engine = await findEngine();
  if (!engine) throw new Refusal("There is no program on this computer yet that can run a model. Get that first.", 409);
  const known = getSettings("brain").choices.local;
  const found = (await engine.found()).find((one) => one.id === id);
  if (found && isIt(known, engine.kind, id)) {
    wish.last = id;
    await answerWith(owner, "local", known);
    return null;
  }
  const model = modelOf(id);
  if (found?.whyNot) throw new Refusal(found.whyNot);
  if (!found) {
    if (!model || !engine.get) throw new Refusal("This model isn't here.", 404);
    const option = (await modelsHere(engine, await roomHere(engine))).find((one) => one.id === id);
    if (option?.fits === "no") throw new Refusal(option.why ?? "It doesn't fit on this computer.", 409);
  }
  wish.last = id;
  return startJob({ kind: "model", subject: id, title: model?.name ?? found!.name }, (job) => bring(owner, engine, id, model, found, job));
}

async function bring(owner: Actor, engine: Engine, id: string, model: Model | undefined, found: Found | undefined, { signal, progress }: JobHandle): Promise<string> {
  const name = model?.name ?? found!.name;
  if (!found && model) {
    await download(engine, model, { signal, progress });
    written(owner, "brain.get", `Got ${name} for this computer`, `${downloadSize(model.bytes)} on the disk`);
    // Trying it out would send the other one to sleep.
    if (wish.last !== id && chosenBrain()) return `${name} is here`;
  }
  const from = found ? 0 : DOWNLOAD;
  const chosen: Chosen = {
    model: await engine.take(id), name, contextLength: CONTEXT, maxOutput: null, vision: found?.vision ?? model?.vision ?? false, price: null, engine: engine.kind, from: id,
  };
  await tryOut(chosen, { signal, step: (share, note) => progress(from + (1 - from) * share, note) }, (local) => {
    const { id: now, choices } = getSettings("brain");
    const answers = wish.last === id || !now;
    changeSettings("brain", { choices: { ...choices, local }, ...(answers ? { id: "local" as const, model: local.model, privatePeer: null } : {}) });
    if (answers) written(owner, "brain.choose", `Chose ${asBrain("local", local).label}`);
  });
  await changed();
  return `${name} is ready`;
}

async function download(engine: Engine, model: Model, { signal, progress }: Pick<JobHandle, "signal" | "progress">): Promise<void> {
  const before = getSettings("brain").pieces[model.id];
  const began = Date.now();
  let first: number | null = null;
  let here: number | undefined;
  let share: number | null = null;
  // Written down first: Switchyard could end in the middle of it.
  setPieces(model.id, before ?? 0);
  try {
    await engine.get!(model, {
      signal,
      note: (text) => progress(share, text),
      progress(bytes, checking) {
        here = bytes;
        first ??= bytes;
        share = DOWNLOAD * bytes / model.bytes;
        const took = Date.now() - began;
        const left = took > 10_000 && bytes > first ? `, ${timeLeft((model.bytes - bytes) * took / (bytes - first))}` : "";
        progress(share, checking ? "Looks it over" : `${downloadSize(bytes)} of ${downloadSize(model.bytes)}${left}`);
      },
    });
    setPieces(model.id, undefined);
  } catch (error) {
    // Nothing is left when the disk was full.
    setPieces(model.id, here === undefined ? before : here || undefined);
    throw error;
  }
}

/** Forget only this saved choice. The host program can be offline. */
async function clearChoice(id: string, kind: string): Promise<boolean> {
  const { id: now, choices } = getSettings("brain");
  if (!isIt(choices.local, kind, id)) return false;
  changeSettings("brain", { ...(now === "local" ? { id: null, model: null } : {}), choices: { ...choices, local: undefined } });
  await changed();
  return true;
}

function checkDownload(): void {
  if (runningJob("model")) throw new Refusal("A model is on its way right now. Do this after that, or stop it.", 409);
}

export async function disconnectLocal(owner: Actor, id: string, kind: string): Promise<void> {
  checkDownload();
  if (!(await clearChoice(id, kind))) throw new Refusal("This model is no longer connected.", 409);
  written(owner, "brain.disconnect", `Disconnected ${id} from Switchyard`);
}

/** Discarding an interrupted download must never delete a model that finished in the meantime. */
export async function removeLocal(owner: Actor, id: string, kind: string, action: "delete" | "discard"): Promise<void> {
  const engine = await findEngine();
  if (!engine) throw new Refusal("There is no model on this computer.", 404);
  if (engine.kind !== kind || !engine.get) throw new Refusal("The program running your models has changed. Refresh the page.", 409);
  const installed = (await engine.found()).some((one) => one.id === id);
  checkDownload();
  if (action === "discard") {
    if (installed || !Object.hasOwn(getSettings("brain").pieces, id)) throw new Refusal("There is no unfinished download for this model.", 409);
    if (engine.kind === "own") { await withKeeper(dropPieces); changeSettings("brain", { pieces: {} }); } else setPieces(id, undefined);
    return;
  }
  if (action !== "delete" || !installed) throw new Refusal("This model isn't here.", 404);
  await clearChoice(id, kind);
  await engine.remove(id);
  if (Object.hasOwn(getSettings("brain").pieces, id)) setPieces(id, undefined);
  written(owner, "brain.remove", `Removed ${modelOf(id)?.name ?? nameOf(id)} from this computer`);
}

// ---- somebody outside ----------------------------------------------------------------------------------------------

function openToOutside(): void {
  if (getSettings("brain").private) throw new Refusal("Private mode is on, so nobody outside of this computer is asked. Switch it off first.", 409);
}

const asChosen = ({ id, name, contextLength, maxOutput, vision, price }: CloudModel): Chosen => ({ model: id, name, contextLength, maxOutput, vision, price });
/** What was chosen there before, or what is best for most. */
const best = (id: Outside, models: CloudModel[]): CloudModel | undefined =>
  models.find((one) => one.id === getSettings("brain").choices[id]?.model) ?? models.find(({ recommended }) => recommended) ?? models[0];

class SaysNo extends Refusal {
  constructor(readonly why: Why) { super(why.text, 400); }
}

/** Asks the smallest question there is. */
async function tryOutside(id: Exclude<Outside, "custom">, chosen: Chosen, way: Upstream): Promise<void> {
  const name = isCompany(id) ? COMPANIES[id].name : "ChatGPT";
  try {
    await knock(asBrain(id, chosen), way);
  } catch (error) {
    if (!(error instanceof Refused)) throw new Refusal(`${name} can't be reached right now. Is this computer connected to the internet?`, 503);
    throw new SaysNo(id === "chatgpt" ? whyPlanNot(error.status, error.message) : whyNot(error.status, error.message, name));
  }
}

/** Lets one of the other ways answer. `model` null: the one from before, or the best. */
export async function chooseOutside(owner: Actor, id: Outside, model: string | null): Promise<void> {
  openToOutside();
  const models = await offered(id);
  const found = model === null ? best(id, models) : models.find((one) => one.id === model);
  const name = isCompany(id) ? COMPANIES[id].name : id === "chatgpt" ? "Your ChatGPT plan" : "Your server";
  if (!found) throw new Refusal(`${name} doesn't offer this model to you (anymore). Choose another one.`, 404);
  const { url } = getSettings("brain");
  let chosen = asChosen(found);
  if (id === "custom") chosen = await tryOwn(url!, takeSecret(keyName(id, url)), found);
  else await tryOutside(id, chosen, id === "chatgpt" ? await planWay() : upstreamOf({ id })!);
  wish.last = id;
  await answerWith(owner, id, chosen);
}

/** The key as it was meant: people copy a space or a line's end with it. */
function cleanKey(typed: unknown): string {
  const key = typeof typed === "string" ? typed.trim() : "";
  if (key && (/[^\x21-\x7e]/.test(key) || key.length > 1_000)) throw new Refusal("This isn't a whole key. Copy it again, all of it.");
  return key;
}

/** A company's key: looked at, tried with one tiny question, and only then used. */
export async function enterKey(owner: Actor, id: Company, typed: unknown): Promise<void> {
  openToOutside();
  const { name } = COMPANIES[id];
  const key = cleanKey(typed);
  if (!key) throw new Refusal("Paste the key first.");
  if (/^sk-ant-oat/.test(key)) throw new Refusal("This one belongs to a Claude plan, and Anthropic only lets its own programs use that. Make a key for Switchyard at platform.claude.com.");
  const whose = whoseKey(key);
  if (whose && whose !== id) throw new Refusal(`This looks like a key for ${COMPANIES[whose].name}, not for ${name}.`);
  const models = await companyModels(id, key);
  const found = best(id, models);
  if (!found) throw new Refusal(`This key may not use any model of ${name} that fits here.`);
  const keep = () => { putSecret(keyName(id), key); rememberOffer(id, models); written(owner, "brain.key", `Entered a key for ${name}`); };
  const chosen = asChosen(found);
  try {
    await tryOutside(id, chosen, { url: COMPANIES[id].base, headers: headersOf(id, key) });
  } catch (error) {
    if (!(error instanceof SaysNo) || ["auth", "region"].includes(error.why.code)) throw error;
    keep();
    // The one that worked is gone, so the next question would fail.
    if (getSettings("brain").id === id) noteProblem(error.message, error.why.code === "billing" ? Infinity : 0);
    throw new Refusal(`${error.message} Your key is kept, so after that you only have to choose a model.`, error.status);
  }
  keep();
  wish.last = id;
  await answerWith(owner, id, chosen);
}

/** Only the owner can opt in to sending conversations to a particular pairing. */
export async function choosePeer(owner: Actor, value: unknown): Promise<void> {
  openToOutside();
  const choice = z.strictObject({ id: z.string().regex(/^peer_[a-z0-9]+_[a-f0-9]{10}$/), model: z.string().min(1).max(160), consent: z.literal(true) }).safeParse(value);
  if (!choice.success) throw new Refusal("Confirm that this paired computer may receive your conversations and tool results.");
  const peerId = choice.data.id;
  const before = chosenBrain();
  const { url, headers, model, name } = await pairedModel(peerId, choice.data.model);
  const listing = await ask<{ data?: { id: string; context_length?: number }[] }>(`${url}/models`, { headers, timeoutMs: 10_000 }).catch(() => null);
  const models = listing?.json?.data;
  if (listing?.status !== 200 || !Array.isArray(models) || models.length !== 1 || models[0]?.id !== model) {
    throw new Refusal("The paired computer didn't offer the expected model.", 502);
  }
  const room = models[0].context_length ?? CONTEXT;
  if (!Number.isSafeInteger(room) || room < LEAST_CONTEXT) throw new Refusal("This model needs a context length of at least 64,000 tokens.");
  const said = await usesTool(await switchyardTools(), TRY_MOST, async (body) => {
    const way = await pairedModel(peerId, model);
    return say(way, { model, ...body }, AbortSignal.timeout(5 * 60_000)).catch(() => {
      throw new Refusal("The paired computer couldn't answer the test question. Check its model and try again.", 502);
    });
  });
  if (!said) throw new Refusal("The paired model couldn't use a Switchyard tool. Choose another model.");
  // A slow test must not override a newer choice or authorize a replacement model.
  await pairedModel(peerId, model);
  const now = chosenBrain();
  if ((before && modelKey(before)) !== (now && modelKey(now))) throw new Refusal("The active model changed during the test. Choose again.", 409);
  wish.last = "peer";
  await answerWith(owner, "peer", { peerId, model, name: `${model} (${name})`, contextLength: room, maxOutput: 32_768, vision: false, price: null });
}

/** A brain at an address of the owner's. Returns what there is to choose from, if it isn't clear which one is meant. */
export async function enterAddress(owner: Actor, { url, key: typed, model }: { url: unknown; key?: unknown; model?: unknown }): Promise<{ models: ModelOption[] } | null> {
  openToOutside();
  let at: string;
  try { at = ownAddress(typeof url === "string" ? url : ""); } catch (error) { throw new Refusal((error as Error).message); }
  // A key belongs to its address, so this one can only find its own.
  const key = cleanKey(typed) || takeSecret(keyName("custom", at));
  const models = await ownModels(at, key);
  if (!models.length) throw new Refusal("There is no model there yet.", 409);
  const found = models.length === 1 ? models[0] : models.find(({ id }) => id === model);
  if (!found) return { models: models.map(({ id, name, line, contextLength }) => ({ id, name, line: "", ...(contextLength < LEAST_CONTEXT ? { fits: "no" as const, why: line } : {}) })) };
  const chosen = await tryOwn(at, key, found);
  const before = getSettings("brain").url;
  if (before && before !== at) dropSecret(keyName("custom", before));
  if (key) putSecret(keyName("custom", at), key);
  rememberOffer("custom", models);
  wish.last = "custom";
  await answerWith(owner, "custom", chosen, { url: at });
  return null;
}

/** Nobody knows what answers at an address of the owner's, so it has to show that it can do the job. */
async function tryOwn(at: string, key: string | null, model: CloudModel): Promise<Chosen> {
  if (model.contextLength < LEAST_CONTEXT) throw new Refusal(model.line);
  const headers = headersFor(key);
  const said = await usesTool(await switchyardTools(), TRY_MOST, (body) => say({ url: at, headers, own: true }, { model: model.id, ...body }, AbortSignal.timeout(5 * 60_000))).catch((error: unknown) => {
    throw error instanceof Refused ? new SaysNo(whyNot(error.status, error.message, "Your server")) : new Refusal("Your server stopped answering in the middle of it. Try again.", 502);
  });
  if (!said) throw new Refusal(`${model.name} was tried with one of Switchyard's tools and couldn't use it. Choose another model.`);
  const { room, how } = await roomAt(at, model.id, headers);
  if (room !== null && room < LEAST_CONTEXT) throw new Refusal(`${tooSmall(room)} ${how}`);
  return { ...asChosen({ ...model, contextLength: room ?? model.contextLength }), ...(model.supportsResponses ? { supportsResponses: true } : {}) };
}

/** How much of a conversation the model that was just asked has room for. Ollama and LM Studio only tell it here. */
async function roomAt(at: string, model: string, headers: Record<string, string>): Promise<{ room: number | null; how: string }> {
  const look = async <T>(path: string) => {
    const answer = await ask<T>(at.replace(/\/v1$/, "") + path, { own: true, headers, timeoutMs: 5_000 }).catch(() => null);
    return answer?.status === 200 ? answer.json : null;
  };
  const ollama = (await look<{ models?: { name: string; context_length?: number }[] }>("/api/ps"))?.models?.find?.(({ name }) => plain(name) === plain(model));
  if (ollama) return { room: ollama.context_length ?? null, how: `Set OLLAMA_CONTEXT_LENGTH=${CONTEXT} on that computer, start Ollama again, and try it once more.` };
  const studio = (await look<{ models?: { key: string; loaded_instances?: { config?: { context_length?: number } }[] }[] }>("/api/v1/models"))?.models?.find?.(({ key }) => key === model);
  return { room: studio?.loaded_instances?.[0]?.config?.context_length ?? null, how: `Load it in LM Studio with a context length of ${CONTEXT}, and try it once more.` };
}

/** Takes a key, an address or a sign-in away. */
export async function forgetWay(owner: Actor, id: Outside): Promise<void> {
  const { id: now, url, choices } = getSettings("brain");
  if (id === "chatgpt") signOut(); else dropSecret(keyName(id, url));
  forgetOffer(id);
  changeSettings("brain", { ...(now === id ? { id: null, model: null } : {}), ...(id === "custom" ? { url: null, choices: { ...choices, custom: undefined } } : {}) });
  written(owner, "brain.forget", id === "chatgpt" ? "Signed out of ChatGPT" : id === "custom" ? "Took the address of your own brain away" : `Took the key for ${COMPANIES[id].name} away`);
  await changed();
}

/** Gives a code that the owner types in at OpenAI. Once they have, their plan answers. */
export async function signInToPlan(owner: Actor): Promise<SignIn> {
  openToOutside();
  return startSignIn(async () => {
    written(owner, "brain.key", "Signed in to ChatGPT");
    rememberOffer("chatgpt", await planModels());
    await chooseOutside(owner, "chatgpt", null);
  });
}

// ---- rules ---------------------------------------------------------------------------------------------------------

const optionsSchema = z.strictObject({
  key: z.string(), turns: z.int().positive(), tools: z.enum(["full", "basic"]),
  reasoning: z.enum(EFFORTS), hints: z.boolean(), output: z.int().positive().nullable(),
});

export async function setModelOptions(owner: Actor, value: unknown): Promise<void> {
  const result = optionsSchema.safeParse(value);
  if (!result.success) throw new Refusal("Check the model settings. Limits must be positive whole numbers.");
  const { key, ...options } = result.data;
  const brain = chosenBrain();
  if (!brain || modelKey(brain) !== key) throw new Refusal("The active model changed. Check its settings before saving.", 409);
  if (options.hints && !brain.local) throw new Refusal("App hints are only available on this computer.");
  if (options.output && (brain.speaks === "codex" || (brain.maxOutput && options.output > brain.maxOutput))) {
    throw new Refusal("This model does not support that output limit.");
  }
  if (brain.speaks === "anthropic" && (options.reasoning === "none" || (WITH_BUDGET.test(brain.model) && options.reasoning !== "auto"))) {
    throw new Refusal("This model does not support that reasoning level.");
  }
  changeSettings("brain", { options: { ...getSettings("brain").options, [key]: options } });
  written(owner, "brain.options", `Changed settings for ${brain.label}`);
  if (brain.local) forgetWords();
  await changed();
}

/** The ordinary private switch is strictly local. Only an explicit, current pairing can be pinned instead. */
export async function setPrivate(owner: Actor, on: boolean, privatePeer: string | null = null): Promise<void> {
  const before = getSettings("brain");
  if (privatePeer !== null && (!on || !privatePeer || before.private || chosenBrain()?.peerId !== privatePeer)) {
    throw new Refusal("The selected computer changed. Check your model and try again.", 409);
  }
  if (before.private === on && before.privatePeer === privatePeer) return;
  changeSettings("brain", { private: on, privatePeer });
  if (on && cloudVoice(getSettings("voice").provider)) changeSettings("voice", { provider: "agent" });
  if (on) { stopOutside(); cancelSignIn(); }
  written(owner, "brain.private", privatePeer ? "Restricted models to the selected paired computer" : `Switched private mode ${on ? "on" : "off"}`);
  await changed();
}

export async function setLimit(owner: Actor, dollars: unknown): Promise<void> {
  if (dollars !== null && !(typeof dollars === "number" && dollars >= 0.01 && dollars <= HIGHEST_LIMIT)) {
    throw new Refusal("Enter an amount in dollars, such as 20. If nothing at all may be paid, choose a model on this computer.");
  }
  const limit = dollars === null ? null : Math.round((dollars as number) * 100) / 100;
  if (getSettings("brain").monthlyLimit === limit) return;
  changeSettings("brain", { monthlyLimit: limit });
  if (limit !== null && cloudVoice(getSettings("voice").provider)) changeSettings("voice", { provider: "agent" });
  written(owner, "brain.limit", limit === null ? "Took the limit for paid brains away" : `Set a limit of $${limit} a month for paid brains`);
  clearProblem();
}
