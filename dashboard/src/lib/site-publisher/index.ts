import "server-only";
import { saveChosenAppBuilder } from "@/lib/builder-auto";
import { isGitSource } from "@/lib/deploy-triggers";
import { newestDeployment } from "@/lib/deployment-commit";
import {
  applyDeployOptions, loadWorkspace, requireServiceOwnership, rollbackToDeployment, type Application, type BuildTypePatch,
} from "@/lib/dokploy";
import { serviceRedactor } from "@/lib/platform/service-redaction";
import { checkDomain, probe, targetUrl } from "./domains";
import { emptyMonitor, loadHistory, observe } from "./history";
import type { Framework, PublisherApp, PublisherCommand, PublisherView } from "./model";
import { signPreview, verifyPreview } from "./preview";
import { releaseSnapshots } from "./releases";
import { PublisherError, publisherCommand, validId } from "./validation";

export { PublisherError } from "./validation";
export type { PublisherView, PublisherCommand } from "./model";

async function applications() {
  // loadWorkspace enumerates the current session's tree before fetching details.
  const { services } = await loadWorkspace({ includeRuntime: false });
  const apps = services.filter((app): app is Application => app.kind === "application" && validId(app.id));
  // The browser selects applications and bindings by ID. A duplicate would
  // let a preview, probe or rollback act on a different row than the one shown.
  if (new Set(apps.map(app => app.id)).size !== apps.length ||
      apps.some(app => new Set(app.domains.map(domain => domain.domainId)).size !== app.domains.length)) {
    throw new PublisherError("Ambiguous application or domain. Refresh the workspace.", 409);
  }
  return apps;
}

function deploying(app: Application) {
  const latest = newestDeployment(app.deployments);
  if (latest?.status === "running" || latest?.status === "queued") return true;
  // Match applyDeployOptions when Dokploy retains a stale application status.
  return app.status === "running" && !(latest && ["done", "error", "cancelled", "canceled"].includes(latest.status));
}

function buildSettings(framework: Framework, output: string): BuildTypePatch {
  switch (framework) {
    case "static": return { buildType: "static", publishDirectory: output, isStaticSpa: false };
    case "nextjs": return { buildType: "nixpacks", isStaticSpa: false };
    case "vite": case "astro":
      return { buildType: "nixpacks", publishDirectory: output, isStaticSpa: framework === "vite" };
  }
}

async function project(scope: string, applications: Application[]): Promise<PublisherView> {
  const history = await loadHistory(scope);
  const apps = applications.map((app): PublisherApp => {
    // A label or a route prefix may contain a copied variable. Never send or
    // probe a redacted URL, since changing it could target a different service.
    const redact = serviceRedactor(app);
    return {
      id: app.id,
      projectId: app.projectId,
      name: redact(app.name).trim().slice(0, 128) || "Application",
      canPublish: isGitSource(app.sourceType) || app.sourceType === "azure-devops" || app.sourceType === "drop",
      busy: deploying(app),
      suggestedFramework: app.buildType === "static" ? "static" : null,
      domains: app.domains.flatMap(domain => {
        const url = targetUrl(domain);
        if (!url || redact(url) !== url) return [];
        const id = domain.domainId;
        const record = history({ serviceId: app.id, domainId: id, url });
        return [{ id, url, monitor: record?.monitor ?? emptyMonitor(), checklist: record?.checklist }];
      }),
      releases: releaseSnapshots(app.deployments),
    };
  });
  return { apps };
}

export async function getPublisher(scope: string): Promise<PublisherView> {
  return project(scope, await applications());
}

function binding(app: PublisherApp, domainId: string) {
  const domain = app.domains.find(entry => entry.id === domainId);
  const release = app.releases.find(entry => entry.current);
  if (domain && release) return { appId: app.id, domainId, url: domain.url, deploymentId: release.id };
}

export async function previewTarget(scope: string, token: string) {
  return verifyPreview(scope, token, async (appId, domainId) => {
    const { apps } = await getPublisher(scope);
    const app = apps.find(entry => entry.id === appId);
    if (app) return binding(app, domainId);
  });
}

async function deploy(app: Application, summary: PublisherApp,
  command: Extract<PublisherCommand, { action: "publish" | "rollback" }>) {
  if (summary.busy) throw new PublisherError("Wait for this deployment to finish.", 409);
  if (command.action === "publish") {
    if (!summary.canPublish) throw new PublisherError("Connect a source repository or upload the site first.", 409);
    await saveChosenAppBuilder(app.id, buildSettings(command.framework, command.output));
    await applyDeployOptions(app.id, { kind: "deploy" });
  } else {
    const snapshot = summary.releases.find(release => release.id === command.releaseId && release.restorable);
    const deployment = app.deployments.find(item => item.deploymentId === snapshot?.id);
    if (!snapshot || !validId(deployment?.rollbackId)) throw new PublisherError("This release cannot be restored.", 409);
    // The rollback RPC accepts only the opaque snapshot handle. Recheck the
    // selected application in its original scope immediately before using it.
    await requireServiceOwnership("application", app.id, { projectId: app.projectId, environmentId: app.environmentId });
    await rollbackToDeployment(deployment.rollbackId);
  }
  // A successful mutation means queued, not that the release is already live.
  summary.busy = true;
}

export async function runPublisher(scope: string, input: unknown): Promise<PublisherView> {
  const command = publisherCommand(input);
  const current = await applications();
  const app = current.find(entry => entry.id === command.appId);
  if (!app) throw new PublisherError("Application unavailable.", 404);
  const view = await project(scope, current);
  const summary = view.apps.find(entry => entry.id === app.id)!;
  if (command.action === "publish" || command.action === "rollback") {
    await deploy(app, summary, command);
    return view;
  }

  const domain = summary.domains.find(entry => entry.id === command.domainId);
  if (!domain) throw new PublisherError("Choose a public domain assigned to this application.", 404);
  const target = { serviceId: app.id, domainId: domain.id, url: domain.url };
  switch (command.action) {
    case "preview": {
      const release = binding(summary, domain.id);
      if (!release) throw new PublisherError("Publish a successful release before making a preview.", 409);
      view.preview = await signPreview(scope, release, command.minutes);
      return view;
    }
    case "probe":
      await observe(scope, target, { sample: await probe(domain.url), threshold: command.threshold });
      break;
    case "check": {
      const hosts = summary.domains.map(entry => new URL(entry.url).hostname);
      const expected = app.serverId ? undefined : process.env.SWITCHYARD_HOST_IP;
      await observe(scope, target, await checkDomain(domain.url, command.redirect, hosts, expected));
      break;
    }
  }
  return project(scope, current);
}
