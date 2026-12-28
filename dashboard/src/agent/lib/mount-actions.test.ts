import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateMountInput, Mount, MountPatch } from "./dokploy";

const api = vi.hoisted(() => ({
  listMounts: vi.fn(),
  loadWorkspace: vi.fn(),
  createMount: vi.fn(),
  updateMount: vi.fn(),
  removeMount: vi.fn(),
  applicationAction: vi.fn(),
  unstable_rethrow: vi.fn(),
}));

const storage = vi.hoisted(() => ({ keepFolders: vi.fn(), wouldStartAnew: vi.fn() }));
const lossOnPage = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/storage", () => storage);
vi.mock("@/agent/lib/gateway/losing", () => ({ lossOnPage }));
vi.mock("@/agent/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/agent/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("@/agent/lib/dokploy", () => api);
vi.mock("@/agent/lib/project-settings-server", () => ({}));
vi.mock("next/navigation", () => ({ unstable_rethrow: api.unstable_rethrow }));

import { createMountAction, listMountsAction, removeMountAction, updateMountAction } from "../app/actions";
import { Refusal } from "./core/route";

const volume: Mount = {
  mountId: "owned-mount", type: "volume", mountPath: "/data", volumeName: "app-data",
  hostPath: null, filePath: null, content: null,
};
const file: Mount = {
  ...volume, mountId: "file-mount", type: "file", mountPath: "/etc/app.conf",
  volumeName: null, filePath: "managed.conf", content: "original",
};
const input: CreateMountInput = {
  serviceType: "application", serviceId: "owned-app", type: "volume",
  mountPath: "/cache", volumeName: "app-cache",
};

const app = { id: "owned-app", kind: "application", name: "Shop", appName: "shop-x1" };

beforeEach(() => {
  vi.resetAllMocks();
  api.listMounts.mockResolvedValue([volume, file]);
  api.loadWorkspace.mockResolvedValue({ services: [app], projects: [] });
});

describe("mount server actions", () => {
  it("checks workspace scope before adding, and takes along what is in the folder now", async () => {
    expect(await createMountAction({ ...input, hostPath: "/host" })).toEqual({ ok: true });
    expect(api.listMounts).toHaveBeenCalledWith("application", "owned-app");
    expect(storage.keepFolders).toHaveBeenCalledWith({ ...app, type: "application" }, ["/cache"], { volumeName: "app-cache" });
    expect(api.listMounts.mock.invocationCallOrder[0]).toBeLessThan(storage.keepFolders.mock.invocationCallOrder[0]);
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it("asks before the app loses something else with its new start, and offers to take that along", async () => {
    lossOnPage.mockResolvedValue("What Shop has saved in /srv gets lost.");
    expect(await createMountAction(input)).toEqual({ ok: true }); // It is off.
    storage.keepFolders.mockClear();
    storage.wouldStartAnew.mockResolvedValue(true);
    expect(await createMountAction(input)).toEqual({ ok: false, error: "", asks: "What Shop has saved in /srv gets lost." });
    expect(storage.keepFolders).not.toHaveBeenCalled();
    expect(await createMountAction(input, true)).toEqual({ ok: true });
    expect(storage.keepFolders).toHaveBeenCalledTimes(1);
    lossOnPage.mockResolvedValue(null);
    expect(await createMountAction({ ...input, mountPath: " /cache  /srv,/my files " })).toEqual({ ok: true });
    expect(lossOnPage).toHaveBeenLastCalledWith(app, "deploy", ["/cache", "/srv", "/my files"]);
    expect(storage.keepFolders).toHaveBeenLastCalledWith(expect.anything(), ["/cache", "/srv", "/my files"], { volumeName: "app-cache" });
    expect((await createMountAction({ ...input, mountPath: "/srv /data" })).ok).toBe(false);
  });

  it("only saves it for a stack, strips extra fields, and never deploys", async () => {
    api.loadWorkspace.mockResolvedValue({ services: [{ ...app, kind: "compose" }], projects: [] });
    expect(await createMountAction({ ...input, serviceType: "compose", hostPath: "/host" })).toEqual({ ok: true });
    expect(api.createMount).toHaveBeenCalledWith({ ...input, serviceType: "compose" });
    expect(storage.keepFolders).not.toHaveBeenCalled();
  });

  it("says in the owner's words why storage can't be added", async () => {
    storage.keepFolders.mockRejectedValue(new Refusal("Shop doesn't start with its new storage, so nothing was changed."));
    expect(await createMountAction(input)).toEqual({ ok: false, error: "Shop doesn't start with its new storage, so nothing was changed." });
    storage.keepFolders.mockRejectedValue(new Error("connect ENOENT /var/run/docker.sock"));
    expect(await createMountAction(input)).toEqual({ ok: false, error: "Could not add mount." });
  });

  it("generates unique managed file sources, ignoring supplied source paths", async () => {
    const newFile = { ...input, type: "file" as const, filePath: "../../host", content: "" };
    expect(await createMountAction(newFile)).toEqual({ ok: true });
    expect(await createMountAction(newFile)).toEqual({ ok: true });
    const first = api.createMount.mock.calls[0][0];
    const second = api.createMount.mock.calls[1][0];
    expect(first).toEqual({
      serviceType: "application", serviceId: "owned-app", type: "file", mountPath: "/cache",
      filePath: expect.stringMatching(/^[a-f0-9-]+\.conf$/), content: "",
    });
    expect(first.filePath).not.toBe(second.filePath);
  });

  it.each([
    { ...input, mountPath: "/data/" },
    { ...input, mountPath: "relative" },
    { ...input, type: "bind" as const, hostPath: "/host" },
    { ...input, volumeName: "bad/name" },
    { ...input, type: "file" as const, content: "x".repeat(65537) },
  ])("rejects invalid creates before mutation", async (invalid) => {
    expect((await createMountAction(invalid)).ok).toBe(false);
    expect(api.createMount).not.toHaveBeenCalled();
    expect(storage.keepFolders).not.toHaveBeenCalled();
  });

  it("does not mutate when the service is outside the user's tree", async () => {
    api.listMounts.mockRejectedValue(new Error("unowned service"));
    expect((await createMountAction(input)).ok).toBe(false);
    expect((await updateMountAction("application", "other", volume.mountId, {})).ok).toBe(false);
    expect((await removeMountAction("application", "other", volume.mountId)).ok).toBe(false);
    expect(api.createMount).not.toHaveBeenCalled();
    expect(api.updateMount).not.toHaveBeenCalled();
    expect(api.removeMount).not.toHaveBeenCalled();
  });

  it("requires the mount to belong to the supplied service for edit and remove", async () => {
    expect((await updateMountAction("application", "owned-app", "another-mount", {})).ok).toBe(false);
    expect((await removeMountAction("application", "owned-app", "another-mount")).ok).toBe(false);
    expect(api.updateMount).not.toHaveBeenCalled();
    expect(api.removeMount).not.toHaveBeenCalled();
  });

  it("keeps binds read-only even for forged action requests", async () => {
    api.listMounts.mockResolvedValue([{ ...volume, type: "bind" }]);
    expect((await updateMountAction("application", "owned-app", volume.mountId, {})).ok).toBe(false);
    expect((await removeMountAction("application", "owned-app", volume.mountId)).ok).toBe(false);
    expect(api.updateMount).not.toHaveBeenCalled();
    expect(api.removeMount).not.toHaveBeenCalled();
  });

  it("updates an owned file without accepting source, identity, or parent overrides", async () => {
    const patch = {
      content: "updated", filePath: "../../host", hostPath: "/host",
      mountId: "other-mount", applicationId: "other-app", serviceType: "compose",
    } as MountPatch;
    expect(await updateMountAction("application", "owned-app", file.mountId, patch)).toEqual({ ok: true });
    expect(api.updateMount).toHaveBeenCalledWith(file.mountId, {
      type: "file", mountPath: file.mountPath, filePath: file.filePath, content: "updated",
    });
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it("rejects duplicate paths on update and does not allow changing type", async () => {
    expect((await updateMountAction("application", "owned-app", file.mountId, { mountPath: "/data" })).ok).toBe(false);
    expect((await updateMountAction("application", "owned-app", volume.mountId, { type: "file" })).ok).toBe(false);
    expect(api.updateMount).not.toHaveBeenCalled();
  });

  it("removes only an owned mount and does not deploy", async () => {
    expect(await removeMountAction("application", "owned-app", volume.mountId)).toEqual({ ok: true });
    expect(api.removeMount).toHaveBeenCalledWith(volume.mountId);
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it("never returns upstream errors or file content", async () => {
    const secret = "private file content";
    const upstream = new Error(`backend failed: ${secret}`);
    api.listMounts.mockRejectedValueOnce(upstream);
    expect(await listMountsAction("application", "owned-app")).toEqual({ ok: false, error: "Could not load mounts." });
    api.createMount.mockRejectedValue(upstream);
    api.updateMount.mockRejectedValue(upstream);
    api.removeMount.mockRejectedValue(upstream);
    expect(await createMountAction({ ...input, type: "file", content: secret })).toEqual({ ok: false, error: "Could not add mount." });
    expect(await updateMountAction("application", "owned-app", file.mountId, { content: secret })).toEqual({ ok: false, error: "Could not update mount." });
    expect(await removeMountAction("application", "owned-app", volume.mountId)).toEqual({ ok: false, error: "Could not remove mount." });
  });

  it("preserves Next's session redirect control flow", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    api.listMounts.mockRejectedValue(redirect);
    api.unstable_rethrow.mockImplementation(() => { throw redirect; });
    await expect(createMountAction(input)).rejects.toBe(redirect);
  });
});
