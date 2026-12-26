import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { availablePort, checked, ensure, root } from "../lib.mjs";

export function dockerPlan({ runId, port, keepArtifacts }) {
  return [
    "Check Node >= 20, Git ref and Linux Docker engine",
    `Build dashboard as switchyard-matrix-test:${runId}`,
    `Start labeled dashboard on 127.0.0.1:${port || "auto"}`,
    "Check /api/health and /login for expected content and leaked credentials",
    "Run Switchyard CLI typecheck in a disposable container",
    keepArtifacts ? "Retain the dashboard container and image" : "Remove and verify run containers and image",
  ];
}

async function checkout(ctx, branch) {
  let directory = root;
  await ctx.preflight("Git checkout", "Install Git and fetch the requested ref in this checkout.", async () => {
    const git = args => ctx.command("git", args);
    const head = await git(["rev-parse", "--verify", "HEAD"]);
    const commit = branch ? await git(["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`]) : head;
    ensure(/^[a-f0-9]{40,64}$/.test(commit), "Git did not return a commit.");
    ctx.result.commit = commit;
    if (commit !== head) {
      // A different ref must never switch branches or overwrite working files.
      directory = await mkdtemp(join(tmpdir(), "sy-matrix-ref-"));
      ctx.defer("Remove temporary checkout", `Remove temporary checkout ${directory}.`,
        () => rm(directory, { recursive: true, force: true, maxRetries: 3 }), { resource: false });
      await git(["clone", "--local", "--no-hardlinks", "--no-checkout", root, directory]);
      await git(["-C", directory, "checkout", "--detach", commit]);
    }
    return `${branch || "HEAD"} at ${commit.slice(0, 12)}`;
  });
  return directory;
}

// Discover even partially created containers by run label. Never delete by
// a guessed name or use system prune. Re-list after removal, including stopped
// containers and the exact tag, so a daemon failure cannot count as success.
async function cleanup(run, filters, image, overlay, wait) {
  const docker = args => checked(run, "docker", args);
  const ids = async args => {
    const output = await docker([...args, "--quiet", "--no-trunc", ...filters]);
    return output ? output.split(/\s+/) : [];
  };
  const containers = () => ids(["ps", "--all"]);
  const networks = () => overlay ? ids(["network", "ls"]) : [];
  const tagged = () => docker(["image", "ls", "--quiet", image]);
  const remove = async (args, find) => {
    for (const id of await find()) {
      ensure(/^[a-z0-9]{12,64}$/.test(id), "Unexpected Docker ID.");
      await run("docker", [...args, id]);
    }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await remove(["rm", "--force"], containers);
      await remove(["network", "rm"], networks);
      if (await docker(["image", "ls", "--quiet", ...filters, image])) {
        await run("docker", ["image", "rm", image]);
      }
      if (!(await containers()).length && !(await networks()).length && !(await tagged())) return;
    } catch (error) {
      if (attempt === 2) throw error;
    }
    if (attempt < 2) await wait(1000);
  }
  ensure(false, "Run resources still present after cleanup.");
}

async function probe(ctx, request, path, secrets, runId) {
  const url = `http://127.0.0.1:${ctx.result.port}${path}`;
  for (let i = 0; i < 40; i++) {
    ctx.signal.throwIfAborted();
    let response, body;
    try {
      response = await request(url, {
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(3000)]), redirect: "manual",
      });
      body = await response.text();
    } catch {
      await ctx.wait(750);
      continue;
    }
    const content = JSON.stringify([...response.headers]) + body;
    ensure(!secrets.some(secret => content.includes(secret)), "Response exposed a test credential.");
    ensure(response.status === 200, `Expected HTTP 200, got ${response.status}.`);
    if (path === "/api/health") {
      const health = JSON.parse(body);
      ensure(health?.ok === true && health.version === runId, "Unexpected dashboard health or version.");
    } else {
      ensure(body.includes("Sign in to Switchyard"), "Missing Switchyard sign-in page.");
    }
    return "HTTP 200, expected content, no test credentials";
  }
  ensure(false, "Dashboard did not become reachable.");
}

async function typecheck(ctx, directory, labels, name) {
  // Expose only source files, read-only. npm ci and the pretypecheck hook
  // write to the container's own filesystem, never the user's checkout.
  const sources = ["cli/src", "cli/package.json", "cli/package-lock.json", "cli/tsconfig.json",
    "cli/tsup.config.ts", "dashboard/src/lib", "scripts/prepare-blueprints.mjs",
    "scripts/http-logs-source.mjs", "scripts/http-logs-source.d.mts"];
  const mounts = sources.flatMap(path => ["--mount",
    `type=bind,"source=${join(directory, path).replaceAll('"', '""')}",target=/input/${path},readonly`]);
  await ctx.command("docker", [
    "run", "--rm", "--name", `${name}-cli`, ...labels, ...mounts, "--workdir", "/work",
    "node:22-alpine", "sh", "-ec",
    "cp -R /input/. . && cd cli && npm ci --no-audit --no-fund && npm run typecheck",
  ], { timeout: 600_000 });
}

