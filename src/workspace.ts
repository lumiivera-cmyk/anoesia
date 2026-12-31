/**
 * The agent's view of Anoesia: everything it can read or change, as paths,
 * the way LumiAgent's tools see Lumiverse.
 *
 *   cards/<card>/<field>              a card's field ("Description", a custom field)
 *   prompt/main                       the main prompt, shared by every chat
 *   chats/<chat>/messages/<n>         a message (1 is the first), the version shown
 *   chats/<chat>/messages/<a>-<b>     several messages in one text, read only
 *   chats/<chat>/blocks/<block>       a block on the chat's prompts page (its notes too)
 *   chats/<chat>/cast                 who's onstage and offstage, one "Name: onstage" line each
 *   chats/<chat>/memories/<n>         a bookmarked memory's line about why it mattered (its passage: <n>/passage, read only)
 *   chats/<chat>/lore/<name>          a lore note: its cues and who knows it, then the note
 *   agent/index.md                    the agent's notes, read at the start of every session
 *   agent/personality.md              how it talks
 *   agent/notes/...                   drafts and anything else it keeps
 *   agent/chats/<chat>/...            a folder for each chat
 *
 * Names match without caring about case, and an id works anywhere a name
 * does. Every change goes through `write` or `remove`, which log it with
 * its text before and after (`agent_edits`) so it can be shown as a diff
 * and reverted.
 */

import { AgentStore } from "./agentstore.ts";
import { NotFoundError, ValidationError } from "./errors.ts";
import { loreText, parseLoreText } from "./lore.ts";
import { heldBack } from "./prompt.ts";
import type { Store } from "./store.ts";
import { SUMMARY_NOTE, foldStatus } from "./summary.ts";
import { type Timer, checkTimer, parseTimer, ranOut, timerText } from "./turns.ts";
import type { AgentEdit, Card, Chat, LoreNote, Memory, Message, PromptBlock } from "./types.ts";

/** One line of a listing. */
export interface Entry {
  /** The full path; folders end with `/`. */
  path: string;
  /** A short description: a message's author and first words, a block's role, a file's size. */
  note?: string;
}

/** Who's making a change, for the log. */
export interface EditContext {
  sessionId: string;
  turnId: string;
}

type Row = Record<string, unknown>;

/** A place that holds text, resolved from a path. */
interface Target {
  path: string;
  /** Where it lives, for the log: `main`, `field:<id>`, `block:<id>` (its text), `title:<block id>`, `timer:<block id>`, `message:<id>:<version>`, `cast:<chat id>`, `copied:<batch id>` (messages copied in), `file:<path>`. */
  key: string;
  /** The text, or null when it doesn't exist (yet). */
  value: string | null;
  /** Create it (when `value` is null) with this text; returns what's needed to remove it again. */
  create?: (text: string) => { key: string; meta: Record<string, unknown> | null };
  /** Delete it; returns what's needed to put it back. */
  remove?: () => Record<string, unknown> | null;
  /** Why it can't be created or deleted, when it can't. */
  readOnly?: string;
  /** Why it can only be read (a reply's reasoning), when it can't be changed at all. */
  fixed?: string;
}

/** The most messages one copy takes. */
export const MAX_COPY = 200;

const norm = (s: string) => s.trim().toLowerCase();

function split(path: string): string[] {
  return String(path ?? "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p !== "" && p !== ".");
}

function preview(text: string, length = 70): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? flat.slice(0, length - 1) + "…" : flat;
}

export class Workspace {
  /** Whether a reply is being written in a chat (set by the server): messages can't be copied in or taken out meanwhile. */
  busy: (chatId: string) => boolean = () => false;

  constructor(
    readonly store: Store,
    readonly agent: AgentStore,
  ) {}

  // ------------------------------------------------------------ names

  findCard(name: string): Card {
    const cards = this.store.cards();
    const card = cards.find((c) => c.id === name) ?? cards.find((c) => norm(c.name) === norm(name));
    if (!card) throw new ValidationError(`There's no card named "${name}". The cards are: ${cards.map((c) => c.name).join(", ") || "(none)"}.`);
    return card;
  }

  findChat(name: string): Chat {
    const chats = this.store.chats();
    const chat = chats.find((c) => c.id === name) ?? chats.find((c) => norm(c.name) === norm(name));
    if (!chat) throw new ValidationError(`There's no chat named "${name}". The chats are: ${chats.map((c) => c.name).join(", ") || "(none)"}.`);
    return chat;
  }

