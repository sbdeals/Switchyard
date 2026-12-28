/**
 * What the assistant can do with the papers in Paperless. It has a user of its
 * own there, who may read, add and file papers, and can't delete or share any.
 */
import "server-only";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { addedFile, MOST_ADDED, notAdded } from "../assistant/added";
import { isFilingWish, wordsAndFiles } from "../assistant/added-line";
import { listMessages } from "../assistant/conversations";
import { partsOf } from "../assistant/documents";
import { readBytes } from "../assistant/folders";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { quoted } from "../gateway/redact";
import { tool } from "../gateway/registry";
import type { Tool, ToolContext, ToolResult } from "../gateway/types";
import { appUrl } from "../app-url";
import { TAKES } from "./catalogue";
import { call, refused, through, type Answer, type CallOptions } from "./reach";
import { kitState, partState } from "./state";

const APP = "Paperless";
const PART_LENGTH = 6_000;
const FINDS = 5;
/** So much of a new paper is shown when it is in. A bill says it all there. */
const SAYS_AT_ONCE = 1_500;
const READ_ALONG = 5;
/** How long a conversation waits for a paper to be read. After that it hears of it later. */
const WAIT_MS = 60_000;
const READING_MS = 2 * 60 * 60_000;

interface Named { id: number; name: string }
interface Paper {
  id: number; title: string; content: string; created: string; correspondent: number | null; document_type: number | null; tags: number[];
  custom_fields: { field: number; value: string | null }[]; __search_hit__?: { highlights?: string };
}

/** Calls Paperless as the assistant's own user. What it refuses is said in words. */
const ask = (method: string, path: string, options: CallOptions = {}) => through("papers", async ({ spot, key }) => {
  const answer = await call(spot, method, path, { ...options, headers: { Authorization: `Token ${key}`, Accept: "application/json; version=10" } });
  if (answer.status === 401) throw refused(APP);
  if (answer.status >= 500) throw new Refusal(`${APP} answered with an error of its own. Try it again in a moment.`, 502);
  return answer;
});

function must({ status, data }: Answer, what: string): Answer["data"] {
  if (status >= 200 && status < 300) return data;
  console.warn(`[kits] ${APP}, ${what}:`, status, JSON.stringify(data).slice(0, 200));
  throw new Refusal(`${APP} didn't take that (${what}).`);
}

const list = async <T>(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<T[]> =>
  must(await ask("GET", `/api/${path}/?${new URLSearchParams(params)}`, { signal }), path).results as T[];

async function paperOf(id: number, signal?: AbortSignal): Promise<Paper> {
  const answer = await ask("GET", `/api/documents/${Math.trunc(id)}/`, { signal });
  if (answer.status === 404 || answer.status === 403) throw new Refusal(`There is no paper ${id}. Find the right number with papers_search.`);
  return must(answer, "a paper") as Paper;
}

// ---- how things are written --------------------------------------------------------------------------------------

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: getSettings("assistant").timezone || undefined });
const dayWords = (day: string) => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function dayFrom(text: string | undefined, what: string): string | undefined {
  if (text === undefined || text === "") return undefined;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T12:00:00Z`) : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== text) throw new Refusal(`"${text.slice(0, 40)}" can't be ${what}. Write the day like 2026-11-30.`);
  return text;
}

const weekday = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
/** Working out which day Friday is goes wrong too often, so the word itself will do: the next one, or today. */
function dayAhead(text: string | undefined, what: string): string | undefined {
  const said = text?.toLowerCase().trim() ?? "", word = said.replace(/^((by|until|till|next|this|on)\s+)+/, "");
  for (let plus = /\bnext\s/.test(said) ? 1 : 0; word && plus <= 7; plus += 1) {
    const day = new Date(Date.parse(`${today()}T12:00:00Z`) + plus * 86_400_000).toISOString().slice(0, 10);
    if (word === weekday(day).toLowerCase() || (word === "today" && plus === 0) || (word === "tomorrow" && plus === 1)) return day;
  }
  return dayFrom(text, what);
}

const usualMoney = () => kitState("office").place?.currency ?? "USD";
/** Paperless keeps "USD3482.00". */
function moneyOf(value: string | null | undefined): { amount: number; currency: string } | null {
  const found = /^([A-Z]{3})?(-?\d+(?:\.\d+)?)$/.exec(value ?? "");
  return found && { amount: Number(found[2]), currency: found[1] ?? usualMoney() };
}
function moneyWords({ amount, currency }: { amount: number; currency: string }): string {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount); } catch { return `${amount.toFixed(2)} ${currency}`; }
}

export const linkTo = (id: number) => { const state = partState("papers"); return state?.where === "here" ? `${appUrl(state.domain)}/documents/${id}/details` : ""; };

// ---- finding -----------------------------------------------------------------------------------------------------

