import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { prepareApply } from "./blueprint/apply";
import { composeBlueprint } from "./blueprint/composer";
import { planBlueprint } from "./blueprint/planner";
import { parseBlueprint } from "./blueprint/schema";
import { variableValues } from "./shared-variables";

const documents = "Build an internal dashboard for inbound customer document transfers with my Mac Mini, Postgres and Slack alerts";
const home = "Home Jarvis with local AI, Wi-Fi smart plugs, Home Assistant, MQTT, 9am coffee and Plex";
const api = "API + Postgres + Redis queue + background worker";
const admin = "Internal company dashboard with webhook intake, Redis cache and email alerts";
const web = "A static site on https://shop.example.com/";

// Exercise the entire generated template up to the caller's Dokploy transport.
// Keep request bodies private even if an assertion about a credential fails.
async function deployComposed(prompt: string, inputs: Record<string, string> = {}) {
  const blueprint = composeBlueprint(prompt);
  const plan = planBlueprint(blueprint, inputs);
  const passwords = new Map<string, string>();
  const variables = new Map<string, Record<string, string>>();
  const progress: unknown[] = [];
  const domains: unknown[] = [];
  const deployments: string[] = [];
  const mounts: string[] = [];
  const result = await prepareApply({ blueprint, inputs, environmentId: "testing", autoDeploy: true })(
    async <T>(path: string, init?: { body?: unknown }) => {
      const body = init?.body as Record<string, string>;
      const [kind, action] = path.split(".");
      const idKey = kind + "Id";
      if (path === "domain.create") domains.push(body);
      else if (path === "mounts.create") mounts.push(body.mountPath);
      else if (action === "create") {
        const id = plan.resources.find((r) => r.name === body.name)!.id;
        if (body.databasePassword) passwords.set(id, body.databasePassword);
        return { [idKey]: id, appName: id + "-private" } as T;
      } else if (action === "saveEnvironment") variables.set(body[idKey], variableValues(body.env));
      else if (action === "deploy") deployments.push(body[idKey]);
      return {} as T;
    },
    (step) => progress.push(step),
  );
  expect(result.ok).toBe(true);
  expect(deployments).toEqual(plan.resources.map((r) => r.id));
  const output = JSON.stringify({ blueprint, plan, progress, result });
  const env = (id: string) => variables.get(id)!;
  const generated = plan.generatedSecrets.map(({ resourceId, key, bytes }) => {
    const value = key === "databasePassword" ? passwords.get(resourceId)! : env(resourceId)[key];
    expect(value?.length).toBe(bytes * 2);
    expect(output.includes(value)).toBe(false);
    return value;
  });
  expect(new Set(generated).size).toBe(generated.length);
  if (inputs.AI_API_KEY) expect(output.includes(inputs.AI_API_KEY)).toBe(false);
  return { env, passwords, domains, mounts };
}

describe("applying composed blueprints", () => {
  it("materializes the intake destination, classifier credentials and Postgres password", async () => {
    const inputs = { OPENAI_API_BASE_URL: "http://mini.local:8000/v1", AI_MODEL: "classifier", AI_API_KEY: "restricted-test-key" };
    const { env, passwords } = await deployComposed(documents + " with vLLM", inputs);
    expect(env("workflows").TARGET_URL).toBe("http://dashboard-private:8000");
    expect(env("dashboard").PAPERLESS_AI_LLM_ENDPOINT).toBe(inputs.OPENAI_API_BASE_URL);
    expect(env("dashboard").PAPERLESS_AI_LLM_API_KEY === inputs.AI_API_KEY).toBe(true);
    expect(env("dashboard").PAPERLESS_DBPASS === passwords.get("postgres")).toBe(true);
  });

  it("wires Home Assistant to the private broker, Plex and a user-provided Ollama endpoint", async () => {
    const inputs = { OLLAMA_BASE_URL: "http://mini.local:11434", TIMEZONE: "America/New_York" };
    const { env } = await deployComposed(home, inputs);
    const assistant = env("home-assistant");
    expect(assistant.MQTT_HOST).toBe("mqtt-private");
    expect(assistant.MQTT_PASSWORD === env("mqtt").MQTT_PASSWORD).toBe(true);
    expect(assistant.PLEX_URL).toBe("http://plex-private:32400");
    expect(assistant.AI_ENDPOINT).toBe(inputs.OLLAMA_BASE_URL);
    expect(assistant.TZ).toBe(inputs.TIMEZONE);
  });

  it("shares one n8n key and database credentials across the API and Compose worker", async () => {
    const { env, passwords } = await deployComposed(api);
    expect(env("worker").N8N_ENCRYPTION_KEY === env("api").N8N_ENCRYPTION_KEY).toBe(true);
    for (const id of ["api", "worker"]) {
      expect(env(id).DB_POSTGRESDB_HOST).toBe("postgres-private");
      expect(env(id).DB_POSTGRESDB_PASSWORD === passwords.get("postgres")).toBe(true);
      expect(env(id).QUEUE_BULL_REDIS_HOST).toBe("redis-private");
      expect(env(id).QUEUE_BULL_REDIS_PASSWORD === passwords.get("redis")).toBe(true);
    }
  });

  it("connects the admin app to its database and Redis cache", async () => {
    const { env } = await deployComposed(admin, { ADMIN_EMAIL: "owner@example.com" });
    expect(env("dashboard").ADMIN_EMAIL).toBe("owner@example.com");
    expect(new URL(env("dashboard").DB_CONNECTION_STRING).host).toBe("postgres-private:5432");
    expect(new URL(env("dashboard").REDIS).host).toBe("redis-private:6379");
  });

  it("mounts the static site and routes the selected domain over HTTPS", async () => {
    const { mounts, domains } = await deployComposed(web, { DOMAIN: "selected.example.com" });
    expect(mounts).toEqual(["/usr/share/nginx/html"]);
    expect(domains).toMatchObject([{ applicationId: "web", host: "selected.example.com", port: 80, https: true }]);
  });
});

