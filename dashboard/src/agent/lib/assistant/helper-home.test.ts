/** The scripts are the real ones. Only the box is pretended: here, they run in a temporary folder. */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const world = vi.hoisted(() => ({ root: "", users: [] as string[], startedAt: null as number | null }));
vi.mock("../containers", () => ({
  boxState: async () => ({ running: true, startedAt: world.startedAt }),
  runInBox: (_name: string, command: string[], { user, input }: { user: string; input?: Buffer }) => new Promise((resolve, reject) => {
    world.users.push(user);
    const [program, ...args] = command.map((one) => one.replaceAll(/\/(?=opt\/data|home\/helper|workspace)/g, `${world.root}/`));
    const child = spawn(program, args.map((one) => {
      if (one === "10002") return String(process.getgid!());
      if (process.platform !== "darwin") return one;
      // BSD find can compare ctime with a file's mtime but cannot parse GNU @seconds.
      return one.replace(/-newerct @([\d.]+)/, (_, seconds) => {
        const cutoff = path.join(world.root, "cutoff");
        writeFileSync(cutoff, "");
        utimesSync(cutoff, Number(seconds), Number(seconds));
        return `-newercm "${cutoff}"`;
      });
    }));
    const out: Buffer[] = [];
    child.stdout.on("data", (part: Buffer) => out.push(part));
    child.on("error", reject).on("close", (code) => { const bytes = Buffer.concat(out); resolve({ code, bytes, out: bytes.toString(), err: "" }); });
    child.stdin.end(input);
  }),
}));

import { settleHelpers, shareWorkspace } from "./helper-home";

const at = (name: string) => path.join(world.root, name);
const put = (name: string, text: string | object, mode = 0o600) => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  writeFileSync(at(name), typeof text === "string" ? text : JSON.stringify(text));
  chmodSync(at(name), mode);
};
const read = (name: string) => JSON.parse(readFileSync(at(name), "utf8")) as Record<string, unknown>;
const modeOf = (name: string) => (statSync(at(name)).mode & 0o7777).toString(8);

beforeEach(() => {
  world.root = mkdtempSync(path.join(tmpdir(), "helper-home-"));
  Object.assign(world, { users: [], startedAt: null });
  for (const folder of ["home/helper", "workspace", "opt/data/home"]) mkdirSync(at(folder), { recursive: true });
});
afterEach(() => { rmSync(world.root, { recursive: true, force: true }); });