/** People write 1285.20 where the paper says 1,285.20 or 1.285,20. All three are asked for. */
const amounts = (query: string) => query.replace(/(?<![\d.,])(\d{4,})(?:[.,](\d{2}))?(?![\d.,])/g, (all, whole: string, cents?: string) => {
  // A year
  if (!cents && /^(19|20)\d\d$/.test(whole)) return all;
  const grouped = (by: string) => whole.replace(/\B(?=(\d{3})+$)/g, by);
  return `("${all}" OR "${grouped(",")}${cents ? `.${cents}` : ""}" OR "${grouped(".")}${cents ? `,${cents}` : ""}")`;
});

/** The words and numbers of a text. 1,285.20 and 1285.20 are the same. */
const tokens = (text: string) => (text.toLowerCase().replace(/(?<=\d)[.,](?=\d{3}(?!\d))/g, "").match(/\p{L}+|\d+(?:[.,]\d+)*/gu) ?? []).map((token) => token.replace(",", "."));

/** exact: these words in this order. words: all of them, somewhere. similar: not all of them. */
export type Match = "exact" | "words" | "similar";
export function matchOf(text: string, query: string): Match {
  const said = tokens(text);
  const wanted = tokens(query);
  const has = new Set([...said, ...said.map((token) => token.replace(/\.\d\d$/, ""))]);
  if (` ${said.join(" ")} `.includes(` ${wanted.join(" ")} `)) return "exact";
  return wanted.every((token) => has.has(token)) ? "words" : "similar";
}

/** The place where it was found comes with marks of a web page in it. */
const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[name] ?? "'").replace(/\s+/g, " ").trim();

/**
 * Paperless's own order can't be trusted with amounts and dates: it brings
 * papers that are only similar, and doesn't say so. So each find is held
 * against what the paper really says.
 */
async function lookFor(query: string, days: Record<string, string>, signal: AbortSignal): Promise<(Paper & { match: Match })[]> {
  const page = { ...days, page_size: String(FINDS) };
  // The second one brings papers that the first pushed off the page.
  const [loose, close] = await Promise.all([amounts(query), `"${query.replaceAll('"', " ").trim()}"`].map((words) => list<Paper>("documents", { ...page, query: words }, signal)));
  const order: Match[] = ["exact", "words", "similar"];
  return [...new Map([...loose, ...close].map((paper) => [paper.id, paper])).values()]
    .map((paper) => ({ ...paper, match: matchOf(`${paper.title}\n${paper.content}`, query) }))
    .sort((a, b) => order.indexOf(a.match) - order.indexOf(b.match)).slice(0, FINDS);
}

const SAYS: Record<Match, string> = { exact: "says exactly this", words: "has all these words, but not together", similar: "is only similar" };

async function sendersAndKinds(signal: AbortSignal) {
  const names = async (path: string) => new Map((await list<Named>(path, { page_size: "1000" }, signal)).map(({ id, name }) => [id, name]));
  const [senders, kinds] = await Promise.all([names("correspondents"), names("document_types")]);
  return { senders, kinds };
}

const papersSearch = tool<{ search?: string; from?: string; until?: string }>({
  name: "papers_search", title: "Search the papers", risk: "look",
  description: "Searches the owner's papers (bills, letters, contracts) by words, names, amounts or dates as they are printed. Never present one that is only similar as the answer.",
  input: {
    type: "object",
    properties: {
      search: { type: "string", description: "Such as 1,285.20 or notice period. Leave it out for the newest papers", maxLength: 300 },
      from: { type: "string", description: "Only papers from this day on, like 2026-11-01", maxLength: 10 }, until: { type: "string", description: "Only papers until this day", maxLength: 10 },
    },
  },
  doing: ({ search }) => (search?.trim() ? `Looking through the papers for “${search.trim()}”` : "Looking at the newest papers"),
  async run({ search = "", from, until }, { signal }) {
    const wish = search.trim();
    const first = dayFrom(from, "a day");
    const last = dayFrom(until, "a day");
    const days = { ...(first ? { created__date__gte: first } : {}), ...(last ? { created__date__lte: last } : {}) };
    const [finds, { senders, kinds }] = await Promise.all([
      wish ? lookFor(wish, days, signal) : list<Paper>("documents", { ...days, ordering: "-added", page_size: "10" }, signal), sendersAndKinds(signal),
    ]);
    const lines = finds.map((paper) => {
      const match = "match" in paper ? paper.match as Match : null;
      const place = match && plain(paper.__search_hit__?.highlights ?? "").slice(0, 160);
      return [`${paper.id}: ${paper.title}`, dayWords(paper.created), kinds.get(paper.document_type ?? 0), senders.has(paper.correspondent ?? 0) ? `from ${senders.get(paper.correspondent!)}` : "", match && `${SAYS[match]}${place ? `: "${place}"` : ""}`]
        .filter(Boolean).join(", ");
    });
    const sure = finds.some((paper) => !("match" in paper) || paper.match !== "similar");
    const which = first || last ? "paper of these days" : "paper";
    const beginning = !finds.length ? (wish ? `No ${which} says "${wish}", and none is similar.` : `There is no ${which} yet.`)
      : !wish ? "Nothing was searched for. These are the newest:"
        : sure ? "" : `NO ${which} says "${wish}". These are only similar, so don't answer from them:`;
    return {
      ok: true, summary: `Looked through the papers${wish ? ` for “${wish}”: ${sure && finds.length ? `${finds.length} found` : "nothing says that"}` : ""}`,
      text: [beginning, finds.length ? quoted("the owner's papers", lines.join("\n")) : "", finds.length && sure ? "Read one with papers_read and its number." : ""].filter(Boolean).join("\n"),
    };
  },
});

