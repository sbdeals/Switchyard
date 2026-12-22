import "server-only";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The chat that was built in until 0.2.0 kept the user's AI provider key in
 * this file. Nothing reads it any more, so it shouldn't stay on the server.
 */
export async function removeSavedChatKey(): Promise<void> {
  const file = process.env.SWITCHYARD_AGENT_KEY_FILE?.trim() || join(homedir(), ".switchyard", "agent-key.json");
  try {
    await rm(file, { force: true });
  } catch {
    console.warn(`[startup] Could not remove ${file}. Nothing uses it any more; you can delete it yourself.`);
  }
}
