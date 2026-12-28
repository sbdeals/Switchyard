/** Which tools there are right now. */
import "server-only";
import { createHash } from "node:crypto";
import type { Actor } from "../core/types";
import type { Access, Tool } from "./types";
import { allowedProjects } from "./workspace";

/** Called every time, so that a kit's tools are there as soon as it is installed. */
type Source = () => readonly Tool[] | Promise<readonly Tool[]>;

const g = globalThis as unknown as { __switchyardTools?: Map<string, Source> };
const sources = (g.__switchyardTools ??= new Map());

/** `name` replaces an earlier source of the same name. */
export function addTools(name: string, source: Source): void {
  sources.set(name, source);
}

export async function allTools(): Promise<Tool[]> {
  const lists = await Promise.all([...sources].map(async ([name, source]) => {
    try {
      return await source();
    } catch (error) {
      console.warn(`[gateway] tools of ${name}:`, error instanceof Error ? error.message : error);
      return [];
    }
  }));
  return lists.flat();
}

export async function findTool(name: string): Promise<Tool | undefined> {
  return (await allTools()).find((tool) => tool.name === name);
}

/** To everybody else, it doesn't exist. */
export function isFor({ only, project }: Tool, actor: Actor): boolean {
  if (only && only !== actor.kind) return false;
  if (project === undefined) return true;
  const allowed = allowedProjects(actor);
  return allowed === "all" || (project !== null && allowed.includes(project));
}

/** Basic is the owner's optional shorter tool list. */
export async function offeredTools({ actor, access, basic }: { actor: Actor; access: Access; basic?: boolean }): Promise<Tool[]> {
  return (await allTools()).filter((tool) => isFor(tool, actor) && (access === "work" || tool.risk === "look") && !(basic && tool.advanced));
}

/** Changes when one of them comes, goes, or is described in another way. */
export const stampOf = (tools: Tool[]): string =>
  createHash("sha256").update(JSON.stringify(tools.map(({ name, title, description, risk, input }) => [name, title, description, risk, input]))).digest("base64url");

/** Lets a tool keep its own input type. */
export function tool<I>(spec: Tool<I>): Tool {
  return spec as unknown as Tool;
}
