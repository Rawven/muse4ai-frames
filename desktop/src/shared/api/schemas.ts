import { z } from "zod";
import { ASPECT_RATIOS, CHARACTERS_MAX, DURATION_MAX_S, DURATION_MIN_S, REF_MAX_PER_JOB, REPEAT_MAX, REPEAT_MIN } from "../constants";
import type { ChainPlan, ExtendMode } from "../types";
import { EXTEND_DIRECTIVE_MAX, EXTEND_TARGET_MAX_S, EXTEND_TARGET_MIN_S, EXTEND_TARGET_STEP_S, normaliseDirective } from "../vibes";
import { API_IDEMPOTENCY_MAX, API_LIST_MAX, API_WAIT_MAX_S } from "./constants";
import { ApiError } from "./problem";
import { tl, type Locale } from "../i18n";

// §4.8 request bodies. Unknown fields are refused so typos surface instead of being ignored.

/** The character table, one shape for create and extend (REST and MCP alike). */
const characterTableSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(100),
        reference_id: z.string().min(1).max(100).optional(),
        appearance: z.string().min(1).max(300).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(CHARACTERS_MAX)
  .optional();

export const createJobSchema = z
  .object({
    kind: z.enum(["image", "video"]),
    prompt: z.string(),
    mode: z.enum(["text", "reference", "frames"]).optional(),
    reference_id: z.string().min(1).max(100).optional(),
    reference_asset_id: z.string().min(1).max(100).optional(),
    reference_ids: z.array(z.string().min(1).max(100)).min(1).max(REF_MAX_PER_JOB).optional(),
    /** First/last-frame transition (video only): the two frames as separate role fields, never as a reference group. */
    first_frame_id: z.string().min(1).max(100).optional(),
    last_frame_id: z.string().min(1).max(100).optional(),
    /** Optional video length in seconds; rendered into the message Muse receives (no structured duration input exists). */
    duration_seconds: z.number().int().min(DURATION_MIN_S).max(DURATION_MAX_S).optional(),
    /**
     * Optional execution-path demand: "http" = the direct channel only, "ui" = the Muse web page only — the job
     * is never silently sent on the other path (it fails with the reason recorded when the demanded path cannot
     * take it). Absent or "auto" = the account's own mode decides, exactly as before.
     */
    execution_path: z.enum(["auto", "http", "ui"]).optional(),
    /** Optional video aspect ratio; rendered into the message Muse receives (no structured size input exists). */
    aspect_ratio: z.enum(ASPECT_RATIOS).optional(),
    /**
     * Optional character table (video only): who may appear in the video, as whom, under which rule. A character
     * with a `reference_id` has that picture attached after the job's own references, in array order, and the
     * message names every character's role explicitly; without one the character is a words-only rule.
     */
    characters: characterTableSchema,
    /** Optional POV discipline (video only): the message forbids showing the protagonist and any third-person cut. */
    pov_lock: z.boolean().optional(),
    /**
     * Round 6 — optional tool route for the session agent: "builtin" (default) = the agent must use its own
     * built-in generation tool, in one hop; "muse4ai" = the agent may call Muse4AI back. The route is
     * written into the job's JSON task sheet and the reply manifest's `executed_via` is audited against it.
     */
    tool_route: z.enum(["builtin", "muse4ai"]).optional(),
    repeat: z.number().int().optional(),
    account: z.string().min(1).max(100).optional(),
    site: z.enum(["muse", "vibes"]).optional(),
  })
  .strict();
export type CreateJobBody = z.infer<typeof createJobSchema>;

/** Build 2.0 R109 — the generic Hỏi đáp body. No `repeat`/`mode`/`site` (strict → 400). */
export const chatCreateSchema = z
  .object({
    kind: z.literal("chat"),
    prompt: z.string(),
    attachments: z.array(z.string().min(1).max(100)).max(10).optional(),
    conversation_id: z.string().min(1).max(100).optional(),
    account: z.string().min(1).max(100).optional(),
  })
  .strict();
