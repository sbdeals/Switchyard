import { load } from "js-yaml";
import { describe, expect, it, vi } from "vitest";
import { validateComposeFile } from "./compose-validation";
import { parseComposeVolumes } from "./compose-volumes";
import { isSecretLogKey } from "./log-secret-policy";
import { SERVICE_NOTES_MAX_LENGTH } from "./service-notes";
import { CURATED_TEMPLATES, TEMPLATE_CATEGORIES, filterCuratedTemplates } from "./switchyard-templates";
import { renderCuratedTemplateEnv } from "./templates/env.server";
import { parseEnvironment } from "./validation";

vi.mock("server-only", () => ({}));

type Compose = {
  services: Record<string, {
    image: string;
    ports?: unknown;
    expose?: string[];
    container_name?: string;
    depends_on?: Record<string, { condition: string }>;
    healthcheck?: { test: string[] };
    environment?: Record<string, string>;
    command?: string[];
  }>;
  volumes: Record<string, unknown>;
};

const ids = [
  "inbound-document-pipeline", "smb-ai-backoffice", "internal-ops-bi", "team-knowledge-hub",
  "local-ai-workspace", "ai-workflow-hub", "home-jarvis-starter", "home-media-hub",
  "business-web-analytics", "client-portal-docs",
];
const imageRepositories = new Set([
  "postgres", "mysql", "ghost", "valkey/valkey", "ghcr.io/paperless-ngx/paperless-ngx", "n8nio/n8n",
  "nocodb/nocodb", "louislam/uptime-kuma", "metabase/metabase", "ghcr.io/requarks/wiki", "vikunja/vikunja",
  "ghcr.io/open-webui/open-webui", "ollama/ollama", "searxng/searxng", "qdrant/qdrant",
  "ghcr.io/home-assistant/home-assistant", "eclipse-mosquitto", "nodered/node-red", "plexinc/pms-docker",
  "ghcr.io/gethomepage/homepage", "ghcr.io/umami-software/umami", "docuseal/docuseal",
]);
const weak = /^(?:p[a@]ssw[o0]rd\d*|change[-_ ]?me|admin\d*|secret|123456(?:7890?)?|letmein|root|default|example|test)$/i;
const formats = {
  hex32: /^[0-9a-f]{32}$/,
  hex64: /^[0-9a-f]{64}$/,
  base64_32: /^[A-Za-z0-9+/]{43}=$/,
  alnum24: /^[A-Za-z0-9]{24}$/,
  alnum32: /^[A-Za-z0-9]{32}$/,
};

