import { describe, expect, it, vi } from "vitest";
import type { Service } from "../dokploy";

vi.mock("server-only", () => ({}));

/** The same file, loaded a second time. */
async function twice<T>(load: () => Promise<T>): Promise<[T, T]> {
  const first = await load();
  vi.resetModules();
  return [first, await load()];
}

/** Next builds every file up to three times: for the start, for the API and for the pages. What they share lives on globalThis. */
describe("an error that comes from another copy of its file", () => {
  it("is still recognised, so its sentence reaches the owner", async () => {
    const [first, second] = await twice(async () => ({ ...await import("./route"), ...await import("../assistant/link") }));
    expect(second.Refusal).not.toBe(first.Refusal);
    expect(new first.Refusal("Start it first.", 409)).toBeInstanceOf(second.Refusal);
    expect(new first.EngineError("gone", 4001)).toBeInstanceOf(second.EngineError);
    expect(new first.EngineError("gone", 4001)).not.toBeInstanceOf(second.Refusal);
    expect(new Error("something else")).not.toBeInstanceOf(second.Refusal);
    expect("no error at all").not.toBeInstanceOf(second.EngineError);
  });
});

describe("what one copy knows", () => {
  it("hides a password behind a reference, whoever read the apps", async () => {
    const [first, second] = await twice(() => import("../deployment-log-secrets"));
    const shop = { kind: "application", env: "DB_PASSWORD=${{project.MAIN_PASSWORD}}" } as unknown as Service;
    first.rememberFilledInVariables(shop, { env: "DB_PASSWORD=correct-horse-battery" });
    expect(second.serviceLogSecrets(shop)).toContain("correct-horse-battery");
  });

  it("makes the owner and the assistant wait for each other with the build settings of an app", async () => {
    const first = await import("@/lib/builder-selection-store");
    vi.resetModules();
    const second = await import("../builder-selection-store");
    const order: string[] = [];
    const slow = first.withBuilderLock("shop", async () => { await new Promise((resolve) => setTimeout(resolve, 20)); order.push("owner"); });
    await second.withBuilderLock("shop", async () => { order.push("assistant"); });
    await slow;
    expect(order).toEqual(["owner", "assistant"]);
  });
});
