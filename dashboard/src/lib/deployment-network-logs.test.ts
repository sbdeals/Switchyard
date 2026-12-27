import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";

const { openFile } = vi.hoisted(() => ({ openFile: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("node:fs/promises", () => ({ open: openFile }));

import { ACCESS_LOG_MAX_BYTES, ACCESS_LOG_MOUNT, LEGACY_ACCESS_LOG_MOUNT, readDeploymentNetworkLogs } from "./deployment-network-logs";

const service = (overrides: Record<string, unknown> = {}) => ({
  id: "app", kind: "application", appName: "owned", serverId: null, env: "TOKEN=private-env-secret", gitUrl: null, repository: null, registryUrl: null, webhookUrl: null,
  domains: [{ host: "app.example.test", path: "/", uniqueConfigKey: 7 }],
  deployments: [{ deploymentId: "deploy", status: "done", startedAt: "2026-01-01T12:00:00.000Z", createdAt: "2026-01-01T11:59:00Z" }], ...overrides,
}) as Service;
const line = (path = "/ok") => JSON.stringify({ StartUTC: "2026-01-01T12:00:01.000Z", RequestMethod: "GET", RequestPath: path, DownstreamStatus: 200, RequestHost: "app.example.test", RouterName: "owned-router-7@file", ServiceName: "owned-service-7@file" });
const close = vi.fn();
function mockFile(text: string, size = Buffer.byteLength(text)) {
  const read = vi.fn(async (buffer: Buffer) => { const bytesRead = buffer.write(text); return { bytesRead }; });
  openFile.mockResolvedValue({ stat: async () => ({ size, isFile: () => true }), read, close });
  return read;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_NETWORK_LOGS", "1");
  vi.stubEnv("SWITCHYARD_NETWORK_LOGS_PATH", undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("bounded deployment HTTP log reader", () => {
  it("requires explicit operator opt-in before any filesystem access", async () => {
    vi.stubEnv("SWITCHYARD_NETWORK_LOGS", "");
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("disabled");
    expect(openFile).not.toHaveBeenCalled();
  });

  it.each(["remote", undefined])("rejects remote/unknown servers: %s", async (serverId) => {
    expect((await readDeploymentNetworkLogs(service({ serverId }), "deploy")).state).toBe("unsupported");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("never reads without deployment timing or route ownership", async () => {
    expect((await readDeploymentNetworkLogs(service(), "foreign")).state).toBe("unavailable");
    expect((await readDeploymentNetworkLogs(service({ domains: [] }), "deploy")).state).toBe("unsupported");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("does not attribute unbounded future traffic to a failed build without a finish", async () => {
    const failed = service({ deployments: [{ deploymentId: "deploy", status: "error", startedAt: "2026-01-01T12:00:00Z", finishedAt: null }] });
    expect((await readDeploymentNetworkLogs(failed, "deploy")).state).toBe("unavailable");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens only the dedicated mount read-only, rejects symlinks/FIFOs, and closes the descriptor", async () => {
    mockFile(`${line("/private-env-secret?token=query-secret")}\n`);
    const result = await readDeploymentNetworkLogs(service(), "deploy");
    expect(openFile).toHaveBeenCalledWith(ACCESS_LOG_MOUNT, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    expect(result.state).toBe("ready");
    expect(result.entries[0].path).toBe("/***");
    expect(result.since).toBe("2026-01-01T12:00:00.000Z");
    expect(JSON.stringify(result)).not.toContain("private-env-secret");
    expect(close).toHaveBeenCalledTimes(1);
    openFile.mockResolvedValue({ stat: async () => ({ isFile: () => false }), close });
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("unavailable");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("falls back to the legacy mount only when the dedicated default does not exist", async () => {
    mockFile(`${line()}\n`);
    openFile.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("ready");
    expect(openFile.mock.calls.map(([path]) => path)).toEqual([ACCESS_LOG_MOUNT, LEGACY_ACCESS_LOG_MOUNT]);
    expect(openFile).toHaveBeenLastCalledWith(LEGACY_ACCESS_LOG_MOUNT, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  });

  it.each([ACCESS_LOG_MOUNT, LEGACY_ACCESS_LOG_MOUNT])("honors an explicit known mount: %s", async (path) => {
    vi.stubEnv("SWITCHYARD_NETWORK_LOGS_PATH", path);
    mockFile(`${line()}\n`);
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("ready");
    expect(openFile.mock.calls.map(([opened]) => opened)).toEqual([path]);
  });

  it.each(["EACCES", "ELOOP", "ENOTDIR"])("does not hide dedicated mount errors with legacy logs: %s", async (code) => {
    openFile.mockRejectedValue(Object.assign(new Error("unavailable"), { code }));
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("unavailable");
    expect(openFile.mock.calls.map(([path]) => path)).toEqual([ACCESS_LOG_MOUNT]);
  });

  it("does not fall back when an explicit path is missing", async () => {
    vi.stubEnv("SWITCHYARD_NETWORK_LOGS_PATH", ACCESS_LOG_MOUNT);
    openFile.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("unavailable");
    expect(openFile).toHaveBeenCalledTimes(1);
  });

  it.each(["/etc/passwd", "/var/log/switchyard-traefik-access/../acme.json", "/var/log/switchyard-traefik-access/access.log\n", "access.log", " "])("rejects paths outside the known mounts before reading: %s", async (path) => {
    vi.stubEnv("SWITCHYARD_NETWORK_LOGS_PATH", path);
    expect((await readDeploymentNetworkLogs(service(), "deploy")).state).toBe("unavailable");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("limits bytes and drops incomplete first/last lines", async () => {
    const read = mockFile(`incomplete record\n${line()}\n${line("/not-complete")}`, ACCESS_LOG_MAX_BYTES + 12);
    const result = await readDeploymentNetworkLogs(service(), "deploy");
    expect(read).toHaveBeenCalledWith(expect.any(Buffer), 0, ACCESS_LOG_MAX_BYTES, 12);
    expect(result.entries.map((row) => row.path)).toEqual(["/ok"]);
    expect(result.truncated).toBe(true);
  });

  it("says that the server started a new log instead of showing the old one as live", async () => {
    const files = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const folder = await files.mkdtemp(join(tmpdir(), "access-log-"));
    const path = join(folder, "access.log");
    try {
      await files.writeFile(path, `${line("/old")}\n`);
      const mounted = await files.open(path);
      openFile.mockResolvedValue({ stat: () => mounted.stat(), read: mounted.read.bind(mounted), close });
      expect((await readDeploymentNetworkLogs(service(), "deploy")).entries.map((row) => row.path)).toEqual(["/old"]);
      await files.writeFile(`${path}.new`, `${line("/new")}\n`);
      await files.rename(`${path}.new`, path);
      expect(await readDeploymentNetworkLogs(service(), "deploy")).toMatchObject({
        state: "unavailable", entries: [], message: expect.stringContaining("Run switchyard up on the server"),
      });
      expect(close).toHaveBeenCalledTimes(2);
      await mounted.close();
    } finally {
      await files.rm(folder, { recursive: true });
    }
  });

  it("returns a safe empty state when the mount or file permissions are unavailable", async () => {
    openFile.mockRejectedValue(new Error("private host path credential=password"));
    const result = await readDeploymentNetworkLogs(service(), "deploy");
    expect(result.state).toBe("unavailable");
    expect(result.entries).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("credential=password");
  });
});
