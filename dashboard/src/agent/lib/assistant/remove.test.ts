import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

interface Box { image: string; volumes: string[]; networks: string[]; running: boolean; ours: boolean }
/** A pretend Docker. Like the real one it refuses to remove what something else still uses. */
const world = vi.hoisted(() => ({
  boxes: new Map<string, unknown>(), volumes: new Set<string>(), networks: new Set<string>(),
  /** Name → which one it is. One image can have two names. */
  images: new Map<string, string>(),
  /** What was done with it, in this order. */
  did: [] as string[],
  /** This goes wrong once. */
  broken: "",
  busy: false,
}));
const boxes = world.boxes as Map<string, Box>;

vi.mock("dockerode", () => {
  const no = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
  const all = () => [...world.boxes.values()] as Box[];
  const does = (what: string) => {
    if (world.broken === what) { world.broken = ""; throw no(500, "the disk doesn't answer"); }
    world.did.push(what);
  };
  const labels = { "switchyard.managed": "true" };
  return { default: class {
    getContainer = (name: string) => {
      const box = () => { const found = world.boxes.get(name) as Box | undefined; if (!found) throw no(404, "no such container"); return found; };
      return {
        inspect: async () => ({ Id: name, RestartCount: 0, State: { Running: box().running, StartedAt: "2026-12-26T08:00:00Z" }, Config: { Image: box().image, Labels: box().ours ? labels : {} } }),
        stop: async () => { does(`stop ${name}`); box().running = false; },
        remove: async () => { box(); does(`remove ${name}`); world.boxes.delete(name); },
      };
    };
    getVolume = (name: string) => ({
      inspect: async () => { if (!world.volumes.has(name)) throw no(404, "no such volume"); return { Name: name }; },
      remove: async () => {
        if (all().some(({ volumes }) => volumes.includes(name))) throw no(409, "volume is in use");
        does(`remove volume ${name}`);
        world.volumes.delete(name);
      },
    });
    getNetwork = (name: string) => ({
      inspect: async () => { if (!world.networks.has(name)) throw no(404, "no such network"); return { Id: name, Name: name, Internal: true, Labels: labels }; },
      remove: async () => {
        if (all().some(({ networks }) => networks.includes(name))) throw no(403, "network has active endpoints");
        does(`remove network ${name}`);
        world.networks.delete(name);
      },
    });
    getImage = (name: string) => {
      const id = () => { const found = world.images.get(name) ?? [...world.images.values()].find((one) => one === name); if (!found) throw no(404, "no such image"); return found; };
      return {
        inspect: async () => { const mine = id(); return { Id: mine, RepoTags: [...world.images].flatMap(([one, which]) => (which === mine && !one.includes("@") ? [one] : [])) }; },
        remove: async () => {
          const mine = id();
          if (all().some(({ image }) => image === name)) throw no(409, "image is being used");
          does(`remove image ${name}`);
          // Asked for by its checksum, it goes with all its names.
          for (const [one, which] of [...world.images]) if (one === name || (which === mine && name.includes("@"))) world.images.delete(one);
        },
      };
    };
  } };
});
vi.mock("../containers", async (original) => ({
  ...(await original<typeof import("../containers")>()),
  ensureCoreNetwork: async () => {},
  ensureNetwork: async (name: string) => { world.networks.add(name); },
  // The big one never gets here: whoever waits for it has to be able to stop.
  ensureImage: async (image: string, _note: unknown, signal?: AbortSignal) => {
    if (world.images.has(image)) return;
    world.did.push("fetch");
    await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
  },
  ensureBox: async ({ name, image }: { name: string; image: string }) => {
    world.did.push(`start ${name}`);
    world.boxes.set(name, { image, volumes: [], networks: [], running: true, ours: true } satisfies Box);
  },
  putFiles: async () => {},
  runInBox: async (name: string, words: string[]) => {
    if (!boxes.get(name)?.running) throw new Error(`${name} isn't there.`);
    // Without what is around every command of a helper.
    world.did.push(`in ${name}: ${words.slice(words.findIndex((word, i) => i > 4 && !/^\w+=|^env$/.test(word))).join(" ")}`);
    return { code: 0, out: "", err: "", bytes: Buffer.alloc(0) };
  },
}));
vi.mock("../gateway/tools", () => ({}));
vi.mock("../models/brain", async (original) => {
  const brain = { label: "Test brain", local: true, model: "test", strength: "strong" };
  return { ...await original<typeof import("../models/brain")>(), activeBrain: async () => brain, chosenBrain: () => brain };
});
vi.mock("../backup/work", () => ({ isBusy: () => world.busy }));

