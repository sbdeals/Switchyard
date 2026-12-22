import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ directory: "" }));
vi.mock("server-only", () => ({}));
vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), homedir: () => {
  if (!home.directory) throw new Error("This user ID has no account.");
  return home.directory;
} }));

import { removeSavedChatKey } from "./saved-chat-key";
import { register } from "../instrumentation";

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "switchyard-chat-key-"));
  home.directory = directory;
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", "");
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe("the key saved by the chat that was built in until 0.2.0", () => {
  it("is removed from the data volume when the server starts, and nothing else is", async () => {
    vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "agent-key.json"));
    writeFileSync(join(directory, "agent-key.json"), '{"key":"test"}');
    mkdirSync(join(directory, "builders"));
    mkdirSync(join(directory, "pending-changes"));
    writeFileSync(join(directory, "backup.json"), "{}");

    await register();

    expect(readdirSync(directory).sort()).toEqual(["backup.json", "builders", "pending-changes"]);
  });

  it("is removed from the home folder in a development setup", async () => {
    mkdirSync(join(directory, ".switchyard", "builders"), { recursive: true });
    writeFileSync(join(directory, ".switchyard", "agent-key.json"), '{"key":"test"}');

    await removeSavedChatKey();

    expect(readdirSync(join(directory, ".switchyard"))).toEqual(["builders"]);
  });

  it("is no problem when there is none", async () => {
    await expect(removeSavedChatKey()).resolves.toBeUndefined();
  });

  it("never stops the dashboard from starting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // A folder in its place can't be removed as a file.
    vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "agent-key.json"));
    mkdirSync(join(directory, "agent-key.json"));

    await expect(register()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledOnce();
    expect(readdirSync(directory)).toEqual(["agent-key.json"]);
  });

  it("lets the dashboard start for a user ID without an account", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    home.directory = "";
    await expect(register()).resolves.toBeUndefined();
  });

  it("stays when the app is only being built", async () => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "agent-key.json"));
    writeFileSync(join(directory, "agent-key.json"), '{"key":"test"}');

    await register();

    expect(readdirSync(directory)).toEqual(["agent-key.json"]);
  });
});
