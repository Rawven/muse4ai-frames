/**
 * Queue recovery is fail-closed on application startup. The operator must explicitly opt out with `=0` before
 * resuming automatic recovery, reconciliation, or dispatch of persisted jobs.
 */
export function shouldHoldQueueOnStartup(
  value: string | undefined = process.env.MUSE4AI_HOLD_QUEUE_ON_STARTUP,
  testMode = process.env.MUSE4AI_TEST === "1",
): boolean {
  return !testMode && value !== "0";
}
