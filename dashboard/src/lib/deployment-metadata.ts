import { parseAnsi } from "./ansi";
import { redactErrorMessage } from "./error-redaction";

/** Only recorded deployment fields belong here; current service settings are separate. */
export interface DeploymentMetadata {
  author: string | null;
  trigger: string | null;
  builder: string | null;
  image: string | null;
  server: string | null;
  region: string | null;
  replicas: number | null;
  restartPolicy: string | null;
}

const clean = (value: unknown): string | null => typeof value === "string" && value.trim()
  ? redactErrorMessage(parseAnsi(value).text, "").trim().slice(0, 500) || null : null;

export function deploymentBuilder(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const builders: Record<string, string> = { nixpacks: "Nixpacks", railpack: "Railpack", dockerfile: "Dockerfile", docker: "Image", image: "Image", static: "Static", heroku_buildpacks: "Buildpacks", paketo_buildpacks: "Buildpacks" };
  const key = value.toLowerCase();
  return Object.hasOwn(builders, key) ? builders[key] : null;
}

/** Unknown and absent fields stay unavailable, rather than borrowing today's config. */
export function normalizeDeploymentMetadata(raw: Record<string, unknown>): DeploymentMetadata {
  const policy = raw.restartPolicySwarm;
  const condition = policy && typeof policy === "object" && "Condition" in policy ? policy.Condition : raw.restartPolicy;
  return {
    author: clean(raw.commitAuthor),
    trigger: clean(raw.trigger ?? raw.triggerType),
    builder: deploymentBuilder(raw.buildType),
    image: clean(raw.dockerImage ?? raw.image),
    server: clean(raw.serverName ?? raw.serverId),
    region: clean(raw.region),
    replicas: typeof raw.replicas === "number" && Number.isInteger(raw.replicas) && raw.replicas >= 0 ? raw.replicas : null,
    restartPolicy: typeof condition === "string" && ["none", "on-failure", "any", "always", "unless-stopped"].includes(condition) ? condition : null,
  };
}

/** Infer only recognizable Dokploy event labels; git commits alone do not prove a webhook. */
export function deploymentTrigger(deployment: {
  metadata?: { trigger?: string | null };
  title?: string | null;
  description?: string | null;
}): string | null {
  const explicit = clean(deployment.metadata?.trigger);
  if (explicit) return explicit;
  const title = clean(deployment.title) ?? "";
  const description = clean(deployment.description) ?? "";
  const event = `${title}\n${description}`;
  if (/^(?:rebuild|rebuilding)(?:\s+deployment)?(?:\s*[:.—-]|\s*$)/im.test(event)) return "Rebuild";
  if (/^manual deployment(?:\s*[:.—-]|\s*$)/im.test(event)) return "Manual";
  if (/^(?:(?:deployment|deploy)(?: triggered)? (?:via|by|from) (?:a )?webhook|webhook(?: deployment)?)(?:\s*[:.—-]|\s*$)/im.test(event)
    || /^Hash:\s*(?:[a-f\d]{7,40}|[a-f\d]{64})\s*$/i.test(description)) return "Webhook";
  if (/^Commit:\s*(?:[a-f\d]{7,40}|[a-f\d]{64})\s*$/i.test(description)) return "Git deployment";
  return null;
}

/** Current/inferred image only. Callers must prefer the deployment's recorded image. */
export function deploymentImage(service: {
  kind: string;
  appName: string;
  sourceType?: string | null;
  buildType?: string | null;
  dockerImage?: string | null;
}, builder?: string | null): string | null {
  if (service.sourceType === "docker") return clean(service.dockerImage);
  const strategy = deploymentBuilder(builder) ?? deploymentBuilder(service.buildType);
  if (service.kind !== "application" || !strategy || !["Nixpacks", "Railpack", "Dockerfile"].includes(strategy)) return null;
  return service.appName.length <= 128 && /^[a-z\d]+(?:(?:[._]|__|-+)[a-z\d]+)*$/.test(service.appName) ? `${service.appName}:latest` : null;
}

export interface BuildMetadata { builder: string | null; runtimes: string[] }