describe("deterministic blueprint composer", () => {
  it("pins every n8n process and keeps secrets unavailable to workflow expressions", () => {
    const processes = [api, documents].flatMap((prompt) => composeBlueprint(prompt).services)
      .filter(({ id }) => id === "api" || id === "worker" || id === "workflows");
    expect(processes).toHaveLength(3);
    for (const { env, source } of processes) {
      expect(env).toMatchObject({ N8N_BLOCK_ENV_ACCESS_IN_NODE: "true", N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: "true" });
      if (source.type === "compose") {
        expect(load(source.yaml)).toMatchObject({ services: { worker: {
          image: "n8nio/n8n:1.123.112", environment: { N8N_BLOCK_ENV_ACCESS_IN_NODE: "${N8N_BLOCK_ENV_ACCESS_IN_NODE}" },
        } } });
      } else {
        expect(source).toEqual({ type: "docker", image: "n8nio/n8n:1.123.112" });
      }
    }
  });

  it.each([
    [documents, "document-pipeline"],
    [home, "home-jarvis"],
    [api, "api-worker"],
    [admin, "internal-dashboard"],
    [web, "web"],
  ])("builds a reproducible, valid v1 blueprint for %s", (prompt, archetype) => {
    const bp = composeBlueprint(prompt);
    expect(bp.archetype).toBe(archetype);
    expect(parseBlueprint(bp)).toEqual(composeBlueprint(prompt));
    const resources = [...bp.databases, ...bp.services].map(({ id }) => id);
    expect(new Set(resources).size).toBe(resources.length);
    const plan = planBlueprint(bp);
    expect(plan.resources).toHaveLength(resources.length);
    expect(plan.missingInputs).toEqual(bp.inputs.filter((i) => i.required && !i.default).map((i) => i.key));
    const values = { ADMIN_EMAIL: "admin@example.com", OLLAMA_BASE_URL: "http://mac.local:11434" };
    const supplied = Object.fromEntries(plan.missingInputs.map((key) => [key, values[key as keyof typeof values]]));
    expect(planBlueprint(bp, supplied).readyToDeploy).toBe(true);
    expect(bp.services.some((s) => s.healthCheck)).toBe(true);
    expect(bp.postDeployNotes.length).toBeGreaterThan(0);
    for (const edge of bp.connections) {
      expect(resources).toContain(edge.from);
      const target = bp.services.find(({ id }) => id === edge.to);
      expect(target?.env?.[edge.envVar!]).toContain("${{" + edge.from + ".");
    }
  });

  it("uses Paperless native AI, an OCR queue and a private email / webhook receiver", () => {
    const bp = composeBlueprint(documents);
    expect(bp.inputs).toContainEqual(expect.objectContaining({ key: "OLLAMA_BASE_URL", required: true, type: "url" }));
    expect(bp.services.find((s) => s.role === "dashboard")?.env).toMatchObject({
      PAPERLESS_AI_LLM_ENDPOINT: "${{local-ai.OLLAMA_BASE_URL}}",
      PAPERLESS_DBPASS: "${{postgres.PGPASSWORD}}",
      PAPERLESS_REDIS: "${{redis.REDIS_URL}}",
      PAPERLESS_ADMIN_PASSWORD: "${{secret:32}}",
    });
    expect(bp.services.find((s) => s.role === "input")?.env?.TARGET_URL).toBe("${{dashboard.BASE_URL}}");
    expect(bp.postDeployNotes.join(" ")).toContain("Slack");
    expect(bp.services.every((s) => !s.domains)).toBe(true);
  });

  it("selects an OpenAI-compatible vLLM connector without copying credentials", () => {
    const bp = composeBlueprint("Invoice classification with vLLM at https://user:private@ai.example.org/v1 and token abc123");
    expect(bp.inputs).toContainEqual(expect.objectContaining({ key: "AI_API_KEY", type: "secret" }));
    expect(bp.services.find((s) => s.role === "ai")?.env?.OPENAI_API_BASE_URL).toBe("${{input.OPENAI_API_BASE_URL}}");
    expect(JSON.stringify(bp)).not.toMatch(/user:private|ai\.example\.org|abc123|OLLAMA_BASE_URL/);
  });

  it("keeps Mosquitto password-protected and provides a workspace, optional Plex and local scheduling instructions", () => {
    const bp = composeBlueprint(home);
    const broker = bp.services.find((s) => s.id === "mqtt")!;
    expect(broker.source.type).toBe("compose");
    if (broker.source.type !== "compose") return;
    expect(broker.source.yaml).toContain("allow_anonymous false");
    expect(broker.source.yaml).toContain("${SWITCHYARD_HOST}");
    expect(broker.source.yaml).not.toContain("ports:");
    expect(bp.services.find((s) => s.id === "home-assistant")?.env).toMatchObject({
      MQTT_PASSWORD: "${{mqtt.MQTT_PASSWORD}}", PLEX_URL: "${{plex.BASE_URL}}", TZ: "${{input.TIMEZONE}}",
    });
    expect(bp.services.find((s) => s.id === "agent")?.env?.PASSWORD).toBe("${{secret:32}}");
    expect(bp.postDeployNotes.join(" ")).toMatch(/09:00.*coffee/);
    expect(load(bp.postDeployNotes.find((note) => note.startsWith("alias:"))!)).toMatchObject({
      triggers: [{ trigger: "time", at: "09:00:00" }],
      actions: [{ action: "persistent_notification.create" }],
    });
    const minimal = composeBlueprint("Home Assistant routine at 7:15pm without Plex");
    expect(minimal.services.some((s) => s.id === "plex")).toBe(false);
    expect(minimal.postDeployNotes.join(" ")).toContain("19:15");
  });

  it("runs a real worker command on the API database and queue with the same encryption key", () => {
    const bp = composeBlueprint(api);
    const worker = bp.services.find((s) => s.role === "worker")!;
    expect(worker.env).toMatchObject({
      N8N_ENCRYPTION_KEY: "${{api.N8N_ENCRYPTION_KEY}}", EXECUTIONS_MODE: "queue",
      QUEUE_BULL_REDIS_PASSWORD: "${{redis.REDISPASSWORD}}", DB_POSTGRESDB_HOST: "${{postgres.PGHOST}}",
    });
    expect(worker.source.type).toBe("compose");
    if (worker.source.type !== "compose") return;
    expect(load(worker.source.yaml)).toMatchObject({
      services: { worker: { command: "worker", environment: { N8N_ENCRYPTION_KEY: "${N8N_ENCRYPTION_KEY}" } } },
    });
  });

  it("composes add-ons once and avoids them for a minimal admin app", () => {
    const bp = composeBlueprint(admin + " plus Ollama, Plex and a custom domain");
    expect(bp.services.map((s) => s.id).sort()).toEqual(["dashboard", "local-ai", "plex", "workflows"]);
    expect(bp.services.find((s) => s.id === "dashboard")?.env).toMatchObject({
      DB_CONNECTION_STRING: "${{postgres.DATABASE_URL}}", REDIS: "${{redis.REDIS_URL}}",
      AI_ENDPOINT: "${{local-ai.OLLAMA_BASE_URL}}", PUBLIC_URL: "https://${{input.DOMAIN}}",
    });
    expect(bp.postDeployNotes.join(" ")).toContain("email credentials");
    expect(composeBlueprint("Admin app").services.map((s) => s.id)).toEqual(["dashboard"]);
  });

  it("extracts only explicit, valid site domains and keeps the domain configurable", () => {
    expect(composeBlueprint(web).inputs[0]).toMatchObject({ key: "DOMAIN", default: "shop.example.com" });
    expect(composeBlueprint(web).services[0].domains).toEqual([{ host: "${{input.DOMAIN}}", port: 80, https: true }]);
    for (const prompt of ["Website", "Site contact me@work.example", "Site on a..b.example", "Site oncall.example"]) {
      expect(composeBlueprint(prompt).inputs[0]).not.toHaveProperty("default");
    }
  });
});
