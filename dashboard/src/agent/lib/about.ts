/** What runs here: for the last part of the settings, and to send along when something is wrong. */
import "server-only";
import Docker from "dockerode";
import { Refusal } from "./core/route";
import { request } from "./dokploy";

export interface About {
  version: string;
  /** Dokploy's. */
  engine: string | null;
  docker: string | null;
  computer: string | null;
  /** Docker Desktop: Windows or a Mac, where the app brings new versions. */
  desktop: boolean;
}

const PUBLISHED = "https://registry.npmjs.org/switchyard-cli/latest";

export async function aboutThis(): Promise<About> {
  const [docker, engine] = await Promise.all([
    new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" }).info().catch(() => null) as Promise<{
      ServerVersion: string; OperatingSystem: string; Architecture: string; NCPU: number; MemTotal: number;
    } | null>,
    request<string>("settings.getDokployVersion").catch(() => null),
  ]);
  return {
    version: process.env.SWITCHYARD_VERSION || "dev",
    engine: typeof engine === "string" ? engine.replace(/^v/, "") : null,
    docker: docker?.ServerVersion ?? null,
    computer: docker && `${docker.OperatingSystem}, ${docker.Architecture}, ${docker.NCPU} processors, ${(docker.MemTotal / 1024 ** 3).toFixed(1)} GB of memory`,
    desktop: docker?.OperatingSystem === "Docker Desktop",
  };
}

const stableParts = (version: string) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)?.slice(1).map(Number);

/** npm's latest is stable. The installed dashboard may still be a beta of that release. */
export function isNewer(version: string, than: string): boolean {
  const base = than.replace(/-beta\.(?:0|[1-9]\d*)$/, "");
  const [ours, theirs] = [stableParts(base), stableParts(version)];
  if (!ours || !theirs) return false;
  const place = theirs.findIndex((number, index) => number !== ours[index]);
  return place === -1 ? base !== than : theirs[place] > ours[place];
}

/** Only when somebody asks: Switchyard doesn't report anywhere by itself. */
export async function newestVersion(): Promise<string> {
  const answer = await fetch(PUBLISHED, { signal: AbortSignal.timeout(10_000), cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null)).catch(() => null) as { version?: unknown } | null;
  if (typeof answer?.version !== "string" || !stableParts(answer.version)) throw new Refusal("Switchyard couldn't look for a new version. Is this computer connected to the internet?", 502);
  return answer.version;
}