  /** A block's name in paths: its title, or "Card: Field" for a card's field. Repeats get " (2)". */
  blockNames(chatId: string): { block: PromptBlock; name: string }[] {
    const cards = new Map(this.store.cards().map((c) => [c.id, c]));
    const seen = new Map<string, number>();
    return this.store
      .blocks(chatId)
      .filter((b) => b.kind !== "history")
      .map((block) => {
        let name = block.kind === "field" ? `${cards.get(block.cardId!)?.name ?? "?"}: ${block.title}` : block.title;
        name = name.replace(/\//g, "-");
        const n = (seen.get(norm(name)) ?? 0) + 1;
        seen.set(norm(name), n);
        return { block, name: n > 1 ? `${name} (${n})` : name };
      });
  }

  /** A message by its number (1 is the first) or id. */
  private findMessage(chatName: string, which: string) {
    const chat = this.findChat(chatName);
    const messages = this.store.messages(chat.id);
    const n = Number(which);
    const message = Number.isInteger(n) && n >= 1 ? messages[n - 1] : messages.find((m) => m.id === which);
    if (!message) throw new ValidationError(`${chat.name} has ${messages.length} messages, numbered 1 to ${messages.length}. There's no message ${which}.`);
    return { chat, message, number: messages.indexOf(message) + 1 };
  }

  /** Messages by numbers, "12-20" (or "12..20"); null when `which` isn't a range. */
  private messageRange(chatName: string, which: string): { chat: Chat; messages: Message[]; first: number; last: number } | null {
    const m = /^(\d+)\s*(?:-|–|\.\.)\s*(\d+)$/.exec(which);
    if (!m) return null;
    const chat = this.findChat(chatName);
    const all = this.store.messages(chat.id);
    const [first, last] = [Number(m[1]), Number(m[2])];
    if (first < 1 || last < first || last > all.length) throw new ValidationError(`${chat.name} has ${all.length} messages, numbered 1 to ${all.length}. ${which} isn't a range of them.`);
    return { chat, messages: all.slice(first - 1, last), first, last };
  }

  private authorName(m: Message): string {
    return m.author === "user" || m.author === "narrator" ? m.author : (this.store.cards().find((c) => c.id === m.author)?.name ?? m.author);
  }

  private messageEntry(chat: Chat, m: Message, number: number): Entry {
    const extras = [m.swipes.length > 1 ? `${m.swipes.length} versions, ${m.swipeIndex + 1} shown` : "", m.reasoning.trim() ? "has reasoning" : ""].filter(Boolean).join(", ");
    return { path: `chats/${chat.name}/messages/${number}`, note: `${this.authorName(m)}${extras ? ` (${extras})` : ""}: ${preview(m.content)}` };
  }

  /** A chat's bookmarked memories, by number (1 is the oldest moment) or id, with the message number each is from. */
  private findMemory(chatName: string, which: string) {
    const chat = this.findChat(chatName);
    const memories = this.store.memories(chat.id);
    const n = Number(which);
    const memory = Number.isInteger(n) && n >= 1 ? memories[n - 1] : memories.find((m) => m.id === which);
    if (!memory) throw new ValidationError(`${chat.name} has ${memories.length} bookmarked memor${memories.length === 1 ? "y" : "ies"}${memories.length ? `, numbered 1 to ${memories.length}` : ""}. There's no memory ${which}. Only the person bookmarks moments.`);
    return { chat, memory, number: memories.indexOf(memory) + 1 };
  }

  /** "Rumi and Mira · message 312 · on". */
  private memoryLine(chat: Chat, memory: Memory): string {
    const cards = new Map(this.store.cards().map((c) => [c.id, c.name]));
    const at = this.store.messages(chat.id).findIndex((m) => m.seq === memory.seq);
    const who = memory.holders.map((id) => cards.get(id) ?? id).join(" and ");
    const recall = memory.recall === "off" ? "off" : memory.recall === "full" ? "on, with the passage" : "on";
    return `${who} · message ${at + 1} · ${recall}${memory.intact ? "" : " · the message has changed since"}`;
  }

  /** A lore note as text (src/lore.ts). */
  private loreValue(note: LoreNote): string {
    return loreText(note, new Map(this.store.cards().map((c) => [c.id, c.name])));
  }

  /** Read a lore note's text. "Known by" names cards; the chat's cast wins when two share a name. */
  private loreInput(chatId: string, text: string, note?: LoreNote): Row {
    const cast = this.store.chat(chatId).cast;
    const cards = this.store.cards().sort((a, b) => Number(cast.includes(b.id)) - Number(cast.includes(a.id)));
    // A card that's gone still counts among those who knew, by its id.
    const before = Array.isArray(note?.known) ? note.known : [];
    const fields = parseLoreText(text, (name) => (cards.find((c) => c.id === name) ?? cards.find((c) => norm(c.name) === norm(name)))?.id ?? before.find((id) => id === name));
    // A held back note reads as off; leaving that line alone leaves it held back.
    if (note?.parked && fields.wake === "off") delete fields.wake;
    return fields;
  }

  /** A message's reasoning for each of its versions ("" where there was none). */
  private reasonings(messageId: string): string[] {
    const row = this.store.db.query("SELECT reasonings FROM messages WHERE id = ?").get(messageId) as { reasonings: string | null } | null;
    try {
      const list = JSON.parse(row?.reasonings ?? "[]") as unknown;
      return Array.isArray(list) ? list.map((r) => (typeof r === "string" ? r : "")) : [];
    } catch {
      return [];
    }
  }

  /**
   * A chat's prompt layout as text: one line per block, in the order sent,
   * "Name | on | system", with "| depth N" for a block placed inside the
   * chat history, and "(chat history)" where the history goes.
   */
  layoutText(chatId: string): string {
    const named = new Map(this.blockNames(chatId).map((x) => [x.block.id, x.name]));
    return this.store
      .blocks(chatId)
      .map((b, i) => `${i + 1}. ${b.kind === "history" ? "(chat history)" : [named.get(b.id), b.enabled ? "on" : "off", b.role, ...(b.depth === null ? [] : [`depth ${b.depth}`])].join(" | ")}`)
      .join("\n");
  }

  /** Apply a layout written like `layoutText`: every block once, in the new order, each with its switch, role and depth. */
  private setLayoutText(chatId: string, text: string): void {
    const chat = this.store.chat(chatId);
    const blocks = this.store.blocks(chatId);
    const named = this.blockNames(chatId);
    const order: string[] = [];
    const changes = new Map<string, { enabled: boolean; role: string; depth: number | null }>();
    for (const raw of text.split("\n")) {
      const line = raw.trim().replace(/^\d+\.\s*/, "");
      if (!line) continue;
      if (/^\(chat history\)$/i.test(line)) {
        const history = blocks.find((b) => b.kind === "history");
        if (history) order.push(history.id);
        continue;
      }
      const parts = line.split("|").map((p) => p.trim());
      const [name, state, role, depthPart, ...extra] = parts;
      const hit = named.find((x) => norm(x.name) === norm(name ?? ""));
      if (!hit) throw new ValidationError(`"${name}" isn't a block in ${chat.name}. Its blocks are: ${named.map((x) => x.name).join(", ")}. Add new ones under blocks/.`);
      if (!state || !/^(on|off)$/i.test(state) || !role || extra.length) throw new ValidationError(`"${line}" should read "Name | on | system", with "| depth N" after the role to place it inside the chat history.`);
      if (!/^(system|user|assistant)$/i.test(role)) throw new ValidationError(`"${role}" isn't a role. Use system, user or assistant.`);
      let depth: number | null = null;
      if (depthPart) {
        const m = /^depth\s+(\d+)$/i.exec(depthPart);
        if (!m) throw new ValidationError(`"${depthPart}" should read "depth N": how many messages from the end, 0 is after the last.`);
        depth = Number(m[1]);
      }
      if (order.includes(hit.block.id)) throw new ValidationError(`${hit.name} is listed twice.`);
      order.push(hit.block.id);
      changes.set(hit.block.id, { enabled: /^on$/i.test(state), role: role.toLowerCase(), depth });
    }
    const missing = blocks.filter((b) => !order.includes(b.id));
    if (missing.length) {
      const names = new Map(named.map((x) => [x.block.id, x.name]));
      throw new ValidationError(`The layout has to list every block once. Missing: ${missing.map((b) => names.get(b.id) ?? "(chat history)").join(", ")}. Delete a block under blocks/ instead of leaving it out.`);
    }
    this.store.db.transaction(() => {
      for (const b of blocks) {
        const want = changes.get(b.id);
        if (!want) continue;
        const patch: Record<string, unknown> = {};
        if (want.enabled !== b.enabled) patch.enabled = want.enabled;
        if (want.role !== b.role) patch.role = want.role;
        if (want.depth !== b.depth) patch.depth = want.depth;
        if (Object.keys(patch).length) this.store.updateBlock(b.id, patch);
      }
      this.store.orderBlocks(chatId, order);
    })();
  }

  /** A chat's cast as text: one "Name: onstage" or "Name: offstage" line per member, in cast order. */
  castText(chatId: string): string {
    const chat = this.store.chat(chatId);
    const cards = new Map(this.store.cards().map((c) => [c.id, c]));
    return chat.cast.map((id) => `${cards.get(id)?.name ?? id}: ${chat.offstage.includes(id) ? "offstage" : "onstage"}`).join("\n");
  }

  /** Set who's onstage from "Name: onstage|offstage" lines. Members not named keep their place. */
  private setCastText(chatId: string, text: string): void {
    const chat = this.store.chat(chatId);
    const cards = this.store.cards().filter((c) => chat.cast.includes(c.id));
    const off = new Set(chat.offstage);
    for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const m = /^(.+?)\s*:\s*(onstage|offstage)\s*$/i.exec(line);
      if (!m) throw new ValidationError(`"${line}" should read "Name: onstage" or "Name: offstage".`);
      const card = cards.find((c) => c.id === m[1]!.trim()) ?? cards.find((c) => norm(c.name) === norm(m[1]!));
      if (!card) throw new ValidationError(`${m[1]} isn't in ${chat.name}'s cast. The cast is: ${cards.map((c) => c.name).join(", ") || "(nobody)"}. Adding someone to the cast is the person's call, in chat settings.`);
      if (norm(m[2]!) === "offstage") off.add(card.id);
      else off.delete(card.id);
    }
    this.store.updateChat(chatId, { offstage: [...off] });
  }

