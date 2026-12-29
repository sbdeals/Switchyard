import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import { AssistantProvider, useAssistant } from "./assistant";

const { api, line } = vi.hoisted(() => ({ api: vi.fn(), line: { opens: () => {} } }));
vi.mock("./api", () => ({ api }));
vi.mock("./live", () => ({ useLive: (_event: unknown, _back: unknown, open?: () => void) => { line.opens = () => open?.(); } }));

beforeEach(() => { vi.stubGlobal("window", { HTMLIFrameElement: class {} }); });
afterEach(() => { vi.unstubAllGlobals(); });

function page() {
  // A real React root: nothing is drawn, so it needs almost nothing of a browser.
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} };
  const root = createRoot(container as unknown as Element);
  let seen: AssistantInfo | null | undefined;
  const Page = () => { seen = useAssistant().info; return null; };
  const Frame = ({ initial }: { initial: AssistantInfo | null }) => AssistantProvider({ initial, children: createElement(Page) });
  const draw = (initial: AssistantInfo | null) => root.render(createElement(Frame, { initial }));
  return { draw, info: () => seen };
}

it("knows the assistant as soon as Switchyard can say who looks at the page", async () => {
  const { draw, info } = page();
  // Dokploy, which knows the owner, wasn't up yet. Then the page comes back by itself.
  draw(null);
  await vi.waitFor(() => expect(info()).toBeNull());
  const friday = { on: true, name: "Friday", presence: "ready", note: "" } as AssistantInfo;
  draw(friday);
  await vi.waitFor(() => expect(info()).toEqual(friday));
  // From then on it hears what is new by itself.
  draw({ ...friday, name: "Older" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(info()).toEqual(friday);
});

it("corrects the Activity count if an OK was given before the first live event", async () => {
  const { draw, info } = page();
  draw({ waiting: 1 } as AssistantInfo);
  await vi.waitFor(() => expect(info()?.waiting).toBe(1));
  api.mockResolvedValue({ waiting: 0 });
  line.opens();
  await vi.waitFor(() => expect(info()?.waiting).toBe(0));
  expect(api).toHaveBeenCalledWith("/api/agent/assistant", expect.anything());
});