export type ChatCreateBody = z.infer<typeof chatCreateSchema>;
export interface NormalisedChat {
  kind: "chat";
  prompt: string;
  attachments: string[];
  conversation_id: string | null;
  account: string;
}
/** Defaults filled so equal requests have equal fingerprints (R27). Attachment order is kept (it is what Muse gets). */
export function normaliseChat(b: ChatCreateBody): NormalisedChat {
  return { kind: "chat", prompt: b.prompt, attachments: b.attachments ?? [], conversation_id: b.conversation_id ?? null, account: (b.account ?? "auto").trim() || "auto" };
}

export interface NormalisedCreate {
  kind: "image" | "video";
  mode: "text" | "reference" | "frames";
  prompt: string;
  reference_id: string | null;
  reference_asset_id: string | null;
  /** Present only when the caller sent the array, so single-reference fingerprints stay as before (R27). */
  reference_ids?: string[];
  /** Frames mode only, present only when the caller sent them (R27): the two frame references in role order. */
  first_frame_id?: string;
  last_frame_id?: string;
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  duration_seconds?: number;
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  execution_path?: "auto" | "http" | "ui";
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  aspect_ratio?: (typeof ASPECT_RATIOS)[number];
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  characters?: { name: string; reference_id?: string; appearance?: string }[];
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  pov_lock?: boolean;
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  tool_route?: "builtin" | "muse4ai";
  repeat: number;
  account: string;
  /** Present only for Vibes, so the fingerprint of a Muse request is the same as before rev 6 (R27). */
  site?: "vibes";
}

/**
 * The character-table rules, one implementation for create and extend: a name per character, a picture-less
 * character needs an appearance rule, and one picture plays one role. `taken` holds the ids the request itself
 * already uses as frames/references (an extend request has none), so a character picture cannot double as one.
 */
function validateCharacters(characters: { name: string; reference_id?: string; appearance?: string }[] | undefined, taken: Set<string>): void {
  const seen = new Set<string>();
  for (const c of characters ?? []) {
    if (!c.name.trim()) throw invalid("Mỗi nhân vật cần `name` (tên vai)", "characters");
    if (c.reference_id) {
      if (seen.has(c.reference_id)) throw invalid("Hai nhân vật không dùng chung một `reference_id`", "characters");
      if (taken.has(c.reference_id)) throw invalid("`reference_id` của nhân vật trùng với ảnh khung/ảnh tham chiếu của lượt", "characters");
      seen.add(c.reference_id);
    } else if (!c.appearance) {
      throw invalid("Nhân vật không có `reference_id` cần `appearance` (quy tắc xuất hiện)", "characters");
    }
  }
}

