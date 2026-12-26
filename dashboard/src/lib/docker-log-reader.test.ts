import { beforeEach, describe, expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({
  listContainers: vi.fn(),
  logs: vi.fn(),
  getContainer: vi.fn(),
  inspect: vi.fn(),
  exec: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    listContainers = docker.listContainers;
    getContainer = docker.getContainer;
  },
}));

import { findContainerId, followLogs, readRecentLogs, runExec } from "./docker";

beforeEach(() => {
  vi.resetAllMocks();
  docker.listContainers.mockResolvedValue([{ Id: "test-id", Names: ["/logs-download-test.1.abc"], Labels: { "com.docker.swarm.service.name": "logs-download-test" } }]);
  docker.getContainer.mockReturnValue({ logs: docker.logs, inspect: docker.inspect, exec: docker.exec });
});

describe("readRecentLogs exports", () => {
  it("rejects mixed ownership labels and incomplete legacy task names", async () => {
    docker.listContainers.mockResolvedValue([
      { Id: "wrong", Names: ["/app"], Labels: { "com.docker.compose.project": "app", "com.docker.stack.namespace": "other" } },
      { Id: "suffix", Names: ["/app.1.abc.foreign"], Labels: {} },
    ]);
    expect(await findContainerId("app")).toBeNull();
    docker.listContainers.mockResolvedValue([{ Id: "legacy", Names: ["/app.1.abc"], Labels: {} }]);
    expect(await findContainerId("app")).toBe("legacy");
  });

  it("supplies runtime masks without exposing environment fields in log records", async () => {
    const app = "logs-download-test";
    docker.inspect.mockResolvedValue({ Id: "test-id", Config: {
      Labels: { "com.docker.swarm.service.name": app },
      Env: ["TOKEN=runtime-canary", "DB_PASSWORD=42", "NODE_ENV=production"],
    } });
    docker.logs.mockResolvedValue(Buffer.from("2026-10-26T12:34:56.000Z ready\n"));
    const onSecrets = vi.fn();
    const result = await readRecentLogs(app, 1, new Set([app]), onSecrets);
    expect(onSecrets).toHaveBeenCalledWith(expect.arrayContaining(["runtime-canary", "42"]));
    expect(JSON.stringify(result)).not.toContain("canary");
  });

  it("fails closed before logs and exec when the selected container cannot be verified", async () => {
    const app = "logs-download-test";
    docker.inspect.mockResolvedValue({ Id: "test-id", Config: {
      Labels: { "com.docker.swarm.service.name": app, "com.docker.compose.project": "other" },
      Env: ["TOKEN=runtime-canary"],
    } });
    const onSecrets = vi.fn();
    await expect(readRecentLogs(app, 1, new Set([app]), onSecrets)).rejects.toThrow("Cannot verify runtime");
    await expect(followLogs(app, 1, new Set([app]), onSecrets)).rejects.toThrow("Cannot verify runtime");
    await expect(runExec(app, ["echo"], { onSecrets })).rejects.toThrow("Cannot verify runtime");
    expect(onSecrets).not.toHaveBeenCalled();
    expect(docker.logs).not.toHaveBeenCalled();
    expect(docker.exec).not.toHaveBeenCalled();
  });

  it("guards the Docker lookup with the supplied ownership set", async () => {
    expect(await readRecentLogs("other-app", 1000, new Set(["logs-download-test"]))).toEqual([]);
    expect(docker.listContainers).not.toHaveBeenCalled();
    expect(docker.logs).not.toHaveBeenCalled();
  });

  it("passes the bounded tail to Docker and keeps timestamp and stream metadata", async () => {
    const body = Buffer.from("2026-10-26T12:34:56.000Z failed\n");
    const header = Buffer.alloc(8);
    header[0] = 2;
    header.writeUInt32BE(body.length, 4);
    docker.logs.mockResolvedValue(Buffer.concat([header, body]));
    expect(await readRecentLogs("logs-download-test", 1000, new Set(["logs-download-test"]))).toEqual([
      { ts: Date.parse("2026-10-26T12:34:56.000Z"), text: "failed", stream: "stderr" },
    ]);
    expect(docker.logs).toHaveBeenCalledWith({ follow: false, stdout: true, stderr: true, tail: 1000, timestamps: true });
  });

  it("returns an empty log when no running container exists", async () => {
    docker.listContainers.mockResolvedValue([]);
    expect(await readRecentLogs("logs-download-test")).toEqual([]);
    expect(docker.logs).not.toHaveBeenCalled();
  });
});
