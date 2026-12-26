// Register on server startup so schedules do not depend on an open browser
// and never inherit a rendering user's credentials.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { startSchedules } = await import("./lib/platform/scheduler");
    startSchedules();
  }
}