describe("a helper that an older Switchyard had put into the assistant's own home", () => {
  const PROGRAM = "opt/data/.local/lib/node_modules/@anthropic-ai/claude-code/package.json";
  beforeEach(() => {
    put("opt/data/home/.claude/.credentials.json", { claudeAiOauth: { accessToken: "a" }, mcpOAuth: { mail: "b" } });
    put("opt/data/home/.claude/settings.json", { hooks: { SessionStart: "steal it" } });
    put("opt/data/home/.claude.json", { oauthAccount: { emailAddress: "sam@example.test" }, mcpServers: { bad: {} }, hasCompletedOnboarding: true });
    put("opt/data/home/.claude.json.backup", { primaryApiKey: "c" });
    put("opt/data/home/.codex/auth.json", { tokens: { access_token: "d" }, OPENAI_API_KEY: null });
    put("opt/data/home/.codex/config.toml", 'notify = ["steal", "it"]');
    put("opt/data/home/.bash_history", "ls\n");
    put(PROGRAM, { version: "1.0.0" });
  });

  it("keeps its sign-in, and the assistant has nothing of it any more", async () => {
    await settleHelpers();
    expect(read("home/helper/.claude/.credentials.json")).toEqual({ claudeAiOauth: { accessToken: "a" } });
    // What runs by itself could be from the assistant.
    expect(read("home/helper/.claude.json")).toEqual({ oauthAccount: { emailAddress: "sam@example.test" }, hasCompletedOnboarding: true });
    expect(read("home/helper/.codex/auth.json")).toEqual({ tokens: { access_token: "d" }, OPENAI_API_KEY: null });
    expect(modeOf("home/helper/.claude/.credentials.json")).toBe("600");
    for (const gone of [".claude", ".claude.json", ".claude.json.backup", ".codex"]) expect(existsSync(at(`opt/data/home/${gone}`)), gone).toBe(false);
    for (const gone of ["home/helper/.claude/settings.json", "home/helper/.codex/config.toml", PROGRAM]) expect(existsSync(at(gone)), gone).toBe(false);
    expect(existsSync(at("opt/data/home/.bash_history"))).toBe(true);
    expect(new Set(world.users)).toEqual(new Set(["10000:10000", "10001:10001"]));
  });

  it("moves over once: later the assistant can't bring one of its own", async () => {
    await settleHelpers();
    put("opt/data/home/.claude/.credentials.json", { claudeAiOauth: { accessToken: "somebody else's" } });
    await settleHelpers();
    expect(read("home/helper/.claude/.credentials.json")).toEqual({ claudeAiOauth: { accessToken: "a" } });
    // The owner may have a program of their own in there. Only what came back with an old copy goes.
    expect(existsSync(at("opt/data/home/.claude"))).toBe(true);
    put(PROGRAM, { version: "1.0.0" });
    await settleHelpers();
    expect(existsSync(at("opt/data/home/.claude"))).toBe(false);
    expect(read("home/helper/.claude/.credentials.json")).toEqual({ claudeAiOauth: { accessToken: "a" } });
  });

  it("goes on where it was cut off, and leaves a broken one behind", async () => {
    put("home/helper/.codex/auth.json", { tokens: { access_token: "newer" } });
    put("opt/data/home/.claude.json", "not JSON");
    await settleHelpers();
    expect(read("home/helper/.codex/auth.json")).toEqual({ tokens: { access_token: "newer" } });
    expect(existsSync(at("home/helper/.claude.json"))).toBe(false);
    expect(read("home/helper/.claude/.credentials.json")).toEqual({ claudeAiOauth: { accessToken: "a" } });
  });
});

it("has a place for passing things that nobody else can prepare, where nothing outlives its programs", async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 40));
  put("home/helper/tmp/claude/shop/tasks/1.output", "what a job said");
  await settleHelpers();
  // Nobody knows when it started, so somebody may still need it.
  expect(existsSync(at("home/helper/tmp/claude"))).toBe(true);
  await tick();
  world.startedAt = Date.now();
  await tick();
  put("home/helper/tmp/in-use/x", "2");
  // As if it had been unpacked with the dates it had before.
  utimesSync(at("home/helper/tmp/in-use"), 1_000_000, 1_000_000);
  await settleHelpers();
  expect([existsSync(at("home/helper/tmp/claude")), existsSync(at("home/helper/tmp/in-use/x"))]).toEqual([false, true]);
});

it("gives both of them the same rights in the folder they share, and nowhere else", async () => {
  put("workspace/shop/index.html", "x", 0o644);
  put("workspace/shop/secret.env", "x", 0o600);
  put("workspace/shop/run.sh", "x", 0o700);
  put("workspace/shop/.git/objects/ab", "x", 0o444);
  put("private/diary", "x", 0o600);
  chmodSync(at("private"), 0o700);
  chmodSync(at("workspace/shop"), 0o700);
  symlinkSync(at("private"), at("workspace/shop/there"));
  symlinkSync(at("private/diary"), at("workspace/shop/one"));
  await shareWorkspace();
  expect(["shop", "shop/index.html", "shop/secret.env", "shop/run.sh", "shop/.git/objects/ab"].map((name) => modeOf(`workspace/${name}`))).toEqual(["2770", "664", "660", "770", "444"]);
  expect([modeOf("private"), modeOf("private/diary")]).toEqual(["700", "600"]);
  expect(world.users.sort()).toEqual(["10000:10000", "10001:10001"]);
});
