/** Optional local prompt hints, enabled separately for each model. */
import "server-only";
import { visible } from "../gateway/workspace";

/** "the old blog." and "Old-Blog" have "-old-blog-" in common. */
const spoken = (text: string): string => `-${(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join("-")}-`;

/** "What would happen if I deleted the blog?" is enough, and it wants to delete the blog. */
const QUESTION = /\?(\s|$)|[？؟]/;
const ANSWER_IT = "[This is a question: look things up if you need to, and answer it. Change nothing unless they tell you to.]";

/**
 * One question that wants nothing but an answer: "Are my pictures gone if I
 * stop it?" No note keeps a small model from stopping it then, so its tools
 * change nothing after such a question. In doubt it is none: another language,
 * more than one sentence, a polite order.
 */
export const onlyAsks = (text: string): boolean =>
  /^\s*(what|why|which|who|whose|where|when|how|is|are|am|does|did|was|were|will|should|if|do (i|we|they|my))\b[^.!?\n]*\?\s*$/i.test(text)
  && !/\b(can|could|would|will) you\b|\bplease\b|\b(ok|okay|alright)\s*\?|^\s*(why (don't|don’t|not)|(how|what) about)\b/i.test(text);

/** Never next to a question, where they would be enough for it to do that. */
const FOR_ORDERS: [RegExp, string][] = [
  // "Turn it off, but keep everything" is a reason to delete it for the smallest one, and "start it again" one to put it online anew.
  // Two notes: from a single one about off and on, the better one took that it should do both.
  [/\b(turn|switch|shut)\b.*\b(off|down)\b|\b(stop|pause)\b/i, "[Turning an app off is app_power with stop. If it would lose data, they are asked first.]"],
  [/\bstart\b/i, "[Starting an app is app_power with start.]"],
  // It explains to them how a key gets into an app, or says that it is in there already.
  [/\b(passwords?|keys?|tokens?|secrets?)\b|_(password|key|token|secret)\b/i, "[If an app needs a password or key from them: call ask_for_secret yourself. They type it into a card.]"],
  // It looks for it in the catalogue.
  [/\bgithub\.com\/[\w.-]+\/[\w.-]/i, "[add_app puts the code from a GitHub address online.]"],
];

/**
 * Goes in front of what was said. Also the exact names of the apps in it,
 * because a small model says "shop" for shop-website, and gives up when there
 * is no "shop". Only those that were spoken of: from a list of all apps it
 * takes one that has nothing to do with the wish.
 */
export async function hintsFor(text: string): Promise<string> {
  const { services } = await visible({ kind: "assistant", name: "" }, { maxAgeMs: 60_000 }).catch(() => ({ services: [] }));
  const said = spoken(text);
  const names = new Set(services.map(({ name }) => name).filter((name) => !text.includes(name) && said.includes(spoken(name))));
  const hints = [
    ...(names.size ? [`[Apps here, by their exact names: ${[...names].join(", ")}]`] : []),
    ...(QUESTION.test(text) ? [ANSWER_IT] : FOR_ORDERS.filter(([when]) => when.test(text)).map(([, hint]) => hint)),
  ];
  return hints.length ? `${hints.join("\n")}\n\n` : "";
}

/** Around what a tool answered the engine puts a block that it calls foreign. After a late answer it is a message. */
const SAID_NO = /\{"result": ?"NOT DONE\. The owner said no\b|(^|\n)The owner said no to “/;
const SAID_NOTHING = /\{"result": ?"NOT DONE\. Nobody answered in time\b/;

/**
 * What there is to say after the owner said no. A small model isn't asked for
 * it: it told them that their page was online, at an address of its own making,
 * and whatever stood beside the no, it did so every other time. Null: something
 * else was done or looked up as well, and only the model can tell of that.
 */
export function wordsAfterNo(messages: { role?: string; content?: unknown }[]): string | null {
  const last = messages.at(-1)?.role === "user" ? messages.slice(-1) : messages.slice(messages.findLastIndex(({ role }) => role !== "tool") + 1);
  const heard = (words: RegExp) => ({ content }: { content?: unknown }) => typeof content === "string" && words.test(content);
  if (!last.length || !last.every((one) => heard(SAID_NO)(one) || heard(SAID_NOTHING)(one))) return null;
  return last.some(heard(SAID_NO)) ? "All right, I won't do that. What would you like instead?" : "Nobody answered in time, so I haven't done it. Ask me again whenever you like.";
}
