import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { PutBack } from "./PutBack";
import { RemoveAssistant } from "./RemoveAssistant";

const mocks = vi.hoisted(() => ({ useState: vi.fn(), api: vi.fn(), escape: () => {} }));
vi.mock("react", async (importOriginal) => ({ ...await importOriginal<typeof import("react")>(), useState: mocks.useState, useId: () => "", useRef: () => ({ current: null }), useEffect: (run: () => void) => { run(); } }));
vi.mock("react-dom", () => ({ createPortal: (children: unknown) => children }));
vi.mock("@/agent/components/shell/api", () => ({ api: mocks.api, problemText: (error: Error) => error.message }));
vi.mock("@/agent/components/shell/jobs", () => ({ JobLine: () => null }));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: (close: () => void) => { mocks.escape = close; } }));
vi.stubGlobal("document", { body: null });

type Props = Record<string, unknown> & { children?: ReactNode };
type Part = (props: Props) => ReactNode;
const elements = (node: ReactNode): ReactElement<Props>[] => Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<Props>(node) ? [node, ...elements(node.props.action as ReactNode), ...elements(node.props.children)] : [];
/** Runs a component with state that lasts. */
function mount(component: Part, props: Props) {
  const states: unknown[] = [];
  return (now = props) => {
    let index = 0;
    mocks.useState.mockImplementation((initial: unknown) => {
      const at = index++;
      if (!(at in states)) states[at] = initial;
      return [states[at], (next: unknown) => { states[at] = typeof next === "function" ? next(states[at]) : next; }];
    });
    return elements(component(now));
  };
}
const part = (tree: ReactElement<Props>[], name: string) => tree.find(({ type }) => typeof type === "function" && type.name === name)!;
const buttons = (tree: ReactElement<Props>[]) => tree.filter(({ type }) => type === "button").map(({ props }) => props.onClick as () => void);
const settle = () => new Promise(setImmediate);

const close = vi.fn();
/** Each opens its window, and gives back how to say yes in it, and what it says. */
const windows: Record<string, () => Promise<{ yes: () => void; words: () => unknown[] }>> = {
  async "putting something back"() {
    mocks.api.mockResolvedValue({ title: "", lines: [], verb: "", also: [] });
    const show = mount(PutBack as unknown as Part, { copy: { id: "copy" }, onClose: close });
    (part(show(), "Choose").props.onChoose as (wanted: string) => void)("everything");
    const agree = mount(part(show(), "Agree").type as Part, {}), now = () => agree(part(show(), "Agree").props);
    now();
    await settle();
    return { yes: () => (now().find(({ type }) => type === "form")!.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }), words: () => { const text = part(now(), "Problem").props.text; show(); return [text]; } };
  },
  async "removing the assistant"() {
    const show = mount(RemoveAssistant as unknown as Part, { choices: { settings: { name: "Friday", coders: [], folders: [] } } });
    buttons(show())[0]();
    const { type, props } = part(show(), "Ask");
    const ask = mount(type as Part, { ...props, onClose: close });
    ask();
    return { yes: () => buttons(ask()).at(-1)!(), words: () => [part(ask(), "Problem").props.text] };
  },
};

beforeEach(() => vi.clearAllMocks());

it.each(Object.entries(windows))("the window for %s stays until there is an answer: nobody would hear a no", async (_what, open) => {
  const { yes, words } = await open();
  let no!: (error: Error) => void;
  mocks.api.mockImplementation((_path: string, { method = "", body = null } = {}) => (method || body ? new Promise((_, reject) => { no = reject; }) : new Promise(() => {})));
  yes();
  words();
  mocks.escape();
  expect(close).not.toHaveBeenCalled();
  no(new Error("A copy is being made right now."));
  await settle();
  expect(words()).toEqual(["A copy is being made right now."]);
  mocks.escape();
  expect(close).toHaveBeenCalledOnce();
});