/** Fills defaults so equal requests have equal fingerprints (R27). Range checks for repeat live here (R11). */
export function normaliseCreate(b: CreateJobBody): NormalisedCreate {
  // First/last-frame transition: the two frames arrive as separate role fields and are normalised into mode
  // "frames" with reference_ids in role order [first, last]. They never mix with the reference fields — a frame
  // sent as a plain reference is exactly the failure this mode exists to prevent.
  const hasFirst = b.first_frame_id !== undefined;
  const hasLast = b.last_frame_id !== undefined;
  if (hasFirst !== hasLast) throw invalid("Chế độ khung đầu/cuối (frames) cần cả `first_frame_id` và `last_frame_id`", hasFirst ? "last_frame_id" : "first_frame_id");
  // Character table + POV lock (video only): validated here, before the mode split, so every mode obeys the same
  // rules. A character's picture must be that character's alone — shared with another character, or reused as a
  // frame/reference, the message could not name one unambiguous role per attachment.
  if (b.characters !== undefined || b.pov_lock !== undefined) {
    if (b.kind !== "video") throw invalid("`characters`/`pov_lock` chỉ dùng cho video", b.characters !== undefined ? "characters" : "pov_lock");
    if (b.site === "vibes") throw invalid("`characters`/`pov_lock` chỉ có trên Muse", "characters");
    const taken = new Set<string>([b.first_frame_id, b.last_frame_id, b.reference_id, ...(b.reference_ids ?? [])].filter((x): x is string => !!x));
    validateCharacters(b.characters, taken);
  }
  if (hasFirst) {
    if (b.kind !== "video") throw invalid("`first_frame_id`/`last_frame_id` chỉ dùng cho video", "first_frame_id");
    if (b.mode !== undefined && b.mode !== "frames") throw invalid("`first_frame_id`/`last_frame_id` chỉ đi với mode \"frames\"", "mode");
    if (b.reference_id || b.reference_asset_id || b.reference_ids) throw invalid("Không gửi `reference_id`/`reference_ids`/`reference_asset_id` kèm `first_frame_id`/`last_frame_id`", "first_frame_id");
    if (b.site === "vibes") throw invalid("Chế độ khung đầu/cuối (frames) chỉ có trên Muse", "first_frame_id");
    const repeat = b.repeat ?? 1;
    if (repeat < REPEAT_MIN || repeat > REPEAT_MAX) throw invalid(`Số lần lặp phải từ ${REPEAT_MIN} đến ${REPEAT_MAX}`, "repeat");
    return {
      kind: b.kind,
      mode: "frames",
      prompt: b.prompt,
      reference_id: null,
      reference_asset_id: null,
      reference_ids: [b.first_frame_id!, b.last_frame_id!],
      first_frame_id: b.first_frame_id,
      last_frame_id: b.last_frame_id,
      ...(b.duration_seconds !== undefined ? { duration_seconds: b.duration_seconds } : {}),
      ...(b.execution_path !== undefined ? { execution_path: b.execution_path } : {}),
      ...(b.aspect_ratio !== undefined ? { aspect_ratio: b.aspect_ratio } : {}),
      ...(b.characters !== undefined ? { characters: b.characters } : {}),
      ...(b.pov_lock !== undefined ? { pov_lock: b.pov_lock } : {}),
      ...(b.tool_route !== undefined ? { tool_route: b.tool_route } : {}),
      repeat,
      account: (b.account ?? "auto").trim() || "auto",
    };
  }
  if (b.mode === "frames") throw invalid("Mode \"frames\" cần `first_frame_id` và `last_frame_id`", "mode");
  if (b.duration_seconds !== undefined && b.kind !== "video") throw invalid("`duration_seconds` chỉ dùng cho video", "duration_seconds");
  if (b.aspect_ratio !== undefined && b.kind !== "video") throw invalid("`aspect_ratio` chỉ dùng cho video", "aspect_ratio");
  const ids = b.reference_ids ?? (b.reference_id ? [b.reference_id] : []);
  const hasRef = !!(ids.length || b.reference_asset_id);
  if (b.reference_id && b.reference_asset_id) throw invalid("Chỉ gửi một trong `reference_id` hoặc `reference_asset_id`", "reference_id");
  if (b.reference_ids && (b.reference_id || b.reference_asset_id)) throw invalid("`reference_ids` không dùng kèm `reference_id` hoặc `reference_asset_id`", "reference_ids");
  const mode = b.mode ?? (hasRef ? "reference" : "text");
  if (mode === "reference" && !hasRef) throw invalid("Chế độ “Từ ảnh” cần `reference_id` hoặc `reference_asset_id`", "mode");
  if (mode === "text" && hasRef) throw invalid("Chế độ “Từ chữ” không dùng ảnh tham chiếu", "mode");
  if (b.reference_ids && b.reference_ids.length > REF_MAX_PER_JOB) throw invalid(`Nhiều nhất ${REF_MAX_PER_JOB} ảnh tham chiếu cho một lượt`, "reference_ids");
  const repeat = b.repeat ?? 1;
  if (repeat < REPEAT_MIN || repeat > REPEAT_MAX) throw invalid(`Số lần lặp phải từ ${REPEAT_MIN} đến ${REPEAT_MAX}`, "repeat");
  return {
    kind: b.kind,
    mode,
    prompt: b.prompt,
    reference_id: b.reference_id ?? null,
    reference_asset_id: b.reference_asset_id ?? null,
    // Only when the caller sent the array, so a single-reference request keeps the fingerprint it had before (R27).
    ...(b.reference_ids ? { reference_ids: ids } : {}),
    ...(b.duration_seconds !== undefined ? { duration_seconds: b.duration_seconds } : {}),
    ...(b.execution_path !== undefined ? { execution_path: b.execution_path } : {}),
    ...(b.aspect_ratio !== undefined ? { aspect_ratio: b.aspect_ratio } : {}),
    ...(b.characters !== undefined ? { characters: b.characters } : {}),
    ...(b.pov_lock !== undefined ? { pov_lock: b.pov_lock } : {}),
    ...(b.tool_route !== undefined ? { tool_route: b.tool_route } : {}),
    repeat,
    account: (b.account ?? "auto").trim() || "auto",
    ...(b.site === "vibes" ? { site: "vibes" as const } : {}),
  };
}

