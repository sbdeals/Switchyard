import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: async () => ({ role: "owner" }) }));
vi.mock("@/agent/lib/core/settings", () => ({ getSettings: () => ({ newProjects: true, open: [] }) }));
vi.mock("@/agent/lib/walls/move", () => ({ moveProject: vi.fn() }));
const registry = vi.hoisted(() => vi.fn());
vi.mock("@/agent/lib/dokploy", () => ({
  withSystemSession: (work: () => unknown) => work(),
  quietly: async (path: string) => {
    if (path === "network.all") return registry();
    if (path === "project.all") return [{ projectId: "shop" }];
    if (path === "project.one?projectId=shop") return {
      projectId: "shop", name: "Shop",
      environments: [{ applications: [{ applicationId: "web", appName: "shop-web", name: "Web" }] }],
    };
    throw new Error(`Unexpected request ${path}`);
  },
}));
vi.mock("dockerode", () => ({ default: class {
  async listServices() { return []; }
  async listNetworks() { return [{ Id: "shared", Name: "dokploy-network" }]; }
  async listContainers() {
    return [{
      Id: "web", Names: ["/shop-web"], State: "running", Labels: {}, Ports: null, Mounts: [],
      NetworkSettings: { Networks: { "dokploy-network": { NetworkID: "shared" } } },
    }];
  }
} }));

import { GET } from "./route";

it.each([true, false])("shows project status with empty Docker ports and network API support = %s", async (canMove) => {
  if (canMove) registry.mockResolvedValueOnce([]);
  else registry.mockRejectedValueOnce(Object.assign(new Error("No such procedure"), { status: 404 }));
  const response = await GET(new Request("http://switchyard.test/api/agent/walls"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    canMove, newProjects: true, projects: [{ id: "shop", state: "open", doors: [], outside: ["Web"] }],
  });
});
