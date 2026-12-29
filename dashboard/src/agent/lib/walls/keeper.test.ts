import { beforeEach, describe, expect, it, vi } from "vitest";
import type { World } from "./pretend";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => ({ world: undefined as unknown as World, noIpvs: false, job: null as string | null, mayNot: null as ((who: "person" | "switchyard", path: string) => boolean) | null, settings: { newProjects: true, open: [] as string[], heeded: null as string[] | null } }));
vi.mock("../service-routing", () => ({ lacksServiceAddresses: () => own.noIpvs }));
vi.mock("../core/settings", () => ({ getSettings: () => own.settings, changeSettings: (_: string, patch: object) => Object.assign(own.settings, patch) }));
vi.mock("../core/jobs", () => ({ runningJob: (_: string, subject: string) => (own.job === subject ? {} : null) }));
vi.mock("../core/route", () => ({ SEE_LOG: "", Refusal: class extends Error { constructor(message: string, readonly status = 400) { super(message); } } }));
vi.mock("../dokploy", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const system = new AsyncLocalStorage<boolean>();
  const send = async (path: string, init?: object) => {
    if (own.mayNot?.(system.getStore() ? "switchyard" : "person", path)) throw Object.assign(new Error("Your Dokploy account isn't allowed to do this."), { status: 403 });
    return own.world.dokploy(path, init);
  };
  return {
    quietly: send, hasSystemCredentials: () => true, withSystemSession: (work: () => unknown) => system.run(true, work),
    request: async (path: string, init: { body?: object }) => (await import("./keeper")).keeper(path, (init.body ?? {}) as Record<string, unknown>, () => send(path, init)),
  };
});
const docker = vi.hoisted(() => ({ connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), removeNetwork: vi.fn(async () => {}), putBack: vi.fn(async () => {}), keepPlace: vi.fn(), giveUpAddress: vi.fn(async () => {}), whatFailed: vi.fn<(appName: string) => Promise<string | null>>(async () => null) }));
vi.mock("./docker", () => ({ ...docker, MISSES_NETWORK: /network \S+ not found/, look: () => own.world.look(), dockerNetworks: async () => (await own.world.look()).networks }));

import { holding } from "../backup/hold";
import { keeper } from "./keeper";
import { World as Pretend, net, place } from "./pretend";

const WALL = "switchyard-wall-shop";
const STACK = "switchyard-stack-blog";
const SHARED = "dokploy-network";
let world: World;

/** As if somebody had asked for it, on any way there is. */
const ask = (path: string, body: Record<string, unknown> = {}, answer?: unknown) =>
  keeper(path, body, async () => { const told = await world.dokploy(path, { method: "POST", body }); return answer ?? told; });
const changes = (word: string) => world.calls.filter((call) => call.startsWith(word));

beforeEach(() => {
  vi.clearAllMocks();
  docker.connect.mockImplementation(async () => {});
  docker.disconnect.mockImplementation(async () => {});
  world = own.world = new Pretend();
  Object.assign(own, { noIpvs: false, job: null, mayNot: null, settings: { newProjects: true, open: [], heeded: null } });
  world.addProject("shop");
});

describe("older Dokploy without a network registry", () => {
  beforeEach(() => {
    const send = world.dokploy;
    world.dokploy = async (path, init) => {
      if (path === "network.all") throw Object.assign(new Error("No such procedure"), { status: 404 });
      return send(path, init);
    };
  });

  it("can still start an existing open service and stack", async () => {
    world.add("shop", "application", "web", [SHARED]);
    world.add("shop", "compose", "blog");
    await ask("application.start", { applicationId: "web" });
    await ask("compose.start", { composeId: "blog" });
    expect(changes("application.start")).toHaveLength(1);
    expect(changes("compose.start")).toHaveLength(1);
    expect(changes("network.")).toEqual([]);
  });

  it("keeps a legacy stack's network settings after its containers disappear", async () => {
    world.add("shop", "compose", "blog", undefined, { deployments: [{ status: "error" }, { status: "done" }] });
    await ask("compose.start", { composeId: "blog" });
    expect(changes("compose.start")).toHaveLength(1);
    expect(changes("compose.update")).toEqual([]);
    expect(own.settings.newProjects).toBe(true);
  });

  it("doesn't open a new project, a walled stack or a stack with a saved network", async () => {
    world.add("shop", "compose", "blog");
    const start = () => ask("compose.start", { composeId: "blog" });
    await expect(start()).rejects.toThrow("Update Dokploy");
    Object.assign(world.saved["compose:blog"], { deployments: [{ status: "done" }], composeFile: `services:\n  web: { image: x }\nnetworks:\n  private:\n    external: true\n    name: ${WALL}` });
    await expect(start()).rejects.toThrow("Update Dokploy");
    Object.assign(world.saved["compose:blog"], { composeFile: "", serviceNetworks: [{ serviceName: "web", networkIds: ["w"] }] });
    await expect(start()).rejects.toThrow("Update Dokploy");
    delete world.saved["compose:blog"].serviceNetworks;
    world.networks.push(net(WALL));
    await expect(start()).rejects.toThrow("Update Dokploy");
    expect(changes("compose.start")).toEqual([]);
    expect(changes("compose.update")).toEqual([]);
  });
});

