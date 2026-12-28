import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftProvider, useDraft } from "./draft";

beforeEach(() => { vi.stubGlobal("window", { HTMLIFrameElement: class {} }); });
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps what somebody has begun to write while they look at another page, and forgets it when they sign out", async () => {
  const shown = {} as { page: string; text: string; type: (text: string | ((now: string) => string)) => void };
  function Talk() {
    const [text, type] = useDraft("message", "");
    Object.assign(shown, { page: "talk", text, type });
    return null;
  }
  const Apps = () => { Object.assign(shown, { page: "apps", text: null }); return null; };
  // Nothing is drawn, so React needs almost nothing of a browser.
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} };
  const root = createRoot(container as unknown as Element);
  const open = async (page: typeof Talk, person = "ada") => {
    root.render(createElement(DraftProvider, { key: person }, createElement(page)));
    await vi.waitFor(() => expect(shown.page).toBe(page === Talk ? "talk" : "apps"));
  };

  await open(Talk);
  shown.type("Put the menu");
  await vi.waitFor(() => expect(shown.text).toBe("Put the menu"));
  await open(Apps);
  // The request is still on its way when they leave, and its words come back.
  shown.type((now) => `${now} online`);
  await open(Talk);
  expect(shown.text).toBe("Put the menu online");
  await open(Apps, "ben");
  await open(Talk, "ben");
  expect(shown.text).toBe("");
});
