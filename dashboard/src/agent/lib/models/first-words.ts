/**
 * What stands at the start of every conversation: who the assistant is, what
 * it remembers, the date, and its tools. A model on a computer without a
 * graphics card needs minutes to read this, so it reads it before anybody asks.
 */
import "server-only";
import { createHash } from "node:crypto";
import { release } from "node:os";
import { ASSISTANT, characterOf, screen } from "../assistant/home";
import { withSavedNotes } from "../assistant/memory-context";
import { runInBox } from "../containers";
import { getSettings } from "../core/settings";
import { describe } from "../gateway/mcp";
import { offeredTools } from "../gateway/registry";
import { environment, GUIDANCE, PROFILE } from "./frame";
import type { ActiveBrain } from "./types";

export interface ToolText { type: "function"; function: { name: string; description: string; parameters: unknown } }
export interface FirstWords { system: string; tools: ToolText[]; /** The same words, the same hash. */ hash: string }

/** The engine gives every object in a tool's description a list of properties, also when it has none. */
function filled(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(filled);
  if (!schema || typeof schema !== "object") return schema;
  const inner = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, filled(value)]));
  return inner.type === "object" ? { ...inner, properties: inner.properties ?? {}, required: inner.required ?? [] } : inner;
}

/** Switchyard's tools in the same format as the engine sends them. */
export async function switchyardTools(basic = false): Promise<ToolText[]> {
  const tools = await offeredTools({ actor: { kind: "assistant", name: getSettings("assistant").name }, access: "work", basic });
  return tools.map(describe).map(({ name, description, inputSchema }): ToolText => ({ type: "function", function: { name: `mcp__switchyard__${name}`, description, parameters: filled(inputSchema) } }))
    .sort((a, b) => (a.function.name < b.function.name ? -1 : 1));
}

/** "CET". Its computer knows the short names of all time zones. This one only knows some. */
async function shortName(zone: string, now: Date): Promise<string> {
  const { code, out } = await runInBox(ASSISTANT, ["env", `TZ=${zone}`, "date", "+%Z"]).catch(() => ({ code: 1, out: "" }));
  if (code === 0 && out.trim()) return out.trim();
  const names = ["en-US", "en-GB"].map((language) => partOf(new Intl.DateTimeFormat(language, { timeZone: zone, timeZoneName: "short" }), now));
  return names.find((name) => !/^GMT./.test(name)) ?? names[0].replace(/^GMT([+-])(\d+)(?::(\d+))?$/, (_, sign: string, hours: string, minutes = "") => sign + hours.padStart(2, "0") + minutes);
}
const partOf = (format: Intl.DateTimeFormat, now: Date) => format.formatToParts(now).find(({ type }) => type === "timeZoneName")!.value;

async function today(now: Date): Promise<string> {
  const zone = getSettings("assistant").timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const short = await shortName(zone, now);
  const offset = partOf(new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }), now).slice(3) || "+00:00";
  const day = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "long", day: "2-digit", year: "numeric" }).format(now);
  return `Conversation started: ${day} (${[zone, ...(short === zone ? [] : [short]), `UTC${offset}`].join(", ")})`;
}

export async function firstWords(brain: ActiveBrain, now = new Date()): Promise<FirstWords> {
  const settings = getSettings("assistant");
  const [tools, date] = await Promise.all([switchyardTools(brain.options?.tools === "basic"), today(now)]);
  const system = [
    characterOf(settings, brain).trim(), GUIDANCE, screen(settings), PROFILE,
    `${date}\nModel: ${brain.model}\nProvider: custom\nPlatform: desktop`, environment(release()),
  ].join("\n\n");
  return known(withSavedNotes(system), tools);
}

/** Of what the assistant really asked. */
export function known(system: string, tools: ToolText[]): FirstWords {
  return { system, tools, hash: createHash("sha256").update(JSON.stringify([system, tools])).digest("hex") };
}