describe("an app whose saved data is being put back", () => {
  beforeEach(() => { world.add("shop", "application", "web", [SHARED]); world.add("shop", "postgres", "db", [SHARED]); });

  it("isn't started, changed or deleted by anybody", async () => {
    await holding(["web-x1"], async () => {
      for (const verb of ["deploy", "start", "stop", "reload", "update", "delete"]) {
        await expect(ask(`application.${verb}`, { applicationId: "web" })).rejects.toThrow("is being put back from a copy right now");
      }
      await ask("postgres.deploy", { postgresId: "db" });
    });
    expect(changes("application.")).toEqual([]);
    expect(changes("postgres.deploy")).toHaveLength(1);
    await ask("application.deploy", { applicationId: "web" });
    expect(changes("application.deploy")).toHaveLength(1);
  });

  it("isn't deleted with its project either, and nothing else of the project is", async () => {
    await holding(["db-x1"], () => expect(ask("project.remove", { projectId: "shop" })).rejects.toThrow("is being put back"));
    expect(world.calls.filter((call) => /delete|remove/.test(call))).toEqual([]);
  });

  it("holds every change while everything is put back", async () => {
    await holding([], async () => {
      await expect(ask("application.create", {})).rejects.toThrow("Everything is being put back");
      await expect(ask("domain.create", { applicationId: "web" })).rejects.toThrow("Everything is being put back");
    });
  });
});

describe("the rules that an image brings along for the router", () => {
  const labels = () => world.saved["application:web"].labelsSwarm;
  beforeEach(() => { own.settings.heeded = []; });

  it("aren't read: that is written down before an app starts, once", async () => {
    world.add("shop", "application", "web", [SHARED], { labelsSwarm: { mine: "1" } });
    await ask("application.deploy", { applicationId: "web" });
    expect(labels()).toEqual({ mine: "1", "traefik.enable": "false" });
    expect(changes("application.").map((call) => call.split(" ")[0])).toEqual(["application.update", "application.deploy"]);
    const before = changes("application.update").length;
    await ask("application.redeploy", { applicationId: "web" });
    expect(changes("application.update")).toHaveLength(before);
  });

  it("stay where they were heeded before, where the owner wrote some themselves, and until somebody has looked", async () => {
    world.add("shop", "application", "web", [SHARED]);
    for (const heeded of [null, ["web-x1"]]) {
      own.settings.heeded = heeded;
      await ask("application.deploy", { applicationId: "web" });
      expect(labels()).toBeUndefined();
    }
    own.settings.heeded = [];
    world.saved["application:web"].labelsSwarm = { "Traefik.enable": "true" };
    await ask("application.deploy", { applicationId: "web" });
    expect(labels()).toEqual({ "Traefik.enable": "true" });
  });

  it("are none of a database's business", async () => {
    world.add("shop", "postgres", "db", [SHARED]);
    await ask("postgres.deploy", { postgresId: "db" });
    expect(world.saved["postgres:db"].labelsSwarm).toBeUndefined();
  });
});

describe("a new app", () => {
  it("belongs to the network of its project from the start", async () => {
    world.add("shop", "application", "web");
    world.add("shop", "postgres", "db");
    await ask("application.create", {}, { applicationId: "web" });
    await ask("postgres.create", {}, { postgresId: "db" });
    expect(world.belongs("application", "web")).toEqual([[WALL], true]);
    expect(world.belongs("postgres", "db")).toEqual([[WALL], true]);
    expect(changes("network.create")).toEqual([`network.create {"name":"${WALL}","driver":"overlay","attachable":true}`]);
  });

  it("two at the same moment share one network", async () => {
    world.add("shop", "application", "web");
    world.add("shop", "redis", "cache");
    await Promise.all([ask("application.create", {}, { applicationId: "web" }), ask("redis.create", {}, { redisId: "cache" })]);
    expect(changes("network.create")).toHaveLength(1);
    expect(world.belongs("redis", "cache")).toEqual([[WALL], true]);
  });

  it("stays with the others where the project runs in the open, and where the owner wants no walls", async () => {
    world.add("shop", "postgres", "db", [SHARED]);
    world.add("shop", "application", "web");
    await ask("application.create", {}, { applicationId: "web" });
    expect(world.belongs("application", "web")).toEqual([[], false]);
    own.settings.newProjects = false;
    world.addProject("other");
    world.add("other", "application", "page");
    await ask("application.create", {}, { applicationId: "page" });
    expect(changes("network.create")).toEqual([]);
  });

  it("is made even if its network can't be, and then doesn't start", async () => {
    world.add("shop", "application", "web");
    world.broken["network.create"] = "no room for another network";
    await expect(ask("application.create", {}, { applicationId: "web" })).resolves.toEqual({ applicationId: "web" });
    await expect(ask("application.deploy", { applicationId: "web" })).rejects.toThrow("Switchyard could not get the network of this app ready");
    expect(changes("application.deploy")).toEqual([]);
  });

  it("on another computer is Dokploy's business", async () => {
    world.add("shop", "application", "far", undefined, { serverId: "s1" });
    await ask("application.create", {}, { applicationId: "far" });
    await ask("application.deploy", { applicationId: "far" });
    expect(changes("network.create")).toEqual([]);
  });
});

