import { expect, it } from "vitest";
import { contextRedactor } from "./context-graph/redact";
import { containsSwitchyardCredential } from "./credential-pattern";

it.each(["pair", "device", "team", "mcp"])("masks bare %s credentials with separators", family => {
  const token = "sy_" + family + "_" + "a_-b".repeat(8);
  expect(containsSwitchyardCredential("before " + token)).toBe(true);
  expect(contextRedactor([])("before " + token)).not.toContain(token);
  expect(containsSwitchyardCredential("model-v1_02")).toBe(false);
});
