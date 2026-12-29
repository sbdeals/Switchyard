import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const api = vi.hoisted(() => ({
  listNetworks: vi.fn(), listServices: vi.fn(), listContainers: vi.fn(), listImages: vi.fn(), listTasks: vi.fn(), dial: vi.fn(),
  connect: vi.fn(), disconnect: vi.fn(), inspectContainer: vi.fn(), start: vi.fn(), inspectService: vi.fn(), update: vi.fn(), removeImage: vi.fn(),
  swarmInspect: vi.fn(), listNodes: vi.fn(), swarmUpdate: vi.fn(),
}));
vi.mock("dockerode", () => ({ default: class {
  modem = { dial: api.dial };
  swarmInspect = api.swarmInspect; listNodes = api.listNodes; swarmUpdate = api.swarmUpdate;
  listNetworks = api.listNetworks; listServices = api.listServices; listContainers = api.listContainers; listImages = api.listImages; listTasks = api.listTasks;
  getNetwork = (name: string) => ({ connect: (options: object) => api.connect(name, options), disconnect: (options: object) => api.disconnect(name, options) });
  getContainer = (id: string) => ({ inspect: () => api.inspectContainer(id), start: () => api.start(id) });
  getService = () => ({ inspect: api.inspectService, update: api.update });
  getImage = (id: string) => ({ remove: () => api.removeImage(id) });
} }));
vi.mock("../containers", () => ({ runOnce: vi.fn() }));

import { holding } from "../backup/hold";
import { runOnce } from "../containers";
import { taskOf } from "../pretend-task";
import { DidNotStart, bePatient, connect, disconnect, endSpareCopies, giveUpAddress, keepPlace, leadVisitors, look, removeUnused, startAgain, switchService, whatFailed } from "./docker";

const overlay = (Name: string) => ({ Id: `id-${Name}`, Name, Driver: "overlay", Scope: "swarm", Attachable: true, Labels: {} });
const bridge = (Name: string, stack?: string) => ({ Id: `id-${Name}`, Name, Driver: "bridge", Scope: "local", Attachable: false, Labels: stack ? { "com.docker.compose.project": stack } : {} });
const container = (Id: string, name: string, networks: string[], extra: Record<string, unknown> = {}) => ({
  Id, Names: [`/${name}`], Labels: {}, State: "running", Mounts: [], Ports: [], HostConfig: { NetworkMode: "x" },
  NetworkSettings: { Networks: Object.fromEntries(networks.map((network) => [network, { NetworkID: `id-${network}` }])) }, ...extra,
});
const failure = (statusCode: number, message: string) => Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode });

beforeEach(() => {
  vi.resetAllMocks();
  api.listNetworks.mockResolvedValue([overlay("dokploy-network"), overlay("switchyard-wall-p"), bridge("shop_default", "shop"), bridge("bridge")]);
  api.listServices.mockResolvedValue([]);
  api.listContainers.mockResolvedValue([]);
  api.inspectContainer.mockResolvedValue({ HostConfig: { Privileged: false } });
});

