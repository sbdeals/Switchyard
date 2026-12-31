/** Everything the page about the brain shows. */
import "server-only";
import { CODERS } from "../assistant/coder-list";
import { characterOf, screen } from "../assistant/home";
import { getSettings } from "../core/settings";
import { secretInfo } from "../core/vault";
import { hostOf } from "./address";
import { engineUse } from "./box";
import { asBrain, chosenBrain, keyName, modelKey, type Brain } from "./brain";
import { MODELS, optionsFor, type Model } from "./catalog";
import { COMPANIES, isCompany, perQuestion, type CloudModel, type Company } from "./clouds";
import { findEngine, type Engine } from "./engines";
import { describeMachine, lookAtMachine, type Machine } from "./machine";
import { offered, offeredBefore, type Outside } from "./offered";
import { signIn } from "./plan";
import { brainState, life } from "./state";
import type { BrainInfo, BrainOption, ModelOption } from "./types";
import { monthSoFar } from "./usage";

/** A list of models can be old for once. The page can't wait. */
const LISTS_WITHIN_MS = 1_500;
/** What a conversation may take with a model nobody has measured, in MiB. */
const UNKNOWN_CONTEXT = 1_500;

/** What this computer has for a model. What the one that is awake takes is free again when another one is chosen. */
export async function roomHere(engine: Engine | null): Promise<Machine> {
  const machine = await lookAtMachine();
  return engine?.kind === "own" && machine.free !== null ? { ...machine, free: machine.free + await engineUse() } : machine;
}

/** The models for this computer: what is here, and what would fit. */
export async function modelsHere(engine: Engine | null, room: Machine): Promise<ModelOption[]> {
  const { choices: { local }, pieces } = getSettings("brain");
  const found = (await engine?.found().catch(() => [])) ?? [];
  const known = engine && !engine.get ? [] : MODELS.filter(({ docker }) => engine?.kind !== "docker" || docker);
  const others = found.filter(({ id }) => !known.some((model) => model.id === id));
  const ids = found.map(({ id }) => id);
  const theirs = optionsFor(room, ids, others.map(({ id, name, bytes, vision }): Model => ({
    id, name, line: `Already in ${engine!.name}.`, bytes: bytes ?? 0, context: UNKNOWN_CONTEXT, works: 0, ...(vision ? { vision } : {}),
  }))).map((option): ModelOption => {
    const { bytes, whyNot } = others.find(({ id }) => id === option.id)!;
    const { needsMemory, sizeBytes, ...rest } = option;
    if (whyNot) return { ...rest, ...(bytes ? { sizeBytes } : {}), fits: "no", why: whyNot };
    return bytes ? { ...rest, sizeBytes, needsMemory } : { ...rest, fits: undefined, why: "How much memory it needs can't be seen from here." };
  });
  return [...optionsFor(room, ids, known), ...theirs].map((option) => {
    const chosen = local !== undefined && local.engine === engine?.kind && (local.from ?? local.model) === option.id;
    return {
      ...option, ...(pieces[option.id] !== undefined && !option.installed ? { pieces: pieces[option.id] } : {}),
      ...(chosen ? { tools: true, writes: local.writes, running: Boolean(chosenBrain()?.local) && life().stage === "ready" } : {}),
    };
  });
}

const optionOf = ({ id, name, line, vision, price, recommended }: CloudModel): ModelOption => ({ id, name, line, vision, perQuestion: perQuestion(price), ...(recommended ? { recommended } : {}) });

/** The models of a way outside: asked for, if somebody may be asked and answers quickly. */
async function listOf(id: Outside, mayAsk: boolean): Promise<{ models: ModelOption[]; problem?: string }> {
  const late = new Promise<null>((resolve) => { setTimeout(() => resolve(null), LISTS_WITHIN_MS).unref(); });
  let problem: string | undefined;
  const models = mayAsk ? await Promise.race([offered(id), late]).catch((error: Error) => { problem = error.message; return null; }) : null;
  return { models: (models ?? offeredBefore(id)).map(optionOf), ...(problem ? { problem } : {}) };
}

const COMPANY_ORDER: readonly Company[] = ["openai", "anthropic", "google", "openrouter"];

