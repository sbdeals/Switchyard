import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), role: vi.fn(), selection: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/dokploy", () => ({
  verifySessionForRequest: vi.fn(async () => ({ tree: [{ projectId: "project", environments: [{ environmentId: "source" }] }] })),
  withVerifiedSession: (_principal: unknown, run: () => Promise<void>) => run(),
  roleForSession: mocks.role,
}));
vi.mock("@/lib/environment-duplicate-server", () => ({
  executeEnvironmentDuplicate: mocks.execute,
  previewSelection: mocks.selection,
  duplicateOptions: (input: unknown) => {
    if (!input) throw new Error("Invalid options");
    return input;
  },
  duplicateError: () => "Could not duplicate the environment.",
}));

import { POST } from "../app/api/environments/duplicate/route";

function request(fingerprint = "a".repeat(64), headers: Record<string, string> = { origin: "http://dashboard.test" }) {
  return new Request("http://dashboard.test/api/environments/duplicate", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "switchyard_session=test", ...headers },
    body: JSON.stringify({ options: { projectId: "project", sourceEnvironmentId: "source", name: "staging" }, fingerprint }),
  });
}

beforeEach(() => {
  mocks.execute.mockReset();
});

describe("duplicate environment stream", () => {
  it("requires a visible service selection and edit access before forking a preview", async () => {
    const preview = { serviceIds: ["app"], label: "PR #42", ttlHours: 72 };
    const fork = () => POST(new Request("http://dashboard.test/api/environments/duplicate", {
      method: "POST", headers: { origin: "http://dashboard.test", "content-type": "application/json" },
      body: JSON.stringify({
        options: { projectId: "project", sourceEnvironmentId: "source", name: "review", preview },
        fingerprint: "a".repeat(64),
      }),
    }));
    mocks.selection.mockReturnValueOnce(undefined).mockReturnValue(new Map([["app", "application"]]));
    mocks.role.mockResolvedValueOnce("member").mockResolvedValueOnce("editor");
    expect((await fork()).status).toBe(403);
    expect((await fork()).status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
    const response = await fork();
    expect(response.status).toBe(200);
    await response.text();
    expect(mocks.execute.mock.calls[0][0].preview).toEqual(preview);
  });

  it.each<Record<string, string>>([
    {}, { origin: "https://other.test" }, { origin: "null" }, { origin: "invalid" },
    { "sec-fetch-site": "cross-site", origin: "http://dashboard.test" },
    { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" },
  ])("refuses an unverified mutation before parsing the body even without the proxy: %j", async (headers) => {
    const req = request(undefined, headers);
    const response = await POST(req);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "forbidden" });
    expect(req.bodyUsed).toBe(false);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each<Record<string, string>>([
    { origin: "https://dash.test", "x-forwarded-host": "dash.test, internal" },
    { origin: "https://dash.test", host: "internal", "sec-fetch-site": "same-origin" },
    { origin: "http://dashboard.test", host: "internal" },
  ])("accepts a verified dashboard origin behind a reverse proxy: %j", async (headers) => {
    const response = await POST(request(undefined, headers));
    expect(response.status).toBe(200);
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it("requires a valid preflight fingerprint", async () => {
    expect((await POST(request("invalid"))).status).toBe(400);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("sends newline-delimited progress", async () => {
    mocks.execute.mockImplementation(async (_options, _fingerprint, emit) => {
      emit({ type: "environment", environmentId: "target" });
      emit({ type: "done", failed: 0, environmentId: "target" });
    });
    const response = await POST(request());
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    expect((await response.text()).trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { type: "environment", environmentId: "target" },
      { type: "done", failed: 0, environmentId: "target" },
    ]);
  });

  it("completes the server operation after a disconnected client without writing to a closed stream", async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    let completed = false;
    mocks.execute.mockImplementation(async (_options, _fingerprint, emit) => {
      emit({ type: "environment", environmentId: "target" });
      await gate;
      emit({ type: "done", failed: 0, environmentId: "target" });
      completed = true;
    });
    const response = await POST(request());
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    resume();
    await vi.waitFor(() => expect(completed).toBe(true));
  });

  it("reports an execution failure without leaking the backend body", async () => {
    mocks.execute.mockRejectedValue(new Error("SECRET=must-never-leak"));
    const response = await POST(request());
    expect(await response.text()).toBe('{"type":"error","error":"Could not duplicate the environment."}\n');
  });
});
