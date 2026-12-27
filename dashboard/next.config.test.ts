import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncAgentFeedbackForDev, syncAgentRulesForDev, syncAgentUpgradeForDev } from "next/dist/server/lib/app-info-log";
import { blockCrossSiteDEV } from "next/dist/server/lib/router-utils/block-cross-site-dev";
import { expect, it, vi } from "vitest";
import config from "./next.config";

it.each(["localhost", "127.0.0.1", "[::1]"])("lets %s hydrate /devices on the local dev server", host => {
  const request = {
    url: "/_next/static/chunks/devices.js", headers: { origin: `http://${host}:3001` },
  } as IncomingMessage;
  expect(blockCrossSiteDEV(request, {} as ServerResponse, config.allowedDevOrigins, "localhost")).toBe(false);
});

it("still blocks third-party sites loading dev assets", () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const request = {
      url: "/_next/static/chunks/devices.js", headers: { origin: "http://127.0.0.1.example.test:3001" },
    } as IncomingMessage;
    const end = vi.fn();
    expect(blockCrossSiteDEV(request, { end } as unknown as ServerResponse, config.allowedDevOrigins, "localhost")).toBe(true);
    expect(end).toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

it("leaves fresh and contributor-owned instruction files alone during dev startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sy-dev-"));
  try {
    expect(config.agentRules).toBe(false);
    expect(config.experimental?.agentFeedback).toBe(false);
    expect(config.experimental?.agentUpgrade).toBe(false);
    const files = ["AGENTS.md", "CLAUDE.md"];
    const contents = "Locally authored notes.\n";
    for (const existing of [false, true]) {
      if (existing) for (const file of files) writeFileSync(join(dir, file), contents);
      await syncAgentRulesForDev(dir, config.agentRules !== false);
      await syncAgentFeedbackForDev(dir, config.experimental?.agentFeedback === true);
      await syncAgentUpgradeForDev(dir, config.experimental?.agentUpgrade !== false);
      expect(readdirSync(dir).sort()).toEqual(existing ? files : []);
      if (existing) for (const file of files) expect(readFileSync(join(dir, file), "utf8")).toBe(contents);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