  /** The stored path of an agent file from its path after `agent/` (chat names become ids). */
  private storedFilePath(parts: string[]): string {
    if (parts[0] === "chats" && parts.length >= 2) return ["chats", this.findChat(parts[1]!).id, ...parts.slice(2)].join("/");
    return parts.join("/");
  }

  /** The agent path of a stored file path (chat ids become names). */
  displayFilePath(stored: string): string {
    const parts = stored.split("/");
    if (parts[0] === "chats" && parts.length >= 2) {
      const chat = this.store.chats().find((c) => c.id === parts[1]);
      if (chat) parts[1] = chat.name;
    }
    return "agent/" + parts.join("/");
  }

  // ------------------------------------------------------------ resolve

  private target(path: string): Target {
    const parts = split(path);
    const [root, a, b, c, ...rest] = parts;
    const where = parts.join("/");
    if (root === "prompt" && a === "main" && parts.length === 2) {
      return { path: "prompt/main", key: "main", value: this.store.settings().mainPrompt, readOnly: "The main prompt always exists." };
    }
    if (root === "cards" && a && b && parts.length === 3) {
      const card = this.findCard(a);
      const field = card.fields.find((f) => f.id === b) ?? card.fields.find((f) => norm(f.title) === norm(b)) ?? card.fields.find((f) => f.key !== "custom" && f.key === norm(b));
      const fieldPath = (title: string) => `cards/${card.name}/${title}`;
      if (field) {
        return {
          path: fieldPath(field.title),
          key: `field:${field.id}`,
          value: field.content,
          remove: field.key === "custom" ? () => this.removeField(field.id) : undefined,
          readOnly: field.key === "custom" ? undefined : "A card's description, advanced description and system prompt always exist. Empty one instead.",
        };
      }
      return {
        path: fieldPath(b),
        key: "",
        value: null,
        create: (text) => {
          const updated = this.store.updateCard(card.id, { fields: [...card.fields, { key: "custom", title: b, content: text }] });
          const created = updated.fields.at(-1)!;
          return { key: `field:${created.id}`, meta: null };
        },
      };
    }
    const range = root === "chats" && a && b === "messages" && c && rest.length === 0 ? this.messageRange(a, c) : null;
    if (range) {
      const fixed = "Several messages at once can only be read. Edit them one at a time, by number.";
      const value = range.messages.map((m, i) => `[${range.first + i}] ${this.authorName(m)}${m.swipes.length > 1 ? ` (version ${m.swipeIndex + 1} of ${m.swipes.length})` : ""}\n${m.content}`).join("\n\n");
      return { path: `chats/${range.chat.name}/messages/${range.first}-${range.last}`, key: "", value, readOnly: fixed, fixed };
    }
    if (root === "chats" && a && b === "messages" && c) {
      const { chat, message, number } = this.findMessage(a, c);
      const base = `chats/${chat.name}/messages/${number}`;
      const noReasoning = (where: string) => `${where} has no saved reasoning: it was written by a model that didn't think, or before reasoning was kept, or it's the person's own message.`;
      const fixed = "A reply's reasoning is kept to read, never changed.";
      if (rest.length === 0) {
        return { path: base, key: `message:${message.id}:${message.swipeIndex}`, value: message.content, readOnly: "Messages can be edited, not created or deleted, here." };
      }
      if (rest.length === 1 && rest[0] === "reasoning") {
        if (!message.reasoning.trim()) throw new ValidationError(noReasoning(base));
        return { path: `${base}/reasoning`, key: "", value: message.reasoning, readOnly: fixed, fixed };
      }
      if (rest[0] === "versions" && rest[1] && rest.length <= 3) {
        const k = Number(rest[1]);
        if (!Number.isInteger(k) || k < 1 || k > message.swipes.length) throw new ValidationError(`${base} has ${message.swipes.length} version${message.swipes.length === 1 ? "" : "s"}, numbered 1 to ${message.swipes.length}. There's no version ${rest[1]}.`);
        const path = `${base}/versions/${k}`;
        if (rest.length === 2) return { path, key: `message:${message.id}:${k - 1}`, value: message.swipes[k - 1]!, readOnly: "Versions can be edited, not created or deleted, here. Regenerating makes a new one." };
        if (rest[2] === "reasoning") {
          const reasoning = this.reasonings(message.id)[k - 1] ?? "";
          if (!reasoning.trim()) throw new ValidationError(noReasoning(path));
          return { path: `${path}/reasoning`, key: "", value: reasoning, readOnly: fixed, fixed };
        }
      }
    }
    if (root === "chats" && a && b === "memories" && c && rest.length <= 1) {
      const { chat, memory, number } = this.findMemory(a, c);
      const base = `chats/${chat.name}/memories/${number}`;
      if (rest.length === 1) {
        if (rest[0] !== "passage") throw new ValidationError(`A memory has its line (${base}) and its passage (${base}/passage), nothing else.`);
        const fixed = "A memory's passage is the message's own words, kept as they were. The person can bookmark the moment again to keep other words.";
        return { path: `${base}/passage`, key: "", value: memory.quote, readOnly: fixed, fixed };
      }
      return { path: base, key: `memory:${memory.id}`, value: memory.why, readOnly: "Only the person bookmarks or removes memories. Write why it mattered here." };
    }
    if (root === "chats" && a && b === "lore" && c && rest.length === 0) {
      const chat = this.findChat(a);
      const notes = this.store.loreNotes(chat.id);
      const note = notes.find((n) => n.id === c) ?? notes.find((n) => norm(n.name) === norm(c));
      if (note) return { path: `chats/${chat.name}/lore/${note.name}`, key: `lore:${note.id}`, value: this.loreValue(note), remove: () => this.removeLore(note.id) };
      return {
        path: `chats/${chat.name}/lore/${c}`,
        key: "",
        value: null,
        create: (text) => ({ key: `lore:${this.store.addLore(chat.id, { ...this.loreInput(chat.id, text), name: c }).id}`, meta: null }),
      };
    }
    if (root === "chats" && a && b === "layout" && !c) {
      const chat = this.findChat(a);
      return {
        path: `chats/${chat.name}/layout`,
        key: `layout:${chat.id}`,
        value: this.layoutText(chat.id),
        readOnly: "Every chat has its layout. Add or delete a block under blocks/; here you switch blocks on or off, move them, and set their role and depth.",
      };
    }
    if (root === "chats" && a && b === "cast" && !c) {
      const chat = this.findChat(a);
      return {
        path: `chats/${chat.name}/cast`,
        key: `cast:${chat.id}`,
        value: this.castText(chat.id),
        readOnly: "The cast list always exists. Change who's onstage or offstage by editing its lines.",
      };
    }
    if (root === "chats" && a && b === "blocks" && c && rest.length === 0) {
      const chat = this.findChat(a);
      const named = this.blockNames(chat.id);
      const hit = named.find((x) => x.block.id === c) ?? named.find((x) => norm(x.name) === norm(c));
      if (hit) {
        const block = hit.block;
        const key = block.kind === "main" ? "main" : block.kind === "field" ? `field:${block.fieldId}` : `block:${block.id}`;
        if (block.kind === "memories") {
          const fixed = `${hit.name} is written from the chat's bookmarked memories: edit their lines under chats/${chat.name}/memories/. Move it or switch it off in the layout.`;
          return { path: `chats/${chat.name}/blocks/${hit.name}`, key: "", value: block.content, readOnly: fixed, fixed };
        }
        if (block.kind === "lore") {
          const fixed = `${hit.name} is written from the lore notes that are awake: edit them under chats/${chat.name}/lore/. Move it or switch it off in the layout.`;
          return { path: `chats/${chat.name}/blocks/${hit.name}`, key: "", value: block.content, readOnly: fixed, fixed };
        }
        return {
          path: `chats/${chat.name}/blocks/${hit.name}`,
          key,
          value: block.content,
          remove: block.kind === "text" ? () => this.removeBlock(block.id) : undefined,
          readOnly:
            block.kind === "text"
              ? undefined
              : block.kind === "note"
                ? "Every chat keeps its notes. Empty this one instead: an empty note sends nothing."
                : "Only the chat's own text blocks can be deleted. Switch this one off on the prompts page instead.",
        };
      }
      return {
        path: `chats/${chat.name}/blocks/${c}`,
        key: "",
        value: null,
        create: (text) => {
          const created = this.store.createBlock(chat.id, { title: c, content: text });
          return { key: `block:${created.id}`, meta: null };
        },
      };
    }
    if (root === "agent" && parts.length >= 2) {
      const stored = this.storedFilePath(parts.slice(1));
      const file = this.agent.file(stored);
      return {
        path: this.displayFilePath(stored),
        key: `file:${stored}`,
        value: file ? file.content : null,
        create: (text) => (this.agent.writeFile(stored, text), { key: `file:${stored}`, meta: null }),
        remove: () => (this.agent.deleteFile(stored), null),
      };
    }
    throw new ValidationError(`"${where || "/"}" isn't something that holds text. Use list to see what's there; the top folders are cards/, prompt/, chats/ and agent/.`);
  }

