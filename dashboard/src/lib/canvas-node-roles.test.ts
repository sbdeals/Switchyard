import { describe, expect, it } from "vitest";
import type { Service } from "./dokploy";
import { inferNodeRole, NODE_ROLES, resolveNodeRole } from "./canvas-node-roles";
import {
  CANVAS_NODE_ROLES, parseServiceDescription, serializeServiceDescription, serviceNotesSubtitle,
} from "./service-notes";

function service(fields: Partial<Service> = {}): Service {
  return {
    kind: "application", name: "main", appName: "main-v2", sourceType: "docker",
    description: null, dockerImage: null, ports: [], domains: [], ...fields,
  } as Service;
}

describe("canvas node role inference", () => {
  it.each([
    ["postgres:17", "database"],
    ["bitnami/redis:latest", "database"],
    ["quay.io/minio/minio", "database"],
    ["mongo:8", "database"],
    ["mysql:9", "database"],
    ["registry.example.com:5000/ollama/ollama:latest", "ai"],
    ["vllm/vllm-openai@sha256:abcdef", "ai"],
    ["n8nio/n8n:2", "worker"],
    ["axllent/mailpit:v1.20", "input"],
    ["nginx:alpine", "dashboard"],
    ["aptible/supercronic", "trigger"],
  ])("recognizes image %s", (dockerImage, role) => {
    expect(inferNodeRole(service({ name: "web", dockerImage }))).toBe(role);
  });

  it.each([
    ["Incoming Webhooks", "input"], ["email_intake", "input"], ["fileUpload", "input"],
    ["AI Worker", "ai"], ["llm-gateway", "ai"], ["model-worker", "ai"],
    ["automation-jobs", "worker"], ["object-storage", "database"], ["billing-API", "dashboard"],
    ["daily-cron", "trigger"], ["Scheduler", "trigger"], ["schedule", "trigger"],
    ["maintainer", "worker"], ["webmaster", "worker"],
  ])("matches words in %s", (name, role) => {
    expect(inferNodeRole(service({ name }))).toBe(role);
  });

  it("uses native kind, ignores stale app images, and recognizes generated names", () => {
    expect(inferNodeRole(service({ kind: "database", engine: "mysql", name: "API" }))).toBe("database");
    expect(inferNodeRole(service({ sourceType: "git", dockerImage: "redis", appName: "project-Inbox-48f" }))).toBe("input");
    expect(inferNodeRole(service({ name: "n8n-a1b2" }))).toBe("worker");
  });

  it("recognizes public endpoints and TCP port hints", () => {
    expect(inferNodeRole(service({ buildType: "static" }))).toBe("dashboard");
    expect(inferNodeRole(service({ domains: [{
      domainId: "test", host: "demo.app", path: "/", port: null, serviceName: null, https: true, certificateType: "none",
    }] }))).toBe("dashboard");
    const port = { portId: "test", targetPort: 11434, publishedPort: 8080, publishMode: "host" as const };
    expect(inferNodeRole(service({ ports: [{ ...port, protocol: "tcp" }] }))).toBe("ai");
    expect(inferNodeRole(service({ ports: [{ ...port, protocol: "udp" }] }))).toBe("worker");
  });

  it("uses redacted compose hints and prioritizes the workload over supporting storage", () => {
    expect(inferNodeRole(service({ kind: "compose", serviceNames: ["postgres", "n8n"] }))).toBe("worker");
    expect(inferNodeRole(service({ kind: "compose", hasPostgres: true }))).toBe("database");
    expect(inferNodeRole(service({ kind: "compose", publishedPorts: [{ port: 25, protocol: "tcp" }] }))).toBe("input");
  });
});

describe("service description metadata", () => {
  it.each(CANVAS_NODE_ROLES)("round trips %s with empty or long notes and resets to inference", (role) => {
    const meta = NODE_ROLES[role];
    expect(meta.label).toBeTruthy();
    expect(meta.description).toBeTruthy();
    expect(meta.icon).toBeTruthy();
    expect(meta.soft).toBeTruthy();
    expect(meta.accent).toBeTruthy();
    for (const notes of ["", " \tFirst\r\n<second>\n\n", "🚂".repeat(500)]) {
      const description = serializeServiceDescription({ notes, role });
      expect(parseServiceDescription(description)).toEqual({ notes, role });
      expect(serviceNotesSubtitle(description)).toBe(serviceNotesSubtitle(notes));
      expect(resolveNodeRole(service({ name: "dashboard", description }))).toBe(role);
      const reset = serializeServiceDescription({ notes, role: null });
      expect(reset).toBe(notes);
      expect(resolveNodeRole(service({ name: "dashboard", description: reset }))).toBe("dashboard");
    }
  });

  it.each([
    null, undefined, "", "  Normal\r\n<!-- html -->  ", "prefix <!-- switchyard:canvas-role:v1:ai -->",
    "<!-- switchyard:canvas-role:v1:unknown -->", "<!-- switchyard:canvas-role:v2:database -->",
    "<!-- switchyard:canvas-role:v1:ai -->\nOther text",
  ])("leaves existing plain text %j untouched", (description) => {
    const parsed = parseServiceDescription(description);
    expect(parsed).toEqual({ notes: description ?? "", role: null });
    expect(serializeServiceDescription(parsed)).toBe(description ?? "");
  });

  it("keeps marker text entered as a literal note", () => {
    const notes = "Example\n<!-- switchyard:canvas-role:v1:ai -->";
    expect(parseServiceDescription(serializeServiceDescription({ notes, role: null }))).toEqual({ notes, role: null });
  });
});
