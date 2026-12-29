import { rootCertificates } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const authorize = vi.hoisted(() => vi.fn());
vi.mock("../core/owner", () => ({ ownerOrRefusal: authorize }));

import { GET, POST } from "@/app/api/agent/computer-use/route";
import { all, closeDb } from "../core/db";
import { secretValues } from "../core/vault";
import { changeController, listControllers, withController } from "./settings";

const path = "https://switchyard.test/api/agent/computer-use";
const send = (body: unknown) => POST(new Request(path, { method: "POST", body: JSON.stringify(body) }));
const connection = {
  origin: "https://noca.example.test:8443",
  token: "only-a-test-placeholder-for-a-token",
  ca: rootCertificates[0]!.trim(),
};
const connect = { action: "connect", controller: "computer", name: "Lab desktop", consent: true, ...connection };

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "computer-settings-test");
  authorize.mockResolvedValue({ name: "Ada", email: "ada@example.test", role: "owner" });
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); authorize.mockReset(); });

describe("Computer access in Settings", () => {
  it.each([401, 403, 503])("requires a current owner session, including in recovery (%i)", async (status) => {
    authorize.mockImplementation(async () => new Response(null, { status }));
    expect((await GET(new Request(path))).status).toBe(status);
    expect((await send(connect)).status).toBe(status);
    for (const [, options] of authorize.mock.calls) expect(options?.lastKnown).toBeFalsy();
    expect(listControllers()).toEqual([]);
  });

  it("starts off, requires explicit consent and validates the controller before saving", async () => {
    expect(await (await GET(new Request(path))).json()).toEqual([]);
    for (const invalid of [
      { action: "install" }, { consent: "true" }, { controller: "anything" }, { name: "PC\nRun this" },
      { origin: "http://example.test" }, { token: "a b" }, { ca: "not a certificate" },
    ]) {
      const response = await send({ ...connect, ...invalid });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(connection.token);
    }
    expect(secretValues()).toEqual([]);
  });

  it("keeps credentials in the vault and out of the settings API and Activity", async () => {
    const response = await send(connect);
    expect(response.status).toBe(200);
    const [{ revision }] = listControllers();
    const expected = [{ controller: "computer", name: "Lab desktop", revision: expect.any(String) }];
    expect(await response.json()).toEqual(expected);
    const read = await GET(new Request(path));
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual(expected);
    expect(secretValues()).toContain(connection.token);
    await withController("computer", revision, async (target) => { expect(target).toEqual(connection); });
    const stored = JSON.stringify([all("SELECT * FROM secrets"), all("SELECT * FROM activity")]);
    expect(stored).toContain("computer.access");
    for (const value of Object.values(connection)) expect(stored).not.toContain(value);
  });

  it("revokes in-flight and queued work only for this controller, even after reconnection", async () => {
    changeController(connect);
    changeController({ ...connect, controller: "terminal", token: "another-placeholder" });
    const [desktop, terminal] = listControllers();
    const disconnect = { action: "disconnect", controller: "computer", revision: desktop.revision };
    expect((await send(connect)).status).toBe(409);
    expect((await send({ ...disconnect, revision: terminal.revision })).status).toBe(409);
    const interrupted = withController("computer", desktop.revision, async (_, signal) => {
      changeController(disconnect);
      expect(signal.aborted).toBe(true);
      return "late response";
    });
    await expect(interrupted).rejects.toMatchObject({ status: 409 });
    expect(listControllers()).toEqual([terminal]);
    expect(secretValues()).not.toContain(connection.token);
    await expect(withController("terminal", terminal.revision, async (c) => c.token)).resolves.toBe("another-placeholder");
    changeController(connect);
    expect(listControllers()[0].revision).not.toBe(desktop.revision);
    expect((await send(disconnect)).status).toBe(409);
    const run = vi.fn();
    await expect(withController("computer", desktop.revision, run)).rejects.toMatchObject({ status: 409 });
    expect(run).not.toHaveBeenCalled();
  });
});
