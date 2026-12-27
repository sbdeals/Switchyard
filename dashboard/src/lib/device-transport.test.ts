import { describe, expect, it } from "vitest";
import { isDeviceTransport } from "./device-transport";

const worker = "/api/devices/worker";
const devices = "/api/devices";
const deviceKey = "sy_node_" + "x".repeat(43);
const teamKey = "sy_team_" + "x".repeat(43);

function request(path: string, token: string, method = "POST", extra: Record<string, string> = {}) {
  return new Request("https://dashboard.invalid" + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extra },
  });
}

describe("detached compute and team transport", () => {
  it("admits only exact routes and methods for credential verification", () => {
    expect(isDeviceTransport(request(worker, deviceKey, "POST", { "sec-fetch-mode": "cors" }))).toBe(true);
    expect(isDeviceTransport(request(devices, teamKey, "GET"))).toBe(true);
    expect(isDeviceTransport(request(devices, teamKey))).toBe(true);
    expect(isDeviceTransport(request(devices, deviceKey))).toBe(false);
    expect(isDeviceTransport(request(worker, deviceKey, "GET"))).toBe(false);
    expect(isDeviceTransport(request(devices, teamKey, "DELETE"))).toBe(false);
    expect(isDeviceTransport(request(worker, deviceKey, "POST", { "content-type": "text/plain" }))).toBe(false);
    for (const path of ["/", "/api/team", "/api/workspace", worker + "/", devices + "?org=1", devices + "/admin"]) {
      expect(isDeviceTransport(request(path, teamKey))).toBe(false);
    }
  });
  it.each(["cookie", "origin", "referer", "next-action", "sec-fetch-site", "sec-fetch-user", "sec-fetch-dest"])(
    "rejects ambient %s authority even for valid-looking credentials", field => {
      expect(isDeviceTransport(request(worker, deviceKey, "POST", { [field]: "" }))).toBe(false);
      expect(isDeviceTransport(request(devices, teamKey, "GET", { [field]: "a" }))).toBe(false);
    });
  it("rejects combined or misplaced credentials", () => {
    expect(isDeviceTransport(request(devices, teamKey + ", Bearer " + teamKey))).toBe(false);
    expect(isDeviceTransport(request(worker, "short"))).toBe(false);
    expect(isDeviceTransport(request(devices, teamKey, "GET", { authorization: "Basic " + teamKey }))).toBe(false);
  });
});
