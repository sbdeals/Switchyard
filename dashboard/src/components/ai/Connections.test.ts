import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionsView, Endpoint, SavedModel } from "@/lib/ai-connections/types";
import { ApiError } from "@/lib/api-client";
import { ModelPanel, type Panel } from "./ModelPanel";
import { modelError, readModels, updateModels } from "./model-client";
import { effectiveModel, modelOptions, type Scan } from "./model-options";

const endpoint: Endpoint = {
  name: "Studio", kind: "compatible", model: "custom/family:2026", url: "https://models.test/v1",
};
const saved: SavedModel = { ...endpoint, id: "ai-studio", hasKey: true };
const bakery = { projectId: "bakery", name: "Bakery" };
const view: ConnectionsView = { models: [saved], defaultId: saved.id, projects: [bakery] };
const scan: Scan = {
  projectId: bakery.projectId, found: [endpoint], pool: [{ id: "pool-one", model: "shared" }],
  drivers: [{ id: "codex-cli", name: "Codex CLI", available: false, subscription: true }],
};

describe("Model settings", () => {
  it("shows the endpoint and distinguishes inherited choices from explicit built-in checks", () => {
    expect(effectiveModel(view, bakery)).toMatchObject({ name: "Studio", detail: "custom/family:2026 on models.test · Network endpoint" });
    expect(effectiveModel(view, { ...bakery, id: "builtin" }).id).toBe("builtin");
    expect(effectiveModel({ ...view, defaultId: undefined }).id).toBe("builtin");
    expect(effectiveModel({ ...view, models: [] }).unavailable).toBeTruthy();
  });

  it("retains selected subscriptions without assuming availability or launching discovery", () => {
    const subscription = { ...view, defaultId: "codex-cli" as const };
    expect(effectiveModel(subscription)).toMatchObject({ name: "Codex CLI", unavailable: undefined });
    expect(modelOptions(subscription, undefined, scan).drivers[0].unavailable).toMatch(/Unavailable/);
  });

  it("restricts shared choices to the discovered project and preserves an offline selection", () => {
    expect(modelOptions(view, bakery, scan).devices.map(device => device.id)).toEqual(["pool-one"]);
    expect(modelOptions(view, { ...bakery, projectId: "other" }, scan).devices).toEqual([]);
    expect(modelOptions(view, undefined, scan).devices).toEqual([]);
    expect(modelOptions(view, bakery, scan).found).toEqual([]);
    const pinned = { ...bakery, id: "pool-old" as const, poolModel: "old-model" };
    expect(modelOptions(view, pinned, scan).current).toMatchObject({ name: "old-model", unavailable: expect.any(String) });
  });

  it("separates test, selection and removal with a destination and consequences in every confirmation", () => {
    const model = effectiveModel(view);
    function render(panel: Panel) {
      return renderToStaticMarkup(createElement(ModelPanel, {
        panel, view, project: bakery, busy: false, feedback: null, open: vi.fn(), close: vi.fn(), run: vi.fn(), refresh: vi.fn(),
      }));
    }
    const test = render({ type: "test", model });
    const use = render({ type: "select", model });
    const remove = render({ type: "remove", model });
    for (const markup of [test, use, remove]) expect(markup).toContain(endpoint.url);
    expect(test).toContain("Testing may use credits");
    expect(test).toContain("No project data");
    expect(test).not.toContain("Confirm selection");
    expect(use).toContain("redacted questions");
    expect(use).toContain("Bakery");
    expect(use).not.toContain("Run test");
    expect(remove).toContain("built-in analyzer");
    expect(remove).toContain("stays on its host");
  });
});

describe("Model requests", () => {
  const signal = new AbortController().signal;
  const fetch = vi.fn<typeof globalThis.fetch>();
  beforeEach(() => {
    vi.stubGlobal("window", { location: { origin: "https://dashboard.test" } });
    vi.stubGlobal("fetch", fetch.mockReset());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("loads a read-only snapshot without discovery, test or selection", async () => {
    fetch.mockResolvedValueOnce(Response.json(view));
    await expect(readModels(signal)).resolves.toEqual(view);
    expect(fetch).toHaveBeenCalledOnce();
    const [path, init] = fetch.mock.calls[0];
    expect(path).toBe("/api/ai/connections");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init).toMatchObject({ redirect: "error", mode: "same-origin", cache: "no-store" });
  });

  it("requests discovery explicitly for one project without a test prompt", async () => {
    fetch.mockResolvedValueOnce(Response.json({ ...view, ...scan }));
    const request = { action: "discover" as const, projectId: bakery.projectId };
    const result = await updateModels(signal, request);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.body).toBe(JSON.stringify(request));
    expect(result.scan).toEqual(scan);
  });

  it("tests exactly once without changing the selection or replaying provider data", async () => {
    fetch.mockResolvedValueOnce(Response.json({ ok: true, latencyMs: 21, details: "private-message" }));
    const request = { action: "test" as const, projectId: "bakery", id: saved.id };
    const result = await updateModels(signal, request);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.body).toBe(JSON.stringify(request));
    expect(result.notice).toContain("21 ms");
    expect(JSON.stringify(result)).not.toContain("private-message");
  });

  it("saves arbitrary model IDs without testing or selecting and reads back the new connection", async () => {
    fetch.mockResolvedValueOnce(Response.json(saved)).mockResolvedValueOnce(Response.json({ ...view, defaultId: "builtin" }));
    const request = { action: "connect" as const, ...endpoint };
    const result = await updateModels(signal, request);
    expect(fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["POST", "GET"]);
    expect(fetch.mock.calls[0][1]?.body).toBe(JSON.stringify(request));
    expect(result.view?.defaultId).toBe("builtin");
  });

  it("does not acknowledge a pin when the server still reports inheritance of the same model", async () => {
    fetch.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json(view));
    await expect(updateModels(signal, { action: "select", projectId: "bakery", id: saved.id })).rejects.toThrow(/verify/);
  });

  it("requires the project to remain visible before announcing a cleared override", async () => {
    fetch.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ ...view, projects: [] }));
    await expect(updateModels(signal, { action: "select", projectId: "bakery", id: null })).rejects.toThrow(/verify/);
  });

  it("blocks dashboard credentials and discards upstream diagnostic text", async () => {
    await expect(updateModels(signal, { action: "connect", ...endpoint, key: "sy_pair_" + "a".repeat(32) })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    for (const status of [400, 401, 403, 409, 502, 503]) {
      expect(modelError(new ApiError("secret-canary", status))).not.toContain("secret-canary");
    }
  });
});
