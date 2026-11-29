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

export interface BuildMetadata { builder: string | null; runtimes: string[] }

/** Extract version announcements/table rows, not dependencies or arbitrary log prose. */
export function parseBuildMetadata(logs: string): BuildMetadata {
  const text = parseAnsi(logs.slice(-2_000_000)).text;
  const builder = /\brailpack\b/i.test(text) ? "Railpack"
    : /\bnixpacks\b/i.test(text) ? "Nixpacks"
      : /load build definition from (?:[^\r\n]{0,256}\/)?Dockerfile/i.test(text) ? "Dockerfile" : null;
  const runtimes = new Set<string>();
  const names: Record<string, string> = { node: "Node.js", "node.js": "Node.js", nodejs: "Node.js", python: "Python", ruby: "Ruby", php: "PHP", go: "Go", golang: "Go", java: "Java", bun: "Bun", deno: "Deno", dotnet: ".NET" };
  const pattern = /(?:^|[\s│║|])(?:using\s+|installing\s+|detected\s+)?(node(?:\.js|js)?|python|ruby|php|golang|go|java|bun|deno|dotnet)(?:\s*[│║|:@=]\s*|\s+(?:version\s+)?|\s*@\s*)v?(\d{1,3}\.\d{1,3}(?:\.\d{1,4})?(?:-[a-z\d.-]+)?)(?=$|[\s│║|,;])/gim;
  for (const match of text.matchAll(pattern)) {
    runtimes.add(`${names[match[1].toLowerCase()]} ${match[2]}`);
    if (runtimes.size === 12) break;
  }
  return { builder, runtimes: [...runtimes] };
}
