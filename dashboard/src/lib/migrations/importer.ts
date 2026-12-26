import { compose } from "./import-compose";
import { PlanBuilder, identifier } from "./import-mapping";
import { fields, invalid, list, MigrationImportError, readSource, type Fields } from "./import-source";
import type { MigrationInput, MigrationPlan, ServiceMapping } from "./import-types";

function railwayService(plan: PlanBuilder, name: unknown, spec: Fields) {
  if (!["build", "deploy", "variables", "env", "image", "startCommand", "volumes"].some((key) => key in spec)) invalid();
  const build = spec.build === undefined ? {} : fields(spec.build);
  const deploy = spec.deploy === undefined ? {} : fields(spec.deploy);
  const id = identifier(name);
  const builder = build.builder ?? (build.dockerfilePath ? "DOCKERFILE" : spec.image ? "IMAGE" : "RAILPACK");
  if (builder !== "DOCKERFILE" && builder !== "NIXPACKS" && builder !== "RAILPACK" && builder !== "IMAGE") invalid();
  const schedule = deploy.cronSchedule;
  const role = schedule ? "cron" : /worker|queue|consumer/i.test(id) || spec.role === "worker" ? "worker"
    : /^(db|database|postgres|mysql|redis)$/i.test(id) ? "database" : "web";
  const port = deploy.port ?? spec.port;
  const service = plan.service({
    name: id, role,
    builder: builder === "DOCKERFILE" ? "dockerfile" : builder === "NIXPACKS" ? "nixpacks"
      : builder === "IMAGE" ? "image" : "railpack",
    dockerfile: build.dockerfilePath, build: build.buildCommand, start: deploy.startCommand ?? spec.startCommand,
    health: deploy.healthcheckPath, replicas: deploy.numReplicas ?? spec.replicas, schedule,
    ports: port == null ? [] : [port],
  });
  plan.environment(service, spec.variables);
  plan.environment(service, spec.env);
  for (const entry of list(spec.volumes)) {
    if (typeof entry === "string") plan.volume(id, "managed", entry);
    else {
      const volume = fields(entry);
      plan.volume(id, "managed", volume.mountPath, volume.name, volume.sizeGB);
    }
  }
  if (deploy.preDeployCommand) plan.warn("Review Railway pre-deploy tasks and run schema changes once before releasing.");
  if (deploy.multiRegionConfig || spec.environments) {
    plan.warn("Map Railway region placement and environment overrides separately.");
  }
}

