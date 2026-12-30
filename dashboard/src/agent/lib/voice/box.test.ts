import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  settings: { on: true, voice: "Hadley", speak: "spoken" as string },
  running: false,
  image: true,
  oldDocker: false,
  free: 50,
  processor: "fpu avx2 fma f16c bmi2",
  /** What /health says once it runs. Null: it doesn't answer. */
  health: { hear: true, speak: true, problem: null } as { hear: boolean; speak: boolean; problem: string | null } | null,
  /** What was done with Docker, and what was asked over the network. */
  did: [] as string[],
  asked: [] as string[],
  jobs: [] as Promise<unknown>[],
  setup: null as AbortController | null,
}));
vi.mock("server-only", () => ({}));
vi.mock("node:fs", async (original) => ({ ...(await original<object>()), readFileSync: (path: string, how: "utf8") => (path === "/proc/cpuinfo" ? `processor: 0\nflags\t\t: ${world.processor}\n` : actualRead(path, how)) }));
vi.mock("node:fs/promises", () => ({ statfs: async () => ({ bavail: world.free, bsize: 1024 ** 3 }) }));
vi.mock("../core/settings", () => ({
  getSettings: () => world.settings,
  changeSettings: (_: string, change: object) => Object.assign(world.settings, change),
}));
vi.mock("../core/jobs", () => ({
  runningJob: () => world.setup ? { id: "setup" } : null,
  stopJob: () => world.setup?.abort(),
  jobEnd: () => world.jobs.at(-1)?.catch(() => {}),
  startJob: (_: unknown, work: (job: unknown) => Promise<unknown>) => {
    world.setup = new AbortController();
    const job = work({ signal: world.setup.signal, progress: () => {} }).finally(() => { world.setup = null; });
    job.catch(() => {});
    world.jobs.push(job);
    return {};
  },
}));
vi.mock("../containers", async () => {
  const { Refusal } = await import("../core/route");
  const does = (what: string, change: () => void = () => {}) => async () => { world.did.push(what); change(); };
  return {
    CORE_NETWORK: "switchyard-core",
    ownContainer: async () => ({ id: "self" }),
    ensureJoinedNetwork: async (name: string, { closed, who }: { closed: boolean; who: string }) => {
      world.did.push(`network ${name} ${closed ? "closed" : "open"}`);
      if (world.oldDocker) throw new Refusal(`${who} needs Docker 28 or newer.`);
    },
    hasImage: async () => world.image,
    ensureImage: vi.fn(does("download", () => { world.image = true; })),
    ensureBox: does("start", () => { world.running = true; }),
    stopBox: does("stop", () => { world.running = false; }),
    removeBox: does("remove", () => { world.running = false; }),
    addressOf: async () => "switchyard-voice:8880",
  };
});

const { readFileSync: actualRead } = await vi.importActual<typeof import("node:fs")>("node:fs");
import { ensureImage } from "../containers";
import { askVoice, refreshVoice, restVoice, switchVoiceOff, switchVoiceOn, voiceInfo } from "./box";
import { VOICES } from "./voices";

const never = new AbortController().signal;
const hear = () => askVoice("hear", "[]\n", never);
const say = () => askVoice("say", "{}", never);
const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.useRealTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Object.assign(world, {
    settings: { on: true, voice: "Hadley", speak: "spoken" }, running: false, image: true, oldDocker: false, free: 50, processor: "fpu avx2 fma f16c bmi2",
    health: { hear: true, speak: true, problem: null }, did: [], asked: [], jobs: [], setup: null,
  });
  delete (globalThis as Record<string, unknown>).__switchyardVoice;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    world.asked.push(url.slice(url.lastIndexOf("/")));
    if (!world.running || !world.health) throw new TypeError("fetch failed");
    if (url.endsWith("/health")) return Response.json(world.health);
    return url.endsWith("/hear") && !world.health.hear || url.endsWith("/say") && !world.health.speak ? new Response("{}", { status: 503 }) : Response.json({ text: "Hello." });
  });
});