  // --------------------------------------------------------------- read

  /** What's in a folder. */
  list(path = ""): Entry[] {
    const parts = split(path);
    const [root, a, b] = parts;
    if (parts.length === 0) {
      return [
        { path: "cards/", note: "every card and its fields" },
        { path: "prompt/", note: "the main prompt" },
        { path: "chats/", note: "every chat: its messages and prompt blocks" },
        { path: "agent/", note: "your own files: index.md, personality.md, notes/, chats/" },
      ];
    }
    if (root === "prompt" && parts.length === 1) return [{ path: "prompt/main", note: "shared by every chat" }];
    if (root === "cards") {
      if (parts.length === 1) return this.store.cards().map((c) => ({ path: `cards/${c.name}/`, note: [c.isPersona ? "persona" : "", c.isCharacter ? "" : "not a character"].filter(Boolean).join(", ") || undefined }));
      if (parts.length === 2) {
        const card = this.findCard(a!);
        return card.fields.map((f) => ({ path: `cards/${card.name}/${f.title}`, note: f.content ? `${f.content.length} chars` : "empty" }));
      }
    }
    if (root === "chats") {
      if (parts.length === 1) return this.store.chats().map((c) => ({ path: `chats/${c.name}/`, note: this.chatNote(c) }));
      const chat = this.findChat(a!);
      if (parts.length === 2) {
        const count = this.store.messages(chat.id).length;
        const cards = new Map(this.store.cards().map((c) => [c.id, c.name]));
        const names = (ids: string[]) => ids.map((id) => cards.get(id) ?? id).join(", ") || "nobody";
        return [
          { path: `chats/${chat.name}/messages/`, note: `${count} messages` },
          { path: `chats/${chat.name}/blocks/`, note: "its prompt, block by block, with its notes (Story so far, Right now, Who knows what)" },
          { path: `chats/${chat.name}/layout`, note: "every block in the order sent: on or off, role, depth. Edit it to switch, move or place them" },
          { path: `chats/${chat.name}/memories/`, note: `${this.store.memories(chat.id).length} bookmarked memories, sent in What comes to mind while on` },
          { path: `chats/${chat.name}/lore/`, note: `${this.store.loreNotes(chat.id).length} lore notes, sent in Lore only while they come up` },
          { path: `chats/${chat.name}/cast`, note: `onstage: ${names(chat.cast.filter((id) => !chat.offstage.includes(id)))}; offstage: ${names(chat.offstage)}` },
          { path: `agent/chats/${chat.name}/`, note: "your folder for this chat" },
        ];
      }
      if (parts.length === 3 && b === "messages") {
        return this.store.messages(chat.id).map((m, i) => this.messageEntry(chat, m, i + 1));
      }
      const range = b === "messages" && parts.length === 4 ? this.messageRange(chat.id, parts[3]!) : null;
      if (range) return range.messages.map((m, i) => this.messageEntry(chat, m, range.first + i));
      // One message: its versions and its reasoning.
      if (b === "messages" && parts[3] && (parts.length === 4 || (parts.length === 5 && parts[4] === "versions"))) {
        const { message, number } = this.findMessage(chat.id, parts[3]);
        const base = `chats/${chat.name}/messages/${number}`;
        const reasonings = this.reasonings(message.id);
        const entries: Entry[] = message.swipes.map((text, k) => ({
          path: `${base}/versions/${k + 1}`,
          note: `${k === message.swipeIndex ? "shown, " : ""}${reasonings[k]?.trim() ? `reasoning at ${base}/versions/${k + 1}/reasoning, ` : ""}${preview(text)}`,
        }));
        if (parts.length === 4 && message.reasoning.trim()) entries.unshift({ path: `${base}/reasoning`, note: "the reasoning behind the version shown (read only)" });
        return entries;
      }
      if (parts.length === 3 && b === "memories") {
        return this.store.memories(chat.id).map((memory, i) => ({
          path: `chats/${chat.name}/memories/${i + 1}`,
          note: `${this.memoryLine(chat, memory)}: ${memory.why.trim() ? preview(memory.why) : "no line yet"} · passage: ${preview(memory.quote, 50)}`,
        }));
      }
      if (parts.length === 3 && b === "lore") {
        return this.store.loreView(chat.id).map((n) => {
          const state = n.parked ? "held back: the story went back to before it was written (set Wake to use it)" : n.wake === "off" ? "off" : n.wake === "on" ? "always on" : n.awake ? `awake: "${n.cue}"${n.by === "right now" ? " is in Right now" : `, ${n.left} more turn${n.left === 1 ? "" : "s"}`}` : "asleep";
          return { path: `chats/${chat.name}/lore/${n.name}`, note: `${state}${n.cues.length ? ` · cues: ${n.cues.join(", ")}` : ""} · ${n.content ? preview(n.content) : "empty"}` };
        });
      }
      if (parts.length === 4 && b === "memories") {
        const { memory, number } = this.findMemory(chat.id, parts[3]!);
        const base = `chats/${chat.name}/memories/${number}`;
        return [
          { path: base, note: `why it mattered, in the holder's voice: ${memory.why.trim() ? preview(memory.why) : "not written yet"}` },
          { path: `${base}/passage`, note: `the moment word for word (read only): ${preview(memory.quote)}` },
        ];
      }
      if (parts.length === 3 && b === "blocks") {
        const cards = new Map(this.store.cards().map((c) => [c.id, c]));
        return this.store.blocks(chat.id).map((block) => {
          if (block.kind === "history") return { path: `chats/${chat.name}/messages/`, note: "the chat history goes here" };
          const name = this.blockNames(chat.id).find((x) => x.block.id === block.id)!.name;
          const where = block.depth === null ? "" : `, depth ${block.depth}`;
          const source = block.kind === "main" ? "shared main prompt" : block.kind === "field" ? "card field" : block.kind === "note" ? "this chat's note" : block.kind === "memories" ? "written from the chat's memories" : block.kind === "lore" ? "written from the chat's lore notes" : "this chat's own";
          const held = heldBack(block, cards) ? ", not sent: its card is offstage" : "";
          return { path: `chats/${chat.name}/blocks/${name}`, note: `${source}, ${block.role}${where}${block.enabled ? "" : ", off"}${timerNote(block)}${block.kind === "note" && !block.content.trim() ? ", empty" : ""}${block.kind === "note" && block.title === SUMMARY_NOTE ? this.reachNote(chat) : ""}${held}` };
        });
      }
    }
    if (root === "agent") {
      const prefix = parts.length > 1 ? this.storedFilePath(parts.slice(1)) + "/" : "";
      const files = this.agent.files().filter((f) => f.path.startsWith(prefix));
      const entries = new Map<string, Entry>();
      for (const f of files) {
        const rest = f.path.slice(prefix.length).split("/");
        const stored = prefix + rest[0];
        if (rest.length === 1) entries.set(stored, { path: this.displayFilePath(stored), note: `${f.content.length} chars` });
        else entries.set(stored + "/", { path: this.displayFilePath(stored) + "/" });
      }
      // The layout is always there, even before anything is saved in it.
      if (prefix === "") {
        entries.set("notes/", { path: "agent/notes/", note: "drafts and anything else to keep" });
        entries.set("chats/", { path: "agent/chats/", note: "a folder for each chat" });
      }
      if (prefix === "chats/") for (const c of this.store.chats()) entries.set(`chats/${c.id}/`, { path: `agent/chats/${c.name}/` });
      return [...entries.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([, e]) => e);
    }
    throw new ValidationError(`"${parts.join("/")}" isn't a folder. Use read for text.`);
  }

