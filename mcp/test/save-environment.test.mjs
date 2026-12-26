import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

async function mockApplication(t, current, status = 200) {
  const prevEmail = process.env.DOKPLOY_EMAIL;
  const prevPassword = process.env.DOKPLOY_PASSWORD;
  process.env.DOKPLOY_EMAIL = "test@example.com";
  process.env.DOKPLOY_PASSWORD = "test-password";
  let client;
  try {
    client = await import(`../dist/dokploy.js?test=${encodeURIComponent(t.name)}`);
  } finally {
    if (prevEmail === undefined) delete process.env.DOKPLOY_EMAIL;
    else process.env.DOKPLOY_EMAIL = prevEmail;
    if (prevPassword === undefined) delete process.env.DOKPLOY_PASSWORD;
    else process.env.DOKPLOY_PASSWORD = prevPassword;
  }

  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/api/auth/sign-in/email") {
      return new Response("{}", { headers: { "set-cookie": "session=test" } });
    }
    requests.push({
      path: pathname + search,
      method: init.method,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    if (pathname === "/api/application.one") return Response.json(current, { status });
    assert.equal(pathname, "/api/application.saveEnvironment");
    return new Response("{}");
  });
  return { save: client.saveApplicationEnvironment, requests };
}

const existing = {
  buildArgs: "NODE_ENV=production\nPUBLIC_URL=https://example.com",
  buildSecrets: "NPM_TOKEN=existing-token",
  createEnvFile: true,
};

for (const { name, current, settings, expected } of [
  { name: "preserves existing build settings", current: existing, expected: existing },
  {
    name: "applies explicit build edits and preserves omitted settings",
    current: existing,
    settings: { buildArgs: "NODE_ENV=development", buildSecrets: "NPM_TOKEN=new-token" },
    expected: {
      buildArgs: "NODE_ENV=development",
      buildSecrets: "NPM_TOKEN=new-token",
      createEnvFile: true,
    },
  },
  {
    name: "allows explicitly clearing build settings",
    current: existing,
    settings: { buildArgs: "", buildSecrets: "", createEnvFile: false },
    expected: { buildArgs: "", buildSecrets: "", createEnvFile: false },
  },
  {
    name: "normalizes unset build settings for the required save input",
    current: { buildArgs: null, buildSecrets: null, createEnvFile: null },
    expected: { buildArgs: "", buildSecrets: "", createEnvFile: false },
  },
]) {
  test(`saving runtime env ${name}`, async (t) => {
    const { save, requests } = await mockApplication(t, current);
    await save("app-1", "RUNTIME_KEY=new-value", settings);
    assert.deepEqual(requests, [
      { path: "/api/application.one?applicationId=app-1", method: "GET", body: undefined },
      {
        path: "/api/application.saveEnvironment",
        method: "POST",
        body: { applicationId: "app-1", env: "RUNTIME_KEY=new-value", ...expected },
      },
    ]);
  });
}

test("saving runtime env does not write if current build settings cannot be read", async (t) => {
  const { save, requests } = await mockApplication(t, { error: "unavailable" }, 500);
  await assert.rejects(save("app-1", "RUNTIME_KEY=new-value"), /application\.one.*failed \(500\)/);
  assert.deepEqual(requests, [
    { path: "/api/application.one?applicationId=app-1", method: "GET", body: undefined },
  ]);
});

