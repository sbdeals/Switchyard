import { expect, it, vi } from "vitest";
import type { ToolContext } from "./contract";
import { toolHandlers, toolStamp } from "./registry";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("server-only", () => ({}));
vi.mock("./tasks", () => { throw new Error("Unexpected scheduler import"); });
vi.mock("./shell", () => { throw new Error("Unexpected shell import"); });
vi.mock("./home", () => {
  loaded.push("home");
  return { homeStamp: async () => "device" };
});
vi.mock("./inspect", () => {
  loaded.push("inspect");
  return { inspectTools: { list_apps: async () => ({ text: "apps" }) } };
});

it("loads only the required implementation for review and dispatch", async () => {
  const ctx = { signal: new AbortController().signal } as ToolContext;
  expect(loaded).toEqual([]);
  await expect(toolStamp("list_apps", {}, ctx)).resolves.toBeUndefined();
  expect(loaded).toEqual([]);
  await expect(toolStamp("home_switch", {}, ctx)).resolves.toBe("device");
  expect(loaded).toEqual(["home"]);
  await expect(toolHandlers.list_apps({}, ctx)).resolves.toEqual({ text: "apps" });
  expect(loaded).toEqual(["home", "inspect"]);
});
