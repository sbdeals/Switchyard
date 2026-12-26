import { describe, expect, it } from "vitest";
import { resolveReferenceVariables } from "./resolve-reference-variables";
import { variableValues } from "./shared-variables";
import {
  buildReferenceCandidates, parseVariableReferences, referenceCompletion,
  referenceDiagnostics, type ReferenceCatalog,
} from "./variable-references";

const shared = { project: ["KEY", "ONLY", "dot.key"], environment: ["KEY"] };
const db = {
  name: "Postgres", appName: "postgres-zd9k", engine: "postgres",
  keys: ["DATABASE_URL", "PGHOST", "PGPORT", "PGPASSWORD", "DATABASE_PUBLIC_URL"],
} as const;
const catalog: ReferenceCatalog = {
  services: [
    { ...db, keys: [...db.keys], aliases: ["old db"] },
    { name: "My API.v2", appName: "api-1", keys: ["PUBLIC", "PGHOST", "SECRET", "with.dot"] },
    { name: "Web", appName: "web-1", keys: ["CURRENT"], current: true },
  ],
  nativeSelfKeys: ["DOKPLOY_DEPLOY_URL"],
};
const candidates = buildReferenceCandidates(shared, catalog);
const inspect = (value: string) => referenceDiagnostics({ VALUE: value }, candidates, catalog);

describe("reference autocomplete", () => {
  it("distinguishes multiple references and a partial expression on another line", () => {
    const text = "prefix=${{db.URL}}/${{shared.TOKEN}}\n${{po";
    expect(parseVariableReferences(text)).toEqual([
      { expression: "db.URL", complete: true, start: 7, end: 18 },
      { expression: "shared.TOKEN", complete: true, start: 19, end: 36 },
      { expression: "po", complete: false, start: 37, end: 42 },
    ]);
    expect(referenceCompletion(text, text.length)).toEqual({ start: 37, end: 42, query: "po" });
    expect(referenceCompletion(text, 18)).toBeNull();
    expect(referenceCompletion(text, 10)).toEqual({ start: 7, end: 18, query: "" });
    expect(referenceCompletion(text, 11)).toEqual({ start: 7, end: 18, query: "d" });
  });

  it("preserves text after the caret when there are no closing braces", () => {
    expect(referenceCompletion("${{Po/path", 5)).toEqual({ start: 0, end: 5, query: "po" });
    for (const text of ["ordinary", "${{x}}", "${{x\ny", "${{switchyard-ai-key:abc", "${{vault.X"]) {
      expect(referenceCompletion(text, text.length)).toBeNull();
    }
  });

  it("offers shared overrides once and preserves explicit scopes, omitting old and local aliases", () => {
    const offered = candidates.filter(c => c.suggest);
    expect(offered.filter(c => c.expression === "shared.KEY")).toMatchObject([{ source: "Environment" }]);
    expect(offered.map(c => c.reference)).toEqual(expect.arrayContaining([
      "${{shared.ONLY}}", "${{environment.KEY}}", "${{project.KEY}}", "${{project.dot.key}}",
      "${{Postgres.DATABASE_URL}}", "${{postgres-zd9k.DATABASE_URL}}", "${{My API.v2.PUBLIC}}",
    ]));
    expect(offered.some(c => /CURRENT|old db|with\.dot/.test(c.reference))).toBe(false);
  });

  it("masks every arbitrary export and credential, retaining generated internal endpoints", () => {
    expect(inspect("${{POSTGRES.DATABASE_URL}} ${{postgres-zd9k.PGPORT}} ${{ old db . PGHOST }}"))
      .toMatchObject([{ preview: "postgresql://••••••••@postgres-zd9k:5432/••••••••" }, { preview: "5432" }, { preview: "postgres-zd9k" }]);
    for (const name of ["shared.KEY", "project.KEY", "environment.KEY", "Postgres.PGPASSWORD",
      "Postgres.DATABASE_PUBLIC_URL", "My API.v2.PGHOST", "api-1.PUBLIC", "api-1.SECRET", "DOKPLOY_DEPLOY_URL"]) {
      expect(inspect("${{" + name + "}}")).toMatchObject([{ preview: "••••••••" }]);
    }
  });

  it("reports invalid keys or syntax without echoing malformed inputs or sealed tokens", () => {
    const results = inspect("${{Postgres.pghost}} ${{missing.VAR}} ${{shared.UNKNOWN}} ${{project.UNKNOWN}} ${{secret");
    expect(results.every(result => !!result.warning)).toBe(true);
    expect(results).toHaveLength(5);
    expect(JSON.stringify(results)).not.toContain("secret");
    expect(inspect("${{vault.token}} ${{switchyard-ai-saved:sealed}}")).toEqual([]);
    expect(referenceDiagnostics({ A: "${{Postgres.PGHOST}}" }, [])).toEqual([]);
  });

  it("rejects ambiguous names but accepts a unique app name", () => {
    const duplicate = { services: [...catalog.services, { name: "POSTGRES", appName: "pg-other", keys: ["PGHOST"] }] };
    const names = buildReferenceCandidates(shared, duplicate);
    expect(referenceDiagnostics({ A: "${{Postgres.PGHOST}} ${{pg-other.PGHOST}}" }, names, duplicate))
      .toMatchObject([{ warning: "Unresolved reference" }, { preview: "••••••••" }]);
  });
});

describe("shared alias resolution", () => {
  const context = { services: [], project: "KEY=project\nOTHER=other", environment: "KEY=override" };

  it("keeps environment overrides and project fallbacks live without copying values", () => {
    const result = resolveReferenceVariables("A=${{shared.KEY}}\nB=${{shared.OTHER}}\nC=${{project.KEY}}", context);
    expect(variableValues(result)).toEqual({ A: "${{environment.KEY}}", B: "${{project.OTHER}}", C: "${{project.KEY}}" });
    expect(() => resolveReferenceVariables("A=${{shared.MISSING}}", context)).toThrow("Unknown variable");
  });

  it("expands the selected scope in mixed and nested service references", () => {
    const service = { id: "1", name: "API", appName: "api-1", variables: { HOST: "host" } };
    const result = resolveReferenceVariables("A=${{shared.KEY}}/${{API.HOST}}\nB=${{shared.NESTED}}", {
      ...context, services: [service], project: "NESTED=${{API.HOST}}",
    });
    expect(variableValues(result)).toEqual({ A: "override/host", B: "host" });
  });

  it("preserves links to a service called Shared and refuses to reinterpret a revoked link", () => {
    const service = { id: "1", name: "Shared", appName: "shared-1", variables: { KEY: "service" } };
    const links = new Map<string, string>();
    const source = "A=${{shared.KEY}}";
    expect(resolveReferenceVariables(source, { ...context, services: [service], appNames: links })).toBe("A=service");
    expect(() => resolveReferenceVariables(source, { ...context, appNames: links })).toThrow("Unknown service");
    expect(buildReferenceCandidates(shared, { services: [{ ...service, keys: ["KEY"] }] })
      .some(c => c.expression === "shared.KEY")).toBe(false);
  });
});