// ---------------------------------------------------------------- Kéo dài (R53)
export const extendSchema = z
  .object({
    mode: z.enum(["auto", "directive"]).optional(),
    directive: z.string().max(EXTEND_DIRECTIVE_MAX * 4).optional(),
    times: z.number().int().optional(),
    target_seconds: z.number().int().optional(),
    /**
     * Optional character table (Muse chains only): the standing cast every step's message names — same shape
     * and rules as on create. An extend send carries no attachments, so a pictured character is named by words
     * (name + rule), never by attachment position.
     */
    characters: characterTableSchema,
    /** Optional POV discipline (Muse chains only): every step's message carries the POV paragraph. */
    pov_lock: z.boolean().optional(),
    /**
     * Optional execution-path demand (Muse chains only): a guard, not a steering wheel — a step runs on the
     * path that made its source, so a demand for the other path is refused at creation, never silently rerouted.
     */
    execution_path: z.enum(["auto", "http", "ui"]).optional(),
    /** Round 6 — optional tool route (Muse chains only): every step's task sheet carries it; default "builtin". */
    tool_route: z.enum(["builtin", "muse4ai"]).optional(),
  })
  .strict();
export type ExtendBody = z.infer<typeof extendSchema>;

export interface NormalisedExtend {
  asset_id: string;
  mode: ExtendMode;
  directive: string | null;
  plan: ChainPlan;
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  characters?: { name: string; reference_id?: string; appearance?: string }[];
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  pov_lock?: boolean;
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  execution_path?: "auto" | "http" | "ui";
  /** Present only when the caller sent it, so fingerprints of requests without it stay as before (R27). */
  tool_route?: "builtin" | "muse4ai";
}

