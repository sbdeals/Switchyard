import { describe, expect, it } from "vitest";
import { environmentLogSecrets } from "./log-secret-policy";
import { parseAnsi } from "./ansi";
import type { Service } from "./dokploy";
import { redactDeploymentLog } from "./deployment-log-redaction";
import { rememberFilledInVariables, serviceLogSecrets } from "./deployment-log-secrets";

describe("deployment log redaction", () => {
  it("keeps inert colors but strips terminal titles, hyperlinks, cursor controls and NUL", () => {
    const value = redactDeploymentLog("\u001b]0;secret title\u0007\u001b[31mfailed\u001b[0m\u001b[2J\u0000\u001b]8;;https://hidden.test/secret\u001b\\visible\u001b]8;;\u001b\\");
    expect(value).not.toContain("secret");
    expect(value).not.toContain("2J");
    expect(value).not.toContain("\u0000");
    expect(parseAnsi(value).text).toBe("failedvisible");
    expect(parseAnsi(value).spans[0].style.color).toBe("rgb(248, 113, 113)");
  });

  it("redacts full visible credentials despite embedded ANSI and removes JSON and PEM secrets", () => {
    expect(redactDeploymentLog("secret-\u001b[32mvalue\u001b[0m", ["secret-value"])).toBe("***");
    expect(redactDeploymentLog("TOK\u001b[32mEN=private\u001b[0m")).toBe("TOKEN=***");
    expect(redactDeploymentLog('{"api_key":"private","nested":{"password":"hidden"}}')).toBe('{"api_key":"***","nested":{"password":"***"}}');
    expect(redactDeploymentLog("-----BEGIN PRIVATE KEY-----\nkey bytes\n-----END PRIVATE KEY-----")).toBe("***");
    expect(redactDeploymentLog("truncated private bytes\n-----END PRIVATE KEY-----\nBuild complete")).toBe("***\nBuild complete");
    expect(redactDeploymentLog("https://user:password@localhost/path?token=private")).toBe("https://localhost/path?token=***");
  });

  it("collects server env and URL credentials including multiline fragments", () => {
    const service = {
      kind: "application", env: 'TOKEN=fixture-token\nPRIVATE_CERT="first-line\\nsecond-line"',
      gitUrl: "https://git-user:git-password@localhost/repo", webhookUrl: "https://localhost/api/deploy/webhook-secret",
    } as Service;
    expect(serviceLogSecrets(service)).toEqual(expect.arrayContaining([
      "fixture-token", "first-line\nsecond-line", "first-line", "second-line", "git-user", "git-password", "webhook-secret",
    ]));
  });

  it("masks generated values with custom variable names, database credentials and short API keys", () => {
    const generated = "1234567890abcdef".repeat(2);
    const service = rememberFilledInVariables({ kind: "database" } as Service, {
      env: `CUSTOM=part-${generated}-end\nDOKPLOY_API_KEY=0123`, databasePassword: "xyz", databaseRootPassword: "abc",
    });
    expect(redactDeploymentLog(`${generated} 0123 xyz abc`, serviceLogSecrets(service))).toBe("*** *** *** ***");
    expect(environmentLogSecrets([`ALIAS=${generated}`, "SWITCHYARD_BLUEPRINT_LLM_API_KEY=xyz"])).toEqual([generated, "xyz"]);
  });

  it("removes sealed AI references and encoded source metadata from diagnostic output", () => {
    const line = "saved ${{switchyard-ai-key:sealed_value-123}}\n# switchyard:reference-source:v1:encoded-source";
    expect(redactDeploymentLog(line)).toBe("saved ***\n***");
  });

  it("collects shared variables, build arguments and build secrets", () => {
    const service = rememberFilledInVariables({ kind: "application", env: "PORT=3000" } as Service, {
      env: "MAIL_PASSWORD=${{environment.SMTP}}\nSTRIPE=${{project.STRIPE_KEY}}\nDB=postgres://app:${{project.WORD}}@db/app\nREGION=${{project.REGION}}\nMISSING_KEY=${{project.MISSING}}",
      buildArgs: "NPM_TOKEN=argument-secret\nCOLOR=turquoise",
      buildSecrets: "ANY_NAME=build-secret",
      environment: { env: "SMTP=shared-mail-secret", project: { env: "STRIPE_KEY=shared-stripe-secret\nWORD=shared-db-secret\nREGION=frankfurt" } },
    });
    expect(serviceLogSecrets(service).sort()).toEqual([
      "${{project.MISSING}}", "argument-secret", "build-secret", "shared-db-secret", "shared-mail-secret", "shared-stripe-secret",
    ]);
  });

  it("masks explicit build secrets even when short, numeric, common or split across lines", () => {
    const service = rememberFilledInVariables({ kind: "application" } as Service, {
      env: "PASSWORD_MIN_LENGTH=8", buildArgs: "TOKEN_LOGIN=true",
      buildSecrets: 'MOUNT=xy\nCODE=${{project.PIN}}\nFILE="abc\\n7"\nMODE=node\nEMPTY=',
      environment: { project: { env: "PIN=01234567" } },
    });
    const secrets = serviceLogSecrets(service);
    expect(secrets).not.toContain("");
    expect(redactDeploymentLog("xy 01234567 node 8 true", secrets)).toBe("*** *** *** 8 true");
    expect(redactDeploymentLog("abc", secrets)).toBe("***");
    expect(redactDeploymentLog("7", secrets)).toBe("***");
  });

  it("redacts JSON structure before known secret values can disguise its field names", () => {
    const result = redactDeploymentLog('{"password":"unknown-private-value","access_token":"other-private-value"}', ["password", "token"]);
    expect(result).not.toContain("unknown-private-value");
    expect(result).not.toContain("other-private-value");
  });

  it("collects inline compose variables, build args and secret content", () => {
    const service = {
      kind: "compose", env: null,
      composeFile: "services:\n  app:\n    environment:\n      TOKEN: compose-token\n    build:\n      args: [BUILD_KEY=build-secret]\nsecrets:\n  private:\n    content: top-level-secret\n",
    } as Service;
    expect(serviceLogSecrets(service)).toEqual(expect.arrayContaining(["compose-token", "build-secret", "top-level-secret"]));
  });

  it.each([false, true])("includes ordinary and short inline values for graph redaction (malformed: %s)", (malformed) => {
    const service = {
      kind: "compose", env: null,
      composeFile: "services:\n  app:\n    environment:\n      PIN: 42\n      MODE: ordinary-value\n"
        + "    build:\n      args: [LABEL=tag-value]\nsecrets:\n  file:\n    content: |\n      private-line\n"
        + (malformed ? "invalid: [\n" : ""),
    } as Service;
    expect(serviceLogSecrets(service, "context-graph")).toEqual(expect.arrayContaining([
      "42", "ordinary-value", "tag-value", expect.stringContaining("private-line"),
    ]));
  });

  it.each([
    ["services:\n  app:\n    environment:\n      - PASSWORD=first-private\n      - PRIVATE_NOTE=\"private phrase\"\n    broken: [\n", ["first-private", "private phrase"]],
    ["services:\n  app:\n    environment: { PASSWORD: flow-private, PRIVATE_NOTE: 'second private'\n", ["flow-private", "second private"]],
    ['services:\n  app:\n    environment:\n      PASSWORD: "\\u0073entinel escaped\n', ["sentinel escaped", "sentinel"]],
  ])("keeps failed Compose diagnostics safe when YAML cannot be parsed", (composeFile, secrets) => {
    const service = { kind: "compose", env: null, composeFile } as Service;
    const collected = serviceLogSecrets(service);
    const result = redactDeploymentLog(`Cannot parse YAML at line 7: ${secrets.join(" / ")}`, collected);
    expect(result).toContain("Cannot parse YAML at line 7:");
    for (const secret of secrets) expect(result).not.toContain(secret);
  });

  it.each(["LABEL", "API_KEY"])("reads a very long value in a Compose file that cannot be parsed without delay (%s)", (name) => {
    const value = "0123456789abcdef".repeat(16 * 1024);
    const composeFile = `services:\n  app:\n    environment:\n      ${name}: ${value}\n      URL: https://user:compose-password@host/path\nbroken: [\n`;
    const started = performance.now();
    const secrets = serviceLogSecrets({ kind: "compose", env: null, composeFile } as Service);
    // A few milliseconds on a quiet machine; the limit is for slow ones.
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(secrets).toEqual(name === "API_KEY" ? ["compose-password", value].reverse() : ["compose-password"]);
  });

  it("reads a very long string without its last quote in such a file without delay", () => {
    const composeFile = `services:\n  app:\n    environment:\n      API_KEY: "${'\\"'.repeat(128 * 1024)}\n      PASSWORD: \\"after a quote"\nbroken: [\n`;
    const started = performance.now();
    const secrets = serviceLogSecrets({ kind: "compose", env: null, composeFile } as Service);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(secrets).toContain("after a quote");
  });
});
