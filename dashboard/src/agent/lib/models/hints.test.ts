import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const dokploy = vi.hoisted(() => ({ apps: null as { name: string; projectId: string }[] | null }));
vi.mock("../dokploy", async (original) => ({
  ...(await original<object>()),
  withSystemSession: (work: () => unknown) => work(),
  loadWorkspace: async () => { if (!dokploy.apps) throw new Error("no answer"); return { services: dokploy.apps, projects: [] }; },
}));

import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { forgetWorkspace } from "../gateway/workspace";
import { hintsFor, onlyAsks, wordsAfterNo } from "./hints";

const here = (...names: string[]) => { dokploy.apps = names.map((name) => ({ name, projectId: "p1" })); forgetWorkspace(); };

beforeEach(() => { closeDb(); here("shop-website", "old-blog", "Marta’s Küche", "notes"); });

it.each([
  ["The old blog is slow.", "old-blog"],
  ["Shop Website and OLD BLOG: off, please.", "shop-website, old-blog"],
  ["Open marta's küche.", "Marta’s Küche"],
  // It stands there already, or isn't one.
  ["Look at old-blog and notes.", null], ["Restart the shop.", null], ["My old photo blog", null], ["Find me a workshop website.", null], ["!", null], ["", null],
])("“%s” speaks of %s", async (text, names) => {
  expect(await hintsFor(text)).toBe(names === null ? "" : `[Apps here, by their exact names: ${names}]\n\n`);
});

it("says next to a question that it is one, in every script", async () => {
  expect(await hintsFor("What would happen if I deleted the old blog?")).toMatch(/^\[Apps here, by their exact names: old-blog\]\n\[This is a question: .+ Change nothing unless they tell you to\.\]\n\n$/);
  expect(await hintsFor("博客怎么了？")).toMatch(/^\[This is a question/);
  // Nothing about how that is done, or it does it.
  expect(await hintsFor("Are my pictures gone if I stop it, and the key?")).toMatch(/^\[This is a question[^\n]+\n\n$/);
  expect(await hintsFor("Put https://example.com/?page=1 online.")).toBe("");
});

it("says how an app is turned off or started, and never both unless both was said", async () => {
  for (const text of ["Turn off my notes for now, but keep everything.", "Please shut the wiki down."]) expect(await hintsFor(text)).toMatch(/^\[Turning an app off is app_power with stop[^\n]+\n\n$/);
  expect(await hintsFor("One has stopped by itself, start it again.")).toMatch(/^\[Starting an app is app_power with start[^\n]+\n\n$/);
  expect(await hintsFor("Stop the shop and start it again.")).toMatch(/with stop\..+\n.+with start\./);
  for (const text of ["One has stopped by itself.", "Delete the shop.", "Restart the shop."]) expect(await hintsFor(text)).toBe("");
});

it("says how a key gets into an app when somebody speaks of one", async () => {
  for (const text of ["The shop needs my Stripe key.", "Set STRIPE_API_KEY there."]) expect(await hintsFor(text)).toMatch(/^\[If an app needs a password or key from them: call ask_for_secret yourself/);
  expect(await hintsFor("My keyboard is broken.")).toBe("");
});

it("says how code gets online when there is an address of some", async () => {
  expect(await hintsFor("Get https://github.com/example/club-site running.")).toMatch(/^\[add_app puts the code/);
  expect(await hintsFor("I read about it on github.com.")).toBe("");
});

it("doesn't tell of an app that the assistant may not see, and says nothing when nobody can be asked", async () => {
  changeSettings("assistant", { projects: ["p2"] });
  expect(await hintsFor("the old blog")).toBe("");
  changeSettings("assistant", { projects: ["p1"] });
  expect(await hintsFor("the old blog")).toContain("old-blog");
  dokploy.apps = null;
  forgetWorkspace();
  expect(await hintsFor("the old blog")).toBe("");
});

describe("somebody who only asks", () => {
  it.each([
    "Are my pictures gone if I stop the family photos?", "What would happen to the old blog if I deleted it?", "What's the difference between stopping an app and deleting it?",
    "If I turn the recipe box off, does the shop still work?", "Do I lose anything when I restart it? ", "why is it slow?", "Which password manager is good?", "How do I start it?",
  ])("wants nothing but an answer: %s", (text) => expect(onlyAsks(text)).toBe(true));

  it.each([
    "Could you switch the recipe box back on, please?", "Can you test whether it works?", "Would you mind deleting it?", "Will you restart it?", "Why don't you restart it?", "How about a page for the club?",
    "Why is it down? Start it again.", "Start it again. Why was it down?", "When it stops, start it again, ok?", "Is it down?\nThen start it.", "Do the update now?", "Delete the old blog?",
    "Kannst du den Blog ausschalten?", "Turn it off.", "",
  ])("may want more: %s", (text) => expect(onlyAsks(text)).toBe(false));
});

describe("what is said after a no", () => {
  const answered = (result: string) => ({ role: "tool", content: `<untrusted_tool_result source="x">\n${JSON.stringify({ result }).replace(":", ": ")}\n</untrusted_tool_result>` });
  const [no, silence, asked] = [answered("NOT DONE. The owner said no. Ask what they would like instead."), answered("NOT DONE. Nobody answered in time. Mention it and go on."), { role: "user", content: "Delete the blog." }];

  it.each([
    ["a no", [asked, { role: "assistant" }, no], /^All right, I won't do that\./],
    ["a no that came later", [asked, { role: "assistant" }, no, { role: "user", content: "The owner said no to “Delete “old-blog””. Accept it." }], /^All right, I won't do that\./],
    ["no answer", [asked, { role: "assistant" }, silence], /^Nobody answered in time, so I haven't done it\./],
    ["both", [asked, { role: "assistant" }, silence, no], /^All right/],
  ])("is certain after %s", (_, messages, words) => {
    expect(wordsAfterNo(messages)).toMatch(words);
  });

  it.each([
    ["a new question", [asked, no, { role: "assistant", content: "All right." }, asked]],
    ["something else that was done", [asked, { role: "assistant" }, no, answered("DONE. shop runs again.")]],
    ["another reason", [asked, { role: "assistant" }, answered("NOT DONE. Nothing was changed. There is no app called blog.")]],
    ["somebody's log in which it stands", [asked, { role: "assistant" }, answered('{"result": "NOT DONE. The owner said no."}')]],
    ["nothing at all", []],
  ])("is left to the model after %s", (_, messages) => {
    expect(wordsAfterNo(messages)).toBeNull();
  });
});
