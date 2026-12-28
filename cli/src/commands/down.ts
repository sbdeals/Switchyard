import { checkAgentBackup, stopAgentContainers } from "../core/agent-containers.js";
import { assertHostConfigWritable, DATABASE_VOLUMES, hostConfigPath, loadHostConfig, saveConfig, STORE_VOLUME } from "../core/config.js";
import { CONTROL_PLANE_RESET_NOTICE, CONTROL_PLANE_STOP_NOTICE } from "../core/control-plane.js";
import { docker, dockerOk, probeDocker } from "../core/docker.js";
import { clearSession } from "../core/dokploy-session.js";
import { UserError } from "../core/errors.js";
import { LOCAL_INGRESS_CONTAINER } from "../core/local-ingress.js";
import { askConfirm, p, pc } from "../core/prompts.js";
import { inspectPurgeResources } from "../core/purge.js";
import { CONTAINER_NAME } from "../core/switchyard-container.js";
import { platformFor } from "../platform/index.js";
import { CLI_VERSION } from "../version.js";

// Once Dokploy's services are gone, `up` on Linux won't install over the data
// they leave behind unless it's forced. And installing leaves the Swarm, which
// removes the services of deployed apps and databases. Compose stacks aren't
// services: they keep running, but no link leads to them any more. Say so
// before stopping anything.
const LINUX_STOP_NOTICE =
  "On Linux, `switchyard up` can't start Dokploy again after this. Only `switchyard up --force` can. " +
  "It keeps your projects, settings and stored data, but you then have to deploy every app and database again. " +
  "Until you do, they're stopped or their links don't work.";
const LINUX_RESET_NOTICE =
  "On Linux, the next `switchyard up` also removes the apps and databases that are still running, " +
  "except Compose stacks, such as catalog apps. All of their volumes are kept.";

export interface DownFlags {
  purge?: boolean;
  yes?: boolean;
}

export async function downCommand(flags: DownFlags): Promise<void> {
  p.intro(pc.bold(`switchyard v${CLI_VERSION} — down${flags.purge ? " --purge" : ""}`));
  if (flags.purge) assertHostConfigWritable(hostConfigPath());
  const { config: cfg, path } = loadHostConfig();
  const linux = cfg.platform === "linux";
  p.log.warn(flags.purge ? CONTROL_PLANE_RESET_NOTICE : CONTROL_PLANE_STOP_NOTICE);
  if (linux) p.log.warn(flags.purge ? LINUX_RESET_NOTICE : LINUX_STOP_NOTICE);
  if (flags.purge && (await dockerOk(["volume", "inspect", "dokploy-postgres-database"]))) {
    p.log.warn("This also deletes the database of an older Dokploy (the dokploy-postgres-database volume).");
  }

  if (!flags.yes && process.stdin.isTTY) {
    const message = flags.purge
      ? "Delete control-plane data, including dashboard settings and backups in switchyard-data? Deployed workloads and their volumes will be left orphaned."
      : linux
        ? "Stop the control plane anyway?"
        : "Stop the control plane and remove the Switchyard container? Deployed workloads keep running; data volumes survive.";
    if (!(await askConfirm({ message, initialValue: !flags.purge && !linux }))) {
      p.cancel("Nothing changed.");
      return;
    }
  } else if (flags.purge && !flags.yes) {
    throw new UserError("--purge without a TTY requires --yes to confirm deleting control-plane data.");
  } else if (linux && !flags.yes) {
    throw new UserError("On Linux, `switchyard down` without a TTY requires --yes, because `switchyard up` can't undo it.");
  }

  const probe = await probeDocker();
  if (probe.availability !== "ok") {
    throw new UserError(probe.hint ?? "Docker isn't reachable — nothing to stop (start Docker and re-run if the stack exists).");
  }

  if (linux) {
    const sidecars = await checkAgentBackup("stop");
    p.log.step("Removing the Switchyard container ...");
    await docker(["rm", "-f", CONTAINER_NAME]); // tolerate absence
    await stopAgentContainers(sidecars);
    await docker(["rm", "-f", LOCAL_INGRESS_CONTAINER]); // opt-in local ingress, if it was running
  }

  const platform = platformFor(cfg.platform);
  let failure: string | undefined;
  try {
    await platform.downDokploy({ purge: !!flags.purge }, (m) => p.log.step(m));
  } catch (e) {
    if (!flags.purge) throw e;
    failure = e instanceof Error ? e.message : String(e);
  }

  if (flags.purge) {
    // Even a failed purge can remove some data. Clear only credentials whose
    // volumes are confirmed gone; keep the rest for recovery or a retry.
    const result = await inspectPurgeResources();
    const adminRemoved = ["dokploy", ...DATABASE_VOLUMES].every((v) => result.removedVolumes.includes(v));
    const storeRemoved = result.removedVolumes.includes(STORE_VOLUME);
    if (adminRemoved) {
      cfg.adminEmail = "";
      cfg.adminPassword = "";
      cfg.dokployKey = "";
    }
    if (storeRemoved) cfg.storePassword = "";
    saveConfig(cfg, path);
    if (adminRemoved) clearSession(path);
    if (adminRemoved) p.log.info("Cleared the stored admin credentials (the account was deleted with the data).");
    if (storeRemoved) p.log.info("Cleared the stored metrics password (the metrics data was removed).");
    if (!adminRemoved || !storeRemoved) {
      p.log.info("Kept stored credentials for volumes still present or whose removal could not be verified.");
    }
    if (result.error || failure) {
      throw new UserError(result.error ?? `Purge incomplete: ${failure}\nRetry \`switchyard down --purge --yes\` after resolving the Docker errors.`);
    }
  }

  p.outro(flags.purge
    ? "Control plane removed. Workloads and their volumes remain; their Dokploy metadata is gone."
    : linux
      ? "Control plane stopped. Workloads keep running. `switchyard up --force` brings Dokploy back; deploy your apps again after it."
      : "Control plane stopped. Workloads keep running; `switchyard up` restores management.");
}
