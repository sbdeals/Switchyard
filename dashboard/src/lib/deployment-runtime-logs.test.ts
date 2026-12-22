import { describe, expect, it } from "vitest";
import type { AppDeployment } from "./dokploy";
import {
  completeDockerLogFrames, containerInDeploymentWindow, deploymentRuntimeWindow,
  runtimeLogSeverity, scopeDeploymentRuntimeLines,
} from "./deployment-runtime-logs";

const deployment = (id: string, minute: number, status = "done", patch: Partial<AppDeployment> = {}): AppDeployment => ({
  deploymentId: id, status, title: id, commit: null, description: null, rollbackId: null,
  createdAt: new Date(Date.UTC(2026, 10, 1, 10, minute)).toISOString(),
  startedAt: new Date(Date.UTC(2026, 10, 1, 10, minute)).toISOString(),
  finishedAt: null, ...patch,
});
const ms = (minute: number) => Date.UTC(2026, 10, 1, 10, minute);

describe("deployment runtime windows", () => {
  it("caps logs and task creation at the next success, regardless of input order", () => {
    expect(deploymentRuntimeWindow([
      deployment("next", 30), deployment("failed", 20, "error"), deployment("selected", 10), deployment("old", 0),
    ], "selected")).toEqual({ since: ms(10), until: ms(30), containersUntil: ms(30), live: false });
  });

  it("keeps the current revision and its restarts live after failed and cancelled builds, until another one runs", () => {
    const attempts = [deployment("selected", 10), deployment("failed", 20, "error"), deployment("cancelled", 25, "cancelled")];
    expect(deploymentRuntimeWindow(attempts, "selected")).toEqual({ since: ms(10), until: null, containersUntil: null, live: true });
    expect(deploymentRuntimeWindow([...attempts, deployment("building", 30, "running")], "selected"))
      .toEqual({ since: ms(10), until: null, containersUntil: ms(30), live: true });
  });

  it("bounds a failed deployment to its own finish and never marks it live", () => {
    const failed = deployment("failed", 10, "error", { finishedAt: new Date(ms(12)).toISOString() });
    expect(deploymentRuntimeWindow([failed, deployment("next", 20)], "failed"))
      .toEqual({ since: ms(10), until: ms(12), containersUntil: ms(12), live: false });
  });

  it("uses valid creation times only when start times are missing or malformed", () => {
    expect(deploymentRuntimeWindow([deployment("selected", 10, "running", { startedAt: "invalid" })], "selected"))
      .toEqual({ since: ms(10), until: null, containersUntil: null, live: true });
    expect(deploymentRuntimeWindow([deployment("selected", 10, "done", { startedAt: null, createdAt: "" })], "selected")).toBeNull();
    expect(deploymentRuntimeWindow([], "missing")).toBeNull();
  });

  it("rejects containers before the selected attempt and at or after a later attempt", () => {
    const window = { since: ms(10), until: ms(30), containersUntil: ms(20), live: false };
    expect(containerInDeploymentWindow(ms(9), window)).toBe(false);
    expect(containerInDeploymentWindow(new Date(ms(10)).toISOString(), window)).toBe(true);
    expect(containerInDeploymentWindow(ms(20), window)).toBe(false);
    expect(containerInDeploymentWindow("not a date", window)).toBe(false);
  });

  it("filters timestamps precisely and keeps only the newest 2,000 lines", () => {
    const window = { since: ms(10), until: ms(20), containersUntil: ms(20), live: false };
    const lines = Array.from({ length: 2010 }, (_, index) => ({ ts: ms(10) + index, text: String(index) }));
    lines.unshift({ ts: NaN, text: "unknown timestamp" }, { ts: ms(9), text: "old" });
    lines.push({ ts: ms(20), text: "next deployment" });
    const scoped = scopeDeploymentRuntimeLines(lines.reverse(), window);
    expect(scoped).toHaveLength(2000);
    expect(scoped[0].text).toBe("10");
    expect(scoped.at(-1)?.text).toBe("2009");
  });
});

describe("runtime severity", () => {
  it.each([
    ['{"level":"info","message":"error counter: 0"}', "info"],
    ['{"level":50,"msg":"failed"}', "error"],
    ['{"severity":"WARNING"}', "warn"],
    ['{"level":10}', "debug"],
    ['{"level":40}', "warn"],
    ["\u001b[31mERROR\u001b[0m connection refused", "error"],
    ["[WARN] slow response", "warn"],
    ["debug request complete", "debug"],
    ["server listening", "info"],
    ["null", "info"],
  ])("classifies %s as %s", (line, expected) => {
    expect(runtimeLogSeverity(line)).toBe(expected);
  });
});

describe("bounded Docker log frames", () => {
  const frame = (text: string) => {
    const content = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(content.length, 4);
    return Buffer.concat([header, content]);
  };

  it("omits incomplete frames and TTY final lines", () => {
    const whole = frame("2026-11-01T10:00:00Z complete\n");
    const partial = frame("TOKEN=must-not-leak").subarray(0, 12);
    expect(Buffer.from(completeDockerLogFrames(Buffer.concat([whole, partial])))).toEqual(whole);
    expect(Buffer.from(completeDockerLogFrames(Buffer.from("complete\nTOKEN=part"))).toString()).toBe("complete\n");
    expect(completeDockerLogFrames(Buffer.from("TOKEN=part"))).toHaveLength(0);
  });
});
