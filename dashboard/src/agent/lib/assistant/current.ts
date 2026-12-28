/** The assistant as it is right now, for pages and routes. */
import "server-only";
import { activeBrain } from "../models/brain";
import { assistantInfo } from "./info";
import type { AssistantInfo } from "./types";

export async function currentAssistant(): Promise<AssistantInfo> {
  const brain = await activeBrain();
  return assistantInfo(brain && { label: brain.label, local: brain.local, ...(brain.engine === "lmstudio" ? { elsewhere: true } : {}), ...(brain.vision ? {} : { blind: true }) });
}
