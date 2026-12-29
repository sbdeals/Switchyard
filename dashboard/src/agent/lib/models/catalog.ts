/**
 * The models Switchyard offers for the owner's own computer, and which of them
 * fit. All of them carry 65,536 tokens with little memory: the assistant needs
 * that much, and most models of this size would need gigabytes more for it.
 */
import type { Machine } from "./machine";
import type { ModelOption } from "./types";

/** How much of a conversation a model on this computer holds, in tokens. */
export const CONTEXT = 65_536;
/** The assistant refuses less. */
export const LEAST_CONTEXT = 64_000;

export interface Model {
  /** In the library of Ollama. */
  id: string;
  /** In the library of Docker. */
  docker?: string;
  name: string;
  line: string;
  /** The download. */
  bytes: number;
  /** What a whole conversation takes in memory, in MiB. */
  context: number;
  /** What it really took with everything, in MiB. Without it, it is worked out. */
  measured?: number;
  /** How much of it works for each word, in GB. That is what makes it slow on a computer without a graphics card. */
  works: number;
  vision?: true;
  licence?: string;
  /** The oldest Ollama that knows it. */
  since?: string;
}

/** What it is called in an Ollama once it has our settings: "switchyard/granite4-tiny-h". */
export const ownName = (id: string): string => `${OWN}${id.toLowerCase().replace(/[^a-z0-9.]+/g, "-")}`;
const OWN = "switchyard/";
export const isOwnName = (model: string): boolean => model.startsWith(OWN);

const LFM = "Free for people and for organizations with less than 10 million dollars of revenue a year.";

export const MODELS: readonly Model[] = [
  { id: "granite4:tiny-h", docker: "ai/granite4:h-tiny", name: "Granite 4", line: "Good with your apps. The best one for a computer without a big graphics card.", bytes: 4_230_994_792, context: 272, measured: 4_574, works: 0.6 },
  { id: "lfm3:1.7b", docker: "ai/lfm3:1.7b-q4_K_M", name: "LFM 3", line: "Small and quick, for questions and simple jobs. Now and then it mixes things up, so read what it wants to do before you say yes.", bytes: 1_099_638_463, context: 412, measured: 1_802, works: 1.1, licence: LFM, since: "0.40.13" },
  { id: "qwen3.5:9b-q4_K_M", name: "Qwen 3.5", line: "Can look at pictures. Made for a graphics card.", bytes: 6_550_825_373, context: 1_088, works: 6.6, vision: true, since: "0.30.0" },
  { id: "gemma4:12b-it-qat", docker: "ai/gemma4:12b-qat", name: "Gemma 4", line: "Good with languages, can look at pictures. Made for a graphics card.", bytes: 7_151_003_208, context: 799, works: 7.2, vision: true, since: "0.30.5" },
  { id: "gemma4:26b-a4b-it-qat", docker: "ai/gemma4:26b-a4b", name: "Gemma 4 large", line: "Cleverer, can look at pictures. Needs a lot of memory.", bytes: 15_634_199_400, context: 839, works: 2.4, vision: true, since: "0.30.5" },
  { id: "qwen3.8:27b", docker: "ai/qwen3.8:27b", name: "Qwen 3.8", line: "Clever, can look at pictures. Made for a big graphics card.", bytes: 17_741_871_939, context: 2_176, works: 17.7, vision: true, since: "0.32.12" },
  { id: "qwen4:35b-a3b", name: "Qwen 4", line: "The cleverest in this list, can look at pictures. For a very big computer.", bytes: 36_981_025_185, context: 748, works: 3.2, vision: true, since: "0.40.21" },
];

/** For the owner: "Granite 4" */
export const nameOf = (model: string): string =>
  MODELS.find(({ id, docker }) => [id, docker, ownName(id)].includes(model))?.name ?? model.replace(OWN, "");

/** Best first: for a computer whose graphics card thinks, and for one without. */
const WITH_CARD = ["qwen3.8:27b", "gemma4:12b-it-qat", "qwen3.5:9b-q4_K_M", "granite4:tiny-h", "lfm3:1.7b"];
const WITHOUT = ["granite4:tiny-h", "lfm3:1.7b"];

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** Bytes of memory. */
export const needsOf = ({ bytes, context, measured }: Pick<Model, "bytes" | "context" | "measured">): number =>
  Math.ceil((measured ?? (1.05 * bytes / MB + 250 + context) * 1.1) * MB);

/** On a card it works with bigger bites, and the screen needs something as well. */
const needsOnCard = ({ bytes, context }: Model): number => 1.05 * bytes + (context + 600 + 1_024) * MB;

