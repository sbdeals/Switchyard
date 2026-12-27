import "server-only";
import { isDeviceTransport } from "../device-transport";
import { json, platformRoute } from "../platform/api";
import { withTeamAccess } from "../team/access";
import { manage, worker } from "./cluster";
import { denied, deviceAction, DeviceError, invalidCredential, parseInput, scopeId, workerAction } from "./validation";

async function response(fn: () => Promise<unknown>) {
  try {
    return json(await fn());
  } catch (error) {
    if (error instanceof DeviceError) return json({ error: error.message }, error.status);
    return json({ error: "Device storage unavailable. Try again." }, 503);
  }
}

export async function deviceRoute(request: Request) {
  if (new URL(request.url).search) return json({ error: "Unexpected query parameters." }, 400);
  if (request.headers.has("authorization")) {
    if (!isDeviceTransport(request)) return json({ error: "Access denied." }, 403);
    // Read the bounded request before locking the team grant. The lock must
    // cover the device mutation, never a network read from an untrusted client.
    let input;
    try { input = request.method === "POST" ? await parseInput(request, deviceAction) : undefined; }
    catch { return json({ error: "Invalid device request." }, 400); }
    return withTeamAccess(request, grant => response(() => manage(grant, input)), input);
  }
  return platformRoute(request, "manage", async (_, organizationId, { userId, tree }) => response(async () => {
    const ids = new Set<string>();
    const envs = new Set<string>();
    const projects = tree.map(({ projectId, environments, name }) => {
      if (!scopeId.safeParse(projectId).success || ids.has(projectId)) throw denied();
      ids.add(projectId);
      for (const env of environments) {
        if (!scopeId.safeParse(env?.environmentId).success || envs.has(env.environmentId) ||
            (env.projectId !== undefined && env.projectId !== projectId)) throw denied();
        envs.add(env.environmentId);
      }
      return { projectId, name: typeof name === "string" && name.trim() ? name : projectId };
    });
    const input = request.method === "POST" ? await parseInput(request, deviceAction) : undefined;
    return manage({ actor: "admin:" + userId, role: "admin", organizationId, projects }, input);
  }));
}

export function workerRoute(request: Request) {
  return response(async () => {
    if (!isDeviceTransport(request) || new URL(request.url).pathname !== "/api/devices/worker") throw invalidCredential();
    return worker(request.headers.get("authorization")!.slice(7), await parseInput(request, workerAction));
  });
}
