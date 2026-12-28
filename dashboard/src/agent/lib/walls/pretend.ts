/** For the tests of the walls: a small Dokploy and a small Docker that keep what they are told. */
import type { Look, Net, Place } from "./docker";
import type { App, Kind, Project } from "./projects";

export const net = (name: string, extra: Partial<Net> = {}): Net => ({ id: `docker:${name}`, name, fit: true, stack: null, ...extra });
export const place = (appName: string, networks: string[], extra: Partial<Place> = {}): Place => ({
  appName, networks, part: null, kind: "service", id: `${appName}${extra.part ? `-${extra.part}` : ""}`, home: "", lost: [], running: true, pauses: false, doors: [], free: null, rides: null, routed: false, ...extra,
});
export const app = (id: string, kind: Kind = "application", extra: Partial<App> = {}): App => ({ kind, id, name: id, appName: `${id}-x1`, busy: false, remote: false, ...extra });
export const project = (id: string, ...apps: App[]): Project => ({ id, name: id, apps });

type Row = Record<string, unknown>;

export class World {
  networks: Net[] = [net("dokploy-network"), net("bridge", { fit: false })];
  places: Place[] = [];
  routers: Look["routers"] = [{ id: "router", networks: ["dokploy-network"] }];
  projects: { projectId: string; name: string; environments: Row[] }[] = [];
  /** Dokploy's rows, by "application:id". */
  saved: Record<string, Row> = {};
  rows: { networkId: string; name: string }[] = [];
  calls: string[] = [];
  /** Answers with an error instead: part of a call → what is wrong. */
  broken: Record<string, string> = {};
  files: Record<string, string> = {};

  /** Looks at every moment in between, when something changed. */
  watch = () => {};

  look = async (): Promise<Look> => structuredClone({ networks: this.networks, places: this.places, routers: this.routers });
  dockerNetworks = async (): Promise<Net[]> => (await this.look()).networks;
  connect = async (network: string, id: string): Promise<void> => this.change(`connect ${network} ${id}`, id, (on) => [...new Set([...on, network])]);
  disconnect = async (network: string, id: string): Promise<void> => this.change(`disconnect ${network} ${id}`, id, (on) => on.filter((name) => name !== network));
  switchService = async (id: string, networks: string[]): Promise<void> => this.change(`switch ${id} ${networks.join(" ")}`, id, () => networks);
  leadVisitors = async (parts: string[], network: string) => {
    this.calls.push(`lead ${parts.join(" ")} over ${network}`);
    return async (): Promise<void> => { this.calls.push("let go"); };
  };
  removeNetwork = async (id: string): Promise<void> => { this.networks = this.networks.filter((one) => one.id !== id); };

  private change(call: string, id: string, to: (networks: string[]) => string[]): void {
    this.calls.push(call);
    for (const [part, message] of Object.entries(this.broken)) if (call.includes(part)) throw Object.assign(new Error(message), { broken: part });
    const one = this.places.find((somewhere) => somewhere.id === id) ?? this.routers.find((router) => router.id === id)!;
    one.networks = to(one.networks);
    this.watch();
  }

  /** The two are on a network together. "router" is one of them, everything else has the id of its place. */
  meet(a: string, b: string): boolean {
    const on = (id: string) => [...this.places, ...this.routers].find((one) => one.id === id)?.networks ?? [];
    return on(a).some((name) => on(b).includes(name));
  }

  /** Docker knows the network that a container was made with only as long as it stands there itself, or something else on this computer that runs. */
  canStart(id: string): boolean {
    const { home, networks, lost } = this.places.find((one) => one.id === id)!;
    const running = [...this.routers, ...this.places.filter((place) => place.running)];
    return !lost.length && this.networks.some(({ name }) => name === home) && (networks.includes(home) || running.some((one) => one.networks.includes(home)));
  }

  addProject(projectId: string): string {
    this.projects.push({ projectId, name: projectId, environments: [{ environmentId: `${projectId}-e`, applications: [], compose: [], postgres: [], redis: [] }] });
    return `${projectId}-e`;
  }

  /** As if Dokploy had been told to make it, and, with networks, as if it ran there. */
  add(projectId: string, kind: Kind, id: string, networks?: string[], extra: Row = {}): void {
    const owner = this.projects.find((one) => one.projectId === projectId)!;
    const row = { [`${kind}Id`]: id, name: id, appName: `${id}-x1`, serverId: null, environment: { projectId }, ...extra };
    (owner.environments[0][kind === "application" ? "applications" : kind] as Row[]).push(row);
    this.saved[`${kind}:${id}`] = row;
    if (networks) this.places.push(place(`${id}-x1`, networks));
  }

