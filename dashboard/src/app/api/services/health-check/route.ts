import { unstable_rethrow } from "next/navigation";
import { apiSessionFailure } from "@/lib/api-auth";
import { hasSystemCredentials, roleForSession, verifySessionForRequest, withVerifiedSession } from "@/lib/dokploy";
import { parseHealthCheck } from "@/lib/health-checks";
import { TargetUnavailable } from "@/lib/health-checks-docker";
import { healthCheckView, probeHealthCheck, resolveHealthTarget, saveHealthCheck } from "@/lib/health-checks-server";
import { json } from "@/lib/platform/api";
import { serviceCommand } from "../access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const forbidden = () => json({ error: "Access denied.", code: "forbidden" }, 403);
const invalid = () => json({ error: "Check the path, timing, failure threshold and policy." }, 400);

function failure(error: unknown) {
  const denied = apiSessionFailure(error);
  if (denied) return denied;
  unstable_rethrow(error);
  if (error instanceof TargetUnavailable) {
    return json({ error: "Start the application and configure a domain port or PORT on the local Dokploy network." }, 409);
  }
  return json({ error: "Health check unavailable. Check Dokploy and Docker access." }, 503);
}

export async function GET(request: Request) {
  try {
    const principal = await verifySessionForRequest(request);
    const query = new URL(request.url).searchParams;
    const serviceId = query.get("serviceId");
    const app = query.get("app");
    if (query.size !== 2 || !serviceId || !app) return invalid();
    return await withVerifiedSession(principal, async () => {
      const target = await resolveHealthTarget(principal.tree, serviceId, app);
      if (!target) return forbidden();
      return json(await healthCheckView(target));
    });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  try {
    const access = await serviceCommand(request);
    if (access instanceof Response) return access;
    const { body, app } = access;
    const { serviceId, action } = body;
    if (typeof serviceId !== "string" || (action !== "save" && action !== "probe" && action !== "disable") ||
        Object.keys(body).some(key => !["serviceId", "action", "app", "config"].includes(key))) return invalid();
    const config = parseHealthCheck(body.config);
    if (action === "disable" ? "config" in body : !config) return invalid();
    const principal = await verifySessionForRequest(request);
    if (action !== "probe") {
      // A durable service policy survives the person who configured it.
      const role = await roleForSession(principal);
      if (role !== "owner" && role !== "admin") return forbidden();
    }
    return await withVerifiedSession(principal, async () => {
      const target = await resolveHealthTarget(principal.tree, serviceId, app);
      if (!target) return forbidden();
      if (action === "probe" && config) return json(await probeHealthCheck(target, config));
      if (config && !hasSystemCredentials()) {
        return json({ error: "Configure the dashboard's Dokploy collector credentials for continuous checks." }, 409);
      }
      await saveHealthCheck(target, config);
      return json(await healthCheckView(target));
    });
  } catch (error) {
    return failure(error);
  }
}
