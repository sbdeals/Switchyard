import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOYMENT_RUNTIME_BYTE_LIMIT, DEPLOYMENT_RUNTIME_CONTAINER_LIMIT } from "./deployment-runtime-logs";

const docker = vi.hoisted(() => ({ listContainers: vi.fn(), inspect: vi.fn(), getContainer: vi.fn(), dial: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class {
  listContainers = docker.listContainers;
  getContainer = docker.getContainer;
  modem = { dial: docker.dial };
} }));

import { readDeploymentRuntimeLogs } from "./docker";

const since = Date.parse("2026-11-01T10:00:00.500Z");
const until = Date.parse("2026-11-01T10:10:00.500Z");
const window = { since, until, containersUntil: until, live: false };
const allowed = new Set(["owned"]);
const owned = { Id: "retained", Names: ["/owned.1.retained"], Created: Math.floor(since / 1000) + 1, Labels: { "com.docker.swarm.service.name": "owned" } };
const info = { Created: new Date(since + 1000).toISOString(), Name: "/owned.1.retained", Config: { Labels: owned.Labels } };

beforeEach(() => {
  vi.resetAllMocks();
  docker.listContainers.mockResolvedValue([owned]);
  docker.getContainer.mockReturnValue({ inspect: docker.inspect });
  docker.inspect.mockResolvedValue(info);
  docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([
    Buffer.from("2026-11-01T10:00:00.100Z too early\n2026-11-01T10:00:01Z selected deployment\n2026-11-01T10:10:00.500Z next deployment\n"),
  ])));
});

afterEach(() => vi.useRealTimers());

describe("readDeploymentRuntimeLogs", () => {
  it("checks the authorization set before touching Docker", async () => {
    expect(await readDeploymentRuntimeLogs("foreign", window, allowed)).toEqual({ lines: [], containers: 0, truncated: false });
    expect(docker.listContainers).not.toHaveBeenCalled();
  });

  it("reads retained tasks with exact time bounds and no follow stream", async () => {
    const result = await readDeploymentRuntimeLogs("owned", window, allowed);
    expect(result).toEqual({ lines: [{ ts: since + 500, text: "selected deployment", stream: "unknown" }], containers: 1, truncated: false });
    expect(docker.listContainers).toHaveBeenCalledWith(expect.objectContaining({ all: true }));
    expect(docker.dial).toHaveBeenCalledWith(expect.objectContaining({
      path: "/containers/retained/logs?", method: "GET", isStream: true,
      options: expect.objectContaining({ follow: false, since: Math.floor(since / 1000), until: Math.ceil(until / 1000), tail: 2000 }),
    }), expect.any(Function));
  });

  it("never falls back to the older running container for a failed deployment", async () => {
    docker.listContainers.mockResolvedValue([{ ...owned, Created: Math.floor(since / 1000) - 300, State: "running" }]);
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.inspect).not.toHaveBeenCalled();
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rejects an older container from the same second after inspecting precise creation time", async () => {
    docker.listContainers.mockResolvedValue([{ ...owned, Created: Math.floor(since / 1000) }]);
    docker.inspect.mockResolvedValue({ ...info, Created: new Date(since - 100).toISOString() });
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rejects later rollout containers and containers with foreign ownership labels", async () => {
    docker.listContainers.mockResolvedValue([
      { ...owned, Created: Math.ceil(until / 1000) },
      { ...owned, Id: "foreign", Labels: { "com.docker.swarm.service.name": "owned-other" } },
    ]);
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("rechecks exact ownership on inspect", async () => {
    docker.inspect.mockResolvedValue({ ...info, Config: { Labels: { "com.docker.swarm.service.name": "foreign" } } });
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).containers).toBe(0);
    expect(docker.dial).not.toHaveBeenCalled();
  });

  it("retains the selected task's resolved and historical env solely as server-side redaction inputs", async () => {
    docker.inspect.mockResolvedValue({ ...info, Config: {
      Labels: owned.Labels,
      Env: ["TOKEN=historical-secret", "SHARED_SECRET=resolved=shared-value", "PRIVATE_MULTILINE=first-line\nsecond-line", "EMPTY=", "UNSET",
        "NODE_ENV=production", "PORT=8080", "APP_NAME=node-express", "START_COMMAND=node server.js", "AUTH_MODE=production",
        "DATABASE_URL=postgres://postgres:historical-db-password@database:5432/app"],
    } });
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).secrets).toEqual([
      "historical-secret", "resolved=shared-value", "first-line\nsecond-line", "first-line", "second-line", "historical-db-password",
    ]);
  });

  it("bounds bytes and drops a truncated credential-bearing log line", async () => {
    docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([
      Buffer.from(`2026-11-01T10:00:01Z TOKEN=${"secret".repeat(DEPLOYMENT_RUNTIME_BYTE_LIMIT)}`),
    ])));
    const result = await readDeploymentRuntimeLogs("owned", window, allowed);
    expect(result.truncated).toBe(true);
    expect(result.lines).toEqual([]);
  });

  it("does not assign a timestamp to unscoped malformed log records", async () => {
    docker.dial.mockImplementation((_options, callback) => callback(null, Readable.from([Buffer.from("missing timestamp\n")])));
    expect((await readDeploymentRuntimeLogs("owned", window, allowed)).lines).toEqual([]);
  });

  it("cancels without contacting Docker when the request was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readDeploymentRuntimeLogs("owned", window, allowed, controller.signal)).rejects.toThrow("cancelled");
    expect(docker.listContainers).not.toHaveBeenCalled();
  });

  it("rejects a socket closed before the log response ends", async () => {
    docker.dial.mockImplementation((_options, callback) => {
      const stream = new PassThrough();
      callback(null, stream);
      setTimeout(() => stream.destroy(), 0);
    });
    await expect(readDeploymentRuntimeLogs("owned", window, allowed)).rejects.toThrow("closed before completion");
  });

  it("caps retained task reads and reports omitted tasks", async () => {
    docker.listContainers.mockResolvedValue(Array.from({ length: DEPLOYMENT_RUNTIME_CONTAINER_LIMIT + 5 }, (_, index) => ({
      ...owned, Id: `task-${index}`,
    })));
    const result = await readDeploymentRuntimeLogs("owned", window, allowed);
    expect(result.containers).toBe(DEPLOYMENT_RUNTIME_CONTAINER_LIMIT);
    expect(result.truncated).toBe(true);
    expect(docker.dial).toHaveBeenCalledTimes(DEPLOYMENT_RUNTIME_CONTAINER_LIMIT);
  });

  it("aborts an in-flight response and destroys its socket stream", async () => {
    const controller = new AbortController();
    const stream = new PassThrough();
    docker.dial.mockImplementation((_options, callback) => {
      callback(null, stream);
      setTimeout(() => controller.abort(), 0);
    });
    await expect(readDeploymentRuntimeLogs("owned", window, allowed, controller.signal)).rejects.toThrow("cancelled");
    expect(stream.destroyed).toBe(true);
  });

  it("enforces one overall timeout and aborts a stalled Docker request", async () => {
    vi.useFakeTimers();
    docker.listContainers.mockImplementation(() => new Promise(() => {}));
    const read = readDeploymentRuntimeLogs("owned", window, allowed);
    const assertion = expect(read).rejects.toThrow("timed out");
    await vi.runAllTimersAsync();
    await assertion;
    expect(docker.listContainers.mock.calls[0][0].abortSignal.aborted).toBe(true);
    expect(docker.dial).not.toHaveBeenCalled();
  });
});