describe("Switchyard templates", () => {
  it("has unique slugs and covers every required stack and category", () => {
    const slugs = CURATED_TEMPLATES.map((t) => t.id);
    expect(slugs).toEqual(expect.arrayContaining(ids));
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(new Set(CURATED_TEMPLATES.map((t) => t.category))).toEqual(new Set(TEMPLATE_CATEGORIES.map((c) => c.id)));
  });

  it("keeps every n8n image at or above 1.121.0 (GHSA-v4pr-fm98-w9pg)", () => {
    const images = CURATED_TEMPLATES.flatMap((template) =>
      Object.values((load(template.composeFile) as Compose).services).map((service) => service.image)
    ).filter((image) => image.startsWith("n8nio/n8n:"));
    expect(images).toContain("n8nio/n8n:1.123.112");
    for (const image of images) {
      expect(image).toMatch(/^n8nio\/n8n:\d+\.\d+\.\d+$/);
      const [major, minor] = image.split(":")[1].split(".").map(Number);
      expect(major > 1 || (major === 1 && minor >= 121), image).toBe(true);
    }
  });

  describe.each(CURATED_TEMPLATES)("$id", (template) => {
    const { services, volumes } = load(template.composeFile) as Compose;

    it("has complete preview metadata, a routable primary service and a checklist that fits in Notes", () => {
      expect(template.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      for (const value of [template.name, template.description, template.useCase, ...template.tags, ...template.setupChecklist]) {
        expect(value.trim()).not.toBe("");
      }
      expect(template.tags.length).toBeGreaterThan(0);
      expect(template.setupChecklist.length).toBeGreaterThan(0);
      const notes = template.setupChecklist.map((step, i) => `${i + 1}. ${step}`).join("\n");
      expect(notes.length).toBeLessThanOrEqual(SERVICE_NOTES_MAX_LENGTH);
      expect(template.services.map((s) => s.name).sort()).toEqual(Object.keys(services).sort());
      const primary = template.primaryService!;
      expect(services[primary.serviceName].expose).toContain(String(primary.port));
      expect(template.services.find((s) => s.name === primary.serviceName)?.port).toBe(primary.port);
    });

    it("parses as deployable YAML with pinned upstream images, declared volumes and healthy dependencies", () => {
      expect(validateComposeFile(template.composeFile, true)).toBeNull();
      expect(Object.keys(services).length).toBeGreaterThan(0);
      for (const preview of template.services) {
        const service = services[preview.name];
        expect(preview.role.trim()).not.toBe("");
        expect(service.image).toBe(preview.image);
        expect(service.image).toMatch(/^[a-z0-9./-]+:(?:postgresql-)?v?\d[\w.-]*$/);
        expect(imageRepositories.has(service.image.split(":")[0])).toBe(true);
        expect(service.container_name).toBeUndefined();
        expect(service.ports).toBeUndefined();
        if (preview.isDatabase) expect(service.healthcheck?.test.length).toBeGreaterThan(1);
        for (const [dependency, wait] of Object.entries(service.depends_on ?? {})) {
          expect(services[dependency]).toBeDefined();
          if (wait.condition === "service_healthy") expect(services[dependency].healthcheck?.test).toBeDefined();
        }
      }
      const parsed = parseComposeVolumes(template.composeFile);
      expect(parsed.error).toBeNull();
      expect(parsed.volumes.length).toBeGreaterThan(0);
      expect(parsed.volumes.every((v) => v.type === "volume" && v.source)).toBe(true);
      expect(new Set(parsed.volumes.map((v) => v.source))).toEqual(new Set(Object.keys(volumes)));
    });

    it("declares every substitution exactly once and never supplies weak or hardcoded credentials", () => {
      const keys = template.envSpec.map((field) => field.key);
      const placeholders = [...template.composeFile.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]);
      expect([...new Set(placeholders)].sort()).toEqual([...keys].sort());
      for (const field of template.envSpec) {
        expect(field.key).toMatch(/^[A-Z][A-Z0-9_]*$/);
        expect(field.label.trim()).not.toBe("");
        expect(field.description.trim()).not.toBe("");
        if (field.secret || field.generator) {
          expect(field.secret).toBe(true);
          expect(field.defaultValue).toBeUndefined();
          expect(isSecretLogKey(field.key)).toBe(true);
        }
        expect(field.defaultValue ?? "").not.toMatch(weak);
      }
      for (const service of Object.values(services)) {
        for (const [key, value] of Object.entries(service.environment ?? {})) {
          expect(String(value)).not.toMatch(weak);
          if (key === "WEBUI_AUTH") {
            expect(value).toBe("true");
            continue;
          }
          if (isSecretLogKey(key) || /^(NC_DB|DATABASE_URL|PAPERLESS_REDIS|PLEX_CLAIM)$/.test(key)) {
            expect(template.envSpec.some((field) => field.secret && value.includes(`\${${field.key}}`))).toBe(true);
          }
        }
      }
      expect(template.composeFile).not.toMatch(/(?:[:=]\s*|--requirepass[ "',]+)["']?(?:password|changeme|admin123|secret|123456|letmein)\b/i);
    });

    it("renders complete dotenv assignments with fresh independent credentials", () => {
      const generated = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const env = renderCuratedTemplateEnv(template);
        expect(env.split("\n")).toHaveLength(template.envSpec.length);
        const { variables, error } = parseEnvironment(env);
        expect(error).toBeNull();
        expect(variables.size).toBe(template.envSpec.length);
        for (const field of template.envSpec) {
          const value = variables.get(field.key)!;
          expect(env.split("\n")).toContain(`${field.key}=${value}`);
          if (field.required) expect(value.length).toBeGreaterThan(0);
          if (field.generator) {
            expect(value).toMatch(formats[field.generator]);
            expect(generated.has(value)).toBe(false);
            expect(template.composeFile).not.toContain(value);
            generated.add(value);
          } else {
            expect(value).toBe(field.defaultValue ?? "");
          }
        }
      }
    });
  });
});

const pipeline = CURATED_TEMPLATES.find((t) => t.id === "inbound-document-pipeline")!;

describe("deployment environment", () => {
  it("supports every generator, including fixed-length alphanumerics and 32-byte base64", () => {
    const envSpec = (Object.keys(formats) as (keyof typeof formats)[]).map((generator) => ({
      key: generator.toUpperCase(), label: generator, description: generator, generator, secret: true,
    }));
    const { variables } = parseEnvironment(renderCuratedTemplateEnv({ ...pipeline, envSpec }));
    for (const { key, generator } of envSpec) expect(variables.get(key)).toMatch(formats[generator]);
    expect(Buffer.from(variables.get("BASE64_32")!, "base64")).toHaveLength(32);
  });

  it("uses configured values without accepting dotenv injection or replacing generated credentials", () => {
    const overrides = { OLLAMA_BASE_URL: "http://mac-mini.local:11434", TZ: "Europe/Paris" };
    const env = renderCuratedTemplateEnv(pipeline, overrides);
    expect(Object.fromEntries(parseEnvironment(env).variables)).toMatchObject(overrides);
    for (const value of ["", "UTC\nOTHER=value", "UTC\rNEXT=value", "a#b", "$HOME", "${{vault.ref}}", "a\0b", "x".repeat(8193)]) {
      expect(() => renderCuratedTemplateEnv(pipeline, { TZ: value })).toThrow("Invalid value for TZ.");
    }
    expect(() => renderCuratedTemplateEnv(pipeline, { PAPERLESS_ADMIN_PASSWORD: "weak" })).toThrow();
    expect(() => renderCuratedTemplateEnv(pipeline, { UNKNOWN: "value" })).toThrow();
  });

  it.each(["OLLAMA_BASE_URL", "OPENAI_API_BASE"])("keeps %s free of credentials and metadata hosts", (key) => {
    const hub = CURATED_TEMPLATES.find((t) => t.id === "ai-workflow-hub")!;
    for (const value of ["http://[fd00:ec2::254]", "https://host/v1?key=SENSITIVE", "https://user:pass@host"]) {
      expect(() => renderCuratedTemplateEnv(hub, { [key]: value })).toThrow(`Invalid value for ${key}.`);
    }
    expect(renderCuratedTemplateEnv(hub, { [key]: "http://[::1]:1234" })).toContain(`${key}=http://[::1]:1234`);
  });
});

describe("template discovery", () => {
  it("combines categories with case-insensitive search across metadata and architecture", () => {
    expect(filterCuratedTemplates("   ")).toEqual(CURATED_TEMPLATES);
    for (const category of TEMPLATE_CATEGORIES) {
      expect(filterCuratedTemplates("", category.id)).toEqual(CURATED_TEMPLATES.filter((t) => t.category === category.id));
    }
    for (const query of [pipeline.name, "scanned documents", pipeline.useCase, "BookKeeping", "  PAPERLESS-NGX  ", "valkey OCR"]) {
      expect(filterCuratedTemplates(query, pipeline.category)).toContain(pipeline);
      expect(filterCuratedTemplates(query, "ai-agents")).not.toContain(pipeline);
    }
    expect(filterCuratedTemplates("n8n")).toHaveLength(4);
    expect(filterCuratedTemplates("no matching template")).toEqual([]);
  });
});

it("ships an inactive intake workflow with authenticated upload, inbox, archive and alert paths", () => {
  const workflow = JSON.parse(pipeline.workflow!.json);
  expect(workflow.active).toBe(false);
  expect(workflow.nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "n8n-nodes-base.webhook", parameters: expect.objectContaining({ authentication: "headerAuth" }) }),
    expect.objectContaining({ type: "n8n-nodes-base.emailReadImap" }),
    expect.objectContaining({ type: "n8n-nodes-base.httpRequest", parameters: expect.objectContaining({
      genericAuthType: "httpHeaderAuth", url: "http://paperless:8000/api/documents/post_document/",
    }) }),
    expect.objectContaining({ type: "n8n-nodes-base.emailSend" }),
  ]));
  expect(workflow.connections["One document received"].main).toHaveLength(2);
});

