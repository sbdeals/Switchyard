import { describe, expect, it } from "vitest";
import { getTool, isToolName, toolCatalog, validateToolInput, type ToolName, type ToolProperty } from "./catalog";

const expected = {
  look: [
    "list_apps", "app_details", "read_logs", "check_app", "find_in_catalogue", "recent_activity", "check_request",
    "app_numbers", "list_backups", "machine_status", "open_problems", "list_owner_files", "find_owner_files",
    "read_owner_file", "copy_owner_file", "planned_tasks", "home_devices", "papers_search", "papers_read",
    "papers_to_pay", "films_find", "films_screens",
  ],
  change: [
    "add_database", "connect", "set_variables", "ask_for_secret", "deploy_again", "roll_back", "add_storage",
    "make_project", "backup_now", "plan_task", "cancel_task", "home_switch", "home_set", "papers_file",
    "papers_add", "films_play",
  ],
  danger: [
    "publish_page", "publish_folder", "deploy_folder", "add_app", "add_from_catalogue", "add_stack", "app_power",
    "make_public", "run_in_app", "delete_app", "delete_project", "restore_backup", "wall_project",
    "save_owner_file", "tidy_owner_files", "ask_for_access", "give_to_coder", "home_door", "films_let_in",
  ],
};

function sample(property: ToolProperty): unknown {
  switch (property.type) {
    case "string": return property.enum?.[0] ?? "x";
    case "integer": return 1;
    case "number": return 3.25;
    case "boolean": return false;
    case "array": return ["key"];
    case "object": return { key: "text" };
  }
}

describe("tool catalog", () => {
  it("publishes the complete inventory once with the expected risks", () => {
    expect(new Set(toolCatalog.map(tool => tool.name)).size).toBe(57);
    for (const [risk, names] of Object.entries(expected)) {
      expect(toolCatalog.filter(tool => tool.risk === risk).map(tool => tool.name).sort()).toEqual([...names].sort());
    }
    expect(JSON.parse(JSON.stringify(toolCatalog))).toStrictEqual(toolCatalog);
  });

  it("uses exact names and rejects unknown lookups", () => {
    for (const value of [null, undefined, {}, ["list_apps"], "", " list_apps", "LIST_APPS", "constructor", "__proto__"]) {
      expect(isToolName(value)).toBe(false);
      expect(() => getTool(value as ToolName)).toThrow("Unknown tool");
    }
  });

  it.each(toolCatalog)("validates the declared fields for $name", tool => {
    expect(isToolName(tool.name)).toBe(true);
    expect(getTool(tool.name)).toBe(tool);
    expect(Object.keys(tool).sort()).toEqual(["description", "group", "input", "name", "risk", "title"]);
    expect([tool.title, tool.group, tool.description].every(text => text.trim())).toBe(true);
    const { properties, required = [] } = tool.input;
    const full = Object.fromEntries(Object.entries(properties).map(([key, spec]) => [key, sample(spec)]));
    const validate = (value: unknown) => validateToolInput(tool.name, value);
    expect(validate(full)).toStrictEqual(full);
    expect(() => validate({ ...full, extra: "" })).toThrow();
    const minimal = Object.fromEntries(required.map(key => [key, full[key]]));
    expect(validate(minimal)).toStrictEqual(minimal);
    for (const key of required) {
      expect(Object.hasOwn(properties, key)).toBe(true);
      const missing = { ...full };
      delete missing[key];
      expect(() => validate(missing)).toThrow();
      expect(() => validate({ ...full, [key]: "  " })).toThrow();
    }
    for (const [key, spec] of Object.entries(properties)) {
      expect(spec.description.trim()).toBeTruthy();
      expect(() => validate({ ...full, [key]: null })).toThrow();
      if (spec.enum) {
        for (const choice of spec.enum) expect(validate({ ...full, [key]: choice })[key]).toBe(choice);
        expect(() => validate({ ...full, [key]: "unknown" })).toThrow();
      }
      if (spec.type === "string" && spec.maxLength) {
        const longest = "a".repeat(spec.maxLength);
        expect(validate({ ...full, [key]: longest })[key]).toBe(longest);
        expect(() => validate({ ...full, [key]: longest + "x" })).toThrow();
      }
    }
  });
});

describe("tool input checks", () => {
  it("never coerces malformed input or partial enum matches", () => {
    for (const value of [null, undefined, [], "", true, 0, new Date()]) {
      expect(() => validateToolInput("list_apps", value)).toThrow();
    }
    for (const lines of [null, undefined, "20", 1.2, NaN, Infinity, 2 ** 54]) {
      expect(() => validateToolInput("read_logs", { app: "web", lines })).toThrow();
    }
    expect(() => validateToolInput("home_set", { device: "lamp", value: Infinity })).toThrow();
    expect(() => validateToolInput("home_switch", { on: "false" })).toThrow();
    expect(() => validateToolInput("run_in_app", { app: "web", command: 5 })).toThrow();
    expect(() => validateToolInput("give_to_coder", { folder: "x", job: "x", who: "Claude" })).toThrow();
    expect(() => validateToolInput("app_power", { app: "web", action: "Stop" })).toThrow();
  });

  it("checks collection shapes and bounds without sharing mutable input", () => {
    const raw = { app: "web", set: { TITLE: "" }, remove: ["COLOR"] };
    const checked = validateToolInput("set_variables", raw);
    expect(checked).toStrictEqual(raw);
    expect(checked).not.toBe(raw);
    expect(checked.set).not.toBe(raw.set);
    expect(checked.remove).not.toBe(raw.remove);
    for (const set of [[], "{}", { x: 0 }, { x: null }, { x: {} }, { x: "a".repeat(50_000) }]) {
      expect(() => validateToolInput("set_variables", { ...raw, set })).toThrow();
    }
    for (const remove of ["x,y", [1], [null], [{}], new Array(1), Array(201).fill("x")]) {
      expect(() => validateToolInput("set_variables", { ...raw, remove })).toThrow();
    }
  });

  it("rejects inherited arguments, prototype keys and accessors without invoking them", () => {
    expect(() => validateToolInput("app_details", Object.create({ app: "web" }))).toThrow();
    expect(validateToolInput("app_details", Object.assign(Object.create(null), { app: "web" }))).toEqual({ app: "web" });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(() => validateToolInput("list_apps", { [key]: "bad" })).toThrow();
      expect(() => validateToolInput("set_variables", { app: "web", set: { [key]: "bad" } })).toThrow();
    }
    let called = false;
    const getter = { enumerable: true, get() { called = true; return "value"; } };
    expect(() => validateToolInput("app_details", Object.defineProperty({}, "app", getter))).toThrow();
    expect(() => validateToolInput("tidy_owner_files", { move: Object.defineProperty({}, "a", getter) })).toThrow();
    expect(() => validateToolInput("tidy_owner_files", { trash: Object.defineProperty([], "0", getter) })).toThrow();
    expect(called).toBe(false);
  });

  it("never echoes unknown keys or input values in errors", () => {
    expect(() => validateToolInput("app_power", { app: "x", action: "sensitive" })).toThrow(/^Invalid value for action\.$/);
    expect(() => validateToolInput("list_apps", { sensitive: "value" })).toThrow(/^Unexpected tool input field\.$/);
  });
});