export async function dashboardSmoke(ctx, options, deps, overlay) {
  const { runId, branch } = options;
  const { step, preflight, command, result } = ctx;
  const name = overlay ? `${runId}-cursor` : runId;
  const image = `switchyard-matrix-test:${name}`;
  const label = `switchyard.test-matrix=${runId}`;
  const filters = ["--filter", `label=${label}`];
  const flags = ["--label", label];
  const docker = args => command("docker", args);
  await preflight("Node >= 20", "Install Node.js 22 and reopen the terminal.", () => {
    ensure(parseInt(process.versions.node) >= 20, "Node is too old.");
    return process.version;
  });
  const directory = await checkout(ctx, branch);
  await preflight("Linux Docker engine", "Start a local Linux Docker engine. Check docker info, docker context show and DOCKER_HOST.", async () => {
    const env = deps.env ?? process.env;
    const endpoint = (!env.DOCKER_CONTEXT && env.DOCKER_HOST) ||
      await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    ensure(/^(unix:\/\/|npipe:\/\/\/\/\.\/pipe\/|tcp:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$)/i.test(endpoint),
      "Select a local Docker context.");
    ensure(await docker(["info", "--format", "{{.OSType}}"]) === "linux", "A Linux engine is required.");
  });
  if (overlay) await overlay.preflight(ctx, directory);
  await preflight("Docker resource isolation", "Leave existing resources in place and retry with a new run ID.", async () => {
    ensure(!await docker(["image", "ls", "--quiet", image])
      && !await docker(["ps", "--all", "--quiet", ...filters])
      && (!overlay || !await docker(["network", "ls", "--quiet", ...filters])), "Run ID already in use.");
  });

  const keep = options.keepArtifacts && !overlay;
  if (!keep) {
    ctx.defer("Verify Docker teardown", `Inspect Docker resources with label ${label} and remove leftovers for ${result.target}.`,
      () => cleanup(ctx.run, filters, image, overlay, deps.wait ?? sleep));
  }
  await step("Build dashboard", "Check Docker disk space, registry access and docker build dashboard/.", async () => {
    await command("docker", ["build", ...flags, "--build-arg", `SWITCHYARD_VERSION=${runId}`, "--tag", image, "dashboard/"],
      { cwd: directory, timeout: 900_000 });
    ensure(await docker(["image", "ls", "--quiet", ...filters, image]),
      "The builder did not load the labeled image into the local Docker engine.");
    return image;
  });
  const network = `${name}-overlay`;
  if (overlay) await overlay.create(ctx, network, flags);
  await preflight("Loopback port", "Choose an unused --port or omit it for automatic selection.", async () => {
    result.port = await (deps.port ?? availablePort)(options.port);
    return `127.0.0.1:${result.port}`;
  });
  const env = {
    DOKPLOY_URL: "http://127.0.0.1:1",
    DOKPLOY_EMAIL: `${name}@example.invalid`,
    DOKPLOY_PASSWORD: randomBytes(24).toString("hex"),
    SWITCHYARD_SESSION_SECRET: randomBytes(32).toString("hex"),
  };
  await step("Start isolated dashboard", "Check Docker port forwarding and retry with an unused port.", async () => {
    await command("docker", [
      "run", "--detach", "--pull=never", "--name", name, ...flags, "--publish", `127.0.0.1:${result.port}:3001`,
      ...(overlay ? ["--network", network] : []),
      ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), image,
    ], { signal: undefined });
    return name;
  });
  for (const path of ["/api/health", "/login"]) {
    await step(`GET ${path}`, `Check the dashboard's ${path} route and Docker logs for ${name}.`,
      () => probe(ctx, deps.fetch ?? fetch, path, Object.values(env), runId));
  }
  if (overlay) await overlay.verify(ctx, { network, name, image, flags, runId });
  await step("Switchyard CLI typecheck", "Check Docker file sharing and npm access. Reproduce with npm ci and npm run typecheck in cli/.",
    () => typecheck(ctx, directory, flags, name));
  if (keep) result.checks.push({ name: "Retain dashboard and image (--keep-artifacts)", status: "SKIPPED", durationMs: 0 });
}
