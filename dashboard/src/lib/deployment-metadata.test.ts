import { describe, expect, it } from "vitest";
import { deploymentBuilder, normalizeDeploymentMetadata, parseBuildMetadata } from "./deployment-metadata";

describe("recorded deployment metadata", () => {
  it("preserves explicit historical settings, author and trigger", () => {
    expect(normalizeDeploymentMetadata({ commitAuthor: " Ada ", trigger: "webhook", buildType: "railpack", dockerImage: "example/app:v1", serverName: "worker-1", region: "region-a", replicas: 0, restartPolicySwarm: { Condition: "on-failure" } })).toEqual({
      author: "Ada", trigger: "webhook", builder: "Railpack", image: "example/app:v1", server: "worker-1", region: "region-a", replicas: 0, restartPolicy: "on-failure",
    });
  });

  it("does not invent missing history or accept malformed metadata", () => {
    const absent = normalizeDeploymentMetadata({});
    expect(Object.values(absent).every((value) => value === null)).toBe(true);
    expect(normalizeDeploymentMetadata({ commitAuthor: {}, trigger: 10, buildType: "unknown", replicas: -1, restartPolicy: "run shell" })).toEqual(absent);
    expect(normalizeDeploymentMetadata({ replicas: 1.5 }).replicas).toBeNull();
    expect(normalizeDeploymentMetadata({ restartPolicy: { toString: null, valueOf: null } }).restartPolicy).toBeNull();
    expect(normalizeDeploymentMetadata({ restartPolicySwarm: { Condition: ["always"] } }).restartPolicy).toBeNull();
  });

  it.each(["__proto__", "constructor", "toString"])("rejects inherited builder key %s", (buildType) => {
    expect(deploymentBuilder(buildType)).toBeNull();
    expect(normalizeDeploymentMetadata({ buildType }).builder).toBeNull();
  });

  it("redacts credentials and controls without exposing arbitrary raw fields", () => {
    const result = normalizeDeploymentMetadata({ image: "https://user:password@example.invalid/image", trigger: "TOKEN=hidden", commitAuthor: "\u001b[32mAda\u001b[0m", logPath: "/private/build.log", env: "SECRET=hidden" });
    expect(result.author).toBe("Ada");
    expect(JSON.stringify(result)).not.toMatch(/password|hidden|private/);
  });
});

describe("build metadata parsing", () => {
  it("reads ANSI Nixpacks tables and Railpack version announcements", () => {
    expect(parseBuildMetadata("\u001b[35mNixpacks v1.35.0\u001b[0m\n│ node │ 22.11.0 │\n│ python │ 3.12.5 │")).toEqual({ builder: "Nixpacks", runtimes: ["Node.js 22.11.0", "Python 3.12.5"] });
    expect(parseBuildMetadata("Railpack 0.10.0\nUsing Node.js v20.19.0\nInstalling bun@1.2.3\nUsing Node.js v20.19.0")).toEqual({ builder: "Railpack", runtimes: ["Node.js 20.19.0", "Bun 1.2.3"] });
  });

  it("identifies Dockerfile builds and leaves unspecified runtimes unavailable", () => {
    expect(parseBuildMetadata("#1 [internal] load build definition from Dockerfile\nadded node-fetch@3.3.2\nPython project detected\nnode latest")).toEqual({ builder: "Dockerfile", runtimes: [] });
    expect(parseBuildMetadata("")).toEqual({ builder: null, runtimes: [] });
  });

  it("bounds distinct results and input size", () => {
    const rows = Array.from({ length: 30 }, (_, index) => `node@22.0.${index}`).join("\n");
    expect(parseBuildMetadata(rows).runtimes).toHaveLength(12);
    expect(parseBuildMetadata(`Nixpacks\n${" ".repeat(2_000_001)}`).builder).toBeNull();
  });
});
