import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const compose = parse(read("docker-compose.yml"));
const source = read("switchyard.blueprint.yaml");
const blueprint = parse(source);
const service = blueprint.services.find((item: { id: string }) => item.id === "tracker");
const embedded = parse(service.source.yaml);
const local = compose.services.app;
const deployed = embedded.services.tracker;
const pinned = /(?::\d+(?:\.\d+)+(?:-[\w.-]+)?|@sha256:[a-f0-9]{64})$/;

it("builds from a restricted context and runs an unprivileged, digest-pinned image", () => {
  const stages = read("Dockerfile").split(/^FROM /m).slice(1);
  expect(stages).toHaveLength(2);
  for (const stage of stages) expect(stage).toMatch(/^node:\d+\.\d+\.\d+-\S+@sha256:[a-f0-9]{64} AS /);
  expect(stages[0]).toContain("npm ci --ignore-scripts");
  expect(stages[0]).toContain("npm prune --omit=dev --ignore-scripts");
  expect(stages[1].match(/^USER .+$/gm)?.at(-1)).toBe("USER node");
  expect(stages[1]).toMatch(/HEALTHCHECK.*CMD curl --noproxy '\*' -f\w* "http:\/\/127\.0\.0\.1:\$\{PORT\}\/health"/s);
  expect(read(".dockerignore").trim().split(/\r?\n/)).toEqual([
    "**", "!package.json", "!package-lock.json", "!tsconfig.json", "!tsconfig.build.json",
    "!src/*.ts", "src/*.test.ts", "src/*.spec.ts", "!public/index.html", "!public/app.js", "!public/style.css"
  ]);
});

it("restricts privileges, ports and credential scope in both Compose definitions", () => {
  for (const app of [local, deployed]) {
    expect(app).toMatchObject({ read_only: true, cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"] });
    expect(app.environment.API_TOKEN).toMatch(/^\$\{API_TOKEN:\?[^}]+\}$/);
  }
  expect(local.environment.LOCAL_AI_ONLY).toBe("true");
  for (const [name, item] of Object.entries<typeof local>(compose.services)) {
    for (const port of item.ports ?? []) expect(port).toMatch(/^127\.0\.0\.1:/);
    if (name === "app") continue;
    expect(item.image).toMatch(pinned);
    expect(JSON.stringify(item.environment ?? {})).not.toMatch(/API_TOKEN|HA_TOKEN|PLEX_TOKEN|WEBHOOK_SECRET|SWITCHYARD_AI_API_KEY/);
  }
  const password = compose.services.postgres.environment.POSTGRES_PASSWORD;
  expect(password).toMatch(/^\$\{POSTGRES_PASSWORD:\?[^}]+\}$/);
  expect(local.environment.DATABASE_URL).toContain(password);
  for (const key of ["WEBHOOK_SECRET", "ALERT_WEBHOOK_SECRET", "SWITCHYARD_AI_API_KEY"]) {
    expect(local.environment[key]).toBe("${" + key + ":-}");
  }
});

it("validates Blueprint inputs, pinned dependencies, generated secrets and embedded Compose bindings", () => {
  expect(blueprint.version).toBe(1);
  expect(source).not.toMatch(/\bnpx\s+switchyard(?!-cli\b)/);
  expect(blueprint.inputs).toContainEqual(expect.objectContaining({ key: "APP_IMAGE", required: true }));
  expect(blueprint.services.find((item: { id: string }) => item.id === "ollama").source.image).toMatch(pinned);
  expect(service.healthCheck.path).toBe("/health");
  expect(service.env.SWITCHYARD_AI_BASE_URL).toBe("${{ollama.BASE_URL}}");
  expect(service.env).toMatchObject({ API_TOKEN: "${{secret:32}}", APP_IMAGE: "${{input.APP_IMAGE}}",
    LOCAL_AI_ONLY: "true", DATABASE_URL: "${{db.DATABASE_URL}}",
    WEBHOOK_SECRET: "${{secret:32}}", ALERT_WEBHOOK_SECRET: "${{secret:32}}" });
  expect(blueprint.inputs).toContainEqual(expect.objectContaining({ key: "ALERT_URL", type: "secret" }));
  expect(blueprint.databases[0].dockerImage).toMatch(pinned);
  expect(deployed.image).toMatch(/^\$\{APP_IMAGE:\?/);
  expect(deployed.networks).toEqual(["dokploy-network"]);
  expect(embedded.networks["dokploy-network"].external).toBe(true);
  expect(deployed.ports).toBeUndefined();
  expect(deployed.environment.LOCAL_AI_ONLY).toBe("${LOCAL_AI_ONLY}");
  for (const key of ["DATABASE_URL", "WEBHOOK_SECRET", "ALERT_WEBHOOK_SECRET"]) {
    expect(deployed.environment[key]).toMatch(new RegExp("^\\$\\{" + key + ":\\?[^}]+\\}$"));
  }
});
