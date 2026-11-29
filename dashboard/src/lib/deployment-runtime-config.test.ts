import { describe, expect, it } from "vitest";
import { normalizeCurrentSwarmConfiguration } from "./deployment-runtime-config";

const inspection = (replicas: unknown = 1, condition: unknown = "any") => ({
  ID: "internal-service-id", Spec: {
    Name: "owned-app", Mode: { Replicated: { Replicas: replicas } },
    TaskTemplate: { RestartPolicy: { Condition: condition }, ContainerSpec: { Env: ["TOKEN=secret-sentinel"] } },
  },
});

describe("current Swarm configuration", () => {
  it("reads current replica and restart values while omitting the rest of the spec", () => {
    expect(normalizeCurrentSwarmConfiguration(inspection(), "owned-app")).toEqual({ replicas: 1, restartPolicy: "any" });
    expect(JSON.stringify(normalizeCurrentSwarmConfiguration(inspection(), "owned-app"))).not.toMatch(/secret|internal|Env|Spec/);
  });

  it.each(["none", "on-failure", "any"])("preserves zero replicas and restart condition %s", (condition) => {
    expect(normalizeCurrentSwarmConfiguration(inspection(0, condition), "owned-app")).toEqual({ replicas: 0, restartPolicy: condition });
  });

  it("requires exact resolved service ownership", () => {
    expect(normalizeCurrentSwarmConfiguration(inspection(), "owned")).toBeNull();
    expect(normalizeCurrentSwarmConfiguration(inspection(), "")).toBeNull();
    expect(normalizeCurrentSwarmConfiguration({}, "owned-app")).toBeNull();
  });

  it.each([NaN, Infinity, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1])("rejects invalid replica count %s", (replicas) => {
    expect(normalizeCurrentSwarmConfiguration(inspection(replicas), "owned-app")?.replicas).toBeNull();
  });

  it("rejects malformed settings without guessing defaults or coercing objects", () => {
    expect(normalizeCurrentSwarmConfiguration({ Spec: { Name: "owned-app" } }, "owned-app")).toEqual({ replicas: null, restartPolicy: null });
    expect(normalizeCurrentSwarmConfiguration(inspection(1, { toString: null, valueOf: null }), "owned-app")?.restartPolicy).toBeNull();
    expect(normalizeCurrentSwarmConfiguration(inspection(1, "always"), "owned-app")?.restartPolicy).toBeNull();
  });

  it("does not misrepresent global or job mode as a replicated service", () => {
    for (const mode of ["Global", "GlobalJob", "ReplicatedJob"]) {
      const info = inspection();
      Object.assign(info.Spec.Mode, { [mode]: {} });
      expect(normalizeCurrentSwarmConfiguration(info, "owned-app")?.replicas).toBeNull();
    }
  });
});
