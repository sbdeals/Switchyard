import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiNode } from "./ai-node";
import { loadServiceEnvAction, saveApplicationEnvAction, saveComposeEnvAction, saveEnvironmentAction } from "../app/actions";
import { materializeAiKeys } from "./ai-service-key";
import { wireAiNode } from "./ai-wire";
import { getServiceEnvironment, saveComposeEnvironment } from "./dokploy";
import { readPendingChanges } from "./pending-changes-server";
import { variableValues } from "./shared-variables";
import { environmentLogSecrets } from "./log-secret-policy";

vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("./session", () => ({
  SESSION_COOKIE: "session",
  openSession: () => ({ dokployCookie: "current-session" }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "sealed" }) }),
}));

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ai-wire-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", directory);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test session secret");
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const serviceId = "service-1";
const apiKey = "sk-live-sentinel";
const node: AiNode = {
  id: "node", projectId: "p", environmentId: "e", name: "Mac mini",
  providerType: "ollama", endpointUrl: "http://host.docker.internal:11434",
  defaultModel: "llama3.3:70b", hasApiKey: true, connectedServiceIds: [],
};

function install(serviceType: "application" | "compose", env = "") {
  const target = { serviceId, serviceType };
  const id = { [`${serviceType}Id`]: serviceId };
  const environment = { environmentId: "e", [serviceType === "application" ? "applications" : "compose"]: [id] };
  const detail = {
    ...id, environmentId: "e", env, buildArgs: "NODE_VERSION=22", buildSecrets: "BUILD_TOKEN=private-build-token",
    createEnvFile: true, deployments: [{ status: "done", startedAt: "2020-01-02T00:00:00Z" }],
  };
  const saved: Record<string, unknown>[] = [];
  const state = { target, detail, environment, saved, saveFailure: 0 };
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    expect(new Headers(init?.headers).get("Cookie")).toBe("current-session");
    const path = new URL(input).pathname.replace("/api/", "");
    if (path === "project.all") return Response.json([{ projectId: "p", environments: [environment] }]);
    if (path === "environment.one") return Response.json({ ...environment, env: "" });
    if (path === serviceType + ".one") return Response.json(detail);
    if (path === serviceType + ".saveEnvironment") {
      expect(init.redirect).toBe("error");
      if (state.saveFailure) return new Response(apiKey + String(init.body), { status: state.saveFailure });
      const body = JSON.parse(String(init.body));
      saved.push(body);
      detail.env = body.env;
      return Response.json(true);
    }
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetch);
  return state;
}

