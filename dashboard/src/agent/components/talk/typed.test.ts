import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SILENT, type VoiceView } from "./voice";

const page = vi.hoisted(() => ({
  drafts: {} as Record<string, unknown>, sent: vi.fn(), again: null as string | null,
  call: null as (Partial<VoiceView> & { muted?: boolean }) | null,
  composer: {} as { text: string; onText(text: string): void; onSend(): void },
  ask: (() => {}) as (what: string) => void, retry: undefined as (() => void) | undefined, asked: { current: "" },
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  // Of all that is kept between two looks at the page, only what a button has asked matters here.
  return { ...react, useRef: (first: unknown) => (first === "" ? page.asked : react.useRef(first)) };
});
vi.mock("@/agent/components/shell/draft", () => ({
  useDraft: (name: string, empty: unknown) => [page.drafts[name] ?? empty, (next: unknown) => { page.drafts[name] = next instanceof Function ? next(page.drafts[name] ?? empty) : next; }],
}));
vi.mock("./use-conversation", () => ({
  useConversation: () => ({
    messages: page.again ? [{ id: "m", role: "owner", content: page.again, steps: [], status: "done" }] : [], approvals: [], sending: null, loading: false, earlier: false, problem: "", send: page.sent,
  }),
}));
vi.mock("./conversation-state", () => ({ toAskAgain: () => page.again }));
vi.mock("./Composer", () => ({ Composer: (props: typeof page.composer) => { page.composer = props; return null; } }));
vi.mock("./Messages", () => ({ MessageView: ({ onRetry }: { onRetry?: () => void }) => { page.retry = onRetry; return null; } }));
vi.mock("./Yard", () => ({ Yard: ({ onAsk }: { onAsk: typeof page.ask }) => { page.ask = onAsk; return null; } }));
vi.mock("./Rails", () => ({ Rails: () => null }));
vi.mock("@/agent/components/shell/assistant", () => ({
  useAssistant: () => ({ info: page.call && { on: true, privacy: {}, voice: { on: true, provider: "google" } } }),
}));
vi.mock("./live-call", () => ({
  LiveSession: class {
    look = () => ({ ...SILENT, handsFree: !!page.call, ...page.call });
  },
}));
vi.mock("@/agent/lib/client-actions", () => ({ SessionExpiredBanner: () => null }));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => () => {} }));
vi.mock("@/agent/components/use-workspace-polling", () => ({ useWorkspacePolling: (first: unknown) => first }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(page.again ? "c=c1" : "") }));

import { Talk } from "./Talk";

const look = () => renderToStaticMarkup(createElement(Talk, { initial: null, workspace: { services: [], projects: [] } as never, yard: null }));
const type = (text: string) => { look(); page.composer.onText(text); look(); };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  Object.assign(page, { drafts: {}, call: null, again: null, asked: { current: "" } });
  page.sent.mockReset();
  vi.stubGlobal("window", { requestAnimationFrame: () => {}, addEventListener() {}, removeEventListener() {} });
});

it("explains microphone access while connecting and never claims to listen on mute", () => {
  page.call = { state: "opening", asks: true };
  const opening = look();
  expect(opening).toContain("connecting…");
  expect(opening).toContain("Gemini Live · Conversation only · Allow microphone access in your browser.");
  page.call = { state: "listening", muted: true };
  const muted = look();
  expect(muted).toContain("microphone muted");
  expect(muted).not.toContain("listening");
});

describe("what somebody types to the assistant", () => {
  it("comes back when it didn't arrive, together with what was typed since", async () => {
    type("Put the menu online");
    let fail!: (arrived: boolean) => void;
    page.sent.mockReturnValueOnce(new Promise((resolve) => { fail = resolve; }));
    page.composer.onSend();
    type("and tell me when it is there");
    fail(false);
    await flush();
    look();
    expect(page.composer.text).toBe("Put the menu online\nand tell me when it is there");
    page.sent.mockResolvedValueOnce(true);
    page.composer.onSend();
    await flush();
    look();
    expect(page.composer.text).toBe("");
  });

  it("stays when a button asks something, but what a button asked before goes", () => {
    type("Is the shop open?");
    page.ask("“shop” stopped. What can we do?");
    look();
    expect(page.composer.text).toBe("Is the shop open?\n“shop” stopped. What can we do?");
    type("");
    page.ask("Every morning at 8, tell me if everything is fine");
    look();
    page.ask("Every Sunday at 9, look whether the copies worked");
    look();
    expect(page.composer.text).toBe("Every Sunday at 9, look whether the copies worked");
  });

  it("is left alone, with its files, when an old question is asked again", async () => {
    page.again = "Why is it slow?";
    page.sent.mockResolvedValueOnce(false);
    page.drafts.files = { now: () => [{ id: 1, state: "done", result: { name: "bill.pdf" } }], subscribe: () => () => {}, forget: vi.fn() };
    type("Put this with my papers");
    page.retry!();
    await flush();
    expect(page.sent.mock.calls).toEqual([["Why is it slow?", "chat", true]]);
    look();
    expect(page.composer.text).toBe("Put this with my papers");
  });
});
