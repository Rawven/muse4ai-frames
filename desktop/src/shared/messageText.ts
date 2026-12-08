import type { JobCharacter, JobKind, JobMode, ToolRoute } from "./types";

/**
 * The character / POV paragraphs of a message sent to Muse (spec: API `characters` / `pov_lock`). A Muse turn
 * is text + attachments, so there is no structured cast input on either path: the message names every
 * character's role explicitly. These renderers are shared by the generate templates (adapter selectors) and the
 * extend template (museExtend), so a chain step states the cast in exactly the same words as a generate job.
 */

/** One character as the message names them: `attachment` is the 1-based position of their picture, null = words only. */
export interface CharacterDirective {
  name: string;
  appearance: string | null;
  attachment: number | null;
}

/**
 * Resolve stored characters to message directives. Character pictures are stored AFTER the job's own references
 * (frames first, then references, then characters in array order), so a pictured character's position counts back
 * from the end of the attachment list; a character without a picture takes no attachment slot.
 */
export function characterDirectives(characters: JobCharacter[] | null | undefined, totalAttachments: number): CharacterDirective[] {
  if (!characters?.length) return [];
  const pictured = characters.filter((c) => c.referenceId).length;
  let seen = 0;
  return characters.map((c) => {
    if (!c.referenceId) return { name: c.name, appearance: c.appearance, attachment: null };
    seen += 1;
    return { name: c.name, appearance: c.appearance, attachment: totalAttachments - pictured + seen };
  });
}

/**
 * The same table with no attachment slots at all: an extend step sends one text (no attachments — the source
 * video is already in the conversation), so even a pictured character is named by words alone. The sent text
 * never claims an attachment that is not there.
 */
export function wordsOnlyDirectives(characters: JobCharacter[] | null | undefined): CharacterDirective[] {
  if (!characters?.length) return [];
  return characters.map((c) => ({ name: c.name, appearance: c.appearance, attachment: null }));
}

/** The rule a pictured character gets when the caller named no appearance rule of their own. */
export const DEFAULT_CHARACTER_RULE = "whenever this character appears on screen it must be this exact person — do not generate any other person in their place";

/**
 * The character paragraph of a video message: every named character gets one explicit line — pictured characters
 * are bound to their attachment position, picture-less characters are a words-only rule (e.g. a voice that must
 * never appear). Empty when no character is named, so messages without characters stay byte-identical.
 */
export function characterBlock(characters: CharacterDirective[] | null | undefined): string {
  if (!characters?.length) return "";
  return characters
    .map((c) => {
      const rule = c.appearance ?? DEFAULT_CHARACTER_RULE;
      const line = c.attachment ? `Attached image ${c.attachment} is ${c.name}: ${rule}` : `${c.name}: ${rule}`;
      return /[.!?…。]$/.test(line) ? ` ${line}` : ` ${line}.`;
    })
    .join("");
}

/** The POV discipline paragraph (`pov_lock`): the camera is the protagonist's eyes, nobody steps into frame. */
export function povBlock(povLock: boolean | null | undefined): string {
  return povLock
    ? " Point-of-view lock: the camera is the protagonist's eyes — the protagonist's body and face must never appear in any frame, the video must never cut to a third-person view, and no other person may appear on screen."
    : "";
}

// ------------------------------------------------------------------ round 6: the JSON task sheet
/**
 * Round 6 — the structured half of a message to the session agent. The prose of a generate/extend message
 * is now only a wrapper (a one-line summary naming the action and the caller's prompt); every parameter
 * that decides the work — kind, mode, prompt, each attachment's role, duration, aspect ratio, the cast,
 * the POV lock, and the TOOL ROUTE — travels in one fenced JSON task sheet (`muse4ai.task/1`), with the
 * same field names the agent API uses (duration_seconds, aspect_ratio, pov_lock, tool_route), so one
 * vocabulary runs caller → Muse4AI → session agent. The reply comes back the same way: a JSON result
 * manifest (`muse4ai.job_result/1`, parsed by shared/museResult) whose `executed_via` is audited against
 * the sheet's `tool_route`.
 */
