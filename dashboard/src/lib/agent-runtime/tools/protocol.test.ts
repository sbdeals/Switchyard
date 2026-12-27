import { describe, expect, it, vi } from "vitest";
import { instructionsForTurn, modelInstructions, toolInstructions } from "../model-instructions";
import { toolCatalog, type ToolProperty } from "./catalog";
import { toolReply } from "./protocol";

vi.mock("server-only", () => ({}));

function example(field: ToolProperty) {
  switch (field.type) {
    case "string": return field.enum?.[0] ?? "x";
    case "integer": return 10;
    case "number": return 1.25;
    case "boolean": return false;
    case "array": return ["one", "two"];
    case "object": return { one: 'foo "key": bar', two: "a\nb" };
  }
}

describe("shared Switchyard tool protocol", () => {
  it("exposes the same compact instructions shown in settings only for tool turns", () => {
    expect(instructionsForTurn()).toBe(modelInstructions);
    expect(instructionsForTurn(true)).toBe(modelInstructions + "\n" + toolInstructions);
    expect(instructionsForTurn(true).length).toBeLessThan(7_000);
    expect(toolCatalog).toHaveLength(57);
    expect(toolInstructions).toContain('read_logs(app:string[120], kind?:"app"|"deployment", lines?:integer)');
    expect(toolInstructions).toContain("set_variables(app:string[120], set?:map, remove?:string[])");
  });

  it.each(toolCatalog)("shows and accepts the complete $name signature", ({ name, input }) => {
    const line = toolInstructions.split("\n").find(line => line.startsWith(name + "("));
    const fields = Object.entries(input.properties);
    for (const [field, spec] of fields) {
      expect(line).toContain(field + (input.required?.includes(field) ? ":" : "?:"));
      if (spec.maxLength) expect(line).toContain("[" + spec.maxLength + "]");
      for (const option of spec.enum ?? []) expect(line).toContain(JSON.stringify(option));
    }
    const values = Object.fromEntries(fields.map(([key, spec]) => [key, example(spec)]));
    const reply = "\n " + JSON.stringify({ input: values, tool: name }, null, 2) + "\t";
    expect(toolReply(reply, true)).toEqual({ source: "external", text: "", call: { name, input: values } });
  });

  it("distinguishes ordinary answers from requests and keeps the entire payload private when disabled", () => {
    expect(toolReply("The latest deployment failed. Check the logs.", true)).toBeUndefined();
    expect(toolReply("The app uses the variable ${PORT} to choose its port.", true)).toBeUndefined();
    const request = JSON.stringify({ tool: "run_in_app", input: { app: "Web", command: "echo private-value" } });
    const result = toolReply(request, false);
    expect(result?.call).toBeUndefined();
    expect(result?.text).toMatch(/tools were off/i);
    expect(JSON.stringify(result)).not.toContain("private-value");
  });

  it("withholds malformed, ambiguous, embedded and credential-bearing requests in their entirety", () => {
    const request = '{"tool":"app_details","input":{"app":"private-value"}}';
    const invalid = [
      request.slice(0, -1), request + " trailing text", "I suggest " + request,
      "~~~json\n" + request + "\n~~~", "\x60\x60\x60json\n" + request + "\n\x60\x60\x60",
      request + "\n" + request, "[" + request + "]", JSON.stringify(request),
      '{"tool":"unknown","input":{"app":"private-value"}}',
      '{"tool":"app_details","input":{"app":"private-value"},"approve":true}',
      '{"tool":"list_apps","input":{"extra":"private-value"}}',
      '{"tool":"list_apps","input":null}', '{"tool":"list_apps","input":[]}', '{"tool":"list_apps"}',
      '{"tool":"app_details","input":{"app":true}}',
      '{"tool":"delete_app","tool":"app_details","input":{"app":"private-value"}}',
      '{"tool":"app_details","input":{"app":"private-value","\\u0061pp":"Web"}}',
      '{"tool":"set_variables","input":{"app":"Web","set":{"mode":"private-value","mode":"test"}}}',
      '{"tool":"app_details","input":{"app":"\\u006bey-canary"}}',
      '{"tool":"app_details","input":{"app":"\\u0073y_team_' + "x".repeat(24) + '"}}',
      '{"tool":"app_details","input":{"app":"Web","__proto__":"private-value"}}',
      '{"tool":"app_details","input":{"app":"private-value"}}' + " ".repeat(8000) + "extra",
    ];
    for (const text of invalid) {
      const result = toolReply(text, true, "key-canary");
      expect(result).toEqual({ source: "external", text: expect.stringMatching(/invalid tool request/i) });
      expect(result?.text).not.toMatch(/private-value|canary|Web/);
    }
  });
});
