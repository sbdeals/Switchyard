import { describe, expect, it } from "vitest";
import { deploymentBuilder, deploymentImage, deploymentTrigger, normalizeDeploymentMetadata, parseBuildMetadata } from "./deployment-metadata";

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

  it("reads real Nixpacks setup plan attributes, including package managers and compact Python versions", () => {
    expect(parseBuildMetadata("\u001b[35mNixpacks v1.35.0\u001b[0m\n║ setup │ nodejs_24, npm-9_x, python311, go ║\n║ install │ npm ci ║")).toEqual({
      builder: "Nixpacks", runtimes: ["Node.js 24", "npm 9", "Python 3.11", "Go"],
    });
    expect(parseBuildMetadata("#8 0.123 ║ setup │ python310, go_1_23, php82, jdk21 ║")).toEqual({
      builder: "Nixpacks", runtimes: ["Python 3.10", "Go 1.23", "PHP 8.2", "Java 21"],
    });
  });

  it("does not read Nix attributes from install commands, dependency names or arbitrary prose", () => {
    expect(parseBuildMetadata("Nixpacks\n║ install │ npm-9_x, python311 ║\nadded nodejs_24\n║ setup │ node-fetch, nodejs_24evil, python311Packages.pip, go-tools ║")).toEqual({ builder: "Nixpacks", runtimes: [] });
  });

  it("reads Railpack package tables, major versions and version announcements with BuildKit prefixes", () => {
    expect(parseBuildMetadata("Railpack 0.10.0\n#9 0.301 ↳ Using Node.js v24\n#9 0.302 Using npm version 11.3.0\nnode │ 24.1.0 │ package.json > engines\nInstalling pnpm@10.2.1\nmise bun@1.2.3 install\nDetected Python (3.13.2)\nUsing Node.js v24")).toEqual({
      builder: "Railpack", runtimes: ["Node.js 24", "npm 11.3.0", "Node.js 24.1.0", "pnpm 10.2.1", "Bun 1.2.3", "Python 3.13.2"],
    });
  });

  it.each([
    ["FROM node:24-alpine AS builder", "Node.js 24"],
    ["#7 [stage-0 1/5] FROM docker.io/library/python:3.11.13-slim@sha256:abc", "Python 3.11.13"],
    ["FROM --platform=$BUILDPLATFORM golang:1.23-bookworm AS build", "Go 1.23"],
    ["3 | >>> FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build", ".NET 8.0"],
    ["FROM oven/bun:1.2.3", "Bun 1.2.3"],
    ["FROM node:lts-alpine", "Node.js"],
  ])("reads Dockerfile base image %s", (line, runtime) => {
    expect(parseBuildMetadata(line)).toEqual({ builder: "Dockerfile", runtimes: [runtime] });
  });

  it("keeps the generating builder when its build output includes Dockerfile stages", () => {
    expect(parseBuildMetadata("Railpack 0.10.0\nFROM node:24\nFROM node:24")).toEqual({ builder: "Railpack", runtimes: ["Node.js 24"] });
  });

  it("ignores arbitrary images, comments, shell output and inherited object names", () => {
    expect(parseBuildMetadata("FROM private.example.test/node:24\n# FROM node:24\nRUN echo 'FROM python:3.11'\nFROM constructor\nFROM __proto__\nFROM $BASE_IMAGE")).toEqual({ builder: null, runtimes: [] });
  });

  it("bounds distinct results and input size", () => {
    const rows = Array.from({ length: 30 }, (_, index) => `node@22.0.${index}`).join("\n");
    expect(parseBuildMetadata(rows).runtimes).toHaveLength(12);
    expect(parseBuildMetadata(`Nixpacks\n${" ".repeat(2_000_001)}`).builder).toBeNull();
    expect(parseBuildMetadata(`node@24 ${" ".repeat(8_192)}`).runtimes).toEqual([]);
    expect(parseBuildMetadata(`║ setup │ ${Array.from({ length: 30 }, (_, index) => `nodejs_${index}`).join(", ")} ║`).runtimes).toHaveLength(12);
  });
});

describe("deployment trigger inference", () => {
  const sha = "abcdef1234567890";
  it("prefers explicit metadata and redacts it", () => {
    expect(deploymentTrigger({ metadata: { trigger: "schedule" }, title: "Manual deployment" })).toBe("schedule");
    expect(deploymentTrigger({ metadata: { trigger: "TOKEN=private" } })).toBe("TOKEN=***");
  });

  it.each([
    [{ title: "Manual deployment" }, "Manual"],
    [{ title: "Rebuild", description: `Commit: ${sha}` }, "Rebuild"],
    [{ title: "Rebuilding deployment" }, "Rebuild"],
    [{ title: "fix: update app", description: `Hash: ${sha}` }, "Webhook"],
    [{ title: "Deployment via webhook" }, "Webhook"],
    [{ title: "fix: update app", description: `Commit: ${sha}` }, "Git deployment"],
    [{ title: "Manual deployment", description: `Commit: ${sha}` }, "Manual"],
    [{ title: "unknown event", description: "Webhook deployment" }, "Webhook"],
  ])("recognizes recorded event labels %s", (deployment, expected) => {
    expect(deploymentTrigger(deployment)).toBe(expected);
  });

  it.each([
    {}, { title: "fix: webhook handling" }, { title: "Documentation for manual deployment" },
    { description: "Commit: not-a-hash" }, { description: `Hash: ${sha} untrusted suffix` },
  ])("leaves ambiguous or invalid events unknown %s", (deployment) => {
    expect(deploymentTrigger(deployment)).toBeNull();
  });
});

describe("current deployment image inference", () => {
  const service = { kind: "application", appName: "example--app", sourceType: "git" };
  it.each(["nixpacks", "railpack", "dockerfile"])("infers the local image for %s builds", (buildType) => {
    expect(deploymentImage({ ...service, buildType })).toBe("example--app:latest");
  });

  it("uses a recognized build-log builder and prefers explicit Docker source images", () => {
    expect(deploymentImage(service, "Railpack")).toBe("example--app:latest");
    expect(deploymentImage({ ...service, sourceType: "docker", dockerImage: "registry.example.test/app:v4" }, "Nixpacks")).toBe("registry.example.test/app:v4");
    expect(deploymentImage({ ...service, sourceType: "docker", dockerImage: "https://user:private@registry.example.test/app:v4" })).not.toContain("private");
  });

  it("does not invent images for stacks, unknown strategies or unsafe app names", () => {
    expect(deploymentImage(service)).toBeNull();
    expect(deploymentImage({ ...service, kind: "compose", buildType: "nixpacks" })).toBeNull();
    expect(deploymentImage({ ...service, appName: "../../other", buildType: "nixpacks" })).toBeNull();
    expect(deploymentImage({ ...service, sourceType: "docker", buildType: "nixpacks" })).toBeNull();
  });
});
