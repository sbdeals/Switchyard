import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sourcesUsing } from "@/agent/test-support/source";
import { copyText } from "./copy";

const page = { copied: [] as string[], works: true, value: "", home: { append: vi.fn() }, focus: vi.fn(), remove: vi.fn() };

beforeEach(() => {
  Object.assign(page, { copied: [], works: true, value: "" });
  vi.clearAllMocks();
  class Element { parentElement = page.home; focus = page.focus; }
  vi.stubGlobal("HTMLElement", Element);
  vi.stubGlobal("document", {
    activeElement: new Element(), body: page.home,
    createElement: () => ({ value: "", style: {}, select() { page.value = this.value; }, remove: page.remove }),
    execCommand: (what: string) => { if (what === "copy" && page.works) page.copied.push(page.value); return page.works; },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("uses the clipboard where the browser gives it", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await copyText("one line");
  expect(writeText).toHaveBeenCalledWith("one line");
  expect(page.copied).toEqual([]);
});

it("also copies from another computer without https, where there is no clipboard", async () => {
  vi.stubGlobal("navigator", {});
  await copyText("npx switchyard-cli up");
  expect(page.copied).toEqual(["npx switchyard-cli up"]);
  // Nothing of it is left, and typing goes on where it was.
  expect(page.remove).toHaveBeenCalledTimes(1);
  expect(page.focus).toHaveBeenCalledTimes(1);
});

it("says that it didn't work when no way works, and never pretends", async () => {
  const no = new Error("permission denied");
  vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw no; } } });
  page.works = false;
  await expect(copyText("x")).rejects.toBe(no);
  vi.stubGlobal("document", { get activeElement() { throw new Error("gone"); } });
  await expect(copyText("x")).rejects.toBe(no);
});

it("is the only way in which the Agent copies to the clipboard", () => {
  expect(sourcesUsing(/clipboard\.writeText/)).toEqual(["agent/components/shell/copy.ts"]);
});