export interface TaskSheetReference {
  /** 1-based position in the turn's attachment list. */
  attachment: number;
  role: "first_frame" | "last_frame" | "reference" | "source_video" | "character";
  /** For role "character": whose picture this is. */
  name?: string;
}

export interface TaskSheetCharacter {
  name: string;
  /** 1-based attachment position of the character's picture; absent = words only (no picture sent). */
  attachment?: number;
  /** The appearance rule in force (the caller's, or the default rule when they named none). */
  appearance: string;
}

export interface TaskSheet {
  schema: "muse4ai.task/1";
  operation: "generate" | "extend";
  kind: JobKind;
  mode?: JobMode;
  prompt: string;
  tool_route: ToolRoute;
  references?: TaskSheetReference[];
  duration_seconds?: number;
  aspect_ratio?: string;
  characters?: TaskSheetCharacter[];
  pov_lock?: boolean;
  /** Extend only: the durable locator of the video being continued. */
  source?: string;
  output: { kind: "image" | "video"; count: 1 };
}

/** The tool-route obedience rule, stated once next to every task sheet. */
export const TOOL_ROUTE_RULE =
  "Tool route (mandatory): the task sheet's \"tool_route\" names the generation tool you must use for this task. " +
  "\"builtin\" means use your own built-in generation tool directly — do NOT call Muse4AI or any external generation service for this task. " +
  "\"muse4ai\" means call Muse4AI for it. " +
  "Report the channel you actually used as \"executed_via\" in the result manifest.";

/** The result-manifest requirement appended to every generate/extend message (never to chat). */
export function resultManifestBlock(kind: "image" | "video"): string {
  const ok = `{"schema":"muse4ai.job_result/1","status":"ok","kind":"${kind}","files":[{"role":"result","name":"<the file name you produced>","bytes":<its size in bytes>}],"executed_via":"builtin","error":null}`;
  const failed = `{"schema":"muse4ai.job_result/1","status":"failed","kind":"${kind}","files":[],"executed_via":"builtin","error":{"code":"<class>","message":"<one short line>","retryable":true,"retry_after_s":null,"reset_at":null}}`;
  return (
    "Result manifest (mandatory): end your reply with ONE fenced JSON block in exactly this shape. " +
    `If you produced the file: ${ok} — and still attach the file itself to your reply as usual (the manifest names it, it does not replace it). ` +
    `If you could not produce it: ${failed} where <class> is "quota_exhausted" when a usage limit blocks you (then set "reset_at" to the reset time if you know it), ` +
    "\"content_refused\" when policy blocks the request, \"provider_error\" when the generation service itself failed, " +
    "\"no_media\" when you finished without producing a file, or \"timeout\" when generation did not finish in time. " +
    "\"executed_via\" must name the channel you actually used: \"builtin\" or \"muse4ai\"."
  );
}

/**
 * The whole structured tail of a message: the fenced task sheet, the route rule, the manifest requirement.
 * The prose lead stays in front of it as the human-readable summary; where the two differ, the sheet wins —
 * the tail says so itself.
 */
export function taskSheetText(sheet: TaskSheet): string {
  return (
    `\n\nTask sheet (JSON) — the authoritative form of this task; where the summary above and this sheet differ, follow the sheet:\n` +
    "```muse4ai-task\n" +
    JSON.stringify(sheet) +
    "\n```\n" +
    TOOL_ROUTE_RULE +
    "\n" +
    resultManifestBlock(sheet.output.kind)
  );
}

/** The sheet's character table from message directives: the effective rule, bound to its attachment when pictured. */
export function sheetCharacters(characters: CharacterDirective[] | null | undefined): TaskSheetCharacter[] {
  if (!characters?.length) return [];
  return characters.map((c) => ({
    name: c.name,
    ...(c.attachment ? { attachment: c.attachment } : {}),
    appearance: c.appearance ?? DEFAULT_CHARACTER_RULE,
  }));
}
