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
    for (const value of ["short", "123456", "1.23456", "123456.", "-.123456", "123456e7", "+1.5e-10", "production", "development", "default", "localhost", "password", "secret"]) expect(isLogSecretValue(value)).toBe(false);
    expect(environmentLogSecrets([...ordinaryEnv, "PASSWORD=short", "API_KEY=123456", "TOKEN=default", "UNKNOWN=not-a-secret-name"])).toEqual([]);
    expect(entryLogSecrets([["TOKEN", "opaque:credential"], ["API_KEY", "real-key-value"]])).toEqual(["opaque:credential", "real-key-value"]);
  });

  it("tells without delay whether a very long part of a webhook address consists of words", () => {
    const words = "Order-Created-2024-".repeat(16 * 1024);
    const started = performance.now();
    expect(environmentLogSecrets([`HOOK=https://localhost/hooks/${words}End`])).toEqual([]);
    expect(environmentLogSecrets([`HOOK=https://localhost/hooks/${words}x9y`])).toEqual([`${words}x9y`]);
    // A few milliseconds on a quiet machine; the limit is for slow ones.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("tells without delay whether a very long value is a number", () => {
    const digits = "1".repeat(256 * 1024);
    const started = performance.now();
    for (const number of [digits, `${digits}.${digits}`, `${digits}e${digits}`]) {
      expect(isLogSecretValue(number)).toBe(false);
      expect(isLogSecretValue(`${number}x`)).toBe(true);
    }
    // A few milliseconds on a quiet machine; the limit is for slow ones.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each([
    "PGPASSWORD", "DB_PASS", "DB_PASSWD", "MYSQL_PWD", "SMTP_PASS", "RABBITMQ_DEFAULT_PASS", "GITEA__mailer__PASSWD", "smtpPass", "PASSWORD2",
    "SSH_PASSPHRASE", "JWT", "SERVICE_JWT", "GITHUB_PAT", "GH_PAT", "AUTHTOKEN", "CLIENTSECRET", "APIKEY", "apikey", "SECRETKEY", "ENCRYPTIONKEY",
    "WORDPRESS_NONCE_SALT", "DBPASS", "MYSQL_ROOTPASS", "userPass", "USERPASS", "ADMINPASS2", "PASSCODE", "OTP_SEED", "WALLET_MNEMONIC", "SMTP_CREDS",
  ])("hides the value of the common secret name %s", (name) => {
    expect(environmentLogSecrets([`${name}=example-value`])).toEqual(["example-value"]);
  });

  it.each([
    "PWD=/usr/src/app", "OLDPWD=/usr/src/app", "PATH=/usr/local/bin:/usr/bin", "PATTERN=release-*", "PASS_THROUGH=everything", "BYPASS_CACHE=sometimes",
    "COMPASS_THEME=midnight", "PASSENGER_APP_ENV=production-eu", "PASSWORDLESS=magic-link", "JWT_ISSUER=example-issuer", "JWT_AUDIENCE=example-clients",
    "USE_JWT=true", "SALT_ROUNDS=12", "SECRETARY=Ada Lovelace", "TOKENIZER=bpe-large", "HOTKEY=ctrl-shift-p", "PROXY_PASS=http://backend:3000",
    "WEBHOOK_PATH=/hooks/incoming", "WEBHOOK_URL=https://localhost/api/webhooks/incoming-deployments",
    "REPOSITORY=https://localhost/example/Webhook-Relay-Service-2024.git",
    "BYPASS=sometimes", "COMPASS=midnight", "SEED_FILE=./prisma/demo.json", "MNEMONIC_LANGUAGE=english", "CREDS_STORE=desktop",
    "NOTIFY_URL=https://example.com/webhooks/stripe-2024-payments", "NOTIFY_URL=https://example.com/hooks/Order-Created-Event-V2",
    "NOTIFY_URL=https://example.com/hooks/payment-succeeded-v2", "MENU_URL=https://www.hookahlounge.example/Menu-Winter-2024-Edition",
    "REPOSITORY=https://git.example.com/hooks/My-Long-Repository-2024.git",
  ])("keeps the ordinary setting %s", (assignment) => {
    expect(environmentLogSecrets([assignment])).toEqual([]);
  });

  it.each([
    ["mongodb://root:several-hosts@one:27017,two:27017,three:27017/app?replicaSet=rs0", "several-hosts"],
    ["postgres://app:hash#inside@database:5432/app", "hash#inside"],
    ["postgres://app:question?inside@database:5432/app", "question?inside"],
    ["postgres://app:slash/inside+more=@database:5432/app", "slash/inside+more="],
    ["postgres://app:no-host-name@/app?host=/var/run/postgresql", "no-host-name"],
  ])("finds the password in a database address that is not a valid URL (%s)", (address, password) => {
    expect(environmentLogSecrets([`DATABASE_URL=${address}`])).toEqual([password]);
  });

  it.each([
    ["https://hooks.slack.com/services/T01234567/B01234567/NotARealWebhook0", "https://hooks.slack.com/services/T01234567/B01234567/***"],
    ["https://discord.com/api/webhooks/123456789012345678/aBcDeFgHiJkLmNoPqRsTuVwXyZ-0123456789_", "https://discord.com/api/webhooks/123456789012345678/***"],
    ["https://localhost/hooks/abcdefgh1jklmnopqrstuvwxyz", "https://localhost/hooks/***"],
    ["https://localhost/webhook/6f1b3a2e-90ab-4c1d-8e2f-1234567890ab", "https://localhost/webhook/***"],
    ["https://localhost/hooks/orders-2024/whk_5f3K9vQ2mZxT8bLr", "https://localhost/hooks/orders-2024/***"],
  ])("hides the random part of a webhook address (%s)", (address, expected) => {
    expect(redactDeploymentLog(`POST ${address} 200`, environmentLogSecrets([`SLACK_WEBHOOK=${address}`]))).toBe(`POST ${expected} 200`);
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