describe("a new stack", () => {
  const file = "services:\n  web: { image: x }\n  db: { image: y }\n";
  const blog = (extra = {}) => world.add("shop", "compose", "blog", undefined, { sourceType: "raw", composeFile: file, domains: [], isolatedDeployment: false, ...extra });
  const behind = [["web", [STACK, WALL], true], ["db", [STACK], true]];

  it("gets its networks as soon as something of it has an address", async () => {
    blog();
    await ask("compose.update", { composeId: "blog", composeFile: file });
    expect(world.belongs("compose", "blog")).toEqual([]);
    world.saved["compose:blog"].domains = [{ serviceName: "web" }];
    await ask("domain.create", { composeId: "blog", host: "blog.test" });
    expect(world.belongs("compose", "blog")).toEqual(behind);
    // An answer is enough: a change of an address only names the address.
    world.saved["compose:blog"].domains = [];
    await ask("domain.delete", { domainId: "d" }, { composeId: "blog" });
    await ask("compose.deploy", { composeId: "blog" });
    expect(world.belongs("compose", "blog")).toEqual(behind);
  });

  it("from the catalogue as well", async () => {
    blog({ domains: [{ serviceName: "web" }] });
    await ask("compose.deployTemplate", { id: "ghost" }, { composeId: "blog" });
    expect(world.belongs("compose", "blog")).toEqual(behind);
  });

  it("whose code is somewhere else is read again before it starts", async () => {
    blog({ sourceType: "github", composeFile: "", domains: [{ serviceName: "web" }] });
    await ask("domain.create", { composeId: "blog" });
    expect(world.belongs("compose", "blog")).toEqual([]);
    const read = vi.spyOn(world, "dokploy");
    world.files.blog = file;
    await ask("compose.deploy", { composeId: "blog" });
    expect(read.mock.calls.map(([path]) => path)).toContain("compose.loadServices?composeId=blog&type=fetch");
    expect(world.belongs("compose", "blog")).toEqual(behind);
  });

  it("whose code can't be fetched is left to Dokploy, whose log says why", async () => {
    blog({ sourceType: "git", composeFile: "", domains: [{ serviceName: "web" }] });
    world.broken["compose.loadServices"] = "Command failed";
    await ask("compose.deploy", { composeId: "blog" });
    expect(world.calls.at(-1)).toContain("compose.deploy");
  });

  it("that knows the shared network under its own name is led behind the wall by its file", async () => {
    blog({ composeFile: "services:\n  web:\n    networks: [front]\nnetworks:\n  front:\n    external: true\n    name: dokploy-network\n" });
    await ask("compose.update", { composeId: "blog" });
    expect(world.saved["compose:blog"].composeFile).toContain(`name: ${WALL}`);
    expect(world.belongs("compose", "blog")).toEqual([["web", [WALL], true]]);
  });

  it("doesn't start with a file that leads behind the wall of others, or to where Switchyard itself lives", async () => {
    const names = (network: string) => `services:\n  web: { networks: [n] }\nnetworks:\n  n: { external: true, name: ${network} }\n`;
    blog({ composeFile: names("switchyard-core") });
    await ask("compose.update", { composeId: "blog" });
    await expect(ask("compose.deploy", { composeId: "blog" })).rejects.toThrow("The file of blog names the network switchyard-core, which belongs to something else.");
    // This one is taken for the place where all projects meet, so it gets its own.
    world.saved["compose:blog"].composeFile = names("switchyard-wall-other");
    await ask("compose.deploy", { composeId: "blog" });
    expect(world.saved["compose:blog"].composeFile).toBe(names(WALL));
    world.saved["compose:blog"].composeFile = "services:\n  web: { networks: [switchyard-wall-other] }\nnetworks:\n  switchyard-wall-other: { external: true }\n";
    await expect(ask("compose.deploy", { composeId: "blog" })).rejects.toThrow("names the network switchyard-wall-other");
    own.settings.open = ["shop"];
    await expect(ask("compose.deploy", { composeId: "blog" })).rejects.toThrow("names the network switchyard-wall-other");
    world.files.blog = world.saved["compose:blog"].composeFile!;
    Object.assign(world.saved["compose:blog"], { sourceType: "github", composeFile: "" });
    await expect(ask("compose.deploy", { composeId: "blog" })).rejects.toThrow("names the network switchyard-wall-other");
    expect(changes("compose.deploy")).toHaveLength(1);
  });

  it("doesn't start when a part of it is called like a part of Switchyard, on whatever way the file came", async () => {
    const file = "services:\n  web: {}\n  Dokploy: { image: x }\n";
    for (const extra of [{ composeFile: file }, { sourceType: "github", composeFile: "" }, { composeFile: file, isolatedDeployment: true }]) {
      for (const open of [[], ["shop"]]) {
        own.settings.open = open;
        world.files.blog = file;
        blog(extra);
        await expect(ask("compose.deploy", { composeId: "blog" })).rejects.toThrow("The file of blog calls a part Dokploy, which is the name of a part of Switchyard. Choose another one in the file, and try again.");
      }
    }
    expect(changes("compose.deploy")).toEqual([]);
  });

  it("moved here from another project gets this wall, also when its code is somewhere else", async () => {
    world.rows.push({ networkId: "old", name: "switchyard-wall-other" });
    blog({ sourceType: "github", composeFile: "", serviceNetworks: [{ serviceName: "web", networkIds: ["old"], detachDokployNetwork: true }] });
    // Dokploy's answer has what it was told before in it.
    world.files.blog = "services:\n  web: { networks: [switchyard-wall-other] }\nnetworks:\n  switchyard-wall-other: { external: true, name: switchyard-wall-other }\n";
    await ask("compose.deploy", { composeId: "blog" });
    expect(world.belongs("compose", "blog")).toEqual([["web", [WALL], true]]);
  });

  it("with a network of its own from Dokploy is closed already", async () => {
    blog({ isolatedDeployment: true, domains: [{ serviceName: "web" }] });
    await ask("compose.deploy", { composeId: "blog" });
    expect(world.belongs("compose", "blog")).toEqual([]);
  });

  it("keeps the networks that somebody gave it in Dokploy", async () => {
    world.networks.push(net("our-own"));
    world.rows.push({ networkId: "mine", name: "our-own" });
    blog({ domains: [{ serviceName: "web" }], serviceNetworks: [{ serviceName: "web", networkIds: ["mine"], detachDokployNetwork: false }] });
    await ask("compose.deploy", { composeId: "blog" });
    expect(world.belongs("compose", "blog")).toEqual([["web", ["our-own", STACK, WALL], true], ["db", [STACK], true]]);
  });
});

