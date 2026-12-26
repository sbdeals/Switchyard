import { describe, expect, it } from "vitest";
import { importMigration } from "./importer";
import { MigrationImportError } from "./import-source";
import { MAX_IMPORT_BYTES, providers, type MigrationInput } from "./import-types";
import { migrationSamples } from "./samples";

describe("migration inventory", () => {
  it.each(providers)("identifies the %s sample by content and by filename", (provider) => {
    const input = migrationSamples[provider];
    const plan = importMigration(input);
    expect(plan).toMatchObject({ version: 1, provider });
    expect(plan.services.length).toBeGreaterThan(0);
    expect(importMigration({ content: input.content })).toEqual(plan);
    expect(importMigration({ provider, content: input.content })).toEqual(plan);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
  });

  it("maps equivalent Railway JSON and TOML to the same service", () => {
    const json = importMigration({ filename: "railway.json", content: JSON.stringify({
      build: { builder: "RAILPACK", buildCommand: "npm run build" },
      deploy: { startCommand: "node server.js", healthcheckPath: "/ready", numReplicas: 3 },
      variables: { DATABASE_URL: "${{db.DATABASE_URL}}" },
    }) });
    const content = [
      "# settings",
      'build.builder = "RAILPACK"',
      "build.buildCommand = 'npm run build'",
      "[deploy] # canary",
      "startCommand = 'node server.js'",
      'healthcheckPath = "/ready"',
      "numReplicas = 3",
      "[variables]",
      'DATABASE_URL = "${{db.DATABASE_URL}}"',
    ].join("\r\n");
    expect(importMigration({ content, filename: "railway.toml" })).toEqual(json);
    expect(importMigration({ content })).toEqual(json);
    expect(json.services).toMatchObject([{
      builder: "railpack", buildCommand: "npm run build", startCommand: "node server.js",
      healthcheck: "/ready", replicas: 3,
    }]);
    expect(json.environment).toMatchObject([{ name: "DATABASE_URL", secret: true, reference: "db.DATABASE_URL" }]);
  });

  it("keeps per-service Railway variables distinct and flags private DNS", () => {
    const { services, environment, warnings } = importMigration(migrationSamples.railway);
    expect(services).toMatchObject([
      { name: "web", builder: "nixpacks", role: "web", ports: [3000] },
      { name: "worker", builder: "dockerfile", dockerfile: "Dockerfile", role: "worker" },
    ]);
    expect(environment.filter(({ name }) => name === "DATABASE_URL").map(({ service }) => service).sort())
      .toEqual(["web", "worker"]);
    expect(warnings.join(" ")).toMatch(/private/i);
  });

  it("retains Render health, scaling, scheduled work, persistent disks and database bindings", () => {
    const { services, environment, volumes } = importMigration(migrationSamples.render);
    expect(services).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "orders", healthcheck: "/healthz", role: "web", replicas: 2 }),
      expect.objectContaining({ name: "invoices", role: "worker", builder: "dockerfile" }),
      expect.objectContaining({ name: "digest", role: "cron", schedule: "0 8 * * *" }),
      expect.objectContaining({ name: "orders-db", role: "database" }),
    ]));
    expect(volumes).toContainEqual(expect.objectContaining({
      service: "invoices", mountPath: "/var/invoices", sizeGB: 10,
    }));
    expect(environment).toContainEqual(expect.objectContaining({
      service: "orders", name: "DATABASE_URL", reference: "orders-db.connectionString", secret: true,
    }));
    expect(environment).toContainEqual(expect.objectContaining({
      service: "orders", name: "SESSION_SECRET", required: true, secret: true, reference: null,
    }));
  });

  it("reads Render service bindings separately from literal values", () => {
    const { environment } = importMigration({ content: `services:
  - type: web
    name: app
    envVars:
      - key: BACKEND_HOST
        fromService: { name: backend, type: pserv, property: host }
      - key: LOG_LEVEL
        value: debug
` });
    expect(environment).toContainEqual(expect.objectContaining({ name: "BACKEND_HOST", reference: "backend.host" }));
    expect(environment).toContainEqual(expect.objectContaining({ name: "LOG_LEVEL", reference: null, secret: false }));
    expect(JSON.stringify(environment)).not.toContain("debug");
  });

  it("identifies Vercel platform dependencies and scheduled work", () => {
    const { services, environment, warnings } = importMigration(migrationSamples.vercel);
    expect(services).toContainEqual(expect.objectContaining({ role: "cron", schedule: "0 1 * * *" }));
    expect(environment).toContainEqual(expect.objectContaining({
      name: "BLOB_READ_WRITE_TOKEN", reference: "@blob-token", secret: true,
    }));
    for (const pattern of [/edge/i, /\bKV\b/i, /blob/i]) expect(warnings.join(" ")).toMatch(pattern);
  });

  it("maps Procfile processes without executing release tasks", () => {
    const { services, warnings } = importMigration(migrationSamples.heroku);
    expect(services).toContainEqual(expect.objectContaining({
      role: "web", builder: "buildpack", startCommand: "node server.js",
    }));
    expect(services).toContainEqual(expect.objectContaining({ role: "worker", startCommand: "node worker.js" }));
    expect(warnings.join(" ")).toMatch(/buildpack/i);
    expect(warnings.join(" ")).toMatch(/release/i);
  });

  it("maps Compose container ports, replicas, mount targets and required vs defaulted variables", () => {
    const { services, environment, volumes, warnings } = importMigration(migrationSamples.compose);
    expect(services).toContainEqual(expect.objectContaining({ name: "web", ports: [3000], healthcheck: "/healthz" }));
    expect(services).toContainEqual(expect.objectContaining({ name: "worker", replicas: 2 }));
    expect(services).toContainEqual(expect.objectContaining({ name: "db", role: "database" }));
    expect(volumes).toContainEqual(expect.objectContaining({
      kind: "named", name: "pgdata", mountPath: "/var/lib/postgresql/data",
    }));
    expect(volumes).toContainEqual(expect.objectContaining({ kind: "bind", name: null, mountPath: "/app/exports" }));
    expect(warnings.join(" ")).toMatch(/bind|host/i);
    expect(environment).toContainEqual({
      name: "DATABASE_URL", service: "web", secret: true, required: true, reference: "DATABASE_URL",
    });
    expect(environment).toContainEqual({
      name: "LOG_LEVEL", service: "web", secret: false, required: false, reference: "LOG_LEVEL",
    });
  });

  it("distinguishes host ports from short and long Compose target ports", () => {
    const plan = importMigration({ filename: "compose.yaml", content: `services:
  web:
    image: nginx
    ports: ["127.0.0.1:9010:80", { target: 443, published: "9443" }]
    volumes:
      - { type: volume, source: certs, target: /certs }
    environment:
      - LOG_LEVEL
      - SERVICE_TOKEN=\${TOKEN:?required}
` });
    expect(plan.services[0].ports).toEqual([80, 443]);
    expect(plan.volumes).toMatchObject([{ name: "certs", kind: "named", mountPath: "/certs" }]);
    expect(plan.environment).toContainEqual(expect.objectContaining({ name: "LOG_LEVEL" }));
    expect(plan.environment).toContainEqual(expect.objectContaining({
      name: "SERVICE_TOKEN", reference: "TOKEN", required: true, secret: true,
    }));
  });
});

