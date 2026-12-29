import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ states: [] as unknown[], at: 0, path: "", data: null as unknown, loading: false, api: vi.fn() }));
vi.mock("@/agent/components/shell/api", () => ({ api: page.api, problemText: String }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(first: unknown) {
    const at = page.at++;
    if (!(at in page.states)) page.states[at] = first;
    return [page.states[at], (next: unknown) => { page.states[at] = next; }];
  },
}));
vi.mock("@/agent/components/shell/use-load", () => ({ useLoad: (path: string) => { page.path = path; return { data: page.data, problem: "", loading: page.loading, load: vi.fn() }; } }));
vi.mock("@/agent/components/shell/use-minute", () => ({ useMinute: () => 0 }));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => () => {} }));

import { History } from "./History";

type Element = ReactElement<Record<string, unknown>>;
const elements = (node: ReactNode): Element[] => Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<Record<string, unknown>>(node) ? [node, ...elements(node.props.children as ReactNode)] : [];
const text = (node: ReactNode): string => Array.isArray(node) ? node.map(text).join("") : isValidElement<{ children?: ReactNode }>(node) ? text(node.props.children) : typeof node === "string" ? node : "";
/** The buttons as they are now. */
const buttons = () => {
  page.at = 0;
  return elements(History({ name: "Friday", current: null, onPick: vi.fn(), onClose: vi.fn() })).filter(({ type }) => type === "button").map(({ props }) => ({ ...props, name: text(props.children as ReactNode).trim() }) as Record<string, unknown> & { name: string; onClick(): void });
};
const last = () => buttons().filter(({ name }) => name.includes("older")).at(-1);
const talks = (count: number, more: boolean) => ({ conversations: Array.from({ length: count }, (_, i) => ({ id: `c${i}`, title: `Talk ${i + 1}`, source: "chat", updatedAt: 0 })), more });

beforeEach(() => { Object.assign(page, { states: [], data: talks(100, true), loading: false }); });

it("goes on with the first of the older conversations, wherever the keyboard was", () => {
  expect(buttons().filter(({ autoFocus }) => autoFocus)).toEqual([]);
  last()!.onClick();
  page.loading = true;
  // A browser takes the focus from a button that is really switched off.
  expect(last()).toMatchObject({ name: "Getting older ones…", "aria-disabled": true });
  expect(last()).not.toHaveProperty("disabled");
  last()!.onClick();
  buttons();
  expect(page.path).toBe("/api/agent/conversations?limit=200");
  Object.assign(page, { data: talks(130, false), loading: false });
  expect(buttons().filter(({ autoFocus }) => autoFocus).map(({ name }) => name)).toEqual([expect.stringContaining("Talk 101")]);
  expect(last()).toBeUndefined();
});

it("doesn't call it getting older ones when the list is only looked at again", () => {
  page.loading = true;
  expect(last()).toMatchObject({ name: "Show older ones", "aria-disabled": undefined });
});

it("shows the linked count, defaults to deletion and does not carry a keep choice into the next chat", () => {
  const data = talks(3, false);
  page.data = { ...data, conversations: data.conversations.map((talk, i) => ({ ...talk, noteCount: 2 - i })) };
  const open = (index: number) => buttons().filter(({ title }) => title === "Delete this conversation")[index].onClick();
  const shown = () => {
    page.at = 0;
    return History({ name: "Friday", current: null, onPick: vi.fn(), onClose: vi.fn() });
  };
  const checkbox = () => elements(shown()).find(({ props }) => props.type === "checkbox")?.props;
  open(0);
  expect(text(shown())).toContain("It also deletes 2 linked notes.");
  expect(checkbox()?.checked).toBe(false);
  (checkbox()!.onChange as (event: unknown) => void)({ target: { checked: true } });
  expect(text(shown())).toContain("Linked notes stay in Memory.");
  buttons().find(({ name }) => name === "Delete")!.onClick();
  expect(page.api).toHaveBeenCalledWith("/api/agent/conversations/c0", { method: "DELETE", body: { keepMemories: true } });
  open(1);
  expect(checkbox()?.checked).toBe(false);
  buttons().find(({ name }) => name === "Delete")!.onClick();
  expect(page.api).toHaveBeenCalledWith("/api/agent/conversations/c1", { method: "DELETE", body: { keepMemories: false } });
  open(2);
  expect(checkbox()).toBeUndefined();
});
