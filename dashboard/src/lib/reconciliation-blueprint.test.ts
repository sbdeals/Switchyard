import { readFileSync } from "node:fs";
import { redirect } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quickDeployReconciliationAction } from "@/app/actions";
import { validateComposeFile } from "./compose-validation";
import { parseComposeVolumes } from "./compose-volumes";
import { reconciliationBlueprint } from "./reconciliation-blueprint";

const dokploy = vi.hoisted(() => ({
  listProjects: vi.fn(),
  createProject: vi.fn(),
  createCompose: vi.fn(),
  saveComposeEnvironment: vi.fn(),
  request: vi.fn(),
  composeAction: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/dokploy", () => dokploy);

const projects = [{ environments: [{ environmentId: "owned" }] }];

describe("Reconciliation Bot quick deployment", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("SWITCHYARD_VERSION", "dev");
    dokploy.listProjects.mockResolvedValue(projects);
    dokploy.createCompose.mockResolvedValue("stack");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("pins deployments to the dashboard's release tag without interpolating arbitrary configuration", async () => {
    vi.stubEnv("SWITCHYARD_VERSION", "1.2.3-rc.1");
    await quickDeployReconciliationAction("owned");
    expect(dokploy.createCompose.mock.calls[0][2]).toContain("Switchyard.git#v1.2.3-rc.1:kits/reconciliation-bot");
    vi.stubEnv("SWITCHYARD_VERSION", "1.2.3\n  rogue: {}");
    await quickDeployReconciliationAction("owned");
    expect(dokploy.createCompose.mock.calls[1][2]).toBe(reconciliationBlueprint);
  });

  it("ships the kit's Compose blueprint without a published port or host bind", () => {
    const source = new URL("../../../kits/reconciliation-bot/switchyard.blueprint.yaml", import.meta.url);
    expect(reconciliationBlueprint).toBe(readFileSync(source, "utf8").replaceAll("\r\n", "\n"));
    expect(validateComposeFile(reconciliationBlueprint, true)).toBeNull();
    expect(reconciliationBlueprint).not.toMatch(/^\s*ports:/m);
    expect(parseComposeVolumes(reconciliationBlueprint)).toEqual({
      volumes: [{ serviceName: "reconciliation-bot", source: "ledger", target: "/app/data", type: "volume" }],
      error: null,
    });
  });

  it("provisions a unique password before deployment and only returns the stack ID", async () => {
    expect(await quickDeployReconciliationAction("owned")).toEqual({ ok: true, id: "stack" });
    expect(dokploy.createCompose).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^reconciliation-bot-/), "owned", reconciliationBlueprint,
    );
    expect(dokploy.saveComposeEnvironment).toHaveBeenCalledExactlyOnceWith("stack",
      expect.stringMatching(/^BOT_PASSWORD=[a-zA-Z0-9]{32}\nPUBLIC_ORIGIN=\nLOCAL_AI_ONLY=true\nSWITCHYARD_AI_BASE_URL=$/));
    expect(dokploy.composeAction).toHaveBeenCalledExactlyOnceWith("stack", "deploy");
    expect(dokploy.saveComposeEnvironment).toHaveBeenCalledBefore(dokploy.composeAction);
    await quickDeployReconciliationAction("owned");
    const [first, second] = dokploy.saveComposeEnvironment.mock.calls;
    expect(first[1]).not.toEqual(second[1]);
  });

  it("resolves a server-created environment for a new workspace", async () => {
    dokploy.listProjects.mockResolvedValueOnce([]);
    expect(await quickDeployReconciliationAction()).toEqual({ ok: true, id: "stack" });
    expect(dokploy.createProject).toHaveBeenCalledExactlyOnceWith("My Project");
    expect(dokploy.createCompose).toHaveBeenCalledWith(expect.any(String), "owned", reconciliationBlueprint);
  });

  it.each(["outside", " ", null, {}])("denies unknown or invalid environment %j before mutations", async (id) => {
    expect(await quickDeployReconciliationAction(id as string)).toMatchObject({ ok: false });
    expect(dokploy.createProject).not.toHaveBeenCalled();
    expect(dokploy.createCompose).not.toHaveBeenCalled();
    expect(dokploy.saveComposeEnvironment).not.toHaveBeenCalled();
    expect(dokploy.request).not.toHaveBeenCalled();
    expect(dokploy.composeAction).not.toHaveBeenCalled();
  });

  it("preserves the session recovery path", async () => {
    dokploy.listProjects.mockImplementation(() => redirect("/login"));
    expect(await quickDeployReconciliationAction("owned")).toMatchObject({ ok: false, code: "unauthenticated" });
    expect(dokploy.createCompose).not.toHaveBeenCalled();
  });

  it("never deploys or echoes secrets if saving variables fails", async () => {
    dokploy.saveComposeEnvironment.mockImplementation((_id, env) => { throw new Error(env); });
    const result = await quickDeployReconciliationAction("owned");
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("BOT_PASSWORD");
    expect(dokploy.composeAction).not.toHaveBeenCalled();
  });
});
