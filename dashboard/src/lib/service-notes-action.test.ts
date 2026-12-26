import { beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_rethrow } from "next/navigation";
import { loadWorkspace, request, updateServiceNotes, type Service } from "./dokploy";
import { saveServiceNotesAction, saveServiceRoleAction } from "../app/actions";
import { parseServiceDescription, serializeServiceDescription } from "./service-notes";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ unstable_rethrow: vi.fn() }));
vi.mock("@/lib/project-settings-server", () => ({}));
vi.mock("@/lib/dokploy", () => ({
  request: vi.fn(),
  loadWorkspace: vi.fn(),
  updateServiceNotes: vi.fn(),
}));

const owned = { id: "owned", kind: "database", engine: "postgres" } as Service;
const failure = { ok: false, error: "Could not save service notes. Please try again." };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(request).mockResolvedValue({ role: "editor" });
  vi.mocked(loadWorkspace).mockResolvedValue({ services: [owned], projects: [] });
  vi.mocked(updateServiceNotes).mockResolvedValue();
});

it.each(["member", "viewer", "unexpected", null, ["admin"]])("blocks service description writes for role %j", async (role) => {
  vi.mocked(request).mockResolvedValue({ role });
  expect(await saveServiceNotesAction("owned", "note")).toEqual(failure);
  expect(await saveServiceRoleAction("owned", "ai")).toMatchObject({ ok: false });
  expect(loadWorkspace).not.toHaveBeenCalled();
  expect(updateServiceNotes).not.toHaveBeenCalled();
});

it("keeps drafts recoverable on a session expiry while checking permissions", async () => {
  vi.mocked(request).mockRejectedValue(Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/api/session/expired;307;",
  }));
  for (const result of [await saveServiceNotesAction("owned", "draft"), await saveServiceRoleAction("owned", "ai")]) {
    expect(result).toMatchObject({ ok: false, code: "unauthenticated" });
  }
  expect(updateServiceNotes).not.toHaveBeenCalled();
});

it("refuses ambiguous targets for both fields", async () => {
  vi.mocked(loadWorkspace).mockResolvedValue({ services: [owned, owned], projects: [] });
  expect(await saveServiceNotesAction("owned", "note")).toEqual(failure);
  expect(await saveServiceRoleAction("owned", "ai")).toMatchObject({ ok: false });
  expect(updateServiceNotes).not.toHaveBeenCalled();
});

it("keeps both fields when a role and notes change concurrently", async () => {
  let description = "old";
  vi.mocked(loadWorkspace).mockImplementation(async () => ({ services: [{ ...owned, description }], projects: [] }));
  vi.mocked(updateServiceNotes).mockImplementation(async (_, value) => { description = value; });
  expect(await Promise.all([saveServiceNotesAction("owned", "new"), saveServiceRoleAction("owned", "worker")]))
    .toEqual([{ ok: true }, { ok: true }]);
  expect(parseServiceDescription(description)).toEqual({ notes: "new", role: "worker" });
});

describe("saveServiceNotesAction", () => {
  it("preserves the current role when editing or clearing notes without reducing the note limit", async () => {
    const service = { ...owned, description: serializeServiceDescription({ notes: "Before", role: "dashboard" }) };
    vi.mocked(loadWorkspace).mockResolvedValue({ services: [service], projects: [] });
    for (const notes of ["x".repeat(500), ""]) {
      await saveServiceNotesAction("owned", notes);
      const description = vi.mocked(updateServiceNotes).mock.lastCall![1];
      expect(parseServiceDescription(description)).toEqual({ notes, role: "dashboard" });
    }
  });

  it("resolves the owned service and normalizes notes", async () => {
    expect(await saveServiceNotesAction("owned", "  first\r\n<script>text</script>  ")).toEqual({ ok: true });
    expect(updateServiceNotes).toHaveBeenCalledWith(owned, "first\n<script>text</script>");
  });

  it("caps direct action input at 500 characters", async () => {
    await saveServiceNotesAction("owned", "x".repeat(600));
    expect(updateServiceNotes).toHaveBeenCalledWith(owned, "x".repeat(500));
  });

  it("allows clearing notes", async () => {
    await saveServiceNotesAction("owned", " \n ");
    expect(updateServiceNotes).toHaveBeenCalledWith(owned, "");
  });

  it("rejects a service outside the current workspace before writing", async () => {
    expect(await saveServiceNotesAction("someone-elses-service", "note")).toEqual(failure);
    expect(updateServiceNotes).not.toHaveBeenCalled();
  });

  it.each([
    [null, "note"],
    ["", "note"],
    ["  ", "note"],
    ["owned", null],
    ["owned", { description: "note" }],
  ])("rejects malformed input without loading or writing the workspace", async (id, notes) => {
    expect(await saveServiceNotesAction(id as string, notes as string)).toEqual(failure);
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(updateServiceNotes).not.toHaveBeenCalled();
  });

  it("fails closed when ownership cannot be checked", async () => {
    vi.mocked(loadWorkspace).mockRejectedValue(new Error("Private backend details"));
    expect(await saveServiceNotesAction("owned", "note")).toEqual(failure);
    expect(updateServiceNotes).not.toHaveBeenCalled();
  });

  it("returns a generic error for upstream failures", async () => {
    vi.mocked(updateServiceNotes).mockRejectedValue(new Error("Private backend details"));
    expect(await saveServiceNotesAction("owned", "note")).toEqual(failure);
  });

  it("preserves Next authentication redirects", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    vi.mocked(loadWorkspace).mockRejectedValue(redirect);
    vi.mocked(unstable_rethrow).mockImplementation(() => { throw redirect; });
    await expect(saveServiceNotesAction("owned", "note")).rejects.toBe(redirect);
    expect(updateServiceNotes).not.toHaveBeenCalled();
  });
});

describe("saveServiceRoleAction", () => {
  it("updates and clears only the role, preserving the latest uncapped description byte for byte", async () => {
    const notes = `  First\r\n${"n".repeat(600)}\r\n `;
    const service = { ...owned, description: notes };
    vi.mocked(loadWorkspace).mockResolvedValue({ services: [service], projects: [] });
    for (const role of ["ai", "worker", null] as const) {
      expect(await saveServiceRoleAction("owned", role)).toEqual({ ok: true });
      service.description = vi.mocked(updateServiceNotes).mock.lastCall![1];
      expect(parseServiceDescription(service.description)).toEqual({ notes, role });
    }
    expect(service.description).toBe(notes);
  });

  it.each(["admin", "auto", "", "__proto__", undefined, { role: "ai" }])("rejects invalid role %j", async (role) => {
    expect(await saveServiceRoleAction("owned", role as "ai")).toMatchObject({ ok: false });
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(updateServiceNotes).not.toHaveBeenCalled();
  });

  it("requires workspace ownership and hides upstream failures", async () => {
    expect(await saveServiceRoleAction("other", "ai")).toMatchObject({ ok: false });
    expect(updateServiceNotes).not.toHaveBeenCalled();
    vi.mocked(updateServiceNotes).mockRejectedValue(new Error("Private backend details"));
    expect(await saveServiceRoleAction("owned", null)).toEqual({
      ok: false, error: "Could not save service role. Please try again.",
    });
  });
});