describe("a look at what runs", () => {
  it("keeps all projects visible when Docker returns null lists for a running container", async () => {
    api.listContainers.mockResolvedValue([
      container("unrelated", "unrelated", [], { Ports: null, Mounts: null }),
      container("web", "shop-web", ["shop_default"], {
        Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web" },
        Ports: [{ PublicPort: 8080, IP: "127.0.0.1" }],
      }),
    ]);
    const { places } = await look();
    expect(places).toHaveLength(2);
    expect(places).toContainEqual(expect.objectContaining({ id: "unrelated", running: true, doors: [], free: null }));
    expect(places).toContainEqual(expect.objectContaining({ appName: "shop", networks: ["shop_default"], doors: [{ port: 8080, here: true }] }));
  });

  it("doesn't believe an app that calls itself the router: that one stands in every project", async () => {
    const evil = { "com.docker.compose.project": "evil", "com.docker.compose.service": "web" };
    const all = [
      container("c1", "evil-web-1", ["switchyard-wall-p"], { Labels: { ...taskOf("dokploy-traefik").Labels, ...evil } }),
      container("c2", "switchyard-traefik", ["switchyard-wall-p"], { Labels: evil }),
      container("c3", "", ["switchyard-wall-p"], { ...taskOf("dokploy-traefik", evil) }),
      container("r", "dokploy-traefik", ["dokploy-network"]),
    ];
    api.listContainers.mockImplementation(async ({ filters }: { filters?: object }) => (filters ? [] : all));
    const { routers, places } = await look();
    expect(routers.map(({ id }) => id)).toEqual(["r"]);
    expect(places).toMatchObject(Array(3).fill({ appName: "evil", part: "web", kind: "container" }));
  });

  it("knows services, parts of stacks and the router, and counts a service only once", async () => {
    api.listServices.mockResolvedValue([
      { ID: "s1", Spec: { Name: "web-1", TaskTemplate: { Networks: [{ Target: "id-switchyard-wall-p" }], ContainerSpec: {} } }, Endpoint: { Ports: [{ PublishedPort: 8081 }] }, ServiceStatus: { RunningTasks: 1 } },
      { ID: "s2", Spec: { Name: "farm_db", Labels: { "com.docker.stack.namespace": "farm" }, TaskTemplate: { Networks: [{ Target: "gone" }] } }, ServiceStatus: { RunningTasks: 0 } },
    ]);
    api.listContainers.mockResolvedValue([
      container("c1", "web-1.1.abc", ["switchyard-wall-p"], taskOf("web-1")),
      container("c2", "shop-web-1", ["shop_default", "dokploy-network"], { Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web", "traefik.enable": "true" }, Ports: [{ PublicPort: 9000, IP: "0.0.0.0" }, { PublicPort: 9000, IP: "::" }, { PublicPort: 9001, IP: "127.0.0.1" }, { PublicPort: 9002, IP: "::1" }, { PrivatePort: 80 }] }),
      container("c3", "dokploy-traefik", ["dokploy-network"]),
      container("c4", "switchyard-traefik", ["dokploy-network"], { State: "exited" }),
    ]);
    const { places, routers, networks } = await look();
    expect(places.map(({ appName, part, kind, networks: on, running, doors, routed }) => [appName, part, kind, on, running, doors, routed])).toEqual([
      ["web-1", null, "service", ["switchyard-wall-p"], true, [{ port: 8081, here: false }], false],
      ["farm", "db", "service", ["gone"], false, [], false],
      ["shop", "web", "container", ["shop_default", "dokploy-network"], true, [{ port: 9000, here: false }, { port: 9000, here: false }, { port: 9001, here: true }, { port: 9002, here: true }], true],
    ]);
    expect(routers).toEqual([{ id: "c3", networks: ["dokploy-network"] }]);
    expect(networks.map(({ name, fit, stack }) => [name, fit, stack])).toEqual([["dokploy-network", true, null], ["switchyard-wall-p", true, null], ["shop_default", false, "shop"], ["bridge", false, null]]);
  });

  it("notices what no wall holds, and a stopped part that asks for a network that is gone", async () => {
    const stack = { "com.docker.compose.project": "shop" };
    api.listContainers.mockResolvedValue([
      container("h", "shop-home-1", ["host"], { Labels: stack, HostConfig: { NetworkMode: "host" } }),
      container("d", "shop-watch-1", ["shop_default"], { Labels: stack, Mounts: [{ Source: "/var/run/docker.sock" }] }),
      container("p", "shop-vpn-1", ["shop_default"], { Labels: stack }),
      container("n", "shop-web-1", ["shop_default"], { Labels: stack, Mounts: [{ Source: "/var/lib/shop" }, {}] }),
      container("o", "shop-old-1", [], { Labels: stack, State: "exited", NetworkSettings: { Networks: { "switchyard-wall-p": { NetworkID: "an-old-id" }, shop_default: { NetworkID: "" } } } }),
    ]);
    api.inspectContainer.mockImplementation(async (id: string) => ({ HostConfig: { Privileged: id === "p" } }));
    const { places } = await look();
    expect(places.map(({ id, free }) => [id, free]).sort()).toEqual([["d", "docker"], ["h", "network"], ["n", null], ["o", null], ["p", "docker"]]);
    expect(places.filter(({ doors }) => doors.length).map(({ id, doors }) => [id, doors])).toEqual([["h", [{ port: null, here: false }]]]);
    expect(places.find(({ id }) => id === "o")?.lost).toEqual(["switchyard-wall-p"]);
  });
});

describe("networks of something that runs", () => {
  it("are fine when somebody else was faster", async () => {
    api.connect.mockRejectedValueOnce(failure(409, "is already attached to network x")).mockRejectedValueOnce(failure(403, "endpoint with name y already exists in network x"))
      .mockRejectedValueOnce(failure(403, "container sharing network namespace with another container or host cannot be connected to any other network"));
    await connect("n", "c", ["web"]);
    expect(api.connect).toHaveBeenCalledWith("n", { Container: "c", EndpointConfig: { Aliases: ["web"] } });
    await connect("n", "c");
    await expect(connect("n", "c")).rejects.toThrow("sharing network namespace");
    api.disconnect.mockRejectedValueOnce(failure(500, "container c is not connected to network n")).mockRejectedValueOnce(failure(404, "no such container")).mockRejectedValueOnce(failure(500, "broken"));
    await disconnect("n", "c");
    await disconnect("n", "c");
    await expect(disconnect("n", "c")).rejects.toThrow("broken");
  });
});

describe("a service that gives up its address", () => {
  const DIRECT = { Mode: "dnsrr" as const };
  const service = (Replicas: number, VirtualIPs: object[] | undefined = [{ NetworkID: "id-dokploy-network", Addr: "10.0.1.87/24" }]) =>
    ({ Version: { Index: 7 }, Endpoint: { VirtualIPs }, Spec: { Name: "web-1", Mode: { Replicated: { Replicas } }, EndpointSpec: { Mode: "vip" }, TaskTemplate: {} } });
  const told = () => api.update.mock.calls.map(([{ _body: { Mode, EndpointSpec } }]) => [Mode.Replicated.Replicas, EndpointSpec.Mode]);

  it("ends first, all of it, and only then starts without one: otherwise Docker names the old address for ever", async () => {
    vi.useFakeTimers();
    api.inspectService.mockResolvedValueOnce(service(2)).mockResolvedValueOnce(service(2)).mockResolvedValue(service(0));
    const [one, other] = ["1", "2"].map((slot) => taskOf("web-1", { "com.docker.swarm.service.id": "s1" }, `web-1.${slot}.0123456789abcdefghijklmno`));
    // Docker counts it as ended long before the last copy has let go of its network.
    api.listContainers.mockResolvedValueOnce([container("a", "web-1.1.a", [], one), container("b", "web-1.2.b", [], other)]).mockResolvedValueOnce([container("b", "web-1.2.b", [], other)]).mockResolvedValue([]);
    const done = giveUpAddress("s1", DIRECT);
    await vi.advanceTimersByTimeAsync(500);
    expect(told()).toEqual([[0, "vip"]]);
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(told()).toEqual([[0, "vip"], [2, "dnsrr"]]);
    expect(api.listContainers).toHaveBeenCalledWith({ filters: { label: ["com.docker.swarm.service.id=s1"] } });
    vi.useRealTimers();
  });

  it("runs again even when Docker can't tell whether it ended", async () => {
    api.inspectService.mockResolvedValue(service(1));
    api.listContainers.mockRejectedValue(new Error("Docker is busy"));
    await expect(giveUpAddress("s1", DIRECT)).rejects.toThrow("Docker is busy");
    expect(told().at(-1)).toEqual([1, "dnsrr"]);
  });

  it("isn't disturbed when it has none, and only told when it stands still", async () => {
    api.inspectService.mockResolvedValue(service(1, undefined));
    api.inspectService.mockResolvedValue({ ...service(1), Endpoint: {} });
    await giveUpAddress("s1", DIRECT);
    expect(api.update).not.toHaveBeenCalled();
    api.inspectService.mockResolvedValue(service(0));
    await giveUpAddress("s1", DIRECT);
    expect(told()).toEqual([[0, "dnsrr"]]);
  });
});

describe("after the computer was switched off", () => {
  const NO_NETWORK = "failed to set up container networking: network dokploy-network not found";
  const ended = (Name: string, Error: string, networks: Record<string, string> = {}) => ({
    State: { Error }, HostConfig: { RestartPolicy: { Name } }, NetworkSettings: { Networks: Object.fromEntries(Object.entries(networks).map(([name, NetworkID]) => [name, { NetworkID }])) },
  });
  const found = (all: Record<string, object>, keeper?: object) => {
    api.listContainers.mockResolvedValue([container("task", "web-1.1.abc", [], taskOf("web-1")), ...Object.keys(all).map((id) => container(id, id, []))]);
    api.inspectContainer.mockImplementation(async (id: string) => {
      if (id === "switchyard-backup-copy" && keeper) return keeper;
      if (!all[id]) throw failure(404, `No such container: ${id}`);
      return { Name: `/${id}`, ...all[id] };
    });
  };
  const nothing = async () => {};

  it("whatever Docker gave up on because its network wasn't ready starts again, and nothing else", async () => {
    found({
      page: ended("unless-stopped", NO_NETWORK), "once-only": ended("no", NO_NETWORK), "stopped-by-hand": ended("always", ""),
      "port-taken": ended("always", "failed to set up container networking: Bind for 0.0.0.0:80 failed: port is already allocated"),
    });
    await startAgain(nothing);
    expect(api.listContainers).toHaveBeenCalledWith({ all: true, filters: { status: ["exited"] } });
    expect(api.start.mock.calls).toEqual([["page"]]);
  });

  it("one that still can't start doesn't keep the others waiting", async () => {
    found({ a: ended("always", NO_NETWORK), b: ended("always", NO_NETWORK) });
    api.start.mockRejectedValueOnce(failure(404, "network x not found"));
    await expect(startAgain(nothing)).rejects.toThrow("network x not found");
    expect(api.start).toHaveBeenCalledTimes(2);
  });

  it("the router starts first, because it holds the networks of the others, and they get what they miss before they start", async () => {
    found({ diary: ended("always", NO_NETWORK), blog: ended("always", NO_NETWORK), "dokploy-traefik": ended("always", NO_NETWORK) });
    const makeReady = vi.fn(async () => { expect(api.start.mock.calls).toEqual([["dokploy-traefik"]]); });
    await startAgain(makeReady);
    expect(makeReady.mock.calls).toEqual([[["diary", "blog"]]]);
    expect(api.start.mock.calls).toEqual([["dokploy-traefik"], ["diary"], ["blog"]]);
    // Some of them don't miss anything.
    makeReady.mockRejectedValueOnce(new Error("Dokploy isn't there yet"));
    api.start.mockClear();
    await expect(startAgain(makeReady)).rejects.toThrow("Dokploy isn't there yet");
    expect(api.start).toHaveBeenCalledTimes(3);
  });

  it("what is being put back from a copy stays off until that is done", async () => {
    const all = { diary: ended("always", NO_NETWORK), blog: ended("always", NO_NETWORK) };
    found(all, { Config: { Labels: { "switchyard.wakes": "stopped:diary beside:data" } } });
    await startAgain(nothing);
    expect(api.start.mock.calls).toEqual([["blog"]]);
    api.start.mockClear();
    found(all);
    await holding(["blog"], () => startAgain(nothing));
    expect(api.start.mock.calls).toEqual([["diary"]]);
    api.start.mockClear();
    await holding([], () => startAgain(nothing));
    expect(api.start).not.toHaveBeenCalled();
  });

  it("the router starts without the wall of a project that is gone", async () => {
    found({ "dokploy-traefik": ended("always", NO_NETWORK, { "dokploy-network": "id-dokploy-network", "switchyard-wall-gone": "id-gone" }) });
    api.disconnect.mockResolvedValue(undefined);
    await startAgain(nothing);
    expect(api.disconnect.mock.calls).toEqual([["switchyard-wall-gone", { Container: "dokploy-traefik", Force: true }]]);
    expect(api.start).toHaveBeenCalledWith("dokploy-traefik");
  });
});

describe("a stack that didn't start", () => {
  it("has Docker's reason on the part that failed", async () => {
    const parts = { web: "", db: "network x not found" };
    api.listContainers.mockResolvedValue([...Object.keys(parts).map((id) => container(id, `blog-${id}-1`, [], { Labels: { "com.docker.compose.project": "blog" }, State: "exited" })), container("theirs", "shop-web-1", [], { Labels: { "com.docker.compose.project": "shop" } })]);
    api.inspectContainer.mockImplementation(async (id: keyof typeof parts) => ({ State: { Error: parts[id] } }));
    expect(await whatFailed("blog")).toBe("network x not found");
    expect(api.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ["com.docker.compose.project=blog"], status: ["created", "exited"] } });
    parts.db = "";
    expect(await whatFailed("blog")).toBeNull();
    expect(api.inspectContainer).not.toHaveBeenCalledWith("theirs");
  });
});

