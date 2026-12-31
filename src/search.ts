/**
 * Searching the story: messages that hold the exact words typed, in one chat
 * or in all of them (the rules for "exact" are in public/js/find.js). Only
 * the version shown of each message is searched, never its reasoning.
 *
 * A branch starts as a copy of its chat's messages, so searching every chat
 * would find the same message once per branch. Copies that still read the
 * same are one hit, listed under the first chat that has it, with how many
 * other chats hold it too.
 */

import { needleOf, places, readable } from "../public/js/find.js";
import type { Chat } from "./types.ts";

/** A message as search reads it: its place in the chat (1 is the first) and the version shown. */
export interface SearchText {
  id: string;
  number: number;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export interface SearchHit {
  id: string;
  number: number;
  role: "user" | "assistant";
  createdAt: string;
  /** How many times the words are in this message. */
  count: number;
  /** The first match with some of the text around it, on one line. */
  before: string;
  match: string;
  after: string;
  /** Names of the other chats holding a copy of this message. */
  also: string[];
}

export interface SearchResult {
  /** Messages found, listed or not. */
  total: number;
  /** Chats with hits, each newest message first. */
  chats: { id: string; name: string; hits: SearchHit[] }[];
}

/** The most hits sent to the page (the total still counts them all). */
export const MAX_FOUND = 200;

export function searchChats(query: string, chats: Chat[], textsOf: (chatId: string) => SearchText[]): SearchResult {
  const needle = needleOf(query);
  const result: SearchResult = { total: 0, chats: [] };
  if (!needle) return result;
  const asterisks = needle.includes("*");
  const seen = new Map<string, SearchHit>();
  for (const chat of chats) {
    const hits: SearchHit[] = [];
    for (const m of textsOf(chat.id).reverse()) {
      const text = readable(m.content, { asterisks });
      const at = places(text, needle);
      if (!at.length) continue;
      const key = `${m.createdAt}\n${m.role}\n${m.content}`;
      const first = seen.get(key);
      if (first) {
        if (!first.also.includes(chat.name)) first.also.push(chat.name);
        continue;
      }
      const hit: SearchHit = { id: m.id, number: m.number, role: m.role, createdAt: m.createdAt, count: at.length, ...around(text, at[0]!, needle.length), also: [] };
      seen.set(key, hit);
      result.total++;
      if (result.total <= MAX_FOUND) hits.push(hit);
    }
    if (hits.length) result.chats.push({ id: chat.id, name: chat.name, hits });
  }
  return result;
}

/** The match and the words around it, cut at spaces. */
function around(text: string, at: number, length: number): { before: string; match: string; after: string } {
  const line = (s: string) => s.replace(/\s+/g, " ");
  const end = at + length;
  let from = Math.max(0, at - 40);
  if (from > 0) {
    const space = text.slice(from, at).search(/\s/);
    if (space >= 0) from += space + 1;
  }
  let to = Math.min(text.length, end + 110);
  if (to < text.length) {
    const cut = text.slice(end, to).search(/\s\S*$/);
    if (cut >= 0) to = end + cut;
  }
  const before = line(text.slice(from, at)).trimStart();
  const after = line(text.slice(end, to)).trimEnd();
  return { before: from > 0 ? `…${before}` : before, match: text.slice(at, end), after: to < text.length ? `${after}…` : after };
}