describe("migration plan projection", () => {
  const secret = "sensitiveCanary489";
  const url = `postgres://admin:${secret}@db.invalid:5432/accounts`;
  const cases: MigrationInput[] = [
    {
      filename: "railway.json",
      content: JSON.stringify({
        build: { builder: "NIXPACKS", buildCommand: `npm run build -- --key=${secret}` },
        deploy: { startCommand: `node server.js && echo ${secret}`, preDeployCommand: `echo ${secret}` },
        variables: { DATABASE_URL: url, TITLE: secret, PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${secret}\n` },
        [secret]: secret,
      }),
    },
    {
      filename: "railway.toml",
      content: `deploy.startCommand = 'node app.js --password ${secret}'
variables.KEY = "${secret}"
variables.DATABASE_URL = "${url}"
# ${secret}`,
    },
    {
      filename: "render.yaml",
      content: `services:
  - type: web
    name: portal
    runtime: node
    startCommand: npm start
    envVars:
      - key: GENERIC_NAME
        value: ${url}
      - key: API_TOKEN
        value: |
          ${secret}
          ${secret}`,
    },
    {
      filename: "vercel.json",
      content: JSON.stringify({
        framework: "nextjs",
        env: { PASSWORD: secret, PUBLIC_LABEL: url },
        build: { env: { API_KEY: secret } },
        rewrites: [{ source: "/api", destination: `https://example.invalid/?token=${secret}` }],
      }),
    },
    {
      filename: "docker-compose.yml",
      content: `services:
  api:
    image: node:22
    command: ["node", "app.js", "--key", "${secret}"]
    environment:
      - DATABASE_URL=${url}
      - LABEL=\${APP_LABEL:-${secret}}
      - API_TOKEN=${secret}==
    labels:
      endpoint: ${url}
    volumes:
      - /home/${secret}/app:/data:ro
    healthcheck:
      test: ["CMD", "curl", "http://localhost:8080/health?token=${secret}"]`,
    },
    {
      filename: "Procfile",
      content: `web: TOKEN=${secret} node server.js\nworker: node worker.js --db ${url}\nrelease: echo ${secret}`,
    },
  ];

  it.each(cases)("drops raw literals, including those outside env values in $filename", (input) => {
    const plan = importMigration(input);
    expect(plan.services.length).toBeGreaterThan(0);
    expect(JSON.stringify(plan)).not.toContain(secret);
    for (const entry of plan.environment) {
      expect(Object.keys(entry).sort()).toEqual(["name", "reference", "required", "secret", "service"]);
    }
  });

  it("withholds custom probe paths and treats Render dollar-prefixed values as literals", () => {
    const plan = importMigration({ filename: "render.yaml", content: JSON.stringify({
      services: [{ type: "web", name: "app", healthCheckPath: "/internal/token/" + secret,
        envVars: [{ key: "PASSWORD", value: "$" + secret }] }],
    }) });
    expect(plan.services[0].healthcheck).toBeNull();
    expect(plan.environment[0].reference).toBeNull();
    expect(JSON.stringify(plan)).not.toContain(secret);
  });

  it("does not change a plan when a literal credential rotates", () => {
    const plan = (password: string) => importMigration({
      filename: "railway.json",
      content: JSON.stringify({ deploy: { startCommand: "npm start" }, variables: { DB_PASSWORD: password } }),
    });
    expect(plan(secret)).toEqual(plan("anotherSyntheticValue"));
    expect(plan(secret).environment).toMatchObject([{ name: "DB_PASSWORD", secret: true, reference: null }]);
  });

  it.each([
    { ["web-sk-" + secret]: { image: "node" } },
    { web: { build: { dockerfile: "Dockerfile.glpat-" + secret } } },
    { web: { image: "node", environment: { PASSWORD: secret }, volumes: ["/srv:/run/secrets/" + secret] } },
    { web: { image: "node", environment: { DATABASE_URL: url } }, ["worker-" + secret]: { image: "node" } },
  ])("rejects credentials embedded in otherwise valid service and storage metadata", (services) => {
    expect(() => importMigration({ content: JSON.stringify({ services }) })).toThrow(MigrationImportError);
  });

  it("retains ordinary variable names and unresolved ports as checklist entries", () => {
    const environment = { ASIA_REGION: "east", AWS_SECRET_ACCESS_KEY: secret, NPM_TOKEN: secret, PORT: "$APP_PORT" };
    const content = JSON.stringify({ services: { web: { image: "node", environment } } });
    const plan = importMigration({ content });
    expect(plan.environment.map((item) => item.name)).toEqual(Object.keys(environment));
    expect(plan.services[0].ports).toEqual([]);
    expect(JSON.stringify(plan)).not.toContain(secret);
  });

  it("discards unsafe commands as a whole, including shell operators after an allowed recipe", () => {
    for (const command of [`npm start; echo ${secret}`, `node app.js $(echo ${secret})`, `npm run ${secret}`]) {
      const result = importMigration({ filename: "Procfile", content: `web: ${command}` });
      expect(result.services[0].startCommand).toBeNull();
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it.each([
    ["railway.json", `{"deploy":{"startCommand":"${secret}",invalid}}`],
    ["railway.toml", `deploy.startCommand = "${secret}`],
    ["render.yaml", `services: [${secret}`],
    ["docker-compose.yml", `services:\n  web: {image: ${secret}`],
    ["vercel.json", `{"env": {"PASSWORD": "${secret}"}`],
    ["Procfile", `web: npm start\n${secret}`],
  ])("does not forward parser errors, marks or source excerpts from %s", (filename, content) => {
    let failure: unknown;
    try {
      importMigration({ filename, content });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(MigrationImportError);
    expect(String(failure)).not.toContain(secret);
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect((failure as Error).cause).toBeUndefined();
  });
});

describe("untrusted configuration", () => {
  it.each(["99 99 99 99 99", "60 * * * *", "0 24 * * *", "0 0 0 * *", "0 0 * 13 *",
    "0 0 * * 8", "0 0 * * 4-1", "*/0 * * * *", "0 0 * * 1,,2"])("rejects invalid cron %s", (schedule) => {
    const content = JSON.stringify({ crons: [{ path: "/jobs", schedule }] });
    expect(() => importMigration({ content })).toThrow(MigrationImportError);
  });

  it("supports numeric ranges, lists and steps in five-field cron schedules", () => {
    const schedule = "*/15 9-17 * 1,6 1-5";
    const content = JSON.stringify({ deploy: { cronSchedule: schedule } });
    expect(importMigration({ content }).services[0]).toMatchObject({ role: "cron", schedule });
  });

  it.each(["-1", "1.5", "65536", "8080/tcp", "invalid", false])("rejects literal PORT %j", (PORT) => {
    const content = JSON.stringify({ variables: { PORT } });
    expect(() => importMigration({ content })).toThrow(MigrationImportError);
  });

  it("processes repeated dotted keys under nested TOML headers", () => {
    const entries = Array.from({ length: 200 }, (_, index) => "env.KEY_" + index + ' = "unused"');
    const content = ['[services.web]', "deploy.numReplicas = 2", ...entries].join("\n");
    expect(importMigration({ content }).environment).toHaveLength(entries.length);
  });

  it.each([
    ["unknown content", "title: hello"],
    ["scalar alias", "x: &p secret\nservices:\n  - type: web\n    name: *p"],
    ["credential alias", "services:\n  web:\n    image: app\n    environment: {API_KEY: &token private}\n    volumes: [{type: volume, source: *token, target: /data}]"],
    ["long TOML key", "[" + "x".repeat(257) + "]\nkey=1\n[deploy]\nnumReplicas=1"],
    ["invalid Procfile separator", "web:" + " ".repeat(16384) + "\u2028node server.js"],
    ["nested Compose credentials", "services: {web: {image: nginx, environment: {PASSWORD: {fromService: {name: private, property: host}}}}}"],
    ["large PORT", "services: {web: {image: app, environment: {PORT: 100000}}}"],
    ["empty YAML", "---"],
    ["empty Compose", "services: {}"],
    ["empty Render", "services: []"],
    ["duplicate processes", "web: npm start\nweb: npm start"],
    ["duplicate tables", "[deploy]\nstartCommand='npm start'\n[deploy]"],
    ["conflicting YAML keys", "services:\n  web: {}\n  web: {}"],
    ["YAML tags", "services: !!js/function 'function() {}'"],
    ["cyclic YAML", "services: &x {web: *x}"],
    ["alias graph", "x: &x [1]\ny: &y [*x,*x]\nservices: {web: {labels: *y}}"],
    ["merge keys", "services: {web: {<<: {image: app}}}"],
    ["prototype in YAML", "services: {web: {__proto__: {polluted: true}}}"],
    ["prototype in TOML", "[deploy]\nstartCommand='npm start'\nconstructor.prototype.polluted=true"],
    ["prototype in JSON", '{"deploy":{},"__proto__":{"polluted":true}}'],
    ["deep JSON", `{"deploy":{},"nested":${"[".repeat(30)}1${"]".repeat(30)}}`],
    ["deep YAML", `services: {web: {labels: ${"[".repeat(30)}1${"]".repeat(30)}}}`],
    ["NUL in JSON string", '{"deploy":{"startCommand":"npm start\\u0000"}}'],
    ["NUL in input", "web: npm start\0"],
  ])("rejects %s", (_, content) => {
    expect(() => importMigration({ content })).toThrow(MigrationImportError);
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it.each(["../Procfile", "folder/Procfile", "C:\\Procfile", "/Procfile", "Procfile\n", "https://host/Procfile"])(
    "rejects filenames outside the basename format (%j)", (filename) => {
      expect(() => importMigration({ filename, content: "web: npm start" })).toThrow(MigrationImportError);
    },
  );

  it("does not silently reinterpret a known filename using a conflicting provider", () => {
    expect(() => importMigration({ ...migrationSamples.render, provider: "compose" })).toThrow(MigrationImportError);
  });

  it("enforces the limit in UTF-8 bytes, including ignored comments", () => {
    const content = "web: npm start\n#".padEnd(MAX_IMPORT_BYTES, "x");
    expect(importMigration({ content }).provider).toBe("heroku");
    expect(() => importMigration({ content: content.slice(0, -1) + "é" })).toThrow(MigrationImportError);
  });

  it("bounds inventories independently of source size", () => {
    const services = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`svc${i}`, { image: "node" }]));
    const env = Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`NAME_${i}`, ""]));
    const volumes = Array.from({ length: 257 }, (_, i) => `v${i}:/data${i}`);
    for (const input of [{ services }, { env }, { services: { web: { image: "node", volumes } } }]) {
      expect(() => importMigration({ content: JSON.stringify(input) })).toThrow(MigrationImportError);
    }
  });
});
