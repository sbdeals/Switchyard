export function canAdministerWorkspace(role: unknown): role is "owner" | "admin" {
  return role === "owner" || role === "admin";
}

/** Positive allowlist for workspace mutations. Dokploy also checks each write. */
export function canEditWorkspace(role: unknown): boolean {
  return canAdministerWorkspace(role) || role === "editor";
}
