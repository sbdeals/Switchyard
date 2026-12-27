import { isLocalDokployEndpoint, isUserConfig, loadConfig } from "../core/config.js";
import { containerPortBinding, dashboardBindingUrl, run } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { CONTAINER_NAME } from "../core/switchyard-container.js";

export async function openCommand(): Promise<void> {
  const { config: cfg, path } = loadConfig();
  let url = `http://127.0.0.1:${cfg.dashboardPort}`;
  if (isUserConfig(path) || !isLocalDokployEndpoint(cfg)) {
    const binding = await containerPortBinding(CONTAINER_NAME, 3001);
    if (!binding) throw new UserError("Could not determine the local dashboard URL from Docker. Open the dashboard URL reported by the host's `switchyard status`.");
    url = dashboardBindingUrl(binding);
  }
  console.log(`Opening ${url} ...`);
  const result =
    process.platform === "win32"
      ? await run("cmd", ["/c", "start", "", url])
      : process.platform === "darwin"
        ? await run("open", [url])
        : await run("xdg-open", [url]);
  if (result.code !== 0) {
    console.log(`Couldn't launch a browser — open it yourself: ${url}`);
  }
}