describe("visitors of a stack on its way", () => {
  const web = (addresses: Record<string, string>) => ({
    Config: { Labels: { "traefik.http.routers.shop.rule": "Host(`shop.test`)" } },
    NetworkSettings: { Networks: Object.fromEntries(Object.entries(addresses).map(([name, IPAddress]) => [name, { IPAddress }])) },
  });
  beforeEach(() => { vi.mocked(runOnce).mockResolvedValue(async () => {}); api.listContainers.mockResolvedValue([{ Id: "r", Names: ["/dokploy-traefik"], Image: "traefik:v3" }]); });

  it("are led over the other network by something that is made of the router's own program", async () => {
    api.inspectContainer.mockResolvedValue(web({ "switchyard-wall-p": "10.0.3.7" }));
    await leadVisitors(["shop-web-1"], "switchyard-wall-p");
    expect(runOnce).toHaveBeenCalledWith("traefik:v3", ["sleep", "300"], expect.objectContaining({ "traefik.http.routers.shop-detour.rule": "Host(`shop.test`)" }));
  });

  it("aren't led to a part that has no address there", async () => {
    api.inspectContainer.mockResolvedValue(web({ "switchyard-wall-p": "" }));
    await (await leadVisitors(["shop-web-1"], "switchyard-wall-p"))();
    expect(runOnce).not.toHaveBeenCalled();
  });
});

