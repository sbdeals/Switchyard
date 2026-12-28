import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));

interface Box { id: string; state: "running" | "paused" | "exited" | "created"; since?: string; hasToGo?: boolean; links?: Record<string, string>; labels?: Record<string, string>; mounts: { Type: string; Name?: string; Destination: string }[]; files: Record<string, string> }
/** A pretend Docker with one app in it, and a pretend Dokploy. What is said to them is written down in the order it comes. */
const yard = vi.hoisted(() => ({
  calls: [] as string[], app: {} as Record<string, unknown>, boxes: [] as Box[], volumes: {} as Record<string, Record<string, string>>,
  service: {} as { spec: { UpdateConfig?: object; TaskTemplate: { ContainerSpec: { Mounts?: { Source: string; Target: string }[] } } }; state: string },
  wants: null as string[] | null, asked: [] as unknown[][], deployments: [] as { status: string }[],
  /** How a new version of the app ends: it runs, it doesn't start, or it started and ended at once. */
  starts: "well" as "well" | "not" | "briefly", failing: "" as string, full: false, gone: false, busy: 0,
  /** The old one has to go just when everything was to go back. */
  late: false,
}));
vi.mock("node:fs/promises", async (original) => ({ ...(await original<object>()), statfs: async () => ({ bavail: yard.full ? 1 : 1e9, bsize: 4096 }) }));
vi.mock("dockerode", async () => {
  const { Readable } = await import("node:stream");
  const { json } = await import("node:stream/consumers");
  const no = (what: string, statusCode = 404) => Object.assign(new Error(what), { statusCode });
  const said = (call: string) => { yard.calls.push(call); if (yard.failing && call.startsWith(yard.failing)) throw no("Docker has trouble", 500); };
  const volumesOf = (mounts: { Source: string; Target: string }[] = []) => mounts.map(({ Source, Target }) => ({ Type: "volume", Name: Source, Destination: Target }));
  return { default: class {
    listTasks = async () => yard.boxes.filter(({ id, state, hasToGo }) => id.startsWith("notes") && !hasToGo && ["running", "paused"].includes(state)).map(({ id }) => ({ Status: { State: "running", ContainerStatus: { ContainerID: id } } }));
    listContainers = async ({ filters: { label = [], volume } }: { filters: { label?: string[]; volume?: string[] } }) => yard.boxes
      .filter(({ id, mounts }) => id.startsWith(label[0]?.endsWith("=notes-x1") ? "notes" : label[0]?.split("=")[1] ?? "notes") && (!volume || mounts.some(({ Name }) => Name === volume[0])))
      .map(({ id, mounts }) => {
        const task = `notes-x1.1.${"t".repeat(25)}`;
        return { Id: id, Mounts: mounts, Names: [`/${task}`], Labels: { ...Object.fromEntries(label.map((one) => one.split("="))), ...(label[0]?.includes(".swarm.") ? { "com.docker.swarm.task.name": task } : {}) } };
      });
    createContainer = async ({ name, Labels, HostConfig }: { name: string; Labels: Record<string, string>; HostConfig: { Mounts: { Source: string; Target: string }[] } }) => {
      said(`make ${name} for ${Labels["switchyard.wakes"]}`);
      for (const { Source } of HostConfig.Mounts) yard.volumes[Source] ??= {};
      yard.boxes.push({ id: name, state: "created", labels: Labels, mounts: volumesOf(HostConfig.Mounts), files: {} });
      return { id: name };
    };
    getContainer = (id: string) => {
      const box = () => yard.boxes.find((one) => one.id === id) ?? (() => { throw no("no such container"); })();
      return {
        inspect: async () => ({ Id: id, Image: "sha256:abc", Config: { Labels: box().labels ?? {} }, Mounts: box().mounts, State: { StartedAt: box().since ?? "2026-01-01T00:00:00Z" } }),
        pause: async () => { said(`freeze ${id}`); box().state = "paused"; },
        unpause: async () => { if (box().state !== "paused") throw no("Container is not paused", 500); said(`wake ${id}`); box().state = "running"; },
        remove: async () => { said(`remove ${id}`); yard.boxes = yard.boxes.filter((one) => one !== box()); },
        getArchive: async ({ path }: { path: string }) => {
          said(`read ${path} of ${id}, ${box().state}`);
          // Like Docker, it names them after the folder that they come from.
          const above = path.slice(0, path.lastIndexOf("/"));
          return Readable.from([Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(box().files).filter(([file]) => file.startsWith(`${path}/`)).map(([file, text]) => [file.slice(above.length), text]))))]);
        },
        putArchive: async (files: NodeJS.ReadableStream, { path }: { path: string }) => {
          for (const [file, text] of Object.entries(await json(files) as Record<string, string>)) {
            const { Name, Destination } = box().mounts.find(({ Destination }) => `${path}${file}`.startsWith(`${Destination}/`))!;
            said(`fill ${Name}`);
            yard.volumes[Name!][`${path}${file}`.slice(Destination.length + 1)] = text;
          }
        },
      };
    };
    getVolume = (name: string) => ({
      inspect: async () => yard.volumes[name] ?? (() => { throw no("no such volume"); })(),
      remove: async () => { if (yard.boxes.some(({ mounts }) => mounts.some(({ Name }) => Name === name))) throw no("volume is in use", 409); delete yard.volumes[name]; },
    });
    getService = () => ({
      inspect: async () => ({ Version: { Index: 1 }, Spec: structuredClone(yard.service.spec), UpdateStatus: { State: yard.service.state } }),
      update: async ({ _body: spec }: { _body: typeof yard.service.spec }) => {
        const mounts = volumesOf(spec.TaskTemplate.ContainerSpec.Mounts);
        said(`start with ${mounts.map(({ Name, Destination }) => `${Name} at ${Destination}`).join(", ") || "no storage"}`);
        yard.service = { spec, state: yard.starts === "well" || !mounts.length ? "completed" : "paused" };
        if (yard.late) yard.boxes[0].hasToGo = true;
        if (!mounts.length) return;
        for (const one of yard.boxes.filter(({ id }) => id.startsWith("notes") && yard.starts !== "not")) {
          one.hasToGo = true;
          // It has a while to end, and still runs when Docker says that the new one is in trouble.
          if (yard.starts === "well") one.state = "exited";
        }
        yard.boxes.push({ id: "notes-new", state: yard.starts === "well" ? "running" : "exited", mounts, files: {} });
      },
    });
  } };
});
vi.mock("./loss", () => ({
  fileAt: async (id: string, path: string) => {
    const { files, mounts, links = {} } = yard.boxes.find((box) => box.id === id)!;
    const plain = path.replace(/\/\.$/, ""), leadsTo = links[plain] ?? "", real = leadsTo || plain;
    if (real in files) { if (plain !== path) throw Object.assign(new Error("not a directory"), { statusCode: 500 }); return { size: 1, leadsTo }; }
    return Object.keys(files).some((file) => file.startsWith(`${real}/`)) || mounts.some(({ Destination }) => Destination === real) || (leadsTo && plain === path) ? { size: 4096, leadsTo } : null;
  },
}));
vi.mock("./docker", () => ({ readImageVolumes: async (...asked: unknown[]) => { yard.asked.push(asked); return yard.wants; } }));
vi.mock("./dokploy", () => ({
  request: async () => structuredClone(yard.app), quietly: async () => ({ deployments: yard.deployments }),
  requireServiceOwnership: async () => { if (yard.gone) throw new Error("Service unavailable."); },
  readMounts: async () => structuredClone(yard.app.mounts),
  createMount: async ({ serviceType, serviceId, type, volumeName, mountPath }: Record<string, string>) => {
    yard.calls.push(`save ${type} ${volumeName} at ${mountPath} for ${serviceType} ${serviceId}`);
    if (yard.failing === "save") throw new Error("Dokploy has trouble");
    (yard.app.mounts as object[]).push({ mountId: volumeName, mountPath, volumeName });
  },
  noteWhatIsDeployed: async (type: string, id: string, mountIds: string[]) => { yard.calls.push(`in use for ${type} ${id}: ${mountIds.join(", ")}`); },
  removeMount: async (id: string) => { yard.calls.push(`forget ${id}`); yard.app.mounts = (yard.app.mounts as { mountId: string }[]).filter(({ mountId }) => mountId !== id); },
  applicationAction: async (id: string, action: string) => { if (yard.busy-- > 0) throw new Error("fetch failed"); yard.calls.push(`${action} ${id}`); },
}));