  /** "534 messages, branch of Night Market (its first 520 came from there)". */
  private chatNote(chat: Chat): string {
    const count = `${this.store.messages(chat.id).length} messages`;
    const from = this.store.branchedFrom(chat.id);
    return from ? `${count}, branch of ${from.parent ?? "a deleted chat"} (its first ${from.shared} came from there)` : count;
  }

  /** How far the Story so far reaches, for a listing. */
  private reachNote(chat: Chat): string {
    const s = foldStatus(chat, this.store.messages(chat.id));
    if (!s.covered) return ", no messages folded in yet";
    return `, covers messages 1 to ${s.covered}${s.stale ? ", one of which was edited, deleted or swapped since: check it still fits" : ""}`;
  }

  /** The text at a path, and its full path. */
  read(path: string): { path: string; text: string } {
    const target = this.target(path);
    if (target.value === null) throw new ValidationError(`Nothing is at ${target.path} yet.`);
    return { path: target.path, text: target.value };
  }

  /** Every text under a path, for searching. */
  *texts(path = ""): Generator<{ path: string; text: string }> {
    const parts = split(path);
    let leaf: { path: string; text: string } | null = null;
    // A range of messages is searched one message at a time, so each hit has its own path.
    const range = parts[0] === "chats" && parts[2] === "messages" && parts.length === 4 && this.messageRange(parts[1]!, parts[3]!) !== null;
    try {
      if (!range) leaf = this.read(parts.join("/"));
    } catch {
      leaf = null;
    }
    if (leaf) {
      yield leaf;
      return;
    }
    // History blocks list the messages folder: don't walk it twice.
    const seen = new Set<string>();
    for (const entry of this.list(parts.join("/"))) {
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      if (parts[0] === "chats" && parts[2] === "blocks" && entry.path.endsWith("/")) continue;
      if (parts[0] === "chats" && parts.length === 2 && entry.path.startsWith("agent/")) continue;
      if (entry.path.endsWith("/")) yield* this.texts(entry.path);
      else {
        try {
          yield this.read(entry.path);
        } catch {
          // Listed but empty (a new folder): nothing to search.
        }
      }
    }
  }

