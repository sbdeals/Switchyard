/** What the assistant can do with the kits, only as long as they are there and it may work where they are. */
import "server-only";
import type { Tool } from "../gateway/types";
import { PARTS } from "./catalogue";
import { filmsTools } from "./films";
import { homeTools } from "./home";
import { papersTools } from "./papers";
import { kitState, readyParts } from "./state";

export function kitsTools(): readonly Tool[] {
  // In here, because the parts and the list of all tools need each other while they are loaded.
  const tools = { films: filmsTools, lights: () => homeTools, papers: () => papersTools };
  return readyParts().flatMap((part) => {
    const { projectId, parts } = kitState(PARTS[part].kit);
    const project = parts[part]!.where === "here" ? projectId : null;
    return tools[part]().map((tool) => ({ ...tool, project }));
  });
}