describe("a service on other networks", () => {
  const spec = (networks: string[]) => ({
    Version: { Index: 7 }, Spec: { Name: "web-1", Networks: ["old"], UpdateConfig: { Order: "start-first" }, TaskTemplate: { ContainerSpec: { Env: ["SECRET=1"] }, Networks: networks.map((name) => ({ Target: `id-${name}`, Aliases: ["kept"] })) } },
  });
  const state = (State: string) => ({ ...spec([]), UpdateStatus: { State } });
  beforeEach(() => { vi.useFakeTimers(); api.listTasks.mockResolvedValue([{ Status: { State: "running" } }]); });

  it("keeps everything else, and is done when the new copy runs", async () => {
    const before = spec(["dokploy-network"]);
    api.inspectService.mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValueOnce(state("updating")).mockResolvedValue(state("completed"));
    const done = switchService("s1", ["dokploy-network", "switchyard-wall-p"]);
    await vi.runAllTimersAsync();
    await done;
    const [{ _query, _body }] = api.update.mock.calls[0];
    expect(_query).toEqual({ version: 7 });
    expect(_body).toEqual({ Name: "web-1", UpdateConfig: { Order: "start-first" }, TaskTemplate: { ContainerSpec: { Env: ["SECRET=1"] }, Networks: [{ Target: "id-dokploy-network", Aliases: ["kept"] }, { Target: "id-switchyard-wall-p", Aliases: ["kept"] }] } });
  });

  it("goes on being called what its owner called it, on the network that takes the place of the old one", async () => {
    api.listTasks.mockResolvedValue([]);
    const go = async (now: string[], then: string[], names: string[] = ["shop-db"]) => {
      api.update.mockClear();
      const { Version, Spec } = spec([]);
      api.inspectService.mockResolvedValue({ Version, Spec: { ...Spec, TaskTemplate: { ...Spec.TaskTemplate, Networks: now.map((name) => ({ Target: `id-${name}`, Aliases: names })) } } });
      await switchService("s1", then);
      return api.update.mock.calls[0][0]._body.TaskTemplate.Networks;
    };
    expect(await go(["dokploy-network"], ["switchyard-wall-p"])).toEqual([{ Target: "id-switchyard-wall-p", Aliases: ["shop-db"] }]);
    expect(await go(["switchyard-wall-p"], ["dokploy-network"])).toEqual([{ Target: "id-dokploy-network", Aliases: ["shop-db"] }]);
    // What it is called in a network that somebody made belongs to that one alone.
    expect(await go(["shop_default"], ["shop_default", "switchyard-wall-p"])).toEqual([{ Target: "id-shop_default", Aliases: ["shop-db"] }, { Target: "id-switchyard-wall-p" }]);
    expect(await go(["dokploy-network"], ["shop_default", "switchyard-wall-p"])).toEqual([{ Target: "id-shop_default" }, { Target: "id-switchyard-wall-p", Aliases: ["shop-db"] }]);
  });

  it("isn't touched when it is there already, or when the network doesn't exist", async () => {
    api.inspectService.mockResolvedValue(spec(["switchyard-wall-p"]));
    await switchService("s1", ["switchyard-wall-p"]);
    await expect(switchService("s1", ["nowhere"])).rejects.toThrow("There is no network nowhere.");
    expect(api.update).not.toHaveBeenCalled();
  });

  it("says so when the new copy doesn't start and Docker goes back", async () => {
    api.inspectService.mockResolvedValueOnce(spec([])).mockResolvedValueOnce(spec([])).mockResolvedValueOnce(state("rollback_started")).mockResolvedValue(state("rollback_completed"));
    // Docker calls that done although the old copy only starts a little later.
    api.listTasks.mockResolvedValueOnce([{ Status: { State: "running" } }]).mockResolvedValueOnce([{ Status: { State: "ready" } }]);
    const said = vi.fn();
    void switchService("s1", ["switchyard-wall-p"]).catch(said);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(said, "while the old copy is on its way back").not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(said).toHaveBeenCalledWith(expect.any(DidNotStart));
  });

  it("doesn't wait for one that is stopped", async () => {
    api.listTasks.mockResolvedValue([]);
    api.inspectService.mockResolvedValue(spec(["dokploy-network"]));
    await switchService("s1", ["switchyard-wall-p"]);
    expect(api.update.mock.calls[0][0]._body.UpdateConfig).toEqual({ Order: "start-first", FailureAction: "continue" });
  });

  it("is told again when Docker changed something about it at the same moment", async () => {
    api.listTasks.mockResolvedValue([]);
    api.inspectService.mockResolvedValueOnce(spec([])).mockResolvedValueOnce(spec([])).mockResolvedValue({ ...spec([]), Version: { Index: 8 } });
    api.update.mockRejectedValueOnce(failure(500, "server error - rpc error: code = Unknown desc = update out of sequence"));
    await switchService("s1", ["switchyard-wall-p"]);
    expect(api.update.mock.calls.map(([{ _query }]) => _query.version)).toEqual([7, 8]);
    api.update.mockRejectedValue(failure(500, "update out of sequence"));
    await expect(switchService("s1", ["switchyard-wall-p"])).rejects.toThrow("out of sequence");
  });

  it("keeps its place when somebody gives it another version, and what ran before is what Docker goes back to", async () => {
    const [now, earlier] = [spec(["switchyard-wall-p"]), spec(["dokploy-network"])];
    earlier.Spec.TaskTemplate.ContainerSpec.Env = ["SECRET=0"];
    api.inspectService.mockResolvedValue(now);
    const putBack = await keepPlace("s1", ["switchyard-wall-p"], { Mode: "dnsrr" });
    expect(api.update).not.toHaveBeenCalled();
    api.inspectService.mockResolvedValue(earlier);
    await putBack();
    expect(api.update.mock.calls.map(([{ _body }]) => _body)).toEqual([
      now.Spec,
      { ...earlier.Spec, Networks: undefined, EndpointSpec: { Mode: "dnsrr" }, TaskTemplate: { ContainerSpec: { Env: ["SECRET=0"] }, Networks: [{ Target: "id-switchyard-wall-p", Aliases: ["kept"] }] } },
    ]);
  });

  it("keeps the storage it was given since then, but not the files of another version", async () => {
    const [now, earlier] = [spec(["dokploy-network"]), spec(["dokploy-network"])];
    const mount = (Type: string, Source: string, Target: string) => ({ Type, Source, Target });
    now.Spec.Name = "shop-x1";
    now.Spec.TaskTemplate.ContainerSpec.Mounts = [
      mount("volume", "shop-x1-data", "/data"), mount("volume", "newer", "/uploads"), mount("bind", "/srv/photos", "/photos"),
      mount("bind", "/etc/dokploy/applications/shop-x1/files/shop.conf", "/etc/shop.conf"),
    ];
    earlier.Spec.TaskTemplate.ContainerSpec.Mounts = [mount("volume", "older", "/uploads")];
    api.inspectService.mockResolvedValue(now);
    const putBack = await keepPlace("s1", ["dokploy-network"]);
    api.inspectService.mockResolvedValue(earlier);
    await putBack();
    expect(api.update.mock.lastCall![0]._body.TaskTemplate.ContainerSpec.Mounts).toEqual([
      mount("volume", "older", "/uploads"), mount("volume", "shop-x1-data", "/data"), mount("bind", "/srv/photos", "/photos"),
    ]);
  });
});

