import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import { AssistantProvider, useAssistant } from "./assistant";

beforeEach(() => { vi.stubGlobal("window", { HTMLIFrameElement: class {} }); });
afterEach(() => { vi.unstubAllGlobals(); });

it("knows the assistant as soon as Switchyard can say who looks at the page", async () => {
  // A real React root: nothing is drawn, so it needs almost nothing of a browser.
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} };
  const root = createRoot(container as unknown as Element);
  let seen: AssistantInfo | null | undefined;
  const Page = () => { seen = useAssistant().info; return null; };
  const Frame = ({ initial }: { initial: AssistantInfo | null }) => AssistantProvider({ initial, children: createElement(Page) });
  const draw = (initial: AssistantInfo | null) => root.render(createElement(Frame, { initial }));
  // Dokploy, which knows the owner, wasn't up yet. Then the page comes back by itself.
  draw(null);
  await vi.waitFor(() => expect(seen).toBeNull());
  const friday = { on: true, name: "Friday", presence: "ready", note: "" } as AssistantInfo;
  draw(friday);
  await vi.waitFor(() => expect(seen).toEqual(friday));
  // From then on it hears what is new by itself.
  draw({ ...friday, name: "Older" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(seen).toEqual(friday);
});
