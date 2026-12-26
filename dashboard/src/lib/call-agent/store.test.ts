import { mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPreset } from "./presets";
import { simulate } from "./simulator";
import {
  createAgent, createCall, deleteAgent, deleteCall, getAgent, getCall, listAgents,
  listCalls, mutateReplay, updateAgent, updateDisposition,
} from "./store";
import type { CallRecord } from "./types";

vi.mock("server-only", () => ({}));

const org = "orchard-plumbing";
const secret = "test-only-call-encryption-secret";
const host = "https://dokploy.example.test";
const draft = createPreset("plumber");
const call: Omit<CallRecord, "id" | "createdAt" | "disposition"> = {
  agentId: "", agentName: draft.name, source: "simulator",
  transcript: [
    { role: "caller", text: "I'm Jo Smith. Leak at 12 Park Rd, call (212) 555-0123." },
    { role: "agent", text: "Thanks Jo Smith. Is jo@example.test a good contact?" },
  ],
  fields: {
    name: "Jo Smith", callback: "2125550123", address: "12 Park Rd",
    jobType: "Leaking faucet", notes: "Card 4111 1111 1111 1111. SSN 123-45-6789.",
  },
  activeNode: "complete", afterHours: false, escalation: null, missed: false,
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), ".call-store-"));
  vi.stubEnv("SWITCHYARD_CALL_DATA_DIR", dir);
  vi.stubEnv("DOKPLOY_URL", host);
  vi.stubEnv("SWITCHYARD_CALL_ENCRYPTION_SECRET", secret);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-call-session-secret");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function onlyFile() {
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  return join(dir, files[0]);
}

