/** Dokploy's projects and what is in them, across all of a project's environments: they share one wall. */
import "server-only";
import type { EndpointSpec } from "dockerode";
import { readRunState } from "../docker-tasks";
import { quietly } from "../dokploy";

/** The router of Dokploy's API → the list it is in. */
const LISTS = {
  application: "applications", compose: "compose",
  postgres: "postgres", mysql: "mysql", mariadb: "mariadb", mongo: "mongo", redis: "redis", libsql: "libsql",
} as const;
export type Kind = keyof typeof LISTS;
export const isKind = (word: string): word is Kind => Object.hasOwn(LISTS, word);

export interface App {
  kind: Kind;
  id: string;
  name: string;
  /** Its private name: what the others in its network call it. */
  appName: string;
  /** Dokploy starts a new version of it right now. */
  busy: boolean;
  /** It runs on another computer. Nothing that this one's Docker says is about it. */
  remote: boolean;
}
export interface Project { id: string; name: string; apps: App[] }

type RawApp = Record<string, string | null | undefined>;
interface RawProject { projectId: string; name: string; environments: Partial<Record<(typeof LISTS)[Kind], RawApp[]>>[] }

function toProject({ projectId, name, environments }: RawProject): Project {
  const apps = environments.flatMap((environment) => Object.entries(LISTS).flatMap(([kind, list]) => (environment[list] ?? []).map((raw): App => ({
    kind: kind as Kind, id: raw[`${kind}Id`] ?? "", name: raw.name ?? "", appName: raw.appName ?? "",
    busy: (raw.applicationStatus ?? raw.composeStatus) === "running", remote: Boolean(raw.serverId),
  }))));
  return { id: projectId, name, apps };
}

/** `project.all` leaves out the private names. */
export const readProject = async (id: string): Promise<Project> => toProject(await quietly<RawProject>(`project.one?projectId=${encodeURIComponent(id)}`));

/** The ones that Dokploy starts a new version of right now. */
export async function updating(apps: readonly App[]): Promise<App[]> {
  const busy: App[] = [];
  for (const app of apps) {
    if (!app.busy || app.remote) continue;
    // Dokploy can go on saying so after an update that was cut off. The list of updates knows better, and for a database, which has none, Docker.
    if (app.kind === "application" || app.kind === "compose") {
      const { deployments } = await readSaved(app.kind, app.id);
      if (!deployments || ["running", "queued"].includes(deployments[0]?.status ?? "")) busy.push(app);
    } else {
      const { running, wanted } = await readRunState({ kind: "database", appName: app.appName });
      if (running < wanted) busy.push(app);
    }
  }
  return busy;
}

export async function readProjects(): Promise<Project[]> {
  const all = await quietly<RawProject[]>("project.all");
  return Promise.all(all.map(({ projectId }) => readProject(projectId)));
}

/** `attachDokployNetwork`: on the shared one, too, although its file doesn't say so and it has no address. */
export interface StackNetworks { serviceName: string; networkIds: string[]; detachDokployNetwork?: boolean; attachDokployNetwork?: boolean }

/** The parts of Dokploy's answer about an app that decide where it is reachable. */
export interface Saved {
  name: string;
  appName: string;
  serverId?: string | null;
  environment: { projectId: string };
  // An app or a database
  networkIds?: string[] | null;
  detachDokployNetwork?: boolean | null;
  /** An older way to choose networks. Where there is such a list, Dokploy follows no other. */
  networkSwarm?: { Target?: string; Aliases?: string[] | null; DriverOpts?: Record<string, string> | null }[] | null;
  labelsSwarm?: Record<string, string> | null;
  endpointSpecSwarm?: EndpointSpec | null;
  ports?: { publishedPort: number; targetPort: number; protocol?: string }[];
  /** The newest first. */
  deployments?: { deploymentId?: string; createdAt?: string; status?: string | null; rollbackId?: string | null; rollback?: { rollbackId?: string } | null }[];
  // A stack
  composeFile?: string | null;
  composeType?: string | null;
  sourceType?: string | null;
  isolatedDeployment?: boolean | null;
  domains?: { serviceName?: string | null }[];
  serviceNetworks?: StackNetworks[] | null;
}

export async function readSaved(kind: Kind, id: string): Promise<Saved> {
  const saved = await quietly<Saved>(`${kind}.one?${kind}Id=${encodeURIComponent(id)}`);
  // Dokploy lists them in no order that one could count on.
  saved.deployments?.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  return saved;
}
