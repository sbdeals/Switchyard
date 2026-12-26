/** Shared directory metadata. Only the website itself can enforce visitor access. */
export const teams = ["operations", "backend", "sales"] as const;
export type Team = typeof teams[number];
export const teamNames = { operations: "Operations", backend: "Backend", sales: "Sales", admin: "Admin / C-Suite" };
export const visibilityNames = { public: "Public", restricted: "Role-restricted", private: "Private" };
export type SiteAccess = { visibility: keyof typeof visibilityNames; teams: Team[] };
export type SiteUpdate = { id: string } & SiteAccess;
export type DirectorySite = {
  id: string;
  name: string;
  url: string;
  access: SiteAccess;
  // Only admins can jump from an application to its actual sign-in controls.
  application?: { id: string; basicAuth: boolean };
};
export type SiteProject = { id: string; name: string; sites: DirectorySite[] };
export type SiteDirectory = { canManage: boolean; projects: SiteProject[] };

// Admin access is derived and cannot be changed by a submitted list of teams.
export function plannedAccess(access: SiteAccess, team: Team | "admin") {
  return team === "admin" || access.visibility === "public" ||
    (access.visibility === "restricted" && access.teams.includes(team));
}

export function safeSiteLink(value: string): boolean {
  if (typeof value !== "string" || !/^https?:\/\/[^/?@]+(?:\/|$)/i.test(value) || /[\s\\?#]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.pathname.startsWith("//");
  } catch {
    return false;
  }
}
