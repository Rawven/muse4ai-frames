import type { ErrorClass, ToolRoute } from "./types";

/**
 * Round 6 — the structured result manifest of a Muse session turn (`muse4ai.job_result/1`).
 *
 * The message Muse4AI sends asks the session agent to END its reply with one fenced JSON block in this
 * schema (see shared/messageText `resultManifestBlock`). The manifest is the FIRST signal a runner reads
 * when a turn finishes: what it claims (produced files / a classified failure / the tool route it actually
 * used) decides the outcome before any free-text guessing. It is a request, not a guarantee — the agent is
 * a general agent — so a missing or malformed block is itself a classified outcome (UNSTRUCTURED_REPLY),
 * and the manifest's file list is only ever a locator hint: files are still collected, downloaded and
 * validated by the existing media pipeline, never trusted from the list alone.
 */
export const JOB_RESULT_SCHEMA = "muse4ai.job_result/1";

/** The failure classes a manifest may report; anything else makes the manifest invalid (not “some other code”). */
export const MANIFEST_ERROR_CODES = ["quota_exhausted", "content_refused", "provider_error", "no_media", "timeout"] as const;
export type ManifestErrorCode = (typeof MANIFEST_ERROR_CODES)[number];

export interface JobResultFile {
  role: string;
  name: string;
  bytes: number | null;
}

export interface JobResultManifest {
  status: "ok" | "failed";
  /** The kind the agent says it worked on ("image" | "video"), when it named one. */
  kind: string | null;
  files: JobResultFile[];
  /** The tool route the agent says it actually used (raw value kept: an invented value is itself evidence). */
  executedVia: ToolRoute | null;
  executedViaRaw: string | null;
  error: {
    code: ManifestErrorCode;
    message: string | null;
    retryable: boolean | null;
    /** Seconds until a retry makes sense, as the agent reported them. */
    retryAfterS: number | null;
    /** The reset moment the agent reported (epoch ms), when it named a parseable one. */
    resetAt: number | null;
  } | null;
}

export type JobResultParse = { state: "ok"; manifest: JobResultManifest } | { state: "missing" } | { state: "invalid"; excerpt: string };

const FENCE_RE = /```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]*?)```/g;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateManifest(obj: Record<string, unknown>): JobResultManifest | null {
  const status = obj.status;
  if (status !== "ok" && status !== "failed") return null;
  const kind = typeof obj.kind === "string" ? obj.kind : null;
  const files: JobResultFile[] = [];
  if (obj.files !== undefined) {
    if (!Array.isArray(obj.files)) return null;
    for (const f of obj.files) {
      if (!isRecord(f) || typeof f.name !== "string" || !f.name) return null;
      files.push({
        role: typeof f.role === "string" ? f.role : "result",
        name: f.name,
        bytes: typeof f.bytes === "number" && Number.isFinite(f.bytes) ? f.bytes : null,
      });
    }
  }
  const executedViaRaw = typeof obj.executed_via === "string" ? obj.executed_via : null;
  const executedVia: ToolRoute | null = executedViaRaw === "builtin" || executedViaRaw === "muse4ai" ? executedViaRaw : null;
  let error: JobResultManifest["error"] = null;
  if (status === "failed") {
    if (!isRecord(obj.error)) return null;
    const code = obj.error.code;
    if (typeof code !== "string" || !(MANIFEST_ERROR_CODES as readonly string[]).includes(code)) return null;
    const resetRaw = typeof obj.error.reset_at === "string" ? Date.parse(obj.error.reset_at) : NaN;
    error = {
      code: code as ManifestErrorCode,
      message: typeof obj.error.message === "string" ? obj.error.message : null,
      retryable: typeof obj.error.retryable === "boolean" ? obj.error.retryable : null,
      retryAfterS: typeof obj.error.retry_after_s === "number" && Number.isFinite(obj.error.retry_after_s) && obj.error.retry_after_s >= 0 ? obj.error.retry_after_s : null,
      resetAt: Number.isFinite(resetRaw) ? resetRaw : null,
    };
  } else if (obj.error !== undefined && obj.error !== null) {
    return null; // "ok" with an error object is a contradiction — not a manifest we can act on.
  }
  return { status, kind, files, executedVia, executedViaRaw, error };
}

/**
 * Find the turn's result manifest: the LAST fenced block whose JSON carries our schema id (a reply may quote
 * other JSON; only the schema id marks ours). A block that names the schema but does not parse or validate
 * is `invalid`, never silently `missing` — the agent tried to answer in structure and failed, which is a
 * different fact from it not trying at all.
 */
export function parseJobResult(text: string): JobResultParse {
  const t = String(text ?? "");
  const bodies: string[] = [];
  for (const m of t.matchAll(FENCE_RE)) bodies.push(m[1]);
  for (let i = bodies.length - 1; i >= 0; i--) {
    const body = bodies[i].trim();
    if (!body.startsWith("{")) {
      if (body.includes("muse4ai.job_result")) return { state: "invalid", excerpt: body.slice(0, 200) };
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(body);
    } catch {
      if (body.includes("muse4ai.job_result")) return { state: "invalid", excerpt: body.slice(0, 200) };
      continue;
    }
    if (!isRecord(obj) || obj.schema !== JOB_RESULT_SCHEMA) continue;
    const manifest = validateManifest(obj);
    return manifest ? { state: "ok", manifest } : { state: "invalid", excerpt: body.slice(0, 200) };
  }
  return { state: "missing" };
}

/** How a manifest's self-reported failure class lands on the app's closed error enum. */
export function manifestErrorClass(code: ManifestErrorCode): ErrorClass {
  switch (code) {
    case "quota_exhausted":
      return "QUOTA_LIMIT";
    case "content_refused":
      return "CONTENT_REFUSED";
    case "provider_error":
      return "PROVIDER_ERROR";
    case "no_media":
    case "timeout":
      return "UNKNOWN";
  }
}
