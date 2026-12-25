/**
 * The story so far: older messages folded into a summary, so a long chat
 * stops sending every old line word for word.
 *
 * Each chat has a note called "Story so far" (a chat note like "Right now",
 * on the prompts page and in the scene menu, yours to read and edit). A
 * chat also remembers how far that note reaches: `through`, the seq of the
 * last message folded into it. When the note is switched on and has text,
 * the messages up to `through` are left out of the prompt and the note
 * stands in for them; the rest go word for word. Nothing else is ever left
 * out, so a chat with no summary sends what it always did.
 *
 * Folding writes the next part of the note: the model reads the note so far
 * and the next messages, and writes what they changed, which is added to
 * the end of the note (what you wrote in it stays as it is). The chat keeps
 * its last `keep` messages word for word, and folds on its own (`auto`)
 * once FOLD_BATCH messages are waiting past them, so the prompt's start
 * doesn't change every turn.
 *
 * Tightening rewrites the whole note shorter, once it's long and only when
 * asked, since it rewrites your own words too. The text before it is kept
 * (in prompt_history, see Store.tighten), so it can be undone.
 *
 * The reach is saved with the chat's notes at each message, so rewinding
 * and branching take the summary back to how it stood there. A fingerprint
 * of the folded messages notices when one of them is edited, deleted or
 * shows another version afterwards: the summary is then marked to check.
 */

import { shortenVisuals } from "../public/js/visuals.js";
import type { Chat, ChatMessage, Message } from "./types.ts";

export const SUMMARY_NOTE = "Story so far";
/** Fold once this many messages wait past the ones kept word for word. */
export const FOLD_BATCH = 20;
/** At most this many messages go into one folding request. */
export const FOLD_CHUNK = 60;
export const DEFAULT_KEEP = 50;
export const MIN_KEEP = 4;
export const MAX_KEEP = 999;

/** A fingerprint of the messages a summary covers: their order and the versions shown. */
export function coverHash(messages: Message[]): string {
  let h = 0x811c9dc5;
  for (const m of messages) {
    const s = `${m.seq}\u0000${m.content}\u0001`;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, "0");
}

export interface FoldStatus {
  /** The seq of the last message folded in (0: none). */
  through: number;
  /** How many of the chat's messages the summary covers. */
  covered: number;
  /** A covered message changed after it was folded. */
  stale: boolean;
  /** Messages older than the kept ones that aren't folded yet. */
  waiting: number;
  keep: number;
  auto: boolean;
}

export function foldStatus(chat: Chat, messages: Message[]): FoldStatus {
  const covered = messages.filter((m) => m.seq <= chat.summary.through);
  return {
    through: chat.summary.through,
    covered: covered.length,
    stale: covered.length > 0 && coverHash(covered) !== chat.summary.hash,
    waiting: Math.max(0, messages.length - chat.summary.keep - covered.length),
    keep: chat.summary.keep,
    auto: chat.summary.auto,
  };
}

/** The messages the next fold takes in: after the covered ones, up to the kept ones, at most FOLD_CHUNK. */
export function nextFold(chat: Chat, messages: Message[]): Message[] {
  const end = messages.length - chat.summary.keep;
  const start = messages.filter((m) => m.seq <= chat.summary.through).length;
  return end > start ? messages.slice(start, Math.min(end, start + FOLD_CHUNK)) : [];
}

/** What both requests below ask of the text itself: how to record events, feelings and choices. */
const HOW_TO_WRITE = `Keep:
- What can't be taken back: decisions, reveals, promises, injuries, losses, who learned what and from whom.
- Where people and things ended up, when it matters to later scenes: moves, travel, plans, deadlines, who has what.
- What is still raw or unfinished between people, and why.

Feelings and relationships: record what was said and done, and what each person still carries. Never rule that a feeling, a conflict or trust between people is settled, resolved, closed, healed or behind them. The narrator reads that as an order to drop it. Not "Hana and Bo made up; the matter is settled", but "Bo apologised for missing the show and Hana accepted it, though she still checks whether he means to come." If the story says nothing is left over, just say what happened and stop. A plain event can be over: a bill paid, a door repaired, a trip finished.

Choices are choices, not rules. Say who chose what and why ("Ada kept the letter from Cy because she feared he'd quit"), never as an instruction to follow ("don't mention the letter to Cy").

Leave out the step-by-step of ordinary time together: meals, drinks, clothes, props, shows watched, jokes, who sat where. Keep one of those only if something turned on it. Never quote dialogue at length.`;

export const FOLD_INSTRUCTIONS = `You keep the "Story so far" for a long roleplay. It stands in for older messages that are no longer sent, so the narrator writes the next scenes from it.

Write what the new messages change, in the past tense, in short paragraphs grouped by scene: where it was, who was there, and what is different afterwards. A quiet scene gets one sentence, however long it ran.

${HOW_TO_WRITE}

The summary so far is there so you know what is already told. Don't repeat it, and don't copy its style where it breaks these rules. Don't add anything that isn't in the messages.

Answer with only the new part of the summary.`;