/** Exactly one of times / target_seconds (neither = times 1); directive only for mode "directive". */
export function normaliseExtend(assetId: string, b: ExtendBody, maxSteps: number): NormalisedExtend {
  const mode = b.mode ?? "auto";
  if (b.times !== undefined && b.target_seconds !== undefined) throw invalid("Chỉ gửi một trong `times` hoặc `target_seconds`", "times");
  const plan: ChainPlan = b.target_seconds !== undefined ? { type: "target", value: b.target_seconds } : { type: "steps", value: b.times ?? 1 };
  if (plan.type === "steps" && (plan.value < 1 || plan.value > maxSteps)) throw invalid(`\`times\` phải từ 1 đến ${maxSteps} (tối đa mỗi chuỗi trong Cài đặt)`, "times");
  if (plan.type === "target" && (plan.value < EXTEND_TARGET_MIN_S || plan.value > EXTEND_TARGET_MAX_S || plan.value % EXTEND_TARGET_STEP_S !== 0)) {
    throw invalid(`\`target_seconds\` phải từ ${EXTEND_TARGET_MIN_S} đến ${EXTEND_TARGET_MAX_S}, bước ${EXTEND_TARGET_STEP_S}`, "target_seconds");
  }
  if (mode === "auto" && b.directive !== undefined && normaliseDirective(b.directive)) throw invalid("Chế độ \"auto\" không dùng `directive` — dùng mode \"directive\"", "directive");
  const directive = mode === "directive" ? normaliseDirective(b.directive) : null;
  if (mode === "directive" && !directive) throw invalid("Chế độ \"directive\" cần `directive` (mô tả đoạn kéo dài)", "directive");
  if (directive && directive.length > EXTEND_DIRECTIVE_MAX) throw invalid(`\`directive\` tối đa ${EXTEND_DIRECTIVE_MAX} ký tự`, "directive");
  // The chain's standing demands obey the create-side character rules; an extend request has no frames or
  // references of its own, so the taken set is empty.
  if (b.characters !== undefined || b.pov_lock !== undefined) validateCharacters(b.characters, new Set());
  return {
    asset_id: assetId,
    mode,
    directive,
    plan,
    ...(b.characters !== undefined ? { characters: b.characters } : {}),
    ...(b.pov_lock !== undefined ? { pov_lock: b.pov_lock } : {}),
    ...(b.execution_path !== undefined ? { execution_path: b.execution_path } : {}),
    ...(b.tool_route !== undefined ? { tool_route: b.tool_route } : {}),
  };
}

function invalid(detail: string, path: string): ApiError {
  return new ApiError(400, "invalid_request", detail, { errors: [{ path, message: detail }] });
}

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const errors = r.error.issues.slice(0, 10).map((i) => ({ path: i.path.join(".") || "(body)", message: issueText(i) }));
  const detailFor = (locale: Locale) => tl(locale, "Yêu cầu không hợp lệ: {value}", { value: errors.map((e) => `${e.path} — ${tl(locale, e.message)}`).join("; ") });
  throw new ApiError(400, "invalid_request", detailFor("vi"), { errors, detailFor });
}

function issueText(i: z.core.$ZodIssue): string {
  switch (i.code) {
    case "invalid_type":
      return `cần kiểu ${i.expected}`;
    case "invalid_value":
      return `chỉ nhận ${i.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "unrecognized_keys":
      return `trường không hỗ trợ: ${i.keys.join(", ")}`;
    case "too_big":
      return `quá dài/lớn (tối đa ${String(i.maximum)})`;
    case "too_small":
      return `quá ngắn/nhỏ (tối thiểu ${String(i.minimum)})`;
    default:
      return i.message;
  }
}

/** R27 — 1–100 printable ASCII characters (space included; HTTP already trims the ends of a header value). */
export const IDEMPOTENCY_RE = /^[\x20-\x7e]+$/;

export function checkIdempotencyKey(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v || v.length > API_IDEMPOTENCY_MAX || !IDEMPOTENCY_RE.test(v)) {
    throw new ApiError(400, "invalid_request", `Idempotency-Key phải gồm 1–${API_IDEMPOTENCY_MAX} ký tự ASCII in được`, { errors: [{ path: "Idempotency-Key", message: "sai định dạng" }] });
  }
  return v;
}

/**
 * Build 3.4 — REST accepts the MCP-style `request_id` in a POST /v1/jobs body as the idempotency key (the Agent Skill
 * names it for both), so one recipe works on either surface. The header wins when equal; two different keys are refused.
 */
export function bodyRequestId(body: unknown, header: string | null): { body: unknown; idem: string | null } {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("request_id" in body)) return { body, idem: header };
  const { request_id, ...rest } = body as Record<string, unknown>;
  const v = checkIdempotencyKey(typeof request_id === "string" ? request_id : request_id === undefined ? undefined : "");
  if (header !== null && v !== header) throw new ApiError(400, "invalid_request", "`request_id` khác Idempotency-Key — chỉ gửi một khoá", { errors: [{ path: "request_id", message: "khác Idempotency-Key" }] });
  return { body: rest, idem: v };
}

/** Integer query parameter within [min, max]; missing → default. */
export function intParam(raw: string | null, name: string, min: number, max: number, dflt: number): number {
  if (raw === null || raw === "") return dflt;
  if (!/^\d+$/.test(raw)) throw new ApiError(400, "invalid_request", `\`${name}\` phải là số nguyên ${min}–${max}`, { errors: [{ path: name, message: "không phải số nguyên" }] });
  const n = Number(raw);
  if (n < min || n > max) throw new ApiError(400, "invalid_request", `\`${name}\` phải trong khoảng ${min}–${max}`, { errors: [{ path: name, message: "ngoài khoảng" }] });
  return n;
}

