import { isValidElement, type JSX, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLog } from "@/components/dr-backups/AuditLog";
import { BackupCenter } from "@/components/dr-backups/BackupCenter";
import { BackupModePicker, type BackupMode } from "@/components/dr-backups/BackupModePicker";
import { RestoreVerifier } from "@/components/dr-backups/RestoreVerifier";
import { Schedules } from "@/components/dr-backups/Schedules";
import type { BackupSchedule, RecoverySnapshot } from "./types";

// Keep hook values across successive renders, and drive the actual events and
// effects with DOM stand-ins, including a late server response after cleanup.
const ui = vi.hoisted(() => ({
  states: [] as unknown[], refs: [] as { current: unknown }[],
  effects: [] as (() => (() => void) | undefined)[], index: 0, refIndex: 0,
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.states)) ui.states[index] = initial;
    return [ui.states[index], (value: unknown) => { ui.states[index] = value; }];
  },
  useEffect: (run: () => (() => void) | undefined) => ui.effects.push(run),
  useId: () => "test-id",
  useRef: (current: unknown) => ui.refs[ui.refIndex++] ??= { current },
}));

function rerender() {
  ui.index = 0;
  ui.refIndex = 0;
  ui.effects = [];
}
afterEach(() => {
  ui.states = [];
  ui.refs = [];
  rerender();
  vi.unstubAllGlobals();
});

// Find the rendered control by meaning, independent of its grid position.
function find(root: JSX.Element, match: (element: JSX.Element) => boolean): JSX.Element {
  const pending: ReactNode[] = [root];
  while (pending.length) {
    const item = pending.shift();
    if (Array.isArray(item)) pending.push(...item);
    if (!isValidElement<{ children?: ReactNode }>(item)) continue;
    if (match(item)) return item;
    pending.push(item.props.children);
  }
  throw new Error("Expected a matching control.");
}

const empty: RecoverySnapshot = { scope: "orders", schedules: [], rotations: [], audit: [], auditIntact: true };
const input = { kind: "postgres", target: "db", enabled: true, keep: 2, cron: "0 2 * * *" } as const;

describe("Recovery page access and keyboard handling", () => {
  it("switches the default source for new schedules without saving or claiming automatic coverage", () => {
    ui.states = [empty, false, "", ""];
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    function view() {
      rerender();
      const page = BackupCenter();
      const picker = BackupModePicker(find(page, el => el.type === BackupModePicker).props);
      const form = find(page, el => el.type === Schedules);
      const change = (mode: BackupMode) => find(picker, el => el.props.value === mode).props.onChange();
      return { change, mode: renderToStaticMarkup(picker), form: renderToStaticMarkup(form) };
    }
    const data = view();
    expect(data.mode).toMatch(/checked="" value="data"/);
    expect(data.mode).toContain("copies the entire source");
    expect(data.form).toContain('value="postgres" selected=""');
    data.change("everything");
    const everything = view();
    expect(everything.mode).toMatch(/checked="" value="everything"/);
    expect(everything.mode).toContain("Back up app settings, environment variables, workflows and logs separately");
    expect(everything.form).toContain('value="volume" selected=""');
    everything.change("data");
    expect(view().form).toContain('value="postgres" selected=""');
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps named drafts and explicit backup types intact when changing mode", () => {
    function draft(defaultKind: "postgres" | "volume") {
      rerender();
      const section = Schedules({ ...empty, defaultKind, save: vi.fn(), remove: vi.fn() });
      const form = find(section, el => !!el.props.submit);
      return form.type(form.props);
    }
    find(draft("postgres"), el => el.props.name === "target").props.onChange();
    const changed = draft("volume");
    const field = find(changed, el => !!el.props.kind);
    expect(field.props.kind).toBe("postgres");
    field.props.change("redis");
    expect(find(draft("postgres"), el => !!el.props.kind).props.kind).toBe("redis");
  });

  it("focuses the edit heading, then restores the original schedule control", () => {
    const schedule: BackupSchedule = {
      ...input, id: "id", lastRun: null, nextRun: null, encryption: "AES-256-GCM", checksum: "SHA-256",
      status: "waiting", retained: 0,
    };
    const props = { scope: empty.scope, schedules: [schedule], save: vi.fn(), remove: vi.fn() };
    const section = Schedules(props);
    const edit = find(section, el => el.props["aria-label"] === "Edit db schedule");
    const opener = { focus: vi.fn() };
    edit.props.onClick({ currentTarget: opener });
    rerender();
    const editor = Schedules(props);
    const heading = find(editor, el => el.type === "h3" && el.props.tabIndex === -1);
    expect(heading.props.tabIndex).toBe(-1);
    const focus = vi.fn();
    heading.props.ref.current = { focus };
    ui.effects[0]();
    expect(focus).toHaveBeenCalledOnce();
    find(editor, el => !!el.props.cancel).props.cancel();
    heading.props.ref.current = null;
    rerender();
    Schedules(props);
    ui.effects[0]();
    expect(opener.focus).toHaveBeenCalledOnce();
  });

  it("moves into the newly inserted part and restores focus if Remove disappears", () => {
    const props = { clear: vi.fn(), verify: vi.fn() };
    const form = find(RestoreVerifier(props), el => el.type === "form");
    const add = find(form, el => el.type === "button" && !!el.props.ref);
    const focus = vi.fn();
    const querySelector = vi.fn(() => ({ focus }));
    const addFocus = vi.fn();
    form.props.ref.current = { querySelector };
    add.props.ref.current = { focus: addFocus };
    add.props.onClick();
    rerender();
    const changed = RestoreVerifier(props);
    ui.effects[0]();
    expect(querySelector).toHaveBeenCalledWith('[name="id-1"]');
    expect(focus).toHaveBeenCalledOnce();
    find(changed, el => el.props.children === "Remove last part").props.onClick();
    rerender();
    RestoreVerifier(props);
    ui.effects[0]();
    expect(addFocus).toHaveBeenCalledOnce();
  });

  it("ignores a late reply after a cancelled load", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(empty)));
    BackupCenter();
    ui.effects[0]()!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ui.states[0]).toBeUndefined();
  });

  it("prevents duplicate mutations and suppresses upstream error text", async () => {
    ui.states = [empty, false, "", ""];
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "leaked-value" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json(empty));
    vi.stubGlobal("fetch", fetch);
    const save = find(BackupCenter(), el => el.type === Schedules).props.save;
    await Promise.all([save(input), save(input)]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].redirect).toBe("error");
    rerender();
    const html = renderToStaticMarkup(BackupCenter());
    expect(html).toContain("Check your inputs");
    expect(html).not.toContain("leaked-value");
  });

  it("drops a previous account's restore report and resets controls and audit search on scope change", async () => {
    ui.states = [empty, false, "", "", { ready: true }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...empty, scope: "another" })));
    const section = BackupCenter();
    await find(section, el => el.type === Schedules).props.save(input);
    rerender();
    const updated = BackupCenter();
    for (const type of ["fieldset", AuditLog]) {
      expect(find(updated, el => el.type === type).key).not.toBe(find(section, el => el.type === type).key);
    }
    expect(find(updated, el => el.type === RestoreVerifier).props.report).toBeUndefined();
  });
});
