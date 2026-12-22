import { describe, expect, it } from "vitest";
import { buildDatabaseReferenceVariables } from "./database-reference-variables";
import { ReferenceVariableError } from "./reference-environment";
import { resolveReferenceVariables, type ReferenceContext, type ReferenceTarget } from "./resolve-reference-variables";
import { variableValues } from "./shared-variables";

const secret = "private-password-sentinel";

function target(overrides: Partial<ReferenceTarget> = {}): ReferenceTarget {
  return {
    id: "postgres-id",
    name: "Postgres",
    appName: "postgres-zd9k",
    database: true,
    variables: {
      DATABASE_URL: `postgresql://app:${secret}@postgres-zd9k:5432/app`,
      PGHOST: "postgres-zd9k",
      PGPORT: "5432",
      PGPASSWORD: secret,
    },
    ...overrides,
  };
}

function context(overrides: Partial<ReferenceContext> = {}): ReferenceContext {
  return { services: [target()], project: "", environment: "", ...overrides };
}

function diagnostic(source: string, scope: ReferenceContext = context()): string {
  try {
    resolveReferenceVariables(source, scope);
  } catch (error) {
    expect(error).toBeInstanceOf(ReferenceVariableError);
    if (!(error instanceof ReferenceVariableError)) throw error;
    expect(error.message).not.toContain(secret);
    return error.message;
  }
  throw new Error("Expected reference validation to fail");
}