describe("before an app starts", () => {
  beforeEach(() => {
    world.add("shop", "application", "web", undefined, { networkIds: [`id:${WALL}`], detachDokployNetwork: true });
    world.rows.push({ networkId: `id:${WALL}`, name: WALL });
  });

  it.each(["deploy", "dropDeployment", "start"])("its network is made again if Docker lost it, and the router goes there: %s", async (verb) => {
    await ask(`application.${verb}`, { applicationId: "web" });
    expect(changes("network.")).toEqual([`network.recreate {"networkId":"id:${WALL}"}`]);
    expect(docker.connect).toHaveBeenCalledWith(WALL, "router");
    expect(world.calls.at(-1)).toContain(`application.${verb}`);
    // Nothing had to be saved: it was right.
    expect(changes("application.update")).toEqual([]);
  });

  it("trouble in another project doesn't keep it from starting, trouble with its own network does", async () => {
    world.networks.push(net("switchyard-wall-other"));
    const troubleWith = (network: string) => docker.connect.mockImplementation((async (name: string) => { if (name === network) throw new Error("no address left"); }) as never);
    troubleWith("switchyard-wall-other");
    await ask("application.deploy", { applicationId: "web" });
    expect(docker.connect).toHaveBeenCalledWith("switchyard-wall-other", "router");
    expect(changes("application.deploy")).toHaveLength(1);
    troubleWith(WALL);
    await expect(ask("application.deploy", { applicationId: "web" })).rejects.toThrow("Switchyard could not get the network of this app ready");
    expect(changes("application.deploy")).toHaveLength(1);
  });

  it("a stack that stood still while its network went away asks for the new one", async () => {
    world.networks.push(net(WALL));
    world.add("shop", "compose", "blog", undefined, { sourceType: "raw", composeFile: "", domains: [] });
    world.places.push(place("blog-x1", [WALL], { kind: "container", part: "web", running: false, lost: [WALL] }));
    await ask("compose.start", { composeId: "blog" });
    expect(docker.disconnect).toHaveBeenCalledWith(WALL, "blog-x1-web");
    expect(docker.connect).toHaveBeenCalledWith(WALL, "blog-x1-web", ["web"]);
  });

  it("a stack that was made with the wall of another project gets that network again, although it doesn't stand there anymore", async () => {
    const other = "switchyard-wall-other";
    world.networks.push(net(WALL));
    world.add("shop", "compose", "blog", undefined, { sourceType: "raw", composeFile: "", domains: [] });
    world.places.push(place("blog-x1", [WALL], { kind: "container", part: "web", running: false, home: other }), place("news-x1", [WALL], { kind: "container", running: false, home: "switchyard-wall-third" }));
    await ask("compose.start", { composeId: "blog" });
    expect(changes("network.create")).toEqual([`network.create {"name":"${other}","driver":"overlay","attachable":true}`]);
    expect(docker.connect).toHaveBeenCalledWith(other, "router");
    // And only then it starts.
    expect(world.calls.at(-1)).toContain("compose.start");
  });

  it("on a computer that can't lead to service addresses, an app gives up its own before it gets a version without one", async () => {
    own.noIpvs = true;
    world.add("shop", "application", "web", [SHARED], { ports: [{ publishedPort: 8080, targetPort: 80, protocol: "tcp" }] });
    world.add("shop", "postgres", "db", [SHARED]);
    docker.giveUpAddress.mockImplementation(async () => { world.calls.push("gives up its address"); });
    await ask("application.deploy", { applicationId: "web" });
    await ask("postgres.deploy", { postgresId: "db" });
    expect(docker.giveUpAddress.mock.calls).toEqual([["web-x1", { Mode: "dnsrr", Ports: [{ Protocol: "tcp", TargetPort: 80, PublishedPort: 8080, PublishMode: "host" }] }]]);
    expect(world.calls.indexOf("gives up its address")).toBeLessThan(world.calls.findIndex((call) => call.startsWith("application.deploy")));
    docker.giveUpAddress.mockClear();
    // Somebody chose an address for it, and the next one runs on a computer that can lead there.
    world.saved["application:web"].endpointSpecSwarm = { Mode: "vip" };
    await ask("application.deploy", { applicationId: "web" });
    own.noIpvs = false;
    world.add("shop", "application", "news", [SHARED]);
    await ask("application.deploy", { applicationId: "news" });
    expect(docker.giveUpAddress).not.toHaveBeenCalled();
  });

  it("nothing starts while its project is moving", async () => {
    own.job = "shop";
    await expect(ask("application.deploy", { applicationId: "web" })).rejects.toThrow("The wall around this project is changing right now");
  });

  it("everything works as ever where Docker can't be asked", async () => {
    vi.spyOn(world, "look").mockRejectedValue(new Error("connect ENOENT /var/run/docker.sock"));
    await ask("application.deploy", { applicationId: "web" });
    expect(changes("application.deploy")).toHaveLength(1);
  });
});

