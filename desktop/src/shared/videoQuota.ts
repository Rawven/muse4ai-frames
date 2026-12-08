import { VIDEO_QUOTA_DEFAULT_BUDGET, VIDEO_QUOTA_WINDOW_MS } from "./constants";

// Round 7 — the rolling video-quota ledger's arithmetic. Pure functions: no Electron, no clock of their own.
//
// Why a ledger at all: two different limits can stop a video. The bridge account's own quota (the Usage
// snapshot in quota.ts) is one; the other — the one that actually refused live work — is the Muse session
// agent's built-in video tool when a job's tool_route is "builtin": it enforces a sliding-window allowance
// (about 100 videos per account per 24 h by the user's estimate) that no bridge read can see. The ledger
// counts what this app itself produced (plus manual corrections) so a caller can estimate what is left
// BEFORE submitting. It is an estimate and a hint, never a gate: creation is refused only by the existing
// confirmed-limit paths (the Usage snapshot block, a real QUOTA_LIMIT reply).

/** Where one ledger row came from: a job this app completed, a caller's manual record, a baseline correction. */
export type VideoQuotaSource = "job" | "manual" | "adjust";

export interface VideoQuotaEvent {
  /** When the consumption happened (ms epoch). */
  at: number;
  /** +1 per produced video; a correction row carries whatever delta brings the window sum to the truth. */
  delta: number;
}

/** Per-account ledger state that is not an event: the budget override and the QUOTA_LIMIT calibration. */
export interface VideoQuotaState {
  /** Videos allowed per window for this account; null = the app default. */
  budget: number | null;
  /** A QUOTA_LIMIT reply said the window is exhausted until this time (ms epoch); null = no calibration. */
  exhaustedUntil: number | null;
}

export interface VideoQuotaEstimate {
  budget: number;
  /** Consumptions inside the window (never below 0 — a correction can over-subtract). */
  used: number;
  /** Estimated videos left in the window; 0 while a calibration is active. */
  remaining: number;
  /**
   * When the next slot frees: the later of the active calibration's end and the moment enough window
   * events expire to drop `used` below the budget. Null while anything remains.
   */
  nextFreeAt: number | null;
  /** The calibration end while it is still ahead of `now`, else null (an expired mark is no mark). */
  exhaustedUntil: number | null;
  /** The oldest event still inside the window (its expiry is when it stops counting), else null. */
  oldestAt: number | null;
  windowMs: number;
}

export function videoQuotaEstimate(events: readonly VideoQuotaEvent[], state: VideoQuotaState | null | undefined, now: number): VideoQuotaEstimate {
  const budget = state?.budget != null && state.budget > 0 ? Math.floor(state.budget) : VIDEO_QUOTA_DEFAULT_BUDGET;
  const from = now - VIDEO_QUOTA_WINDOW_MS;
  const inside = events.filter((e) => e.at > from && e.at <= now).sort((a, b) => a.at - b.at);
  const used = Math.max(0, inside.reduce((n, e) => n + e.delta, 0));
  const exhaustedUntil = state?.exhaustedUntil != null && state.exhaustedUntil > now ? state.exhaustedUntil : null;
  const remaining = exhaustedUntil !== null ? 0 : Math.max(0, budget - used);
  let nextFreeAt: number | null = null;
  if (remaining === 0) {
    const frees: number[] = [];
    if (exhaustedUntil !== null) frees.push(exhaustedUntil);
    if (used >= budget) {
      // Walk the window's events oldest-first: the next slot frees when the earliest prefix whose removal
      // brings `used` under the budget expires (each event stops counting at at + window).
      let left = used;
      for (const e of inside) {
        left -= e.delta;
        if (left < budget) {
          frees.push(e.at + VIDEO_QUOTA_WINDOW_MS);
          break;
        }
      }
    }
    if (frees.length) nextFreeAt = Math.max(...frees);
  }
  return {
    budget,
    used,
    remaining,
    nextFreeAt,
    exhaustedUntil,
    oldestAt: inside.length ? inside[0].at : null,
    windowMs: VIDEO_QUOTA_WINDOW_MS,
  };
}