describe("resolveReferenceVariables", () => {
  it("returns an environment with no references byte-for-byte", () => {
    const source = "# heading\r\n export A = 'a # b' # retain\r\nEMPTY=\r\nA=last";
    expect(resolveReferenceVariables(source, context())).toBe(source);
  });

  it.each(["Postgres", "postgres", "POSTGRES", "postgres-zd9k", "POSTGRES-ZD9K"])(
    "resolves the display name and appName alias %s case-insensitively",
    (alias) => {
      const source = `DATABASE_URL=\${{${alias}.DATABASE_URL}}`;
      expect(variableValues(resolveReferenceVariables(source, context())).DATABASE_URL)
        .toBe(target().variables.DATABASE_URL);
      expect(source).toBe(`DATABASE_URL=\${{${alias}.DATABASE_URL}}`);
    },
  );

  it("supports names with spaces and dots, surrounding whitespace, and multiple interpolations", () => {
    const scope = context({ services: [target({ name: "My database.v2" })] });
    const source = "ENDPOINT=prefix://${{ my database.v2 . PGHOST }}:${{POSTGRES-ZD9K.PGPORT}}/suffix";
    expect(variableValues(resolveReferenceVariables(source, scope)).ENDPOINT)
      .toBe("prefix://postgres-zd9k:5432/suffix");
  });

  it.each([
    ["postgres", "DATABASE_URL", "postgresql://app%40user:p%40%3A%2F%23%3F%25@db-private:5432/app%2Fdb"],
    ["mysql", "MYSQL_URL", "mysql://app%40user:p%40%3A%2F%23%3F%25@db-private:3306/app%2Fdb"],
    ["mariadb", "MYSQL_URL", "mysql://app%40user:p%40%3A%2F%23%3F%25@db-private:3306/app%2Fdb"],
    ["mongo", "MONGO_URL", "mongodb://app%40user:p%40%3A%2F%23%3F%25@db-private:27017/app%2Fdb?authSource=admin"],
    ["redis", "REDIS_URL", "redis://default:p%40%3A%2F%23%3F%25@db-private:6379/0"],
  ] as const)("interpolates an encoded %s connection URL without changing it", (engine, key, expected) => {
    const variables = buildDatabaseReferenceVariables({
      engine, appName: "db-private", databaseUser: "app@user", databaseName: "app/db",
    }, "p@:/#?%");
    const scope = context({ services: [target({ variables })] });
    expect(variableValues(resolveReferenceVariables(`URL=\${{Postgres.${key}}}`, scope)).URL)
      .toBe(expected);
  });

  it("resolves the optional public URL when supplied by the database", () => {
    const variables = buildDatabaseReferenceVariables({
      engine: "postgres", appName: "db-private", databaseUser: "app", databaseName: "app",
      externalPort: 15432,
    }, "p@ss", "public.example.test");
    const resolved = resolveReferenceVariables("URL=${{postgres.DATABASE_PUBLIC_URL}}", context({
      services: [target({ variables })],
    }));
    expect(variableValues(resolved).URL).toBe("postgresql://app:p%40ss@public.example.test:15432/app");
  });

  it("reports unknown services with the requested name, key, and available aliases only", () => {
    const message = diagnostic(`URL=${secret}-\${{missing.DATABASE_URL}}`);
    expect(message).toContain('Variable "URL": Unknown service "missing" for reference "missing.DATABASE_URL"');
    expect(message).toContain("in this project/environment");
    expect(message).toContain("Available services: Postgres (postgres-zd9k)");
    expect(message).toContain("Variables");
    expect(message).not.toContain("postgresql://");
  });

  it("attributes a new invalid reference to BAD_REF after a valid DATABASE_URL assignment", () => {
    const source = "DATABASE_URL=${{postgres-zd9k.DATABASE_URL}}\nBAD_REF=${{postgress.DATABASE_URL}}";
    const message = diagnostic(source);

    expect(message).toContain('Variable "BAD_REF": Unknown service "postgress"');
    expect(message).toContain('reference "postgress.DATABASE_URL"');
    expect(message).not.toContain('Variable "DATABASE_URL"');
    expect(message).not.toContain("postgresql://");
  });

  it("retains the consuming assignment name through nested shared and service references", () => {
    const scope = context({
      project: "URL=${{API.URL}}",
      services: [target({ name: "API", database: false, variables: { URL: "${{postgress.DATABASE_URL}}" } })],
    });
    const message = diagnostic("BAD_REF=${{project.URL}}", scope);

    expect(message).toContain('Variable "BAD_REF": Unknown service "postgress"');
    expect(message).not.toContain('Variable "URL"');
  });

  it("suggests databases first and omits services without variables", () => {
    const scope = context({ services: [
      target({ id: "empty", name: "Empty", appName: "empty-app", database: false, variables: {} }),
      target({ id: "api", name: "API", appName: "api-app", database: false, variables: { OPTIONAL: "" } }),
      target(),
    ] });
    const message = diagnostic("BAD_REF=${{postgress.DATABASE_URL}}", scope);

    expect(message).toContain("Available services: Postgres (postgres-zd9k), API (api-app).");
    expect(message).not.toContain("empty-app");
  });

  it("caps eligible service suggestions at eight with the remaining count", () => {
    const scope = context({ services: [
      target({ id: "api", name: "API", appName: "api-app", database: false, variables: { KEY: secret } }),
      ...Array.from({ length: 10 }, (_, i) => target({ id: `db-${i}`, name: `DB${i}`, appName: `db-${i}` })),
      target({ id: "empty", name: "Empty", appName: "empty-app", database: false, variables: {} }),
    ] });
    const message = diagnostic("BAD_REF=${{postgress.DATABASE_URL}}", scope);

    expect(message).toContain(`Available services: ${Array.from({ length: 8 }, (_, i) => `DB${i} (db-${i})`).join(", ")}, and 3 more.`);
    for (const omitted of ["db-8", "db-9", "api-app", "empty-app"]) expect(message).not.toContain(omitted);
  });

  it.each([new ReferenceVariableError(secret), new Error(secret)])("omits unavailable suggestions without replacing the original error: %s", (failure) => {
    const unavailable = target({ id: "unavailable", name: "Unavailable", appName: "unavailable-db" });
    Object.defineProperty(unavailable, "variables", { get: () => { throw failure; } });
    const scope = context({ services: [unavailable, target()] });
    const message = diagnostic("BAD_REF=${{postgress.DATABASE_URL}}", scope);

    expect(message).toContain('Variable "BAD_REF": Unknown service "postgress"');
    expect(message).toContain("Available services: Postgres (postgres-zd9k).");
    expect(message).not.toContain("unavailable-db");
    expect(variableValues(resolveReferenceVariables("URL=${{postgres-zd9k.DATABASE_URL}}", scope)).URL)
      .toBe(target().variables.DATABASE_URL);
  });

  it("rejects malformed complete references before Dokploy without echoing their contents", () => {
    const message = diagnostic(`URL=\${{postgres.{${secret}}}}`);
    expect(message).toContain("Malformed variable reference");
    expect(message).toContain("${{Service.VARIABLE}}");
  });

  it("reports unknown or incorrectly cased keys with available variable names only", () => {
    const message = diagnostic("URL=${{postgres.database_url}}");
    expect(message).toContain('Unknown variable "postgres-zd9k.database_url"');
    expect(message).toContain("Available variables: DATABASE_URL, PGHOST, PGPORT, PGPASSWORD");
    expect(message).toContain("Update the reference in Variables");
    expect(message).not.toContain("postgresql://");
  });

  it("does not resolve services absent from the caller's authorized context", () => {
    const message = diagnostic("URL=${{other-environment-db.DATABASE_URL}}", context({ services: [] }));
    expect(message).toContain('Unknown service "other-environment-db"');
    expect(message).toContain("Available services: (none)");
  });

  it("reports a missing public URL and lists the internal URL as an available alternative", () => {
    const message = diagnostic("URL=${{postgres.DATABASE_PUBLIC_URL}}");
    expect(message).toContain('Unknown variable "postgres-zd9k.DATABASE_PUBLIC_URL"');
    expect(message).toContain("Available variables: DATABASE_URL");
  });

  it("rejects ambiguous display names and accepts the unique appName", () => {
    const scope = context({ services: [
      target(),
      target({ id: "second", name: "POSTGRES", appName: "postgres-other" }),
    ] });
    const message = diagnostic("URL=${{postgres.DATABASE_URL}}", scope);
    expect(message).toContain('Ambiguous service "postgres"');
    expect(message).toContain("Postgres (postgres-zd9k), POSTGRES (postgres-other)");
    expect(message).toContain("Use a unique service appName");
    expect(variableValues(resolveReferenceVariables("HOST=${{postgres-zd9k.PGHOST}}", scope)).HOST)
      .toBe("postgres-zd9k");
  });

  it("finds a service that was renamed, or whose name another one got, by the app name of the last save", () => {
    const appNames = () => new Map([["postgres", "postgres-zd9k"]]);
    const renamed = target({ name: "Main database" });
    const newcomer = target({ id: "second", appName: "postgres-other", variables: { PGHOST: "postgres-other" } });
    const host = (services: ReferenceTarget[], names = appNames()) =>
      variableValues(resolveReferenceVariables("HOST=${{Postgres.PGHOST}}", context({ services, appNames: names }))).HOST;

    expect(host([renamed])).toBe("postgres-zd9k");
    expect(host([target(), newcomer])).toBe("postgres-zd9k");
    // The name as it is now comes first.
    expect(host([renamed, newcomer])).toBe("postgres-other");
    for (const names of [appNames(), new Map<string, string>()]) {
      expect(diagnostic("HOST=${{Postgres.PGHOST}}", context({ services: [newcomer].map((service) => ({ ...service, name: "Other" })), appNames: names })))
        .toContain('Unknown service "Postgres"');
    }

    const names = new Map<string, string>();
    host([target()], names);
    expect([...names]).toEqual([["postgres", "postgres-zd9k"]]);
  });

  it("reads old names in another app's links as that app remembers them", () => {
    const first = target({ name: "First" });
    const second = target({ id: "second", name: "Second", appName: "postgres-2", variables: { PGHOST: "postgres-2" } });
    const api = target({
      id: "api", name: "API", appName: "api-1", database: false, variables: { HOST: "${{Postgres.PGHOST}}" }, appNames: new Map([["postgres", "postgres-2"]]),
    });
    const own = new Map([["postgres", "postgres-zd9k"]]);
    expect(resolveReferenceVariables("THEIRS=${{API.HOST}}\nOWN=${{Postgres.PGHOST}}", context({ services: [first, second, api], appNames: own })))
      .toBe("THEIRS=postgres-2\nOWN=postgres-zd9k");
    // Only the app's own links are remembered.
    expect(Object.fromEntries(own)).toEqual({ api: "api-1", postgres: "postgres-zd9k" });
    expect(diagnostic("THEIRS=${{API.HOST}}", context({ services: [first, { ...api, appNames: undefined }], appNames: own }))).toContain('Unknown service "Postgres"');
  });

  it("uses the value a link has now only when its service is not there", () => {
    const filledIn = new Map([["Hidden.URL", "https://user:p$&ss@hidden"], ["Postgres.PGHOST", "outdated"]]);
    const values = variableValues(resolveReferenceVariables(
      "HOST=${{Postgres.PGHOST}}\nA=${{Hidden.URL}}\nB=<${{Hidden.URL}}>\nC=${{A}}\nD=${{environment.LINK}}",
      context({ filledIn, environment: "LINK=${{Hidden.URL}}" })));
    expect({ ...values }).toEqual({
      HOST: "postgres-zd9k", A: "https://user:p$&ss@hidden", B: "<https://user:p$&ss@hidden>", C: "https://user:p$&ss@hidden", D: "https://user:p$&ss@hidden",
    });
    expect(diagnostic("A=${{Hidden.OTHER}}", context({ filledIn }))).toContain('Unknown service "Hidden"');
    expect(diagnostic("A=${{Twin.URL}}", context({
      services: [target({ name: "Twin" }), target({ id: "second", name: "Twin", appName: "twin-2" })], filledIn: new Map([["Twin.URL", "x"]]),
    }))).toContain('Ambiguous service "Twin"');
    // The app name of the last save tells which service a name stands for.
    expect(resolveReferenceVariables("A=${{Old name.URL}}", context({
      appNames: new Map([["old name", "cache-1"]]), filledIn: new Map([["Old name.URL", "other"], ["cache-1.URL", "right"]]),
    }))).toBe("A=right");
  });

  it("tells what every link to a service stands for, by app name", () => {
    const filledIn = new Map<string, string>();
    const api = target({ id: "api", name: "API", appName: "api-private", database: false, variables: { URL: "tcp://${{Postgres.PGHOST}}" } });
    resolveReferenceVariables("A=${{API.URL}}:${{POSTGRES.PGPORT}}\nB=${{A}}", context({ services: [target(), api], filledIn }));
    expect(Object.fromEntries(filledIn)).toEqual({
      "postgres-zd9k.PGHOST": "postgres-zd9k", "api-private.URL": "tcp://postgres-zd9k", "postgres-zd9k.PGPORT": "5432",
    });
  });

  it("rejects an alias shared by one service's display name and another's appName", () => {
    const scope = context({ services: [
      target(),
      target({ id: "second", name: "Another database", appName: "postgres" }),
    ] });
    expect(diagnostic("URL=${{Postgres.DATABASE_URL}}", scope)).toContain("Ambiguous service");
  });

  it("does not count matching name and appName aliases on one service twice", () => {
    const scope = context({ services: [target({ name: "postgres-zd9k" })] });
    expect(variableValues(resolveReferenceVariables("HOST=${{POSTGRES-ZD9K.PGHOST}}", scope)).HOST)
      .toBe("postgres-zd9k");
  });

  it("resolves native scopes and keeps the consumer's self values inside shared references", () => {
    const scope = context({
      project: "BASE=project-value\nURL=${{BASE}}/${{environment.PATH}}\n",
      environment: "PATH=environment-value\nlower.case-key=dotted-shared-value\n",
    });
    const source = [
      "BASE=service-value",
      "postgres.PGHOST=dotted-self-value",
      "URL=${{project.URL}}/${{BASE}}/${{postgres.PGHOST}}/${{environment.lower.case-key}}/${{Postgres.PGPORT}}",
    ].join("\n");
    expect(variableValues(resolveReferenceVariables(source, scope)).URL)
      .toBe("service-value/environment-value/service-value/dotted-self-value/dotted-shared-value/5432");
  });

  it("preserves native scope precedence and exact shared keys", () => {
    const scope = context({
      project: "KEY=shared-value",
      services: [target({ name: "project", variables: { KEY: "service-value" } })],
    });
    expect(resolveReferenceVariables("VALUE=${{project.KEY}}", scope))
      .toBe("VALUE=${{project.KEY}}");
    const message = diagnostic("VALUE=${{project.KEY }}", scope);
    expect(message).toContain('Unknown variable "project.KEY "');
    expect(message).toContain("Available variables: KEY");
  });

  it("preserves native self references verbatim for Dokploy's single-pass substitution", () => {
    const source = "A=${{B}}\nB=${{C}}\nC=value";
    expect(resolveReferenceVariables(source, context())).toBe(source);
  });

  it("keeps native references live beside materialized database assignments", () => {
    const scope = context({ project: "KEY=project-value", environment: "KEY=environment-value" });
    const source = [
      "BASE=service-value",
      "postgres.PGHOST=dotted-value",
      "PROJECT=${{project.KEY}}",
      "ENVIRONMENT=${{environment.KEY}}",
      "SELF=${{BASE}}",
      "DOTTED=${{postgres.PGHOST}}",
      "HOST=${{Postgres.PGHOST}}",
    ].join("\n");
    expect(resolveReferenceVariables(source, scope)).toBe(source.replace(
      "HOST=${{Postgres.PGHOST}}", "HOST=postgres-zd9k",
    ));
  });

  it("materializes database references reached through native shared and self references", () => {
    const scope = context({ project: "DB=${{Postgres.DATABASE_URL}}" });
    const source = "DATABASE_URL=${{project.DB}}\nCOPY=${{DATABASE_URL}}";
    const resolved = variableValues(resolveReferenceVariables(source, scope));
    expect(resolved.DATABASE_URL).toBe(target().variables.DATABASE_URL);
    expect(resolved.COPY).toBe(target().variables.DATABASE_URL);
  });

  it("leaves native vault references for Dokploy to resolve with its access controls", () => {
    const source = "TOKEN=${{vault.production.API_KEY}}\nHOST=${{postgres.PGHOST}}\n";
    expect(resolveReferenceVariables(source, context()))
      .toBe("TOKEN=${{vault.production.API_KEY}}\nHOST=postgres-zd9k\n");
  });

  it("recursively resolves another application's values and native self references", () => {
    const scope = context({ services: [target(), target({
      id: "api", name: "API", appName: "api-private", database: false,
      variables: { HOST: "${{Postgres.PGHOST}}", URL: "tcp://${{HOST}}:${{Postgres.PGPORT}}" },
    })] });
    expect(variableValues(resolveReferenceVariables("URL=${{API.URL}}", scope)).URL)
      .toBe("tcp://postgres-zd9k:5432");
  });

  it("does not confuse equal self-reference keys in different services with a cycle", () => {
    const scope = context({ services: [
      target({ id: "b", name: "B", appName: "b-private", database: false, variables: {
        Y: "${{X}}", X: "${{C.Y}}",
      } }),
      target({ id: "c", name: "C", appName: "c-private", database: false, variables: {
        Y: "${{X}}", X: "finished",
      } }),
    ] });
    expect(variableValues(resolveReferenceVariables("START=${{B.Y}}", scope)).START).toBe("finished");
  });

  it("allows a shared key to resolve in different consumer scopes within one chain", () => {
    const scope = context({
      project: "P=${{VALUE}}",
      services: [target({
        id: "api", name: "API", appName: "api-private", database: false,
        variables: { OUT: "${{project.P}}", VALUE: "finished" },
      })],
    });
    const resolved = variableValues(resolveReferenceVariables(
      "VALUE=${{API.OUT}}\nSTART=${{project.P}}", scope,
    ));
    expect(resolved.VALUE).toBe("finished");
    expect(resolved.START).toBe("finished");
  });

  it("ignores comments and overwritten declarations, retaining formatting and line endings", () => {
    const source = [
      "# ${{missing.COMMENT}}",
      "URL=${{missing.OVERWRITTEN}}",
      "",
      " export URL = '${{Postgres.PGHOST}}'  # ${{missing.COMMENT}}",
      "KEEP='unchanged # text'",
      "",
    ].join("\r\n");
    expect(resolveReferenceVariables(source, context())).toBe([
      "# ${{missing.COMMENT}}",
      "URL=${{missing.OVERWRITTEN}}",
      "",
      " export URL = postgres-zd9k  # ${{missing.COMMENT}}",
      "KEEP='unchanged # text'",
      "",
    ].join("\r\n"));
  });

  it.each(["", " leading and trailing ", "a#b", "a'b", 'a"b', "a`b", "line\nnext", "literal\\n"])(
    "round-trips a referenced literal database value %j through dotenv",
    (value) => {
      const scope = context({ services: [target({ variables: { PGPASSWORD: value } })] });
      const resolved = resolveReferenceVariables("PASSWORD=${{postgres.PGPASSWORD}} # retain\nNEXT=ok\n", scope);
      expect(variableValues(resolved)).toMatchObject({ PASSWORD: value, NEXT: "ok" });
      expect(resolved).toContain("# retain\nNEXT=ok\n");
    },
  );

  it("fails safely when a resolved value cannot round-trip through dotenv", () => {
    const scope = context({ services: [target({
      variables: { PGPASSWORD: `${secret} all '\"\`\nquotes # here` },
    })] });
    const message = diagnostic("PASSWORD=${{postgres.PGPASSWORD}}", scope);
    expect(message).toContain('Variable "PASSWORD" cannot be represented safely');
    expect(message).toContain("encoded connection URL");
  });

  it.each([
    "A=${{A}}",
    "A=${{B}}\nB=${{A}}",
  ])("preserves Dokploy's single pass for native self-reference cycles: %s", (source) => {
    expect(resolveReferenceVariables(source, context())).toBe(source);
  });

  it("rejects local cycles in an assignment that also expands database references", () => {
    expect(diagnostic("A=${{A}}-${{postgres.PGHOST}}")).toContain("reference cycle");
  });

  it("preserves native injected keys only for the consuming service", () => {
    const source = "NATIVE=${{POSTGRES_PASSWORD}}\nMIXED=${{POSTGRES_PASSWORD}}-${{postgres.PGHOST}}";
    const scope = context({ nativeSelfKeys: ["POSTGRES_PASSWORD"] });
    expect(variableValues(resolveReferenceVariables(source, scope))).toEqual({
      NATIVE: "${{POSTGRES_PASSWORD}}", MIXED: "${{POSTGRES_PASSWORD}}-postgres-zd9k",
    });
    expect(diagnostic("A=${{DOES_NOT_EXIST}}", scope)).toContain("Unknown variable");
    expect(diagnostic("A=${{API.KEY}}", context({
      nativeSelfKeys: ["POSTGRES_PASSWORD"],
      services: [target({ name: "API", database: false, variables: { KEY: "${{POSTGRES_PASSWORD}}" } })],
    }))).toContain("Unknown variable");
  });

  it("rejects cycles between services and shared scopes", () => {
    const scope = context({
      project: "A=${{environment.B}}",
      environment: "B=${{API.VALUE}}",
      services: [target({
        name: "API", appName: "api-private", database: false,
        variables: { VALUE: "${{project.A}}" },
      })],
    });
    expect(diagnostic("VALUE=${{project.A}}", scope)).toContain("reference cycle");
  });

  it("bounds recursion depth and total substitutions", () => {
    const source = Array.from({ length: 35 }, (_, i) => `V${i}=\${{V${i + 1}}}`).join("\n") + "\nV35=end";
    expect(diagnostic(source)).toContain("excessively nested");
    expect(diagnostic(`VALUE=${"${{postgres.PGHOST}}".repeat(1001)}`)).toContain("Too many variable references");
  });

  it("does not treat inherited properties as available variables", () => {
    const scope = context({ services: [target({ variables: { PGHOST: "private" } })] });
    expect(diagnostic("VALUE=${{postgres.constructor}}", scope))
      .toContain('Unknown variable "postgres-zd9k.constructor"');
    expect(diagnostic("VALUE=${{constructor}}", scope)).toContain('Unknown variable "service.constructor"');
  });

  it("blocks literal database credentials containing reference syntax without naming their contents", () => {
    const password = `${secret}-\${{credential-secret.reference-secret}}`;
    const scope = context({ services: [target({ variables: { PGPASSWORD: password } })] });
    const message = diagnostic("PASSWORD=${{Postgres.PGPASSWORD}}", scope);
    expect(message).toContain("database value contains reference syntax");
    expect(message).toContain("encoded connection URL");
    expect(message).not.toContain("credential-secret");
    expect(message).not.toContain("reference-secret");
  });

  it("accepts an encoded database URL when the underlying password contains reference syntax", () => {
    const password = `${secret}-\${{credential-secret.reference-secret}}`;
    const variables = buildDatabaseReferenceVariables({
      engine: "postgres", appName: "db-private", databaseUser: "app", databaseName: "app",
    }, password);
    const resolved = resolveReferenceVariables("URL=${{Postgres.DATABASE_URL}}", context({
      services: [target({ variables })],
    }));
    const url = new URL(variableValues(resolved).URL);
    expect(decodeURIComponent(url.password)).toBe(password);
    expect(resolved).not.toContain("${{");
  });
});
