import { getTool, isToolName, type ToolName } from "./tools/catalog";
import type { MutationKind } from "./types";

export const AGENT_ACCESS = ["read", "ask", "full"] as const;
export type AgentAccess = typeof AGENT_ACCESS[number];
export type ToolPermission = "allow" | "ask" | "deny";
export type ToolRules = Partial<Record<ToolName, ToolPermission>>;

export interface AgentSettings {
  name: string;
  access: AgentAccess;
  canEdit: boolean;
  revision: string;
  toolRules?: ToolRules;
  /** The previous Full preset covered only four manually selected actions. */
  reviewFullAccess?: true;
}

function isToolPermission(value: unknown): value is ToolPermission {
  return value === "allow" || value === "ask" || value === "deny";
}

export function isToolRules(value: unknown): value is ToolRules {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Object.entries(value).every(([name, rule]) => isToolName(name) && isToolPermission(rule));
}

export function sameToolRules(a: ToolRules = {}, b: ToolRules = {}): boolean {
  return Object.keys(a).length === Object.keys(b).length
    && Object.entries(a).every(([name, rule]) => isToolName(name) && b[name] === rule);
}

/** The project role caps both presets and exceptions, regardless of the selected model. */
export function toolPermission(
  { access, canEdit, toolRules }: Pick<AgentSettings, "access" | "canEdit" | "toolRules">,
  name: ToolName,
): ToolPermission {
  if (!isToolName(name)) return "deny";
  const look = getTool(name).risk === "look";
  if (canEdit !== true) return look ? "allow" : "deny";
  if (toolRules && Object.hasOwn(toolRules, name)) {
    const rule = toolRules[name];
    return isToolPermission(rule) ? rule : "deny";
  }
  if (look || access === "full") return "allow";
  return access === "ask" ? "ask" : "deny";
}

const legacyTools: Record<MutationKind, ToolName> = {
  "service.deploy": "deploy_again",
  "service.restart": "app_power",
  "env.update": "set_variables",
  "blueprint.apply": "add_from_catalogue",
};

export function legacyToolName(kind: MutationKind): ToolName {
  return legacyTools[kind];
}

export function isAgentAccess(value: unknown): value is AgentAccess {
  return AGENT_ACCESS.some(access => access === value);
}

/** A display label only. Check controls before trim, and count Unicode code points. */
export function normalizeAgentName(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u.test(value)) return;
  const name = value.trim().normalize("NFC");
  if (/[^\p{M}\p{Z}]/u.test(name) && [...name].length <= 24) return name;
}
