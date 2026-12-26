import { applicationScope, checkServiceDetail, request as dokploy } from "@/lib/dokploy";
import { exclusive } from "@/lib/metadata-file";
import { json } from "@/lib/platform/api";
import { ServiceCronConflict, serviceCronError } from "@/lib/service-cron";
import { saveServiceCron, serviceCronSettings } from "@/lib/service-cron-server";
import { serviceMutation } from "../access";

// Both operations require editor access. Only expose the schedule and change
// indicators, never the command string or a user-selected schedule ID.
export async function POST(request: Request) {
  return serviceMutation(request, async (body, principal) => {
    const { applicationId, operation, cronSchedule, previous } = body;
    if (typeof applicationId !== "string" || !/^[\w-]{1,128}$/.test(applicationId) ||
        (operation !== "read" && operation !== "save") ||
        Object.keys(body).some(key => !["applicationId", "operation", "cronSchedule", "previous"].includes(key))) {
      return json({ error: "Invalid service cron request." }, 400);
    }
    const scope = applicationScope(principal.tree, applicationId);
    // Serialize the start command snapshot with config imports for this app.
    return exclusive(`config:${applicationId}`, async () => {
      const app = await dokploy<{ applicationId: string; command?: string | null }>(
        `application.one?applicationId=${encodeURIComponent(applicationId)}`,
      );
      checkServiceDetail("application", applicationId, scope, app);
      if (app.applicationId !== applicationId) return json({ error: "Application unavailable." }, 403);
      const command = app.command ?? null;
      try {
        if (operation === "read") return json(await serviceCronSettings(applicationId, command));
        if ((cronSchedule !== null && typeof cronSchedule !== "string") ||
            (previous !== null && typeof previous !== "string")) {
          return json({ error: "Specify the current and new schedule." }, 400);
        }
        const error = serviceCronError(cronSchedule, command);
        if (error) return json({ error }, 400);
        await saveServiceCron(applicationId, cronSchedule, command, previous);
        return json({ cronSchedule: cronSchedule?.trim() ?? null, paused: false, commandChanged: false });
      } catch (error) {
        if (error instanceof ServiceCronConflict) return json({ error: error.message }, 409);
        throw error;
      }
    });
  });
}