export const waitParam = (raw: string | null) => intParam(raw, "wait", 0, API_WAIT_MAX_S, 0);
export const limitParam = (raw: string | null, dflt: number) => intParam(raw, "limit", 1, API_LIST_MAX, dflt);

/** MCP tool arguments (validated the same way; errors become tool results with isError). */
export const mcpGenerateSchema = z
  .object({
    kind: z.enum(["image", "video"]),
    prompt: z.string(),
    reference_image_base64: z.string().max(11_200_000).optional(),
    reference_id: z.string().min(1).max(100).optional(),
    reference_asset_id: z.string().min(1).max(100).optional(),
    reference_ids: z.array(z.string().min(1).max(100)).min(1).max(REF_MAX_PER_JOB).optional(),
    first_frame_id: z.string().min(1).max(100).optional(),
    last_frame_id: z.string().min(1).max(100).optional(),
    duration_seconds: z.number().int().min(DURATION_MIN_S).max(DURATION_MAX_S).optional(),
    execution_path: z.enum(["auto", "http", "ui"]).optional(),
    aspect_ratio: z.enum(ASPECT_RATIOS).optional(),
    characters: characterTableSchema,
    pov_lock: z.boolean().optional(),
    tool_route: z.enum(["builtin", "muse4ai"]).optional(),
    repeat: z.number().int().optional(),
    account: z.string().min(1).max(100).optional(),
    site: z.enum(["muse", "vibes"]).optional(),
    request_id: z.string().min(1).max(API_IDEMPOTENCY_MAX).regex(/^[\x20-\x7e]+$/, "chỉ ký tự ASCII in được").optional(),
    wait_seconds: z.number().int().min(0).max(API_WAIT_MAX_S).optional(),
  })
  .strict();

export const mcpExtendSchema = z
  .object({
    asset_id: z.string().min(1).max(100).optional(),
    conversation_id: z.string().min(1).max(100).optional(),
    mode: z.enum(["auto", "directive"]).optional(),
    directive: z.string().max(EXTEND_DIRECTIVE_MAX * 4).optional(),
    times: z.number().int().optional(),
    target_seconds: z.number().int().optional(),
    characters: characterTableSchema,
    pov_lock: z.boolean().optional(),
    execution_path: z.enum(["auto", "http", "ui"]).optional(),
    tool_route: z.enum(["builtin", "muse4ai"]).optional(),
    request_id: z.string().min(1).max(API_IDEMPOTENCY_MAX).regex(/^[\x20-\x7e]+$/, "chỉ ký tự ASCII in được").optional(),
    wait_seconds: z.number().int().min(0).max(API_WAIT_MAX_S).optional(),
  })
  .strict()
  .refine((a) => (a.asset_id === undefined) !== (a.conversation_id === undefined), { message: "gửi đúng một trong asset_id hoặc conversation_id", path: ["asset_id"] });
export const mcpGetExtendSchema = z.object({ chain_id: z.string().min(1).max(100), wait_seconds: z.number().int().min(0).max(API_WAIT_MAX_S).optional() }).strict();

