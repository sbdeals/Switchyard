import { describe, expect, it } from "vitest";
import type { Service } from "./dokploy";
import { environmentLogSecrets, entryLogSecrets, isLogSecretValue, isSecretLogKey } from "./log-secret-policy";
import { serviceLogSecrets } from "./deployment-log-secrets";
import { redactDeploymentLog } from "./deployment-log-redaction";
import { redactDeploymentRuntimeLines } from "./deployment-runtime-redaction";
import { parseAccessLogLine } from "./access-logs";

const ordinaryEnv = ["NODE_ENV=production", "PORT=8080", "APP_NAME=node-express", "NPM_PACKAGE_VERSION=1.0.0", "RUNTIME=node", "START_COMMAND=node server.js", "AUTH_MODE=production"];
const ordinaryLines = [
  "npm warn config production Use `--omit=dev` instead.",
  "> node-express@1.0.0 start",
  "> node server.js",
  "Listening on 8080",
];

describe("literal log secret policy", () => {
  it("requires a secret-like key and a meaningful nonnumeric, uncommon value", () => {
    for (const key of ["PASSWORD", "APP_SECRET", "ACCESS_TOKEN", "API_KEY", "apiKey", "APIKey", "PRIVATE_CERT", "CREDENTIAL", "AUTHORIZATION", "authentication", "sharedCredentials"]) expect(isSecretLogKey(key)).toBe(true);
    for (const key of ["AUTHOR", "AUTHOR_NAME", "KEYBOARD", "MONKEY", "authorName", "keyboardLayout"]) expect(isSecretLogKey(key)).toBe(false);
    for (const value of ["short", "123456", "1.23456", "123456e7", "production", "development", "default", "localhost", "password", "secret"]) expect(isLogSecretValue(value)).toBe(false);
    expect(environmentLogSecrets([...ordinaryEnv, "PASSWORD=short", "API_KEY=123456", "TOKEN=default", "UNKNOWN=not-a-secret-name"])).toEqual([]);
    expect(entryLogSecrets([["TOKEN", "opaque:credential"], ["API_KEY", "real-key-value"]])).toEqual(["opaque:credential", "real-key-value"]);
  });

  it("does not mask ordinary author or application values whose key contains a secret-like substring", () => {
    const env = ["AUTHOR=AdaLovelace", "authorName=GraceHopper", "KEYBOARD=mechanical-keyboard", "MONKEY=example-application"];
    const secrets = environmentLogSecrets(env);
    expect(secrets).toEqual([]);
    const text = "AdaLovelace GraceHopper mechanical-keyboard example-application";
    expect(redactDeploymentLog(text, secrets)).toBe(text);
  });

  it("preserves the exact npm/startup lines in build and deployment logs", () => {
    const service = { kind: "application", env: ordinaryEnv.join("\n") } as Service;
    const secrets = serviceLogSecrets(service);
    expect(secrets).toEqual([]);
    expect(environmentLogSecrets(ordinaryEnv)).toEqual([]);
    expect(redactDeploymentLog(ordinaryLines.join("\n"), secrets)).toBe(ordinaryLines.join("\n"));
    const runtime = redactDeploymentRuntimeLines(ordinaryLines.map((text, ts) => ({ text, ts })), secrets);
    expect(runtime.map((line) => line.text)).toEqual(ordinaryLines);
  });

  it("extracts URL credentials from ordinary URL keys without masking common usernames or public URL parts", () => {
    const secrets = environmentLogSecrets([
      "DATABASE_URL=postgres://postgres:p%40ssword-secret@database:5432/app",
      "REDIS_URL=redis://default:redis-credential@cache:6379/0",
      "API_URL=https://localhost/path?api_key=query-secret&region=production",
      "AUTH_URL=https://production:123456@localhost",
    ]);
    expect(secrets).toEqual(["p@ssword-secret", "p%40ssword-secret", "redis-credential", "query-secret"]);
    expect(redactDeploymentLog("production default postgres localhost p@ssword-secret redis-credential query-secret", secrets))
      .toBe("production default postgres localhost *** *** ***");
  });

  it("keeps structural redaction of short credentials independent of the literal-value policy", () => {
    const secrets = environmentLogSecrets(["TOKEN=short", "PASSWORD=1234"]);
    expect(secrets).toEqual([]);
    expect(redactDeploymentLog("TOKEN=short\nAuthorization: Bearer tiny\nhttps://user:1234@localhost", secrets))
      .toBe("TOKEN=***\nAuthorization: ***\nhttps://localhost");
  });

  it.each([false, true])("applies the policy to Compose configuration, including malformed YAML: %s", (malformed) => {
    const composeFile = `services:\n  app:\n    environment:\n      NODE_ENV: production\n      PORT: 8080\n      START_COMMAND: node server.js\n      API_KEY: compose-credential\n      DATABASE_URL: postgres://postgres:compose-db-secret@database/app\n    build:\n      args: [APP_NAME=node-express, BUILD_TOKEN=build-credential]\n${malformed ? "broken: [\n" : ""}`;
    const secrets = serviceLogSecrets({ kind: "compose", env: null, composeFile } as Service);
    for (const value of ["production", "8080", "node server.js", "node-express"]) expect(secrets).not.toContain(value);
    expect(secrets).toEqual(expect.arrayContaining(["compose-credential", "compose-db-secret", "build-credential"]));
    expect(redactDeploymentLog(ordinaryLines.join("\n"), secrets)).toBe(ordinaryLines.join("\n"));
  });

  it("preserves public HTTP path segments while masking actual credentials", () => {
    const service = { kind: "application", env: [...ordinaryEnv, "API_TOKEN=network-secret"].join("\n") } as Service;
    const entry = parseAccessLogLine(JSON.stringify({
      StartUTC: "2026-01-01T00:00:00Z", RequestMethod: "GET", RequestPath: "/production/node-express/8080/network-secret",
      DownstreamStatus: 200,
    }), serviceLogSecrets(service))?.entry;
    expect(entry?.path).toBe("/production/node-express/8080/***");
  });
});