import { alone, isBusy } from "./backup/alone";
import { holding } from "./backup/hold";
import { giveStorage, giveStorageLater, keepFolders, namelessFolders, wouldStartAnew, type Owner } from "./storage";

const NAMELESS = "0".repeat(64);
const notes: Owner = { type: "application", id: "a1", name: "Notes", appName: "notes-x1" };
const box = (files: Record<string, string>, mounts: Box["mounts"] = []): Box => ({ id: "notes-old", state: "running", mounts, files });
const saved = () => (yard.app.mounts as { mountPath: string; volumeName: string }[]).map(({ mountPath, volumeName }) => `${volumeName} at ${mountPath}`);

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Object.assign(yard, {
    app: { name: "Notes", appName: "notes-x1", sourceType: "docker", dockerImage: "neosmemo/memos:stable", mounts: [] }, wants: null, asked: [], calls: [], gone: false, busy: 0,
    boxes: [], volumes: {}, service: { spec: { TaskTemplate: { ContainerSpec: {} } }, state: "completed" }, deployments: [{ status: "done" }], starts: "well", failing: "", full: false, late: false,
  });
});

describe("the storage of a new app", () => {
  it("is there for every folder that its image wants to keep, and for nothing else", async () => {
    yard.wants = ["/var/opt/memos", "/data/"];
    expect(await giveStorage("a1")).toBe("saved");
    expect(saved()).toEqual(["notes-x1-var-opt-memos at /var/opt/memos", "notes-x1-data at /data"]);
    expect(yard.asked).toEqual([["neosmemo/memos:stable", true]]);
    expect(await giveStorage("a1")).toBe("nothing");
    yard.wants = [];
    expect(await giveStorage("a1")).toBe("nothing");
    expect(saved()).toHaveLength(2);
  });

  it("leaves out what has to be empty at every start, what is mounted already, and what is no folder", async () => {
    yard.app.mounts = [{ mountId: "m1", mountPath: "/data/", volumeName: "films" }];
    yard.wants = ["/tmp", "/run/app", "/var/run", "/data", "/", "/etc\n/x"];
    expect(await giveStorage("a1")).toBe("nothing");
    expect(yard.calls).toEqual([]);
  });

  it("has a name that Docker takes, and each folder its own", async () => {
    yard.wants = ["/my data", "/my-data"];
    await giveStorage("a1");
    expect(saved()).toEqual(["notes-x1-my-data at /my data", "notes-x1-my-data-2 at /my-data"]);
  });

  it("isn't guessed when nobody knows the image", async () => {
    expect(await giveStorage("a1")).toBe("unknown");
    // Whose name nobody else has to know.
    Object.assign(yard.app, { registryUrl: "registry.example.com" });
    await giveStorage("a1");
    expect(yard.asked.at(-1)).toEqual(["neosmemo/memos:stable", false]);
    // Built here: it only exists after that.
    yard.app = { appName: "shop-x1y2z3", sourceType: "git", dockerImage: null, mounts: [] };
    expect(await giveStorage("a1")).toBe("unknown");
    expect(yard.asked.at(-1)).toEqual(["shop-x1y2z3:latest", false]);
    // Built on another computer: nobody here ever sees it.
    Object.assign(yard.app, { serverId: "far-away" });
    expect(await giveStorage("a1")).toBe("nothing");
  });
});