  // -------------------------------------------------------------- write

  /** Replace the text at a path, or create it. Logged. */
  write(path: string, text: string, ctx: EditContext): AgentEdit {
    if (typeof text !== "string") throw new ValidationError("The text must be text.");
    const target = this.target(path);
    if (target.fixed) throw new ValidationError(target.fixed);
    if (target.value === text) throw new ValidationError(`${target.path} already says exactly that. Nothing changed.`);
    if (target.value === null) {
      if (!target.create) throw new ValidationError(target.readOnly ?? `${target.path} can't be created.`);
      const made = target.create(text);
      return this.agent.addEdit({ ...ctx, path: target.path, target: made.key, before: null, after: this.valueOf(made.key) ?? text, meta: made.meta });
    }
    if (target.key.startsWith("message:") && text.trim() === "") throw new ValidationError("A message can't be empty.");
    this.setValue(target.key, text);
    // Logged as it reads back: a list (the cast, the layout) is kept in its own form, so a later revert sees it unchanged.
    const after = this.valueOf(target.key) ?? text;
    if (after === target.value) throw new ValidationError(`${target.path} already says that. Nothing changed.`);
    return this.agent.addEdit({ ...ctx, path: target.path, target: target.key, before: target.value, after, meta: null });
  }

  /**
   * Copy messages `first` to `last` of one chat to the end of another, as
   * one logged change (undone as one). Messages the other chat already has
   * (branches share the ones from before they split) are refused, so a
   * scene can't end up in it twice.
   */
  copyMessages(fromName: string, first: number, last: number, toName: string, ctx: EditContext): { edit: AgentEdit; from: Chat; to: Chat; before: Message | null; copied: Message[]; start: number; memories: number } {
    const from = this.findChat(fromName);
    const to = this.findChat(toName);
    if (from.id === to.id) throw new ValidationError("Those are the same chat. Messages are copied from one chat to another.");
    const { messages } = this.messageRange(from.id, `${first}-${last}`)!;
    if (messages.length > MAX_COPY) throw new ValidationError(`That's ${messages.length} messages. Copy at most ${MAX_COPY} at a time.`);
    this.checkIdle(to.id);
    const there = this.store.messages(to.id);
    const same = (a: Message, b: Message) => a.createdAt === b.createdAt && a.role === b.role && a.author === b.author && a.swipes.some((s) => b.swipes.includes(s));
    const already = messages.flatMap((m, i) => {
      const at = there.findIndex((t) => same(m, t));
      return at < 0 ? [] : [{ n: first + i, at: at + 1 }];
    });
    if (already.length) {
      const [a, z] = [already[0]!, already.at(-1)!];
      const which = already.length === 1 ? `message ${a.n} (it's message ${a.at} there)` : `${already.length} of these, from message ${a.n} to ${z.n} (${a.at} to ${z.at} there)`;
      throw new ValidationError(`${to.name} already has ${which}. Nothing was copied. Pick only messages it doesn't have.`);
    }
    return this.store.db.transaction(() => {
      const held = this.store.memories(to.id).length;
      const id = this.store.copyMessages(to.id, messages);
      const start = there.length + 1;
      const path = `chats/${to.name}/messages/${start}${messages.length > 1 ? `-${there.length + messages.length}` : ""}`;
      const edit = this.agent.addEdit({ ...ctx, path, target: `copied:${id}`, before: null, after: this.store.copyText(id), meta: null });
      return { edit, from, to, before: there.at(-1) ?? null, copied: messages, start, memories: this.store.memories(to.id).length - held };
    })();
  }

  private checkIdle(chatId: string): void {
    if (this.busy(chatId)) throw new ValidationError(`A reply is being written in ${this.store.chat(chatId).name}. Wait for it to finish, or stop it, then try again.`);
  }

  /** The chat's own block at a path, and its full path. */
  private blockAt(path: string): { block: PromptBlock; path: string } {
    const target = this.target(path);
    const [kind, id] = target.key.split(":");
    if (kind === "lore") throw new ValidationError(`${target.path} is a lore note: edit its "Name:" line to rename it, and its "Stay:" or "Wake:" line for when it's sent.`);
    if (kind !== "block") throw new ValidationError(`${target.path} isn't one of a chat's own blocks. Give a path like chats/<chat>/blocks/<block>.`);
    return { block: this.store.block(id!), path: target.path };
  }

