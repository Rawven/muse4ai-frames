import type { JobCharacter } from "./types";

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