export const TIGHTEN_INSTRUCTIONS = `You keep the "Story so far" for a long roleplay. It stands in for older messages that are no longer sent, so the narrator writes the next scenes from it. It has grown long. Rewrite the whole of it, shorter.

Save the space by merging repeated points and by cutting play-by-play, not by dropping facts. Keep the order of events and the past tense. The oldest parts matter as much as the newest: give the story's foundations (who people are to each other, where they came from, what they believe or doubt) their full place. A small fact stated once may be the only record of it, so when you aren't sure whether something matters, keep it in a few words.

${HOW_TO_WRITE}

Where the summary itself breaks these rules, put it right from what it says: turn "the matter is settled" into what was said or done. Don't guess at feelings it doesn't mention, and don't add anything that isn't in it.

Answer with only the rewritten summary.`;

/** Who's who, for either request. With no persona card the story's own name for the user's character is used. */
function whoIsWho(userName: string | null, cast: string[]): string {
  const user = userName ? `The user plays ${userName}.` : `The user plays the character whose lines are marked "User". Call them by the name the story gives them, never "User" if it gives one.`;
  return `\n\n${user}${cast.length ? ` The cast: ${cast.join(", ")}.` : ""}`;
}

/** The request that folds `batch` into a summary that so far reads `summary`. `userName` is null when the chat has no persona card. */
export function foldMessages(input: { summary: string; batch: Message[]; userName: string | null; cast: string[] }): ChatMessage[] {
  const lines = input.batch.map((m) => `${m.role === "user" ? (input.userName ?? "User") : "Narrator"}: ${shortenVisuals(m.content).trim()}`).join("\n\n");
  // Room for about 8 words a message: enough for what changed, too little for a play-by-play.
  const words = Math.min(400, Math.max(100, input.batch.length * 8));
  return [
    { role: "system", content: FOLD_INSTRUCTIONS + whoIsWho(input.userName, input.cast) },
    {
      role: "user",
      content: `<summary_so_far>\n${input.summary.trim() || "(nothing yet: these are the first messages)"}\n</summary_so_far>\n\n<new_messages>\n${lines}\n</new_messages>\n\nWrite the next part of the summary, for the new messages only. Use at most about ${words} words, and far fewer if little changed.`,
    },
  ];
}

// ---------------------------------------------------------------- tightening

/** Roughly how many tokens a text is, as the rest of the app counts them. */
export const tokensOf = (text: string): number => Math.round(text.trim().length / 4);

/** Offer to tighten the note once it's about this many tokens. */
export const TIGHTEN_OVER = 3000;
/** Tightening aims for about this many tokens, and never for less than half of what's there. */
export const TIGHTEN_TO = 2200;

/** The request that rewrites a long summary shorter. */
export function tightenMessages(input: { summary: string; userName: string | null; cast: string[] }): ChatMessage[] {
  const target = Math.max(TIGHTEN_TO, Math.round(tokensOf(input.summary) / 2));
  const words = Math.round((target * 0.75) / 50) * 50;
  const names = namesIn(input.summary);
  return [
    { role: "system", content: TIGHTEN_INSTRUCTIONS + whoIsWho(input.userName, input.cast) },
    {
      role: "user",
      content: `<summary>\n${input.summary.trim()}\n</summary>\n\n${names.length ? `Names in it, each of which should still be there with what makes it matter: ${names.join(", ")}.\n\n` : ""}Rewrite the summary in about ${words} words. Going somewhat over is better than losing a fact.`,
    },
  ];
}

/** Why a rewrite can't be used, or "" if it can: it has to be shorter, but not so short that much must be gone. */
export function tightenProblem(before: string, after: string): string {
  if (after.length >= before.trim().length) return "The rewrite came out no shorter, so the note was left as it was.";
  if (after.length < before.trim().length / 4) return "The rewrite came out so short that much of the story would be lost, so the note was left as it was.";
  return "";
}

/**
 * The names in a text: runs of capitalised words that follow a lowercase
 * word or a comma, so a sentence's first word doesn't count. A rough
 * check, used to notice names a rewrite dropped.
 */
export function namesIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?<=[\p{Ll}\d,;][ ]["“(]?)\p{Lu}[\p{L}\d'’-]*(?: \p{Lu}[\p{L}\d'’-]*)*/gu)) {
    const name = m[0].replace(/['’]s?$/u, "");
    if (!/^I(?:['’]\p{L}+)?$/u.test(name)) found.add(name);
  }
  return [...found];
}

/** The names in `before` that `after` no longer has (a full name counts as kept when its first name is used alone in both). */
export function namesLost(before: string, after: string): string[] {
  const names = namesIn(before);
  const has = (name: string) => new RegExp(`(?<![\\p{L}\\d])${name}(?![\\p{L}\\d])`, "u").test(after);
  return names.filter((n) => {
    const first = n.split(" ")[0]!;
    return !has(n) && !(first !== n && names.includes(first) && has(first));
  });
}

/** The note with a new part added at the end. */
export function appendPart(note: string, part: string): string {
  const a = note.trimEnd();
  const b = part.trim();
  return a ? `${a}\n\n${b}` : b;
}