describe("asleep and awake", () => {
  it("is woken by the first who needs it, once for all who wait, in a network without a way out", async () => {
    const answers = await Promise.all([hear(), hear(), say()]);
    expect(answers.map(({ ok }) => ok)).toEqual([true, true, true]);
    expect(world.did).toEqual(["network switchyard-voice closed", "start"]);
  });

  it("asks nobody else while it is awake", async () => {
    await say();
    Object.assign(world, { did: [], asked: [] });
    await say();
    await hear();
    expect(world.did).toEqual([]);
    expect(world.asked).toEqual(["/say", "/hear"]);
  });

  it("hears before it can speak", async () => {
    world.health = { hear: true, speak: false, problem: null };
    expect((await hear()).ok).toBe(true);
    const later = say();
    setTimeout(() => { world.health!.speak = true; }, 150);
    expect((await later).ok).toBe(true);
  });

  it("is looked for again when somebody stopped it", async () => {
    await say();
    world.running = false;
    expect((await say()).ok).toBe(true);
    expect(world.did.filter((what) => what === "start")).toHaveLength(2);
  });

  it("goes to sleep after ten quiet minutes, not earlier, and then nobody asks Docker any more", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await say();
    minutes(9);
    await restVoice();
    expect(world.running).toBe(true);
    minutes(2);
    await restVoice();
    await restVoice();
    expect(world.running).toBe(false);
    expect(world.did.filter((what) => what === "stop")).toHaveLength(1);
    expect((await hear()).ok).toBe(true);
  });

  it("is downloaded again when somebody cleaned it away while it slept", async () => {
    world.image = false;
    await expect(say()).rejects.toThrow("Voice has to be downloaded again. That takes a few minutes.");
    await world.jobs[0];
    expect((await say()).ok).toBe(true);
  });

  it("says when it doesn't start, and forgets that when it does", async () => {
    world.health = { hear: false, speak: false, problem: "ValueError: a damaged file" };
    await expect(hear()).rejects.toThrow("Voice didn't start.");
    expect(voiceInfo().state).toBe("problem");
    world.health = { hear: true, speak: true, problem: null };
    await hear();
    expect(voiceInfo().state).toBe("on");
  });

  it("doesn't call it an error when somebody interrupts", async () => {
    const stop = new AbortController();
    await hear();
    stop.abort();
    await expect(askVoice("say", "{}", stop.signal)).rejects.toMatchObject({ message: "Interrupted.", status: 499 });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([["hear", "Speech recognition failed."], ["say", "Speech synthesis failed."]] as const)(
    "identifies a failed %s request after one service restart", async (skill, message) => {
      const original = fetch;
      const attempts = vi.fn(async () => { throw new Error("private transport details"); });
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => url.endsWith("/health") ? original(url, init) : attempts());
      await expect(askVoice(skill, "{}", never)).rejects.toMatchObject({ message, status: 503 });
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenLastCalledWith("[voice]", message);
    },
  );

  it("ends a pending wake-up when an interrupted request no longer needs it", async () => {
    const stop = new AbortController();
    const checking = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal("fetch", (_: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((_, reject) => {
      checking.resolve(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const pending = askVoice("say", "{}", stop.signal);
    const signal = await checking.promise;
    stop.abort();
    expect(signal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ status: 499 });
    expect(voiceInfo().state).toBe("on");
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("on and off", () => {
  it.each([
    [Object.assign(new Error("unexpected"), { statusCode: 404 }), "missing from the registry"],
    [new Error("failed to resolve reference registry.example/voice:1: not found"), "missing from the registry"],
    [new Error("manifest unknown"), "missing from the registry"],
    [Object.assign(new Error("forbidden"), { statusCode: 403 }), "refused access"],
    [new Error("pull access denied for registry.example/voice"), "refused access"],
    [new Error("ETIMEDOUT"), "connection to the registry"],
  ] as const)("explains a failed pull (%s) and lets the owner retry after installing the image", async (failure, reason) => {
    world.settings.on = false;
    world.image = false;
    vi.mocked(ensureImage).mockRejectedValueOnce(failure);
    switchVoiceOn();
    await expect(world.jobs[0]).rejects.toThrow(reason);
    expect(voiceInfo().state).toBe("off");
    expect(world.did).not.toContain("start");
    world.image = true;
    switchVoiceOn();
    await world.jobs[1];
    expect(voiceInfo().state).toBe("on");
  });

  it("is switched on only when it works", async () => {
    Object.assign(world, { settings: { on: false, voice: "Hadley", speak: "spoken" }, image: false });
    await expect(say()).rejects.toThrow("Voice is switched off.");
    expect(voiceInfo().state).toBe("off");
    switchVoiceOn();
    await world.jobs[0];
    expect(world.did).toEqual(["network switchyard-voice closed", "download", "network switchyard-voice closed", "start"]);
    expect(voiceInfo()).toEqual({ state: "on", canSpeak: true, speak: "spoken", voice: "Hadley" });
  });

  it("leaves nothing behind when it doesn't work", async () => {
    world.settings.on = false;
    world.health = { hear: false, speak: false, problem: "ValueError: a damaged file" };
    switchVoiceOn();
    await expect(world.jobs[0]).rejects.toThrow("Voice didn't start.");
    expect(world.did.at(-1)).toBe("remove");
    expect(world.settings.on).toBe(false);
  });

  it("doesn't fill the disk", async () => {
    Object.assign(world, { image: false, free: 1.5 });
    switchVoiceOn();
    await expect(world.jobs[0]).rejects.toThrow("Only 1.5 GB of disk space are free. The voice needs 1 GB, and some has to stay free. Make room first.");
    expect(world.did).not.toContain("download");
  });

  it("downloads nothing for a Docker that can't close it off", async () => {
    Object.assign(world, { image: false, oldDocker: true });
    switchVoiceOn();
    await expect(world.jobs[0]).rejects.toThrow("Voice needs Docker 28 or newer.");
    expect(world.did).toEqual(["network switchyard-voice closed"]);
  });

  it("stops at once when it is switched off", async () => {
    await say();
    await switchVoiceOff();
    expect(world.running).toBe(false);
    await expect(hear()).rejects.toThrow("Voice is switched off.");
  });

  it("cancels before starting a download when switched off during the network check", async () => {
    Object.assign(world, { image: false });
    switchVoiceOn();
    await switchVoiceOff();
    expect(world.did).toEqual(["network switchyard-voice closed", "remove"]);
    expect(voiceInfo().state).toBe("off");
  });

  it("interrupts a pending health check, removes the container once and can start again immediately", async () => {
    const checking = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal("fetch", vi.fn(fetch).mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
      const signal = init!.signal!;
      checking.resolve(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })));
    world.settings.on = false;
    switchVoiceOn();
    const signal = await checking.promise;
    const off = switchVoiceOff();
    expect(signal.aborted).toBe(true);
    await off;
    expect(world.running).toBe(false);
    expect(world.did.filter((what) => what === "remove")).toHaveLength(1);
    expect(voiceInfo().state).toBe("off");
    expect(console.error).not.toHaveBeenCalled();
    switchVoiceOn();
    await world.jobs[1];
    expect(voiceInfo().state).toBe("on");
  });

  it("only writes when the processor is too old to speak", async () => {
    // Only the Linux x64 runtime reads the CPU flags supplied by this fixture.
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" }, arch: { value: "x64" } }));
    Object.assign(world, { settings: { on: false, voice: "Hadley", speak: "spoken" }, processor: "fpu sse4_2 avx", health: { hear: true, speak: false, problem: "no avx2, fma, f16c, bmi2" } });
    switchVoiceOn();
    await world.jobs[0];
    expect(voiceInfo()).toMatchObject({ state: "on", canSpeak: false, speak: "never" });
    expect((await hear()).ok).toBe(true);
    await expect(say()).rejects.toThrow("too old to speak");
  });
});

describe("after an update", () => {
  it("gets a new one only if it is needed", async () => {
    await refreshVoice();
    expect(world.jobs).toHaveLength(0);
    world.image = false;
    await refreshVoice();
    expect(world.jobs).toHaveLength(1);
  });

  it("offers the voices that are in its image", () => {
    const inside = actualRead(new URL("../../../../../voice/voices.jsonl", import.meta.url), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { name: string }).name);
    expect(VOICES.map(({ name }) => name).toSorted()).toEqual(inside.toSorted());
  });
});
