/** Positive allowlist for workspace mutations. Dokploy also checks each write. */
export function canEditWorkspace(role: unknown): boolean {
  return role === "owner" || role === "admin" || role === "editor";
}
