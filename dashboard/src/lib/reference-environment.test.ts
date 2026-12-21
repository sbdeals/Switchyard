import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readReferenceEnvironment, ReferenceVariableError, storeReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

const prefix = "# switchyard:reference-source:v1:";

function encodedMetadata(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

describe("reference environment persistence", () => {
  it.each(["", "KEY=value", "KEY=value\n", "# comment\r\nKEY='value'\r\n"])("leaves an unchanged environment byte-for-byte intact: %j", (source) => {
    expect(storeReferenceEnvironment(source, source)).toBe(source);
    expect(readReferenceEnvironment(source)).toBe(source);
  });

  it("round-trips comments, quoting, multiline values, unicode, and mixed line endings", () => {
    const source = "# café 🌱\r\n\r\nexport URL = '${{Postgres.DATABASE_URL}}' # keep\nMULTILINE=\"one\r\ntwo\"\r\nESCAPED='literal\\n'\r\n";
    const resolved = source.replace("${{Postgres.DATABASE_URL}}", "postgresql://db:secret@postgres-internal:5432/app");
    const stored = storeReferenceEnvironment(source, resolved);

    expect(readReferenceEnvironment(stored)).toBe(source);
    expect(variableValues(stored)).toEqual(variableValues(resolved));
    expect(storeReferenceEnvironment(readReferenceEnvironment(stored), resolved)).toBe(stored);
  });

  it.each(["", "\n", "\r\n", "\r", "\n\n"])("preserves the exact runtime bytes with %j trailing characters", (ending) => {
    const source = `URL=\${{Postgres.DATABASE_URL}}${ending}`;
    const resolved = `URL=postgresql://internal/app${ending}`;
    const stored = storeReferenceEnvironment(source, resolved);
    expect(stored.slice(0, stored.indexOf(prefix))).toBe(`${resolved}\n`);
    expect(readReferenceEnvironment(stored)).toBe(source);
  });

  it("stores only the user's source and a digest in the manifest, without resolved secrets", () => {
    const source = "URL=${{Postgres.DATABASE_URL}}\nPASSWORD=${{Postgres.PGPASSWORD}}";
    const resolved = "URL=postgresql://db:resolved-only-password@internal/app\nPASSWORD=resolved-only-password";
    const stored = storeReferenceEnvironment(source, resolved);
    const payload = stored.slice(stored.indexOf(prefix) + prefix.length).trim();
    const decoded = Buffer.from(payload, "base64url").toString("utf8");

    expect(JSON.parse(decoded)).toEqual({
      source,
      sha256: createHash("sha256").update(resolved).digest("hex"),
    });
    expect(decoded).not.toContain("resolved-only-password");
    expect(readReferenceEnvironment(stored)).not.toContain("resolved-only-password");
  });

  it.each([
    "not-json",
    encodedMetadata(null),
    encodedMetadata([]),
    encodedMetadata({ source: "URL=${{db.URL}}" }),
    encodedMetadata({ source: 12, sha256: "a".repeat(64) }),
    encodedMetadata({ source: "URL=${{db.URL}}", sha256: "invalid" }),
    encodedMetadata({ source: "URL=${{db.URL}}", sha256: "a".repeat(64), extra: true }),
    encodedMetadata({ source: `${prefix}nested`, sha256: "a".repeat(64) }),
    "!!!invalid!!!",
    "ab",
  ])("fails closed on malformed manifest payload %j", (payload) => {
    expect(() => readReferenceEnvironment(`URL=runtime-secret\n${prefix}${payload}\n`))
      .toThrow(ReferenceVariableError);
  });

  it("rejects unsupported versions, duplicate markers, misplaced markers, and trailing text", () => {
    const stored = storeReferenceEnvironment("URL=${{db.URL}}", "URL=runtime-secret");
    const marker = stored.slice(stored.indexOf(prefix));
    for (const edited of [
      stored.replace(":v1:", ":v2:"),
      stored.slice(0, stored.indexOf(prefix)) + "# switchyard:reference-source",
      `${stored}${marker}`,
      marker,
      `${stored}UNTRACKED=secret`,
      stored.replace(prefix, `  ${prefix}`),
    ]) {
      expect(() => readReferenceEnvironment(edited)).toThrow(ReferenceVariableError);
    }
  });

  it("fails closed after external changes to materialized values, comments, or line endings", () => {
    const source = "# preserve\nURL=${{db.URL}}\n";
    const resolved = "# preserve\nURL=runtime-secret\n";
    const stored = storeReferenceEnvironment(source, resolved);
    for (const edited of [
      stored.replace("runtime-secret", "changed-secret"),
      stored.replace("# preserve", "# external edit"),
      stored.replace("# preserve\n", "# preserve\r\n"),
      `OTHER=value\n${stored}`,
    ]) {
      expect(() => readReferenceEnvironment(edited)).toThrow("changed outside Switchyard");
      expect(() => readReferenceEnvironment(edited)).toThrow("remove the trailing");
    }
  });

  it("never includes malformed metadata, resolved values, or parser causes in diagnostics", () => {
    const secret = "never-echo-this-password";
    const malformed = Buffer.from(`{\"source\":\"${secret}\" broken-json`).toString("base64url");
    const edited = storeReferenceEnvironment("URL=${{db.URL}}", `URL=${secret}`).replace(`URL=${secret}`, "URL=edited");
    for (const stored of [`URL=${secret}\n${prefix}${malformed}\n`, edited]) {
      try {
        readReferenceEnvironment(stored);
        expect.unreachable("Expected a safe validation failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ReferenceVariableError);
        expect((error as Error).message).not.toContain(secret);
        expect((error as Error).cause).toBeUndefined();
      }
    }
  });

  it("reserves manifest comments instead of accepting ambiguous user source", () => {
    expect(() => storeReferenceEnvironment(`${prefix}user-comment`, "URL=resolved"))
      .toThrow("comment is reserved");
    expect(() => storeReferenceEnvironment("URL=${{db.URL}}", `URL=resolved\n${prefix}user-comment`))
      .toThrow("comment is reserved");
  });

  it("allows removing a manifest in Dokploy to explicitly adopt externally edited values", () => {
    expect(readReferenceEnvironment("URL=adopted-external-value\n")).toBe("URL=adopted-external-value\n");
  });
});
