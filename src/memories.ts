/**
 * Bookmarked memories: moments a character carries with them.
 *
 * A summary keeps *that* something happened and loses what it was like.
 * A bookmark keeps the moment itself: a passage of a message, word for
 * word, held by one or more of the cast, with one line in the holder's
 * voice about why it mattered. You pick the moments; the agent can draft
 * the line for you to edit.
 *
 * They go into the prompt through the chat's "What comes to mind" block.
 * Each memory is off, on (its line comes back), or full (its line and the
 * passage word for word). Only memories held by someone onstage go in, so
 * an offstage character's memories stay out with the rest of their card.
 * The words are framed as the characters' own memories surfacing, already
 * lived, with a reminder not to quote them back: verbatim text in the
 * prompt is easy for a model to parrot. Each line reads "Rumi remembers:",
 * not "Rumi:", so a first-person line can't pass for something said now.
 *
 * A memory points at its message by seq, the way the story so far does:
 * a branch keeps the memories from before it branched, and rewinding past
 * a memory's message removes the memory with it.
 */

import type { Memory, Recall } from "./types.ts";

export const MEMORIES_TITLE = "What comes to mind";

/** How the block opens, before the memories. */
export const MEMORIES_LEAD =
  "Moments these characters have already lived, earlier in this story, as each of them remembers it now. They are memories, not dialogue and not new events. Let them color what each one notices, feels, says or holds back, under the surface; never quote them, retell them or have anyone say these lines aloud.";

export const RECALLS: Recall[] = ["off", "on", "full"];

/** The longest passage a memory keeps, in characters (about 300 words). */
export const MAX_QUOTE = 2000;
/** The longest line about why it mattered. */
export const MAX_WHY = 600;

/** "Rumi", "Rumi and Mira", "Rumi, Mira and Zoey". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The text of "What comes to mind" (without its heading): the lead, then a
 * line per memory that's on and held by someone onstage. "" when none is.
 */
export function memoriesText(memories: Memory[], names: Map<string, string>, onstage: Set<string>): string {
  const lines: string[] = [];
  for (const m of memories) {
    if (m.recall === "off") continue;
    const who = m.holders.filter((id) => onstage.has(id) && names.has(id)).map((id) => names.get(id)!);
    if (!who.length) continue;
    const why = m.why.trim();
    const full = m.recall === "full";
    if (!why && !full) continue;
    const remember = `${joinNames(who)} remember${who.length === 1 ? "s" : ""}`;
    let line = why ? `- ${remember}: ${why}` : `- ${remember} this moment:`;
    if (full) {
      const quoted = m.quote
        .trim()
        .split("\n")
        .map((l) => `  > ${l}`.trimEnd())
        .join("\n");
      line += why ? `\n  The moment, as it happened then:\n${quoted}` : `\n${quoted}`;
    }
    lines.push(line);
  }
  return lines.length ? `${MEMORIES_LEAD}\n\n${lines.join("\n")}` : "";
}
