import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const compose = parse(read("docker-compose.yml"));
const source = read("switchyard.blueprint.yaml");
const blueprint = parse(source);
const service = blueprint.services.find((item: { id: string }) => item.id === "bridge");
const embedded = parse(service.source.yaml);
const local = compose.services.bridge;
const deployed = embedded.services.bridge;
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
    "**", "!package.json", "!package-lock.json", "!tsconfig.json",
    "!src/*.ts", "src/*.test.ts", "src/*.spec.ts", "!public/index.html", "!public/app.js", "!public/style.css"
  ]);
});

it("restricts privileges, ports and credential scope in both Compose definitions", () => {
  for (const [app, config] of [[local, compose], [deployed, embedded]]) {
    expect(app).toMatchObject({ read_only: true, cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"] });
    expect(app.environment.API_TOKEN).toMatch(/^\$\{API_TOKEN:\?[^}]+\}$/);
    const mount = app.volumes?.find((entry: string) => /^[\w-]+:\/app\/\.data$/.test(entry));
    expect(mount).toBeDefined();
    expect(config.volumes).toHaveProperty(mount.split(":")[0]);
  }
  expect(local.environment.LOCAL_AI_ONLY).toBe("true");
  for (const [name, item] of Object.entries<typeof local>(compose.services)) {
    for (const port of item.ports ?? []) expect(port).toMatch(/^127\.0\.0\.1:/);
    if (name === "bridge") continue;
    expect(item.image).toMatch(pinned);
    expect(JSON.stringify(item.environment ?? {})).not.toMatch(/API_TOKEN|HA_TOKEN|PLEX_TOKEN|WEBHOOK_SECRET|SWITCHYARD_AI_API_KEY/);
  }
  expect(compose.networks.devices.internal).toBe(true);
  expect(compose.services.mosquitto.networks).toEqual(["devices"]);
  expect(compose.services.mosquitto.ports).toBeUndefined();
  for (const key of ["HA_TOKEN", "PLEX_TOKEN", "SWITCHYARD_AI_API_KEY"]) {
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
    LOCAL_AI_ONLY: "true", SIMULATION_MODE: "true", STATE_FILE: "/app/.data/state.json" });
  expect(deployed.image).toMatch(/^\$\{APP_IMAGE:\?/);
  expect(deployed.networks).toEqual(["dokploy-network"]);
  expect(embedded.networks["dokploy-network"].external).toBe(true);
  expect(deployed.ports).toBeUndefined();
  expect(deployed.environment.LOCAL_AI_ONLY).toBe("${LOCAL_AI_ONLY}");
  for (const key of ["STATE_FILE", "SIMULATION_MODE"]) {
    expect(deployed.environment[key]).toMatch(new RegExp("^\\$\\{" + key + ":\\?[^}]+\\}$"));
  }
  for (const key of ["MQTT", "HA_TOKEN", "PLEX_TOKEN"]) {
    expect(blueprint.inputs).toContainEqual(expect.objectContaining({ key, type: "secret" }));
  }
});
