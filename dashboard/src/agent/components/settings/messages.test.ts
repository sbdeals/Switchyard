import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { News } from "@/agent/lib/watch-types";

const page = vi.hoisted(() => ({ data: null as object | null, problem: "" }));
vi.mock("@/agent/components/shell/use-load", () => ({ useLoad: () => page }));
vi.mock("@/agent/components/shell/live", () => ({ useLive: () => {} }));

import { OnlyHere } from "@/agent/components/activity/OnlyHere";
import { MessagesSection, newTopic } from "./MessagesSection";

const markup = (component: () => React.ReactNode, news: Partial<News>) => {
  page.data = { names: [], others: [], off: false, page: "http://localhost:3000/settings/notifications", ...news };
  return renderToStaticMarkup(createElement(component));
};
const text = (component: () => React.ReactNode, news: Partial<News>) => markup(component, news).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

it("says when nobody would be told, and how to change that", () => {
  const said = text(MessagesSection, {});
  expect(said).toContain("Nothing reaches your phone yet What breaks stands under Activity until you look there.");
  expect(said).toContain("How do I get them on my phone?");
  expect(said).not.toContain("Send a test");
  expect(markup(MessagesSection, {})).toContain('href="http://localhost:3000/settings/notifications"');
  expect(text(MessagesSection, { others: ["Office mail"] })).toContain("Switchyard can’t use Dokploy’s e-mail, as in “Office mail”.");
});

it("says where they go, and lets the owner try it", () => {
  const said = text(MessagesSection, { names: ["My phone", "Family chat"] });
  expect(said).toContain("Through “My phone” or “Family chat” The first one that works gets it.");
  expect(said).toContain("Send a test");
  expect(said).toContain("How do I add another one?");
  expect(text(MessagesSection, { names: ["My phone"], off: true })).toMatch(/Switched off SWITCHYARD_ALERTS says so.*Activity\.$/);
});

it("is mentioned under Activity as long as nothing leaves the page", () => {
  expect(markup(OnlyHere, {})).toContain('href="/agent/settings#messages"');
  expect(text(OnlyHere, { names: ["My phone"], off: true })).toContain("What breaks is told only here.");
  expect(markup(OnlyHere, { names: ["My phone"] })).toBe("");
});

it("makes up a topic that nobody guesses, and that ntfy takes", () => {
  const topics = Array.from({ length: 50 }, newTopic);
  expect(new Set(topics).size).toBe(50);
  for (const topic of topics) expect(topic).toMatch(/^switchyard-[a-km-np-z2-9]{10}$/);
});
