import type { ErrorClass, JobErrorDetails, ToolRoute } from "./types";
import { manifestErrorClass, type JobResultParse } from "./museResult";

/**
 * Round 6 — one classification for every “the turn finished but the wanted media is not there” outcome,
 * shared by the direct channel (httpRunner), the page driver (via the coordinator) and Vibes, so a failure
 * means the same code on every path. The decision is made ONLY from facts of the actual reply: its parsed
 * result manifest, the classification of its free text, and the media really present in the turn.
 *
 * Fallback order (manifest → reply text → media facts):
 *  1. Quota wording anywhere — the manifest's own report, or the reply text's (round 4: a limit reply that
 *     also carries a still image is still QUOTA_LIMIT, and the account is marked from it).
 *  2. A valid manifest's failure report (its class mapped onto the closed enum).
 *  3. Media of the wrong kind is present (a still image for a video job).
 *  4. The reply text's refusal / provider-failure classes (kept from the pre-manifest behaviour, so a
 *     manifest-less refusal still lands CONTENT_REFUSED even though the manifest is missing).
 *  5. A claim without a file — the manifest says "ok", or the text says a file was made — but none is there.
 *  6. A truly empty reply (no text, no media at all).
 *  7. Everything else: the reply was unstructured — UNSTRUCTURED_REPLY, with the text class and the manifest
 *     state recorded in details as corroboration instead of collapsing into UNKNOWN.
 */

/** The free-text reply's class: the adapter's MuseReplyClass with "unknown" spelled out, plus "empty". */
export type ReplyTextClass = "quota" | "refused" | "provider_error" | "media_pending" | "text_only" | "empty";

export interface NoMediaFacts {
  stage: string;
  manifest: JobResultParse;
  textClass: ReplyTextClass;
  /** The reset moment the reply TEXT names (epoch ms), when it names one. */
  textResetAt?: number | null;
  mediaSeen: { image: number; video: number; file: number };
  wantedKind: "image" | "video";
  /** The tool route the task sheet demanded (for the manifest's `executed_via` audit). */
  toolRoute?: ToolRoute | null;
  replyText?: string | null;
  /** The turn itself ended in a provider failure state, independent of its text. */
  turnFailed?: boolean;
  now: number;
}

export interface NoMediaOutcome {
  code: ErrorClass;
  /** Land in needs_review (a human can still pick the turn's files up) instead of failed. */
  review: boolean;
  details: JobErrorDetails;
}

export function replyExcerpt(text: string | null | undefined): string | null {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 200) : null;
}

export function classifyNoMediaOutcome(f: NoMediaFacts): NoMediaOutcome {
  const manifest = f.manifest.state === "ok" ? f.manifest.manifest : null;
  const executedViaRaw = manifest?.executedViaRaw ?? null;
  const routeViolation = !!manifest && !!f.toolRoute && executedViaRaw !== null && executedViaRaw !== f.toolRoute;
  const details: JobErrorDetails = {
    stage: f.stage,
    manifest: f.manifest.state,
    manifestStatus: manifest ? manifest.status : null,
    manifestCode: manifest?.error ? manifest.error.code : null,
    replyClass: f.textClass,
    mediaSeen: f.mediaSeen,
    wantedKind: f.wantedKind,
    toolRoute: f.toolRoute ?? null,
    executedVia: manifest?.executedVia ?? null,
    routeViolation,
    retryAfterAt: null,
    replyExcerpt: replyExcerpt(f.replyText),
  };
  const done = (code: ErrorClass, review: boolean): NoMediaOutcome => ({ code, review, details });

  // 1 — quota, from either signal. The manifest's own reset/retry numbers win; the text's reset is the fallback.
  if (manifest?.error?.code === "quota_exhausted" || f.textClass === "quota") {
    details.retryAfterAt =
      manifest?.error?.resetAt ??
      (manifest?.error?.retryAfterS != null ? f.now + manifest.error.retryAfterS * 1000 : null) ??
      f.textResetAt ??
      null;
    return done("QUOTA_LIMIT", false);
  }
  // 2 — a valid manifest's failure report. If the wanted media is nevertheless sitting in the turn, the two
  // signals contradict each other: a human judges (needs_review) rather than the file being silently taken
  // or silently dropped.
  if (manifest && manifest.status === "failed" && manifest.error) {
    const wantedSeen = f.wantedKind === "video" ? f.mediaSeen.video : f.mediaSeen.image;
    return done(manifestErrorClass(manifest.error.code), wantedSeen > 0);
  }
  // 3 — media arrived, but none of the wanted kind.
  const mediaTotal = f.mediaSeen.image + f.mediaSeen.video + f.mediaSeen.file;
  const wantedSeen = f.wantedKind === "video" ? f.mediaSeen.video : f.mediaSeen.image;
  if (mediaTotal > 0 && wantedSeen === 0) return done("WRONG_MEDIA_TYPE", false);
  // 4 — the free text's own refusal / provider classes (manifest absent or invalid).
  if (f.textClass === "refused") return done("CONTENT_REFUSED", false);
  if (f.textClass === "provider_error" || f.turnFailed) return done("PROVIDER_ERROR", false);
  // 5 — a claim with no file behind it.
  if (manifest && manifest.status === "ok") return done("MEDIA_CLAIMED_MISSING", true);
  if (f.textClass === "media_pending") return done("MEDIA_CLAIMED_MISSING", true);
  // 6 — nothing at all came back.
  if (f.textClass === "empty" && mediaTotal === 0) return done("EMPTY_RESPONSE", false);
  // 7 — a reply we cannot classify: say exactly that, with the evidence in details.
  return done("UNSTRUCTURED_REPLY", false);
}

/**
 * The route audit for a turn that DID produce its media: the manifest's `executed_via` against the demanded
 * route. Returns the violation details to land the job in needs_review with, or null when the manifest is
 * absent (nothing to audit — the old behaviour), silent about its channel, or obedient.
 */
export function routeViolationDetails(input: { stage: string; manifest: JobResultParse; toolRoute: ToolRoute | null | undefined; replyText?: string | null }): JobErrorDetails | null {
  if (input.manifest.state !== "ok" || !input.toolRoute) return null;
  const raw = input.manifest.manifest.executedViaRaw;
  if (raw === null || raw === input.toolRoute) return null;
  return {
    stage: input.stage,
    manifest: "ok",
    manifestStatus: input.manifest.manifest.status,
    manifestCode: input.manifest.manifest.error?.code ?? null,
    replyClass: null,
    mediaSeen: null,
    wantedKind: null,
    toolRoute: input.toolRoute,
    executedVia: input.manifest.manifest.executedVia,
    routeViolation: true,
    retryAfterAt: null,
    replyExcerpt: replyExcerpt(input.replyText),
  };
}
