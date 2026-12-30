import type * as Http from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const router = vi.hoisted(() => ({ port: 0 }));
vi.mock("node:http", async (original) => {
  const http = await original<typeof Http>();
  return { ...http, request: (options: Http.RequestOptions) => http.request({ ...options, ...(options.port === 80 && { hostname: "127.0.0.1", port: router.port }) }) };
});
vi.mock("../dokploy", async () => (await import("./pretend-yard")).dokploy);
vi.mock("../containers", async () => (await import("./pretend-yard")).containers);
vi.mock("./machine", async () => (await import("./pretend-yard")).machine);
vi.mock("../watch/page-check", async () => (await import("./pretend-yard")).pages);
vi.mock("../docker-tasks", () => ({ readRunState: async () => ({ reason: null }) }));
vi.mock("../assistant/runtime", () => ({ refreshTools: async () => {} }));

import type { pretendJellyfin } from "../../../../door/pretend";
import { listActivity } from "../core/activity";
import { closeDb } from "../core/db";
import { jobEnd } from "../core/jobs";
import type { Actor } from "../core/types";
import { forgetWorkspace } from "../gateway/workspace";
import { addFilmFolder, dropFilmFolder, placeFor, takePiece } from "./films-in";
import { installKit } from "./install";
import { reset, running, yard } from "./pretend-yard";
import { removeParts } from "./remove";
import { partState, type Here } from "./state";

const sam: Actor = { kind: "owner", name: "Sam" };
const end = async (job: { id: string }) => (await jobEnd(job.id))!;
const jellyfin = () => running.get("switchyard-films-config") as Awaited<ReturnType<typeof pretendJellyfin>>;
const folders = () => (partState("films") as Here).folders;
const mounts = () => (load(yard.apps[0].composeFile) as { services: { jellyfin: { volumes: unknown[] } } }).services.jellyfin.volumes.filter((one) => typeof one === "object");

let disk: string;
beforeEach(async () => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); vi.stubEnv("SWITCHYARD_HOST_IP", "");
  closeDb(); forgetWorkspace(); await reset();
  // The Agent keeps both AppData on Windows and /var on macOS closed.
  const base = process.platform === "win32" || process.platform === "darwin" ? process.cwd() : tmpdir();
  disk = mkdtempSync(path.join(base, "films-"));
  yard.disk = path.join(disk, "volume");
  mkdirSync(yard.disk);
  await end(await installKit("home", { parts: ["films"] }, sam));
  router.port = Number(new URL(jellyfin().at).port);
});
afterEach(async () => { await reset(); rmSync(disk, { recursive: true, force: true }); });

describe("a folder of this computer", () => {
  it("is shown for reading only, and searched at once", async () => {
    const videos = path.join(disk, "Videos");
    mkdirSync(path.join(videos, "Old ones"), { recursive: true });
    for (const name of ["The Paper Boat (2026).mp4", "Old ones/Night.MKV", "Old ones/note.txt", ".hidden.mp4"]) writeFileSync(path.join(videos, name), "film");
    // It takes a while until it is there again.
    jellyfin().state.away = 2;
    expect(await end(addFilmFolder(`"${videos}/"`, sam))).toMatchObject({ state: "done", note: "2 films found. They appear within a few minutes" });
    expect(folders()).toEqual([{ name: "Videos", path: videos }]);
    expect(mounts()).toEqual([{ type: "bind", source: videos, target: "/media/Films/Videos", read_only: true, bind: { create_host_path: false } }]);
    expect(jellyfin().state.refreshed).toBe(1);
    expect(yard.boxes).toEqual([]);
    expect(() => addFilmFolder(videos, sam)).toThrow("in the list already");

    expect(await end(dropFilmFolder("Videos", sam))).toMatchObject({ state: "done", note: "Videos is no longer shown. Its films are still on this computer" });
    expect([folders(), mounts()]).toEqual([[], []]);
    expect(readdirSync(videos)).toContain("The Paper Boat (2026).mp4");
    expect(listActivity({ limit: 20 }).map(({ title }) => title)).toEqual(expect.arrayContaining([`Added the films in ${videos}`, `Took the folder ${videos} out of the films`]));
  });

  it("doesn't promise films soon when nobody can tell Jellyfin to look for them", async () => {
    const videos = path.join(disk, "Videos");
    mkdirSync(videos);
    writeFileSync(path.join(videos, "Night.mkv"), "film");
    jellyfin().state.users.find(({ Name }) => Name === "owner")!.password = "another one";
    expect(await end(addFilmFolder(videos, sam))).toMatchObject({ state: "done", note: "1 film found. Jellyfin looks for new ones twice a day" });
  });

  it("says what is wrong with a folder, and leaves everything as it is", async () => {
    expect(() => addFilmFolder("/etc", sam)).toThrow("belongs to the system");
    expect(() => addFilmFolder("/home/sam", sam)).toThrow("Choose a folder in it");
    expect(() => addFilmFolder("Videos", sam)).toThrow("Write the whole path");
    expect(await end(addFilmFolder(path.join(disk, "nowhere"), sam))).toMatchObject({ state: "failed", error: expect.stringContaining("There is no folder") });
    writeFileSync(path.join(disk, "film.mp4"), "x");
    expect(await end(addFilmFolder(path.join(disk, "film.mp4"), sam))).toMatchObject({ state: "failed", error: "That is a file. Choose the folder it is in." });
    expect(yard.calls.filter((call) => call.startsWith("deploy"))).toHaveLength(2);
  });

  it("goes back to the folders from before when Jellyfin can't start with the new one", async () => {
    const videos = path.join(disk, "Videos");
    mkdirSync(videos);
    yard.failWith = "Error response from daemon: something with this disk";
    expect(await end(addFilmFolder(videos, sam))).toMatchObject({ state: "failed" });
    expect([folders(), mounts()]).toEqual([[], []]);
    expect(yard.apps[0].status).toBe("done");
  });
});