describe("what nobody uses", () => {
  it("goes, but not what a stopped app needs to start again", async () => {
    api.listImages.mockResolvedValue([
      { Id: "sha256:aa", RepoDigests: [] }, { Id: "sha256:bb", RepoDigests: null }, { Id: "sha256:cc", RepoDigests: ["nginx@sha256:c0"] }, { Id: "sha256:dd" }, { Id: "sha256:ee" },
    ]);
    api.listContainers.mockResolvedValue([container("x", "x", [], { ImageID: "sha256:bb", State: "exited" })]);
    api.listServices.mockResolvedValue([{ Spec: { TaskTemplate: { ContainerSpec: { Image: "nginx:1@sha256:c0" } } }, PreviousSpec: { TaskTemplate: { ContainerSpec: { Image: "x@sha256:dd" } } } }]);
    api.removeImage.mockImplementation(async (id: string) => { if (id === "sha256:ee") throw failure(409, "is being used"); });
    api.dial.mockImplementation((_: object, done: (error: null, answer: object) => void) => done(null, { CachesDeleted: ["1", "2"] }));
    expect(await removeUnused(5)).toBe(3);
    expect(api.removeImage.mock.calls).toEqual([["sha256:aa"], ["sha256:ee"]]);
    expect(api.dial.mock.calls[0][0]).toMatchObject({ path: "/build/prune?", method: "POST", options: { all: true, "keep-storage": 5, "reserved-space": 5 } });
  });
});

