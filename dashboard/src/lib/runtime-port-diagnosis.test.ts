import { describe, expect, it } from "vitest";
import { diagnoseListeningPorts, diagnoseRuntimePort } from "./runtime-port-diagnosis";

describe("runtime port diagnosis", () => {
  it.each([
    ["Listening on 5006", 5006],
    ["2026/06/04 17:43:11 listening on :9090", 9090],
    ["Listening on port 8080.", 8080],
    ["INFO: Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)", 8000],
    ["ready on http://localhost:3000", 3000],
    ["Server listening at http://[::]:8080/", 8080],
    ["Listening on 127.0.0.1:5006", 5006],
    ["\u001b[32mListening on 5006\u001b[0m", 5006],
  ])("recognizes %s", (log, listeningPort) => {
    expect(diagnoseRuntimePort(log as string, 80)).toEqual({ listeningPort, routedPort: 80 });
  });

  it("suppresses a hint when any listener uses the routed port", () => {
    expect(diagnoseRuntimePort("Listening on 5006\nready on http://localhost:3000", 3000)).toBeNull();
    expect(diagnoseRuntimePort("Listening on 5006; ready on http://localhost:3000", 3000)).toBeNull();
    expect(diagnoseRuntimePort("listening on :9090", 9090)).toBeNull();
  });

  it("does not guess between multiple other listeners", () => {
    expect(diagnoseRuntimePort("Listening on 8000\nListening on 9000", 3000)).toBeNull();
    expect(diagnoseRuntimePort("Listening on 5006; ready on http://localhost:3000", 80)).toBeNull();
    expect(diagnoseRuntimePort("ready on http://localhost:8000; Listening on 9000", 3000)).toBeNull();
    expect(diagnoseRuntimePort("Listening on 5006\nListening on 5006", 3000)).toEqual({
      listeningPort: 5006, routedPort: 3000,
    });
  });

  it.each([
    "Debugger listening on http://127.0.0.1:9229",
    "Not listening on 5006",
    "Failed: Listening on 5006",
    "Connection to http://localhost:5006 failed",
    "Upstream ready on https://external.example:5006",
    "Listening on 0",
    "Listening on 65536",
    "Listening on 300000",
    "Listening on 3000suffix",
    "Listening on 10.20.30.40:8080",
    "Listening on 42.internal:8080",
    "Listening on 127.0.0.1:99999",
  ])("ignores unrelated or invalid listener evidence: %s", (log) => {
    expect(diagnoseRuntimePort(log, 80)).toBeNull();
  });

  it.each([0, 65536, NaN, 1.5])("rejects invalid routed ports (%s)", (routedPort) => {
    expect(diagnoseRuntimePort("Listening on 5006", routedPort)).toBeNull();
  });

  it("bounds the scanned log tail and never returns raw log secrets", () => {
    const log = `Listening on 8000\n${"noise\n".repeat(300)}Listening on 5006 TOKEN=secret`;
    expect(diagnoseRuntimePort(log, 3000)).toEqual({ listeningPort: 5006, routedPort: 3000 });
    expect(JSON.stringify(diagnoseRuntimePort(log, 3000))).not.toContain("secret");
  });
});

describe("current socket diagnosis", () => {
  it("finds a unique reachable listener without any log announcement", () => {
    expect(diagnoseListeningPorts({ listeningPorts: [80], reachablePorts: [80] }, 3000))
      .toEqual({ listeningPort: 80, routedPort: 3000, evidence: "sockets" });
  });

  it("deduplicates IPv4 and IPv6 listeners on the same port", () => {
    expect(diagnoseListeningPorts({ listeningPorts: [80, 80], reachablePorts: [80, 80] }, 3000)?.listeningPort).toBe(80);
  });

  it("suppresses hints when the current routed port listens, even on loopback", () => {
    expect(diagnoseListeningPorts({ listeningPorts: [3000, 80], reachablePorts: [80] }, 3000)).toBeNull();
  });

  it.each([
    { listeningPorts: [], reachablePorts: [] },
    { listeningPorts: [80, 8080], reachablePorts: [80, 8080] },
    { listeningPorts: [80], reachablePorts: [] },
    { listeningPorts: [80], reachablePorts: [5006] },
    { listeningPorts: [65536], reachablePorts: [65536] },
  ])("does not guess from missing, ambiguous, or malformed evidence: %j", (sockets) => {
    expect(diagnoseListeningPorts(sockets, 3000)).toBeNull();
  });
});