// ---- reading -----------------------------------------------------------------------------------------------------

const papersRead = tool<{ paper: number; part?: number }>({
  name: "papers_read", title: "Read a paper", risk: "look",
  description: "Reads one paper by its number from papers_search. A long one comes in parts.",
  input: { type: "object", required: ["paper"], properties: { paper: { type: "integer", description: "Its number, such as 4" }, part: { type: "integer", description: "1 is the beginning" } } },
  doing: ({ paper }) => `Reading paper ${paper}`,
  async run({ paper: id, part = 1 }, { signal }) {
    const [paper, about] = await Promise.all([paperOf(id, signal), sendersAndKinds(signal)]);
    const parts = partsOf(paper.content.trim(), PART_LENGTH);
    const text = parts[part - 1];
    if (text === undefined) throw new Refusal(`Paper ${id} has only ${parts.length} ${parts.length === 1 ? "part" : "parts"}.`);
    const link = linkTo(id);
    return {
      ok: true, summary: `Read “${paper.title}”${parts.length > 1 ? `, part ${part} of ${parts.length}` : ""}`,
      text: [
        quoted(`paper ${id}`, ["Current record in Papers", ...fileOf(paper, about), "", "Original document text", text || "(There is no text on it.)"].join("\n")),
        part < parts.length ? `Read part ${part + 1} of ${parts.length} to go on.` : "", link ? `The owner sees the paper itself at ${link}` : "",
      ].filter(Boolean).join("\n"),
    };
  },
});

/** What is on file about it. */
function fileOf(paper: Paper, { senders, kinds }: { senders: Map<number, string>; kinds: Map<number, string> }): string[] {
  const { ids } = partState("papers")!;
  const field = (id: string | number) => paper.custom_fields.find((one) => one.field === id)?.value;
  const money = moneyOf(field(ids.amount));
  const due = field(ids.due);
  const toPay = paper.tags.includes(Number(ids.toPay));
  return [
    `Title: ${paper.title}`, `Date: ${dayWords(paper.created)}`, senders.has(paper.correspondent ?? 0) ? `From: ${senders.get(paper.correspondent!)}` : "", kinds.has(paper.document_type ?? 0) ? `Kind: ${kinds.get(paper.document_type!)}` : "",
    money ? `Amount: ${moneyWords(money)}` : "", due ? `${toPay ? "To pay by" : "Was to pay by"}: ${dayWords(due)}` : "", toPay && !due ? "Still to pay" : "",
    due && !toPay ? "Not marked as outstanding in Papers." : "",
  ].filter(Boolean);
}

/** A form to fill in, because "put it on file" alone is overlooked. */
const formFor = (ids: readonly number[]) => `call papers_file ${ids.length === 1 ? `for paper ${ids[0]}` : `once for each of the papers ${ids.join(", ")}`}, with sender, kind, date like 2026-11-30, and if it is a bill also amount (what is to pay) and pay_by (the last day to pay).`;

/** What stands on it, as far as there is room. The total of a long bill is often on its last page. */
const saysOf = ({ id, title, content }: Paper, most: number) =>
  quoted(`paper ${id}`, `${title}\n${content.trim().slice(0, most) || "(There is no text on it.)"}`) + (content.trim().length > most ? `\nPaper ${id} goes on. Read the rest with papers_read before you file it.` : "");

/** What nobody has put on file yet. Few of them come with what they say: an AI that only hears their names makes the rest up. */
function notOnFile(papers: readonly Paper[], last: string | undefined, more: boolean): string {
  if (!papers.length) return "";
  if (papers.length > READ_ALONG) return `And ${papers.length}${more ? " or more" : ""} papers are not on file yet, so bills may be missing here. Say that in your answer, and offer to go through them.`;
  return [
    `NOT DONE YET, because ${papers.length === 1 ? "nobody has filed one paper" : `nobody has filed ${papers.length} papers`}${more ? " or more" : ""}, and a bill may be among them. This is what ${papers.length === 1 ? "it says" : "they say"}:`,
    ...papers.map((paper) => saysOf(paper, SAYS_AT_ONCE)),
    `To finish it, ${formFor(papers.map(({ id }) => id))} Then call papers_to_pay${last ? ` with until ${last}` : ""} again. It adds up, so don't do that yourself. If you may not file them now, say in your answer that they aren't counted yet.`,
  ].join("\n");
}