describe("how long Docker waits for a computer that is very busy", () => {
  const SECOND = 1_000_000_000;
  const swarm = (seconds: number, computers: number) => {
    api.swarmInspect.mockResolvedValue({ Version: { Index: 7 }, Spec: { Name: "default", CAConfig: { NodeCertExpiry: 5 }, Dispatcher: { HeartbeatPeriod: seconds * SECOND } } });
    api.listNodes.mockResolvedValue(Array(computers).fill({}));
  };
  const chosen = () => api.swarmUpdate.mock.calls.map(([{ _query, _body: { Dispatcher, ...rest } }]) => [_query, rest, Dispatcher.HeartbeatPeriod / SECOND]);

  it("is minutes on the only computer: nobody else could take over its apps", async () => {
    swarm(5, 1);
    expect(await bePatient()).toBe(true);
    // Docker takes what is left out for a wish to have it as it comes.
    expect(chosen()).toEqual([[{ version: 7 }, { Name: "default", CAConfig: { NodeCertExpiry: 5 } }, 60]]);
  });

  it("is short again when there are more, and stays what somebody else has chosen", async () => {
    swarm(60, 2);
    expect(await bePatient()).toBe(false);
    expect(chosen()).toMatchObject([[{ version: 7 }, {}, 5]]);
    for (const [seconds, computers] of [[60, 1], [20, 1], [5, 3], [90, 3]]) {
      swarm(seconds, computers);
      expect(await bePatient()).toBe(false);
    }
    expect(api.swarmUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("a second copy that Docker left over", () => {
  const Spec = { Name: "orders-x1", Mode: { Replicated: { Replicas: 1 } } };
  const service = (more: object = {}) => ({ ID: "s1", Spec, ServiceStatus: { RunningTasks: 2, DesiredTasks: 1 }, UpdateStatus: { State: "completed" }, ...more });
  const copy = (seconds: number, Slot = 1) => ({ Slot, Status: { State: "running", Timestamp: new Date(Date.now() - seconds * 1000).toISOString() } });
  beforeEach(() => { vi.useRealTimers(); api.inspectService.mockResolvedValue({ Version: { Index: 7 }, Spec }); });

  it("ends with an update that changes nothing: then Docker counts again", async () => {
    api.listServices.mockResolvedValue([service({ ID: "s2", ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } }), service()]);
    api.listTasks.mockResolvedValue([copy(90), copy(80)]);
    expect(await endSpareCopies()).toEqual(["orders-x1"]);
    expect(api.listTasks).toHaveBeenCalledExactlyOnceWith({ filters: { service: ["s1"], "desired-state": ["running"] } });
    expect(api.update).toHaveBeenCalledExactlyOnceWith({ _query: { version: 7 }, _body: Spec });
  });

  it.each([
    ["an update goes on", service({ UpdateStatus: { State: "updating" } }), [copy(90), copy(80)]],
    ["one of them has only just started", service(), [copy(90), copy(20)]],
    ["each has a place of its own", service(), [copy(90), copy(80, 2)]],
  ])("isn't one while %s", async (_when, one, copies) => {
    api.listServices.mockResolvedValue([one]);
    api.listTasks.mockResolvedValue(copies);
    expect(await endSpareCopies()).toEqual([]);
    expect(api.update).not.toHaveBeenCalled();
  });
});