  /** Give a chat's own text block another name. Logged. */
  rename(path: string, name: string, ctx: EditContext): AgentEdit {
    const { block, path: from } = this.blockAt(path);
    const title = typeof name === "string" ? name.trim() : "";
    if (title === block.title) throw new ValidationError(`${from} is already called that. Nothing changed.`);
    if (this.blockNames(block.chatId).some((x) => x.block.id !== block.id && norm(x.name) === norm(title.replace(/\//g, "-")))) throw new ValidationError(`This chat already has a block called "${title}". Pick another name.`);
    const after = this.store.updateBlock(block.id, { title }).title;
    return this.agent.addEdit({ ...ctx, path: from, target: `title:${block.id}`, before: block.title, after, meta: null });
  }

  /** Send a block for this many more replies, then stop (null: every reply again). Logged. */
  setTimer(path: string, replies: number | null, ctx: EditContext): AgentEdit {
    const { block, path: full } = this.blockAt(path);
    const before = timerText(this.store.timer(block.id));
    if (checkTimer(replies) === null && block.timer === null) throw new ValidationError(`${full} has no timer: it's sent every time already. Nothing changed.`);
    this.store.updateBlock(block.id, { timer: replies });
    return this.agent.addEdit({ ...ctx, path: full, target: `timer:${block.id}`, before, after: timerText(this.store.timer(block.id)), meta: null });
  }

  /** After an edit put new words in a block whose timer had run out: start it over, logged as a change of its own (null: nothing to do). */
  restartTimer(edit: AgentEdit, ctx: EditContext): AgentEdit | null {
    const [kind, id] = edit.target.split(":");
    if (kind !== "block" || edit.after === null) return null;
    const block = this.store.block(id!);
    return ranOut(block) ? this.setTimer(edit.path, block.timer, ctx) : null;
  }

  /** Delete what's at a path. Logged, with what's needed to put it back. */
  remove(path: string, ctx: EditContext): AgentEdit {
    const target = this.target(path);
    if (target.value === null) throw new ValidationError(`Nothing is at ${target.path}.`);
    if (!target.remove) throw new ValidationError(target.readOnly ?? `${target.path} can't be deleted.`);
    const meta = target.remove();
    return this.agent.addEdit({ ...ctx, path: target.path, target: target.key, before: target.value, after: null, meta });
  }

  /** The text a logged target holds now (null: it's gone). */
  valueOf(key: string): string | null {
    const [kind, id, version] = key.split(":");
    const rest = key.slice(kind!.length + 1);
    if (kind === "main") return this.store.settings().mainPrompt;
    if (kind === "field") return (this.store.db.query("SELECT content FROM card_fields WHERE id = ?").get(id!) as { content: string } | null)?.content ?? null;
    if (kind === "block") return (this.store.db.query("SELECT content FROM prompt_blocks WHERE id = ? AND kind IN ('text', 'note')").get(id!) as { content: string } | null)?.content ?? null;
    if (kind === "title") return (this.store.db.query("SELECT title FROM prompt_blocks WHERE id = ? AND kind = 'text'").get(id!) as { title: string } | null)?.title ?? null;
    if (kind === "timer") return this.store.db.query("SELECT 1 FROM prompt_blocks WHERE id = ?").get(id!) ? timerText(this.store.timer(id!)) : null;
    if (kind === "cast") {
      try {
        return this.castText(id!);
      } catch {
        return null;
      }
    }
    if (kind === "layout") {
      try {
        this.store.chat(id!);
        return this.layoutText(id!);
      } catch {
        return null;
      }
    }
    if (kind === "message") {
      try {
        return this.store.message(id!).swipes[Number(version)] ?? null;
      } catch {
        return null;
      }
    }
    if (kind === "copied") {
      try {
        return this.store.copyText(id!);
      } catch {
        return null;
      }
    }
    if (kind === "file") return this.agent.file(rest)?.content ?? null;
    if (kind === "memory") {
      try {
        return this.store.memory(id!).why;
      } catch {
        return null;
      }
    }
    if (kind === "lore") {
      try {
        return this.loreValue(this.store.loreNote(id!));
      } catch {
        return null;
      }
    }
    throw new ValidationError(`Unknown change target ${key}.`);
  }

  private setValue(key: string, text: string): void {
    const [kind, id, version] = key.split(":");
    const rest = key.slice(kind!.length + 1);
    if (kind === "main") this.store.updateSettings({ mainPrompt: text });
    else if (kind === "field") {
      const row = this.store.db.query("SELECT card_id FROM card_fields WHERE id = ?").get(id!) as { card_id: string } | null;
      if (!row) throw new NotFoundError("field");
      this.store.db.query("UPDATE card_fields SET content = ? WHERE id = ?").run(text, id!);
      this.store.db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), row.card_id);
    } else if (kind === "block") this.store.updateBlock(id!, { content: text }, { restart: false });
    else if (kind === "title") this.store.updateBlock(id!, { title: text });
    else if (kind === "timer") this.store.setTimer(id!, parseTimer(text));
    else if (kind === "message") {
      const m = this.store.message(id!);
      const index = Number(version);
      if (!(index >= 0 && index < m.swipes.length)) throw new NotFoundError("message version");
      const swipes = [...m.swipes];
      swipes[index] = text;
      this.store.db.query("UPDATE messages SET swipes = ?, edited_at = ? WHERE id = ?").run(JSON.stringify(swipes), new Date().toISOString(), id!);
    } else if (kind === "cast") this.setCastText(id!, text);
    else if (kind === "layout") this.setLayoutText(id!, text);
    else if (kind === "file") this.agent.writeFile(rest, text);
    else if (kind === "memory") this.store.updateMemory(id!, { why: text });
    else if (kind === "lore") {
      const note = this.store.loreNote(id!);
      this.store.updateLore(id!, this.loreInput(note.chatId, text, note));
    }
    else throw new ValidationError(`Unknown change target ${key}.`);
  }

  private removeField(fieldId: string): Record<string, unknown> {
    const row = this.store.db.query("SELECT * FROM card_fields WHERE id = ?").get(fieldId) as Row;
    this.store.db.query("DELETE FROM card_fields WHERE id = ?").run(fieldId);
    return { cardId: row.card_id, key: row.key, title: row.title, position: row.position };
  }

  private removeBlock(blockId: string): Record<string, unknown> {
    const row = this.store.db.query("SELECT * FROM prompt_blocks WHERE id = ?").get(blockId) as Row;
    const timer = this.store.timer(blockId);
    this.store.deleteBlock(blockId);
    return { chatId: row.chat_id, title: row.title, role: row.role, enabled: row.enabled, depth: row.depth, position: row.position, nudge: row.nudge, timer };
  }

  private removeLore(id: string): Record<string, unknown> {
    const note = this.store.loreNote(id);
    this.store.deleteLore(id);
    return { note };
  }

  /** Put back something deleted, under its old id. */
  private restore(key: string, text: string, meta: Record<string, unknown> | null): void {
    const [kind, id] = key.split(":");
    const rest = key.slice(kind!.length + 1);
    const db = this.store.db;
    if (kind === "file") this.agent.writeFile(rest, text);
    else if (kind === "field" && meta) {
      this.store.card(meta.cardId as string);
      db.query("UPDATE card_fields SET position = position + 1 WHERE card_id = ? AND position >= ?").run(meta.cardId as string, meta.position as number);
      db.query("INSERT INTO card_fields (id, card_id, key, title, content, position) VALUES (?, ?, ?, ?, ?, ?)").run(id!, meta.cardId as string, meta.key as string, meta.title as string, text, meta.position as number);
    } else if (kind === "block" && meta) {
      this.store.chat(meta.chatId as string);
      db.query("UPDATE prompt_blocks SET position = position + 1 WHERE chat_id = ? AND position >= ?").run(meta.chatId as string, meta.position as number);
      db.query("INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, enabled, depth, position, nudge) VALUES (?, ?, 'text', ?, ?, ?, ?, ?, ?, ?)").run(
        id!,
        meta.chatId as string,
        meta.title as string,
        text,
        meta.role as string,
        meta.enabled as number,
        (meta.depth as number | null) ?? null,
        meta.position as number,
        (meta.nudge as number | undefined) ?? 0,
      );
      this.store.setTimer(id!, (meta.timer as Timer | undefined) ?? null);
    } else if (kind === "copied" && meta) {
      this.checkIdle(this.store.copyChat(id!));
      this.store.restoreCopy(id!, meta);
    } else if (kind === "lore" && meta) {
      this.store.insertLore(meta.note as LoreNote);
      if (this.valueOf(key) !== text) this.setValue(key, text);
    } else throw new ValidationError("That can't be put back: what held it is gone.");
  }

  /** Remove what a key holds; returns what's needed to put it back where it was. */
  private delete(key: string): Record<string, unknown> | null {
    const [kind, id] = key.split(":");
    const rest = key.slice(kind!.length + 1);
    if (kind === "file") return (this.agent.deleteFile(rest), null);
    if (kind === "field") return this.removeField(id!);
    if (kind === "block") return this.removeBlock(id!);
    if (kind === "lore") return this.removeLore(id!);
    if (kind === "copied") {
      this.checkIdle(this.store.copyChat(id!));
      return this.store.removeCopy(id!);
    }
    throw new ValidationError("That can't be removed.");
  }

  /**
   * Undo a logged change. If the text has changed since (you edited it
   * after the agent did), it's left alone unless `force` is set, so a
   * revert never throws away newer work without asking.
   */
  revert(editId: string, force = false, setAside = false): AgentEdit {
    const edit = this.agent.edit(editId);
    if (edit.revertedAt) throw new ValidationError("That change is already reverted.");
    const now = this.valueOf(edit.target);
    if (!force && differs(edit.target, now, edit.after)) {
      throw new ConflictError(`${edit.path} has changed since this edit, so reverting would also undo the newer changes. Revert anyway to put back the text from before the edit.`);
    }
    this.store.db.transaction(() => {
      if (edit.before === null) {
        // Taking away something it made: keep where it was, so it can be put back.
        if (now !== null) this.agent.setEditMeta(edit.id, this.delete(edit.target));
      } else if (now === null) this.restore(edit.target, edit.before, edit.meta);
      else this.setValue(edit.target, edit.before);
    })();
    return this.agent.markReverted(edit.id, setAside);
  }

  /**
   * Undo several changes at once, newest first (a reroll or a rewind taking
   * back what its answers did). A conflict leaves everything as it was,
   * unless `force`. `setAside` marks them to be put back if that answer's
   * version is switched back to.
   */
  revertEdits(edits: AgentEdit[], force = false, setAside = false): AgentEdit[] {
    const open = this.agent.inOrder(edits.filter((e) => !e.revertedAt)).reverse();
    // Checked one by one as they're undone: a change can depend on an earlier one (a renamed block, then the layout naming it).
    return this.store.db.transaction(() =>
      open.map((e) => {
        if (!force && differs(e.target, this.valueOf(e.target), e.after)) throw new ConflictError(`${e.path} has changed since the agent's edit, so undoing what it did would also undo your newer changes. Go ahead anyway to put back the text from before.`);
        return this.revert(e.id, true, setAside);
      }),
    )();
  }

  /**
   * Put changes back in place, oldest first (switching back to an answer's
   * version). A conflict leaves everything as it was, unless `force`.
   */
  reapplyEdits(edits: AgentEdit[], force = false): AgentEdit[] {
    const order = this.agent.inOrder(edits.filter((e) => e.revertedAt));
    return this.store.db.transaction(() =>
      order.map((e) => {
        const now = this.valueOf(e.target);
        if (!force && differs(e.target, now, e.before)) throw new ConflictError(`${e.path} has changed since that version, so putting its changes back would undo your newer ones. Go ahead anyway to put that version's text back.`);
        if (e.after === null) {
          if (now !== null) this.agent.setEditMeta(e.id, this.delete(e.target));
        } else if (now === null) this.restore(e.target, e.after, this.agent.edit(e.id).meta);
        else this.setValue(e.target, e.after);
        return this.agent.markApplied(e.id);
      }),
    )();
  }

  /** Undo every change of one turn, newest first. Stops at the first conflict, changing nothing, unless `force`. */
  revertTurn(turnId: string, force = false): AgentEdit[] {
    return this.revertEdits(this.agent.edits({ turnId, limit: 1000 }), force);
  }
}

/** Whether a logged target holds something else now. For a timer only its length counts: replies since may have moved where it counts from. */
function differs(target: string, now: string | null, logged: string | null): boolean {
  if (target.startsWith("timer:") && now !== null && logged !== null) return parseTimer(now)?.length !== parseTimer(logged)?.length;
  return now !== logged;
}

/** A block's timer in a listing: ", for 3 replies (2 left)". */
function timerNote(b: PromptBlock): string {
  if (b.timer === null) return "";
  return `, for ${b.timer} ${b.timer === 1 ? "reply" : "replies"} (${ranOut(b) ? "run out, not sent" : `${b.left} left`})`;
}

/** A revert that would undo newer changes too. */
export class ConflictError extends ValidationError {
  readonly conflict = true;
}

