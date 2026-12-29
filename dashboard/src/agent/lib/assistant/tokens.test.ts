import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { closeDb } from "../core/db";
import { putSecret, secretInfo, takeSecret } from "../core/vault";
import { isBrainToken, isDoorToken, tokenFor } from "./tokens";

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test fixture");
  closeDb();
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

it("accepts the existing door and helper tokens only for their own roles", () => {
  const door = Buffer.alloc(32, 1).toString("base64url");
  const helper = Buffer.alloc(32, 2).toString("base64url");
  putSecret("assistant.door", door);
  putSecret("assistant.helper", helper);
  expect(isDoorToken(door)).toBe(true);
  expect(isBrainToken(door)).toBe(true);
  expect(isBrainToken(helper)).toBe(true);
  expect(isDoorToken(helper)).toBe(false);
  expect(isBrainToken(tokenFor("control"))).toBe(false);
  expect(takeSecret("assistant.door")).toBe(door);
  expect(takeSecret("assistant.helper")).toBe(helper);
});

it("rejects missing, truncated, padded, different and multibyte inputs without throwing", () => {
  expect(isBrainToken(null)).toBe(false);
  expect(secretInfo("assistant.")).toEqual([]);
  const door = tokenFor("door");
  expect(door).toMatch(/^[\w-]{43}$/);
  for (const value of ["", door.slice(1), door + "=", door.slice(0, -1) + "!", "é" + door.slice(1)]) {
    expect(isDoorToken(value)).toBe(false);
    expect(isBrainToken(value)).toBe(false);
  }
});
