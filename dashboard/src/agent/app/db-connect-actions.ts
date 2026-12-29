"use server";

import { sessionExpiredResult } from "@/agent/lib/session-action-error";
import { unstable_rethrow } from "next/navigation";
import { getDatabasePassword, listProjects, type Engine } from "@/agent/lib/dokploy";
import { isInside } from "@/agent/lib/walls/state";

export async function getDatabaseConnectionAction(
  engine: Engine,
  id: string
): Promise<{ ok: true; password: string } | { ok: false; error: string }> {
  try {
    return { ok: true, password: await getDatabasePassword(engine, id) };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    return { ok: false, error: "Could not load database credentials. Please try again." };
  }
}

/** Whether a wall keeps the apps of other projects away from this database. */
export async function isDatabaseInsideAction(
  projectId: string,
  name: string
): Promise<{ ok: true; inside: boolean } | { ok: false; error: string }> {
  try {
    const mine = (await listProjects()).some((project) => project.projectId === projectId);
    return { ok: true, inside: mine && await isInside(projectId, name) };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    return { ok: false, error: "Could not look for a wall around this project." };
  }
}
