import { load } from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBlueprint, isPinnedImage } from ".";
import { definitions } from "./catalog";

type Project = {
  networks: Record<string, { internal?: boolean; driver_opts?: Record<string, string> }>;
  services: Record<string, { image: string; networks: string[]; environment: Record<string, string>; volumes?: string[] }>;
};

function compose(id: string) {
  return load(buildBlueprint(id).compose) as Project;
}

describe("stack isolation", () => {
  it("uses the same hardened n8n image in every generated automation stack", () => {
    const stacks = definitions.filter(stack => stack.services.some(service => service.name === "automation"));
    expect(stacks.length).toBeGreaterThan(0);
    for (const { id } of stacks) {
      expect(compose(id).services.automation).toMatchObject({
        image: "n8nio/n8n:1.123.112",
        environment: {
          N8N_BLOCK_ENV_ACCESS_IN_NODE: "true",
          N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: "true",
          N8N_COMMUNITY_PACKAGES_ENABLED: "false",
        },
      });
    }
  });

  it("keeps Ollama and storage off the ingress network and isolated from one another", () => {
    const { services, networks } = compose("law-firm");
    const peers = (network: string) => Object.keys(services).filter(name => services[name].networks.includes(network)).sort();
    expect(peers("private")).toEqual(["archive", "review"]);
    expect(peers("vault")).toEqual(["archive", "db", "redis"]);
    expect(peers("inference")).toEqual(["ollama", "review"]);
    for (const network of Object.values(networks)) {
      expect(network.internal).toBe(true);
      expect(network.driver_opts?.["com.docker.network.bridge.gateway_mode_ipv4"]).toBe("isolated");
    }
  });

  it("isolates CI checks from both the host gateway and database", () => {
    const { services, networks } = compose("git-ci");
    expect(services.runner.networks).toEqual(["checks"]);
    expect(services.git.networks).toContain("checks");
    expect(services.db.networks).not.toContain("checks");
    expect(networks.checks.internal).toBe(true);
    expect(networks.checks.driver_opts?.["com.docker.network.bridge.gateway_mode_ipv4"]).toBe("isolated");
  });

  it.each([" repo:1.2.3", "repo:1.2.3\n", "repo:LATEST@sha256:" + "0".repeat(64)])(
    "rejects noncanonical image references (%s)", image => expect(isPinnedImage(image)).toBe(false),
  );
});

describe("validation of new catalog entries", () => {
  afterEach(() => {
    vi.doUnmock("./catalog");
    vi.resetModules();
  });

  it.each([
    ["WEBUI_SECRET_KEY", "${REVIEW_KEY}"],
    ["WEBUI_SECRET_KEY", "${REVIEW_KEY:-fallback}"],
    ["WEBUI_SECRET_KEY", "${REVIEW_KEY:?Set REVIEW_KEY}$EXTRA"],
    ["ENABLE_DIRECT_CONNECTIONS", "true"],
    ["ENABLE_WEB_SEARCH", "true"],
    ["ENABLE_PERSISTENT_CONFIG", "true"],
    ["OFFLINE_MODE", "false"],
  ])("fails closed on unsafe %s settings (%s)", async (key, value) => {
    const copy = structuredClone(definitions);
    const review = copy.find(stack => stack.id === "law-firm")!.services.find(service => service.name === "review")!;
    review.environment![key] = value;
    vi.resetModules();
    vi.doMock("./catalog", () => ({ definitions: copy }));
    await expect(import(".")).rejects.toThrow("Invalid stack definition.");
  });
});
