import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { runInBox } from "../containers";
import type { ActiveBrain } from "../models/types";

vi.mock("server-only", () => ({}));

type Options = NonNullable<Parameters<typeof runInBox>[2]>;
/** What was asked of the box, without what is around every command. */
interface Call { words: string[]; env: Record<string, string>; folder: string; options: Options; hosts: string[] }

/** A pretend box: programs that are there, and what they say. */
const box = vi.hoisted(() => ({
  sandboxProblem: "",
  users: new Set<string | undefined>(), calls: [] as unknown[], files: {} as Record<string, string>, versions: {} as Record<string, string>, accounts: {} as Record<string, string>, npm: 0, half: false, off: false, changes: "",
  works: null as unknown as (call: { words: string[] }, say: (line: object) => void, signal?: AbortSignal) => Promise<{ code: number; err?: string }>,
}));
const calls = box.calls as Call[];
let brain: Partial<ActiveBrain> | null = null;

const removeWorker = vi.hoisted(() => vi.fn<(name: string) => Promise<void>>().mockResolvedValue());
vi.mock("../containers", async (original) => ({
  ...(await original<typeof import("../containers")>()),
  removeDisposableBox: removeWorker,
  addressOf: async () => null,
  runInBox: async (_name: string, [shell, , , , folder, ...rest]: string[], options: Options = {}) => {
    if (box.off) throw new Error("no such container");
    box.users.add(options.user);
    const ran = (code: number, out = "", err = "") => ({ code, out, err, bytes: Buffer.from(out) });
    if (options.input) box.files[folder] = options.input.toString();
    if (shell !== "sh" || rest[0] !== "env") return ran(0, box.changes);
    const at = rest.findIndex((word, i) => i > 0 && !/^\w+=/.test(word));
    const words = rest.slice(at);
    const call: Call = { words, env: Object.fromEntries(rest.slice(1, at).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])), folder, options, hosts: openHosts() };
    calls.push(call);
    if (words[1] === "sandbox") return ran(box.sandboxProblem ? 1 : 0, "", box.sandboxProblem);
    if (words[1] === "app-server") {
      options.onInput?.((value) => {
        if (!value) return;
        const { id, method, params } = JSON.parse(value);
        const emit = (message: object) => options.onLine?.(JSON.stringify(message));
        if (method === "initialize") emit({ id, result: {} });
        if (method === "config/read") emit({ id, result: { config: {} } });
        if (method === "thread/start") emit({ id, result: { thread: { id: session }, sandbox: { type: "readOnly" }, model: params.model, modelProvider: params.modelProvider } });
        if (method === "turn/start") {
          emit({ method: "item/completed", params: { threadId: session, item: { type: "agentMessage", text: "Checked the folder." } } });
          emit({ method: "turn/completed", params: { threadId: session, turn: { status: "completed" } } });
        }
      });
      return ran(0);
    }
    if (words[0] === "npm") {
      if (box.npm) return ran(box.npm, "", "npm error network");
      const which = words.join(" ").includes("codex") ? "codex" : "claude";
      if (words[1] === "rm") delete box.versions[which]; else box.versions[which] = "1.2.3";
      return ran(0);
    }
    if (words[0] === "cat") {
      const version = box.versions[words[1].includes("codex") ? "codex" : "claude"];
      return version ? ran(0, JSON.stringify({ version })) : ran(1);
    }
    if (words[1] === "--version") return box.half ? ran(1, "", "Missing optional dependency") : ran(0, "1.2.3");
    if (words[1] === "auth" && words[2] === "status") return box.accounts.claude ? ran(0, JSON.stringify({ loggedIn: true, email: box.accounts.claude, subscriptionType: "max" })) : ran(1, JSON.stringify({ loggedIn: false }));
    if (words[1] === "login" && words[2] === "status") return box.accounts.codex ? ran(0, "", box.accounts.codex) : ran(1, "", "Not logged in");
    if (words[1] !== "-p" && words[1] !== "exec") return ran(0);
    const { code, err = "" } = await box.works(call, (line) => options.onLine?.(JSON.stringify(line)), options.signal);
    options.signal?.throwIfAborted();
    return ran(code, "", err);
  },
}));
const ended = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../core/end-programs", () => ({ endPrograms: ended }));
const shared = vi.hoisted(() => vi.fn(async () => {}));
const worker = vi.hoisted(() => vi.fn());
vi.mock("./coder-worker", async (original) => ({ ...(await original<typeof import("./coder-worker")>()), withCoderWorker: worker }));
vi.mock("./helper-home", async (original) => ({ ...(await original<typeof import("./helper-home")>()), shareWorkspace: shared }));
const refreshed = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./runtime", () => ({ connected: async () => {}, refreshTools: refreshed }));
vi.mock("./tokens", () => ({ tokenFor: (which: string) => `token-${which}` }));
vi.mock("../models/brain", () => ({ activeBrain: async () => brain }));
const told = vi.hoisted(() => vi.fn<typeof import("./engine").cameBack>(async () => {}));
vi.mock("./engine", () => ({ cameBack: told }));

