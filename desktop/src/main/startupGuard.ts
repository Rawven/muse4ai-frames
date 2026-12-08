/**
 * Startup queue policy: jobs a previous process left unfinished are discarded at launch, never resumed —
 * the queue starts clean and new work dispatches at once. The operator opts back into the legacy
 * reconcile-on-startup only by explicitly setting `MUSE4AI_DISCARD_QUEUE_ON_STARTUP=0`.
 */
export function shouldDiscardLeftoverJobsOnStartup(
  value: string | undefined = process.env.MUSE4AI_DISCARD_QUEUE_ON_STARTUP,
  testMode = process.env.MUSE4AI_TEST === "1",
): boolean {
  return !testMode && value !== "0";
}
