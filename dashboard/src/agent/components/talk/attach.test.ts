import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/agent/components/shell/api", () => ({ api, problemText: (error: Error) => error.message }));

import type { Sending } from "@/agent/components/shell/send-files";
import { Attached, OwnWords, useAttach } from "./attach";

vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = (element: React.ReactElement) => renderToStaticMarkup(element).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const say = vi.fn(async () => true);
/** What the page holds in its hands. */
function attach() {
  let files!: ReturnType<typeof useAttach>;
  renderToStaticMarkup(createElement(() => { files = useAttach(say); return null; }));
  return files;
}

beforeEach(() => { vi.clearAllMocks(); api.mockResolvedValue({ name: "bill 2.pdf", papers: true }); });

describe("files for the next message", () => {
  it("go with the words, under the name they have here, and only once", async () => {
    const files = attach();
    files.add([new File(["a paper"], "bill.pdf")]);
    await settle();
    expect(api).toHaveBeenCalledWith("/api/agent/conversations/files?name=bill.pdf", expect.objectContaining({ body: expect.any(File) }));
    say.mockResolvedValueOnce(false);
    expect(await files.send("File this with my papers", "chat")).toBe(false);
    expect(await files.send("File this with my papers", "voice")).toBe(true);
    expect(say.mock.calls).toEqual([["File this with my papers\n[Added file: bill 2.pdf]", "chat"], ["File this with my papers\n[Added file: bill 2.pdf]", "voice"]]);
    await files.send("Thank you", "chat");
    expect(say).toHaveBeenLastCalledWith("Thank you", "chat");
  });

  it("are not a whole folder", async () => {
    attach().add(Array.from({ length: 21 }, (_, i) => new File(["a"], `${i}.pdf`)));
    await settle();
    expect(api).not.toHaveBeenCalled();
  });

  it("come with something to say about them, as long as nothing is typed", () => {
    const files = attach();
    const row = (all: (Partial<Sending<{ name: string; papers: boolean }>> & { papers?: boolean })[], offer = true) => text(createElement(Attached, {
      files: { ...files, all: all.map(({ papers, ...one }, id) => ({ id, file: new File(["a"], `${id}.pdf`), state: "done", at: 1, problem: "", ...papers === undefined ? {} : { result: { name: "", papers } }, ...one })), ready: all.every(({ state = "done" }) => state === "done") },
      brain: null, offer, onSay: () => {},
    }));
    expect(row([])).toBe("");
    expect(row([{ papers: true }])).toBe("0.pdf Leave 0.pdf out File this with my papers What is this about?");
    expect(row([{ papers: true }, { papers: false }])).toMatch(/1\.pdf out What are these about\?$/);
    expect(row([{ papers: true }], false)).toBe("0.pdf Leave 0.pdf out");
    expect(row([{ papers: true }, { state: "going" }])).not.toContain("about?");
    expect(row([{ state: "failed", problem: "This file is empty." }])).toBe("0.pdf This file is empty. Try 0.pdf again Leave 0.pdf out");
  });

  it("don't raise the hope that a brain without eyes sees a picture", () => {
    const files = attach();
    const [photo, bill] = ["shop.HEIC", "bill.pdf"].map((name, id) => ({ id, file: new File(["a"], name), state: "done" as const, at: 1, problem: "" }));
    const row = (all: (typeof photo)[], brain: { label: string; local: boolean; blind?: boolean } | null) =>
      text(createElement(Attached, { files: { ...files, all: all as never, ready: true }, brain, offer: false, onSay: () => {} }));
    const granite = { label: "Granite 4 on this computer", local: true, blind: true };
    expect(row([photo], granite)).toMatch(/Granite 4 on this computer can’t look at pictures\. You can choose one that can under Brain \.$/);
    expect(row([bill], granite)).not.toContain("pictures");
    expect(row([photo], { ...granite, blind: undefined })).not.toContain("pictures");
    expect(row([photo], null)).not.toContain("pictures");
  });

  it("stand in the message as files, not as lines", () => {
    expect(text(createElement(OwnWords, { text: "File this with my papers\n[Added file: bill 2.pdf]" }))).toBe("File this with my papers bill 2.pdf");
    expect(text(createElement(OwnWords, { text: "Is everything OK?" }))).toBe("Is everything OK?");
  });
});
