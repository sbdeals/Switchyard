import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";

import { grantAudience, MAX_GRANTS, parseGrants, readGrants, type Grant } from "../../../mcp/src/grants.js";
import { configPath, dokployBaseUrl, type SwitchyardConfig, writePrivateFile } from "./config.js";
import { withSessionLock } from "./dokploy-session.js";
import { UserError } from "./errors.js";

export interface GrantFlags {
  name?: string;
  project?: string;
  environment?: string;
  role?: string;
  ttlHours?: string;
}

export function grantsPath(): string {
  return resolve(configPath()) + ".mcp-grants.json";
}

function currentGrants(path: string): Grant[] {
  try {
    return readGrants(path).grants;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new UserError("Cannot read the MCP grants. Check the file format, owner and permissions.");
  }
}

// Serialize the entire read/modify/replace operation. Using a separate lock
// for the grants file ensures a concurrent grant cannot restore a revoked token.
async function updateGrants(change: (grants: Grant[]) => Grant[]): Promise<void> {
  const path = grantsPath();
  try {
    await withSessionLock(path, async (writable) => {
      if (!writable) throw new UserError("MCP grants are read-only. Check the directory permissions.");
      const grants = change(currentGrants(path));
      const contents = JSON.stringify({ version: 1, grants }) + "\n";
      parseGrants(contents); // Never publish a file the gateway would reject.
      writePrivateFile(path, contents);
    });
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError("Could not update MCP grants. Check the directory permissions and try again.");
  }
}

function summary({ id, name, projectId, environmentId, role, runtime, expiresAt }: Grant) {
  return { id, name, projectId, environmentId, role, runtime: runtime === true, expiresAt: new Date(expiresAt).toISOString() };
}

export function listGrants() {
  const now = Date.now();
  return currentGrants(grantsPath()).map((grant) => ({ ...summary(grant), expired: grant.expiresAt <= now }));
}

export async function issueGrant(config: SwitchyardConfig, flags: GrantFlags) {
  const { name, project, environment, role = "viewer", ttlHours = "24" } = flags;
  if (!name?.trim() || name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new UserError("Use --name with a label of 1 to 80 printable characters.");
  }
  const resourceId = /^[\w-]{1,128}$/;
  if (!project || !resourceId.test(project) || (environment !== undefined && !resourceId.test(environment))) {
    throw new UserError("Use --project <id> and optionally --environment <id> with exact Dokploy IDs.");
  }
  if (role !== "viewer" && role !== "operator") throw new UserError("Use --role viewer or --role operator.");
  if (!/^[1-9]\d{0,2}$/.test(ttlHours) || Number(ttlHours) > 720) {
    throw new UserError("Use a whole number of hours from 1 to 720 for --ttl-hours.");
  }
  const token = "sy_mcp_" + randomBytes(32).toString("base64url");
  const grant: Grant = {
    id: randomBytes(16).toString("hex"), name: name.trim(), projectId: project, environmentId: environment,
    role, runtime: true, expiresAt: Date.now() + Number(ttlHours) * 3_600_000,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    audience: grantAudience(dokployBaseUrl(config), config.adminEmail),
  };
  await updateGrants((grants) => {
    if (grants.length >= MAX_GRANTS) throw new UserError("Revoke unused or expired grants before issuing another.");
    return [...grants, grant];
  });
  return { ...summary(grant), token };
}

export async function revokeGrant(id?: string): Promise<void> {
  if (!id || !/^[0-9a-f]{32}$/.test(id)) throw new UserError("Use --id with a grant ID from `switchyard mcp grants`.");
  await updateGrants((grants) => {
    const remaining = grants.filter((grant) => grant.id !== id);
    if (remaining.length === grants.length) throw new UserError("Grant not found. Check `switchyard mcp grants`.");
    return remaining;
  });
}
