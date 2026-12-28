import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantSection } from "./AssistantSection";
import { BackupSection } from "./BackupSection";

const mocks = vi.hoisted(() => ({ useState: vi.fn(), loaded: null as unknown, api: vi.fn() }));
vi.mock("react", async (importOriginal) => ({ ...await importOriginal<typeof import("react")>(), useState: mocks.useState, useEffect: () => {} }));
vi.mock("@/agent/components/shell/api", () => ({ api: mocks.api, problemText: (error: Error) => error.message }));
vi.mock("@/agent/components/shell/use-load", () => ({ useLoad: () => ({ data: mocks.loaded, problem: "", load: async () => {}, setData: (data: unknown) => { mocks.loaded = data; } }) }));
vi.mock("@/agent/components/shell/assistant", () => ({ useAssistant: () => ({ info: null, reload: async () => {} }) }));
vi.mock("@/agent/components/shell/jobs", () => ({ useJobs: () => [], JobLine: () => null }));
vi.mock("@/agent/components/shell/use-minute", () => ({ useMinute: () => 0 }));
vi.mock("@/agent/components/talk/Folders", () => ({ Folders: () => null }));
vi.mock("./RemoveAssistant", () => ({ RemoveAssistant: () => null }));
vi.mock("./PutBack", () => ({ PutBack: () => null }));

type Props = Record<string, unknown> & { children?: ReactNode };
type Part = (props: Props) => ReactNode;
const elements = (node: ReactNode): ReactElement<Props>[] => Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<Props>(node) ? [node, ...elements(node.props.action as ReactNode), ...elements(node.props.children)] : [];

/** Runs a component with state that lasts. */
function mount(component: Part, props: Props = {}) {
  const states: unknown[] = [];
  return () => {
    let index = 0;
    mocks.useState.mockImplementation((initial: unknown) => {
      const at = index++;
      if (!(at in states)) states[at] = typeof initial === "function" ? initial() : initial;
      return [states[at], (next: unknown) => { states[at] = typeof next === "function" ? next(states[at]) : next; }];
    });
    return elements(component(props));
  };
}
const part = (tree: ReactElement<Props>[], name: string) => tree.find(({ type }) => typeof type === "function" && type.name === name)!;
/** An answer that takes its time. */
function later() {
  let answer!: { yes: (data: unknown) => void; no: (error: Error) => void };
  mocks.api.mockImplementationOnce(() => new Promise((yes, no) => { answer = { yes, no }; }));
  return { yes: async (data: unknown) => { answer.yes(data); await new Promise(setImmediate); }, no: async () => { answer.no(new Error("No answer.")); await new Promise(setImmediate); } };
}

const assistant = {
  there: true, projects: [{ id: "home", name: "Home" }, { id: "shop", name: "Shop" }],
  settings: { on: true, name: "Friday", ownerName: "Sam", care: "risky", projects: ["home"], watch: true, internet: true, timezone: "Europe/Berlin" },
};
const backups = {
  settings: { on: true, hour: 3, keep: 7, folder: "" }, zone: "Europe/Berlin", zoneChosen: true, next: 0, copies: [], unkept: [], failed: null,
  place: { chosen: false, shown: "", disk: "other", hidden: true, free: null },
};

beforeEach(() => vi.clearAllMocks());

describe("the names of the assistant and its owner", () => {
  it("stay in their form as they were typed when they can't be saved", async () => {
    mocks.loaded = assistant;
    const show = mount(AssistantSection);
    const { type, props, key } = part(show(), "Names");
    const form = mount(type as Part, props);
    const names = () => form().filter((element) => element.type === "input").map((element) => element.props.value);
    (form().find((element) => element.type === "input")!.props.onChange as (event: unknown) => void)({ target: { value: "Robin" } });

    const answer = later();
    (form().find((element) => element.type === "form")!.props.onSubmit as (event: unknown) => void)({ preventDefault: () => {} });
    expect(mocks.api).toHaveBeenCalledExactlyOnceWith("/api/agent/assistant/settings", { body: { name: "Robin", ownerName: "Sam" } });
    // With another key, it would be made anew from what is saved.
    expect(part(show(), "Names").key).toBe(key);
    await answer.no();
    expect(part(show(), "Names").key).toBe(key);
    expect(names()).toEqual(["Robin", "Sam"]);
  });
});

/** A browser takes the focus from what is really switched off. The next arrow key would scroll the page. */
describe("a list or a box that saves at once", () => {
  const choices = {
    "the assistant's clock": () => { mocks.loaded = assistant; return { of: AssistantSection as Part, inside: "Clock", pick: "Asia/Tokyo" }; },
    "the assistant's projects": () => { mocks.loaded = assistant; return { of: AssistantSection as Part, inside: "Projects", pick: true }; },
    "the hour of the copies": () => { mocks.loaded = backups; return { of: BackupSection as Part, at: 0, pick: "5" }; },
    "how many copies are kept": () => { mocks.loaded = backups; return { of: BackupSection as Part, at: 1, pick: "14" }; },
  };
  it.each(Object.entries(choices))("keeps the focus until that is done: %s", async (_what, make) => {
    const { of, inside, at = 0, pick } = { inside: undefined, ...make() };
    const show = mount(of);
    const field = () => {
      const tree = show();
      const { type, props } = inside ? part(tree, inside) : { type: null, props: {} };
      return (inside ? elements((type as unknown as Part)(props)) : tree).filter((element) => element.type === "select" || element.props.type === "checkbox")[at].props;
    };
    const choose = () => (field().onChange as (event: unknown) => void)({ target: { value: pick, checked: pick } });
    const answer = later();
    choose();
    expect(field()).toMatchObject({ "aria-disabled": true });
    expect(field().disabled).toBeUndefined();
    choose();
    expect(mocks.api).toHaveBeenCalledOnce();
    await answer.yes(mocks.loaded);
    expect(field()["aria-disabled"]).toBeUndefined();
  });
});
