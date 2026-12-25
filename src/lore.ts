/**
 * Lore notes: short facts that wait outside the prompt until they matter.
 *
 * A note is a name ("Orla", "Pier Nine") and a few lines about it: a
 * supporting character, a place, a birthday, how some magic works. It
 * costs nothing while it's asleep. It wakes when its name or one of its
 * cue words comes up in the messages or in "Right now", and stays for
 * `stay` turns after the last mention, so the next lines still have it. It
 * can also be on by hand (always sent) or off.
 *
 * Nothing about being awake is stored: it's worked out from the messages
 * that are about to be sent, so a reroll, a rewind or a branch is always
 * right. (src/turns.ts says what a turn is.)
 *
 * Lore is what's true now; a bookmarked memory (src/memories.ts) is how
 * someone felt a moment. And a fact in the prompt reads to a model like
 * something everyone knows, so each note can say who knows it, and the
 * block opens by saying that being listed isn't being known.
 *
 * To the agent a note is one text: a few "Key: value" lines, a blank line,
 * then the note (`loreText`, `parseLoreText`).
 */

import { shortenVisuals } from "../public/js/visuals.js";
import { ValidationError } from "./errors.ts";
import { joinNames } from "./memories.ts";
import { repliesAfter } from "./turns.ts";
import type { LoreNote, LoreWake, Message } from "./types.ts";

export const LORE_TITLE = "Lore";

/** How the block opens, before the notes. */
export const LORE_LEAD =
  "Facts about people, places and things that matter right now, for you as the narrator. Stay true to them where they come up, and don't bring one up just because it's listed. Being listed here doesn't mean anyone knows it: a character knows only what the story has shown or told them, or what a note says they know.";

export const WAKES: LoreNote["wake"][] = ["cue", "on", "off"];
/** How many turns a note stays after the last mention, unless it says otherwise. */
export const DEFAULT_STAY = 5;
export const MAX_STAY = 50;
/** The longest note, in characters (a supporting character fits; a full card belongs in cards). */
export const MAX_LORE = 2000;
export const MAX_CUES = 30;

// ---------------------------------------------------------------- waking

/** Scripts written without spaces around names, or with particles joined on: no word edge is asked for there. */
const JOINED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * A cue as a pattern. It matches whole words ("Ada" isn't in "Adana"), with
 * or without a plural s. A cue with a capital in it only matches with its
 * capitals (or in ALL CAPS), so a character called Hope isn't woken by
 * "I hope so"; one in lower case matches any case.
 */
export function cuePattern(cue: string): RegExp {
  const words = cue.trim();
  const source = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]").replace(/\s+/g, "\\s+");
  const chars = [...words];
  const before = JOINED.test(chars[0] ?? "") ? "" : "(?<![\\p{L}\\p{N}])";
  const after = JOINED.test(chars.at(-1) ?? "") ? "" : "(?:s|S)?(?![\\p{L}\\p{N}])";
  const cased = /\p{Lu}/u.test(words);
  const body = cased ? `(?:${source(words)}|${source(words.toUpperCase())})` : source(words);
  return new RegExp(`${before}${body}${after}`, cased ? "u" : "iu");
}

/**
 * Whether a note is awake for the next reply, and why. `messages` are the
 * ones about to be sent; `rightNow` is the "Right now" note's text, or ""
 * when it isn't sent.
 */
export function wakeOf(note: LoreNote, messages: Message[], rightNow: string): LoreWake {
  const asleep: LoreWake = { awake: false, by: null, cue: null, messageId: null, left: null };
  if (note.wake === "off" || note.parked) return asleep;
  if (note.wake === "on") return { ...asleep, awake: true, by: "hand" };
  const cues = [note.name, ...note.cues].map((cue) => ({ cue, pattern: cuePattern(cue) }));
  const now = cues.find((c) => c.pattern.test(rightNow));
  if (now) return { ...asleep, awake: true, by: "right now", cue: now.cue };
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const left = note.stay - repliesAfter(messages.slice(i), m.seq);
    if (left <= 0) break;
    const text = shortenVisuals(m.content);
    const hit = cues.find((c) => c.pattern.test(text));
    if (hit) return { awake: true, by: "message", cue: hit.cue, messageId: m.id, left };
  }
  return asleep;
}