import { actAs } from "../core/actor";
import { listActivity, recordActivity } from "../core/activity";
import { askOwner, listApprovals } from "../core/approvals";
import { all, closeDb, one, run } from "../core/db";
import { jobEnd, runningJob, startJob } from "../core/jobs";
import { subscribe } from "../core/live";
import { changeSettings, DEFAULT_SETTINGS, getSettings } from "../core/settings";
import type { LiveEvent } from "../core/types";
import { putSecret } from "../core/vault";
import { addedFile, addFile } from "./added";
import { changeAssistant } from "./change";
import { listMessages } from "./conversations";
import { ask, onEvent, terminalLines } from "./engine";
import { assistantInfo } from "./info";
import { removeAssistant, whatIsThere } from "./remove";
import { CODER_PROXY_VOLUME, DATA_VOLUME, HELPER_VOLUME, HOME_VOLUME } from "./runtime";
import { addSchedule } from "./schedules";

const IMAGE = "nousresearch/hermes-agent@sha256:ddd4943cdf27b97202d3d045490bc4413cddfffd7d91ba7b04f06964b977ec6f";
const sam = { kind: "owner", name: "Sam" } as const;
const box = (image: string, more: Partial<Box> = {}): Box => ({ image, volumes: [], networks: [], running: true, ours: true, ...more });
const count = (table: string) => one<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
const remove = async () => { const { id } = actAs(sam, removeAssistant); return (await jobEnd(id))!; };
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A pretend line to its engine. */
const link = {
  connected: true, sent: [] as string[], ended: 0,
  watching: () => true, watch: async () => {}, create: async () => "s1",
  send: async (_session: string, _text: string, id: string) => { link.sent.push(id); return { admission_id: "a" }; },
  quiet: async () => { link.ended += 1; }, call: async () => {}, close: () => { link.connected = false; },
};
const g = globalThis as unknown as { __switchyardAssistant: Record<string, unknown>; __switchyardEngine: { talks: Map<string, unknown> } };