it("replaces Umami's initial login before serving HTTP, even on a slow first boot", () => {
  const site = CURATED_TEMPLATES.find((t) => t.id === "business-web-analytics")!;
  const { services } = load(site.composeFile) as Compose;
  const script = services.umami.command!.join("\n");
  expect(script).toMatch(/-ec[\s\S]*check-db[\s\S]*UMAMI_ADMIN_PASSWORD[\s\S]*UPDATE "user"[\s\S]*exec node server\.js/);
  expect(script).toContain("ON CONFLICT DO NOTHING");
});

describe("credentials used by containers", () => {
  it("keeps generated Valkey credentials out of command arguments and health checks", () => {
    const { services } = load(pipeline.composeFile) as Compose;
    const broker = services.valkey;
    expect(broker.environment?.REDISCLI_AUTH).toBe("${VALKEY_PASSWORD}");
    expect(JSON.stringify([broker.command, broker.healthcheck])).not.toContain("${VALKEY_PASSWORD}");
    expect(broker.command).toEqual(["/bin/sh", "-ec", expect.stringContaining(
      "exec docker-entrypoint.sh valkey-server - <<EOF\nappendonly yes\nrequirepass $$REDISCLI_AUTH\nEOF",
    )]);
  });

  it.each(CURATED_TEMPLATES.filter((t) => t.services.some((s) => s.isDatabase)))(
    "connects applications to the right database with that deployment's generated password in $id", (template) => {
      const { variables } = parseEnvironment(renderCuratedTemplateEnv(template));
      const { services } = load(template.composeFile) as Compose;
      const env = (name: string) => Object.fromEntries(
        Object.entries(services[name].environment ?? {}).map(([key, value]) => [
          key, value.replace(/\$\{(\w+)\}/g, (_, field) => variables.get(field)!),
        ]),
      );
      const db = services.postgres ? env("postgres") : {};
      if (services.paperless) {
        expect(env("paperless").PAPERLESS_DBPASS).toBe(db.POSTGRES_PASSWORD);
        expect(new URL(env("paperless").PAPERLESS_REDIS).password).toBe(env("valkey").REDISCLI_AUTH);
      }
      if (services.wiki) {
        expect(env("wiki").DB_PASS).toBe(db.POSTGRES_PASSWORD);
        expect(env("vikunja").VIKUNJA_REDIS_PASSWORD).toBe(env("valkey").REDISCLI_AUTH);
      }
      if (services.metabase) expect(env("metabase").MB_DB_PASS).toBe(db.POSTGRES_PASSWORD);
      if (services.qdrant) expect(env("n8n").DB_POSTGRESDB_PASSWORD).toBe(db.POSTGRES_PASSWORD);
      if (services.ghost) expect(env("ghost").database__connection__password).toBe(env("mysql").MYSQL_PASSWORD);
      if (services.nocodb) {
        const url = new URL(env("nocodb").NC_DB);
        expect(url.searchParams.get("p")).toBe(env(url.hostname).POSTGRES_PASSWORD);
      }
      for (const consumer of ["docuseal", "umami"]) {
        if (!services[consumer]) continue;
        const url = new URL(env(consumer).DATABASE_URL);
        expect(url.password).toBe(env(url.hostname).POSTGRES_PASSWORD);
        expect(url.username).toBe(env(url.hostname).POSTGRES_USER);
        expect(url.pathname).toBe(`/${env(url.hostname).POSTGRES_DB}`);
      }
    },
  );
});
