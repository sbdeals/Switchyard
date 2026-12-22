"use client";

import { useSyncExternalStore } from "react";
import * as serverActions from "@/app/actions";
import { getDatabaseConnectionAction as serverGetDatabaseConnectionAction } from "@/app/db-connect-actions";
import { applyDetectedApplicationPortAction as serverApplyDetectedApplicationPortAction } from "@/app/port-diagnosis-actions";
import { deployOptionsAction as serverDeployOptionsAction } from "@/app/deploy-actions";
import { getAutoDomainStatusAction as serverGetAutoDomainStatusAction, repairAutoDomainsAction as serverRepairAutoDomainsAction } from "@/app/auto-domain-actions";
import { logoutAction as serverLogoutAction } from "@/app/login/actions";
import { callAction, OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE, signInHref } from "@/lib/action-call";
import { useDialogFocus } from "@/components/use-focus-trap";
import { dismissSessionExpiry, isSessionExpired, setSessionExpired, subscribeSessionExpiry } from "./session-expiry";
import { runServiceLifecycle, type ServiceLifecycleAction } from "./service-lifecycle";

export type { ActionResult, MountsResult, ScheduleExecution } from "@/app/actions";

/** One boundary for every workspace action, including reads. */
function guardAction<Args extends unknown[], Result>(action: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    const result = await callAction(() => action(...args), () => setSessionExpired(true));
    if (result && typeof result === "object" && "ok" in result && result.ok) setSessionExpired(false);
    return result;
  };
}

function guardLifecycleAction<Args extends unknown[], Result extends { ok: boolean }>(
  action: (...args: Args) => Promise<Result>,
  target: (...args: NoInfer<Args>) => { serviceId: string; action: ServiceLifecycleAction } | null,
) {
  const guarded = guardAction(action);
  return (...args: Args) => {
    const lifecycle = target(...args);
    const request = () => guarded(...args);
    return lifecycle ? runServiceLifecycle(lifecycle.serviceId, lifecycle.action, request) : request();
  };
}

export function SessionExpiredBanner() {
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  const dialogRef = useDialogFocus<HTMLDivElement>(dismissSessionExpiry);
  if (!expired) return null;
  const { pathname, search, hash } = window.location;

  // Sign in separately to keep editors mounted without copying variable values
  // (which may be credentials) into browser storage. Join the dialog focus stack
  // so the link is reachable even when a drawer or deploy modal is open.
  return (
    <div ref={dialogRef} role="alertdialog" aria-label="Session expired" aria-modal="true" className="fixed inset-x-4 bottom-4 z-[100] mx-auto max-w-lg rounded-xl border border-[var(--color-danger)]/40 bg-[var(--color-bg-elevated)] p-4 shadow-xl">
      <p className="text-sm font-medium">{SESSION_EXPIRED_MESSAGE}</p>
      <p className="mt-1 text-xs text-[var(--color-fg-muted)]">
        Keep this tab open to preserve your edits. Sign in in a new tab, then return here and retry.
      </p>
      <div className="mt-3 flex items-center gap-4 text-xs">
        <a data-autofocus href={signInHref(pathname + search + hash)} target="_blank" rel="noopener noreferrer" className="font-medium text-[var(--color-brand)] underline">
          Sign in <span className="sr-only">(opens in a new tab)</span>
        </a>
        <button type="button" onClick={dismissSessionExpiry} className="text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]">
          Dismiss
        </button>
      </div>
    </div>
  );
}

