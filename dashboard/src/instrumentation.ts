/** Next.js calls this once, before a new server handles its first request. */
export async function register(): Promise<void> {
  // The Edge runtime has no file system, and a build shouldn't change any files.
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { removeSavedChatKey } = await import("./lib/saved-chat-key");
  await removeSavedChatKey();
}
