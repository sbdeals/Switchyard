import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({
  states: {} as Record<string, unknown>, line: "", at: 0, drafts: {} as Record<string, unknown>,
  enabled: true, conversation: null as string | null,
  memories: [] as { id: string; kind: string; text: string; pending?: true }[], api: vi.fn(), load: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(first: unknown) {
    const at = `${page.line} ${page.at++}`;
    if (!(at in page.states)) page.states[at] = first;
    return [page.states[at], (next: unknown) => { page.states[at] = next instanceof Function ? next(page.states[at]) : next; }];
  },
}));
vi.mock("@/agent/components/shell/draft", () => ({
  useDraft: (name: string, empty: unknown) => [page.drafts[name] ?? empty, (next: unknown) => { page.drafts[name] = next instanceof Function ? next(page.drafts[name] ?? empty) : next; }],
}));
vi.mock("@/agent/components/shell/use-load", () => ({
  useLoad: () => ({ data: { enabled: page.enabled, memories: page.memories }, problem: "", load: page.load, setData: (next: { enabled?: boolean; memories: typeof page.memories }) => { Object.assign(page, next); } }),
}));
vi.mock("@/agent/components/shell/api", () => ({ api: page.api, problemText: (error: Error) => error.message }));

import { MemoryPanel } from "./MemoryPanel";

type Element = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  if (typeof node.type !== "function") return [node, ...elements(node.props.children as ReactNode)];
  Object.assign(page, { line: `${node.type.name} ${node.key ?? node.props.kind}`, at: 0 });
  return [node, ...elements((node.type as (props: unknown) => ReactNode)(node.props))];
}
/** The panel as it is now. */
const shown = () => { Object.assign(page, { line: "", at: 0 }); return elements(MemoryPanel({ name: "Friday", conversationId: page.conversation })); };
const text = (node: ReactNode): string => Array.isArray(node) ? node.map(text).join("") : isValidElement<{ children?: ReactNode }>(node) ? text(node.props.children) : typeof node === "string" ? node : "";
const press = (name: string, at = 0) => (shown().filter(({ type, props }) => type === "button" && text(props.children as ReactNode).trim() === name)[at].props.onClick as () => void)();
const areas = () => shown().filter(({ type }) => type === "textarea").map(({ props }) => props);
const forms = () => shown().filter(({ type }) => type === "form").map(({ props }) => ({ submit: () => (props.onSubmit as (event: unknown) => void)({ preventDefault() {} }) }));
const write = (words: string) => (areas()[0].onChange as (event: unknown) => void)({ target: { value: words } });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const nine = { id: "owner-9", kind: "owner", text: "Opens at nine" }, tea = { id: "owner-tea", kind: "owner", text: "Likes tea" };

beforeEach(() => {
  Object.assign(page, { states: {}, drafts: {}, enabled: true, conversation: null, memories: [nine, tea] });
  page.api.mockReset();
});

describe("what somebody writes in the memory of the assistant", () => {
  it("needs consent before saving, and lets the owner delete while it is off", async () => {
    page.enabled = false;
    expect(forms()).toHaveLength(0);
    expect(text(shown())).toContain("Memory is off");
    expect(text(shown())).toContain("Forget");
    const toggle = shown().find(({ props }) => props.role === "switch")!;
    expect(toggle.props.checked).toBe(false);
    page.api.mockResolvedValueOnce({ enabled: true, memories: [nine, tea] });
    (toggle.props.onChange as (event: unknown) => void)({ target: { checked: true } });
    await flush();
    expect(page.api).toHaveBeenCalledWith("/api/agent/assistant/memory", { method: "PATCH", body: { enabled: true } });
    expect(forms()).toHaveLength(2);
  });

  it("links a new note to the current conversation", async () => {
    page.conversation = "talk-1";
    const input = shown().find(({ props }) => props["aria-label"] === "Something to remember")!;
    (input.props.onChange as (event: unknown) => void)({ target: { value: "Short answers" } });
    page.api.mockResolvedValueOnce({ enabled: true, memories: [nine, tea] });
    forms()[0].submit();
    await flush();
    expect(page.api).toHaveBeenCalledWith("/api/agent/assistant/memory", { body: { kind: "owner", text: "Short answers", conversationId: "talk-1" } });
  });

  it("requires confirmation before deleting all notes", async () => {
    press("Delete all notes");
    expect(page.api).not.toHaveBeenCalled();
    press("Cancel");
    expect(page.api).not.toHaveBeenCalled();
    page.api.mockResolvedValueOnce({ enabled: false, memories: [] });
    press("Delete all notes");
    press("Delete permanently");
    await flush();
    expect(page.api).toHaveBeenCalledWith("/api/agent/assistant/memory", { method: "DELETE", body: { clearAll: true } });
    expect(text(shown())).not.toContain("Likes tea");
  });

  it("replaces the old words, once, however often Save is pressed", async () => {
    press("Change");
    write("Opens at ten");
    let arrive!: (answer: unknown) => void;
    page.api.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    const [form] = forms();
    form.submit();
    forms()[0].submit();
    expect(page.api.mock.calls).toEqual([["/api/agent/assistant/memory/owner-9", { method: "PATCH", body: { text: "Opens at ten" } }]]);
    // Nobody can go on writing in it now: what they add would be gone in a moment.
    expect(areas()[0].readOnly).toBe(true);
    arrive({ memories: [{ ...nine, id: "owner-10", text: "Opens at ten" }, tea] });
    await flush();
    expect(areas()).toEqual([]);
  });

  it("keeps an unsaved edit after a conflict and adds it only if saved again", async () => {
    press("Change");
    write("Opens at ten, except on Mondays");
    page.api.mockRejectedValueOnce(new Error("It has changed this in the meantime. Look at the list again."));
    forms()[0].submit();
    await flush();
    page.memories = [tea];
    expect(areas().map(({ value }) => value)).toEqual(["Opens at ten, except on Mondays"]);
    expect(text(shown() as ReactNode)).toContain("This note changed or was removed.");
    page.api.mockResolvedValueOnce({ memories: [tea, { ...nine, id: "owner-m", text: "Opens at ten, except on Mondays" }] });
    forms()[0].submit();
    await flush();
    expect(page.api).toHaveBeenLastCalledWith("/api/agent/assistant/memory", { body: { kind: "owner", text: "Opens at ten, except on Mondays" } });
    expect(areas()).toEqual([]);
  });

  it("stays when the owner looks at something else", () => {
    press("Change", 1);
    write("Likes green tea");
    page.states = {};
    expect(areas().map(({ value }) => value)).toEqual(["Likes green tea"]);
    press("Cancel");
    expect(areas()).toEqual([]);
  });

  it("is forgotten once, however often it is pressed", async () => {
    page.api.mockReturnValue(new Promise(() => {}));
    press("Forget");
    press("Forget");
    expect(page.api).toHaveBeenCalledTimes(1);
  });
});
