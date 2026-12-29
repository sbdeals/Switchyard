import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { app, session } from "electron";

import { assertLocalDokployEndpoint, configPathFor, defaultConfig, validateConfigPorts } from "../../../cli/src/core/config.js";
import type { SwitchyardConfig } from "../../../cli/src/core/config.js";
import { waitSwitchyardHealthy } from "../../../cli/src/core/switchyard-container.js";
import { establishDashboardSession } from "./autologin.js";
import type { ReadyInfo } from "./orchestrator.js";

/** Select storage before Electron takes its single-instance lock or opens a cookie jar. */
export function prepareLocalClient(): ReadyInfo {
  const path = process.env.SWITCHYARD_CONFIG;
  if (!path || !isAbsolute(path) || path.startsWith("\\\\")) throw new Error("Missing local profile");
  const file = realpathSync(path);
  const ordinary = configPathFor(process.platform, 0, homedir(), { ...process.env, SWITCHYARD_CONFIG: undefined });
  const defaults = [ordinary];
  if (process.platform === "win32") defaults.push(join(app.getPath("appData"), "switchyard", "config.json"));
  const stat = statSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || defaults.some((name) => existsSync(name) && !relative(realpathSync(name), file))) {
    throw new Error("Use a separate profile");
  }

  // Both ports must be explicit. A missing value must never select the default stack.
  const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<SwitchyardConfig>;
  const cfg = { ...defaultConfig("docker-desktop"), ...saved };
  if (!Number.isInteger(saved.dashboardPort) || !Number.isInteger(saved.dokployPort) ||
      cfg.dashboardPort === cfg.dokployPort ||
      ![cfg.adminEmail, cfg.adminPassword, cfg.sessionSecret].every((value) => typeof value === "string" && value.length)) {
    throw new Error("Incomplete profile");
  }
  validateConfigPorts(cfg);
  assertLocalDokployEndpoint(cfg);
  const dir = file + ".desktop";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (relative(dir, realpathSync(dir))) throw new Error("Invalid storage directory");
  app.setPath("userData", dir);
  app.setPath("sessionData", dir);
  return { cfg, dashboardUrl: `http://127.0.0.1:${cfg.dashboardPort}`, dokployUrl: `http://localhost:${cfg.dokployPort}` };
}

/** Each client launch authenticates anew, even when its profile was used before. */
export const clientSession = () => session.fromPartition("local-client");

export async function connectLocalClient(info: ReadyInfo, agent: boolean): Promise<void> {
  const health = await waitSwitchyardHealthy(info.cfg.dashboardPort, 8_000);
  if (!health.shallow || !health.deep || !health.version) throw new Error("Dashboard unavailable");
  const ses = clientSession();
  if (!(await establishDashboardSession(ses, info.cfg))) throw new Error("Sign-in failed");
  // Also verify that this dashboard accepts the profile's signed session.
  const check = await ses.fetch(info.dashboardUrl + (agent ? "/api/agent/assistant" : "/api/workspace"), {
    credentials: "include", redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  await check.body?.cancel();
  if (!check.ok || !check.headers.get("content-type")?.startsWith("application/json")) throw new Error("Profile rejected");
}