// Match the dashboard's v1 comment for a linked URL and a literal password.
const digest = (text) => createHash("sha256").update(text).digest("hex");
const source = "URL=${{db.URL}}\nPASSWORD=deleted-literal-secret";
const runtime = "URL=a\nPASSWORD=deleted-literal-secret";
const content = { source, sha256: digest(runtime), values: { URL: digest("a") }, appNames: { db: "db-1" } };
const encoded = Buffer.from(JSON.stringify({ ...content, check: digest(JSON.stringify(content)) })).toString("base64url");
const links = `# switchyard:reference-source:v1:${encoded}`;
const previous = `${runtime}\n${links}\n`;
const port = "PORT=8080 # Switchyard-provided PORT (managed:8080)";
for (const { name, database, current, env, expected, error, note = /^Env replaced\. / } of [
  { name: "drops encoded source containing a deleted credential", current: previous, env: "URL=a\nNEW=1\n", expected: "URL=a\nNEW=1\n" },
  { name: "removes stale metadata copied from a raw read", current: previous, env: previous.replace("PASSWORD=deleted-literal-secret\n", ""), expected: "URL=a\n" },
  { name: "strips repeated and indented source comments on database replace", database: true, current: previous,
    env: `  ${links}\r\n# keep\r\nPASSWORD=new\r\n${links}`, expected: "# keep\r\nPASSWORD=new\r\n" },
  { name: "can remove everything", current: `URL=a\n${links}\n`, env: "", expected: "" },
  { name: "leaves other text alone", current: "URL=a\n# note", env: "URL=b", expected: "URL=b" },
  { name: "keeps the port that the app got from Switchyard", current: `A=1\n${port}\n`, env: "A=2", expected: `${port}\nA=2`, note: /except for PORT=8080/ },
  { name: "keeps that port when everything else is removed", current: port, env: "", expected: `${port}\n`, note: /except for PORT=8080/ },
  { name: "accepts a link to that port", current: port, env: "URL=http://localhost:${{PORT}}", expected: `${port}\nURL=http://localhost:\${{PORT}}`, note: /except for PORT=8080/ },
  { name: "refuses a link to a port that isn't kept", current: "PORT=8080", env: "URL=http://localhost:${{PORT}}", error: "Error: The service has no variable for ${{PORT}}, so nothing was saved. Check the name." },
  { name: "takes a new port", current: port, env: "PORT=80", expected: "PORT=80" },
  { name: "can remove a port that somebody has set", current: "PORT=8080", env: "A=2", expected: "A=2" },
  {
    name: "accepts names that Dokploy fills in", current: "", expected: "A=${{project.KEY}} ${{B}}\nB=1\n# ${{Postgres.DATABASE_URL}}\nx.y=2\nC=${{x.y}}",
    env: "A=${{project.KEY}} ${{B}}\nB=1\n# ${{Postgres.DATABASE_URL}}\nx.y=2\nC=${{x.y}}",
  },
  { name: "accepts the names that Dokploy adds to a database", database: true, current: "", env: "A=${{POSTGRES_PASSWORD}}", expected: "A=${{POSTGRES_PASSWORD}}" },
  {
    name: "refuses the same name in an app", current: "", env: "A=${{POSTGRES_PASSWORD}}",
    error: "Error: The service has no variable for ${{POSTGRES_PASSWORD}}, so nothing was saved. Check the name.",
  },
  {
    name: "refuses a link that only the dashboard can fill in", current: "URL=a", env: "A=1\nURL=${{Postgres.DATABASE_URL}}",
    error: "Error: ${{Postgres.DATABASE_URL}} is a link to another service. Only the dashboard can fill it in, so nothing was saved. Set it in the service's Variables tab, or use the value itself.",
  },
  {
    name: "refuses a name that the service doesn't have", current: "MODE=1", env: "MY_MODE=1\n# MODE=1\nA=${{MY_MODE}} ${{MODE}}",
    error: "Error: The service has no variable for ${{MODE}}, so nothing was saved. Check the name.",
  },
  {
    name: "refuses a name with spaces around it", current: "", env: "  export MODE = 1\nA=${{ MODE }}",
    error: "Error: Write ${{ MODE }} without spaces: ${{MODE}}. Nothing was saved.",
  },
  {
    name: "refuses a shared name with a space after it", current: "", env: "A=${{project.KEY}}${{project.KEY }}",
    error: "Error: Write ${{project.KEY }} without spaces: ${{project.KEY}}. Nothing was saved.",
  },
]) {
  test(`manage_env ${name}`, async (t) => {
    // Credentials are read when the module loads.
    process.env.DOKPLOY_EMAIL = "test@example.com";
    process.env.DOKPLOY_PASSWORD = "test-password";
    const { TOOLS } = await import("../dist/tools.js");
    const saved = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/auth/sign-in/email") return new Response("{}", { headers: { "set-cookie": "session=test" } });
      if (pathname === "/api/project.all") {
        return Response.json([{ projectId: "p", name: "P", environments: [{ environmentId: "e", name: "E", ...(database ? { postgres: [{ postgresId: "db-1" }] } : { applications: [{ applicationId: "app-1" }] }) }] }]);
      }
      const type = database ? "postgres" : "application";
      if (pathname === `/api/${type}.one`) return Response.json({ ...existing, name: "web", appName: "web-1", env: current });
      assert.equal(pathname, `/api/${type}.saveEnvironment`);
      saved.push(JSON.parse(init.body).env);
      return new Response("{}");
    });

    const result = await TOOLS.find((tool) => tool.name === "manage_env").handler({ service: "web", mode: "replace", env });

    if (error) {
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, error);
      return assert.deepEqual(saved, []);
    }
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.deepEqual(saved, [expected]);
    assert.match(JSON.parse(result.content[0].text).note, note);
  });
}

test("a partial build settings response cannot clear existing settings", async (t) => {
  const { save, requests } = await mockApplication(t, { buildArgs: "", createEnvFile: true });
  await assert.rejects(save("app-1", "A=1"), /current build settings/);
  assert.deepEqual(requests.map(({ method }) => method), ["GET"]);
});