const { codersInfo, fetchCoder, forgetJobs, removeCoder, coderShell, letWork, readyCoders, sayWhy, startCoders, thinksWith } = await import("./coders");
const { createConversation, deleteConversation } = await import("./conversations");
const { openHosts } = await import("./door");
const { closeDb, one, run } = await import("../core/db");
const { coderWorkerName } = await import("./coder-worker");
const { jobEnd, runningJob, stopJob } = await import("../core/jobs");
const { listActivity } = await import("../core/activity");
const { actAs } = await import("../core/actor");
const { changeSettings, getSettings } = await import("../core/settings");

const claudeIsThere = (account = "sam@example.test") => {
  box.versions.claude = "2.1.358";
  box.accounts.claude = account;
  changeSettings("assistant", { on: true, coders: ["claude"] });
};
const claude = async () => (await codersInfo()).coders.find(({ id }) => id === "claude")!;
const session = "92213e8a-04bd-4b74-b93a-54f1ad1d3fae";
const works = () => calls.filter(({ words }) => words[1] === "-p" || words[1] === "exec");

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  Object.assign(box, { versions: {}, accounts: {}, npm: 0, half: false, off: false, sandboxProblem: "", changes: "index.html\nserver.js\n" });
  box.works = async (_call, say) => {
    say({ type: "system", subtype: "init", session_id: session });
    say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/x/index.html" } }] } });
    say({ type: "result", is_error: false, result: "The page says hello." });
    return { code: 0 };
  };
  calls.length = 0;
  box.users.clear();
  brain = null;
  (globalThis as unknown as { __switchyardCoders: Map<string, unknown> }).__switchyardCoders.clear();
  changeSettings("assistant", { on: true });
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("getting one", () => {
  it("fetches it with the door open for the package shop alone, and then only for its maker", async () => {
    expect(await claude()).toMatchObject({ version: null, with: null, account: null });
    expect(openHosts()).toEqual([]);
    const { id } = fetchCoder("claude");
    expect(await jobEnd(id)).toMatchObject({ state: "done", kind: "coder", subject: "claude" });
    const npm = calls.find(({ words }) => words[0] === "npm")!;
    expect(npm.hosts).toEqual(["registry.npmjs.org"]);
    expect(npm.words).toEqual(expect.arrayContaining(["i", "-g", "--allow-scripts=@anthropic-ai/claude-code", "@anthropic-ai/claude-code@latest"]));
    expect(npm.env).toMatchObject({ NPM_CONFIG_PREFIX: "/home/helper/.local", HOME: "/home/helper", TMPDIR: "/home/helper/tmp" });
    expect(openHosts()).toEqual(["api.anthropic.com", "claude.ai", "platform.claude.com"]);
    expect(await claude()).toMatchObject({ version: "1.2.3", with: null });
  });

  it("is something that the assistant hears about at once, because the owner's brain may do for it", async () => {
    const there: string[][] = [];
    refreshed.mockImplementation(async () => { there.push(getSettings("assistant").coders); });
    await jobEnd(fetchCoder("claude").id);
    expect(there.at(-1)).toEqual(["claude"]);
    await removeCoder("claude");
    expect(there.at(-1)).toEqual([]);
    refreshed.mockImplementation(async () => {});
  });

  it("is written down with the owner's name", async () => {
    await actAs({ kind: "owner", name: "Sam" }, async () => { await jobEnd(fetchCoder("claude").id); });
    await actAs({ kind: "owner", name: "Sam" }, () => removeCoder("claude"));
    expect(listActivity({ limit: 5 }).map(({ actor, title }) => `${actor.name}: ${title}`)).toEqual(["Sam: Removed Claude Code, with its sign-in", "Sam: Got Claude Code 1.2.3"]);
  });

  it("fetches two at once without one of them throwing away what the other still needs", async () => {
    await Promise.all((["claude", "codex"] as const).map((id) => jobEnd(fetchCoder(id).id)));
    const caches = calls.filter(({ words }) => words[0] === "npm").map(({ env }) => env.NPM_CONFIG_CACHE);
    expect(new Set(caches).size).toBe(2);
    expect(calls.filter(({ words }) => words[0] === "rm").map(({ words }) => words.at(-1)).sort()).toEqual(caches.sort());
  });

  it("doesn't take half of one for the whole: npm says nothing when a part of it is missing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    box.half = true;
    expect(await jobEnd(fetchCoder("codex").id)).toMatchObject({ state: "failed", error: expect.stringContaining("couldn't be fetched") });
    const { id } = fetchCoder("codex");
    sayWhy(id, "Codex was about to fill the disk.");
    expect(await jobEnd(id)).toMatchObject({ state: "failed", error: "Codex was about to fill the disk." });
    expect(getSettings("assistant").coders).toEqual([]);
  });

  it("closes the door again and says so when it can't be fetched", async () => {
    box.npm = 1;
    const { id } = fetchCoder("codex");
    expect(await jobEnd(id)).toMatchObject({ state: "failed", error: expect.stringContaining("Codex couldn't be fetched") });
    expect(openHosts()).toEqual([]);
    expect(getSettings("assistant").coders).toEqual([]);
  });

  it("is refused in private mode, and one that is there rests", async () => {
    claudeIsThere();
    changeSettings("brain", { private: true });
    expect(() => fetchCoder("codex")).toThrow(/private/i);
    expect(openHosts()).toEqual([]);
    expect(await readyCoders()).toEqual([]);
    expect(await codersInfo()).toMatchObject({ private: true });
    await expect(coderShell("claude", true)).rejects.toThrow(/private/i);
    await expect(letWork({ id: "claude", folder: "demo", job: "x" })).rejects.toThrow(/private/i);
  });

  it("is signed out and gone after it was removed", async () => {
    claudeIsThere();
    await removeCoder("claude");
    expect(calls.map(({ words }) => words.slice(0, 3).join(" "))).toEqual(expect.arrayContaining(["claude auth logout", "npm rm -g"]));
    expect(openHosts()).toEqual([]);
    expect(await claude()).toMatchObject({ version: null });
  });

  it("gets it again when its files are gone, as after an update that gave it another home, and gives up when that fails", async () => {
    changeSettings("assistant", { coders: ["claude"] });
    expect(await claude()).toMatchObject({ version: null });
    await claude();
    await vi.waitFor(() => expect(listActivity({ limit: 5 }).map(({ actor, title }) => `${actor.name}: ${title}`)).toEqual(["Switchyard: Got Claude Code 1.2.3"]));
    expect(await claude()).toMatchObject({ version: "1.2.3" });
    expect(getSettings("assistant").coders).toEqual(["claude"]);

    box.versions = {};
    box.npm = 1;
    await claude();
    await vi.waitFor(() => expect(getSettings("assistant").coders).toEqual([]));
  });

  it("doesn't fetch anything again in private mode, and doesn't forget it either", async () => {
    changeSettings("assistant", { coders: ["claude"] });
    changeSettings("brain", { private: true });
    await claude();
    expect(calls.filter(({ words }) => words[0] === "npm")).toEqual([]);
    expect(getSettings("assistant").coders).toEqual(["claude"]);
  });
});