function railway(plan: PlanBuilder, root: Fields) {
  if (root.services === undefined) railwayService(plan, root.name ?? "web", root);
  else if (Array.isArray(root.services)) {
    for (const entry of root.services) railwayService(plan, fields(entry).name, fields(entry));
  } else {
    for (const [name, spec] of Object.entries(fields(root.services))) railwayService(plan, name, fields(spec));
  }
  // Inspect only in memory and never forward a matching substring.
  if (/RAILWAY_PRIVATE_DOMAIN|\.railway\.internal|\$\{\{/i.test(JSON.stringify(root))) {
    plan.warn("Replace Railway private network names and variable references with internal service DNS and Switchyard bindings.");
  }
  plan.warn("Confirm Railway service roles and retrieve dashboard-only variables and volumes separately.");
}

function renderRole(type: unknown, runtime: unknown): ServiceMapping["role"] {
  switch (type) {
    case "web": return runtime === "static" ? "static" : "web";
    case "static": return "static";
    case "worker": return "worker";
    case "cron": return "cron";
    case "pserv": return "private";
    case "redis":
    case "keyvalue": return "database";
    default: return invalid();
  }
}

function render(plan: PlanBuilder, root: Fields) {
  for (const entry of list(root.services)) {
    const spec = fields(entry);
    const runtime = spec.runtime ?? spec.env;
    const role = renderRole(spec.type, runtime);
    if (role === "cron" && !spec.schedule) invalid();
    const service = plan.service({
      name: spec.name, role, builder: role === "static" ? "static" : role === "database" ? "managed"
        : runtime === "image" ? "image" : runtime === "docker" || spec.dockerfilePath ? "dockerfile" : "buildpack",
      build: spec.buildCommand, start: spec.dockerCommand ?? spec.startCommand, dockerfile: spec.dockerfilePath,
      health: spec.healthCheckPath, replicas: spec.numInstances, schedule: spec.schedule,
      ports: spec.port == null ? [] : [spec.port],
    });
    plan.environment(service, spec.envVars);
    if (spec.disk != null) {
      const disk = fields(spec.disk);
      plan.volume(service.name, "managed", disk.mountPath, disk.name, disk.sizeGB);
    }
    if (spec.scaling || spec.preDeployCommand || spec.initialDeployHook) {
      plan.warn("Review Render autoscaling and deployment hooks before enabling traffic.");
    }
    if (role === "database") plan.warn("Verify Redis compatibility and migrate key-value data separately.");
  }
  for (const entry of list(root.databases)) {
    const database = fields(entry);
    const service = plan.service({ name: database.name, role: "database", builder: "managed", ports: [5432] });
    plan.volume(service.name, "managed", null, null, database.diskSizeGB);
    plan.warn("Use a separate Postgres cutover for Render databases. Verify versions, storage and credentials.");
  }
  if (root.envVarGroups) plan.warn("Expand Render environment groups privately and re-enter their variables.");
}

function vercel(plan: PlanBuilder, root: Fields) {
  if (!["framework", "buildCommand", "build", "env", "functions", "rewrites", "builds", "crons", "routes",
    "redirects", "headers", "outputDirectory", "regions", "version", "installCommand", "middleware"].some((key) => key in root)) invalid();
  const service = plan.service({
    name: root.name ?? "web", builder: "buildpack", role: "web", build: root.buildCommand,
  });
  plan.environment(service, root.env);
  if (root.build != null) plan.environment(service, fields(root.build).env);
  for (const [index, entry] of list(root.crons).entries()) {
    const cron = fields(entry);
    if (!cron.schedule || typeof cron.path !== "string" || !cron.path.startsWith("/") || cron.path.startsWith("//")) invalid();
    plan.service({ name: "cron-" + (index + 1), role: "cron", builder: "buildpack", schedule: cron.schedule });
    plan.warn("Recreate Vercel cron endpoints as authenticated scheduled jobs. Check paths and UTC schedules privately.");
  }
  plan.warn("Review Vercel Edge Middleware and serverless functions for a long-running runtime. Recreate routes and CDN behavior.");
  const metadata = JSON.stringify(root);
  if (/\bkv\b|kv_|_kv/i.test(metadata)) plan.warn("Replace Vercel KV with a compatible key-value service and migrate data.");
  if (/blob/i.test(metadata)) plan.warn("Copy Vercel Blob objects and verify bucket permissions before cutover.");
}

function heroku(plan: PlanBuilder, root: Fields) {
  plan.warn("Review Heroku buildpacks, add-ons and config vars separately. Confirm the web process listens on PORT.");
  for (const [name, command] of Object.entries(root)) {
    if (name === "release") {
      plan.warn("Review the Heroku release process separately and run it once in the cutover window.");
      continue;
    }
    const role = name === "web" ? "web" : /^(cron|clock|scheduler)$/.test(name) ? "cron" : "worker";
    const service = plan.service({ name, role, builder: "buildpack", start: command });
    if (role === "cron") plan.warn("Check the original scheduler and recreate the interval or keep a dedicated clock process.");
    if (typeof command === "string") {
      // Only the keys in leading assignments are metadata. Never copy shell values or parse arbitrary arguments.
      const assignment = /^(?:env\s+)?([A-Za-z_]\w*)=/.exec(command);
      if (assignment?.[1]) plan.environment(service, [assignment[1]]);
      if (/\$(?:PORT\b|\{PORT\})/.test(command)) plan.environment(service, ["PORT"]);
    }
  }
}

/** Parse one document without fetching dependencies, evaluating commands or retaining the source. */
export function importMigration(input: MigrationInput): MigrationPlan {
  try {
    const { provider, root } = readSource(input);
    const plan = new PlanBuilder(provider);
    switch (provider) {
      case "railway": railway(plan, root); break;
      case "render": render(plan, root); break;
      case "vercel": vercel(plan, root); break;
      case "heroku": heroku(plan, root); break;
      case "compose": compose(plan, root); break;
    }
    return plan.finish();
  } catch (error) {
    // YAML marks and syntax errors may embed entire credential-bearing lines.
    if (error instanceof MigrationImportError) throw error;
    return invalid();
  }
}
