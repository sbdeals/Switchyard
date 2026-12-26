import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({ getService: vi.fn(), inspect: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({ default: class { getService = docker.getService; } }));

import { readCurrentSwarmConfiguration } from "./docker";

const allowed = new Set(["owned-app"]);

beforeEach(() => {
  vi.resetAllMocks();
  docker.getService.mockReturnValue({ inspect: docker.inspect });
  docker.inspect.mockResolvedValue({ Spec: {
    Name: "owned-app", Mode: { Replicated: { Replicas: 1 } },
    TaskTemplate: { RestartPolicy: { Condition: "any" }, ContainerSpec: { Env: ["TOKEN=hidden"] } },
  } });
});

afterEach(() => vi.useRealTimers());

describe("readCurrentSwarmConfiguration", () => {
  it("reads only the exact authorized service's current spec", async () => {
    expect(await readCurrentSwarmConfiguration("owned-app", allowed)).toEqual({ replicas: 1, restartPolicy: "any" });
    expect(docker.getService).toHaveBeenCalledWith("owned-app");
    expect(docker.inspect).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
  });

  it("rejects unauthorized and unsafe names before Docker access", async () => {
    expect(await readCurrentSwarmConfiguration("foreign", allowed)).toBeNull();
    for (const name of ["", "../other", "app?filter=foreign", "x".repeat(257)]) {
      expect(await readCurrentSwarmConfiguration(name, new Set([name]))).toBeNull();
    }
    expect(docker.getService).not.toHaveBeenCalled();
  });

  it("checks Docker's resolved spec name instead of trusting partial ID/name lookup", async () => {
    docker.inspect.mockResolvedValue({ Spec: { Name: "owned-app-other", Mode: { Replicated: { Replicas: 8 } } } });
    expect(await readCurrentSwarmConfiguration("owned-app", allowed)).toBeNull();
  });

  it("treats a service that has not been created as unavailable", async () => {
    docker.inspect.mockRejectedValue(Object.assign(new Error("not found"), { statusCode: 404 }));
    expect(await readCurrentSwarmConfiguration("owned-app", allowed)).toBeNull();
  });

  it("propagates daemon failure to the API's safe error boundary", async () => {
    docker.inspect.mockRejectedValue(new Error("daemon unavailable"));
    await expect(readCurrentSwarmConfiguration("owned-app", allowed)).rejects.toThrow("daemon unavailable");
  });

  it("cancels before contacting Docker when the request was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readCurrentSwarmConfiguration("owned-app", allowed, controller.signal)).rejects.toThrow("cancelled");
    expect(docker.getService).not.toHaveBeenCalled();
  });

  it("forwards in-flight cancellation to the Docker request", async () => {
    const controller = new AbortController();
    docker.inspect.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => new Promise((_resolve, reject) => {
      abortSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const read = readCurrentSwarmConfiguration("owned-app", allowed, controller.signal);
    controller.abort();
    await expect(read).rejects.toThrow("aborted");
    expect(docker.inspect.mock.calls[0][0].abortSignal.aborted).toBe(true);
  });

  it("times out and aborts a stalled inspection", async () => {
    vi.useFakeTimers();
    docker.inspect.mockImplementation(() => new Promise(() => {}));
    const read = readCurrentSwarmConfiguration("owned-app", allowed);
    const assertion = expect(read).rejects.toThrow("timed out");
    await vi.runAllTimersAsync();
    await assertion;
    expect(docker.inspect.mock.calls[0][0].abortSignal.aborted).toBe(true);
  });
});