/** Build 2.0 R110 — muse_chat: attachments by reference id or inline (≤ 4 inline files, ≤ 8 MiB decoded). */
export const mcpChatSchema = z
  .object({
    prompt: z.string(),
    attachments: z
      .array(
        z.union([
          z.object({ reference_id: z.string().min(1).max(100) }).strict(),
          z.object({ filename: z.string().min(1).max(300), mime: z.string().max(100).optional(), data_base64: z.string().max(11_200_000) }).strict(),
        ]),
      )
      .max(10)
      .optional(),
    conversation_id: z.string().min(1).max(100).optional(),
    account: z.string().min(1).max(100).optional(),
    request_id: z.string().min(1).max(API_IDEMPOTENCY_MAX).regex(/^[\x20-\x7e]+$/, "chỉ ký tự ASCII in được").optional(),
    wait_seconds: z.number().int().min(0).max(API_WAIT_MAX_S).optional(),
  })
  .strict();
export const mcpGetJobSchema = z.object({ job_id: z.string().min(1).max(100), wait_seconds: z.number().int().min(0).max(API_WAIT_MAX_S).optional() }).strict();
export const mcpListSchema = z
  .object({
    status: z.enum(["queued", "running", "needs_review", "succeeded", "failed", "cancelled"]).optional(),
    limit: z.number().int().min(1).max(API_LIST_MAX).optional(),
    cursor: z.string().max(40).optional(),
  })
  .strict();
export const mcpCancelSchema = z.object({ job_id: z.string().min(1).max(100) }).strict();

/**
 * Resolving a job that waits in `needs_review` (REST POST /v1/jobs/{id}/approve body; the body may be omitted).
 * The resolutions are the app's own review outcomes (coordinator.resolveReview): "import" picks up the result
 * Muse already made, "resend" queues the job again, "dismiss" cancels it. Omitted = "import" when the job has
 * a Muse-side reference to pick up, else "resend".
 */
export const approveJobBodySchema = z.object({ resolution: z.enum(["import", "resend", "dismiss"]).optional() }).strict();
export const mcpApproveJobSchema = z
  .object({
    job_id: z.string().min(1).max(100),
    resolution: z.enum(["import", "resend", "dismiss"]).optional(),
    wait_seconds: z.number().int().min(0).max(API_WAIT_MAX_S).optional(),
  })
  .strict();
export type ReviewResolution = "import" | "resend" | "dismiss";
/** Build 4.1 AC-CLN-08 — `muse_delete_output`. */
export const mcpDeleteOutputSchema = z.object({ asset_id: z.string().min(1).max(100) }).strict();
export const mcpStatusSchema = z.object({}).strict();

/**
 * Round 7 — a manual write to the rolling video-quota ledger (REST POST /v1/quota/adjust body and the
 * `muse_quota` tool's arguments share this shape). Every field is optional except `account`; a call may
 * combine several corrections and applies them in the order record → set_used → budget → exhausted_until.
 * `exhausted_until` takes an ISO-8601 string or epoch milliseconds; null clears the calibration.
 */
export const quotaAdjustSchema = z
  .object({
    account: z.string().min(1).max(100),
    record: z
      .object({
        count: z.number().int().min(1).max(1000).optional(),
        at: z.number().int().positive().optional(),
        note: z.string().max(300).optional(),
      })
      .strict()
      .optional(),
    set_used: z.number().int().min(0).max(100_000).optional(),
    budget: z.number().int().min(1).max(100_000).nullable().optional(),
    exhausted_until: z.union([z.string().min(1).max(64), z.number().int().positive(), z.null()]).optional(),
    note: z.string().max(300).optional(),
  })
  .strict();
export type QuotaAdjust = z.infer<typeof quotaAdjustSchema>;
/** `muse_quota` with no adjustment fields is a read; `account` is required only when a field is written. */
export const mcpQuotaSchema = quotaAdjustSchema.partial({ account: true });
