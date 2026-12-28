import "server-only";
import { hasSystemCredentials } from "../dokploy";
import { refreshTeamInventory } from "../team/access";
import { matches, transaction } from "./ledger";
import { denied, DeviceError, invalidCredential } from "./validation";

/** Called before dispatch, never inside a ledger transaction. Only a verified
 * server-side principal may supply an organization. Detached workers must
 * authenticate first, then authenticate again under the dispatch lock. */
export async function ensureInventory(access: { organizationId: string } | { token: string }): Promise<void> {
  // Manual installs without collector credentials keep the existing bounded
  // admin snapshot. Neither this path nor a failed refresh extends its deadline.
  if (!hasSystemCredentials()) return;
  const scope = await transaction(access, (state, now) => {
    if ("token" in access) {
      if (!access.token.startsWith("sy_device_")) throw invalidCredential();
      const member = state.members.find(m => matches(access.token, m.tokenHash));
      if (!member) throw invalidCredential();
      const device = member.device;
      if (device.status === "revoked" || device.status === "expired" ||
          (device.expiresAt !== undefined && device.expiresAt <= now)) throw denied();
      // Health-only devices must not cause privileged network requests.
      if (device.status === "pending" || !device.projectIds.length || !device.roles.length) return;
    }
    if (state.verifiedAt === undefined) return;
    return { organizationId: state.organizationId, verifiedAt: state.verifiedAt };
  });
  if (!scope) return;
  try {
    await refreshTeamInventory(scope.organizationId, scope.verifiedAt);
  } catch {
    throw new DeviceError("Cannot verify project access. Check the dashboard's Dokploy admin account and retry.", 503);
  }
}