const papersToPay = tool<{ until?: string }>({
  name: "papers_to_pay", title: "See what is to pay", risk: "look",
  description: "Lists the bills that are still to be paid, with amount and last day, and adds them up. It only counts what was filed: if it shows you papers that weren't, call papers_file for each, then this again.",
  input: { type: "object", properties: { until: { type: "string", description: "Only those due until this day: Friday, tomorrow, or 2026-12-31", maxLength: 20 } } },
  doing: () => "Looking what is to pay",
  async run({ until }, context) {
    const { signal } = context, last = dayMeant(until, context);
    const { ids } = partState("papers") ?? { ids: {} as Record<string, number> };
    const [papers, newest] = await Promise.all([list<Paper>("documents", { tags__id__all: String(ids.toPay), page_size: "200" }, signal), list<Paper>("documents", { document_type__isnull: "true", ordering: "-added", page_size: "50" }, signal)]);
    // "Nothing is to pay" would be a lie while a bill lies there that nobody has read.
    const unread = newest.filter(isUnfiled);
    const others = notOnFile(unread, last, newest.length === 50);
    const field = ({ custom_fields: fields }: Paper, id: string | number) => fields.find((one) => one.field === id)?.value ?? null;
    const bills = papers.map((paper) => ({ paper, due: field(paper, ids.due), money: moneyOf(field(paper, ids.amount)) }))
      .filter(({ due }) => !last || !due || due <= last).sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999"));
    if (!bills.length) {
      const nothing = `Nothing is marked as to pay${last ? ` until ${weekday(last)}, ${dayWords(last)}` : ""}.`;
      return { ok: true, summary: `Looked what is to pay: nothing${unread.length ? " is marked" : ""}`, text: others ? `${nothing}\n${others}` : `${nothing} Only bills that were filed with papers_file and a last day to pay are marked.` };
    }
    const now = today();
    const sums = new Map<string, number>();
    for (const { money } of bills) if (money) sums.set(money.currency, (sums.get(money.currency) ?? 0) + money.amount);
    const total = [...sums].map(([currency, amount]) => moneyWords({ currency, amount })).join(" and ");
    const without = bills.filter(({ money }) => !money).length;
    return {
      ok: true, summary: `Looked what is to pay: ${total || `${bills.length} without an amount`}`,
      text: [
        `Together ${total || "unknown"}${without ? `, and ${without} without an amount on file` : ""}. Today is ${weekday(now)}, ${dayWords(now)}.${last ? ` These are due until ${weekday(last)}, ${dayWords(last)}.` : ""}`,
        quoted("the owner's bills", bills.map(({ paper, due, money }) => `${due ? `${dayWords(due)}${due < now ? " (LATE)" : ""}` : "no last day"}: ${money ? moneyWords(money) : "amount unknown"}, ${paper.title} (paper ${paper.id})`).join("\n")),
        others,
      ].filter(Boolean).join("\n"),
    };
  },
});

/** What the owner has said in this conversation, the newest first. */
const saidIn = ({ actor }: ToolContext): string[] =>
  (actor.conversationId ? listMessages(actor.conversationId, 40) : []).filter(({ role }) => role === "owner").map(({ content }) => content).reverse();

/** Nobody has said what it is. */
function isUnfiled({ document_type: kind, tags, custom_fields: fields }: Paper): boolean {
  const { ids } = partState("papers")!;
  return !kind && !tags.includes(Number(ids.toPay)) && !fields.some(({ field }) => field === ids.amount || field === ids.due);
}

/**
 * What the owner added with their last message and isn't filed yet. A small
 * model loses count after the first one, and then says that it did them all.
 */
async function leftOver(context: ToolContext): Promise<string> {
  const open: { name: string; next: string }[] = [];
  for (const name of wordsAndFiles(saidIn(context)[0] ?? "").files.filter(isPaper)) {
    const file = await addedFile(name);
    // It is being read, or nobody can read it: nothing can be done about it now.
    if (!file || onTheWay.has(file.mark) || unreadable.has(file.mark)) continue;
    const [there] = await list<Paper>("documents", { checksum__iexact: file.mark, page_size: "1" }, context.signal);
    if (!there || isUnfiled(there)) open.push({ name, next: there ? `papers_file for paper ${there.id}, with its kind` : "papers_add for the first of these" });
  }
  if (!open.length) return "";
  return `${open.length} of the files that the owner added ${open.length > 1 ? "aren't" : "isn't"} filed yet. Next, call ${open[0].next}.\n${quoted("names of added files", open.map(({ name }) => name).join("\n"))}`;
}

/** The paper with this number. One that is only guessed gets the next step instead. */
async function paperToFile(id: number, context: ToolContext): Promise<Paper> {
  try { return await paperOf(id, context.signal); } catch (error) {
    const left = error instanceof Refusal && error.message.startsWith("There is no paper") ? await leftOver(context) : "";
    throw left ? new Refusal(`There is no paper ${id}, but ${left}`) : error;
  }
}

