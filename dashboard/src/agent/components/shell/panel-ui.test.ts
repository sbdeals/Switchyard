import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { Choice } from "@/agent/components/settings/Section";
import { Switch } from "./panel-ui";

type Props = Record<string, unknown> & { children?: unknown };
/** Everything that a component draws, without a browser. */
const drawn = (element: unknown): ReactElement<Props>[] =>
  Array.isArray(element) ? element.flatMap(drawn) : element && typeof element === "object" && "props" in element
    ? [element as ReactElement<Props>, ...drawn((element as ReactElement<Props>).props.children)] : [];

/** A browser takes the focus away from a button that is really switched off, and the keyboard is lost. */
describe("while a change is being saved", () => {
  it("a switch keeps the focus, says that it is waiting, and ignores a second press", () => {
    const onChange = vi.fn();
    const button = (disabled: boolean) => Switch({ on: true, label: "Private mode", disabled, onChange }).props as Props & { onClick(): void };
    expect(button(true)).toMatchObject({ role: "switch", "aria-checked": true, "aria-disabled": true });
    expect(button(true).disabled).toBeUndefined();
    button(true).onClick();
    expect(onChange).not.toHaveBeenCalled();
    button(false).onClick();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(button(false)["aria-disabled"]).toBeUndefined();
  });

  it("so does one of several choices", () => {
    const onChange = vi.fn();
    const parts = (disabled: boolean) => drawn(Choice({ label: "How often", name: "often", value: "a", options: [{ value: "a", title: "A", line: "" }, { value: "b", title: "B", line: "" }], disabled, onChange }));
    const second = (disabled: boolean) => parts(disabled).filter(({ type }) => type === "input")[1].props as { onChange(): void };
    expect(parts(true)[0].props).toMatchObject({ "aria-disabled": true });
    expect(parts(true).some(({ props }) => props.disabled)).toBe(false);
    second(true).onChange();
    expect(onChange).not.toHaveBeenCalled();
    second(false).onChange();
    expect(onChange).toHaveBeenCalledExactlyOnceWith("b");
  });
});