describe("a stack that doesn't start", () => {
  const LOST = "failed to set up container networking: Could not attach to network 0d2b: rpc error: code = NotFound desc = network 0d2b not found";
  /** Dokploy's answer is a long list of commands, of which nobody is the wiser. */
  const refused = Object.assign(new Error(`Dokploy compose.start failed (500): ${"docker compose -p blog-x1 ".repeat(20)}`), { status: 500 });
  const send = vi.fn(async () => "started");
  const start = () => keeper("compose.start", { composeId: "blog" }, send);
  beforeEach(() => {
    send.mockReset().mockResolvedValue("started");
    docker.whatFailed.mockReset().mockResolvedValue(null);
    world.networks.push(net(WALL));
    world.add("shop", "compose", "blog", undefined, { name: "Blog", sourceType: "raw", composeFile: "", domains: [] });
    world.places.push(place("blog-x1", ["blog-x1_default"], { kind: "container", part: "web", running: false, home: "blog-x1_default", lost: ["blog-x1_default"] }));
  });

  it("because its own network is gone tries again when Compose has made that anew", async () => {
    send.mockImplementationOnce(async () => { world.networks.push(net("blog-x1_default", { fit: false })); throw refused; });
    docker.whatFailed.mockResolvedValueOnce(LOST);
    expect(await start()).toBe("started");
    expect(docker.whatFailed).toHaveBeenCalledWith("blog-x1");
    expect(docker.disconnect).toHaveBeenCalledWith("blog-x1_default", "blog-x1-web");
    expect(docker.connect).toHaveBeenCalledWith("blog-x1_default", "blog-x1-web", ["web"]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("says why in plain words", async () => {
    send.mockRejectedValue(refused);
    docker.whatFailed.mockResolvedValue(LOST);
    await expect(start()).rejects.toThrow("Blog didn't start. The network it was made with is gone. Deploying it again gives it a new one, but a network that somebody made by hand has to be made by hand again.");
    send.mockClear();
    docker.whatFailed.mockResolvedValue("driver failed programming external connectivity: Bind for 0.0.0.0:80 failed: port is already allocated");
    await expect(start()).rejects.toThrow("Blog didn't start. The port it wants on this computer is used by something else.");
    // Another try wouldn't change that.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("explains a missing Compose working directory without retrying or redeploying over missing data", async () => {
    const message = 'Dokploy compose.start failed (500): {"message":"Command execution failed: spawn /bin/sh ENOENT","detail":"PRIVATE_DETAIL"}';
    send.mockRejectedValue(Object.assign(new Error(message), { status: 500 }));
    docker.whatFailed.mockResolvedValue(LOST);
    await expect(start()).rejects.toMatchObject({
      message: "Blog didn't start. Dokploy couldn't launch Compose. Its deployment folder may be missing. Check the app's mounted files and data first. Redeploying can rebuild the folder from saved settings, but it cannot recover missing data.",
    });
    expect(docker.whatFailed).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(changes("compose.deploy")).toHaveLength(0);
  });

  it("passes on what Dokploy says where Docker knows nothing, and never looks for a reason when nobody tried", async () => {
    send.mockRejectedValue(refused);
    await expect(start()).rejects.toBe(refused);
    docker.whatFailed.mockRejectedValueOnce(new Error("connect ENOENT /var/run/docker.sock"));
    await expect(start()).rejects.toBe(refused);
    docker.whatFailed.mockClear();
    for (const error of [Object.assign(new Error("not allowed"), { status: 403 }), new Error("Dokploy has not answered yet.")]) {
      send.mockRejectedValue(error);
      await expect(start()).rejects.toBe(error);
    }
    expect(docker.whatFailed).not.toHaveBeenCalled();
  });
});

describe("ports of this computer", () => {
  const port = { publishedPort: 18081, targetPort: 80, protocol: "tcp", publishMode: "ingress" };
  const open = { Mode: "dnsrr", Ports: [{ Protocol: "tcp", TargetPort: 80, PublishedPort: 18081, PublishMode: "host" }] };

  it("are told to Docker where Dokploy would leave them out", async () => {
    own.noIpvs = true;
    world.add("shop", "application", "web", undefined, { ports: [] });
    await ask("application.create", {}, { applicationId: "web" });
    expect(world.saved["application:web"].endpointSpecSwarm).toEqual({ Mode: "dnsrr" });
    world.saved["application:web"].ports = [port];
    await ask("port.create", { applicationId: "web", ...port });
    expect(world.saved["application:web"].endpointSpecSwarm).toEqual(open);
    world.saved["application:web"].ports = [];
    await ask("port.delete", { portId: "x" }, { applicationId: "web" });
    expect(world.saved["application:web"].endpointSpecSwarm).toEqual({ Mode: "dnsrr" });
  });

  it("also of an app that runs in the open, and of one from before", async () => {
    own.noIpvs = true;
    world.add("shop", "application", "web", [SHARED], { ports: [port], endpointSpecSwarm: { Mode: "dnsrr" } });
    await ask("application.deploy", { applicationId: "web" });
    expect(world.saved["application:web"].endpointSpecSwarm).toEqual(open);
    expect(world.belongs("application", "web")).toEqual([[], false]);
  });

  it("are left to Dokploy where it opens them itself, and to whoever set something else", async () => {
    world.add("shop", "application", "web", undefined, { ports: [port] });
    await ask("application.deploy", { applicationId: "web" });
    expect(world.saved["application:web"].endpointSpecSwarm).toBeUndefined();
    own.noIpvs = true;
    world.saved["application:web"].endpointSpecSwarm = { Mode: "vip" };
    await ask("application.deploy", { applicationId: "web" });
    expect(world.saved["application:web"].endpointSpecSwarm).toEqual({ Mode: "vip" });
  });

  it("of a database are opened by Dokploy, once our old setting is out of the way", async () => {
    own.noIpvs = true;
    world.add("shop", "postgres", "db", undefined, { endpointSpecSwarm: { Mode: "dnsrr" } });
    await ask("postgres.saveExternalPort", { postgresId: "db", externalPort: 5432 });
    expect(world.saved["postgres:db"].endpointSpecSwarm).toBeNull();
    expect(world.calls.at(-1)).toContain("postgres.saveExternalPort");
  });
});

describe("what Dokploy would accept without a word", () => {
  it("never reaches it", async () => {
    world.add("shop", "application", "web");
    world.add("shop", "compose", "blog");
    world.rows.push({ networkId: "b", name: "bridge" }, { networkId: "gone", name: "gone" });
    for (const [path, body] of [
      ["application.update", { applicationId: "web", networkIds: [], detachDokployNetwork: true }],
      ["application.update", { applicationId: "web", networkIds: [] }],
      ["application.update", { applicationId: "web", detachDokployNetwork: true }],
      ["postgres.update", { postgresId: "db", networkIds: ["nonsense"], detachDokployNetwork: true }],
      ["application.update", { applicationId: "web", networkIds: ["b"], detachDokployNetwork: true }],
      ["application.update", { applicationId: "web", networkIds: ["gone"], detachDokployNetwork: true }],
      ["compose.update", { composeId: "blog", serviceNetworks: [{ serviceName: "web", networkIds: [], detachDokployNetwork: true }] }],
    ] as const) await expect(ask(path, body), JSON.stringify(body)).rejects.toThrow("cut off from everything");
    expect(world.calls).toEqual([]);
  });

  it("but everything else does", async () => {
    world.add("shop", "application", "web", [SHARED]);
    world.networks.push(net("our-own"));
    world.rows.push({ networkId: "mine", name: "our-own" });
    await ask("application.update", { applicationId: "web", networkIds: ["mine"], detachDokployNetwork: true });
    await ask("application.update", { applicationId: "web", networkIds: [], detachDokployNetwork: false });
    await ask("application.update", { applicationId: "web", description: "" });
    expect(changes("application.update")).toHaveLength(3);
  });
});

describe("deleting", () => {
  it("a project ends everything in it first: pages before saved data, and then its network", async () => {
    world.networks.push(net(WALL), net(STACK), net("blog-x1_default", { fit: false, stack: "blog-x1" }));
    world.rows.push({ networkId: "w", name: WALL }, { networkId: "s", name: STACK });
    world.routers[0].networks.push(WALL, STACK, "blog-x1_default");
    world.add("shop", "postgres", "db", [WALL]);
    world.add("shop", "compose", "blog", [STACK, WALL]);
    world.add("shop", "application", "web", [WALL]);
    world.add("shop", "application", "far", undefined, { serverId: "s1" });
    await ask("project.remove", { projectId: "shop" });
    await vi.waitFor(() => expect(world.rows).toEqual([]));
    expect(world.calls.filter((call) => /\.(delete|remove) /.test(call) && !call.startsWith("network"))).toEqual([
      'application.delete {"applicationId":"web"}', 'application.delete {"applicationId":"far"}',
      'compose.delete {"composeId":"blog","deleteVolumes":false}', 'postgres.remove {"postgresId":"db"}', 'project.remove {"projectId":"shop"}',
    ]);
    expect(docker.disconnect.mock.calls).toEqual(expect.arrayContaining([["blog-x1_default", "router"], [WALL, "router"], [STACK, "router"]]));
    expect(docker.removeNetwork).toHaveBeenCalledWith("docker:blog-x1_default");
  });

  it("a project takes it off the list of open ones", async () => {
    own.settings.open = ["other", "shop"];
    await ask("project.remove", { projectId: "shop" });
    expect(own.settings.open).toEqual(["other"]);
  });

  it("stops at the first thing that can't be deleted", async () => {
    world.add("shop", "application", "web", [WALL]);
    world.add("shop", "postgres", "db", [WALL]);
    world.broken["application.delete"] = "not allowed";
    await expect(ask("project.remove", { projectId: "shop" })).rejects.toThrow("not allowed");
    expect(world.projects).toHaveLength(1);
    expect(changes("postgres")).toEqual([]);
  });
});

describe("an earlier version", () => {
  it("comes back behind the wall, and with today's ports", async () => {
    own.noIpvs = true;
    world.networks.push(net(WALL));
    world.rows.push({ networkId: "w", name: WALL });
    world.add("shop", "application", "other", [WALL], { networkIds: ["w"], detachDokployNetwork: true, deployments: [] });
    world.add("shop", "application", "web", [SHARED], { networkIds: ["w"], detachDokployNetwork: true, deployments: [{ rollback: { rollbackId: "r1" } }] });
    docker.keepPlace.mockResolvedValue(docker.putBack);
    await keeper("rollback.rollback", { rollbackId: "r1" }, async () => {
      expect(docker.keepPlace.mock.calls).toEqual([["web-x1", [WALL], { Mode: "dnsrr" }]]);
      expect(docker.putBack).not.toHaveBeenCalled();
      // From now on it stands where it was at its time. Nothing may be left to find out.
      world.look = world.dokploy = async () => { throw new Error("too late"); };
    });
    expect(docker.putBack).toHaveBeenCalledOnce();
  });

  it("goes where Dokploy would put a new one, also if somebody chose that the older way", async () => {
    world.add("shop", "application", "web", [SHARED], {
      networkIds: ["w"], detachDokployNetwork: true, networkSwarm: [{ Target: "household" }, { Target: WALL, Aliases: ["front"] }], deployments: [{ rollbackId: "r1" }],
    });
    docker.keepPlace.mockResolvedValue(docker.putBack);
    await ask("rollback.rollback", { rollbackId: "r1" });
    expect(docker.keepPlace.mock.calls[0][1]).toEqual(["household", WALL]);
  });

  it("doesn't start when nobody can tell where it belongs, or while the wall is moving", async () => {
    world.add("shop", "application", "web", [SHARED], { deployments: [{ rollbackId: "r1" }] });
    own.job = "shop";
    await expect(ask("rollback.rollback", { rollbackId: "r1" })).rejects.toThrow("is changing right now");
    own.job = null;
    world.broken["network.all"] = "the database is away";
    await expect(ask("rollback.rollback", { rollbackId: "r1" })).rejects.toThrow("so it didn't start it");
    expect(changes("rollback")).toEqual([]);
  });
});

describe("whose rights count", () => {
  const front = "blog-x1_front";
  /** The router really comes and goes. */
  const blog = () => {
    world.networks.push(net(WALL), net(front, { fit: false, stack: "blog-x1" }));
    world.rows.push({ networkId: "w", name: WALL });
    world.routers[0].networks.push(WALL, front);
    world.add("shop", "compose", "blog");
    world.places.push(place("blog-x1", [front, WALL], { kind: "container", part: "web", routed: true }));
    docker.connect.mockImplementation(world.connect as never);
    docker.disconnect.mockImplementation(world.disconnect as never);
  };

  it("whom Dokploy doesn't show an app, for them nothing is prepared either", async () => {
    own.noIpvs = true;
    world.add("shop", "application", "web", [SHARED]);
    blog();
    own.mayNot = (who, path) => who === "person" && /^(application|compose)\./.test(path);
    for (const verb of ["deploy", "start"]) await expect(ask(`application.${verb}`, { applicationId: "web" })).rejects.toThrow("isn't allowed to do this");
    await expect(ask("compose.delete", { composeId: "blog" })).rejects.toThrow("isn't allowed to do this");
    expect(world.calls).toEqual([]);
    expect(docker.giveUpAddress).not.toHaveBeenCalled();
  });

  it("a stack that Dokploy doesn't delete after all keeps its visitors", async () => {
    blog();
    world.broken["compose.delete"] = "a volume is in use";
    await expect(ask("compose.delete", { composeId: "blog" })).rejects.toThrow("a volume is in use");
    expect(docker.disconnect).toHaveBeenCalledWith(front, "router");
    expect(world.routers[0].networks).toContain(front);
    // What Dokploy says counts, also when Docker has trouble at the same moment.
    docker.connect.mockRejectedValue(new Error("no address left"));
    await expect(ask("compose.delete", { composeId: "blog" })).rejects.toThrow("a volume is in use");
  });

  it("what belongs to another organization of Dokploy, Switchyard's own account can't see, and Dokploy does what it always did", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    world.add("shop", "application", "web", [SHARED]);
    world.add("shop", "postgres", "db", [SHARED]);
    blog();
    own.mayNot = (who) => who === "switchyard";
    await ask("application.deploy", { applicationId: "web" });
    await ask("application.start", { applicationId: "web" });
    await ask("postgres.deploy", { postgresId: "db" });
    await holding(["other-x1"], () => ask("application.stop", { applicationId: "web" }));
    expect(world.calls.map((call) => call.split(" ")[0])).toEqual(["application.deploy", "application.start", "postgres.deploy", "application.stop"]);
    world.calls = [];
    // Nothing of the project runs on without anybody who could stop it.
    await ask("project.remove", { projectId: "shop" });
    expect(world.calls.filter((call) => /\.(delete|remove) /.test(call)).map((call) => call.split(" ")[0])).toEqual(["application.delete", "compose.delete", "postgres.remove", "project.remove"]);
    expect(docker.disconnect).toHaveBeenCalledWith(front, "router");
  });

  it("says why a stack of another organization doesn't start", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    blog();
    own.mayNot = (who) => who === "switchyard";
    docker.whatFailed.mockResolvedValue("no such image");
    await expect(keeper("compose.start", { composeId: "blog" }, async () => { throw Object.assign(new Error("Command failed"), { status: 500 }); })).rejects.toThrow("blog didn't start.");
  });
});