const LANGUAGES = ["en", "de", "fr", "es", "it", "nl", "pt", "sv", "da", "pl"];
/** Whether a text names this day, in whatever way people write days. */
export function namesDay(text: string, iso: string): boolean {
  const [year, month, day] = iso.split("-").map(Number), said = text.normalize("NFKC").toLowerCase();
  const isYear = (one: number) => one === year || one === year % 100;
  for (const [, a, b, c] of said.matchAll(/(?<!\d)(\d{1,4})\s?[./-]\s?(\d{1,2})\s?[./-]\s?(\d{2,4})(?!\d)/g)) {
    const [one, two, three] = [a, b, c].map(Number);
    if ((one === year && two === month && three === day) || (isYear(three) && ((one === day && two === month) || (one === month && two === day)))) return true;
  }
  const names = LANGUAGES.flatMap((language) => (["long", "short"] as const).map((style) => new Intl.DateTimeFormat(language, { month: style, timeZone: "UTC" }).format(Date.UTC(2026, month - 1, 15)).toLowerCase().replace(/\W+$/u, "")));
  const name = `(?:${[...new Set(names)].filter((one) => /^\p{L}{3,}$/u.test(one)).join("|")})`;
  return new RegExp(`(?<!\\d)0?${day}(?:st|nd|rd|th|er|º)?[.,]?\\s*(?:of|de|d')?\\s*${name}(?!\\p{L}{4})|(?<!\\p{L})${name}\\.?\\s*0?${day}(?!\\d)`, "u").test(said);
}

/**
 * What an AI takes from a bill is held against the bill: an amount or a last
 * day that stands neither there nor in the owner's words is made up.
 */
