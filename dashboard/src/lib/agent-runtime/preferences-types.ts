export const AGENT_ACCESS = ["read", "ask", "full"] as const;
export type AgentAccess = typeof AGENT_ACCESS[number];

export interface AgentSettings {
  name: string;
  access: AgentAccess;
  canEdit: boolean;
  revision: string;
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