describe("organization-scoped call storage", () => {
  it("rejects invalid scopes before touching the data directory", async () => {
    for (const scope of ["", " ", "../other", "a/b", "x".repeat(129)]) {
      await expect(createCall(scope, call)).rejects.toThrow("Call storage is unavailable");
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("assigns identity and status, updates an agent and retains its historical calls after deletion", async () => {
    const agent = await createAgent(org, { ...draft, id: "client-controlled" });
    expect(agent.id).toBeTruthy();
    expect(agent.id).not.toBe("client-controlled");
    expect(await getAgent(org, agent.id)).toEqual(agent);
    const input = { ...call, agentId: agent.id, id: "spoof", disposition: "Resolved", createdAt: "forged" };
    const saved = await createCall(org, input);
    expect(saved.id).not.toBe(input.id);
    expect(new Date(saved.createdAt).toISOString()).toBe(saved.createdAt);
    expect(saved.disposition).toBe("New");

    const edit = { ...agent, name: "Weekend dispatch" };
    expect(await updateAgent(org, agent.id, edit)).toEqual(edit);
    expect(await listAgents(org)).toEqual([edit]);
    expect(await deleteAgent(org, agent.id)).toBe(true);
    expect(await updateAgent(org, agent.id, edit)).toBeNull();
    expect(await getAgent(org, agent.id)).toBeNull();
    expect(await deleteAgent(org, agent.id)).toBe(false);

    for (const disposition of ["Callback Scheduled", "Dispatched", "Resolved"] as const) {
      expect(await updateDisposition(org, saved.id, disposition)).toEqual({ ...saved, disposition });
    }
    expect(await listCalls(org)).toEqual([{ ...saved, disposition: "Resolved" }]);
    expect(await deleteCall(org, saved.id)).toBe(true);
    expect(await getCall(org, saved.id)).toBeNull();
    expect(await deleteCall(org, saved.id)).toBe(false);
  });

  it("isolates both known IDs and lists by organization and Dokploy host", async () => {
    const agent = await createAgent(org, draft);
    const saved = await createCall(org, { ...call, agentId: agent.id });
    for (const [scope, domain] of [["other-org", host], [org, "https://other.example.test"]]) {
      vi.stubEnv("DOKPLOY_URL", domain);
      expect(await listAgents(scope)).toEqual([]);
      expect(await listCalls(scope)).toEqual([]);
      expect(await getAgent(scope, agent.id)).toBeNull();
      expect(await getCall(scope, saved.id)).toBeNull();
      expect(await updateAgent(scope, agent.id, draft)).toBeNull();
      expect(await updateDisposition(scope, saved.id, "Resolved")).toBeNull();
      expect(await deleteAgent(scope, agent.id)).toBe(false);
      expect(await deleteCall(scope, saved.id)).toBe(false);
    }
    vi.stubEnv("DOKPLOY_URL", host);
    expect(await listAgents(org)).toEqual([agent]);
    expect(await listCalls(org)).toEqual([saved]);
  });

  it("masks sensitive data before storage and returns sanitized records after a reload", async () => {
    const logs = (["log", "warn", "error", "info", "debug"] as const).map(method =>
      vi.spyOn(console, method).mockImplementation(() => {}));
    const config = { ...draft, greeting: "Call 212-555-0123", persona: "apiKey=private-sentinel", token: "untrusted" };
    const input = { ...call, rawAudio: "private-sentinel", providerId: "untrusted" };
    const agent = await createAgent(org, config);
    const saved = await createCall(org, input);
    expect(saved.fields).toMatchObject({
      name: "[name]", callback: "[phone]", address: "[address]", jobType: "Leaking faucet",
      notes: "Card [card]. SSN [SSN].",
    });
    expect(saved.transcript[1].text).toContain("Thanks [name]");
    vi.resetModules();
    const reloaded = await import("./store");
    expect(await reloaded.getAgent(org, agent.id)).toEqual(agent);
    expect(await reloaded.getCall(org, saved.id)).toEqual(saved);
    const exposed = JSON.stringify([agent, saved, ...logs.flatMap(log => log.mock.calls)]);
    expect(exposed).not.toMatch(/Jo Smith|Park Rd|jo@example|555-0123|2125550123|4111|45-6789|private-sentinel|untrusted/);
  });

  it("redacts corrected names, private custom fields and out-of-schema addresses on intake", async () => {
    const agent = createPreset("clinic");
    agent.fields.push({ key: "field1", label: "Patient ID", required: false });
    const run = simulate({
      agent, afterHours: false,
      utterances: ["My name is Bea Green.", "My name is Bea Brown.", "Patient ID: PX1234", "I live at 28 Main St."],
    });
    const saved = await createCall(org, { ...run, agentId: "", agentName: agent.name, source: "sip" });
    expect(saved.fields).toMatchObject({ field1: "[private]", name: "[name]" });
    expect(JSON.stringify(await listCalls(org))).not.toMatch(/Bea|Green|Brown|PX1234|28 Main/);
  });

  it("keeps all concurrent creates and independent disposition updates", async () => {
    const calls = await Promise.all(Array.from({ length: 12 }, () => createCall(org, call)));
    const ids = calls.map(item => item.id).sort();
    expect(new Set(ids).size).toBe(12);
    await Promise.all(ids.map(id => updateDisposition(org, id, "Dispatched")));
    const saved = await listCalls(org);
    expect(saved.map(item => item.id).sort()).toEqual(ids);
    expect(saved.every(item => item.disposition === "Dispatched")).toBe(true);
  });
});

describe("encrypted call files", () => {
  it("does not create or rewrite encrypted files for unknown records", async () => {
    expect(await deleteAgent(org, "missing")).toBe(false);
    expect(await updateDisposition(org, "missing", "Dispatched")).toBeNull();
    expect(await readdir(dir)).toEqual([]);

    await createCall(org, call);
    const file = await onlyFile();
    const original = await readFile(file);
    expect(await deleteCall(org, "missing")).toBe(false);
    expect(await updateDisposition(org, "missing", "Resolved")).toBeNull();
    expect(await readFile(file)).toEqual(original);
  });

  it.skipIf(process.platform === "win32")("never resets replay history through a dangling symlink", async () => {
    await mutateReplay("webhook", entries => { entries.claim = 123; });
    const file = await onlyFile();
    await rm(file);
    await symlink(join(dir, "missing"), file);
    const change = vi.fn();
    await expect(mutateReplay("webhook", change)).rejects.toThrow("Call storage is unavailable");
    expect(change).not.toHaveBeenCalled();
  });

  it("refuses oversized files on read or update without overwriting them", async () => {
    await createAgent(org, draft);
    const file = await onlyFile();
    const size = 8 * 1024 * 1024 + 29;
    await truncate(file, size);
    await expect(listAgents(org)).rejects.toThrow("Call storage is unavailable");
    await expect(createAgent(org, draft)).rejects.toThrow("Call storage is unavailable");
    expect((await stat(file)).size).toBe(size);
  });

  it("hides org, host and contents, limits file permissions and uses fresh randomness for each write", async () => {
    const agent = await createAgent(org, draft);
    const file = await onlyFile();
    const sealed = await readFile(file);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    for (const value of [org, host, agent.id, agent.persona, agent.name, secret]) {
      expect(sealed.includes(value)).toBe(false);
      expect(file).not.toContain(value);
    }
    await updateAgent(org, agent.id, agent);
    expect(await readFile(file)).not.toEqual(sealed);
  });

  it("rejects a ciphertext copied into another organization's file", async () => {
    await createCall(org, call);
    const source = await onlyFile();
    await createCall("other", call);
    const other = (await readdir(dir)).map(name => join(dir, name)).find(file => file !== source)!;
    await writeFile(other, await readFile(source));
    await expect(listCalls("other")).rejects.toThrow();
    expect(await listCalls(org)).toHaveLength(1);
  });

  it("rejects a corrupted file on both read and mutation, preserving the original for recovery", async () => {
    await createCall(org, call);
    const file = await onlyFile();
    const corrupted = await readFile(file);
    corrupted[Math.floor(corrupted.length / 2)] ^= 1;
    await writeFile(file, corrupted);
    await expect(listCalls(org)).rejects.toThrow();
    await expect(createCall(org, call)).rejects.toThrow();
    expect(await readFile(file)).toEqual(corrupted);
  });

  it("uses a dedicated encryption key across session rotations, failing closed with a wrong key", async () => {
    const agent = await createAgent(org, draft);
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "new-session-secret");
    expect(await listAgents(org)).toEqual([agent]);
    vi.stubEnv("SWITCHYARD_CALL_ENCRYPTION_SECRET", "different-encryption-secret");
    await expect(listAgents(org)).rejects.toThrow();
    vi.stubEnv("SWITCHYARD_CALL_ENCRYPTION_SECRET", secret);
    expect(await listAgents(org)).toEqual([agent]);
  });

  it("supports the managed session secret fallback and refuses a keyless write", async () => {
    vi.stubEnv("SWITCHYARD_CALL_ENCRYPTION_SECRET", undefined);
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", undefined);
    await expect(createCall(org, call)).rejects.toThrow();
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", secret);
    const saved = await createCall(org, call);
    expect(await listCalls(org)).toEqual([saved]);
  });
});
