/** Against a real Docker. Only with SWITCHYARD_LIVE_DOCKER=1. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import Docker from "dockerode";
import { addressOf, boxLog, boxState, boxUse, ensureBox, ensureNetwork, followBox, putFiles, removeBox, removeImage, removeNetwork, removeVolume, runInBox, startOnce, stopBox, type Box } from "./containers";

const NAME = "switchyard-live-test";
const VOLUME = "switchyard-live-data";
const NETWORK = "switchyard-live-net";
const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const box = (change: Partial<Box> = {}): Box => ({
  name: NAME, image: "alpine:latest", networks: [NETWORK], command: ["sh", "-c", "cat /etc/greeting; echo ready >&2; exec sleep 600"],
  memoryMb: 32, pids: 16, ports: [8080], stopSeconds: 1, volumes: { [VOLUME]: "/data" }, ...change,
});
const greeting = (content: string) => (name: string) => putFiles(name, [{ path: "/etc/greeting", content }]);

describe.runIf(process.env.SWITCHYARD_LIVE_DOCKER === "1")("our own containers", () => {
  afterAll(async () => {
    await removeBox(NAME);
    await removeVolume(VOLUME);
    for (const name of [NETWORK, "switchyard-live-closed"]) await removeNetwork(name);
  });

  it("are made once, changed only when something changed, and put back when the new one is broken", async () => {
    await ensureNetwork(NETWORK);
    expect(await ensureBox(box(), greeting("hello\n"))).toBe("created");
    expect(await ensureBox(box(), greeting("hello\n"))).toBe("unchanged");
    expect(await addressOf(NAME, 8080)).toMatch(/^127\.0\.0\.1:\d+$/);
    await vi.waitFor(async () => {
      expect(await boxLog(NAME)).toContain("hello");
      expect(await boxLog(NAME)).toContain("ready");
    }, 5000);
    expect(await ensureBox(box({ env: { A: "1" } }), greeting("again\n"))).toBe("replaced");
    expect((await runInBox(NAME, ["printenv", "A"])).out).toBe("1\n");
    await expect(ensureBox(box({ command: ["/no/such/program"] }))).rejects.toThrow();
    expect((await boxState(NAME))?.running).toBe(true);
    expect((await runInBox(NAME, ["cat", "/etc/greeting"])).out).toBe("again\n");
    // So that "down --purge" finds it.
    expect((await docker.getVolume(VOLUME).inspect()).Labels).toMatchObject({ "switchyard.managed": "true" });
  }, 60_000);

  it("run programs, with input, errors and a stop", async () => {
    expect(await runInBox(NAME, ["sh", "-c", "echo out; echo err >&2; exit 3"])).toMatchObject({ code: 3, out: "out\n", err: "err\n" });
    expect((await runInBox(NAME, ["wc", "-c"], { input: Buffer.alloc(100_000, 97) })).out.trim()).toBe("100000");
    expect((await runInBox(NAME, ["wc", "-c"], { input: Buffer.alloc(0) })).out.trim()).toBe("0");
    const binary = Buffer.alloc(1_048_893);
    for (let i = 0; i < binary.length; i++) binary[i] = i % 256;
    const literal = 'a b "$(printf literal)" $HOME';
    const echoed = await runInBox(NAME, ["sh", "-c", 'printf "%s" "$1" >&2; cat; exit 17', "sh", literal], { input: binary });
    expect(echoed.bytes.equals(binary)).toBe(true);
    expect(echoed.err).toBe(literal);
    expect(echoed.code).toBe(17);
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("enough")), 300);
    await expect(runInBox(NAME, ["sleep", "20"], { signal: stop.signal })).rejects.toThrow("enough");
    expect((await boxUse(NAME)).memory?.limit).toBe(32 * 1024 * 1024);
    await stopBox(NAME);
    expect((await boxState(NAME))?.running).toBe(false);
    expect(await ensureBox(box({ env: { A: "1" } }))).toBe("started");
  }, 60_000);

  it("start again after somebody removed their network", async () => {
    await ensureBox(box());
    await stopBox(NAME);
    await removeNetwork(NETWORK);
    await ensureNetwork(NETWORK);
    // Docker itself would look for the old one, by its number, and never start it again.
    expect(await ensureBox(box())).toBe("replaced");
    expect((await boxState(NAME))?.running).toBe(true);
    expect(await ensureBox(box())).toBe("unchanged");
  }, 60_000);

  it("let two users share one folder and nothing else", async () => {
    const shared = box({
      networks: ["none"], ports: [], command: ["sleep", "600"], user: "5000:5000", groups: ["7000"], readOnly: true,
      files: [{ volume: VOLUME, file: "shared", at: "/shared", write: true }, { volume: VOLUME, file: "note", at: "/etc/note" },
        { volume: VOLUME, file: "note", at: "/etc/alpine-release" }],
      first: [
        { path: "/data/", content: "", mode: 0o700, owner: 5000 }, { path: "/data/shared/", content: "", mode: 0o2775, owner: 5000, group: 7000 },
        { path: "/data/note", content: "read me\n" },
      ],
    });
    expect(await ensureBox(shared)).toBe("replaced");
    const as = async (user: number, script: string) => { const { code, out } = await runInBox(NAME, ["sh", "-c", `umask 002; ${script}`], { user: `${user}:${user}` }); return code === 0 ? out : `${code}`; };
    expect(await as(5000, "echo one > /data/shared/a; mkdir /data/shared/more; echo mine > /data/mine; cat /data/mine /etc/note")).toBe("mine\nread me\n");
    expect(await as(6000, "echo two >> /shared/a; echo three > /shared/more/b; cat /shared/a /etc/alpine-release")).toBe("one\ntwo\nread me\n");
    expect(await as(5000, "echo four >> /data/shared/more/b; cat /shared/more/b")).toBe("three\nfour\n");
    for (const no of ["ls /data", "cat /data/mine", "echo x >> /etc/note", "echo x >> /etc/alpine-release"]) expect(await as(6000, no), no).toBe("1");
    // The place itself stays, whatever somebody does in there.
    expect(await as(5000, "rm -rf /shared; ls -A /shared")).toBe("");
    await stopBox(NAME);
    await docker.run("alpine:latest", ["rm", "-r", "/data/shared"], [], { HostConfig: { AutoRemove: true, Binds: [`${VOLUME}:/data`] } });
    expect(await ensureBox(shared)).toBe("started");
    expect(await as(6000, "echo again > /shared/a; stat -c '%a %g' /shared")).toBe("2775 7000\n");
    expect(await boxState(`${NAME}-old`)).toBeNull();
  }, 60_000);

  it("do one thing and end, and can be told to stop", async () => {
    await removeBox(NAME);
    const once = { ...box(), networks: ["none"], ports: [] };
    const heard: [string, boolean][] = [];
    await startOnce({ ...once, command: ["sh", "-c", "cat /etc/greeting; echo oh >&2; sleep 1; echo bye; exit 3"] }, [{ path: "/etc/greeting", content: "hello\n" }]);
    await expect(startOnce(once)).rejects.toThrow("still busy");
    expect(await followBox(NAME, (line, complaint) => heard.push([line, complaint]))).toEqual({ code: 3 });
    expect(heard.filter(([, complaint]) => !complaint).map(([line]) => line)).toEqual(["hello", "bye"]);
    expect(heard).toContainEqual(["oh", true]);
    expect(await boxState(NAME)).toBeNull();

    await startOnce({ ...once, command: ["sh", "-c", "trap 'echo tidy; exit 9' TERM; echo go; while :; do sleep 0.1; done"], stopSeconds: 20 });
    const stop = new AbortController();
    const said: string[] = [];
    expect(await followBox(NAME, (line) => { said.push(line); if (line === "go") stop.abort(); }, stop.signal)).toEqual({ code: 9 });
    expect(said).toEqual(["go", "tidy"]);

    // One that Docker starts again is heard to its last end, and nothing of it twice.
    for (const many of [2, 3]) {
      await startOnce({ ...once, command: ["sh", "-c", `echo x >>/runs; echo run $(wc -l </runs); echo oh >&2; sleep 1; echo end; [ $(wc -l </runs) = ${many} ]`] });
      await docker.getContainer(NAME).update({ RestartPolicy: { Name: "on-failure", MaximumRetryCount: 3 } });
      const runs: string[] = [];
      expect(await followBox(NAME, (line) => { runs.push(line); })).toEqual({ code: 0 });
      expect(runs.filter((line) => line !== "oh")).toEqual(["run 1", "end", "run 2", "end", "run 3", "end"].slice(0, 2 * many));
      expect(runs.filter((line) => line === "oh")).toHaveLength(many);
      expect(await boxState(NAME)).toBeNull();
    }

    await expect(startOnce({ ...once, folders: [{ from: "/no/such/folder", at: "/x", write: true }] })).rejects.toThrow("does not exist");
    expect(await boxState(NAME)).toBeNull();
  }, 60_000);

  it("reach nothing on this computer from a closed network", async () => {
    const server = createServer((_, res) => res.end("hello from this computer"));
    await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
    const { port } = server.address() as AddressInfo;
    const heard = async (network: string) => {
      await ensureBox(box({ networks: [network], command: ["sleep", "600"], ports: [] }));
      const { IPAM } = await ensureNetwork(network);
      const here = [...Object.values(networkInterfaces()).flat().filter((one) => one?.family === "IPv4").map((one) => one!.address), ...(IPAM?.Config ?? []).flatMap(({ Gateway }) => Gateway ?? [])];
      const answers = await Promise.all(here.map((address) => runInBox(NAME, ["wget", "-T", "3", "-qO-", `http://${address}:${port}`])));
      return answers.filter(({ out }) => out.includes("hello")).length;
    };
    try {
      expect(await heard(NETWORK)).toBeGreaterThan(0);
      await ensureNetwork("switchyard-live-closed", { closed: true });
      expect(await heard("switchyard-live-closed")).toBe(0);
    } finally {
      server.close();
    }
  }, 60_000);

  it("are gone for good, with their network and their image, once nothing uses these any more", async () => {
    const image = (tag: string) => `switchyard-live-image:${tag}`;
    await ensureBox(box());
    await docker.getContainer(NAME).commit({ repo: "switchyard-live-image", tag: "own" });
    // A local commit has an image ID, but the classic store has no registry digest for it.
    const id = (await docker.getImage(image("own")).inspect()).Id;
    const checksum = `switchyard-live-image@${id}`;
    // Under its checksum it is ours, but somebody else calls it by a name.
    expect(await removeImage(id)).toBe(false);
    const byDigest = await docker.getImage(checksum).inspect().catch((error: { statusCode?: number }) => {
      if (error.statusCode !== 404) throw error;
      return null;
    });
    // When the store cannot resolve this reference, removal is an idempotent no-op.
    expect(await removeImage(checksum)).toBe(byDigest === null);
    expect((await docker.getImage(image("own")).inspect()).RepoTags).toEqual([image("own")]);
    await ensureBox(box({ image: image("own") }));
    // Cut off while a new one took its place.
    await docker.getContainer(NAME).rename({ name: `${NAME}-old` });
    expect(await removeImage(image("own"))).toBe(false);
    await expect(removeNetwork(NETWORK)).rejects.toThrow("active endpoints");
    await removeBox(NAME);
    expect(await boxState(`${NAME}-old`)).toBeNull();
    for (let twice = 0; twice < 2; twice++) {
      await removeNetwork(NETWORK);
      expect(await removeImage(image("own"))).toBe(true);
    }
    await expect(docker.getNetwork(NETWORK).inspect()).rejects.toThrow("not found");
  }, 60_000);

  it("never touches what somebody else made", async () => {
    const foreign = await docker.createContainer({ Image: box().image, Cmd: ["true"] });
    try {
      const { Name, Id } = await foreign.inspect();
      await expect(removeBox(Name.slice(1))).rejects.toThrow("didn't make");
      expect((await foreign.inspect()).Id).toBe(Id);
    } finally {
      await foreign.remove();
    }
    await expect(removeNetwork("bridge")).rejects.toThrow("didn't make");
  });
});
