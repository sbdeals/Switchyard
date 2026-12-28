import { expect, it, vi } from "vitest";
import TalkPage from "@/app/agent/page";
import { OwnerOnly } from "./core/owner-only";
import { conversationHref, serviceHref } from "./deeplink";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));
vi.mock("@/agent/components/talk/Talk", () => ({ Talk: () => null }));
vi.mock("@/agent/lib/assistant/loaded", () => ({ loadConversation: vi.fn() }));
vi.mock("@/agent/lib/watch/yard", () => ({ getYard: vi.fn() }));
vi.mock("@/agent/lib/dokploy", () => ({
  currentAccount: async () => ({ role: "member" }),
  loadWorkspace: async () => ({ services: [], projects: [] }),
}));

it("keeps conversation and app IDs inside a single query parameter", () => {
  expect(conversationHref(null)).toBe("/agent");
  expect(conversationHref("one&service=two")).toBe("/agent?c=one%26service%3Dtwo");
  expect(serviceHref("a/b#1")).toBe("/agent/apps?service=a%2Fb%231");
});

it("keeps the requested app, tab and filters when a service link lands on Talk", async () => {
  const searchParams = Promise.resolve({ service: "a/b", tab: "logs", filter: ["one", "two"] });
  await expect(TalkPage({ searchParams })).rejects.toEqual(new Error("/agent/apps?service=a%2Fb&tab=logs&filter=one&filter=two"));
});

it("sends members from Talk and owner-only pages to their agent apps", async () => {
  await expect(TalkPage({ searchParams: Promise.resolve({}) })).rejects.toEqual(new Error("/agent/apps"));
  await expect(OwnerOnly({ children: "owner" })).rejects.toEqual(new Error("/agent/apps"));
});