let data = "";
let heard: LiveEvent[] = [];
let off = () => {};
beforeEach(() => {
  data = mkdtempSync(path.join(tmpdir(), "switchyard-remove-"));
  vi.stubEnv("SWITCHYARD_DATA_DIR", data);
  vi.stubEnv("SWITCHYARD_DB", path.join(data, "switchyard.db"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "a secret of the tests");
  closeDb();
  Object.assign(world, { did: [], broken: "", busy: false });
  boxes.clear();
  for (const [name, one] of Object.entries({
    "switchyard-assistant": box(IMAGE, { volumes: [DATA_VOLUME, HOME_VOLUME, HELPER_VOLUME], networks: ["switchyard-assistant"] }),
    "switchyard-door": box("node:22-alpine", { volumes: [HOME_VOLUME, CODER_PROXY_VOLUME], networks: ["switchyard-core", "switchyard-assistant"] }),
    "switchyard-folders": box("node:22-alpine"),
    "switchyard-voice": box("speaches"), "shop-x1": box("shop", { volumes: ["shop-data"], ours: false }),
  })) boxes.set(name, one);
  world.volumes = new Set([DATA_VOLUME, HOME_VOLUME, HELPER_VOLUME, CODER_PROXY_VOLUME, "switchyard-models", "shop-data"]);
  world.networks = new Set(["switchyard-assistant", "switchyard-core"]);
  world.images = new Map([[IMAGE, "hermes"], ["node:22-alpine", "node"], ["shop", "shop"]]);
  Object.assign(link, { connected: true, sent: [], ended: 0 });
  Object.assign(g.__switchyardAssistant, { link, bringing: null, tools: null, problem: null });
  g.__switchyardEngine.talks.clear();
  changeSettings("assistant", {
    on: true, name: "Juno", ownerName: "Sam", care: "final", internet: true, timezone: "Europe/Berlin", coders: ["claude"], greeted: true,
    folders: [{ name: "Documents", path: "/home/sam/Documents", write: true, uid: 1000, gid: 1000 }],
  });
  heard = [];
  off = subscribe((event) => heard.push(structuredClone(event)));
});
afterEach(() => {
  off();
  clearInterval(g.__switchyardAssistant.loop as NodeJS.Timeout | undefined);
  closeDb();
  vi.unstubAllEnvs();
  rmSync(data, { recursive: true, force: true });
});

describe("removing the assistant", () => {
  it("takes away its computer, its memory and what was said, and leaves everything else", async () => {
    changeSettings("memory", { enabled: true, memories: [{ id: "note", kind: "notes", text: "Private" }] });
    await ask({ conversationId: null, text: "Our bread recipe is a secret", source: "chat" });
    addSchedule({ title: "Morning", prompt: "Say hello", rule: { every: "day", at: "08:00" } });
    run("INSERT INTO web_visits (at, host, port, allowed) VALUES (1, 'example.test', 443, 0)");
    run("INSERT INTO coder_jobs (id, coder, folder, started_at, finished_at) VALUES ('j', 'claude', 'recipes', 1, 2)");
    run("INSERT INTO incidents (id, kind, fingerprint, state, title, opened_at, updated_at, conversation_id) VALUES ('t', 'crash', 'crash:shop', 'looking', 'shop keeps stopping', 1, 1, 'talk')");
    for (const name of ["assistant.door", "assistant.session", "brain.openai"]) putSecret(name, "a very secret value");
    for (const kind of ["assistant", "agent"] as const) askOwner({ actor: { kind, name: kind }, tool: "delete_app", input: {}, plan: { title: "Delete shop", lines: [], risk: "danger" } });
    recordActivity({ actor: { kind: "assistant", name: "Juno" }, action: "assistant.deploy", title: "Put shop online", result: "done" });
    changeSettings("brain", { id: "openai", model: "gpt" });
    await addFile("bill.pdf", Buffer.from("42 dollars"));

    expect(await remove()).toMatchObject({ kind: "assistant", state: "done", note: "Juno is gone" });

    expect([...boxes.keys()]).toEqual(["switchyard-voice", "shop-x1"]);
    expect([...world.volumes]).toEqual(["switchyard-models", "shop-data"]);
    expect([...world.networks]).toEqual(["switchyard-core"]);
    expect([...world.images.keys()]).toEqual(["node:22-alpine", "shop"]);
    expect(["conversations", "messages", "schedules", "web_visits", "coder_jobs"].map(count)).toEqual([0, 0, 0, 0, 0]);
    expect(listApprovals().map(({ actor }) => actor.kind)).toEqual(["agent"]);
    expect(all("SELECT name FROM secrets")).toEqual([{ name: "brain.openai" }]);
    expect(one("SELECT state, conversation_id AS talk FROM incidents")).toEqual({ state: "open", talk: null });
    expect(await addedFile("bill.pdf")).toBeNull();
    expect(getSettings("brain")).toMatchObject({ id: "openai", model: "gpt" });
    // As on the first day. Only the clock stays, because the copies are made by it.
    expect(getSettings("assistant")).toEqual({ ...DEFAULT_SETTINGS.assistant, timezone: "Europe/Berlin" });
    expect(getSettings("memory")).toEqual(DEFAULT_SETTINGS.memory);
    expect(assistantInfo().isNew).toBe(true);
    expect(listActivity({ limit: 9 }).map(({ actor, title, result }) => `${actor.name}: ${title} (${result})`)).toEqual([
      "Sam: Removed Juno, with its memory, its files and its conversations (done)", "Juno: Put shop online (done)",
    ]);
  });

  it("doesn't leave what was said in the file of the notebook either", async () => {
    const { id } = await ask({ conversationId: null, text: "Our bread recipe is a secret", source: "chat" });
    // An answer is written over again and again while it grows, and what was there before stays in the gaps of the file.
    for (let words = 1; words < 60; words++) run("UPDATE messages SET content = ? WHERE conversation_id = ? AND role = 'assistant'", "Our bread recipe ".repeat(words * 40), id);
    const written = () => readdirSync(data).filter((name) => name.startsWith("switchyard.db")).some((name) => readFileSync(path.join(data, name)).includes("bread recipe"));
    expect(written()).toBe(true);
    await remove();
    expect(written()).toBe(false);
  });

  it("stops first what it is doing", async () => {
    const { id } = await ask({ conversationId: null, text: "Tidy up", source: "chat" });
    await settled();
    onEvent({ type: "message.start", session_id: "s1", payload: { user_submission_id: link.sent[0] }, admission_id: "a", execution_generation: 1 });
    onEvent({ type: "tool.start", session_id: "s1", payload: { tool_id: "t", name: "terminal", args: { command: "ls" } }, execution_generation: 1 });
    askOwner({ actor: { kind: "assistant", name: "Juno", conversationId: id }, tool: "delete_app", input: {}, plan: { title: "Delete shop", lines: [], risk: "danger" } });
    startJob({ kind: "coding", subject: "claude", title: "Claude Code is working on recipes" }, ({ signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => setTimeout(() => { world.did.push("its helper has stopped"); resolve(); }, 20));
    }));
    await remove();
    expect(world.did).toEqual([
      "its helper has stopped", "in switchyard-assistant: claude auth logout", "remove switchyard-folders",
      "remove switchyard-assistant", "remove switchyard-door", `remove volume ${DATA_VOLUME}`, `remove volume ${HELPER_VOLUME}`, `remove volume ${HOME_VOLUME}`, `remove volume ${CODER_PROXY_VOLUME}`,
      "remove network switchyard-assistant", `remove image ${IMAGE}`,
    ]);
    const last = heard.findLast((event) => event.type === "message");
    expect(last).toMatchObject({ message: { conversationId: id, status: "stopped" } });
    expect(heard.findLast((event) => event.type === "approval")).toMatchObject({ approval: { status: "expired" } });
    // A page can't do anything with a conversation that isn't there.
    expect(heard.filter((event) => event.type === "conversation").every(({ conversation }) => conversation !== null)).toBe(true);
    expect([runningJob("coding"), listMessages(id), terminalLines(), assistantInfo().presence, link.ended, link.connected]).toEqual([null, [], [], "off", 1, false]);
  });

  it("also gives up what was only just being fetched", async () => {
    boxes.clear();
    world.images.delete(IMAGE);
    Object.assign(g.__switchyardAssistant, { link: null });
    changeSettings("assistant", { on: false });
    await changeAssistant({ on: true });
    await vi.waitFor(() => expect(world.did.at(-1)).toBe("fetch"));
    expect(await remove()).toMatchObject({ state: "done" });
    expect(g.__switchyardAssistant).toMatchObject({ bringing: null, link: null, problem: null });
    expect(world.did).toEqual(["start switchyard-door", expect.stringContaining("in switchyard-door"), "fetch", "remove switchyard-door", `remove volume ${DATA_VOLUME}`, `remove volume ${HELPER_VOLUME}`, `remove volume ${HOME_VOLUME}`, `remove volume ${CODER_PROXY_VOLUME}`, "remove network switchyard-assistant"]);
  });

  it("leaves its programs where something else uses them, and says so", async () => {
    boxes.set("another", box(IMAGE, { ours: false }));
    expect(await remove()).toMatchObject({ state: "done", note: "Juno is gone. Its programs are still on this computer, because something else uses them" });
    expect(world.images.has(IMAGE)).toBe(true);
    // The same ones under another name.
    boxes.delete("another");
    world.images.set("nousresearch/hermes-agent:stable", "hermes");
    changeSettings("assistant", { on: true, name: "Juno" });
    expect((await remove()).note).toContain("something else uses them");
    expect(world.images.has("nousresearch/hermes-agent:stable")).toBe(true);
  });

  it("takes what an attempt left behind that was cut off", async () => {
    boxes.set("switchyard-assistant-old", box("nousresearch/hermes-agent:older", { volumes: [DATA_VOLUME], running: false }));
    expect(await remove()).toMatchObject({ state: "done" });
    expect(world.volumes.has(DATA_VOLUME)).toBe(false);
  });

  it("can be done again when something went wrong, and keeps its name until then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.broken = `remove volume ${DATA_VOLUME}`;
    expect(await remove()).toMatchObject({ state: "failed", title: "Removing Juno" });
    expect(getSettings("assistant")).toMatchObject({ on: false, name: "Juno", greeted: true });
    expect(listActivity({ limit: 1 })[0]).toMatchObject({ result: "failed" });
    expect(await remove()).toMatchObject({ state: "done", note: "Juno is gone" });
    expect(assistantInfo().isNew).toBe(true);
  });

  it("waits until nobody works on the copies, because it is in them", async () => {
    world.busy = true;
    expect(removeAssistant).toThrow(/copies/);
    expect([getSettings("assistant").on, boxes.has("switchyard-assistant")]).toEqual([true, true]);
  });

  it("isn't disturbed: nobody switches it on again in the middle", async () => {
    const { id } = actAs(sam, removeAssistant);
    await expect(changeAssistant({ on: true })).rejects.toThrow("Juno is being removed right now");
    await jobEnd(id);
    await changeAssistant({ name: "Friday" });
    expect(getSettings("assistant").on).toBe(false);
  });
});

