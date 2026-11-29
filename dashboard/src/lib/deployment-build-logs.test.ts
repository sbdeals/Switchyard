import { afterEach, describe, expect, it, vi } from "vitest";
import { boundBuildLogs, BUILD_LOG_CHARACTER_LIMIT, filterBuildLogs, isBuildInProgress, pollBuildLogs } from "./deployment-build-logs";

afterEach(() => vi.useRealTimers());

describe("build log text", () => {
  it("filters plain visible text without losing color carried across lines", () => {
    const logs = "\u001b[31mINFO compile\nERROR broken\nnext\u001b[0m";
    expect(filterBuildLogs(logs, "error")).toEqual({
      text: "ERROR broken\n",
      spans: [{ text: "ERROR broken", style: { color: "#f87171" } }, { text: "\n", style: { color: "#f87171" } }],
    });
    expect(filterBuildLogs("step 1\rstep 2", "1").text).toBe("");
  });

  it("bounds lines and bytes without keeping a partial oversized secret", () => {
    const lines = Array.from({ length: 10_010 }, (_, index) => `line ${index}`).join("\n");
    const bounded = boundBuildLogs(lines);
    expect(bounded.split("\n")).toHaveLength(10_000);
    expect(bounded.startsWith("line 10\n")).toBe(true);
    expect(boundBuildLogs("x".repeat(BUILD_LOG_CHARACTER_LIMIT + 1))).toBe("[Oversized log line omitted.]");
    expect(boundBuildLogs(`${"x".repeat(BUILD_LOG_CHARACTER_LIMIT)}\ncomplete line`)).toBe("complete line");
  });

  it("only follows known active build states", () => {
    for (const status of ["queued", "pending", "running", "building"]) expect(isBuildInProgress(status)).toBe(true);
    for (const status of ["done", "error", "cancelled", "idle", undefined]) expect(isBuildInProgress(status)).toBe(false);
  });
});

describe("build log polling", () => {
  it("waits for a read before scheduling another and stops at the terminal response", async () => {
    vi.useFakeTimers();
    let finish!: (value: { logs: string; status: string }) => void;
    const read = vi.fn(() => new Promise<{ logs: string; status: string }>((resolve) => { finish = resolve; }));
    const onLogs = vi.fn();
    const stop = pollBuildLogs({ read, onLogs, onError: vi.fn(), follow: true, interval: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(1);
    finish({ logs: "building", status: "running" });
    await vi.advanceTimersByTimeAsync(10);
    expect(read).toHaveBeenCalledTimes(2);
    finish({ logs: "complete", status: "done" });
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onLogs).toHaveBeenLastCalledWith("complete", "done");
    stop();
  });

  it("aborts reads and ignores late responses after the selected deployment closes", async () => {
    vi.useFakeTimers();
    let finish!: (value: { logs: string }) => void;
    const read = vi.fn((signal: AbortSignal) => new Promise<{ logs: string }>((resolve) => { signal.throwIfAborted(); finish = resolve; }));
    const onLogs = vi.fn();
    const stop = pollBuildLogs({ read, onLogs, onError: vi.fn(), follow: true, interval: 10 });
    stop();
    expect(read.mock.calls[0][0].aborted).toBe(true);
    finish({ logs: "stale" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onLogs).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads completed deployments once and reports recoverable errors", async () => {
    vi.useFakeTimers();
    const failure = new Error("Unavailable");
    const read = vi.fn().mockRejectedValue(failure);
    const onError = vi.fn();
    const stop = pollBuildLogs({ read, onLogs: vi.fn(), onError, follow: false, interval: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
    stop();
  });
});
