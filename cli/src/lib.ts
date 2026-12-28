/**
 * Helpers re-exported for the node:test suite
 * (tests import from dist/lib.js so they run against the built artifact).
 */
export { createBackupCommand } from "./commands/backup.js";
export { connectDeployClient, createDeployCommand, deployDirectory } from "./commands/deploy.js";
export { createLinkCommand, linkDirectory } from "./commands/link.js";
export { createVariablesCommand, variables } from "./commands/variables.js";
export { readLink, resolveApplication } from "./core/link.js";
export { DEFAULT_DEPLOY_MAX_BYTES, packDirectory } from "./core/deploy-pack.js";
export { deployRouting, readyLocalUrl } from "./core/local-links.js";
export { createDeploymentLogStream, ensureDeployDomain } from "./core/deploy-output.js";
export { uploadPortEnvironment } from "./core/app-port-env.js";
export { connectDokployClient, DokployAuthError, httpReady, signInProbe, signUp, uploadApplication } from "./core/dokploy-api.js";
export { sessionPath } from "./core/dokploy-session.js";
export {
  CONFIG_KEY_TYPES,
  coerceConfigValue,
  configPath,
  configPathFor,
  hostConfigPath,
  assertHostConfigWritable,
  isUserConfig,
  dokployBaseUrl,
  defaultConfig,
  detectPlatform,
  loadConfig,
  metricsStoreUrl,
  saveConfig,
  STORE_SERVICE,
  type ConfigKey,
  type SwitchyardConfig,
} from "./core/config.js";
export {
  darwinEngineCandidates,
  dockerHostUrl,
  dockerPermissionHint,
  containerPortBinding,
  probeDocker,
  engineFallbackHint,
  parseJsonLines,
  run,
  type EngineCandidate,
} from "./core/docker.js";
export {
  CONTROL_PLANE_RESET_NOTICE,
  CONTROL_PLANE_STOP_NOTICE,
  downControlPlane,
  planControlPlaneDown,
  type ControlPlaneResource,
} from "./core/control-plane.js";
export { UserError } from "./core/errors.js";
export { refreshHostIp, setHostIp } from "./core/host-ip.js";
export { LOCAL_INGRESS_CONTAINER, ensureLocalIngress, renderLocalIngress } from "./core/local-ingress.js";
export { nextFreePort, portFree } from "./core/ports.js";
export {
  collectComposeIds,
  needsRepair,
  parseContainerRows,
  repairComposeStacks,
  type ContainerRow,
  type RepairResult,
} from "./core/repair.js";
export { ensureSwitchyard, renderContainer } from "./core/switchyard-container.js";
export { removeSwitchyardDataVolume } from "./core/switchyard-data.js";
export { generatePassword, isStrongPassword, isValidEmail, parsePort, randomSecret, sha256 } from "./core/util.js";
export { dockerDesktopPlatform, migrateColimaPort } from "./platform/docker-desktop.js";
export { ensureDesktopSwarm } from "./platform/desktop-swarm.js";
export { linuxPlatform, runScript } from "./platform/linux.js";
export { CLI_VERSION } from "./version.js";
export { inspectHttpLogsEnabled, statusCommand } from "./commands/status.js";
export { doctorCommand } from "./commands/doctor.js";
export { openCommand } from "./commands/open.js";
export { configCommand } from "./commands/config.js";
export { ensureAdmin, upCommand } from "./commands/up.js";
export { ensureHttpLogs, renderHttpLogsRotation } from "./core/http-logs.js";
export { mergeCodexConfig, mergeJsonConfig } from "./core/mcp-config.js";
export { dashboardOrigin } from "./core/cluster-api.js";
export { WorkerLeases } from "./core/worker.js";
export { healthy, hubImage, localEngine, previewArgs, previewImages, previewServer } from "./core/worker-apps.js";
export { discoverModels, inferLocal, localProvider, probeEnvironment } from "./core/worker-machine.js";
