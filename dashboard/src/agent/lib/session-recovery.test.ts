import { beforeEach, describe, expect, it, vi } from "vitest";
import { redirect } from "next/navigation";
import { UnrecognizedActionError } from "next/dist/client/components/unrecognized-action-error";
import { callAction, OTHER_PAGE_MESSAGE, PAGE_TOO_OLD_MESSAGE, SESSION_EXPIRED_MESSAGE, signInHref } from "./action-call";
import { sessionExpiredResult } from "./session-action-error";
import {
  createProjectAction, updateApplicationAction, createSecurityAction,
  loadServiceEnvAction, loadComposeFileAction, loadServiceCommandsAction, loadServiceWebhookAction,
} from "@/agent/app/actions";
import { getDatabaseConnectionAction } from "@/agent/app/db-connect-actions";

const mocks = vi.hoisted(() => ({
  createProject: vi.fn(),
  requireServiceOwnership: vi.fn(),
  updateApplication: vi.fn(),
  assertApplicationAccess: vi.fn(),
  createSecurity: vi.fn(),
  getServiceEnvironment: vi.fn(),
  getServiceComposeFile: vi.fn(),
  getServiceCommands: vi.fn(),
  getServiceWebhook: vi.fn(),
  getDatabasePassword: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/agent/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("@/agent/lib/dokploy", () => mocks);

const expired = { ok: false, error: SESSION_EXPIRED_MESSAGE, code: "unauthenticated" };

beforeEach(() => vi.resetAllMocks());

describe("server action recovery", () => {
  const actions = [
    { name: "ordinary mutation", run: () => createProjectAction("draft name"), source: mocks.createProject },
    { name: "sensitive mutation", run: () => updateApplicationAction("app", { command: "draft command" }), source: mocks.requireServiceOwnership },
    { name: "security mutation", run: () => createSecurityAction("app", "user", "test-password"), source: mocks.assertApplicationAccess },
    { name: "env loader", run: () => loadServiceEnvAction("application", "app"), source: mocks.getServiceEnvironment },
    { name: "compose loader", run: () => loadComposeFileAction("compose"), source: mocks.getServiceComposeFile },
    { name: "command loader", run: () => loadServiceCommandsAction("application", "app"), source: mocks.getServiceCommands },
    { name: "webhook loader", run: () => loadServiceWebhookAction("app"), source: mocks.getServiceWebhook },
    { name: "database credential loader", run: () => getDatabaseConnectionAction("postgres", "db"), source: mocks.getDatabasePassword },
  ];

  describe.each(["/login", "/api/session/expired"])("auth redirect to %s", (path) => {
    it.each(actions)("returns a recoverable result for $name", async ({ run, source }) => {
      source.mockImplementation(() => redirect(path));
      expect(await run()).toEqual(expired);
      expect(mocks.updateApplication).not.toHaveBeenCalled();
      expect(mocks.createSecurity).not.toHaveBeenCalled();
    });
  });

  it.each(actions)("preserves other redirect control flow for $name", async ({ run, source }) => {
    source.mockImplementation(() => redirect("/other"));
    await expect(run()).rejects.toMatchObject({ digest: expect.stringContaining(";/other;") });
  });

  it("does not mistake ordinary errors or arbitrary redirect targets for auth expiry", () => {
    expect(sessionExpiredResult(new Error("NEXT_REDIRECT"))).toBeNull();
    try { redirect("https://evil.com/login"); } catch (error) {
      expect(sessionExpiredResult(error)).toBeNull();
    }
  });
});

describe("client recovery contract", () => {
  it.each(["result", "proxy rejection"])("notifies expiry for a %s and permits retry", async (mode) => {
    const notify = vi.fn();
    const action = vi.fn();
    if (mode === "result") action.mockResolvedValueOnce(expired);
    else action.mockRejectedValueOnce(new Error(SESSION_EXPIRED_MESSAGE));
    action.mockResolvedValueOnce({ ok: true });
    expect(await callAction(action, notify, "No answer.")).toEqual(expired);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await callAction(action, notify, "No answer.")).toEqual({ ok: true });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("leaves a refusal and a redirect of Next as they are", async () => {
    const notify = vi.fn();
    await expect(callAction(async () => redirect("/other"), notify, "No answer.")).rejects.toThrow("NEXT_REDIRECT");
    expect(await callAction(async () => ({ ok: false, error: "Invalid value" }), notify, "No answer."))
      .toEqual({ ok: false, error: "Invalid value" });
    expect(notify).not.toHaveBeenCalled();
  });

  // Thrown on, it would take away the form and all that was typed into it.
  it.each([
    ["nobody answers", new TypeError("Failed to fetch"), "No answer."],
    ["the page is from before an update", new UnrecognizedActionError("Server Action was not found"), PAGE_TOO_OLD_MESSAGE],
    ["the request seems to come from another page", new Error(OTHER_PAGE_MESSAGE), OTHER_PAGE_MESSAGE],
  ])("gives the form a sentence to show when %s", async (_when, thrown, error) => {
    const notify = vi.fn();
    expect(await callAction(async () => { throw thrown; }, notify, "No answer.")).toEqual({ ok: false, error });
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["//evil.com", "https://evil.com", "/a/..//evil.com", "/login", "/a/../login"])(
    "uses the canonical safe next path for %s", (value) => {
      expect(new URL(signInHref(value), "http://localhost").searchParams.get("next")).toBe("/");
    },
  );
});
