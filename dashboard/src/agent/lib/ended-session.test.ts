import { describe, expect, it, vi } from "vitest";
import * as main from "@/agent/app/actions";
import * as domains from "@/agent/app/auto-domain-actions";
import * as exports from "@/agent/app/compose-export-actions";
import * as connect from "@/agent/app/db-connect-actions";
import * as deploys from "@/agent/app/deploy-actions";
import * as triggers from "@/agent/app/deploy-trigger-actions";
import * as compare from "@/agent/app/environment-compare-actions";
import * as duplicate from "@/agent/app/environment-duplicate-actions";
import * as loss from "@/agent/app/loss-actions";
import * as ports from "@/agent/app/port-diagnosis-actions";
import * as shared from "@/agent/app/shared-variable-actions";
import { SESSION_EXPIRED_MESSAGE } from "./action-call";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));

const actions = { ...main, ...domains, ...exports, ...connect, ...deploys, ...triggers, ...compare, ...duplicate, ...loss, ...ports, ...shared };
const domain = { host: "app.example.test", port: 80, https: false };
const schedule = { applicationId: "app", name: "nightly", command: "true", cronExpression: "0 3 * * *" };
const destination = { name: "s3", provider: "Other", accessKey: "a", secretAccessKey: "b", bucket: "c", region: "d", endpoint: "https://s3.example.test" };
/** What these want to have before they look who asks. */
const input: Partial<Record<keyof typeof actions, unknown[]>> = {
  applyDetectedApplicationPortAction: ["app", "domain", 3000, 80],
  createComposeDomainAction: ["stack", "web", domain.host, 80, false],
  createDestinationAction: [destination],
  createDomainAction: ["app", domain],
  createMountAction: [{ serviceType: "application", serviceId: "app", type: "volume", mountPath: "/data", volumeName: "data" }],
  createPortAction: ["app", 8080, 80, "tcp", "host"],
  createRedirectAction: ["app", "^/old", "/new", true],
  createScheduleAction: [schedule],
  createSecurityAction: ["app", "owner", "a password"],
  deployOptionsAction: ["app", { kind: "deploy" }],
  duplicateServiceAction: [{ kind: "application", id: "app" }, "copy", "environment"],
  generateComposeDomainAction: ["stack", "web", "shop", 80],
  generateDomainAction: ["app", "shop", 80],
  getDatabaseConnectionAction: ["postgres", "database"],
  lifecycleAction: ["postgres", "database", "start"],
  loadComposeExportAction: ["Xk3_dQ8vTq1mZrYbN0aLw"],
  loadServiceCommandsAction: ["application", "app"],
  loadServiceEnvAction: ["application", "app"],
  preflightDuplicateEnvironmentAction: [{ projectId: "project", sourceEnvironmentId: "environment", name: "copy", copyVariables: true, deploy: false }],
  quickDeployDatabaseAction: ["postgres"],
  quickDeployGithubAction: [{ githubId: "one", owner: "me", repository: "app", branch: "main" }],
  quickDeployImageAction: ["nginx"],
  removeMountAction: ["application", "app", "mount"],
  repairAutoDomainsAction: [],
  restartServiceAction: ["application", "app"],
  restoreBackupAction: [{ databaseType: "postgres", databaseId: "database", destinationId: "s3", backupFile: "a.sql.gz", databaseName: "app" }],
  revealEnvironmentVariableAction: ["project", "a", "b", "app", "KEY"],
  saveApplicationEnvAction: ["app", "KEY=value"],
  saveComposeEnvAction: ["stack", "KEY=value"],
  saveComposeFileAction: ["stack", "services: {}"],
  saveEnvironmentAction: ["postgres", "database", "KEY=value"],
  saveSharedVariablesAction: ["project", "environment", "project", "KEY=value"],
  testDestinationAction: [destination],
  updateDatabaseAction: ["postgres", "database", { externalPort: 5432 }],
  updateDeployTriggersAction: ["application", "app", { autoDeploy: true, watchPaths: "" }],
  updateDomainAction: ["domain", domain],
  updateMountAction: ["application", "app", "mount", { mountPath: "/data" }],
  updateRedirectAction: ["app", "redirect", "^/old", "/new", true],
  updateResourcesAction: ["application", "app", { cpuLimit: "", cpuReservation: "", memoryLimit: "", memoryReservation: "" }],
  updateScheduleAction: ["schedule", schedule],
  updateSecurityAction: ["app", "security", "owner", "a password"],
};
const LOOKS_AT_NOTHING = "previewDeployTriggersAction";

/** Sent to the sign-in page, somebody would lose what he has typed. */
describe("when the session has ended", () => {
  it.each(Object.keys(actions).filter((name) => name !== LOOKS_AT_NOTHING) as (keyof typeof actions)[])("%s lets the page stay", async (name) => {
    const run = actions[name] as (...args: unknown[]) => Promise<unknown>;
    expect(await run(...input[name] ?? ["app", "one", "two"])).toMatchObject({ ok: false, error: SESSION_EXPIRED_MESSAGE, code: "unauthenticated" });
  });
});