describe("somebody signs in", () => {
  it("names the kind of sign-in Codex has, and never a part of a key", async () => {
    box.versions.codex = "1.2.3";
    changeSettings("assistant", { coders: ["codex"] });
    for (const [said, shown] of [
      ["Logged in using ChatGPT", "ChatGPT"],
      ["Logged in using an API key - sk-abcde***vwxyz", "an API key"],
      ["API key configured - sk-abcde***vwxyz\nAuthentication is checked when you send a request.", "an API key"],
    ]) {
      box.accounts.codex = said;
      expect((await codersInfo()).coders.find(({ id }) => id === "codex")?.account).toBe(shown);
    }
  });

  it("is noticed within a minute, wherever it was done, and a sign-in isn't asked for again and again", async () => {
    claudeIsThere("");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await readyCoders()).toEqual([]);
      const asked = calls.length;
      box.accounts.claude = "sam@example.test";
      expect(await readyCoders()).toEqual([]);
      expect(calls).toHaveLength(asked);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await readyCoders()).toEqual(["claude"]);
      vi.setSystemTime(Date.now() + 3_600_000);
      const known = calls.length;
      expect(await readyCoders()).toEqual(["claude"]);
      expect(calls).toHaveLength(known);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the assistant at once that it can hand work over now, and when it no longer can", async () => {
    claudeIsThere("");
    await codersInfo();
    refreshed.mockClear();
    box.accounts.claude = "sam@example.test";
    await codersInfo();
    expect(refreshed).toHaveBeenCalledTimes(1);
    await codersInfo();
    expect(refreshed).toHaveBeenCalledTimes(1);

    // Signed out in a terminal, for example.
    await coderShell("claude", true);
    box.accounts.claude = "";
    await codersInfo();
    expect(refreshed).toHaveBeenCalledTimes(2);
  });

  it("doesn't take the other tools away when the computer is off", async () => {
    changeSettings("assistant", { coders: ["claude"] });
    box.off = true;
    expect(await readyCoders()).toEqual([]);
    expect(getSettings("assistant").coders).toEqual(["claude"]);
    expect(await claude()).toMatchObject({ asleep: true });
    box.off = false;
    expect(await claude()).toMatchObject({ version: null });
  });
});

