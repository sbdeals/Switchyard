import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readApplicationPortDiagnosis: vi.fn(),
  applyDetectedApplicationPort: vi.fn(),
  revalidatePath: vi.fn(),
  expired: { ok: false, error: "Session expired.", code: "unauthenticated" },
}));
vi.mock("server-only", () => ({}));
vi.mock("./runtime-port-diagnosis.server", () => ({
  ...mocks,
  PortDiagnosisError: class extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
}));
vi.mock("./api-auth", () => ({
  apiSessionFailure: (error: unknown) => error === mocks.expired
    ? Response.json(mocks.expired, { status: 401 }) : null,
}));
vi.mock("./session-action-error", () => ({
  sessionExpiredResult: (error: unknown) => error === mocks.expired ? mocks.expired : null,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error;
  },
}));

import { GET } from "../app/api/services/port-diagnosis/route";
import { applyDetectedApplicationPortAction } from "../app/port-diagnosis-actions";
import { PortDiagnosisError } from "./runtime-port-diagnosis.server";

const request = (query = "applicationId=app-1") => new Request(`http://localhost/api/services/port-diagnosis?${query}`);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.readApplicationPortDiagnosis.mockResolvedValue([{ domainId: "domain-1", listeningPort: 5006, routedPort: 3000 }]);
  mocks.applyDetectedApplicationPort.mockResolvedValue(undefined);
});

describe("runtime diagnosis route", () => {
  it("uses the authorized reader and disables caching", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(mocks.readApplicationPortDiagnosis).toHaveBeenCalledWith("app-1");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ diagnoses: [{ domainId: "domain-1", listeningPort: 5006, routedPort: 3000 }] });
  });

  it.each(["", "applicationId=app-1&applicationId=app-2", "applicationId=app-1&app=foreign"])("rejects invalid query structure: %s", async (query) => {
    expect((await GET(request(query))).status).toBe(400);
    expect(mocks.readApplicationPortDiagnosis).not.toHaveBeenCalled();
  });

  it("preserves session expiration and controlled validation errors", async () => {
    mocks.readApplicationPortDiagnosis.mockRejectedValueOnce(mocks.expired);
    expect((await GET(request())).status).toBe(401);
    mocks.readApplicationPortDiagnosis.mockRejectedValueOnce(new PortDiagnosisError("Invalid application ID.", 400));
    expect((await GET(request())).status).toBe(400);
  });

  it("does not leak backend credentials or log output on error", async () => {
    mocks.readApplicationPortDiagnosis.mockRejectedValue(new Error("TOKEN=private-value"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Runtime port diagnosis unavailable.", code: "unavailable" });
  });
});

describe("port fix action", () => {
  it("delegates to the authorized current-evidence mutation and revalidates", async () => {
    expect(await applyDetectedApplicationPortAction("app-1", "domain-1", 5006, 3000)).toEqual({ ok: true });
    expect(mocks.applyDetectedApplicationPort).toHaveBeenCalledWith("app-1", "domain-1", 5006, 3000);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/");
  });

  it("returns stale hint feedback without revalidating", async () => {
    mocks.applyDetectedApplicationPort.mockRejectedValue(new PortDiagnosisError("The port hint has changed.", 409));
    expect(await applyDetectedApplicationPortAction("app-1", "domain-1", 5006, 3000)).toEqual({ ok: false, error: "The port hint has changed." });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("preserves recoverable session expiration", async () => {
    mocks.applyDetectedApplicationPort.mockRejectedValue(mocks.expired);
    expect(await applyDetectedApplicationPortAction("app-1", "domain-1", 5006, 3000)).toEqual(mocks.expired);
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("preserves framework control flow", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    mocks.applyDetectedApplicationPort.mockRejectedValue(redirect);
    await expect(applyDetectedApplicationPortAction("app-1", "domain-1", 5006, 3000)).rejects.toBe(redirect);
  });

  it("hides unexpected backend errors", async () => {
    mocks.applyDetectedApplicationPort.mockRejectedValue(new Error("TOKEN=private-value"));
    expect(await applyDetectedApplicationPortAction("app-1", "domain-1", 5006, 3000)).toEqual({ ok: false, error: "Could not update the domain port." });
  });
});
