import "server-only";
import { createSchedule, deleteSchedule, listSchedules, updateSchedule } from "./dokploy";
import { getServiceCronSchedule, SERVICE_CRON_NAME, ServiceCronConflict, serviceCronError } from "./service-cron";

/** Only call after checking the application grant in the pinned request session. */
async function currentCron(applicationId: string) {
  const schedules = await listSchedules(applicationId);
  const cronSchedule = getServiceCronSchedule(schedules);
  const row = schedules.find(schedule => schedule.name === SERVICE_CRON_NAME);
  if (row && (typeof row.scheduleId !== "string" || !row.scheduleId ||
      schedules.filter(schedule => schedule.scheduleId === row.scheduleId).length !== 1)) {
    throw new ServiceCronConflict("Cannot identify the service cron. Check Schedules before saving.");
  }
  return { row, cronSchedule };
}

export async function serviceCronSettings(applicationId: string, command: string | null) {
  const { row, cronSchedule } = await currentCron(applicationId);
  return {
    cronSchedule,
    paused: row?.enabled === false,
    commandChanged: !!row && (row.command !== command || row.shellType !== "sh"),
  };
}

/** Call within the application config lock. Dokploy owns execution and run
 * history. Never accept a schedule ID from the client. */
export async function saveServiceCron(
  applicationId: string,
  cronSchedule: string | null,
  startCommand: string | null,
  previous: string | null,
): Promise<void> {
  const command = startCommand ?? "";
  const error = serviceCronError(cronSchedule, command);
  if (error) throw new ServiceCronConflict(error);

  const { row, cronSchedule: current } = await currentCron(applicationId);
  if (row?.enabled === false) throw new ServiceCronConflict("Resume or remove the paused service cron in Schedules first.");
  if (previous !== current) {
    throw new ServiceCronConflict("The schedule changed. Reopen Settings to review it before saving.");
  }
  if (cronSchedule === null) {
    if (row) await deleteSchedule(row.scheduleId);
    return;
  }

  const input = {
    name: SERVICE_CRON_NAME, cronExpression: cronSchedule.trim(), command,
    shellType: "sh" as const, enabled: true, timezone: "UTC",
  };
  if (row) await updateSchedule(row.scheduleId, input);
  else await createSchedule({ applicationId, ...input });
}