const runtimeNames: Record<string, string> = {
  node: "Node.js", "node.js": "Node.js", nodejs: "Node.js", python: "Python", ruby: "Ruby", php: "PHP",
  go: "Go", golang: "Go", java: "Java", jdk: "Java", bun: "Bun", deno: "Deno", dotnet: ".NET",
  npm: "npm", pnpm: "pnpm", yarn: "Yarn", rust: "Rust", rustc: "Rust", cargo: "Cargo",
};
const runtimePattern = "node(?:\\.js|js)?|python|ruby|php|golang|go|java|jdk|bun|deno|dotnet|npm|pnpm|yarn|rustc?|cargo";
const versionPattern = "\\d{1,3}(?:\\.\\d{1,4}){0,3}(?:-[a-z\\d.-]{1,48})?";
const versionAnnouncement = new RegExp(`^(?:[↳→>•-]\\s*)?(?:(?:using|installing|detected|selected|resolved)\\s+(?:the\\s+)?|mise\\s+)?(${runtimePattern})(?:\\s+(?:runtime|version))?(?:\\s*[│║|:@=(]\\s*|\\s+)v?(${versionPattern})(?=$|[\\s│║|,;)\\]])`, "i");
const versionTable = new RegExp(`^[│║|]?\\s*(${runtimePattern})\\s*[│║|]\\s*v?(${versionPattern})(?=$|[\\s│║|,;])`, "i");
const dockerRuntimeNames: Record<string, string> = {
  node: "Node.js", python: "Python", golang: "Go", ruby: "Ruby", php: "PHP", openjdk: "Java", "eclipse-temurin": "Java",
  "oven/bun": "Bun", "denoland/deno": "Deno", "mcr.microsoft.com/dotnet/sdk": ".NET",
  "mcr.microsoft.com/dotnet/aspnet": ".NET", "mcr.microsoft.com/dotnet/runtime": ".NET",
};

/** Nix attribute names are deliberately accepted only inside a setup plan row. */
function nixPackageRuntime(token: string): string | null {
  const compact = token.match(/^(python|php)([23])(\d{1,2})$/i) ?? token.match(/^(php)([578])(\d)$/i);
  if (compact) return `${runtimeNames[compact[1].toLowerCase()]} ${compact[2]}.${compact[3]}`;
  const versioned = token.match(new RegExp(`^(${runtimePattern})(?:[-_](\\d{1,3}(?:[._]\\d{1,3})*)(?:[._]x)?|(\\d{1,3}))?$`, "i"));
  if (!versioned) return null;
  const version = (versioned[2] ?? versioned[3])?.replaceAll("_", ".");
  return `${runtimeNames[versioned[1].toLowerCase()]}${version ? ` ${version}` : ""}`;
}

function dockerBaseRuntime(line: string): string | null {
  // Accept Dockerfile instructions and BuildKit's FROM progress rows, excluding
  // shell echo commands, comments, dependencies and arbitrary image names.
  const from = line.match(/^(?:\[[^\]\r\n]{1,200}\]\s*|\d+\s*\|\s*(?:>>>\s*)?)?FROM\s+(?:--platform=\S{1,200}\s+)?([^\s]{1,300})/i);
  if (!from) return null;
  const image = from[1].replace(/^(?:docker\.io\/)?library\//, "").replace(/^docker\.io\//, "");
  const base = image.split(/[:@]/, 1)[0];
  if (!Object.hasOwn(dockerRuntimeNames, base)) return null;
  const name = dockerRuntimeNames[base];
  const version = image.slice(base.length).match(/^:v?(\d{1,3}(?:\.\d{1,4}){0,3})(?=[-@\s]|$)/)?.[1];
  return `${name}${version ? ` ${version}` : ""}`;
}

/** Extract version announcements/table rows, not dependencies or arbitrary log prose. */
export function parseBuildMetadata(logs: string): BuildMetadata {
  const text = parseAnsi(logs.slice(-2_000_000)).text;
  let builder = /\brailpack\b/i.test(text) ? "Railpack"
    : /\bnixpacks\b/i.test(text) ? "Nixpacks"
      : /load build definition from (?:[^\r\n]{0,256}\/)?Dockerfile/i.test(text) ? "Dockerfile" : null;
  const runtimes = new Set<string>();
  const add = (runtime: string | null) => { if (runtime && runtimes.size < 12) runtimes.add(runtime); };
  for (const source of text.split(/\r?\n/)) {
    if (source.length > 8_192) continue;
    const line = source.replace(/^#\d+\s+(?:\d+(?:\.\d+)?\s+)?/, "").trim();
    const setup = line.match(/^[│║|]\s*setup\s*[│║|]\s*([^│║|]*)[│║|]?\s*$/i);
    if (setup) {
      for (const token of setup[1].split(/[,\s]+/)) add(nixPackageRuntime(token));
      if (runtimes.size) builder ??= "Nixpacks";
    }
    const announced = line.match(versionTable) ?? line.match(versionAnnouncement);
    if (announced) add(`${runtimeNames[announced[1].toLowerCase()]} ${announced[2]}`);
    const base = dockerBaseRuntime(line);
    if (base) { builder ??= "Dockerfile"; add(base); }
    if (runtimes.size >= 12) break;
  }
  return { builder, runtimes: [...runtimes] };
}