describe("films from the browser", () => {
  const send = (name: string, bytes: Buffer, at = 0, size = bytes.length) => takePiece({ name, size, at }, bytes, sam);

  it("come in pieces, and go on where they stopped", async () => {
    const film = Buffer.from("0123456789".repeat(10));
    const ask = { name: "The Paper Boat (2026).mp4", size: film.length, at: 0 };
    expect(await takePiece(ask, Buffer.alloc(0), sam)).toEqual({ at: 0, done: false });
    expect(await takePiece(ask, film.subarray(0, 40), sam)).toEqual({ at: 40, done: false });
    // The same piece again, and a page that begins anew: nothing is written twice.
    expect(await takePiece(ask, film.subarray(0, 40), sam)).toEqual({ at: 40, done: false });
    expect(await takePiece(ask, Buffer.alloc(0), sam)).toEqual({ at: 40, done: false });
    expect(await takePiece({ ...ask, at: 40 }, film.subarray(40), sam)).toEqual({ at: 100, done: true });
    expect(readFileSync(path.join(yard.disk, "The Paper Boat (2026)", "The Paper Boat (2026).mp4"))).toEqual(film);
    await vi.waitFor(() => expect(jellyfin().state.refreshed).toBe(1));
    // Once more, and another one with the same name.
    expect(await takePiece(ask, Buffer.alloc(0), sam)).toEqual({ at: 100, done: true });
    await expect(send("The Paper Boat (2026).mp4", Buffer.from("other"))).rejects.toThrow("There is another film called The Paper Boat (2026).mp4 already");
    expect(listActivity({ limit: 20 }).filter(({ title }) => title === "Added the film The Paper Boat (2026).mp4")).toHaveLength(1);
  });

  it("puts each film into a folder of its own, wherever its name wants to go", () => {
    expect(placeFor("../../etc/The Boat.mkv")).toEqual({ folder: "The Boat", file: "The Boat.mkv" });
    expect(placeFor("C:\\films\\..hidden: a?.mp4")).toEqual({ folder: "hidden a", file: "hidden a .mp4" });
    expect(placeFor("The Boat (2020).en.srt")).toEqual({ folder: "The Boat (2020)", file: "The Boat (2020).en.srt" });
    for (const name of ["setup.exe", ".mp4", "", "film.mp4.sh"]) expect(() => placeFor(name), name).toThrow("isn't a film");
    expect(() => placeFor(`${"ä".repeat(120)}.mp4`)).toThrow("too long");
  });

  it("leaves one GiB free after a film, regardless of the test machine's disk", async () => {
    const gib = 1024 ** 3;
    const query = () => send("Huge.mkv", Buffer.alloc(0), 0, 400 * gib);
    yard.filmFreeBytes = 399 * gib;
    await expect(query()).rejects.toThrow("This film needs 400.0 GB of disk space, and only 399.0 GB are free.");
    yard.filmFreeBytes = 401 * gib - 1;
    await expect(query()).rejects.toThrow("This film needs 400.0 GB of disk space");
    yard.filmFreeBytes = 401 * gib;
    await expect(query()).resolves.toEqual({ at: 0, done: false });
    expect(readdirSync(path.join(yard.disk, ".coming"))).toEqual([]);
  });

  it("forgets what was given up long ago", async () => {
    await send("Old.mkv", Buffer.from("old"), 0, 100);
    const [old] = readdirSync(path.join(yard.disk, ".coming"));
    const before = (Date.now() - 3 * 24 * 3600_000) / 1000;
    utimesSync(path.join(yard.disk, ".coming", old), before, before);
    await send("New.mkv", Buffer.alloc(0), 0, 100);
    expect(readdirSync(path.join(yard.disk, ".coming"))).toEqual([]);
    await expect(send("New.mkv", Buffer.from("more than it said"), 0, 3)).rejects.toThrow("changed while it was on its way");
  });

  it("can be read by Jellyfin, and doesn't stand in the way when it is taken off", async () => {
    await send("Boat.mp4", Buffer.from("film"));
    expect(statSync(path.join(yard.disk, "Boat", "Boat.mp4")).mode & 0o444).toBe(0o444);
    expect(yard.boxes.map(({ name }) => name)).toEqual(["switchyard-kit-upload"]);
    await end(removeParts(["films"], { data: true }, sam));
    expect(yard.boxes).toEqual([]);
    await expect(send("Boat.mp4", Buffer.from("film"))).rejects.toThrow("Set them up under Kits first");
  });
});