async function outside(id: Outside, signedIn: boolean): Promise<BrainOption> {
  const { private: homeOnly, url, choices } = getSettings("brain");
  const key = secretInfo(keyName(id, url)).find(({ name }) => name === keyName(id, url));
  const there = id === "chatgpt" ? signedIn : id === "custom" ? url !== null : Boolean(key?.readable);
  const chosen = choices[id];
  const { models, problem } = await listOf(id, there && !homeOnly);
  // The one that is chosen stays in the list, whatever the list says today.
  if (chosen && there && !models.some((one) => one.id === chosen.model)) models.unshift(optionOf({ ...chosen, id: chosen.model, line: "" }));
  return {
    id, ready: there && chosen !== undefined, model: chosen?.model ?? null, models,
    ...(isCompany(id) ? { name: COMPANIES[id].name, kind: "key" as const, line: COMPANIES[id].line, keyPage: COMPANIES[id].keyPage }
      : id === "chatgpt" ? { name: "Your ChatGPT plan", kind: "plan" as const, line: "The account that you may have already." }
      : { name: "Your own server", kind: "custom" as const, line: "A brain on another computer that you look after, with Ollama, LM Studio, vLLM or something like them." }),
    ...(key && id !== "chatgpt" ? { keyHint: key.hint } : {}), ...(url && id === "custom" ? { url } : {}),
    ...(key && !key.readable ? { problem: "Switchyard can't read this key anymore. Enter it again." } : problem ? { problem } : {}),
  };
}

/** Who gets to read what the owner asks, and what is read for an answer. */
export function whoReads(brain: Brain | null): string {
  if (!brain) return "Nothing answers yet, so no question leaves this computer.";
  if (brain.local) return brain.engine === "lmstudio" ? "Your questions stay on your own computers." : "Your questions never leave this computer.";
  const what = "Your questions, and what is read to answer them, go to";
  if (brain.id === "peer") return "The paired computer receives your questions, conversation history, saved notes and tool results.";
  if (brain.id === "custom") return `${what} ${hostOf(getSettings("brain").url!)}. Whether they go on from there can't be seen from here.`;
  if (brain.id === "openrouter") return `${what} OpenRouter, and from there to the company of the model.`;
  return `${what} ${isCompany(brain.id) ? COMPANIES[brain.id].name : "OpenAI"}.`;
}

/** The programs for bigger jobs think at their makers', whoever answers here. In private mode they rest. */
function andHelpers(): string {
  const coders = getSettings("brain").private ? [] : getSettings("assistant").coders;
  return coders.map((id) => ` What ${CODERS[id].name} works on goes to ${CODERS[id].maker}.`).join("");
}

export async function brainInfo(): Promise<BrainInfo> {
  const { id, private: homeOnly, monthlyLimit, choices } = getSettings("brain");
  const engine = await findEngine();
  const room = await roomHere(engine);
  const papers = signIn();
  const [models, ...others] = await Promise.all([
    modelsHere(engine, room), ...(["chatgpt", ...COMPANY_ORDER, "custom"] as const).map((one) => outside(one, papers.state === "in")),
  ]);
  const brain = chosenBrain();
  const assistant = getSettings("assistant");
  const kept = choices[homeOnly ? id ?? "local" : "local"];
  return {
    state: brainState(), active: brain && {
      id: brain.id, label: brain.label, local: brain.local, key: modelKey(brain),
      ...(brain.peerId ? { peerId: brain.peerId } : {}),
      model: brain.model, speaks: brain.speaks, options: brain.options, maxOutput: brain.maxOutput,
      instructions: [characterOf(assistant, brain).trim(), screen(assistant)].join("\n\n"),
    }, leaves: whoReads(brain) + andHelpers(), private: homeOnly, monthlyLimit,
    otherwise: kept ? asBrain(homeOnly ? id ?? "local" : "local", kept).label : null, month: monthSoFar(), signIn: papers,
    ways: [{
      id: "local", name: "On this computer", kind: "local", line: "A model that runs right here, like an app.", ready: choices.local !== undefined, engine: choices.local?.engine, model: choices.local?.from ?? choices.local?.model ?? null, models,
    }, ...others],
    engine: { kind: engine?.kind ?? null, name: engine?.name ?? "", needsProgram: engine === null, gets: Boolean(engine?.get), card: room.card === undefined ? null : Boolean(room.card?.usable), computer: describeMachine(room) },
  };
}