describe("what it thinks with", () => {
  it("offers Codex for a custom model only with its declared Responses route, keeping credentials outside", async () => {
    box.versions.codex = "0.174.0";
    changeSettings("assistant", { coders: ["codex"] });
    brain = { id: "custom", speaks: "chat", model: "--literal-model", label: "Demo on your own server" };
    expect(await readyCoders()).toEqual([]);
    brain.responsesPath = `v1/custom/${"a".repeat(64)}`;
    expect(await readyCoders()).toEqual(["codex"]);
    expect(await thinksWith("codex")).toEqual({ line: "With Demo on your own server.", responsesPath: brain.responsesPath });
    box.works = async (_call, say) => { say({ type: "thread.started", thread_id: session }); return { code: 0 }; };
    const job = await letWork({ id: "codex", folder: "demo", job: "Build two pages." });
    expect(await job.report).toMatchObject({ state: "finished" });
    const [call] = works();
    expect(call.env.SWITCHYARD_KEY).toBe("token-helper");
    expect(call.words).toEqual(expect.arrayContaining(["--sandbox", "workspace-write", "--model=--literal-model"]));
    expect(call.words).not.toContain("--literal-model");
    expect(call.words).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    const profile = box.files["/home/helper/.codex/switchyard.config.toml"];
    expect(profile).toContain(`base_url = "http://switchyard-door:8080/${brain.responsesPath}"`);
    expect(profile).not.toContain("token-");
  });

  it("is the owner's own account", async () => {
    claudeIsThere();
    expect(await claude()).toMatchObject({ with: "account", account: "sam@example.test, max" });
    expect(await readyCoders()).toEqual(["claude"]);
  });

  it("is the brain they chose when it comes from its maker, through our door and without the key", async () => {
    claudeIsThere("");
    brain = { id: "anthropic", speaks: "anthropic", model: "claude-opus-5-6" };
    expect(await claude()).toMatchObject({ with: "brain", account: null });
    expect((await coderShell("claude", false)).env).toMatchObject({ ANTHROPIC_BASE_URL: "http://switchyard-door:8080/anthropic", ANTHROPIC_AUTH_TOKEN: "token-helper" });
    // Signing in with the owner's own account must not go through our door.
    expect((await coderShell("claude", true)).env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    brain = { id: "openai", speaks: "responses", model: "gpt-6" };
    expect(await claude()).toMatchObject({ with: null });
  });

  it("is the owner's ChatGPT plan or key at OpenAI for Codex, each on its own way", async () => {
    box.versions.codex = "0.160.0";
    changeSettings("assistant", { coders: ["codex"] });
    const PROFILE = "/home/helper/.codex/switchyard.config.toml";
    const way = async (speaks: string) => {
      box.files = {};
      brain = { id: "openai", speaks, model: "gpt-6" } as typeof brain;
      const { command, env } = await coderShell("codex", false);
      return { command: command.slice(4).join(" "), key: env?.SWITCHYARD_KEY, door: box.files[PROFILE]?.match(/^base_url = "(.+)"$/m)?.[1] };
    };
    expect(await way("codex")).toEqual({ command: "codex -p switchyard --model=gpt-6", key: "token-helper", door: "http://switchyard-door:8080/codex" });
    expect(await way("responses")).toMatchObject({ door: "http://switchyard-door:8080/v1" });
    expect(box.files[PROFILE]).toContain('model_provider = "switchyard"\n\n[model_providers.switchyard]\n');
    expect(box.files[PROFILE]).not.toContain("token-");
    expect(await way("chat")).toEqual({ command: "codex", key: undefined, door: undefined });

    // The same for a job, and when it goes on with one.
    box.files = {};
    box.works = async (_call, say) => { say({ type: "thread.started", thread_id: session }); say({ type: "item.completed", item: { type: "agent_message", text: "Hello." } }); return { code: 0 }; };
    brain = { id: "openai", speaks: "codex", model: "gpt-6" };
    for (const again of ["", "resume "]) {
      expect(await (await letWork({ id: "codex", folder: "demo", job: "Say hello." })).report).toMatchObject({ state: "finished", said: "Hello." });
      expect(works().at(-1)!.words.join(" ")).toMatch(new RegExp(`^codex exec -p switchyard --model=gpt-6 --sandbox workspace-write --disable apps ${again}--json `));
    }
    expect(box.files[PROFILE]).toContain('base_url = "http://switchyard-door:8080/codex"');
  });

  it("is asked for in its own sign-in, in a terminal", async () => {
    claudeIsThere("");
    const { command, ...signIn } = await coderShell("claude", true);
    expect(signIn).toMatchObject({ container: "switchyard-assistant", user: "10001:10001", folder: "/home/helper", env: { HOME: "/home/helper" } });
    expect(command.slice(4)).toEqual(["claude", "auth", "login"]);
    expect(await coderShell("claude", false)).toMatchObject({ user: "10001:10001", folder: "/workspace", command: ["sh", "-c", expect.stringContaining("umask 002"), "sh", "claude"] });
    await expect(coderShell("codex", true)).rejects.toThrow("Codex isn't there");
  });
});

describe("a job", () => {
  it.each([true, false])("selects a worker with the approved internet setting (%s) before asking a model when the native shell cannot start", async (internet) => {
    box.versions.codex = "0.180.0";
    box.sandboxProblem = "error building bubblewrap command: Permission denied (os error 13)";
    brain = { id: "custom", speaks: "chat", model: "--literal-model", responsesPath: "v1/custom/" + "a".repeat(64) };
    changeSettings("assistant", { coders: ["codex"], internet });
    worker.mockImplementationOnce((_opts, work) => work({ folder: "/workspace/books", run: vi.fn() }));
    const { job, report } = await letWork({ id: "codex", folder: "books", job: "Inspect the folder." });
    expect(await report).toMatchObject({ state: "finished", said: "Checked the folder." });
    expect(worker).toHaveBeenCalledWith(expect.objectContaining({ jobId: job.id, folder: "books", internet }), expect.any(Function));
    expect(works()).toEqual([]);
    const call = calls.find(({ words }) => words[1] === "app-server")!;
    expect(call.folder).toBe("/home/helper");
    expect(call.env.SWITCHYARD_KEY).toBe("token-helper");
    expect(call.words.join(" ")).not.toMatch(/--literal-model|token-helper|Inspect the folder/);
    expect(call.words.join(" ")).toContain("http://switchyard-door:8080/v1/custom/");
  });

  it("fails a zero-exit Codex turn when the patch failed and no file changed, but permits recovery and read-only work", async () => {
    box.versions.codex = "0.174.0";
    box.accounts.codex = "Logged in using ChatGPT";
    changeSettings("assistant", { coders: ["codex"] });
    box.changes = "";
    box.works = async (_call, say) => {
      say({ type: "item.completed", item: { type: "file_change", changes: [{ path: "index.html" }], status: "failed" } });
      say({ type: "turn.completed" });
      return { code: 0 };
    };
    const work = async (folder: string) => (await letWork({ id: "codex", folder, job: "Check the files." })).report;
    expect(await work("failed")).toMatchObject({ state: "failed", files: [], problem: expect.stringContaining("couldn't apply") });
    expect(listActivity({ limit: 1 })[0].result).toBe("failed");
    box.changes = "index.html\n";
    expect(await work("fixed")).toMatchObject({ state: "finished", files: ["index.html"] });
    box.changes = "";
    box.works = async () => ({ code: 0 });
    expect(await work("read")).toMatchObject({ state: "finished", files: [] });
  });

  it("is done in its folder, with nothing but the job, and is written down", async () => {
    claudeIsThere();
    const { job, report } = await letWork({ id: "claude", folder: "demo", job: "Make a page that says hello.", conversationId: "conv_1" });
    expect(job).toMatchObject({ kind: "coding", subject: "claude", title: "Claude Code is working on demo", conversationId: "conv_1" });
    expect(await report).toMatchObject({ state: "finished", said: "The page says hello.", files: ["index.html", "server.js"] });
    const [{ words, folder, options }] = works();
    expect(folder).toBe("/workspace/demo");
    expect(words[2]).toContain("Make a page that says hello.");
    expect(words[2]).toContain("internet is closed");
    // The owner's mail and files at its maker have no business here.
    expect(words).toContain("--strict-mcp-config");
    expect(options.user).toBe("10001:10001");
    expect(listActivity({ limit: 5 })).toMatchObject([{ actor: { kind: "agent", name: "Friday's Claude Code" }, action: "coder.work", result: "done", title: expect.stringMatching(/^Worked on demo for /) }]);
    // Before it, so that it can change what the assistant has made, and the other way round after it.
    expect(shared).toHaveBeenCalledTimes(2);
    // What it left running would eat this computer's memory.
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ container: "switchyard-assistant", id: job.id }));
  });

  it("is the only thing that runs in the folder they share, where the assistant could have put something", async () => {
    claudeIsThere();
    await jobEnd((await letWork({ id: "claude", folder: "demo", job: "Use /opt/data/workspace/copies/prices.csv" })).job.id);
    expect(works()[0].words[2]).toMatch(/You work in the folder \/workspace\/demo [\s\S]*Use \/workspace\/copies\/prices\.csv$/);
    await jobEnd(fetchCoder("claude").id);
    await removeCoder("claude");
    expect(new Set(calls.filter((call) => !works().includes(call)).map(({ folder }) => folder))).toEqual(new Set(["/home/helper"]));
    // Never as the assistant, which could have left a program for it.
    expect([...box.users]).toEqual(["10001:10001"]);
  });

  it("goes on in the same folder with what it knows, and starts anew when that is gone", async () => {
    claudeIsThere();
    await (await letWork({ id: "claude", folder: "demo", job: "One" })).report;
    await (await letWork({ id: "claude", folder: "demo", job: "Two" })).report;
    await (await letWork({ id: "claude", folder: "other", job: "Three" })).report;
    expect(works().map(({ words }) => words[words.indexOf("--resume") + 1] === session)).toEqual([false, true, false]);
    const before = box.works;
    let times = 0;
    box.works = async (call, say) => {
      if (times++ === 0) { say({ type: "result", is_error: true, errors: [`No conversation found with session ID: ${session}`] }); return { code: 1 }; }
      return before(call, say);
    };
    expect(await (await letWork({ id: "claude", folder: "demo", job: "Four" })).report).toMatchObject({ state: "finished" });
    expect(works().at(-1)!.words).not.toContain("--resume");
  });

  it("is forgotten by the helper, too, when the conversation it came from is deleted", async () => {
    claudeIsThere();
    const talk = createConversation();
    const work = async (folder: string, conversationId?: string) => { await (await letWork({ id: "claude", folder, job: "x", conversationId })).report; };
    const goesOn = () => works().at(-1)!.words.includes("--resume");
    await work("letters", talk.id);
    await work("shop");
    calls.length = 0;
    await forgetJobs();
    expect(calls).toEqual([]);
    deleteConversation(talk.id);
    await forgetJobs();
    expect(calls.map(({ words }) => words).filter(([program, word]) => program === "claude" && word !== "auth")).toEqual([["claude", "purge", "--yes", "/workspace/letters"]]);
    calls.length = 0;
    await forgetJobs();
    expect(calls).toEqual([]);
    await work("letters");
    expect(goesOn()).toBe(false);
    await work("shop");
    expect(goesOn()).toBe(true);
  });

  it("is forgotten by Codex one by one, but not while it works", async () => {
    box.versions.codex = "0.160.0";
    box.accounts.codex = "Logged in using ChatGPT";
    changeSettings("assistant", { coders: ["codex"] });
    const talk = createConversation();
    const others = () => calls.map(({ words }) => words).filter(([program, word]) => program === "python3" || word === "delete");
    box.works = async (_call, say) => { say({ type: "thread.started", thread_id: session }); say({ type: "item.completed", item: { type: "agent_message", text: "Hello." } }); return { code: 0 }; };
    await (await letWork({ id: "codex", folder: "letters", job: "x", conversationId: talk.id })).report;
    deleteConversation(talk.id);
    box.works = (_call, _say, signal) => new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(signal!.reason)); });
    const { job } = await letWork({ id: "codex", folder: "shop", job: "A long one" });
    await vi.waitFor(() => expect(works()).toHaveLength(2));
    await forgetJobs();
    expect(others()).toEqual([]);
    stopJob(job.id);
    await jobEnd(job.id);
    await forgetJobs();
    // What it deletes stays in the gaps of its databases.
    expect(others()).toEqual([["codex", "delete", "--force", session], ["python3", "-c", expect.stringContaining("VACUUM")]]);
  });

  it("is ended when somebody stops it", async () => {
    claudeIsThere();
    box.works = (_call, say, signal) => new Promise((_, reject) => {
      say({ type: "system", subtype: "init", session_id: session });
      signal!.addEventListener("abort", () => reject(signal!.reason));
    });
    const { job, report } = await letWork({ id: "claude", folder: "demo", job: "A long one" });
    await expect(letWork({ id: "claude", folder: "other", job: "A second one" })).rejects.toThrow(/one job at a time/);
    await vi.waitFor(() => expect(works()).toHaveLength(1));
    stopJob(job.id);
    expect(await report).toMatchObject({ state: "stopped" });
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ id: job.id, signal: "TERM" }));
    expect(one("SELECT finished_at IS NOT NULL AS over, session FROM coder_jobs WHERE id = ?", job.id)).toEqual({ over: 1, session });
  });

  it("says in plain words why it failed, and that somebody has to sign in", async () => {
    claudeIsThere();
    box.works = async (_call, say) => { say({ type: "result", is_error: true, result: "Not logged in · Please run /login" }); return { code: 1 }; };
    expect(await (await letWork({ id: "claude", folder: "demo", job: "x" })).report).toMatchObject({ state: "failed", problem: expect.stringContaining("has to be signed in") });
    box.works = async (_call, say) => { say({ type: "result", is_error: true, result: "You've hit your limit · resets 3pm" }); return { code: 1 }; };
    expect(await (await letWork({ id: "claude", folder: "demo", job: "x" })).report).toMatchObject({ state: "failed", problem: expect.stringContaining("You've hit your limit · resets 3pm") });
    box.works = async () => ({ code: 137, err: "warming up\nError: out of memory\n" });
    expect(await (await letWork({ id: "claude", folder: "demo", job: "x" })).report).toMatchObject({ state: "failed", problem: expect.stringContaining("out of memory") });
    expect(listActivity({ limit: 1 })).toMatchObject([{ result: "failed" }]);
    // Somebody else ended it, and knows why.
    const why = "Claude Code was about to fill the disk.";
    box.works = async () => { sayWhy(runningJob("coding")!.id, why); return { code: 137 }; };
    expect(await (await letWork({ id: "claude", folder: "demo", job: "x" })).report).toMatchObject({ state: "failed", problem: why });
    expect(listActivity({ limit: 1 })).toMatchObject([{ title: "Couldn't finish demo", error: why }]);
  });

  it("only works in a folder of its own", async () => {
    claudeIsThere();
    for (const folder of ["", ".", "..", "../memories", "/etc", "a/../../b", ".claude", "/workspace/", "/opt/data/workspace/../x"]) await expect(letWork({ id: "claude", folder, job: "x" }), folder).rejects.toThrow(/folder/);
    expect(works()).toEqual([]);
    for (const folder of ["shop", "/opt/data/workspace/shop", "/workspace/shop/"]) await (await letWork({ id: "claude", folder, job: "x" })).report;
    expect(works().map(({ folder }) => folder)).toEqual(Array(3).fill("/workspace/shop"));
  });

  it("removes only the interrupted Codex worker on restart, before marking its job finished", async () => {
    const insert = (id: string, coder: string, finished: number | null) => run(
      "INSERT INTO coder_jobs (id, coder, folder, started_at, finished_at) VALUES (?, ?, 'demo', 1, ?)", id, coder, finished,
    );
    insert("interrupted", "codex", null);
    insert("previous", "codex", 2);
    insert("other", "claude", null);
    const unfinished = () => one("SELECT id FROM coder_jobs WHERE id = 'interrupted' AND finished_at IS NULL");
    removeWorker.mockRejectedValueOnce(new Error("Docker unavailable"));
    await expect(startCoders()).rejects.toThrow("Docker unavailable");
    expect(unfinished()).toBeTruthy();
    removeWorker.mockClear();
    removeWorker.mockImplementationOnce(async () => { expect(unfinished()).toBeTruthy(); });
    await startCoders();
    expect(unfinished()).toBeFalsy();
    await startCoders();
    expect(removeWorker.mock.calls).toEqual([[coderWorkerName("interrupted")]]);
  });

  it("is told about in its conversation when Switchyard was restarted in between", async () => {
    claudeIsThere();
    box.works = (_call, _say, signal) => new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(signal!.reason)); });
    const startedAt = Date.now();
    const { job } = await letWork({ id: "claude", folder: "demo", job: "A long one", conversationId: "conv_1" });
    const line = { actor: { name: "Friday's Claude Code" }, action: "coder.work", title: "Work on demo", result: "waiting" };
    expect(listActivity({ limit: 5 })).toMatchObject([line]);
    await startCoders();
    const [[conversationId, since, { event, text }]] = told.mock.calls;
    expect([conversationId, since >= startedAt && since <= Date.now()]).toEqual(["conv_1", true]);
    expect(event).toMatch(/restarted while Claude Code was working on demo/);
    expect(text).toMatch(/give_to_coder/);
    // It is ended together with all the others that the restart cut off.
    expect(listActivity({ limit: 5 })).toMatchObject([line]);
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ name: "SWITCHYARD_JOB", signal: "TERM" }));
    told.mockClear();
    await startCoders();
    expect(told).not.toHaveBeenCalled();
    stopJob(job.id);
  });
});
