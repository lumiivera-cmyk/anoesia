/**
 * A log of your own prompt edits, for the story export (src/export.ts):
 * the main prompt, card fields, a chat's blocks and notes, their order and
 * the cast. The agent's changes aren't logged here: agent_edits keeps
 * those, with the conversation that made them.
 *
 * The server calls these around each change, with how the thing stood
 * before and after; only what actually changed is kept.
 */

import type { Database } from "bun:sqlite";
import { newId } from "./errors.ts";
import type { Card, Chat, LoreNote, PromptBlock } from "./types.ts";

type Props = Record<string, unknown>;

/** The parts of a block that are the chat's own (its text lives in its source for field and main blocks). */
const BLOCK_PROPS = ["title", "content", "role", "enabled", "depth", "nudge", "timer"] as const;

export class PromptHistory {
  constructor(readonly db: Database) {}

  private add(entry: { chatId?: string | null; cardId?: string | null; target: string; label: string; before: Props | null; after: Props | null }): void {
    this.db
      .query("INSERT INTO prompt_history (id, chat_id, card_id, target, label, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(newId(), entry.chatId ?? null, entry.cardId ?? null, entry.target, entry.label, entry.before && JSON.stringify(entry.before), entry.after && JSON.stringify(entry.after), new Date().toISOString());
  }

  mainPrompt(before: string, after: string): void {
    if (before !== after) this.add({ target: "main", label: "Main prompt", before: { content: before }, after: { content: after } });
  }

  /** A card's fields, compared by id: changed, added and removed ones. */
  card(before: Card, after: Card): void {
    const old = new Map(before.fields.map((f) => [f.id, f]));
    const now = new Map(after.fields.map((f) => [f.id, f]));
    for (const f of after.fields) {
      const was = old.get(f.id);
      const label = `${after.name} / ${f.title}`;
      if (!was) this.add({ cardId: after.id, target: `field:${f.id}`, label, before: null, after: { title: f.title, content: f.content } });
      else {
        const [b, a] = changed({ title: was.title, content: was.content }, { title: f.title, content: f.content });
        if (b) this.add({ cardId: after.id, target: `field:${f.id}`, label, before: b, after: a });
      }
    }
    for (const f of before.fields) if (!now.has(f.id)) this.add({ cardId: after.id, target: `field:${f.id}`, label: `${before.name} / ${f.title}`, before: { title: f.title, content: f.content }, after: null });
  }

  /** A block made (before null), removed (after null) or changed. A field's or the main prompt's text is logged as theirs. */
  block(before: PromptBlock | null, after: PromptBlock | null, cardName: (id: string) => string): void {
    const b = (before ?? after)!;
    const label = blockLabel(b, cardName);
    if (!before || !after) {
      this.add({ chatId: b.chatId, target: `block:${b.id}`, label, before: before && pick(before), after: after && pick(after) });
      return;
    }
    const [was, now] = changed(pick(before), pick(after));
    if (!was || !now) return;
    // The text of a linked block is its source's.
    if ("content" in was && (b.kind === "field" || b.kind === "main")) {
      if (b.kind === "main") this.mainPrompt(String(was.content), String(now.content));
      else this.add({ cardId: b.cardId, target: `field:${b.fieldId}`, label, before: { content: was.content }, after: { content: now.content } });
      delete was.content;
      delete now.content;
      if (!Object.keys(was).length) return;
    }
    this.add({ chatId: b.chatId, target: `block:${b.id}`, label, before: was, after: now });
  }

  /** A lore note made (before null), removed (after null) or changed. */
  lore(before: LoreNote | null, after: LoreNote | null, cardName: (id: string) => string): void {
    const n = (before ?? after)!;
    const view = (x: LoreNote): Props => ({ name: x.name, content: x.content, cues: x.cues, wake: x.wake, stay: x.stay, known: Array.isArray(x.known) ? x.known.map(cardName) : x.known });
    let [was, now]: [Props | null, Props | null] = [before && view(before), after && view(after)];
    if (was && now) {
      [was, now] = changed(was, now);
      if (!was) return;
    }
    this.add({ chatId: n.chatId, target: `lore:${n.id}`, label: `Lore / ${n.name}`, before: was, after: now });
  }

  /** The blocks' order, as a list of their labels. */
  order(chatId: string, before: PromptBlock[], after: PromptBlock[], cardName: (id: string) => string): void {
    const ids = (list: PromptBlock[]) => list.map((b) => b.id).join();
    if (ids(before) === ids(after)) return;
    const labels = (list: PromptBlock[]) => list.map((b) => blockLabel(b, cardName));
    this.add({ chatId, target: `order:${chatId}`, label: "Block order", before: { order: labels(before) }, after: { order: labels(after) } });
  }

  /** Who's in the cast, and who's offstage. */
  cast(before: Chat, after: Chat, cardName: (id: string) => string): void {
    const view = (c: Chat) => ({ cast: c.cast.map(cardName), offstage: c.offstage.map(cardName) });
    const [was, now] = changed(view(before), view(after));
    if (was) this.add({ chatId: after.id, target: `cast:${after.id}`, label: "Cast", before: was, after: now });
  }
}

export function blockLabel(b: PromptBlock, cardName: (id: string) => string): string {
  if (b.kind === "main") return "Main prompt";
  if (b.kind === "history") return "(chat history)";
  if (b.kind === "field") return `${b.cardId ? cardName(b.cardId) : "?"} / ${b.title}`;
  if (b.kind === "note") return `Note: ${b.title}`;
  if (b.kind === "memories") return b.title;
  return b.title;
}

function pick(b: PromptBlock): Props {
  return Object.fromEntries(BLOCK_PROPS.map((k) => [k, b[k]]));
}

/** Only the keys whose values differ, before and after (nulls when nothing does). */
function changed(before: Props, after: Props): [Props, Props] | [null, null] {
  const keys = Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  if (!keys.length) return [null, null];
  return [Object.fromEntries(keys.map((k) => [k, before[k]])), Object.fromEntries(keys.map((k) => [k, after[k]]))];
}
