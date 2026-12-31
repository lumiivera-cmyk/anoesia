/**
 * Exact matching for search: the words as typed, in that order, wherever they
 * stand (inside a longer word too). Nothing fuzzy. Two things don't count:
 * upper or lower case, and straight or curly quotes, because phones type one
 * and models write the other.
 *
 * What's searched is what the chat shows (`readable`): the asterisks of
 * *italics* and **bold** are left out, and a drawn visual counts as its
 * words, not its markup. A search that has an asterisk in it reads the
 * asterisks as written. The server finds the messages with this; the page
 * uses the same rules to mark the words.
 */

import { splitVisuals, visualWords } from "./visuals.js";

/** Text for comparing: same length as it came in, so a place in one is the same place in the other. */
export function fold(text) {
  const src = String(text ?? "");
  let low = src.toLowerCase();
  // A few letters grow when lowercased (İ): leave those as they are, so places still line up.
  if (low.length !== src.length) low = Array.from(src, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join("");
  return low.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/\u00a0/g, " ");
}

/** What to look for: the search without the spaces around it (phone keyboards add one after a word). */
export const needleOf = (query) => fold(query).trim();

/** Every place the folded `needle` starts in `text`, not overlapping. */
export function places(text, needle) {
  const out = [];
  if (!needle) return out;
  const hay = fold(text);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) out.push(at);
  return out;
}

/** A message as the chat shows it, for searching. */
export function readable(content, { asterisks = false } = {}) {
  return splitVisuals(content)
    .map((p) => {
      if (p.kind === "visual") return `\n${visualWords(p.text)}\n`;
      if (asterisks) return p.text;
      // The same marks core.js formatProse takes out.
      return p.text
        .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, "")
        .replace(/\*\*\*(.+?)\*\*\*/g, "$1")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/\*(.+?)\*/g, "$1");
    })
    .join("");
}
