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
import { refreshWorkspace } from "./workspace-refresh";

export type { ActionResult, MountsResult, ScheduleExecution } from "@/app/actions";

/** One boundary for every workspace action. This one is for actions that only read. */
function guardRead<Args extends unknown[], Result>(action: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    const result = await callAction(() => action(...args), () => setSessionExpired(true));
    if (result && typeof result === "object" && "ok" in result && result.ok) setSessionExpired(false);
    return result;
  };
}

/** Shows the current state after each change. A failed one may have changed something too. */
function guardAction<Args extends unknown[], Result>(action: (...args: Args) => Promise<Result>) {
  const guarded = guardRead(action);
  return async (...args: Args) => {
    try {
      return await guarded(...args);
    } finally {
      void refreshWorkspace();
    }
  };
}

/** For what the page shows straight from the workspace, such as the list of domains: done once it shows the change. */
function guardShownAction<Args extends unknown[], Result extends { ok: boolean }>(action: (...args: Args) => Promise<Result>) {
  const guarded = guardAction(action);
  return async (...args: Args) => {
    const result = await guarded(...args);
    if (result.ok) await refreshWorkspace();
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
export const updateDatabaseAction = guardLifecycleAction(serverActions.updateDatabaseAction, (_engine, serviceId, patch) => (
  patch.dockerImage !== undefined || patch.cpuLimit !== undefined || patch.memoryLimit !== undefined || patch.externalPort !== undefined
    ? { serviceId, action: "restart" } : null
));
export const updateResourcesAction = guardAction(serverActions.updateResourcesAction);
export const saveEnvironmentAction = guardAction(serverActions.saveEnvironmentAction);
export const createProjectAction = guardShownAction(serverActions.createProjectAction);
export const updateProjectAction = guardAction(serverActions.updateProjectAction);
export const removeProjectAction = guardShownAction(serverActions.removeProjectAction);
export const createEnvironmentAction = guardShownAction(serverActions.createEnvironmentAction);
export const renameEnvironmentAction = guardAction(serverActions.renameEnvironmentAction);
export const removeEnvironmentAction = guardShownAction(serverActions.removeEnvironmentAction);
export const quickDeployImageAction = guardAction(serverActions.quickDeployImageAction);
export const quickDeployRepoAction = guardAction(serverActions.quickDeployRepoAction);
export const githubConnectionsAction = guardRead(serverActions.githubConnectionsAction);
export const githubRepositoriesAction = guardRead(serverActions.githubRepositoriesAction);
export const githubBranchesAction = guardRead(serverActions.githubBranchesAction);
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
const guardedDeployOptions = guardLifecycleAction(serverDeployOptionsAction, (serviceId, input) => ({
  serviceId, action: input.kind === "deploy" ? "deploy" : "redeploy",
}));
const saveCleanCache = guardShownAction(serverDeployOptionsAction);
export const deployOptionsAction: typeof serverDeployOptionsAction = (serviceId, input) => (
  input.kind === "clean-cache" ? saveCleanCache(serviceId, input) : guardedDeployOptions(serviceId, input)
);
export const updateAppGitBranchAction = guardAction(serverActions.updateAppGitBranchAction);
export const createDomainAction = guardShownAction(serverActions.createDomainAction);
export const updateDomainAction = guardShownAction(serverActions.updateDomainAction);
export const applyDetectedApplicationPortAction = guardAction(serverApplyDetectedApplicationPortAction);
export const deleteDomainAction = guardShownAction(serverActions.deleteDomainAction);
export const generateDomainAction = guardShownAction(serverActions.generateDomainAction);
export const createComposeDomainAction = guardShownAction(serverActions.createComposeDomainAction);
export const generateComposeDomainAction = guardShownAction(serverActions.generateComposeDomainAction);
export const createRedirectAction = guardShownAction(serverActions.createRedirectAction);
export const deleteRedirectAction = guardShownAction(serverActions.deleteRedirectAction);
export const createPortAction = guardShownAction(serverActions.createPortAction);
export const deletePortAction = guardShownAction(serverActions.deletePortAction);
export const createSecurityAction = guardShownAction(serverActions.createSecurityAction);
export const deleteSecurityAction = guardShownAction(serverActions.deleteSecurityAction);
export const updateGitDeployAction = guardAction(serverActions.updateGitDeployAction);
const guardedRollback = guardAction(serverActions.rollbackDeploymentAction);
export function rollbackDeploymentAction(deploymentId: string, serviceId: string, currentDeploymentId?: string) {
  return runServiceLifecycle(serviceId, "rollback", () => guardedRollback(deploymentId, serviceId, currentDeploymentId));
}
export const listSchedulesAction = guardRead(serverActions.listSchedulesAction);
export const createScheduleAction = guardAction(serverActions.createScheduleAction);
export const updateScheduleAction = guardAction(serverActions.updateScheduleAction);
export const deleteScheduleAction = guardAction(serverActions.deleteScheduleAction);
export const runScheduleAction = guardAction(serverActions.runScheduleAction);
export const saveServiceNotesAction = guardAction(serverActions.saveServiceNotesAction);
export const saveServiceRoleAction = guardAction(serverActions.saveServiceRoleAction);
export const listScheduleExecutionsAction = guardRead(serverActions.listScheduleExecutionsAction);
export const createComposeAction = guardAction(serverActions.createComposeAction);
export const composeLifecycleAction = guardLifecycleAction(serverActions.composeLifecycleAction, (serviceId, action) => ({
  serviceId, action: action === "remove" ? "delete" : action,
}));
export const saveComposeFileAction = guardLifecycleAction(serverActions.saveComposeFileAction, (...[serviceId, , redeploy]) => (
  redeploy ? { serviceId, action: "redeploy" } : null
));
export const saveComposeEnvAction = guardAction(serverActions.saveComposeEnvAction);
export const listDestinationsAction = guardRead(serverActions.listDestinationsAction);
export const testDestinationAction = guardRead(serverActions.testDestinationAction);
export const createDestinationAction = guardAction(serverActions.createDestinationAction);
export const removeDestinationAction = guardAction(serverActions.removeDestinationAction);
export const listDatabaseBackupsAction = guardRead(serverActions.listDatabaseBackupsAction);
export const createDatabaseBackupAction = guardAction(serverActions.createDatabaseBackupAction);
export const updateDatabaseBackupAction = guardAction(serverActions.updateDatabaseBackupAction);
export const removeDatabaseBackupAction = guardAction(serverActions.removeDatabaseBackupAction);
export const runDatabaseBackupAction = guardAction(serverActions.runDatabaseBackupAction);
export const listBackupFilesAction = guardRead(serverActions.listBackupFilesAction);
export const restoreBackupAction = guardAction(serverActions.restoreBackupAction);
export const listTemplatesAction = guardRead(serverActions.listTemplatesAction);
export const quickDeployCuratedTemplateAction = guardAction(serverActions.quickDeployCuratedTemplateAction);
export const quickDeployTemplateAction = guardAction(serverActions.quickDeployTemplateAction);
export const listMountsAction = guardRead(serverActions.listMountsAction);
export const createMountAction = guardAction(serverActions.createMountAction);
export const updateMountAction = guardAction(serverActions.updateMountAction);
export const removeMountAction = guardAction(serverActions.removeMountAction);

export const loadServiceEnvAction = guardRead(serverActions.loadServiceEnvAction);
export const loadServiceWebhookAction = guardRead(serverActions.loadServiceWebhookAction);
export const loadComposeFileAction = guardRead(serverActions.loadComposeFileAction);
export const loadServiceCommandsAction = guardRead(serverActions.loadServiceCommandsAction);
export const updateRedirectAction = guardShownAction(serverActions.updateRedirectAction);
export const updateSecurityAction = guardShownAction(serverActions.updateSecurityAction);
export const getDatabaseConnectionAction = guardRead(serverGetDatabaseConnectionAction);
export const getAutoDomainStatusAction = guardRead(serverGetAutoDomainStatusAction);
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
  // Discard in-memory workspace data and replace its entry in browser history.
  window.location.replace("/login");
}