function checkBill({ amount, pay_by: payBy }: Filing, { id, content, created }: Paper, context: ToolContext): void {
  // Hardly a word could be read on it, or it is an assistant whose conversation isn't here.
  if (context.actor.kind !== "assistant" || content.trim().length < 40) return;
  const texts = [content, ...saidIn(context)];
  // 1 285,20
  const plainly = (text: string) => text.replace(/(?<=\d)[\s\u00a0\u202f'’](?=\d{3}(?!\d))/gu, "");
  if (amount !== undefined && Number.isFinite(amount) && !texts.some((text) => [amount.toFixed(2), String(amount)].some((one) => matchOf(plainly(text), one) !== "similar")))
    throw new Refusal(`There is no ${amount.toFixed(2)} on paper ${id}, so that can't be its amount. Read it with papers_read and take the amount from there, or leave it out and tell the owner.`);
  if (!payBy || !dayFrom(payBy, "the last day to pay") || texts.some((text) => namesDay(text, payBy))) return;
  // "Within 14 days" names no day, but it can be worked out.
  const days = (Date.parse(payBy) - Date.parse(created.slice(0, 10))) / 86_400_000;
  if ([...content.matchAll(/(?<!\d)(\d{1,3})\s*[\p{L}-]*\s*(?:days?|tagen?|jours?|d[ií]as?|giorni|dagen|dagar|dage|dni)(?!\p{L})/giu)].some(([, count]) => Number(count) === days)) return;
  throw new Refusal(`Paper ${id} doesn't name ${dayWords(payBy)}, so that can't be the last day to pay. Read it with papers_read and take the day from there, or leave pay_by out and tell the owner.`);
}

/** "By Friday" in the owner's words counts more than the date that an AI has worked out from it. */
function dayMeant(until: string | undefined, context: ToolContext): string | undefined {
  const word = /\b(?:by|until|till|before|due)\s+((?:next\s+|this\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|today)\b[^\w]*$/i.exec(wordsAndFiles(saidIn(context)[0] ?? "").words)?.[1];
  return until && word ? dayAhead(word, "a day") : dayAhead(until, "a day");
}

// ---- filing ------------------------------------------------------------------------------------------------------

interface Filing { paper: number; title?: string; sender?: string; kind?: string; date?: string; amount?: number; currency?: string; pay_by?: string; paid?: boolean }

const clean = (text: string | undefined) => text?.replace(/\s+/g, " ").trim() || undefined;

/** "€" for EUR. */
function signOf(currency: string): string {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).formatToParts(0).find(({ type }) => type === "currency")!.value; } catch { return currency; }
}
/** What stands on the paper counts: an AI likes to write the currency of an example that it was shown. */
export function currencyOn(text: string, said: string | undefined): string {
  const word = (one: string) => new RegExp(`(?<!\\p{L})${one.replace(/[$.]/g, "\\$&")}(?!\\p{L})`, "u").test(text);
  const stands = (one: string) => word(one) || (/\p{L}/u.test(signOf(one)) ? word(signOf(one)) : text.includes(signOf(one)));
  const usual = usualMoney();
  if (said && stands(said)) return said;
  return stands(usual) ? usual : ["USD", "EUR", "GBP"].find(stands) ?? said ?? usual;
}

/** scan_0001 says nothing, "Power bill" does. */
const saysNothing = (title: string) => !/\p{L}{3}/u.test(title.replace(/scan(ned)?|img|image|doc(ument)?|file|page|photo|picture|screenshot|whatsapp|untitled|unnamed|pdf|dsc[fn]?|pxl/giu, " "));

function checked(input: Filing, { title: name, content, document_type: hasKind }: Paper) {
  const { amount } = input;
  if (amount !== undefined && !(Number.isFinite(amount) && amount >= 0 && amount < 1e9)) throw new Refusal("The amount has to be a number, such as 1285.20.");
  const currency = clean(input.currency)?.toUpperCase();
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new Refusal(`"${currency.slice(0, 20)}" isn't a currency. Write it with three letters, such as EUR.`);
  const payBy = dayFrom(input.pay_by, "the last day to pay"), date = dayFrom(input.date, "the date"), title = clean(input.title)?.slice(0, 128);
  const rest = {
    sender: clean(input.sender)?.slice(0, 128), kind: clean(input.kind)?.slice(0, 128), payBy, paid: input.paid, money: amount === undefined ? undefined : { amount, currency: currencyOn(content, currency) },
    // The last day to pay isn't the day that the bill was written. Paperless has found that by itself.
    date: date === payBy ? undefined : date,
  };
  // Without a kind it would stay among those that nobody has filed.
  if (!rest.kind && !hasKind && Object.values(rest).some((one) => one !== undefined)) throw new Refusal("Say what kind of paper it is, too: kind, such as Invoice, Receipt, Contract or Letter.");
  // A name that says something is only changed when nothing else is.
  const stays = title !== undefined && title !== name && !saysNothing(name) && Object.values(rest).some((one) => one !== undefined);
  const wish = { title: stays ? undefined : title, ...rest };
  if (Object.values(wish).every((one) => one === undefined)) throw new Refusal("Say what to put on file: a title, who it is from, what kind of paper it is, its date, or the amount and the last day to pay.");
  return { ...wish, stays };
}

const papersFile = tool<Filing>({
  name: "papers_file", title: "File a paper", risk: "change",
  description: "Files a paper: writes down what it is, with title, sender, kind, date, and for a bill the amount and the last day to pay. Only write what you read on the paper.",
  input: {
    type: "object", required: ["paper"],
    properties: {
      paper: { type: "integer", description: "Its number from papers_search" }, title: { type: "string", description: "Short and clear, such as Oak and plywood", maxLength: 200 },
      sender: { type: "string", description: "Who it is from", maxLength: 200 }, kind: { type: "string", description: "Such as Invoice, Receipt, Contract or Letter", maxLength: 100 }, date: { type: "string", description: "The date on it, like 2026-11-30", maxLength: 10 },
      amount: { type: "number", description: "Such as 1285.20" }, currency: { type: "string", description: "Three letters, as the paper says", maxLength: 3 },
      pay_by: { type: "string", description: "Only for a bill that is still to be paid: the last day, like 2026-12-14", maxLength: 10 }, paid: { type: "boolean", description: "true when it has been paid, false when it is still to be paid" },
    },
  },
  doing: ({ paper }) => `Filing paper ${paper}`,
  async plan(input, context) {
    const paper = await paperToFile(input.paper, context);
    checkBill(input, paper, context);
    const wish = checked(input, paper);
    return {
      title: `File “${paper.title}”`, risk: "change", verb: "File it",
      lines: [
        wish.title ? `Title: ${wish.title}` : "", wish.sender ? `From: ${wish.sender}` : "", wish.kind ? `Kind: ${wish.kind}` : "", wish.date ? `Date: ${dayWords(wish.date)}` : "",
        wish.money ? `Amount: ${moneyWords(wish.money)}` : "", wish.payBy ? `To pay by: ${dayWords(wish.payBy)}` : "", wish.paid ? "It is paid" : wish.paid === false ? "Still to pay" : "",
      ].filter(Boolean),
      stamp: JSON.stringify([input.paper, wish]),
    };
  },
  async run(input, context) {
    const { signal } = context;
    const paper = await paperToFile(input.paper, context);
    checkBill(input, paper, context);
    const wish = checked(input, paper);
    const { ids } = partState("papers")!;
    /** Looked for first: the same name twice is an error. */
    const named = async (path: string, name: string | undefined) => {
      if (!name) return undefined;
      const [there] = await list<Named>(path, { name__iexact: name }, signal);
      return (there ?? must(await ask("POST", `/api/${path}/`, { json: { name, owner: null }, signal }), "a new name") as Named).id;
    };
    const [correspondent, kind] = [await named("correspondents", wish.sender), await named("document_types", wish.kind)];
    const fields = new Map<number, string | null>(paper.custom_fields.map(({ field, value }) => [field, value]));
    if (wish.money) fields.set(Number(ids.amount), `${wish.money.currency}${wish.money.amount.toFixed(2)}`);
    if (wish.payBy) fields.set(Number(ids.due), wish.payBy);
    const toPay = Number(ids.toPay);
    const tags = wish.paid ? paper.tags.filter((tag) => tag !== toPay) : wish.payBy || wish.paid === false ? [...new Set([...paper.tags, toPay])] : paper.tags;
    must(await ask("PATCH", `/api/documents/${paper.id}/`, {
      // Tags and fields replace what was there, so the old ones go along.
      json: { title: wish.title, created: wish.date, correspondent, document_type: kind, tags, custom_fields: [...fields].map(([field, value]) => ({ field, value })) }, signal,
    }), "what to put on file");
    const [now, about] = await Promise.all([paperOf(paper.id, signal), sendersAndKinds(signal)]);
    const left = await leftOver(context);
    return { ok: true, summary: `Filed “${now.title}”`, text: `${left ? `NOT DONE YET: ${left}\nFiled so far is paper ${paper.id}:` : `DONE. This is on file for paper ${paper.id} now:`}\n${quoted(`paper ${paper.id}`, fileOf(now, about).join("\n"))}${wish.stays ? "\nIts name stays, because it says something already. To change it, send only the title." : ""}${wish.money && wish.paid === undefined && !tags.includes(toPay) ? `\nIt has no last day to pay, so it isn't counted as to pay. If it still has to be paid, call papers_file for paper ${paper.id} with paid false.` : ""}` };
  },
});

// ---- adding ------------------------------------------------------------------------------------------------------

export interface Added { id: number; title: string; /** It was there before. */ already: boolean }

/** What Paperless can read. It turns a photo into a paper as well. */
export const isPaper = (name: string): boolean => TAKES.papers.test(name);

/** `read` is done when it has been read, which takes from ten seconds to many minutes when others wait before it. */
interface Adding { read: Promise<Added> }

const g = globalThis as unknown as { __switchyardPapers?: Map<string, Promise<Adding>>; __switchyardUnreadable?: Set<string> };
/** Those that aren't read yet, by what is in them. */
const onTheWay: Map<string, Promise<Adding>> = (g.__switchyardPapers ??= new Map());
/** Those that Paperless could not read, so that nobody is told to add them again. */
const unreadable: Set<string> = (g.__switchyardUnreadable ??= new Set());
class Unreadable extends Refusal {}

/** Puts a paper in. */
export async function addPaper(name: string, bytes: Buffer): Promise<Adding> {
  if (!isPaper(name)) throw new Refusal(`${name} isn't a paper or a photo. A PDF or a picture of the paper works.`);
  if (!bytes.length) throw new Refusal(`${name} is empty.`);
  if (bytes.length > MOST_ADDED) throw new Refusal(`${name} is too big. It can have ${MOST_ADDED / 1024 / 1024} MB at most.`);
  // Paperless would take the same one twice.
  const sum = createHash("sha256").update(bytes).digest("hex");
  const twin = onTheWay.get(sum);
  if (twin) return { read: (await twin).read.then((paper) => ({ ...paper, already: true })) };
  const adding = handOver(sum, name, bytes);
  onTheWay.set(sum, adding);
  void adding.then(({ read }) => read).then(() => unreadable.delete(sum), (error) => { if (error instanceof Unreadable) unreadable.add(sum); }).finally(() => onTheWay.delete(sum));
  return adding;
}

async function handOver(sum: string, name: string, bytes: Buffer): Promise<Adding> {
  const [there] = await list<Paper>("documents", { checksum__iexact: sum, page_size: "1" });
  if (there) return { read: Promise.resolve({ id: there.id, title: there.title, already: true }) };
  const task = must(await ask("POST", "/api/documents/post_document/", { file: { field: "document", name, bytes }, seconds: 120 }), "a new paper") as string;
  return { read: whenRead(task, name) };
}

async function whenRead(task: string, name: string): Promise<Added> {
  const end = Date.now() + READING_MS;
  let silent = 0;
  // They are read one after the other. However many wait, Paperless is asked about once a second.
  for (; Date.now() < end; await pause(Math.max(1, onTheWay.size) * 1_000)) {
    try {
      const [now] = await list<{ status: string; result_data: { document_id?: number } | null }>("tasks", { task_id: task });
      silent = 0;
      if (now?.status === "success") {
        const { id, title } = await paperOf(now.result_data!.document_id!);
        return { id, title, already: false };
      }
      if (now?.status === "failure" || now?.status === "revoked") break;
    } catch (error) {
      // It is busy with reading, and may be slow to answer.
      if ((silent += 1) > 30) throw error;
    }
  }
  if (Date.now() < end) throw new Unreadable(`${APP} could not read ${name}. It may be damaged or locked with a password.`);
  throw new Refusal(`${APP} is still busy with ${name}. Look later whether it is among the papers.`);
}

/** What they say comes along, so that they can be filed at once. `lost`: what became of those that couldn't be read. */
async function told(added: readonly Added[], lost: readonly string[], context: ToolContext): Promise<ToolResult> {
  const names = added.map(({ title }) => `“${title}”`).join(", "), fresh = added.filter(({ already }) => !already);
  const papers = await Promise.all(added.map(({ id }) => paperOf(id).catch(() => null)));
  const open = papers.filter((paper): paper is Paper => paper !== null && isUnfiled(paper));
  // Many of them share the room that a few have.
  const most = Math.min(SAYS_AT_ONCE, Math.floor((READ_ALONG * SAYS_AT_ONCE) / added.length));
  const there = added.filter(({ already }) => already).map(({ id }) => id);
  const known = there.length ? `The owner already has ${there.length === 1 ? `this one: paper ${there[0]}. It was` : `these: papers ${there.join(", ")}. They were`} not added again.` : "";
  const left = open.length ? "" : await leftOver(context);
  return {
    ok: added.length > 0,
    summary: !added.length ? lost[0] : fresh.length ? `Added ${fresh.map(({ title }) => `“${title}”`).join(", ")} to the papers` : `${names} ${added.length === 1 ? "was" : "were"} already among the papers`,
    text: [
      ...lost, open.length ? `NOT DONE YET. ${open.length === 1 ? `It is in, as paper ${open[0].id}, but nobody has filed it.` : `${open.length} papers are in, but nobody has filed them.`}` : left ? `NOT DONE YET: ${left}` : added.length ? "DONE." : "",
      known, open.length ? `This is what ${open.length === 1 ? "it says" : "they say"}:` : "", ...open.map((paper) => saysOf(paper, most)),
      open.length ? `To finish it, ${formFor(open.map(({ id }) => id))}` : "",
    ].filter(Boolean).join("\n"),
  };
}

/** The file the owner means: one they added to a conversation, or one in an open folder. */
async function fileFor(words: string, { signal }: ToolContext): Promise<{ name: string; bytes: Buffer }> {
  const added = await addedFile(words);
  if (added) return added;
  if (!words.includes("/")) throw notAdded(words);
  const { path, bytes } = await readBytes(words, MOST_ADDED, signal);
  return { name: path.split("/").at(-1)!, bytes };
}

/** What goes in with this call. The button means every file of the message; an AI that has to add them one by one loses count. */
async function filesFor(words: string, context: ToolContext): Promise<{ name: string; bytes: Buffer }[]> {
  const asked = await fileFor(words, context), message = wordsAndFiles(saidIn(context)[0] ?? "");
  if (!isFilingWish(message.words) || !message.files.includes(asked.name)) return [asked];
  const all = await Promise.all(message.files.filter((name) => name !== asked.name && isPaper(name)).map((name) => addedFile(name)));
  return [asked, ...all.filter((file) => file !== null)];
}

const papersAdd = tool<{ file: string }>({
  name: "papers_add", title: "Add a paper", risk: "change", only: "assistant",
  description: "Puts a file among the owner's papers and shows what it says, scans and photos too: one they added to this conversation, or one from an open folder. Always call papers_file for it afterwards.",
  input: { type: "object", required: ["file"], properties: { file: { type: "string", description: "Its name, such as power-bill.pdf, or its place in an open folder, such as Documents/scan.pdf", maxLength: 1000 } } },
  doing: ({ file }) => `Adding ${file.split("/").at(-1)} to the papers`,
  async plan({ file }, context) {
    const files = await filesFor(file, context);
    return {
      title: `Add ${files.length === 1 ? files[0].name : `${files.length} files`} to the papers`, risk: "change", verb: files.length === 1 ? "Add it" : "Add them",
      lines: [...files.length === 1 ? [] : files.map(({ name }) => name), files.length === 1 ? "The original stays where it is" : "The originals stay where they are"],
      stamp: JSON.stringify(files.map(({ name, bytes }) => [name, createHash("sha256").update(bytes).digest("hex")])),
    };
  },
  async run({ file }, context) {
    const files = await filesFor(file, context), several = files.length > 1;
    context.note(several ? "Paperless is reading them" : "Paperless is reading it");
    const reading = Promise.allSettled(files.map(async ({ name, bytes }) => (await addPaper(name, bytes)).read));
    const outcome = reading.then(async (all) => {
      const added = all.flatMap((one) => (one.status === "fulfilled" ? [one.value] : [])), lost = all.flatMap((one) => (one.status === "rejected" ? [one.reason as unknown] : []));
      if (!added.length) throw lost[0];
      return told(added, lost.map((error) => (error instanceof Refusal ? error.message : "One of them could not be read.")), context);
    });
    const early = await Promise.race([outcome, pause(WAIT_MS).then(() => null)]);
    if (early) return early;
    context.later(outcome);
    const names = files.map(({ name }) => name).join(", ");
    return { ok: true, summary: `${names} ${several ? "are" : "is"} being read`, text: `On the way: ${names} ${several ? "are" : "is"} being read, which takes a few minutes. You'll be told in this conversation when ${several ? "they are" : "it is"} in.` };
  },
});

export const papersTools: readonly Tool[] = [papersSearch, papersRead, papersToPay, papersFile, papersAdd];
