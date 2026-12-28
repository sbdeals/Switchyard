import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Loaded } from "./use-conversation";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/agent/components/shell/api", async (load) => ({ ...(await load<typeof import("@/agent/components/shell/api")>()), api }));
const line = vi.hoisted(() => ({ isBack: () => {}, opens: () => {} }));
vi.mock("@/agent/components/shell/live", () => ({ useLive: (_onEvent: unknown, onBack: () => void, onOpen: () => void) => { line.isBack = onBack; line.opens = onOpen; } }));
import { ApiProblem } from "@/agent/components/shell/api";
import { useConversation } from "./use-conversation";

// For good: React still looks at it when a test has ended.
vi.stubGlobal("window", { HTMLIFrameElement: class {} });
afterEach(() => { api.mockReset(); });

const shown = { conversation: { id: "c1" }, messages: [], earlier: false, approvals: [] } as unknown as Loaded;
const stops = () => api.mock.calls.filter(([path]) => path === "/api/agent/conversations/c1/stop").length;
const names = () => api.mock.calls.filter(([path]) => path.endsWith("/send")).map(([, { body }]) => (body as { name: string }).name);

/** The line broke. */
const noAnswer = () => new ApiProblem("Switchyard doesn't answer.", true);

/** The conversation as a page has it. `go` opens another one. */
async function open(first: string | null = "c1", initial: Loaded | null = shown) {
  // A real React root: nothing is drawn, so it needs almost nothing of a browser.
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} };
  const talk = {} as { now: ReturnType<typeof useConversation>; go(id: string | null): void };
  const Page = () => {
    const [id, setId] = useState(first);
    talk.go = setId;
    talk.now = useConversation(id, initial, () => {});
    return null;
  };
  createRoot(container as unknown as Element).render(createElement(Page));
  await vi.waitFor(() => expect(talk.now).toBeDefined());
  return talk;
}

it.each(["waiting", "approved"] as const)("catches up when a finished answer was still %s before the live connection opened", async (status) => {
  const pending = { ...shown, messages: [{ id: "m", status: "done" }], approvals: [{ id: "a", status, actor: { conversationId: "c1" } }] } as Loaded;
  api.mockResolvedValue(pending);
  const talk = await open("c1", pending);
  // Back from Activity may reuse an old page on an already open connection.
  await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/agent/conversations/c1"));
  api.mockResolvedValue({ ...pending, approvals: [{ ...pending.approvals[0], status: "done" }] });
  line.opens();
  await vi.waitFor(() => expect(talk.now.approvals[0].status).toBe("done"));
});

it("stops the question that is still on its way, too", async () => {
  let arrives!: (loaded: Loaded) => void;
  api.mockImplementation((path: string) => (path.endsWith("/send") ? new Promise((resolve) => { arrives = resolve; }) : Promise.resolve({})));
  const talk = await open();

  void talk.now.send("One more thing", "voice");
  await vi.waitFor(() => expect(talk.now.sending).toBe("One more thing"));
  const stopped = talk.now.stop();
  expect(stops()).toBe(1);
  // It was written down after that, so the first one didn't mean it.
  arrives(shown);
  await stopped;
  expect(stops()).toBe(2);

  await vi.waitFor(() => expect(talk.now.sending).toBeNull());
  await talk.now.stop();
  expect(stops()).toBe(3);
});

it("stops one that may have arrived without anybody hearing it", async () => {
  let breaks!: (error: Error) => void;
  api.mockImplementation((path: string) => (path.endsWith("/send") ? new Promise((_, fail) => { breaks = fail; }) : Promise.resolve({})));
  const talk = await open();
  void talk.now.send("Delete the shop");
  await vi.waitFor(() => expect(talk.now.sending).not.toBeNull());
  const stopped = talk.now.stop();
  breaks(noAnswer());
  await stopped;
  expect(stops()).toBe(2);
});

it("sends the same words under the same name until somebody has heard them", async () => {
  const talk = await open();
  api.mockRejectedValue(noAnswer());
  await talk.now.send("Delete the shop");
  api.mockResolvedValue(shown);
  await talk.now.send("Delete the shop");
  await talk.now.send("Delete the shop");
  const [first, again, later] = names();
  expect(first).toMatch(/.{12}/);
  expect(again).toBe(first);
  expect(later).not.toBe(first);

  api.mockRejectedValue(noAnswer());
  await talk.now.send("Delete the shop");
  await talk.now.send("Keep the shop");
  await talk.now.send("Keep the shop", "chat", true);
  // Other words are another question, and so is "Try again" under an answer.
  expect(new Set(names()).size).toBe(5);
});

it("doesn't give words back that the page has seen arrive", async () => {
  let breaks!: (error: Error) => void;
  const arrived = { ...shown, messages: [{ id: "msg_1", role: "owner", content: "Yes" }, { id: "msg_2", role: "assistant", content: "Done. The other one, too?" }] };
  api.mockImplementation((path: string) => (path.endsWith("/send") ? new Promise((_, fail) => { breaks = fail; }) : Promise.resolve(arrived)));
  const talk = await open();
  const isSent = talk.now.send("Yes");
  line.isBack();
  await vi.waitFor(() => expect(talk.now.messages).toHaveLength(2));
  breaks(noAnswer());
  expect(await isSent).toBe(true);
  expect(talk.now.problem).toBe("");
  // The same words are an answer to something else now.
  const next = talk.now.send("Yes");
  arrived.messages.push({ id: "msg_3", role: "owner", content: "Yes" });
  line.isBack();
  await vi.waitFor(() => expect(talk.now.messages).toHaveLength(3));
  // What Switchyard says about it itself is told in any case.
  breaks(new Error("The disk of this computer is full."));
  expect(await next).toBe(false);
  await vi.waitFor(() => expect(talk.now.problem).toContain("disk"));
  const [first, later] = names();
  expect(later).not.toBe(first);
});

it("takes back that Switchyard doesn't answer as soon as a Stop gets through", async () => {
  const talk = await open();
  api.mockRejectedValueOnce(noAnswer());
  await talk.now.stop();
  await vi.waitFor(() => expect(talk.now.problem).toContain("doesn't answer"));
  await talk.now.stop();
  await vi.waitFor(() => expect(talk.now.problem).toBe(""));
});

it("doesn't keep a red line about something that is over", async () => {
  const talk = await open(null, null);
  const fail = async () => {
    api.mockRejectedValueOnce(noAnswer());
    expect(await talk.now.send("Hello")).toBe(false);
    await vi.waitFor(() => expect(talk.now.problem).toMatch(/doesn't answer/));
  };
  // Switchyard is back.
  await fail();
  line.isBack();
  await vi.waitFor(() => expect(talk.now.problem).toBe(""));
  // Another conversation is opened, and that is what it was about.
  await fail();
  api.mockReturnValue(new Promise(() => {}));
  talk.go("c2");
  await vi.waitFor(() => expect(talk.now.loading).toBe(true));
  expect(talk.now.problem).toBe("");
});