// Keep callers' argument and result types while routing all calls through the
// same recovery path. Import workspace actions from this module on the client.
export const quickDeployDatabaseAction = guardAction(serverActions.quickDeployDatabaseAction);
export const lifecycleAction = guardLifecycleAction(serverActions.lifecycleAction, (_engine, serviceId, action) => ({
  serviceId, action: action === "remove" ? "delete" : action,
}));
export const restartServiceAction = guardLifecycleAction(serverActions.restartServiceAction, (_type, serviceId) => ({
  serviceId, action: "restart",
}));
export const updateDatabaseAction = guardLifecycleAction(serverActions.updateDatabaseAction, (_engine, serviceId, _appName, patch) => (
  patch.dockerImage !== undefined || patch.cpuLimit !== undefined || patch.memoryLimit !== undefined || patch.externalPort !== undefined
    ? { serviceId, action: "restart" } : null
));
export const updateResourcesAction = guardAction(serverActions.updateResourcesAction);
export const saveEnvironmentAction = guardAction(serverActions.saveEnvironmentAction);
export const createProjectAction = guardAction(serverActions.createProjectAction);
export const updateProjectAction = guardAction(serverActions.updateProjectAction);
export const removeProjectAction = guardAction(serverActions.removeProjectAction);
export const createEnvironmentAction = guardAction(serverActions.createEnvironmentAction);
export const renameEnvironmentAction = guardAction(serverActions.renameEnvironmentAction);
export const removeEnvironmentAction = guardAction(serverActions.removeEnvironmentAction);
export const quickDeployImageAction = guardAction(serverActions.quickDeployImageAction);
export const quickDeployRepoAction = guardAction(serverActions.quickDeployRepoAction);
export const githubConnectionsAction = guardAction(serverActions.githubConnectionsAction);
export const githubRepositoriesAction = guardAction(serverActions.githubRepositoriesAction);
export const githubBranchesAction = guardAction(serverActions.githubBranchesAction);
export const quickDeployGithubAction = guardAction(serverActions.quickDeployGithubAction);
export const appLifecycleAction = guardLifecycleAction(serverActions.appLifecycleAction, (serviceId, action) => ({
  serviceId, action: action === "remove" ? "delete" : action,
}));
export const duplicateServiceAction = guardAction(serverActions.duplicateServiceAction);
export const updateApplicationAction = guardLifecycleAction(serverActions.updateApplicationAction, (serviceId, _patch, redeploy = false) => (
  redeploy ? { serviceId, action: "redeploy" } : null
));
export const saveApplicationEnvAction = guardAction(serverActions.saveApplicationEnvAction);
export const saveAppBuildTypeAction = guardLifecycleAction(serverActions.saveAppBuildTypeAction, (serviceId, _patch, redeploy = false) => (
  redeploy ? { serviceId, action: "redeploy" } : null
));
export const setAppDockerSourceAction = guardLifecycleAction(serverActions.setAppDockerSourceAction, (...args) => (
  args[3] ? { serviceId: args[0], action: "redeploy" } : null
));
export const deployOptionsAction = guardLifecycleAction(serverDeployOptionsAction, (serviceId, input) => (
  input.kind === "clean-cache" ? null : { serviceId, action: input.kind === "deploy" ? "deploy" : "redeploy" }
));
export const updateAppGitBranchAction = guardAction(serverActions.updateAppGitBranchAction);
export const createDomainAction = guardAction(serverActions.createDomainAction);
export const updateDomainAction = guardAction(serverActions.updateDomainAction);
export const applyDetectedApplicationPortAction = guardAction(serverApplyDetectedApplicationPortAction);
export const deleteDomainAction = guardAction(serverActions.deleteDomainAction);
export const generateDomainAction = guardAction(serverActions.generateDomainAction);
export const createComposeDomainAction = guardAction(serverActions.createComposeDomainAction);
export const generateComposeDomainAction = guardAction(serverActions.generateComposeDomainAction);
export const createRedirectAction = guardAction(serverActions.createRedirectAction);
export const deleteRedirectAction = guardAction(serverActions.deleteRedirectAction);
export const createPortAction = guardAction(serverActions.createPortAction);
export const deletePortAction = guardAction(serverActions.deletePortAction);
export const createSecurityAction = guardAction(serverActions.createSecurityAction);
export const deleteSecurityAction = guardAction(serverActions.deleteSecurityAction);
export const updateGitDeployAction = guardAction(serverActions.updateGitDeployAction);
const guardedRollback = guardAction(serverActions.rollbackDeploymentAction);
export function rollbackDeploymentAction(rollbackId: string, serviceId: string) {
  return runServiceLifecycle(serviceId, "rollback", () => guardedRollback(rollbackId));
}
export const listSchedulesAction = guardAction(serverActions.listSchedulesAction);
export const createScheduleAction = guardAction(serverActions.createScheduleAction);
export const updateScheduleAction = guardAction(serverActions.updateScheduleAction);
export const deleteScheduleAction = guardAction(serverActions.deleteScheduleAction);
export const runScheduleAction = guardAction(serverActions.runScheduleAction);
export const saveServiceNotesAction = guardAction(serverActions.saveServiceNotesAction);
export const listScheduleExecutionsAction = guardAction(serverActions.listScheduleExecutionsAction);
export const createComposeAction = guardAction(serverActions.createComposeAction);
export const composeLifecycleAction = guardLifecycleAction(serverActions.composeLifecycleAction, (serviceId, action) => ({
  serviceId, action: action === "remove" ? "delete" : action,
}));
export const saveComposeFileAction = guardLifecycleAction(serverActions.saveComposeFileAction, (serviceId, _file, redeploy = false) => (
  redeploy ? { serviceId, action: "redeploy" } : null
));
export const saveComposeEnvAction = guardAction(serverActions.saveComposeEnvAction);
export const listDestinationsAction = guardAction(serverActions.listDestinationsAction);
export const testDestinationAction = guardAction(serverActions.testDestinationAction);
export const createDestinationAction = guardAction(serverActions.createDestinationAction);
export const removeDestinationAction = guardAction(serverActions.removeDestinationAction);
export const listDatabaseBackupsAction = guardAction(serverActions.listDatabaseBackupsAction);
export const createDatabaseBackupAction = guardAction(serverActions.createDatabaseBackupAction);
export const updateDatabaseBackupAction = guardAction(serverActions.updateDatabaseBackupAction);
export const removeDatabaseBackupAction = guardAction(serverActions.removeDatabaseBackupAction);
export const runDatabaseBackupAction = guardAction(serverActions.runDatabaseBackupAction);
export const listBackupFilesAction = guardAction(serverActions.listBackupFilesAction);
export const restoreBackupAction = guardAction(serverActions.restoreBackupAction);
export const listTemplatesAction = guardAction(serverActions.listTemplatesAction);
export const quickDeployTemplateAction = guardAction(serverActions.quickDeployTemplateAction);
export const listMountsAction = guardAction(serverActions.listMountsAction);
export const createMountAction = guardAction(serverActions.createMountAction);
export const updateMountAction = guardAction(serverActions.updateMountAction);
export const removeMountAction = guardAction(serverActions.removeMountAction);

export const loadServiceEnvAction = guardAction(serverActions.loadServiceEnvAction);
export const loadServiceWebhookAction = guardAction(serverActions.loadServiceWebhookAction);
export const loadComposeFileAction = guardAction(serverActions.loadComposeFileAction);
export const loadServiceCommandsAction = guardAction(serverActions.loadServiceCommandsAction);
export const updateRedirectAction = guardAction(serverActions.updateRedirectAction);
export const updateSecurityAction = guardAction(serverActions.updateSecurityAction);
export const getDatabaseConnectionAction = guardAction(serverGetDatabaseConnectionAction);
export const getAutoDomainStatusAction = guardAction(serverGetAutoDomainStatusAction);
export const repairAutoDomainsAction = guardAction(serverRepairAutoDomainsAction);

/** Sign-out leaves the workspace, even if the session is already gone. */
export async function logoutAction(): Promise<void> {
  setSessionExpired(false);
  try {
    await serverLogoutAction();
  } catch (error) {
    // The session is still there, so /login would only lead back. The error page says why.
    if (error instanceof Error && error.message === OTHER_PAGE_MESSAGE) throw error;
    // An expired session, network failure or Next redirect must still leave.
  }
  window.location.assign("/login");
}