describe("the storage of an app whose image is still on its way", () => {
  it("is given as soon as it runs, with what somebody was quick enough to save in it", async () => {
    vi.useFakeTimers();
    try {
      yard.deployments = [{ status: "running" }];
      const done = giveStorageLater("a1");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(yard.calls).toEqual([]);
      yard.wants = ["/data"];
      await vi.advanceTimersByTimeAsync(11_000);
      expect(yard.calls, "while it is being put online").toEqual([]);
      yard.deployments = [{ status: "done" }];
      yard.boxes = [box({ "/data/notes.db": "my first account" }, [{ Type: "volume", Name: NAMELESS, Destination: "/data" }])];
      await vi.advanceTimersByTimeAsync(11_000);
      await done;
      expect(saved()).toEqual(["notes-x1-data at /data"]);
      expect(yard.volumes["notes-x1-data"]).toEqual({ "notes.db": "my first account" });
      // It has it already, and doesn't have to start once more.
      expect(yard.calls).not.toContain("deploy a1");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["the app has already stopped again", () => []],
    ["the app has only just started: half of what a database is still writing would keep it from ever starting", () => [{ ...box({ "/data/mysql.ibd": "half" }), since: new Date().toISOString() }]],
  ])("comes with one more start if %s", async (_, boxes) => {
    vi.useFakeTimers();
    try {
      yard.wants = ["/data"];
      yard.boxes = boxes();
      yard.busy = 1;
      const done = giveStorageLater("a1");
      await vi.advanceTimersByTimeAsync(11_000);
      await done;
      expect(yard.calls).toEqual(["save volume notes-x1-data at /data for application a1", "deploy a1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isn't waited for when the app is gone or wants nothing", async () => {
    yard.wants = [];
    await giveStorageLater("a1");
    yard.gone = true;
    await giveStorageLater("a1");
    expect(yard.calls).toEqual([]);
  });
});

describe("a folder that something is put back into", () => {
  const nameless = (id: string, ...paths: string[]): Box => ({ ...box({}, paths.map((Destination) => ({ Type: "volume", Name: NAMELESS, Destination }))), id });

  it("is one that the image wants to keep and nobody gave storage to, in the newest container", async () => {
    expect(await namelessFolders({ kind: "application", appName: "notes-x1" })).toBeNull();
    yard.boxes = [nameless("notes-2", "/data", "/tmp"), nameless("notes-1", "/old")];
    expect(await namelessFolders({ kind: "application", appName: "notes-x1" })).toEqual(["/data"]);
    yard.boxes = [box({}, [{ Type: "volume", Name: "notes-data", Destination: "/data" }, { Type: "bind", Destination: "/films" }])];
    expect(await namelessFolders({ kind: "application", appName: "notes-x1" })).toEqual([]);
    // A stack has several that are all of today.
    yard.boxes = [nameless("stack-web", "/cache/files"), nameless("stack-db", "/var/lib/mysql")];
    expect(await namelessFolders({ kind: "compose", appName: "stack" })).toEqual(["/cache/files", "/var/lib/mysql"]);
  });

  it("starts empty, also while a copy is being put back", async () => {
    yard.boxes = [box({ "/data/notes.db": "what is there now is in a copy already" }, [{ Type: "volume", Name: NAMELESS, Destination: "/data" }])];
    await alone("Something is being put back right now.", () => holding(["notes-x1"], async () => {
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("being put back");
      expect(await keepFolders(notes, ["/data"], { empty: true })).toBe("in use");
    }));
    expect(yard.volumes).toEqual({ "notes-x1-data": {} });
    expect(yard.calls).toEqual(["make switchyard-storage-copy for frozen:notes-old", "save volume notes-x1-data at /data for application a1", "start with notes-x1-data at /data", "remove switchyard-storage-copy", "in use for application a1: notes-x1-data"]);
  });
});

describe("a folder of an app that is to stay", () => {
  it("goes into its storage as it is now, while the app stands still", async () => {
    yard.boxes = [box({ "/srv/shop/orders.txt": "one", "/srv/shop/deep/two": "2", "/srv/other": "x" })];
    const note = vi.fn();
    expect(await keepFolders(notes, ["/srv/shop"], { note })).toBe("copied");
    expect(yard.volumes).toEqual({ "notes-x1-srv-shop": { "orders.txt": "one", "deep/two": "2" } });
    expect(yard.calls).toEqual([
      // Whoever starts Switchyard again in the middle of it knows whom to wake.
      "make switchyard-storage-copy for frozen:notes-old", "freeze notes-old", "read /srv/shop of notes-old, paused", "fill notes-x1-srv-shop", "fill notes-x1-srv-shop",
      "save volume notes-x1-srv-shop at /srv/shop for application a1", "start with notes-x1-srv-shop at /srv/shop", "remove switchyard-storage-copy",
      "in use for application a1: notes-x1-srv-shop",
    ]);
    expect(note).toHaveBeenCalledWith("Copying what is in /srv/shop");
    expect(isBusy()).toBe(false);
  });

  it("is found at the end of a link, and one that leads nowhere is no folder", async () => {
    yard.boxes = [{ ...box({ "/mnt/real/one": "1" }), links: { "/srv/shop": "/mnt/real", "/srv/old": "/mnt/gone" } }];
    expect(await keepFolders(notes, ["/srv/shop", "/srv/old"])).toBe("copied");
    expect(yard.volumes).toEqual({ "notes-x1-srv-shop": { one: "1" }, "notes-x1-srv-old": {} });
    expect(yard.calls).toContain("start with notes-x1-srv-shop at /srv/shop, notes-x1-srv-old at /srv/old");
  });

  it("takes the place of what the app had there, and leaves its other storage alone", async () => {
    yard.service.spec.TaskTemplate.ContainerSpec.Mounts = [{ Source: "films", Target: "/films" }, { Source: "earlier", Target: "/data" }];
    yard.boxes = [box({ "/data/x": "1" }, [{ Type: "volume", Name: "earlier", Destination: "/data" }, { Type: "volume", Name: "films", Destination: "/films" }])];
    await keepFolders(notes, ["/data/"]);
    expect(yard.calls).toContain("start with films at /films, notes-x1-data at /data");
  });

  it("has its storage at once also if it isn't there yet: whatever the app saves in it from now on stays", async () => {
    const note = vi.fn();
    yard.boxes = [box({ "/srv/other": "x" }), { ...box({ "/srv/other": "y" }), id: "notes-second" }];
    expect(await wouldStartAnew(notes, ["/srv/shop"], "new")).toBe(true);
    expect(await keepFolders(notes, ["/srv/shop"], { note })).toBe("in use");
    expect(yard.volumes).toEqual({ "notes-x1-srv-shop": {} });
    expect(yard.calls.filter((call) => /^(freeze|read|fill|start)/.test(call))).toEqual(["start with notes-x1-srv-shop at /srv/shop"]);
    expect(note).not.toHaveBeenCalled();
  });

  it("only gets it at the next start of an app that is off", async () => {
    expect(await wouldStartAnew(notes, ["/data"], "mine")).toBe(false);
    expect(await keepFolders(notes, ["/data"], { volumeName: "mine" })).toBe("saved");
    expect(yard.calls).toEqual(["save volume mine at /data for application a1"]);
  });

  it("doesn't mix what is in there with what an earlier storage of the same name holds", async () => {
    yard.volumes = { "notes-x1-data": { old: "1" }, mine: { photos: "2" } };
    yard.boxes = [box({ "/data/new": "2" })];
    await keepFolders(notes, ["/data"]);
    expect(yard.volumes).toEqual({ "notes-x1-data": { old: "1" }, "notes-x1-data-2": { new: "2" }, mine: { photos: "2" } });
    // Its owner chose one that is there: then its files are what they want to see.
    yard.app.mounts = [];
    yard.boxes = [box({ "/data/new": "2" })];
    expect(await wouldStartAnew(notes, ["/data"], "mine")).toBe(false);
    expect(await keepFolders(notes, ["/data"], { volumeName: "mine" })).toBe("saved");
    expect(yard.volumes.mine).toEqual({ photos: "2" });
    await expect(keepFolders(notes, ["/data", "/srv"], { volumeName: "mine" })).rejects.toThrow("mine is there already. Add it for one folder alone.");
  });

  it("is named by its owner, and the ones that come along get names made from it", async () => {
    yard.boxes = [box({ "/app/data/notes.db": "1", "/app/files/photo": "2" })];
    expect(await keepFolders(notes, ["/app/data", "/app/files", "/app/data/"], { volumeName: "notes" })).toBe("copied");
    expect(yard.volumes).toEqual({ notes: { "notes.db": "1" }, "notes-app-files": { photo: "2" } });
  });

  describe("changes nothing", () => {
    const now = { boxes: [box({ "/data/x": "1", "/data/deep/y": "2" })], volumes: {}, mounts: [] as object[] };
    const same = () => {
      expect(yard.boxes).toEqual(now.boxes);
      expect(yard.volumes).toEqual(now.volumes);
      expect(yard.app.mounts).toEqual(now.mounts);
      expect(yard.service.spec.TaskTemplate.ContainerSpec.Mounts ?? []).toEqual([]);
      expect(isBusy()).toBe(false);
    };
    beforeEach(() => { yard.boxes = structuredClone(now.boxes); });

    it.each(["make", "freeze", "read", "fill", "save"])("if something goes wrong with “%s”", async (step) => {
      yard.failing = step;
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("has trouble");
      same();
    });

    it("if the disk would get full", async () => {
      yard.full = true;
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("There isn't enough room on this computer's disk to copy it, so nothing was changed.");
      same();
    });

    it("if the app doesn't start with it", async () => {
      yard.starts = "not";
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("Notes doesn't start with its new storage, so nothing was changed.");
      expect(yard.calls).toContain("start with no storage");
      same();
    });

    it("while something else is going on with it", async () => {
      yard.deployments = [{ status: "queued" }, { status: "done" }];
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("Notes is being put online right now. Try again when that is done.");
      yard.deployments = [];
      await alone("A copy is being made right now.", () => expect(keepFolders(notes, ["/data"])).rejects.toThrow("A copy is being made right now. Try again when that is done."));
      await holding(["notes-x1"], () => expect(keepFolders(notes, ["/data"])).rejects.toThrow("“Notes” is being put back from a copy right now."));
      expect(yard.calls).toEqual([]);
      same();
    });

    it("if it isn't clear what to copy", async () => {
      await expect(keepFolders(notes, ["/data/x"])).rejects.toThrow("/data/x is a file. Give the folder that it is in.");
      await expect(keepFolders(notes, ["/"])).rejects.toThrow("Choose a folder inside of the app, like /app/data.");
      same();
      yard.boxes[0].mounts = [{ Type: "bind", Destination: "/data/films" }];
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("Notes has storage inside of /data already, for /data/films. Keep the other folders in /data one by one.");
      await expect(keepFolders(notes, ["/data/films/new"])).rejects.toThrow("Notes keeps /data/films/new already: it is in /data/films, and that stays.");
      yard.boxes = [now.boxes[0], { ...now.boxes[0], id: "notes-second" }];
      await expect(keepFolders(notes, ["/data"])).rejects.toThrow("2 copies of Notes run at the same time, and each may have files of its own in /data. Let only one of them run first.");
      expect(yard.calls).toEqual([]);
    });
  });

  it.each([["the new one started, if only for a moment", "briefly", false], ["Docker gave it up while everything went back", "not", true]] as const)(
    "keeps its storage if the old one can't go on, because %s", async (_, starts, late) => {
      yard.boxes = [box({ "/data/x": "1" })];
      yard.service.spec.UpdateConfig = { Order: "start-first", FailureAction: "rollback" };
      Object.assign(yard, { starts, late });
      expect(await keepFolders(notes, ["/data"])).toBe("copied");
      expect(yard.volumes).toEqual({ "notes-x1-data": { x: "1" } });
      expect(saved()).toEqual(["notes-x1-data at /data"]);
      // Without it, a new one would start with nothing.
      expect(yard.service.spec).toMatchObject({ UpdateConfig: { Order: "start-first", FailureAction: "pause" }, TaskTemplate: { ContainerSpec: { Mounts: [{ Source: "notes-x1-data", Target: "/data" }] } } });
    },
  );
});
