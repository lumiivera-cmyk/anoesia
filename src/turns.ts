/**
 * Counting turns: something sent for a number of replies, then not any
 * more ("the next reply only", for a beat you're staging). "Right now" and
 * a chat's own text blocks (nudges among them) can have a timer; anything
 * else that lasts a number of turns counts them the same way.
 *
 * Nothing is counted down. A timer remembers its length and the message it
 * was set at, and what's left is worked out from the messages: it lasts N
 * replies, so it's sent while fewer than N came after that message. So a
 * reroll (written from everything before the reply) is sent the same notes
 * the first try was, and rewinding, branching or deleting a reply gives
 * back what the lost replies used.
 *
 * Run out, a block isn't sent, but its text and its switch stay as they
 * are; setting the timer again, or writing new words in it, starts it over.
 */

import { ValidationError } from "./errors.ts";

/** How many of the narrator's replies came after the message with this seq. */
export function repliesAfter(messages: { seq: number; role: string }[], seq: number): number {
  return messages.filter((m) => m.role === "assistant" && m.seq > seq).length;
}

/** A timer as it's kept: how many replies it lasts, and the seq of the message it was set at. */
export interface Timer {
  length: number;
  from: number;
}

export const MAX_TIMER = 999;

/** Whether a block's timer has run out, so it isn't sent. */
export function ranOut(b: { timer: number | null; left: number | null }): boolean {
  return b.timer !== null && b.left === 0;
}

/** A timer's length as given: a whole number of replies, or null for none. */
export function checkTimer(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TIMER) throw new ValidationError(`A timer is a whole number of replies, 1 to ${MAX_TIMER}, or none.`);
  return value;
}

/** A timer in words, for the agent's change log: "every reply", or "2 replies, counted after message 14". */
export function timerText(t: Timer | null): string {
  return t ? `${t.length} ${t.length === 1 ? "reply" : "replies"}, counted after message ${t.from}` : "every reply";
}

/** `timerText` read back. */
export function parseTimer(text: string): Timer | null {
  const m = /^(\d+) repl(?:y|ies), counted after message (\d+)$/.exec(text);
  return m ? { length: Number(m[1]), from: Number(m[2]) } : null;
}
