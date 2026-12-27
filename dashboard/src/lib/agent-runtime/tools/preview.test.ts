import { describe, expect, it } from "vitest";
import { toolRedactor } from "../../context-graph/redact";
import type { ToolRequest } from "../types";
import { toolPreview } from "./preview";

const preview = (call: ToolRequest, secrets: string[] = []) => toolPreview(call, toolRedactor(secrets));

describe("tool review", () => {
  it("preserves commands byte for byte, including whitespace, assignments, JSON, URLs and IDs", () => {
    const input = {
      app: "web-0-" + "a1".repeat(22),
      command: '  MODE=test\tprintf \'{"message":"ready"}\'\r\ncurl "https://auth.example.test:8080/a%20b?x=1&y=2"  \npython -u check.py',
    };
    expect(preview({ name: "run_in_app", input }, ["0"])).toBe(JSON.stringify(input, null, 2));
  });

  it("does not truncate valid Compose or page contents", () => {
    const file = "services:\n  app:\n    image: nginx:latest\n    environment:\n      MODE: prod\n"
      + "    # ordinary line\n".repeat(2_800) + "    ports: [8080]\n";
    const stack = { name: "web", file, service: "app", port: 8080 };
    expect(JSON.parse(preview({ name: "add_stack", input: stack }))).toEqual(stack);
    const page = { name: "web", html: "<div>" + "x".repeat(390_000) + "</div>", files: { "app.js": "n=3" } };
    expect(JSON.parse(preview({ name: "publish_page", input: page }))).toEqual(page);
  });

  it("shows private field names and references, never private settings or Quick Connect codes", () => {
    const request = { app: "web", name: "STRIPE_API_KEY", why: "Connect billing" };
    expect(JSON.parse(preview({ name: "ask_for_secret", input: request }))).toEqual(request);
    expect(JSON.parse(preview({ name: "films_let_in", input: { code: "049527" } }))).toEqual({ code: "[REDACTED]" });
    const set = {
      API_KEY: "canary", NOTE: "also canary", MODE: "prod", DATABASE_URL: "${{project.DSN}}", PIN: "known-canary",
    };
    const input = { app: "web", set, remove: ["OLD_TOKEN"] };
    const before = JSON.stringify(input);
    const shown = preview({ name: "set_variables", input }, ["known-canary"]);
    expect(JSON.stringify(input)).toBe(before);
    expect(shown).not.toContain("canary");
    expect(JSON.parse(shown)).toEqual({
      ...input, set: { ...set, API_KEY: "[REDACTED]", NOTE: "also [REDACTED]", PIN: "[REDACTED]" },
    });
    expect(preview({ name: "add_app", input: { source: "nginx", variables: { DB_PASSWORD: "canary" } } }))
      .not.toContain("canary");
  });

  it("keeps each operation and escapes misleading characters in keys and values", () => {
    const move = { "canary-one": "a", "canary-two": "b", "hidden\u202ename": "x\u0000\u009d\u2028\u{e0001}y" };
    const shown = preview({ name: "tidy_owner_files", input: { move } }, ["canary-one", "canary-two"]);
    expect(shown).not.toMatch(/canary|[\p{Cf}\p{Zl}\p{Zp}\u009d]/u);
    expect(Object.values(JSON.parse(shown).move)).toEqual(Object.values(move));
    expect(shown).toContain("\\u202e");
  });

  it("retains safe parts of commands and Compose around credentials", () => {
    const command = "MODE=live curl -H 'Authorization: Bearer canary' https://example.test/?key=canary&page=2 && echo done";
    const shown = JSON.parse(preview({ name: "run_in_app", input: { app: "web", command } }));
    expect(shown.command).toBe("MODE=live curl -H 'Authorization: [REDACTED]' https://example.test/?key=[REDACTED]&page=2 && echo done");
    const file = [
      "services:", "  app:", "    environment:", "      DB_PASSWORD: 'canary value'", "      API_TOKEN: |",
      "        canary one", "        canary two", "      MODE: production", "    image: example/server:3",
    ].join("\n");
    const stack = JSON.parse(preview({ name: "add_stack", input: { name: "server", file } }));
    expect(stack.file).not.toContain("canary");
    expect(stack.file).toContain("\n      MODE: production\n    image: example/server:3");
  });
});
