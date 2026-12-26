import "server-only";
import { currentMemberForRequest, request as dokploy } from "@/lib/dokploy";

export interface CallAgentAccess {
  scope: string;
  canEdit: boolean;
}

export function validScope(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

/**
 * Studio data belongs to the active organization, independent of its projects.
 * Dokploy's user.get returns that membership, including any outstanding sign-in
 * requirement. Never derive either scope or role from the display email.
 */
export async function callAgentAccess(request?: Request): Promise<CallAgentAccess | null> {
  const member = request ? await currentMemberForRequest(request) : await dokploy<unknown>("user.get");
  if (!member || typeof member !== "object" ||
      ("signInBlock" in member && member.signInBlock != null) ||
      !("organizationId" in member) || !validScope(member.organizationId) ||
      !("role" in member)) return null;

  const canEdit = member.role === "owner" || member.role === "admin";
  if (!canEdit && member.role !== "member") return null;
  return { scope: member.organizationId, canEdit };
}