describe("what the owner is told before", () => {
  it("whether there is anything of it, and whether copies still know it", async () => {
    expect(await whatIsThere()).toEqual({ there: true, copies: null });
    const copy = (id: string, owner: string, reason = "night") => run(
      "INSERT INTO backups (id, started_at, finished_at, status, reason, folder, bytes, parts) VALUES (?, 1, 2, 'done', ?, ?, 3, ?)", id, reason, id,
      JSON.stringify({ only: [], apps: [], parts: [{ kind: "volume", owner, name: "v", bytes: 3, info: "" }] }),
    );
    copy("a", "shop-x1");
    expect((await whatIsThere()).copies).toBeNull();
    copy("b", "switchyard-assistant");
    changeSettings("backup", { on: true, keep: 5 });
    expect((await whatIsThere()).copies).toEqual({ keep: 5, nightly: true, before: false });
    copy("c", "switchyard-assistant", "before");
    await remove();
    expect(await whatIsThere()).toEqual({ there: false, copies: { keep: 5, nightly: true, before: true } });
    // Somebody switched it off before it had said a word.
    boxes.set("switchyard-door", box("node:22-alpine", { running: false }));
    expect((await whatIsThere()).there).toBe(true);
  });
});

describe("putting it to sleep", () => {
  it("stops what it is doing, so that nothing looks as if it went on", async () => {
    const { id } = await ask({ conversationId: null, text: "Tidy up", source: "chat" });
    await settled();
    await changeAssistant({ on: false });
    expect(listMessages(id).map(({ role, status }) => `${role} ${status}`)).toEqual(["owner done", "assistant stopped"]);
    expect([boxes.get("switchyard-assistant")!.running, boxes.get("switchyard-door")!.running]).toEqual([false, false]);
    expect(world.volumes.has(DATA_VOLUME)).toBe(true);
  });

  it("doesn't take it away when it is switched on again at once", async () => {
    await ask({ conversationId: null, text: "Tidy up", source: "chat" });
    await settled();
    let end = () => {};
    vi.spyOn(link, "quiet").mockImplementationOnce(() => new Promise((resolve) => { end = resolve; }));
    const off = changeAssistant({ on: false });
    await settled();
    await changeAssistant({ on: true });
    end();
    await off;
    await settled();
    expect([world.did.filter((what) => what.startsWith("stop")), link.connected]).toEqual([[], true]);
    await changeAssistant({ on: false });
    expect(boxes.get("switchyard-assistant")!.running).toBe(false);
  });

  it("ends what was just being fetched, and nothing of it starts later", async () => {
    boxes.clear();
    world.images.delete(IMAGE);
    Object.assign(g.__switchyardAssistant, { link: null });
    changeSettings("assistant", { on: false });
    await changeAssistant({ on: true });
    await vi.waitFor(() => expect(world.did.at(-1)).toBe("fetch"));
    await changeAssistant({ on: false });
    world.images.set(IMAGE, "hermes");
    await settled();
    expect(world.did).not.toContain("start switchyard-assistant");
    expect(boxes.get("switchyard-door")!.running).toBe(false);
    expect(heard.findLast((event) => event.type === "presence")).toEqual({ type: "presence", presence: "off" });
  });
});
