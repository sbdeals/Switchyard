import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { expect, it } from "vitest";
import { planBlueprint, prepareBlueprint } from "./blueprint";

it.each([
  ["home-jarvis-bridge", "bridge", "MQTT", "mqtt://user:kit-canary@broker:1883", 3002],
  ["inbound-doc-tracker", "tracker", "ALERT_URL", "https://alerts.example/kit-canary", 3001],
] as const)("plans the shipped %s kit with private input and a local model", async (kit, id, key, secret, port) => {
  const blueprint = readFileSync(new URL(`../../../kits/${kit}/switchyard.blueprint.yaml`, import.meta.url), "utf8");
  expect(planBlueprint(blueprint).missingInputs).toEqual(["APP_IMAGE"]);

  const inputs = { APP_IMAGE: `example/${kit}:1.0.0`, [key]: secret };
  const preview = await prepareBlueprint({ blueprint, inputs });
  expect(preview.plan.readyToDeploy).toBe(true);
  expect(JSON.stringify(preview)).not.toContain("kit-canary");
  expect(planBlueprint(preview.yaml, inputs)).toEqual(preview.plan);
  expect(preview.plan.connections).toContainEqual(expect.objectContaining({
    from: "ollama", to: id, envVar: "SWITCHYARD_AI_BASE_URL",
  }));
  const app = preview.plan.resources.find(resource => resource.id === id);
  expect(app?.env).toContainEqual(expect.objectContaining({ key: "LOCAL_AI_ONLY", value: "true" }));
  if (app?.source?.type !== "compose") throw new Error("Expected kit Compose source");
  const compose = load(app.source.yaml);
  expect(compose).toMatchObject({
    services: {
      [id]: {
        healthcheck: { test: ["CMD-SHELL", expect.stringContaining(`http://127.0.0.1:${port}/health`)] },
        ...(id === "bridge" && { volumes: ["bridge-state:/app/.data"] }),
      },
    },
  });
});