/**
 * The text of the Lore block (without its heading): the lead, then each
 * note given, with who knows it. `names` has every card there is. "" when
 * there are none.
 */
export function lorePrompt(awake: LoreNote[], names: Map<string, string>): string {
  const parts = awake.filter((n) => n.content.trim()).map((n) => [`### ${n.name}`, knownLine(n, names), n.content.trim()].filter(Boolean).join("\n"));
  return parts.length ? `${LORE_LEAD}\n\n${parts.join("\n\n")}` : "";
}

/** Who knows a note, as the narrator reads it ("" when the note doesn't say). */
function knownLine(note: LoreNote, names: Map<string, string>): string {
  if (note.known === null) return "";
  if (note.known === "everyone") return "(Common knowledge.)";
  const who = note.known.map((id) => names.get(id)).filter((n): n is string => Boolean(n));
  // Whoever knew it is gone: still a secret, not open to all.
  if (!who.length) return "(No character here knows this.)";
  return `(Only ${joinNames(who)} ${who.length === 1 ? "knows" : "know"} this. No other character does.)`;
}

// ---------------------------------------------------------------- as text

const WAKE_WORDS: Record<LoreNote["wake"], string> = { cue: "on a cue", on: "always", off: "off" };
const NOT_SAID = "not said";

/** A note as the agent reads it. */
export function loreText(note: LoreNote, names: Map<string, string>): string {
  const known = note.known === null ? NOT_SAID : note.known === "everyone" ? "everyone" : note.known.map((id) => names.get(id) ?? id).join(", ");
  return [`Name: ${note.name}`, `Cues: ${note.cues.join(", ")}`.trim(), `Wake: ${note.parked ? WAKE_WORDS.off : WAKE_WORDS[note.wake]}`, `Stay: ${note.stay}`, `Known by: ${known}`, "", note.content].join("\n");
}

/**
 * Read a note written like `loreText`. Any of the lines at the top can be
 * left out (that part then stays as it is), and so can all of them.
 * `cardId` finds a card by the name written.
 */
export function parseLoreText(text: string, cardId: (name: string) => string | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  for (; i < lines.length; i++) {
    const m = /^\s*(name|cues|wake|stay|known by)\s*:\s*(.*)$/i.exec(lines[i]!);
    if (!m) break;
    const value = m[2]!.trim();
    const key = m[1]!.toLowerCase();
    if (key === "name") out.name = value;
    else if (key === "cues") out.cues = value;
    else if (key === "wake") {
      const word = value.toLowerCase().replace(/^on (?:a )?(?:cue|mention)$/, "cue");
      const wake = word === "always" || word === "on" ? "on" : word === "cue" || word === "off" ? word : null;
      if (!wake) throw new ValidationError(`"Wake: ${value}" should be "Wake: on a cue", "Wake: always" or "Wake: off".`);
      out.wake = wake;
    } else if (key === "stay") {
      const turns = /^(\d+)(?: turns?)?$/i.exec(value);
      if (!turns) throw new ValidationError(`"Stay: ${value}" should be a number of turns, like "Stay: ${DEFAULT_STAY}".`);
      out.stay = Number(turns[1]);
    } else if (value === "" || value.toLowerCase() === NOT_SAID) out.known = null;
    else if (value.toLowerCase() === "everyone") out.known = "everyone";
    else {
      out.known = value.split(",").map((n) => n.trim()).filter(Boolean).map((name) => {
        const id = cardId(name);
        if (!id) throw new ValidationError(`There's no card named "${name}" for "Known by". Use card names, "everyone", or "${NOT_SAID}".`);
        return id;
      });
    }
  }
  out.content = lines.slice(i).join("\n").trim();
  return out;
}