  /** What Dokploy knows about where an app belongs, with the names of the networks. */
  belongs(kind: Kind, id: string): unknown {
    const names = (ids: unknown) => (ids as string[] | undefined ?? []).map((one) => this.rows.find(({ networkId }) => networkId === one)?.name ?? one);
    const { networkIds, detachDokployNetwork, serviceNetworks } = this.saved[`${kind}:${id}`];
    return kind === "compose"
      ? (serviceNetworks as { serviceName: string; networkIds: string[]; detachDokployNetwork: boolean }[] | undefined ?? []).map((one) => [one.serviceName, names(one.networkIds), one.detachDokployNetwork])
      : [names(networkIds), detachDokployNetwork ?? false];
  }

  dokploy = async (path: string, init?: { method?: string; body?: unknown }): Promise<unknown> => {
    const body = (init?.body ?? {}) as Row;
    const [name, query = ""] = path.split("?");
    const [router, verb] = name.split(".");
    const asked = new URLSearchParams(query);
    if (init?.method === "POST") this.calls.push(`${name} ${JSON.stringify(body)}`);
    for (const [part, message] of Object.entries(this.broken)) if (`${path} ${JSON.stringify(body)}`.includes(part)) throw new Error(message);
    if (name === "project.all") return structuredClone(this.projects);
    if (name === "project.one") return structuredClone(this.projects.find(({ projectId }) => projectId === asked.get("projectId")));
    if (name === "project.remove") { this.projects = this.projects.filter(({ projectId }) => projectId !== body.projectId); return {}; }
    if (router === "network") return this.network(verb, body);
    if (name === "compose.getConvertedCompose") return this.files[asked.get("composeId")!] ?? Promise.reject(new Error("no such file"));
    if (name === "compose.loadServices") return [];
    const id = String(body[`${router}Id`] ?? asked.get(`${router}Id`));
    const row = this.saved[`${router}:${id}`];
    if (verb === "one") return structuredClone(row);
    if (verb === "redeploy") {
      // It answers at once. The update waits its turn, and then stands at the end of the list.
      const update: Row = { deploymentId: `update ${this.calls.length}`, createdAt: new Date().toISOString(), status: "running" };
      setTimeout(() => { row.deployments = [...(row.deployments as Row[] | undefined ?? []), update]; }, 5_000);
      setTimeout(() => {
        // Unless it is told to leave them out, Dokploy adds the stack's own network, and the shared one for a page.
        const told = this.belongs(router as Kind, id) as [string, string[], boolean][];
        const pages = (row.domains as { serviceName: string }[] | undefined ?? []).map(({ serviceName }) => serviceName);
        for (const one of this.places.filter(({ appName }) => appName === row.appName)) {
          const [, networks, alone] = told.find(([part]) => part === one.part) ?? ["", [], false];
          one.networks = [...networks, ...(alone ? [] : [`${row.appName}_default`, ...(pages.includes(one.part!) ? ["dokploy-network"] : [])])];
        }
        update.status = this.broken[String(row.appName)] ? "error" : "done";
        this.watch();
      }, 20_000);
    }
    if (verb === "update") return Object.assign(row, structuredClone(body));
    if (verb === "delete" || verb === "remove") {
      for (const environment of this.projects.flatMap(({ environments }) => environments)) {
        for (const list of Object.values(environment)) if (Array.isArray(list) && list.includes(row)) list.splice(list.indexOf(row), 1);
      }
      this.places = this.places.filter(({ appName }) => appName !== row.appName);
      return structuredClone(row);
    }
    return {};
  };

  private network(verb: string, body: Row): unknown {
    const row = this.rows.find(({ networkId }) => networkId === body.networkId);
    if (verb === "all") return structuredClone(this.rows);
    if (verb === "create") {
      const name = String(body.name);
      if (this.networks.some((one) => one.name === name)) throw new Error(`network with name ${name} already exists`);
      this.networks.push(net(name));
      this.rows.push({ networkId: `id:${name}`, name });
    } else if (verb === "import") for (const name of body.names as string[]) this.rows.push({ networkId: `id:${name}`, name });
    else if (verb === "recreate") this.networks.push(net(row!.name));
    else if (verb === "remove") {
      if (this.places.some(({ networks }) => networks.includes(row!.name))) throw new Error("network is in use by task");
      this.networks = this.networks.filter(({ name }) => name !== row!.name);
      this.rows = this.rows.filter((one) => one !== row);
    }
    return {};
  }
}