describe("reviewed environment wiring", () => {
  it("treats short local gateway credentials as log secrets", () => {
    expect(environmentLogSecrets(["SWITCHYARD_AI_API_KEY=123", "OPENAI_API_KEY=abc", "ANTHROPIC_API_KEY=999"]))
      .toEqual(["123", "abc", "999"]);
  });

  it("merges only the previewed keys with the caller's app variables and records pending changes", async () => {
    const before = "# app\r\nexport TOKEN='unrelated-secret'\r\nSWITCHYARD_AI_MODEL=old # keep\r\nPORT=4000\r\n";
    const { target, saved, detail } = install("application", before);
    const local = { ...node, fallbackModel: "qwen2.5-coder:32b" };
    const preview = await wireAiNode(local, target, { includeApiKey: false }, apiKey);
    expect(preview.variables).toEqual([
      { key: "SWITCHYARD_AI_BASE_URL", value: node.endpointUrl, action: "add", secret: false },
      { key: "SWITCHYARD_AI_MODEL", value: node.defaultModel, action: "update", secret: false },
      { key: "SWITCHYARD_AI_PROVIDER", value: "ollama", action: "add", secret: false },
      { key: "SWITCHYARD_AI_FALLBACK_MODEL", value: local.fallbackModel, action: "add", secret: false },
      { key: "OPENAI_BASE_URL", value: node.endpointUrl + "/v1", action: "add", secret: false },
    ]);
    expect(JSON.stringify(preview)).not.toMatch(/unrelated-secret|private-build-token|sk-live-sentinel/);
    expect(saved).toEqual([]);
    expect(await readdir(directory)).toEqual([]);
    expect(await wireAiNode(local, target, { includeApiKey: false, revision: preview.revision })).toEqual(preview);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      applicationId: serviceId, buildArgs: detail.buildArgs, buildSecrets: detail.buildSecrets, createEnvFile: true,
    });
    expect(detail.env.startsWith(before.replace("=old", "=" + node.defaultModel))).toBe(true);
    expect(detail.env).not.toContain(apiKey);
    expect(await readPendingChanges("application", serviceId, detail)).toMatchObject({ count: 5 });
  });

  it.each(["openai-compatible", "vllm", "custom", "anthropic-compatible"] as const)(
    "wires %s SDK variables with opt-in secret references and keeps the Variables editor safe",
    async (providerType) => {
      const { target, saved, detail } = install("compose", "OTHER=ok");
      const provider = { ...node, endpointUrl: "https://provider.test/llm/v1/", providerType };
      const sdk = providerType === "anthropic-compatible" ? "ANTHROPIC" : "OPENAI";
      const base = "https://provider.test/llm" + (sdk === "OPENAI" ? "/v1" : "");
      const review = await wireAiNode(provider, target, { includeApiKey: true }, apiKey);
      expect(review.variables.filter((v) => v.secret)).toEqual([
        { key: "SWITCHYARD_AI_API_KEY", value: "••••••••", action: "add", secret: true },
        { key: sdk + "_API_KEY", value: "••••••••", action: "add", secret: true },
      ]);
      expect(await wireAiNode(provider, target, { includeApiKey: true, revision: review.revision }, apiKey)).toEqual(review);
      expect(saved).toEqual([{ composeId: serviceId, env: detail.env }]);
      expect(variableValues(detail.env)).toEqual({
        OTHER: "ok", SWITCHYARD_AI_PROVIDER: providerType, SWITCHYARD_AI_MODEL: node.defaultModel,
        SWITCHYARD_AI_BASE_URL: base, [sdk + "_BASE_URL"]: base, SWITCHYARD_AI_API_KEY: apiKey, [sdk + "_API_KEY"]: apiKey,
      });
      expect(environmentLogSecrets(detail.env.split("\n"))).toContain(apiKey);
      const source = await getServiceEnvironment("compose", serviceId);
      const [file] = await readdir(directory);
      expect(JSON.stringify([source, review, await readFile(join(directory, file), "utf8")])).not.toContain(apiKey);
      await saveComposeEnvironment(serviceId, source + "\nNEW=1");
      expect(variableValues(detail.env)).toMatchObject({ NEW: "1", SWITCHYARD_AI_API_KEY: apiKey });
      const noOp = await wireAiNode(provider, target, { includeApiKey: true }, apiKey);
      expect(noOp.variables.every((v) => v.action === "unchanged")).toBe(true);
      await wireAiNode(provider, target, { includeApiKey: true, revision: noOp.revision }, apiKey);
      expect(saved).toHaveLength(2);
    });

  it.each(["application", "compose"] as const)("keeps sealed references server-side during %s edits", async (type) => {
    const { target, detail } = install(type);
    const save = type === "application" ? saveApplicationEnvAction : saveComposeEnvAction;
    const { revision } = await wireAiNode(node, target, { includeApiKey: true }, apiKey);
    await wireAiNode(node, target, { includeApiKey: true, revision }, apiKey);
    const opened = await loadServiceEnvAction(type, serviceId);
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.env).toContain("${{switchyard-ai-saved:");
    const saved = await save(serviceId, opened.env + "\nADDED=1", opened.env);
    expect(saved.ok).toBe(true);
    expect(variableValues(detail.env)).toMatchObject({ OPENAI_API_KEY: apiKey, ADDED: "1" });
    expect(JSON.stringify([opened, saved])).not.toMatch(/sk-live-sentinel|switchyard-ai-key:|reference-source/);
    const moved = await save(serviceId, opened.env.replace("OPENAI_API_KEY=", "OTHER="), opened.env);
    expect(moved.ok).toBe(false);
    const redirected = await save(serviceId, opened.env.replaceAll("host.docker.internal", "other"), opened.env);
    expect(redirected.ok).toBe(false);
    expect(variableValues(detail.env)).not.toHaveProperty("OTHER");
    expect(await saveEnvironmentAction(type as "postgres", serviceId, "WRONG=1")).toMatchObject({ ok: false });
    expect(variableValues(detail.env)).not.toHaveProperty("WRONG");
  });

  it("preserves a rotated key across unrelated concurrent edits and refuses stale revisions", async () => {
    const { target, detail } = install("compose");
    async function replace(key: string) {
      const { revision } = await wireAiNode(node, target, { includeApiKey: true }, key);
      await wireAiNode(node, target, { includeApiKey: true, revision }, key);
    }
    await replace(apiKey);
    const opened = await loadServiceEnvAction("compose", serviceId);
    if (!opened.ok) throw new Error(opened.error);
    await replace("rotated-key");
    expect(await saveComposeEnvAction(serviceId, opened.env)).toMatchObject({ ok: false });
    const saved = await saveComposeEnvAction(serviceId, opened.env + "\nNEW=1", opened.env);
    expect(saved.ok).toBe(true);
    expect(JSON.stringify(saved)).not.toMatch(/rotated-key|switchyard-ai-key:|sk-live-sentinel/);
    expect(variableValues(detail.env)).toMatchObject({ NEW: "1", OPENAI_API_KEY: "rotated-key" });
  });

  it.each(["OPENAI_API_KEY", "SWITCHYARD_AI_BASE_URL"])("requires an unambiguous %s before wiring", async (key) => {
    const { target, saved } = install("compose", `${key}=old\n${key}=other`);
    await expect(wireAiNode(node, target, { includeApiKey: true }, apiKey)).rejects.toMatchObject({ status: 409 });
    expect(saved).toEqual([]);
  });

  it("prevents redirecting, renaming or embedding a sealed key in another variable", async () => {
    const { target, saved } = install("compose");
    const { revision } = await wireAiNode(node, target, { includeApiKey: true }, apiKey);
    await wireAiNode(node, target, { includeApiKey: true, revision }, apiKey);
    const source = await getServiceEnvironment("compose", serviceId);
    for (const changed of [
      { projectId: "other" }, { environmentId: "other" }, { serviceId: "other" }, { serviceType: "application" },
    ]) {
      expect(() => materializeAiKeys(source, { ...node, ...target, ...changed })).toThrow("AI key");
    }
    for (const edit of [
      source.replaceAll("host.docker.internal", "other-host"),
      source.replace("OPENAI_API_KEY=", "OTHER="),
      "OPENAI_BASE_URL=https://other-host\n" + source,
      "OPENAI_API_KEY=previous\n" + source,
      source + "\nOTHER=${{OPENAI_API_KEY}}",
    ]) {
      await expect(saveComposeEnvironment(serviceId, edit)).rejects.toThrow("AI key");
    }
    expect(saved).toHaveLength(1);
  });

  it("blocks endpoint changes with a retained service key and allows an explicit replacement", async () => {
    const { target, saved } = install("application", "OPENAI_API_KEY=old-service-key");
    await expect(wireAiNode(node, target, { includeApiKey: false })).rejects.toMatchObject({ status: 409 });
    const { revision } = await wireAiNode(node, target, { includeApiKey: true }, apiKey);
    await wireAiNode(node, target, { includeApiKey: true, revision }, apiKey);
    expect(saved[0].env).not.toContain("old-service-key");
  });

  it("rejects unreviewed changes to the target, secret or model, including concurrent writes", async () => {
    const { target, detail, saved } = install("compose");
    const options = { includeApiKey: true, revision: (await wireAiNode(node, target, { includeApiKey: true }, apiKey)).revision };
    await expect(wireAiNode(node, target, options, "rotated-key")).rejects.toMatchObject({ status: 409 });
    await expect(wireAiNode({ ...node, defaultModel: "new" }, target, options, apiKey)).rejects.toMatchObject({ status: 409 });
    detail.env = "ADDED=1";
    await expect(wireAiNode(node, target, options, apiKey)).rejects.toMatchObject({ status: 409 });
    expect(saved).toEqual([]);
    detail.env = "";
    const race = await Promise.allSettled([1, 2].map(() => wireAiNode(node, target, options, apiKey)));
    expect(race.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(saved).toHaveLength(1);
  });

  it("fails closed on scope mismatches, malformed variables and unsafe interpolation", async () => {
    const { target, detail, saved, environment } = install("compose", "BAD LINE");
    await expect(wireAiNode(node, target, { includeApiKey: false })).rejects.toMatchObject({ status: 409 });
    detail.env = "";
    await expect(wireAiNode(node, target, { includeApiKey: true }, "${{project.TOKEN}}")).rejects.toMatchObject({ status: 400 });
    await expect(wireAiNode({ ...node, defaultModel: "foo\nBAD=true" }, target, { includeApiKey: false })).rejects.toMatchObject({ status: 400 });
    detail.environmentId = "other";
    await expect(wireAiNode(node, target, { includeApiKey: false })).rejects.toThrow();
    detail.environmentId = node.environmentId;
    environment.environmentId = "other";
    await expect(wireAiNode(node, target, { includeApiKey: false })).rejects.toThrow();
    expect(saved).toEqual([]);
  });

  it.each([{ environmentId: "other" }, { projectId: "other" }])("does not record a pending baseline when the target has moved after preview %j", async (scope) => {
    const { target, detail, saved } = install("compose");
    const { revision } = await wireAiNode(node, target, { includeApiKey: false });
    Object.assign(detail, scope);
    await expect(wireAiNode(node, target, { includeApiKey: false, revision })).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);
    expect(saved).toEqual([]);
  });

  it.each([403, 500])("hides echoed upstream secrets on HTTP %i", async (status) => {
    const state = install("application");
    state.saveFailure = status;
    const { revision } = await wireAiNode(node, state.target, { includeApiKey: true }, apiKey);
    const apply = wireAiNode(node, state.target, { includeApiKey: true, revision }, apiKey);
    await expect(apply).rejects.toMatchObject({ status: status === 403 ? 403 : 503 });
    await expect(apply).rejects.not.toThrow(/sk-live-sentinel|private-build-token/);
    expect(state.saved).toEqual([]);
  });
});