const onCard = (model: Model, { card }: Machine): boolean => Boolean(card?.usable && card.memory && needsOnCard(model) <= card.memory);

/** Longer than a person likes to wait, on the processor alone. */
export const slowHere = (model: Model, machine: Machine): boolean =>
  machine.card !== undefined && !onCard(model, machine) && model.works * 4 / Math.min(4, machine.processors) >= 2;

export const gigabytes = (bytes: number): string => {
  const size = bytes / GB;
  return `${size >= 9.95 ? Math.round(size) : Number(size.toFixed(1))} GB`;
};
/** A disk and a download are sold in these. */
export const downloadSize = (bytes: number): string => `${Number((bytes / 1e9).toFixed(1))} GB`;

function fitOf(model: Model, machine: Machine, installed: boolean): Pick<ModelOption, "fits" | "why"> {
  const { total, free, disk, inside } = machine;
  const needs = needsOf(model);
  const slow = slowHere(model, machine) ? " It will be slow here." : "";
  if (!installed && disk !== null && disk < model.bytes + GB) {
    return { fits: "no", why: `Needs ${downloadSize(model.bytes)} of disk space, and some to spare. ${downloadSize(disk)} are free.` };
  }
  if (onCard(model, machine)) return { fits: "well", why: "Fits on your graphics card, so it will be quick." };
  if (inside || free === null) {
    // What is free can't be seen from here, only how big the computer is, if somebody handed that in.
    if (total === null) return { why: `Needs ${gigabytes(needs)} of memory. How much this computer has can't be seen from here.` };
    if (needs <= 0.4 * total) return { fits: "well", why: `Should fit: it needs ${gigabytes(needs)} of this computer's ${gigabytes(total)} of memory.` };
    if (needs <= 0.6 * total) return { fits: "tight", why: `Needs ${gigabytes(needs)} of this computer's ${gigabytes(total)} of memory. Close other programs while it thinks.` };
    return { fits: "no", why: `Needs ${gigabytes(needs)} of memory. This computer has ${gigabytes(total)}.` };
  }
  const left = free - needs;
  if (left >= 1.5 * GB) return { fits: "well", why: `Fits: it needs ${gigabytes(needs)} of memory, and ${gigabytes(free)} are free.${slow}` };
  if (left >= 0.5 * GB) return { fits: "tight", why: `Just fits: it needs ${gigabytes(needs)} of the ${gigabytes(free)} that are free. Your apps could get short of memory.${slow}` };
  if (total !== null && needs + 1.5 * GB > total) return { fits: "no", why: `Needs ${gigabytes(needs)} of memory. This computer has ${gigabytes(total)}, and your apps need some of it.` };
  return { fits: "no", why: `Needs ${gigabytes(needs)} of free memory. Right now ${gigabytes(free)} are free.` };
}

const RANK = { well: 0, tight: 1, unknown: 2, no: 3 } as const;

/** All of them for this computer: the best choice first, what doesn't fit last, with the reason. */
export function optionsFor(machine: Machine, installed: readonly string[], models: readonly Model[] = MODELS): ModelOption[] {
  const options = models.map((model): ModelOption => ({
    id: model.id, name: model.name, line: model.line, sizeBytes: model.bytes, needsMemory: needsOf(model),
    installed: installed.includes(model.id), vision: model.vision ?? false, ...(model.licence ? { licence: model.licence } : {}),
    ...fitOf(model, machine, installed.includes(model.id)),
  }));
  const best = bestOf(options, machine);
  const rank = (option: ModelOption) => (option.id === best ? -1 : RANK[option.fits ?? "unknown"]);
  return options
    .map((option) => (option.id === best ? { ...option, recommended: true } : option))
    .sort((a, b) => rank(a) - rank(b) || a.sizeBytes! - b.sizeBytes!);
}

function bestOf(options: readonly ModelOption[], machine: Machine): string | null {
  const order = (machine.card?.usable && machine.card.memory ? WITH_CARD : WITHOUT).filter((id) => options.some((option) => option.id === id));
  const first = (fits: ModelOption["fits"]) => order.find((id) => options.some((option) => option.id === id && option.fits === fits));
  // Nobody knows how much memory there is: the smallest one runs nearly everywhere.
  return first("well") ?? [...order].reverse().find((id) => options.some((option) => option.id === id && option.fits === "tight")) ?? (options.every(({ fits }) => !fits) ? order.at(-1) ?? null : null);
}
