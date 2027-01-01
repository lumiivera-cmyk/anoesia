/**
 * Reading and writing everything Anoesia keeps. The layout is in `db.ts`.
 *
 * Every method checks what it's given and throws `ValidationError` with a
 * message meant for you, or `NotFoundError` for an id that isn't there.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { DEFAULT_FIELDS, type ParsedCard } from "./cards.ts";
import { NotFoundError, ValidationError, newId } from "./errors.ts";
import { CHAT_NOTES, DEFAULT_MAIN_PROMPT, NOW_NOTE } from "./prompt.ts";
import { DEFAULT_STAY, LORE_TITLE, MAX_CUES, MAX_LORE, MAX_STAY, WAKES, lorePrompt, wakeOf } from "./lore.ts";
import { searchChats, type SearchResult, type SearchText } from "./search.ts";
import { MAX_QUOTE, MAX_WHY, MEMORIES_TITLE, RECALLS, memoriesText } from "./memories.ts";
import { MAX_KEEP, MIN_KEEP, SUMMARY_NOTE, appendPart, coverHash, namesLost } from "./summary.ts";
import { type Timer, checkTimer, ranOut, repliesAfter } from "./turns.ts";
import type { Background, BlockKind, Material, StoryState, Card, CardField, Chat, FieldKey, Finish, LoreNote, LoreWake, Memory, Message, Photo, Profile, PromptBlock, ProviderId, Recall, ReasoningEffort, Settings } from "./types.ts";

const now = () => new Date().toISOString();

export const DEFAULT_BACKGROUND: Background = { material: "lacquer", photo: "none", finish: "tamenuri", tint: 0.6, dim: 0.3, window: null, bend: 0.6 };

const DEFAULT_SETTINGS: Settings = {
  rpProfileId: "",
  mainPrompt: DEFAULT_MAIN_PROMPT,
  background: DEFAULT_BACKGROUND,
  agentProfileId: "",
  enterSends: true,
};

export const PHOTO_TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const POSITION = /^\d{1,3}% \d{1,3}%$/;
const FINISHES: Finish[] = ["roiro", "tamenuri", "shunkei"];
const PRESET_COLOURS = ["violet", "blue", "pink"];
const HEX = /^#[0-9A-F]{6}$/;

/** The blocks written from something else of the chat's, in the order a new chat gets them. */
const WRITTEN: [BlockKind, string][] = [["lore", LORE_TITLE], ["memories", MEMORIES_TITLE]];
/** The chat's own standing blocks: a card new to the cast goes ahead of them. */
const OWN_KINDS: BlockKind[] = ["note", "lore", "memories"];

type Row = Record<string, unknown>;

export class Store {
  constructor(readonly db: Database) {}

  // ------------------------------------------------------------ photos

  photos(): Photo[] {
    return (this.db.query("SELECT * FROM photos ORDER BY created_at, id").all() as Row[]).map(toPhoto);
  }

  findPhoto(id: string): (Photo & { ext: string }) | null {
    const row = this.db.query("SELECT * FROM photos WHERE id = ?").get(id) as Row | null;
    return row ? { ...toPhoto(row), ext: String(row.ext) } : null;
  }

  /** Record a photo whose file the caller saves as photos/<id>.<ext>. */
  addPhoto(raw: { name?: unknown; ext: string; tint?: unknown; position?: unknown }): Photo {
    if (!PHOTO_TYPES[raw.ext]) throw new ValidationError("A photo is a JPEG, PNG or WebP image.");
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 60) : "my photo";
    const tint = typeof raw.tint === "string" && HEX.test(raw.tint.toUpperCase()) ? raw.tint.toUpperCase() : "#15131C";
    const position = typeof raw.position === "string" && POSITION.test(raw.position) ? raw.position : "50% 50%";
    const id = newId();
    this.db.query("INSERT INTO photos (id, name, ext, tint, position, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, raw.ext, tint, position, now());
    return toPhoto(this.db.query("SELECT * FROM photos WHERE id = ?").get(id) as Row);
  }

  /** Forget a photo (the caller deletes its file). The background goes back to none if it was showing. */
  deletePhoto(id: string): { ext: string } {
    const photo = this.findPhoto(id);
    if (!photo) throw new NotFoundError("photo");
    this.db.query("DELETE FROM photos WHERE id = ?").run(id);
    return { ext: photo.ext };
  }

  // ------------------------------------------------------------ settings

  settings(): Settings {
    const rows = this.db.query("SELECT key, value FROM settings").all() as { key: string; value: string }[];
    const out: Settings = { ...DEFAULT_SETTINGS };
    for (const row of rows) if (row.key in out) (out as unknown as Row)[row.key] = JSON.parse(row.value);
    out.background = backgroundFromStore(out.background);
    // A photo that's gone (or one of the old built-in names) shows as none.
    if (out.background.photo !== "none" && !this.findPhoto(out.background.photo)) out.background.photo = "none";
    if (out.rpProfileId && !this.findProfile(out.rpProfileId)) out.rpProfileId = "";
    if (out.agentProfileId && !this.findProfile(out.agentProfileId)) out.agentProfileId = "";
    return out;
  }

  updateSettings(raw: Row): Settings {
    const clean: Partial<Settings> = {};
    if (raw.rpProfileId !== undefined) {
      if (typeof raw.rpProfileId !== "string") throw new ValidationError("rpProfileId must be text");
      if (raw.rpProfileId && !this.findProfile(raw.rpProfileId)) throw new NotFoundError("profile");
      clean.rpProfileId = raw.rpProfileId;
    }
    if (raw.agentProfileId !== undefined) {
      if (typeof raw.agentProfileId !== "string") throw new ValidationError("agentProfileId must be text");
      if (raw.agentProfileId && !this.findProfile(raw.agentProfileId)) throw new NotFoundError("profile");
      clean.agentProfileId = raw.agentProfileId;
    }
    if (raw.enterSends !== undefined) {
      if (typeof raw.enterSends !== "boolean") throw new ValidationError("enterSends must be true or false.");
      clean.enterSends = raw.enterSends;
    }
    if (raw.mainPrompt !== undefined) {
      if (typeof raw.mainPrompt !== "string") throw new ValidationError("The main prompt must be text.");
      clean.mainPrompt = raw.mainPrompt;
    }
    if (raw.background !== undefined) {
      clean.background = backgroundInput(raw.background, this.settings().background);
      if (clean.background.photo !== "none" && !this.findPhoto(clean.background.photo)) throw new NotFoundError("photo");
    }
    const put = this.db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    for (const [key, value] of Object.entries(clean)) put.run(key, JSON.stringify(value));
    return this.settings();
  }

  // ------------------------------------------------------------ profiles

  profiles(): Profile[] {
    return (this.db.query("SELECT * FROM profiles ORDER BY position, created_at").all() as Row[]).map(toProfile);
  }

  findProfile(id: string): Profile | null {
    const row = this.db.query("SELECT * FROM profiles WHERE id = ?").get(id) as Row | null;
    return row ? toProfile(row) : null;
  }

  profile(id: string): Profile {
    const p = this.findProfile(id);
    if (!p) throw new NotFoundError("profile");
    return p;
  }

  createProfile(raw: Row): Profile {
    const fields = profileFields(raw, true);
    const id = newId();
    const position = (this.db.query("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM profiles").get() as { n: number }).n;
    this.db
      .query(
        `INSERT INTO profiles (id, name, provider, model, temperature, max_tokens, top_p, min_p, reasoning_effort, extra_params, position, created_at)
         VALUES ($id, $name, $provider, $model, $temperature, $maxTokens, $topP, $minP, $reasoningEffort, $extraParams, $position, $createdAt)`,
      )
      .run({
        $id: id,
        $name: fields.name ?? "New profile",
        $provider: fields.provider ?? "nanogpt",
        $model: fields.model ?? "",
        $temperature: fields.temperature ?? 1,
        $maxTokens: fields.maxTokens ?? 1024,
        $topP: fields.topP ?? null,
        $minP: fields.minP ?? null,
        $reasoningEffort: fields.reasoningEffort ?? null,
        $extraParams: fields.extraParams ?? "",
        $position: position,
        $createdAt: now(),
      });
    // The first profile writes replies until you pick another.
    if (!this.settings().rpProfileId) this.updateSettings({ rpProfileId: id });
    return this.profile(id);
  }

  updateProfile(id: string, raw: Row): Profile {
    const merged = { ...this.profile(id), ...profileFields(raw, false) };
    this.db
      .query(
        `UPDATE profiles SET name = $name, provider = $provider, model = $model, temperature = $temperature, max_tokens = $maxTokens,
         top_p = $topP, min_p = $minP, reasoning_effort = $reasoningEffort, extra_params = $extraParams WHERE id = $id`,
      )
      .run({
        $id: id,
        $name: merged.name,
        $provider: merged.provider,
        $model: merged.model,
        $temperature: merged.temperature,
        $maxTokens: merged.maxTokens,
        $topP: merged.topP,
        $minP: merged.minP,
        $reasoningEffort: merged.reasoningEffort,
        $extraParams: merged.extraParams,
      });
    return this.profile(id);
  }

  deleteProfile(id: string): void {
    this.profile(id);
    this.db.query("DELETE FROM profiles WHERE id = ?").run(id);
  }

  // --------------------------------------------------------------- cards

  cards(): Card[] {
    const rows = this.db.query("SELECT * FROM cards ORDER BY is_persona DESC, name COLLATE NOCASE").all() as Row[];
    const fields = this.db.query("SELECT * FROM card_fields ORDER BY position").all() as Row[];
    const byCard = new Map<string, CardField[]>();
    for (const f of fields) {
      const list = byCard.get(f.card_id as string) ?? [];
      list.push(toField(f));
      byCard.set(f.card_id as string, list);
    }
    return rows.map((r) => toCard(r, byCard.get(r.id as string) ?? []));
  }

  card(id: string): Card {
    const row = this.db.query("SELECT * FROM cards WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("card");
    const fields = (this.db.query("SELECT * FROM card_fields WHERE card_id = ? ORDER BY position").all(id) as Row[]).map(toField);
    return toCard(row, fields);
  }

  /** A new card with its default fields (empty unless given) and any custom ones. */
  createCard(raw: Row): Card {
    const name = cleanName(raw.name);
    const id = newId();
    const at = now();
    const given = Array.isArray(raw.fields) ? (raw.fields as Row[]).map(fieldInput) : [];
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO cards (id, name, is_persona, is_character, colour, custom_colour, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, name, raw.isPersona === true ? 1 : 0, raw.isCharacter === false ? 0 : 1, raw.colour === undefined ? "violet" : colourInput(raw.colour), "", at, at);
      const insert = this.db.query("INSERT INTO card_fields (id, card_id, key, title, content, position) VALUES (?, ?, ?, ?, ?, ?)");
      let position = 0;
      for (const d of DEFAULT_FIELDS) {
        const content = given.filter((g) => g.key === d.key).map((g) => g.content).join("\n\n");
        insert.run(newId(), id, d.key, d.title, content, position++);
      }
      for (const g of given.filter((g) => g.key === "custom")) insert.run(newId(), id, "custom", g.title, g.content, position++);
    })();
    return this.card(id);
  }

  /**
   * Change a card: its name, switches, colour and fields. `fields`, when
   * given, is the whole list in the order they're sent: default fields are
   * matched by key and keep their ids (they can move but never go), custom
   * fields by id (new ones have none), and custom fields left out are
   * removed. A new order also reorders the card's folder in every chat
   * where its fields still sit together; a field a chat moved out stays put.
   */
  updateCard(id: string, raw: Row): Card {
    const card = this.card(id);
    this.db.transaction(() => {
      const name = raw.name !== undefined ? cleanName(raw.name) : card.name;
      const isPersona = raw.isPersona !== undefined ? raw.isPersona === true : card.isPersona;
      const isCharacter = raw.isCharacter !== undefined ? raw.isCharacter === true : card.isCharacter;
      const colour = raw.colour !== undefined ? colourInput(raw.colour) : card.colour;
      // A custom colour is remembered after switching back to a preset.
      let customColour = raw.customColour !== undefined ? (raw.customColour === "" ? "" : colourInput(raw.customColour)) : card.customColour;
      if (colour.startsWith("#")) customColour = colour;
      if (customColour && !customColour.startsWith("#")) throw new ValidationError("A custom colour is a hex like #FFB547.");
      this.db
        .query("UPDATE cards SET name = ?, is_persona = ?, is_character = ?, colour = ?, custom_colour = ?, updated_at = ? WHERE id = ?")
        .run(name, isPersona ? 1 : 0, isCharacter ? 1 : 0, colour, customColour, now(), id);
      if (Array.isArray(raw.fields)) {
        const incoming = (raw.fields as Row[]).map((f) => ({ ...fieldInput(f), id: typeof f.id === "string" ? f.id : "" }));
        const keep = new Set<string>();
        const update = this.db.query("UPDATE card_fields SET title = ?, content = ?, position = ? WHERE id = ? AND card_id = ?");
        const insert = this.db.query("INSERT INTO card_fields (id, card_id, key, title, content, position) VALUES (?, ?, ?, ?, ?, ?)");
        // Default fields that weren't sent keep their text and their old place; the rest go in the order given.
        const list = [...incoming];
        for (const existing of card.fields) {
          if (existing.key === "custom" || incoming.some((f) => f.key === existing.key)) continue;
          list.splice(Math.min(existing.position, list.length), 0, { key: existing.key, title: existing.title, content: existing.content, id: "" });
        }
        let position = 0;
        const seen = new Set<string>();
        for (const f of list) {
          if (f.key !== "custom") {
            if (seen.has(f.key)) throw new ValidationError(`The ${f.key} field is listed twice.`);
            seen.add(f.key);
            const d = DEFAULT_FIELDS.find((x) => x.key === f.key)!;
            const existing = card.fields.find((x) => x.key === f.key)!;
            update.run(d.title, f.content, position++, existing.id, id);
            keep.add(existing.id);
            continue;
          }
          const existing = card.fields.find((c) => c.id === f.id && c.key === "custom");
          if (existing) {
            update.run(f.title, f.content, position++, existing.id, id);
            keep.add(existing.id);
          } else {
            const fid = newId();
            insert.run(fid, id, "custom", f.title, f.content, position++);
            keep.add(fid);
          }
        }
        for (const f of card.fields) if (!keep.has(f.id)) this.db.query("DELETE FROM card_fields WHERE id = ?").run(f.id);
        this.reorderFolders(id);
      }
    })();
    return this.card(id);
  }

  /** In every chat, put a card's run of field blocks in the card's field order. */
  private reorderFolders(cardId: string): void {
    const order = new Map((this.db.query("SELECT id, position FROM card_fields WHERE card_id = ?").all(cardId) as { id: string; position: number }[]).map((f) => [f.id, f.position]));
    const chats = this.db.query("SELECT DISTINCT chat_id FROM prompt_blocks WHERE card_id = ?").all(cardId) as { chat_id: string }[];
    const update = this.db.query("UPDATE prompt_blocks SET position = ? WHERE id = ?");
    for (const { chat_id } of chats) {
      const rows = this.db.query("SELECT id, card_id, field_id, position FROM prompt_blocks WHERE chat_id = ? ORDER BY position").all(chat_id) as Row[];
      // The card's longest run of blocks is its folder.
      let best: [number, number] = [0, 0];
      for (let i = 0; i < rows.length; ) {
        if (rows[i]!.card_id !== cardId) {
          i++;
          continue;
        }
        let j = i;
        while (j < rows.length && rows[j]!.card_id === cardId) j++;
        if (j - i > best[1] - best[0]) best = [i, j];
        i = j;
      }
      const run = rows.slice(best[0], best[1]);
      const positions = run.map((r) => r.position as number);
      run.sort((a, b) => (order.get(a.field_id as string) ?? 0) - (order.get(b.field_id as string) ?? 0)).forEach((r, k) => update.run(positions[k]!, r.id as string));
    }
  }

  deleteCard(id: string): void {
    this.card(id);
    this.db.query("DELETE FROM cards WHERE id = ?").run(id);
  }

  importCards(parsed: ParsedCard[]): Card[] {
    if (parsed.length === 0) throw new ValidationError("No cards found. Each card starts with a line like `# Name`.");
    return this.db.transaction(() => parsed.map((p) => this.createCard({ name: p.name, fields: p.fields })))();
  }

  // --------------------------------------------------------------- chats

  chats(): Chat[] {
    const rows = this.db.query("SELECT * FROM chats ORDER BY updated_at DESC").all() as Row[];
    return rows.map((r) => this.toChat(r));
  }

  chat(id: string): Chat {
    const row = this.db.query("SELECT * FROM chats WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("chat");
    return this.toChat(row);
  }

  private toChat(row: Row): Chat {
    const rows = this.db.query("SELECT card_id, onstage FROM chat_cast WHERE chat_id = ? ORDER BY position").all(row.id as string) as { card_id: string; onstage: number }[];
    return {
      id: row.id as string,
      name: row.name as string,
      cast: rows.map((c) => c.card_id),
      offstage: rows.filter((c) => !c.onstage).map((c) => c.card_id),
      summary: { through: Number(row.summary_through ?? 0), hash: String(row.summary_hash ?? ""), keep: Number(row.summary_keep ?? 50), auto: Boolean(row.summary_auto ?? 1) },
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  createChat(raw: Row): Chat {
    const id = newId();
    const at = now();
    this.db.query("INSERT INTO chats (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, raw.name ? cleanName(raw.name) : "New chat", at, at);
    if (raw.cast !== undefined) this.setCast(id, raw.cast);
    return this.chat(id);
  }

  updateChat(id: string, raw: Row): Chat {
    const chat = this.chat(id);
    if (raw.name !== undefined) this.db.query("UPDATE chats SET name = ? WHERE id = ?").run(cleanName(raw.name), id);
    if (raw.cast !== undefined) this.setCast(id, raw.cast);
    if (raw.offstage !== undefined) this.setOffstage(id, raw.offstage);
    if (raw.summaryKeep !== undefined) {
      const keep = Number(raw.summaryKeep);
      if (!Number.isInteger(keep) || keep < MIN_KEEP || keep > MAX_KEEP) throw new ValidationError(`Keep ${MIN_KEEP} to ${MAX_KEEP} of the latest messages word for word.`);
      this.db.query("UPDATE chats SET summary_keep = ? WHERE id = ?").run(keep, id);
    }
    if (raw.summaryAuto !== undefined) {
      if (typeof raw.summaryAuto !== "boolean") throw new ValidationError("summaryAuto must be true or false.");
      this.db.query("UPDATE chats SET summary_auto = ? WHERE id = ?").run(raw.summaryAuto ? 1 : 0, id);
    }
    void chat;
    return this.chat(id);
  }

  /** Put these cast members offstage in a chat, and everyone else in its cast onstage. */
  private setOffstage(chatId: string, raw: unknown): void {
    if (!Array.isArray(raw) || raw.some((c) => typeof c !== "string")) throw new ValidationError("offstage must be a list of card ids.");
    const cast = this.chat(chatId).cast;
    const stray = (raw as string[]).find((id) => !cast.includes(id));
    if (stray) throw new ValidationError("Only cards in this chat's cast can go offstage.");
    const off = new Set(raw as string[]);
    const update = this.db.query("UPDATE chat_cast SET onstage = ? WHERE chat_id = ? AND card_id = ?");
    this.db.transaction(() => cast.forEach((cardId) => update.run(off.has(cardId) ? 0 : 1, chatId, cardId)))();
  }

  /** Replace a chat's cast with these card ids, in this order. */
  private setCast(chatId: string, raw: unknown): void {
    if (!Array.isArray(raw) || raw.some((c) => typeof c !== "string")) throw new ValidationError("The cast must be a list of card ids.");
    const ids = [...new Set(raw as string[])];
    for (const cardId of ids) this.card(cardId);
    // Whoever stays in the cast keeps their place on or off stage; newcomers arrive onstage.
    const offstage = new Set((this.db.query("SELECT card_id FROM chat_cast WHERE chat_id = ? AND onstage = 0").all(chatId) as { card_id: string }[]).map((r) => r.card_id));
    this.db.transaction(() => {
      this.db.query("DELETE FROM chat_cast WHERE chat_id = ?").run(chatId);
      const insert = this.db.query("INSERT INTO chat_cast (chat_id, card_id, position, onstage) VALUES (?, ?, ?, ?)");
      ids.forEach((cardId, i) => insert.run(chatId, cardId, i, offstage.has(cardId) ? 0 : 1));
    })();
  }

  deleteChat(id: string): void {
    this.chat(id);
    this.db.query("DELETE FROM chats WHERE id = ?").run(id);
    this.db.query("DELETE FROM macro_vars WHERE scope = ?").run(id);
    this.db.query("DELETE FROM prompt_history WHERE chat_id = ?").run(id);
  }

  private touch(chatId: string): void {
    this.db.query("UPDATE chats SET updated_at = ? WHERE id = ?").run(now(), chatId);
  }

  // -------------------------------------------------------- prompt blocks

  /**
   * A chat's prompt blocks, in order, made up to date first: a new chat
   * gets the main prompt, each cast card's fields in cast order, the
   * chat's notes, and the chat history; after that, a card added to the
   * cast gets its fields just before the history (and the notes, if they
   * sit right above it), a new field on a card
   * goes after that card's last block, and a card taken out of the cast
   * loses its blocks. A chat from before notes gets them just before the
   * history.
   *
   * What's left on their timers, and which lore is awake, are worked out
   * from `history`: the chat's messages, unless a reply is being written
   * again.
   */
  blocks(chatId: string, history?: Message[]): PromptBlock[] {
    const chat = this.chat(chatId);
    this.db.transaction(() => this.syncBlocks(chat))();
    const settings = this.settings();
    const rows = this.db
      .query(
        `SELECT b.*, f.title AS field_title, f.content AS field_content
         FROM prompt_blocks b LEFT JOIN card_fields f ON f.id = b.field_id
         WHERE b.chat_id = ? ORDER BY b.position`,
      )
      .all(chatId) as Row[];
    const offstage = new Set(chat.offstage);
    const blocks = rows.map((r) => toBlock(r, settings.mainPrompt, offstage));
    const memories = blocks.find((b) => b.kind === "memories");
    if (memories) memories.content = this.memoriesNow(chat);
    if (blocks.some((b) => b.timer !== null)) {
      const messages = history ?? (this.db.query("SELECT seq, role FROM messages WHERE chat_id = ?").all(chatId) as { seq: number; role: string }[]);
      blocks.forEach((b, i) => {
        if (b.timer !== null) b.left = Math.max(0, b.timer - repliesAfter(messages, rows[i]!.timer_from as number));
      });
    }
    const lore = blocks.find((b) => b.kind === "lore");
    if (lore) lore.content = this.loreNow(chat, blocks, history);
    return blocks;
  }

  /** The text "What comes to mind" sends now: the memories that are on, held by someone onstage. */
  private memoriesNow(chat: Chat): string {
    const names = new Map(chat.cast.map((id) => [id, this.card(id).name]));
    const onstage = new Set(chat.cast.filter((id) => !chat.offstage.includes(id)));
    return memoriesText(this.memories(chat.id), names, onstage);
  }

  /** The text the Lore block sends now: the notes that are awake. */
  private loreNow(chat: Chat, blocks: PromptBlock[], history?: Message[]): string {
    const notes = this.loreNotes(chat.id);
    if (!notes.length) return "";
    const messages = history ?? this.lateMessages(chat.id, notes);
    const rightNow = rightNowSent(blocks);
    return lorePrompt(notes.filter((n) => wakeOf(n, messages, rightNow).awake), this.cardNames());
  }

  /** The messages late enough that a mention in them could still keep one of these notes awake. */
  private lateMessages(chatId: string, notes: LoreNote[]): Message[] {
    const stay = Math.max(1, ...notes.map((n) => n.stay));
    const from = this.db.query("SELECT seq FROM messages WHERE chat_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1 OFFSET ?").get(chatId, stay - 1) as { seq: number } | null;
    return (this.db.query("SELECT * FROM messages WHERE chat_id = ? AND seq >= ? ORDER BY seq").all(chatId, from?.seq ?? 0) as Row[]).map(toMessage);
  }

  private cardNames(): Map<string, string> {
    return new Map((this.db.query("SELECT id, name FROM cards").all() as { id: string; name: string }[]).map((c) => [c.id, c.name]));
  }

  block(id: string): PromptBlock {
    const row = this.db.query("SELECT chat_id FROM prompt_blocks WHERE id = ?").get(id) as { chat_id: string } | null;
    if (!row) throw new NotFoundError("block");
    return this.blocks(row.chat_id).find((b) => b.id === id)!;
  }

  private syncBlocks(chat: Chat): void {
    const rows = () => this.db.query("SELECT id, kind, card_id, field_id FROM prompt_blocks WHERE chat_id = ? ORDER BY position").all(chat.id) as Row[];
    const insert = this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, card_id, field_id, title, content, role, position) VALUES (?, ?, ?, ?, ?, '', '', 'system', ?)");
    let blocks = rows();
    if (blocks.length === 0) {
      let position = 0;
      insert.run(newId(), chat.id, "main", null, null, position++);
      for (const cardId of chat.cast) for (const f of this.card(cardId).fields) insert.run(newId(), chat.id, "field", cardId, f.id, position++);
      for (const title of CHAT_NOTES) this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, title, role, position) VALUES (?, ?, 'note', ?, 'system', ?)").run(newId(), chat.id, title, position++);
      for (const [kind, title] of WRITTEN) this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, title, role, position) VALUES (?, ?, ?, ?, 'system', ?)").run(newId(), chat.id, kind, title, position++);
      this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, role, position) VALUES (?, ?, 'history', 'user', ?)").run(newId(), chat.id, position);
      return;
    }
    // Cards that left the cast take their blocks with them.
    const inCast = new Set(chat.cast);
    for (const b of blocks) if (b.kind === "field" && !inCast.has(b.card_id as string)) this.db.query("DELETE FROM prompt_blocks WHERE id = ?").run(b.id as string);
    blocks = rows();
    // The main prompt and the history always exist once.
    if (!blocks.some((b) => b.kind === "main")) blocks.unshift({ id: newId(), kind: "main", card_id: null, field_id: null, new: true });
    if (!blocks.some((b) => b.kind === "history")) blocks.push({ id: newId(), kind: "history", card_id: null, field_id: null, new: true });
    // Its notes, once each (a chat from before notes gets them just before the history).
    const notes = new Set((this.db.query("SELECT title FROM prompt_blocks WHERE chat_id = ? AND kind = 'note'").all(chat.id) as { title: string }[]).map((r) => r.title));
    const missing = CHAT_NOTES.filter((t) => !notes.has(t));
    // They go just before the history, ahead of the notes already there (the story so far reads before where it stands now).
    let notesAt = blocks.findIndex((b) => b.kind === "history");
    while (notesAt > 0 && blocks[notesAt - 1]!.kind === "note") notesAt--;
    if (missing.length) blocks.splice(notesAt, 0, ...missing.map((title) => ({ id: newId(), kind: "note", title, card_id: null, field_id: null, new: true })));
    // "What comes to mind", once (a chat from before memories gets it just before the history, after its notes).
    if (!blocks.some((b) => b.kind === "memories")) blocks.splice(blocks.findIndex((b) => b.kind === "history"), 0, { id: newId(), kind: "memories", title: MEMORIES_TITLE, card_id: null, field_id: null, new: true });
    // Its lore, once (a chat from before lore gets it just before the history, ahead of What comes to mind if that sits there).
    if (!blocks.some((b) => b.kind === "lore")) {
      let at = blocks.findIndex((b) => b.kind === "history");
      if (blocks[at - 1]?.kind === "memories") at--;
      blocks.splice(at, 0, { id: newId(), kind: "lore", title: LORE_TITLE, card_id: null, field_id: null, new: true });
    }
    // Fields with no block yet.
    for (const cardId of chat.cast) {
      for (const f of this.card(cardId).fields) {
        if (blocks.some((b) => b.field_id === f.id)) continue;
        const lastOfCard = blocks.map((b) => b.card_id).lastIndexOf(cardId);
        // A card new to the cast goes just before the history, ahead of the chat's notes if they sit there.
        let at = lastOfCard >= 0 ? lastOfCard + 1 : blocks.findIndex((b) => b.kind === "history");
        if (lastOfCard < 0) while (at > 0 && OWN_KINDS.includes(blocks[at - 1]!.kind as BlockKind)) at--;
        blocks.splice(at, 0, { id: newId(), kind: "field", card_id: cardId, field_id: f.id, new: true });
      }
    }
    const update = this.db.query("UPDATE prompt_blocks SET position = ? WHERE id = ?");
    blocks.forEach((b, i) => {
      if (b.new) {
        if (b.kind === "history") this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, role, position) VALUES (?, ?, 'history', 'user', ?)").run(b.id as string, chat.id, i);
        else if (OWN_KINDS.includes(b.kind as BlockKind)) this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, title, role, position) VALUES (?, ?, ?, ?, 'system', ?)").run(b.id as string, chat.id, b.kind as string, b.title as string, i);
        else insert.run(b.id as string, chat.id, b.kind as string, (b.card_id as string | null) ?? null, (b.field_id as string | null) ?? null, i);
      } else update.run(i, b.id as string);
    });
  }

  /** A new text block of the chat's own, just before the chat history. */
  createBlock(chatId: string, raw: Row): PromptBlock {
    const blocks = this.blocks(chatId);
    const at = blocks.findIndex((b) => b.kind === "history");
    const id = newId();
    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 200) : "New block";
    if (raw.content !== undefined && typeof raw.content !== "string") throw new ValidationError("A block's text must be text.");
    const role = raw.role === undefined ? "system" : checkRole(raw.role);
    const depth = raw.depth === undefined || raw.depth === null ? null : Number(raw.depth);
    if (depth !== null && (!Number.isInteger(depth) || depth < 0 || depth > 999)) throw new ValidationError("Depth is a whole number of messages from the end, 0 to 999.");
    if (raw.nudge !== undefined && typeof raw.nudge !== "boolean") throw new ValidationError("nudge must be true or false.");
    this.db.transaction(() => {
      this.db.query("UPDATE prompt_blocks SET position = position + 1 WHERE chat_id = ? AND position >= ?").run(chatId, at);
      this.db
        .query("INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, depth, position, nudge) VALUES (?, ?, 'text', ?, ?, ?, ?, ?, ?)")
        .run(id, chatId, title, (raw.content as string) ?? "", role, depth, at, raw.nudge ? 1 : 0);
    })();
    return this.block(id);
  }

  /**
   * Change a block. Its text is its source's: editing a card field's block
   * edits the card, and the main prompt's edits the main prompt in
   * settings, shared by every chat. New words in a block whose timer has
   * run out start it over (unless `restart` is false).
   */
  updateBlock(id: string, raw: Row, { restart = true } = {}): PromptBlock {
    const block = this.block(id);
    this.db.transaction(() => {
      if (raw.content !== undefined) {
        if (typeof raw.content !== "string") throw new ValidationError("A block's text must be text.");
        if (block.kind === "text" || block.kind === "note") this.db.query("UPDATE prompt_blocks SET content = ? WHERE id = ?").run(raw.content, id);
        else if (block.kind === "field") {
          this.db.query("UPDATE card_fields SET content = ? WHERE id = ?").run(raw.content, block.fieldId);
          this.db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(now(), block.cardId);
        } else if (block.kind === "main") this.updateSettings({ mainPrompt: raw.content });
        else if (block.kind === "memories") throw new ValidationError("What comes to mind is written from the chat's bookmarked memories. Change them in the scene menu.");
        else if (block.kind === "lore") throw new ValidationError("The Lore block is written from the chat's lore notes. Change them in the scene menu.");
        else throw new ValidationError("The chat history's text is the chat itself.");
        if (restart && ranOut(block) && raw.content !== block.content) this.startTimer(id, block.timer);
      }
      if (raw.timer !== undefined) {
        const length = checkTimer(raw.timer);
        if (length !== null && !canBeTimed(block)) throw new ValidationError(`Only ${NOW_NOTE} and a chat's own text blocks can have a timer.`);
        this.startTimer(id, length);
      }
      if (raw.title !== undefined) {
        if (block.kind !== "text") throw new ValidationError(block.kind === "note" ? "A chat note keeps its name." : block.kind === "memories" ? "What comes to mind keeps its name." : block.kind === "lore" ? "The Lore block keeps its name." : "Only your own blocks can be renamed here.");
        if (typeof raw.title !== "string" || !raw.title.trim()) throw new ValidationError("A block needs a title.");
        this.db.query("UPDATE prompt_blocks SET title = ? WHERE id = ?").run(raw.title.trim().slice(0, 200), id);
      }
      if (raw.role !== undefined) {
        if (block.kind === "history") throw new ValidationError("The chat history keeps each message's own role.");
        this.db.query("UPDATE prompt_blocks SET role = ? WHERE id = ?").run(checkRole(raw.role), id);
      }
      if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== "boolean") throw new ValidationError("enabled must be true or false.");
        if (block.kind === "history" && !raw.enabled) throw new ValidationError("The chat history can't be switched off.");
        this.db.query("UPDATE prompt_blocks SET enabled = ? WHERE id = ?").run(raw.enabled ? 1 : 0, id);
      }
      if (raw.nudge !== undefined) {
        if (typeof raw.nudge !== "boolean") throw new ValidationError("nudge must be true or false.");
        if (block.kind !== "text") throw new ValidationError("Only your own text blocks can be nudges.");
        this.db.query("UPDATE prompt_blocks SET nudge = ? WHERE id = ?").run(raw.nudge ? 1 : 0, id);
      }
      if (raw.depth !== undefined) {
        if (block.kind === "history") throw new ValidationError("The chat history can't go inside itself.");
        const depth = raw.depth === null || raw.depth === "" ? null : Number(raw.depth);
        if (depth !== null && (!Number.isInteger(depth) || depth < 0 || depth > 999)) throw new ValidationError("Depth is a whole number of messages from the end, 0 to 999.");
        this.db.query("UPDATE prompt_blocks SET depth = ? WHERE id = ?").run(depth, id);
      }
    })();
    return this.block(id);
  }

  /** Remove one of the chat's own text blocks. (Card fields leave with their card; the main prompt and history stay.) */
  deleteBlock(id: string): void {
    const block = this.block(id);
    if (block.kind === "note") throw new ValidationError("Every chat keeps its notes. Empty this one instead (an empty note sends nothing), or switch it off.");
    if (block.kind === "memories") throw new ValidationError("Every chat keeps What comes to mind. Switch it off instead; with no memories on, it sends nothing.");
    if (block.kind === "lore") throw new ValidationError("Every chat keeps its Lore block. Switch it off instead; with no notes awake, it sends nothing.");
    if (block.kind !== "text") throw new ValidationError("Only your own blocks can be deleted. Switch this one off instead.");
    this.db.query("DELETE FROM prompt_blocks WHERE id = ?").run(id);
  }

  /** A block's timer as it's kept, or null when it's sent every time. */
  timer(id: string): Timer | null {
    const row = this.db.query("SELECT timer, timer_from FROM prompt_blocks WHERE id = ?").get(id) as { timer: number | null; timer_from: number | null } | null;
    return row?.timer ? { length: row.timer, from: row.timer_from ?? 0 } : null;
  }

  setTimer(id: string, timer: Timer | null): void {
    this.db.query("UPDATE prompt_blocks SET timer = ?, timer_from = ? WHERE id = ?").run(timer?.length ?? null, timer?.from ?? null, id);
  }

  /** Time a block from the chat's latest message on. */
  private startTimer(id: string, length: number | null): void {
    const row = this.db.query("SELECT COALESCE(MAX(m.seq), 0) AS n FROM prompt_blocks b LEFT JOIN messages m ON m.chat_id = b.chat_id WHERE b.id = ?").get(id) as { n: number };
    this.setTimer(id, length === null ? null : { length, from: row.n });
  }

  /**
   * A reply was saved, written from `sent` (the chat's blocks and timers as
   * they were when it was asked for). Mostly timers need nothing here. But
   * a block timed since the reply being rerolled was used up by the new
   * try; and one timed, or reworded on its last reply, while this one was
   * being written hasn't been sent yet, so it counts from here.
   */
  settleTimers(reply: Message, sent: { block: PromptBlock; timer: Timer | null }[]): void {
    for (const b of this.blocks(reply.chatId)) {
      const now = this.timer(b.id);
      if (!now) continue;
      const was = sent.find((s) => s.block.id === b.id);
      const retimed = now.length !== was?.timer?.length || now.from !== was.timer.from;
      if (retimed || (b.content !== was.block.content && was.block.left === 1)) this.setTimer(b.id, { ...now, from: reply.seq });
      else if (now.from >= reply.seq) this.setTimer(b.id, { ...now, from: reply.seq - 1 });
    }
  }

  /** After messages went: a timer set at one of them counts from the last one left. */
  private pullTimersBack(chatId: string): void {
    this.db.query("UPDATE prompt_blocks SET timer_from = MIN(timer_from, (SELECT COALESCE(MAX(seq), 0) FROM messages WHERE chat_id = ?1)) WHERE chat_id = ?1 AND timer IS NOT NULL").run(chatId);
  }

  /** Put a chat's blocks in this order. `ids` must be every block, once. */
  orderBlocks(chatId: string, ids: unknown): PromptBlock[] {
    const blocks = this.blocks(chatId);
    if (!Array.isArray(ids) || ids.length !== blocks.length || new Set(ids).size !== ids.length || !blocks.every((b) => ids.includes(b.id))) {
      throw new ValidationError("The new order has to list every block once. Reload and try again.");
    }
    const update = this.db.query("UPDATE prompt_blocks SET position = ? WHERE id = ?");
    this.db.transaction(() => (ids as string[]).forEach((id, i) => update.run(i, id)))();
    return this.blocks(chatId);
  }

  // ------------------------------------------------------------ variables

  /** Macro variables for a chat id, or `global`. */
  vars(scope: string): Record<string, string> {
    const rows = this.db.query("SELECT key, value FROM macro_vars WHERE scope = ?").all(scope) as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  saveVars(scope: string, vars: Record<string, string>): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM macro_vars WHERE scope = ?").run(scope);
      const insert = this.db.query("INSERT INTO macro_vars (scope, key, value) VALUES (?, ?, ?)");
      for (const [k, v] of Object.entries(vars)) insert.run(scope, k, v);
    })();
  }

  // ------------------------------------------------------------ messages

  messages(chatId: string): Message[] {
    this.chat(chatId);
    return (this.db.query("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq").all(chatId) as Row[]).map(toMessage);
  }

  /**
   * Find messages by their exact words (src/search.ts), in the open chat or
   * everywhere (the open chat first, then the latest used).
   */
  search(raw: Row): SearchResult {
    if (typeof raw.query !== "string") throw new ValidationError("Say what to look for.");
    if (raw.query.length > 500) throw new ValidationError("That's a long search. Keep it to 500 characters.");
    const open = typeof raw.chatId === "string" ? this.chat(raw.chatId) : null;
    if (!open && raw.everywhere !== true) throw new ValidationError("Say which chat to look in.");
    const chats = [...(open ? [open] : []), ...(raw.everywhere === true ? this.chats().filter((c) => c.id !== open?.id) : [])];
    // Only the version shown, taken out by SQLite: every version and its reasoning would be a lot to read.
    const texts = this.db.query(
      `SELECT id, role, created_at AS createdAt, row_number() OVER (ORDER BY seq) AS number,
        json_extract(swipes, '$[' || min(swipe_index, json_array_length(swipes) - 1) || ']') AS content
       FROM messages WHERE chat_id = ? ORDER BY seq`,
    );
    return searchChats(raw.query, chats, (id) => texts.all(id) as SearchText[]);
  }

  message(id: string): Message {
    const row = this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("message");
    return toMessage(row);
  }

  /** The reasoning behind every version of a message. */
  reasonings(id: string): string[] {
    const row = this.db.query("SELECT reasonings, json_array_length(swipes) AS n FROM messages WHERE id = ?").get(id) as { reasonings: string; n: number } | null;
    if (!row) throw new NotFoundError("message");
    return readReasonings(row.reasonings, row.n);
  }

  addMessage(input: { chatId: string; role: "user" | "assistant"; author: string; content: string; profileId?: string; model?: string; reasoning?: string }): Message {
    this.chat(input.chatId);
    const id = newId();
    const seq = (this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE chat_id = ?").get(input.chatId) as { n: number }).n;
    // The message before this one keeps the story as it stood when it was the latest.
    this.db.query("UPDATE messages SET story = ? WHERE chat_id = ? AND seq = (SELECT MAX(seq) FROM messages WHERE chat_id = ?)").run(JSON.stringify(this.storyNow(input.chatId)), input.chatId, input.chatId);
    this.db
      .query("INSERT INTO messages (id, chat_id, seq, role, author, swipes, reasonings, swipe_index, profile_id, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)")
      .run(id, input.chatId, seq, input.role, input.author, JSON.stringify([input.content]), JSON.stringify([input.reasoning ?? ""]), input.profileId ?? "", input.model ?? "", now());
    this.touch(input.chatId);
    return this.message(id);
  }

  /** Change the version shown. */
  editMessage(id: string, content: unknown): Message {
    if (typeof content !== "string" || content.trim() === "") throw new ValidationError("A message can't be empty.");
    const m = this.message(id);
    const swipes = [...m.swipes];
    swipes[m.swipeIndex] = content;
    this.db.query("UPDATE messages SET swipes = ?, edited_at = ? WHERE id = ?").run(JSON.stringify(swipes), now(), id);
    return this.message(id);
  }

  /** Add a version (a regenerated reply) and show it. */
  addSwipe(id: string, content: string, profileId: string, model: string, reasoning = ""): Message {
    const m = this.message(id);
    const swipes = [...m.swipes, content];
    const row = this.db.query("SELECT reasonings FROM messages WHERE id = ?").get(id) as { reasonings: string };
    const reasonings = readReasonings(row.reasonings, m.swipes.length);
    reasonings.push(reasoning);
    this.db
      .query("UPDATE messages SET swipes = ?, reasonings = ?, swipe_index = ?, profile_id = ?, model = ?, edited_at = NULL WHERE id = ?")
      .run(JSON.stringify(swipes), JSON.stringify(reasonings), swipes.length - 1, profileId, model, id);
    this.touch(m.chatId);
    return this.message(id);
  }

  /** Show another version. */
  showSwipe(id: string, index: unknown): Message {
    const m = this.message(id);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= m.swipes.length) throw new ValidationError("There's no version with that number.");
    this.db.query("UPDATE messages SET swipe_index = ? WHERE id = ?").run(index, id);
    return this.message(id);
  }

  /** The chat's notes and who's offstage, as they are now. */
  private storyNow(chatId: string): StoryState {
    this.blocks(chatId); // makes sure every note exists, so each is saved
    const notes = this.db.query("SELECT id, title, content FROM prompt_blocks WHERE chat_id = ? AND kind = 'note'").all(chatId) as { id: string; title: string; content: string }[];
    const timers = Object.fromEntries(notes.flatMap((n) => [this.timer(n.id)].flatMap((t) => (t ? [[n.title, t]] : []))));
    const chat = this.chat(chatId);
    return { notes: Object.fromEntries(notes.map((n) => [n.title, n.content])), offstage: chat.offstage, summary: { through: chat.summary.through, hash: chat.summary.hash }, lore: this.saveLoreSnapshot(chatId), ...(Object.keys(timers).length ? { timers } : {}) };
  }

  /** The story saved at a message, or null (it's the latest, or from before stories were saved). */
  private storyAt(messageId: string): StoryState | null {
    const row = this.db.query("SELECT story FROM messages WHERE id = ?").get(messageId) as { story: string | null } | null;
    if (!row?.story) return null;
    try {
      const parsed = JSON.parse(row.story) as StoryState;
      const summary = parsed.summary && Number.isInteger(parsed.summary.through) ? { through: parsed.summary.through, hash: String(parsed.summary.hash ?? "") } : undefined;
      return { notes: parsed.notes ?? {}, offstage: Array.isArray(parsed.offstage) ? parsed.offstage : [], ...(summary ? { summary } : {}), ...(typeof parsed.lore === "string" ? { lore: parsed.lore } : {}), ...(parsed.timers ? { timers: parsed.timers } : {}) };
    } catch {
      return null;
    }
  }

  /**
   * Put a chat's notes, cast switches and lore back to a saved story (cast
   * members no longer in the cast are skipped). Returns the names of lore
   * notes written since, which are now held back.
   */
  private restoreStory(chatId: string, story: StoryState): string[] {
    this.blocks(chatId); // makes sure both notes exist
    const update = this.db.query("UPDATE prompt_blocks SET content = ?, timer = ?, timer_from = ? WHERE chat_id = ? AND kind = 'note' AND title = ?");
    for (const [title, content] of Object.entries(story.notes)) update.run(content, story.timers?.[title]?.length ?? null, story.timers?.[title]?.from ?? null, chatId, title);
    const cast = this.chat(chatId).cast;
    this.setOffstage(chatId, story.offstage.filter((id) => cast.includes(id)));
    if (story.summary) this.db.query("UPDATE chats SET summary_through = ?, summary_hash = ? WHERE id = ?").run(story.summary.through, story.summary.hash, chatId);
    return story.lore === undefined ? [] : this.restoreLore(chatId, story.lore);
  }

  /**
   * After messages went (rewind, branch): a summary that reaches past the
   * last message tells of things that are gone, so it's emptied. (Only a
   * story saved before summaries existed can leave it like that.)
   */
  private dropSummaryPast(chatId: string, seq: number): void {
    if (this.chat(chatId).summary.through <= seq) return;
    this.db.query("UPDATE chats SET summary_through = 0, summary_hash = '' WHERE id = ?").run(chatId);
    this.db.query("UPDATE prompt_blocks SET content = '' WHERE chat_id = ? AND kind = 'note' AND title = ?").run(chatId, SUMMARY_NOTE);
  }

  // ------------------------------------------------------------ bookmarked memories

  /** A chat's bookmarked memories, oldest moment first (src/memories.ts). */
  memories(chatId: string): Memory[] {
    const bySeq = new Map((this.db.query("SELECT id, seq, swipes FROM messages WHERE chat_id = ?").all(chatId) as Row[]).map((r) => [r.seq as number, r]));
    const rows = this.db.query("SELECT * FROM memories WHERE chat_id = ? ORDER BY seq, created_at").all(chatId) as Row[];
    return rows.map((r) => toMemory(r, bySeq.get(r.seq as number)));
  }

  memory(id: string): Memory {
    const row = this.db.query("SELECT * FROM memories WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("memory");
    const message = this.db.query("SELECT id, seq, swipes FROM messages WHERE chat_id = ? AND seq = ?").get(row.chat_id as string, row.seq as number) as Row | null;
    return toMemory(row, message ?? undefined);
  }

  /**
   * Bookmark a passage of a message: `quote` must be that message's own
   * words, as shown now. `holders` are cast members; `why` is optional
   * (the agent can draft it later).
   */
  addMemory(chatId: string, raw: Row): Memory {
    const chat = this.chat(chatId);
    if (typeof raw.messageId !== "string") throw new ValidationError("Say which message the memory is from.");
    const m = this.message(raw.messageId);
    if (m.chatId !== chatId) throw new NotFoundError("message");
    const quote = typeof raw.quote === "string" ? raw.quote.trim() : "";
    if (!quote) throw new ValidationError("Pick the part of the message to keep.");
    if (quote.length > MAX_QUOTE) throw new ValidationError(`That's a long passage. Keep a memory to about ${MAX_QUOTE} characters: the moment, not the scene.`);
    if (!m.content.includes(quote)) throw new ValidationError("A memory keeps the message's own words. That passage isn't in it word for word.");
    const holders = this.checkHolders(chat, raw.holders);
    const why = this.checkWhy(raw.why ?? "");
    const recall = raw.recall === undefined ? "on" : checkRecall(raw.recall);
    const id = newId();
    const at = now();
    this.db
      .query("INSERT INTO memories (id, chat_id, seq, version, quote, holders, why, recall, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, chatId, m.seq, m.swipeIndex, quote, JSON.stringify(holders), why, recall, at, at);
    return this.memory(id);
  }

  /** Change who holds a memory, its line, or how it comes back. The passage stays as it was bookmarked. */
  updateMemory(id: string, raw: Row): Memory {
    const memory = this.memory(id);
    if (raw.quote !== undefined) throw new ValidationError("A memory's passage stays as it was. Bookmark the moment again to keep other words.");
    const chat = this.chat(memory.chatId);
    const set: [string, string][] = [];
    if (raw.holders !== undefined) set.push(["holders", JSON.stringify(this.checkHolders(chat, raw.holders))]);
    if (raw.why !== undefined) set.push(["why", this.checkWhy(raw.why)]);
    if (raw.recall !== undefined) set.push(["recall", checkRecall(raw.recall)]);
    if (set.length) {
      this.db.query(`UPDATE memories SET ${set.map(([k]) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...set.map(([, v]) => v), now(), id);
    }
    return this.memory(id);
  }

  deleteMemory(id: string): void {
    this.memory(id);
    this.db.query("DELETE FROM memories WHERE id = ?").run(id);
  }

  private checkHolders(chat: Chat, raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.some((c) => typeof c !== "string")) throw new ValidationError("Say who holds the memory: cast members' card ids.");
    const ids = [...new Set(raw as string[])];
    if (!ids.length) throw new ValidationError("Someone has to hold the memory. Pick at least one of the cast.");
    if (ids.some((id) => !chat.cast.includes(id))) throw new ValidationError("Only the chat's cast can hold its memories.");
    return ids;
  }

  private checkWhy(raw: unknown): string {
    if (typeof raw !== "string") throw new ValidationError("Why it mattered must be text.");
    const why = raw.trim();
    if (why.length > MAX_WHY) throw new ValidationError(`Keep why it mattered to a line or two (${MAX_WHY} characters at most).`);
    return why;
  }

  // ------------------------------------------------------------ lore notes

  /** A chat's lore notes, by name (src/lore.ts). */
  loreNotes(chatId: string): LoreNote[] {
    return (this.db.query("SELECT * FROM lore WHERE chat_id = ? ORDER BY name COLLATE NOCASE, created_at").all(chatId) as Row[]).map(toLore);
  }

  loreNote(id: string): LoreNote {
    const row = this.db.query("SELECT * FROM lore WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("lore note");
    return toLore(row);
  }

  /** A chat's lore notes, each with whether it goes with the next reply and why. */
  loreView(chatId: string): (LoreNote & LoreWake)[] {
    const rightNow = rightNowSent(this.blocks(chatId));
    const notes = this.loreNotes(chatId);
    const messages = this.lateMessages(chatId, notes);
    return notes.map((n) => ({ ...n, ...wakeOf(n, messages, rightNow) }));
  }

  addLore(chatId: string, raw: Row): LoreNote {
    this.chat(chatId);
    const fields = this.loreFields(chatId, raw);
    if (!fields.name) throw new ValidationError("A lore note needs a name: who or what it's about.");
    const at = now();
    const id = newId();
    this.insertLore({ name: fields.name, content: "", cues: [], wake: "cue", stay: DEFAULT_STAY, known: null, ...fields, id, chatId, parked: false, createdAt: at, updatedAt: at });
    return this.loreNote(id);
  }

  updateLore(id: string, raw: Row): LoreNote {
    const note = this.loreNote(id);
    const fields = this.loreFields(note.chatId, raw, note);
    if (!Object.keys(fields).length) return note;
    const next = { ...note, ...fields };
    // Choosing how it wakes settles it: it's no longer held back.
    const parked = note.parked && fields.wake === undefined;
    this.db
      .query("UPDATE lore SET name = ?, content = ?, cues = ?, wake = ?, stay = ?, known = ?, parked = ?, updated_at = ? WHERE id = ?")
      .run(next.name, next.content, JSON.stringify(next.cues), next.wake, next.stay, JSON.stringify(next.known), parked ? 1 : 0, now(), id);
    return this.loreNote(id);
  }

  deleteLore(id: string): void {
    this.loreNote(id);
    this.db.query("DELETE FROM lore WHERE id = ?").run(id);
  }

  /** Put a note back as it was, under its own id (an undo). If its name was taken meanwhile, it gets a number. */
  insertLore(note: LoreNote): void {
    this.chat(note.chatId);
    const taken = this.loreNotes(note.chatId).map((n) => n.name);
    this.db
      .query("INSERT INTO lore (id, chat_id, name, content, cues, wake, stay, known, parked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(note.id, note.chatId, freeName(note.name, taken), note.content, JSON.stringify(note.cues), note.wake, note.stay, JSON.stringify(note.known), note.parked ? 1 : 0, note.createdAt, note.updatedAt);
  }

  /** The parts of a lore note in `raw`, checked. `note` is the one being changed. */
  private loreFields(chatId: string, raw: Row, note?: LoreNote): Partial<Pick<LoreNote, "name" | "content" | "cues" | "wake" | "stay" | "known">> {
    const out: Partial<LoreNote> = {};
    if (raw.name !== undefined) {
      const name = typeof raw.name === "string" ? raw.name.replace(/\s+/g, " ").trim() : "";
      if (!name) throw new ValidationError("A lore note needs a name: who or what it's about.");
      if (name.length > 100) throw new ValidationError("That name is too long (100 characters at most).");
      if (name.includes("/")) throw new ValidationError("A lore note's name can't have a / in it.");
      if (this.loreNotes(chatId).some((n) => n.id !== note?.id && n.name.toLowerCase() === name.toLowerCase())) throw new ValidationError(`This chat already has a lore note called ${name}.`);
      out.name = name;
    }
    if (raw.content !== undefined) {
      if (typeof raw.content !== "string") throw new ValidationError("A lore note's text must be text.");
      const content = raw.content.trim();
      if (content.length > MAX_LORE) throw new ValidationError(`Keep a lore note short (${MAX_LORE} characters at most). Someone who needs more is better as a card.`);
      out.content = content;
    }
    if (raw.cues !== undefined) {
      const list = typeof raw.cues === "string" ? raw.cues.split(/[,\n]/) : raw.cues;
      if (!Array.isArray(list) || list.some((c) => typeof c !== "string")) throw new ValidationError("Cues are words or names, with commas between.");
      const seen = new Set<string>();
      const cues = (list as string[]).map((c) => c.replace(/\s+/g, " ").trim()).filter((c) => c && !seen.has(c) && seen.add(c));
      if (cues.length > MAX_CUES) throw new ValidationError(`${MAX_CUES} cues at most.`);
      if (cues.some((c) => c.length > 80)) throw new ValidationError("A cue is a word or a short phrase (80 characters at most).");
      if (cues.some((c) => !/[\p{L}\p{N}]/u.test(c))) throw new ValidationError("A cue needs a letter or a number in it.");
      out.cues = cues;
    }
    if (raw.wake !== undefined) {
      if (!WAKES.includes(raw.wake as LoreNote["wake"])) throw new ValidationError("A lore note wakes on a cue, is always on, or is off.");
      out.wake = raw.wake as LoreNote["wake"];
    }
    if (raw.stay !== undefined) {
      if (typeof raw.stay !== "number" || !Number.isInteger(raw.stay) || raw.stay < 1 || raw.stay > MAX_STAY) throw new ValidationError(`A lore note stays 1 to ${MAX_STAY} turns after the last mention.`);
      out.stay = raw.stay;
    }
    if (raw.known !== undefined) {
      if (raw.known === null || raw.known === "everyone") out.known = raw.known;
      else {
        if (!Array.isArray(raw.known) || raw.known.some((c) => typeof c !== "string")) throw new ValidationError("Who knows it is a list of card ids, everyone, or nothing said.");
        const ids = [...new Set(raw.known as string[])];
        const cards = this.cardNames();
        const before = Array.isArray(note?.known) ? note.known : [];
        if (ids.some((id) => !cards.has(id) && !before.includes(id))) throw new NotFoundError("card");
        out.known = ids.length ? ids : null;
      }
    }
    return out;
  }

  /** Keep a chat's lore as it stands now, once per state; returns its hash. */
  private saveLoreSnapshot(chatId: string): string {
    const notes = JSON.stringify(this.loreNotes(chatId));
    const hash = createHash("sha256").update(notes).digest("hex").slice(0, 16);
    this.db.query("INSERT OR IGNORE INTO lore_snapshots (chat_id, hash, notes) VALUES (?, ?, ?)").run(chatId, hash, notes);
    return hash;
  }

  /** A chat's lore as it was saved, or null if there's no such snapshot. */
  loreSnapshot(chatId: string, hash: string): LoreNote[] | null {
    const row = this.db.query("SELECT notes FROM lore_snapshots WHERE chat_id = ? AND hash = ?").get(chatId, hash) as { notes: string } | null;
    return row ? (JSON.parse(row.notes) as LoreNote[]) : null;
  }

  /**
   * Put a chat's lore back to a snapshot: changed notes read as they did,
   * deleted ones come back. Notes written since aren't thrown away, but
   * they may tell what hasn't happened yet, so they're held back
   * (`parked`) until you say. Returns their names.
   */
  private restoreLore(chatId: string, hash: string): string[] {
    const saved = this.loreSnapshot(chatId, hash);
    if (!saved) return [];
    const ids = new Set(saved.map((n) => n.id));
    const since = this.loreNotes(chatId).filter((n) => !ids.has(n.id));
    this.db.query("DELETE FROM lore WHERE chat_id = ?").run(chatId);
    for (const n of saved) this.insertLore(n);
    const held = since.filter((n) => n.wake !== "off" && !n.parked);
    for (const n of since) this.insertLore(held.includes(n) ? { ...n, parked: true } : n);
    return held.map((n) => n.name);
  }

  /**
   * Copy a chat's lore and its snapshots into its branch, under new ids (the
   * same new id for a note everywhere it appears). Returns each snapshot's
   * new hash by its old one.
   */
  private copyLore(from: string, to: string): Map<string, string> {
    const ids = new Map<string, string>();
    const moved = (n: LoreNote): LoreNote => {
      if (!ids.has(n.id)) ids.set(n.id, newId());
      return { ...n, id: ids.get(n.id)!, chatId: to };
    };
    for (const n of this.loreNotes(from)) this.insertLore(moved(n));
    const hashes = new Map<string, string>();
    for (const row of this.db.query("SELECT hash, notes FROM lore_snapshots WHERE chat_id = ?").all(from) as { hash: string; notes: string }[]) {
      const notes = JSON.stringify((JSON.parse(row.notes) as LoreNote[]).map(moved));
      const hash = createHash("sha256").update(notes).digest("hex").slice(0, 16);
      this.db.query("INSERT OR IGNORE INTO lore_snapshots (chat_id, hash, notes) VALUES (?, ?, ?)").run(to, hash, notes);
      hashes.set(row.hash, hash);
    }
    return hashes;
  }

  // ------------------------------------------------------------ the story so far

  /** The chat's "Story so far" note. */
  summaryNote(chatId: string): PromptBlock {
    return this.blocks(chatId).find((b) => b.kind === "note" && b.title === SUMMARY_NOTE)!;
  }

  /**
   * Add a folded part to the summary: `part` goes at the end of the note as
   * it is now, and the summary reaches through the last of `batch`. Only if
   * nothing moved meanwhile: the summary still reaches where it did
   * (`from`), and the batch's messages are still the chat's, unchanged.
   * Returns whether it was saved.
   */
  foldIn(chatId: string, from: number, batch: Message[], part: string): boolean {
    let ok = false;
    this.db.transaction(() => {
      const chat = this.chat(chatId);
      if (chat.summary.through !== from || !batch.length) return;
      const messages = this.messages(chatId);
      const upTo = batch.at(-1)!.seq;
      const now = messages.filter((m) => m.seq > from && m.seq <= upTo);
      if (coverHash(now) !== coverHash(batch)) return;
      const note = this.summaryNote(chatId);
      this.db.query("UPDATE prompt_blocks SET content = ? WHERE id = ?").run(appendPart(note.content, part), note.id);
      this.db.query("UPDATE chats SET summary_through = ?, summary_hash = ? WHERE id = ?").run(upTo, coverHash(messages.filter((m) => m.seq <= upTo)), chatId);
      ok = true;
    })();
    return ok;
  }

  /** The folded messages are as they should be: take their fingerprint again. */
  summaryChecked(chatId: string): Chat {
    const chat = this.chat(chatId);
    const covered = this.messages(chatId).filter((m) => m.seq <= chat.summary.through);
    this.db.query("UPDATE chats SET summary_hash = ? WHERE id = ?").run(coverHash(covered), chatId);
    return this.chat(chatId);
  }

  /**
   * Replace the summary with a tighter one, if the note still reads as it
   * did when the rewrite was asked for (`before`). The old text is kept in
   * prompt_history with how far the summary reached, for `untighten`.
   * Returns whether it was saved.
   */
  tighten(chatId: string, before: string, after: string): boolean {
    let ok = false;
    this.db.transaction(() => {
      const note = this.summaryNote(chatId);
      if (note.content !== before) return;
      const { through, hash } = this.chat(chatId).summary;
      this.logSummary(chatId, "tighten", { content: before, through, hash }, { content: after });
      this.db.query("UPDATE prompt_blocks SET content = ? WHERE id = ?").run(after, note.id);
      ok = true;
    })();
    return ok;
  }

  private logSummary(chatId: string, kind: "tighten" | "untighten", before: unknown, after: unknown): void {
    this.db
      .query("INSERT INTO prompt_history (id, chat_id, target, label, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(newId(), chatId, `${kind}:${chatId}`, `Note: ${SUMMARY_NOTE} (${kind === "tighten" ? "tightened" : "tightening undone"})`, JSON.stringify(before), JSON.stringify(after), now());
  }

  /**
   * The latest tightening the note still carries, or null. It carries one
   * when it begins with the tightened text; or, edited since, when the
   * summary still reaches at least as far and the old text isn't back.
   * `edited` says which: undoing then loses those edits.
   */
  tightened(chatId: string): { id: string; edited: boolean; lost: string[]; before: string; after: string; through: number; hash: string } | null {
    const content = this.summaryNote(chatId).content;
    if (!content.trim()) return null;
    const { through } = this.chat(chatId).summary;
    const rows = this.db.query("SELECT id, before, after FROM prompt_history WHERE target = ? ORDER BY rowid DESC").all(`tighten:${chatId}`) as { id: string; before: string; after: string }[];
    for (const r of rows) {
      const was = JSON.parse(r.before) as { content: string; through: number; hash: string };
      const now = JSON.parse(r.after) as { content: string; undone?: boolean };
      const clean = content.startsWith(now.content);
      if (!clean && (now.undone || through < was.through || content.startsWith(was.content.trimEnd()))) continue;
      // What it left out is worth saying until the next part is folded in.
      const lost = through === was.through ? namesLost(was.content, content) : [];
      return { id: r.id, edited: !clean, lost, before: was.content, after: now.content, through: was.through, hash: was.hash };
    }
    return null;
  }

  /**
   * Undo the latest tightening. Parts folded in since stay, after the old
   * text. If the note was edited since, they can't be told apart from the
   * edits: the old text comes back alone and the summary reaches where it
   * did then, so the messages folded since go word for word again.
   */
  untighten(chatId: string): void {
    const t = this.tightened(chatId);
    if (!t) throw new ValidationError("There's no tightening to undo.");
    this.db.transaction(() => {
      const note = this.summaryNote(chatId);
      const back = t.edited ? t.before : t.before.trimEnd() + note.content.slice(t.after.length);
      this.logSummary(chatId, "untighten", { content: note.content }, { content: back });
      this.db.query("UPDATE prompt_history SET after = ? WHERE id = ?").run(JSON.stringify({ content: t.after, undone: true }), t.id);
      this.db.query("UPDATE prompt_blocks SET content = ? WHERE id = ?").run(back, note.id);
      if (t.edited) this.db.query("UPDATE chats SET summary_through = ?, summary_hash = ? WHERE id = ?").run(t.through, t.hash, chatId);
    })();
  }

  /** Start the summary over: the note is emptied and every message goes word for word again. */
  resetSummary(chatId: string): Chat {
    this.chat(chatId);
    this.db.transaction(() => {
      this.db.query("UPDATE chats SET summary_through = 0, summary_hash = '' WHERE id = ?").run(chatId);
      this.db.query("UPDATE prompt_blocks SET content = '' WHERE id = ?").run(this.summaryNote(chatId).id);
      // A new summary doesn't carry the old one's tightenings.
      this.db.query("UPDATE prompt_history SET after = json_set(after, '$.undone', json('true')) WHERE target = ?").run(`tighten:${chatId}`);
    })();
    return this.chat(chatId);
  }

  /**
   * Branch a chat at one of its messages: a new chat with the messages up to
   * and including it (every version of each), the same cast on and off
   * stage, its own copy of the prompt blocks (notes included, as they are
   * now), its lore, and the chat's macro variables. The original is left as
   * it was.
   */
  branchChat(chatId: string, messageId: unknown, rawName?: unknown): Chat {
    if (typeof messageId !== "string") throw new ValidationError("Say which message to branch from.");
    const from = this.chat(chatId);
    const m = this.message(messageId);
    if (m.chatId !== chatId) throw new NotFoundError("message");
    const seq = (this.db.query("SELECT seq FROM messages WHERE id = ?").get(messageId) as { seq: number }).seq;
    const name = rawName === undefined || rawName === "" ? branchName(from.name, this.chats().map((c) => c.name)) : cleanName(rawName);
    const id = newId();
    const at = now();
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO chats (id, name, created_at, updated_at, summary_through, summary_hash, summary_keep, summary_auto, branch_of, branch_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, name, at, at, from.summary.through, from.summary.hash, from.summary.keep, from.summary.auto ? 1 : 0, chatId, seq);
      this.db.query("INSERT INTO chat_cast (chat_id, card_id, position, onstage) SELECT ?, card_id, position, onstage FROM chat_cast WHERE chat_id = ?").run(id, chatId);
      const blocks = this.db.query("SELECT * FROM prompt_blocks WHERE chat_id = ? ORDER BY position").all(chatId) as Row[];
      const insertBlock = this.db.query("INSERT INTO prompt_blocks (id, chat_id, kind, card_id, field_id, title, content, role, enabled, depth, position, nudge, timer, timer_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const b of blocks) insertBlock.run(newId(), id, b.kind as string, (b.card_id as string | null) ?? null, (b.field_id as string | null) ?? null, b.title as string, b.content as string, b.role as string, b.enabled as number, (b.depth as number | null) ?? null, b.position as number, (b.nudge as number) ?? 0, (b.timer as number | null) ?? null, (b.timer_from as number | null) ?? null);
      this.db.query("INSERT INTO macro_vars (scope, key, value) SELECT ?, key, value FROM macro_vars WHERE scope = ?").run(id, chatId);
      const loreHashes = this.copyLore(chatId, id);
      // The kept texts from before each tightening, so the branch can undo them too.
      const tightenings = this.db.query("SELECT label, before, after, created_at FROM prompt_history WHERE target = ? ORDER BY rowid").all(`tighten:${chatId}`) as { label: string; before: string; after: string; created_at: string }[];
      const insertTightening = this.db.query("INSERT INTO prompt_history (id, chat_id, target, label, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const t of tightenings) insertTightening.run(newId(), id, `tighten:${id}`, t.label, t.before, t.after, t.created_at);
      const messages = this.db.query("SELECT * FROM messages WHERE chat_id = ? AND seq <= ? ORDER BY seq").all(chatId, seq) as Row[];
      const insertMessage = this.db.query(
        "INSERT INTO messages (id, chat_id, seq, role, author, swipes, reasonings, swipe_index, profile_id, model, created_at, edited_at, story) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of messages) {
        // The branch's last message is its latest: its story is the branch's own notes now.
        const story = r.seq === seq ? null : withLore((r.story as string | null) ?? null, loreHashes);
        insertMessage.run(newId(), id, r.seq as number, r.role as string, r.author as string, r.swipes as string, r.reasonings as string, r.swipe_index as number, r.profile_id as string, r.model as string, r.created_at as string, (r.edited_at as string | null) ?? null, story);
      }
      // Memories of the messages it keeps go with it.
      const insertMemory = this.db.query("INSERT INTO memories (id, chat_id, seq, version, quote, holders, why, recall, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of this.db.query("SELECT * FROM memories WHERE chat_id = ? AND seq <= ?").all(chatId, seq) as Row[]) {
        insertMemory.run(newId(), id, r.seq as number, r.version as number, r.quote as string, r.holders as string, r.why as string, r.recall as string, r.created_at as string, r.updated_at as string);
      }
      // Copied as they are now; then, if they were saved at that message, as they stood there.
      const story = this.storyAt(messageId);
      if (story) this.restoreStory(id, { ...story, lore: story.lore && loreHashes.get(story.lore) });
      this.pullTimersBack(id);
      this.dropSummaryPast(id, seq);
    })();
    return this.chat(id);
  }

  /**
   * Rewind a chat to one of its messages: every message after it leaves
   * the chat for good (a copy is kept only for the story export). The
   * message itself stays. The chat's notes and who's offstage go
   * back to how they stood at that message, when they were saved there
   * (messages from before they were saved leave them as they are). Returns
   * how many went, whether the story went back too, and the lore notes that
   * were written after that message (kept, but held back).
   */
  rewindChat(chatId: string, messageId: unknown): { removed: number; storyRestored: boolean; loreParked: string[] } {
    if (typeof messageId !== "string") throw new ValidationError("Say which message to rewind to.");
    const m = this.message(messageId);
    if (m.chatId !== chatId) throw new NotFoundError("message");
    const seq = (this.db.query("SELECT seq FROM messages WHERE id = ?").get(messageId) as { seq: number }).seq;
    const story = this.storyAt(messageId);
    let removed = 0;
    let loreParked: string[] = [];
    this.db.transaction(() => {
      // The cut messages leave the chat, but a copy is kept for the story export (src/export.ts).
      const cut = this.db.query("SELECT * FROM messages WHERE chat_id = ? AND seq > ? ORDER BY seq").all(chatId, seq) as Row[];
      if (cut.length) this.db.query("INSERT INTO rewound (id, chat_id, after_seq, messages, created_at) VALUES (?, ?, ?, ?, ?)").run(newId(), chatId, seq, JSON.stringify(cut), now());
      removed = this.db.query("DELETE FROM messages WHERE chat_id = ? AND seq > ?").run(chatId, seq).changes;
      // Memories of what's gone go too.
      this.db.query("DELETE FROM memories WHERE chat_id = ? AND seq > ?").run(chatId, seq);
      if (story && removed) loreParked = this.restoreStory(chatId, story);
      this.pullTimersBack(chatId);
      this.dropSummaryPast(chatId, seq);
      // It's the latest again: its story is the chat's own notes from here on.
      this.db.query("UPDATE messages SET story = NULL WHERE id = ?").run(messageId);
    })();
    if (removed) this.touch(chatId);
    return { removed, storyRestored: Boolean(story && removed), loreParked };
  }

  // ------------------------------------------------------------ copied messages

  /** What a chat was branched from, and how many of its first messages came with it; null if it isn't a branch. */
  branchedFrom(chatId: string): { parent: string | null; shared: number } | null {
    const row = this.db.query("SELECT c.branch_of, c.branch_seq, p.name FROM chats c LEFT JOIN chats p ON p.id = c.branch_of WHERE c.id = ?").get(chatId) as { branch_of: string | null; branch_seq: number | null; name: string | null } | null;
    if (!row?.branch_of) return null;
    const shared = (this.db.query("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND seq <= ?").get(chatId, row.branch_seq ?? 0) as { n: number }).n;
    return { parent: row.name, shared };
  }

  /**
   * Copy messages of another chat to the end of this one, in order: every
   * version with its reasoning, and the bookmarked memories in them (held
   * by whoever of their holders is in this cast). This chat's notes, cast
   * and lore stay as they are. Returns the batch's id, for `copyText` and
   * `removeCopy`.
   */
  copyMessages(toId: string, messages: Message[]): string {
    const id = newId();
    const cast = this.chat(toId).cast;
    let seq = this.lastSeq(toId);
    const rows: Row[] = [];
    const memories: Row[] = [];
    for (const m of messages) {
      seq++;
      rows.push({ ...(this.db.query("SELECT * FROM messages WHERE id = ?").get(m.id) as Row), id: newId(), chat_id: toId, seq, story: null });
      for (const r of this.db.query("SELECT * FROM memories WHERE chat_id = ? AND seq = ? ORDER BY rowid").all(m.chatId, m.seq) as Row[]) {
        const holders = (JSON.parse(r.holders as string) as string[]).filter((h) => cast.includes(h));
        if (holders.length) memories.push({ ...r, id: newId(), chat_id: toId, seq, holders: JSON.stringify(holders) });
      }
    }
    this.db.transaction(() => {
      this.db.query("INSERT INTO message_copies (id, chat_id, messages) VALUES (?, ?, ?)").run(id, toId, JSON.stringify(rows.map((r) => r.id)));
      this.placeCopy(id, rows, memories);
    })();
    return id;
  }

  private lastSeq(chatId: string): number {
    return (this.db.query("SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE chat_id = ?").get(chatId) as { n: number }).n;
  }

  private copy(id: string): { chatId: string; messages: string[]; timers: { block: string; was: Timer; set: Timer }[] } {
    const row = this.db.query("SELECT * FROM message_copies WHERE id = ?").get(id) as { chat_id: string; messages: string; timers: string } | null;
    if (!row) throw new NotFoundError("copied messages");
    return { chatId: row.chat_id, messages: JSON.parse(row.messages), timers: JSON.parse(row.timers) };
  }

  /** A batch's messages that are still in the chat, in order. */
  private copyRows(id: string): Row[] {
    const { chatId, messages } = this.copy(id);
    return (this.db.query("SELECT * FROM messages WHERE chat_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY seq").all(chatId, JSON.stringify(messages)) as Row[]);
  }

  /** Which chat a batch of copies went to. */
  copyChat(id: string): string {
    return this.copy(id).chatId;
  }

  /** Put a batch's rows at the end of its chat, and its memories. */
  private placeCopy(id: string, rows: Row[], memories: Row[]): void {
    const { chatId } = this.copy(id);
    // The message before them keeps the story as it stood when it was the latest, as in addMessage.
    this.db.query("UPDATE messages SET story = ? WHERE chat_id = ? AND seq = (SELECT MAX(seq) FROM messages WHERE chat_id = ?)").run(JSON.stringify(this.storyNow(chatId)), chatId, chatId);
    // The copies weren't written from this chat's timed blocks, so they don't use their turns up: what's left counts from after them.
    const lastSeq = rows.at(-1)!.seq as number;
    const timers = this.blocks(chatId).flatMap((b) => (b.timer !== null && b.left ? [{ block: b.id, was: this.timer(b.id)!, set: { length: b.left, from: lastSeq } }] : []));
    for (const r of rows) this.insertRow("messages", r);
    for (const r of memories) this.insertRow("memories", r);
    for (const t of timers) this.setTimer(t.block, t.set);
    this.db.query("UPDATE message_copies SET timers = ? WHERE id = ?").run(JSON.stringify(timers), id);
    // Rewinding to one of the copies goes back to this chat's story as it stands now, not the other chat's.
    const story = JSON.stringify(this.storyNow(chatId));
    const save = this.db.query("UPDATE messages SET story = ? WHERE id = ?");
    for (const r of rows.slice(0, -1)) save.run(story, r.id as string);
    this.touch(chatId);
  }

  private insertRow(table: "messages" | "memories", row: Row): void {
    const keys = Object.keys(row);
    this.db.query(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(keys.map((k) => row[k]) as (string | number | null)[]));
  }

  /**
   * A batch of copies as the change log shows it: a line for each message,
   * then a fingerprint of their whole text, and whether the story went on
   * after them (so undoing the copy then asks first). Null once they're gone.
   */
  copyText(id: string): string | null {
    const messages = this.copyRows(id).map(toMessage);
    if (!messages.length) return null;
    const lines = messages.map((m) => {
      const flat = m.content.replace(/\s+/g, " ").trim();
      return `${m.role === "user" ? "user" : "narrator"}: ${flat.length > 160 ? flat.slice(0, 159) + "…" : flat}`;
    });
    const later = this.lastSeq(messages[0]!.chatId) > messages.at(-1)!.seq ? "\n(The story went on after these.)" : "";
    return `${lines.join("\n")}\n\n(${messages.length} message${messages.length === 1 ? "" : "s"}, fingerprint ${coverHash(messages)})${later}`;
  }

  /** Take a batch of copies out again; returns what `restoreCopy` needs to put them back. */
  removeCopy(id: string): Row {
    const { chatId, timers } = this.copy(id);
    const rows = this.copyRows(id);
    const seqs = JSON.stringify(rows.map((r) => r.seq));
    const memories = this.db.query("SELECT * FROM memories WHERE chat_id = ? AND seq IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(chatId, seqs) as Row[];
    this.db.transaction(() => {
      for (const r of memories) this.db.query("DELETE FROM memories WHERE id = ?").run(r.id as string);
      for (const r of rows) this.db.query("DELETE FROM messages WHERE id = ?").run(r.id as string);
      for (const t of timers) {
        const now = this.timer(t.block);
        if (now?.length === t.set.length && now.from === t.set.from) this.setTimer(t.block, t.was);
      }
      this.pullTimersBack(chatId);
      const last = this.lastSeq(chatId);
      // The message before them is the latest again: its story is the chat's own notes.
      if (rows.length && last < (rows[0]!.seq as number)) this.db.query("UPDATE messages SET story = NULL WHERE chat_id = ? AND seq = ?").run(chatId, last);
      this.db.query("UPDATE chats SET summary_through = ? WHERE id = ? AND summary_through > ?").run(last, chatId, last);
    })();
    this.touch(chatId);
    return { rows, memories };
  }

  /** Put a removed batch back where it was, if nothing was written there since. */
  restoreCopy(id: string, removed: Row): void {
    const { chatId } = this.copy(id);
    const rows = removed.rows as Row[];
    if (this.lastSeq(chatId) >= (rows[0]!.seq as number)) throw new ValidationError(`${this.chat(chatId).name} has gone on since these messages were taken out, so they can't go back in their place. Copy them again instead.`);
    this.db.transaction(() => this.placeCopy(id, rows, removed.memories as Row[]))();
  }

  deleteMessage(id: string): void {
    const m = this.message(id);
    this.db.transaction(() => {
      this.db.query("DELETE FROM messages WHERE id = ?").run(id);
      this.db.query("DELETE FROM memories WHERE chat_id = ? AND seq = ?").run(m.chatId, m.seq);
      this.pullTimersBack(m.chatId);
      // A summary reaching past the last message would cover the next one written: it reaches to the last one left (and is marked to check).
      const last = (this.db.query("SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE chat_id = ?").get(m.chatId) as { n: number }).n;
      this.db.query("UPDATE chats SET summary_through = ? WHERE id = ? AND summary_through > ?").run(last, m.chatId, last);
    })();
    this.touch(m.chatId);
  }
}

// ---------------------------------------------------------------- rows

function toProfile(r: Row): Profile {
  return {
    id: r.id as string,
    name: r.name as string,
    provider: r.provider as ProviderId,
    model: r.model as string,
    temperature: r.temperature as number,
    maxTokens: r.max_tokens as number,
    topP: (r.top_p as number | null) ?? null,
    minP: (r.min_p as number | null) ?? null,
    reasoningEffort: (r.reasoning_effort as ReasoningEffort | null) ?? null,
    extraParams: r.extra_params as string,
    position: r.position as number,
    createdAt: r.created_at as string,
  };
}

function toField(r: Row): CardField {
  return { id: r.id as string, key: r.key as FieldKey, title: r.title as string, content: r.content as string, position: r.position as number };
}

function toCard(r: Row, fields: CardField[]): Card {
  return {
    id: r.id as string,
    name: r.name as string,
    isPersona: r.is_persona === 1,
    isCharacter: r.is_character === 1,
    colour: (r.colour as string | undefined) ?? "violet",
    customColour: (r.custom_colour as string | undefined) ?? "",
    fields,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toMessage(r: Row): Message {
  const swipes = JSON.parse(r.swipes as string) as string[];
  const swipeIndex = Math.min(r.swipe_index as number, swipes.length - 1);
  return {
    id: r.id as string,
    chatId: r.chat_id as string,
    seq: r.seq as number,
    role: r.role as "user" | "assistant",
    author: r.author as string,
    content: swipes[swipeIndex] ?? "",
    swipes,
    swipeIndex,
    reasoning: readReasonings(r.reasonings, swipes.length)[swipeIndex] ?? "",
    profileId: r.profile_id as string,
    model: r.model as string,
    createdAt: r.created_at as string,
    editedAt: (r.edited_at as string | null) ?? null,
    storySaved: Boolean(r.story),
  };
}

function toBlock(r: Row, mainPrompt: string, offstage: Set<string>): PromptBlock {
  const kind = r.kind as BlockKind;
  const title = kind === "main" ? "Main prompt" : kind === "history" ? "Chat history" : kind === "field" ? (r.field_title as string) : kind === "memories" ? MEMORIES_TITLE : kind === "lore" ? LORE_TITLE : (r.title as string);
  const content = kind === "main" ? mainPrompt : kind === "field" ? (r.field_content as string) : kind === "text" || kind === "note" ? (r.content as string) : "";
  return {
    id: r.id as string,
    chatId: r.chat_id as string,
    kind,
    cardId: (r.card_id as string | null) ?? null,
    fieldId: (r.field_id as string | null) ?? null,
    title,
    content,
    role: r.role as PromptBlock["role"],
    enabled: r.enabled === 1,
    depth: (r.depth as number | null) ?? null,
    position: r.position as number,
    offstage: kind === "field" && offstage.has(r.card_id as string),
    nudge: kind === "text" && r.nudge === 1,
    timer: (r.timer as number | null) ?? null,
    left: null, // counted in Store.blocks
  };
}

/** Whether a block can have a turn timer: a chat's own text, and the note that says where the story stands. */
function canBeTimed(b: PromptBlock): boolean {
  return b.kind === "text" || (b.kind === "note" && b.title === NOW_NOTE);
}

function toMemory(r: Row, message: Row | undefined): Memory {
  const version = r.version as number;
  let shown = "";
  try {
    shown = message ? ((JSON.parse(message.swipes as string) as string[])[version] ?? "") : "";
  } catch {
    shown = "";
  }
  let holders: string[] = [];
  try {
    const parsed = JSON.parse(r.holders as string) as unknown;
    holders = Array.isArray(parsed) ? parsed.filter((h): h is string => typeof h === "string") : [];
  } catch {
    holders = [];
  }
  return {
    id: r.id as string,
    chatId: r.chat_id as string,
    seq: r.seq as number,
    version,
    messageId: message ? (message.id as string) : null,
    quote: r.quote as string,
    intact: Boolean(message) && shown.includes(r.quote as string),
    holders,
    why: r.why as string,
    recall: r.recall as Recall,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toLore(r: Row): LoreNote {
  return {
    id: r.id as string,
    chatId: r.chat_id as string,
    name: r.name as string,
    content: r.content as string,
    cues: JSON.parse(r.cues as string) as string[],
    wake: r.wake as LoreNote["wake"],
    stay: r.stay as number,
    known: JSON.parse(r.known as string) as LoreNote["known"],
    parked: r.parked === 1,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

/** What "Right now" sends, for waking lore: "" while it's switched off or its timer has run out. */
function rightNowSent(blocks: PromptBlock[]): string {
  const note = blocks.find((b) => b.kind === "note" && b.title === NOW_NOTE);
  return note?.enabled && !ranOut(note) ? note.content : "";
}

/** A message's saved story with its lore snapshot's hash swapped for the branch's. */
function withLore(story: string | null, hashes: Map<string, string>): string | null {
  if (!story) return null;
  try {
    const parsed = JSON.parse(story) as StoryState;
    if (!parsed.lore) return story;
    const { lore, ...rest } = parsed;
    const hash = hashes.get(lore);
    return JSON.stringify(hash ? { ...rest, lore: hash } : rest);
  } catch {
    return story;
  }
}

/** "Orla", or "Orla (2)" and on when that's taken. */
function freeName(name: string, taken: string[]): string {
  const used = new Set(taken.map((t) => t.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  let n = 2;
  while (used.has(`${name} (${n})`.toLowerCase())) n++;
  return `${name} (${n})`;
}

function checkRecall(value: unknown): Recall {
  if (typeof value !== "string" || !RECALLS.includes(value as Recall)) throw new ValidationError("A memory comes back off, on (its line) or full (its line and the moment word for word).");
  return value as Recall;
}

function checkRole(value: unknown): PromptBlock["role"] {
  if (value !== "system" && value !== "user" && value !== "assistant") throw new ValidationError("A role is system, user or assistant.");
  return value;
}

// ---------------------------------------------------------- validation

/** "Name · branch", or "Name · branch 2" and on when that's taken. A branch of a branch counts on from its own name. */
function branchName(name: string, taken: string[]): string {
  const base = `${name.replace(/ · branch(?: \d+)?$/, "")} · branch`;
  if (!taken.includes(base)) return base.slice(0, 200);
  let n = 2;
  while (taken.includes(`${base} ${n}`)) n++;
  return `${base} ${n}`.slice(0, 200);
}

function cleanName(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new ValidationError("A name is required.");
  if (value.length > 200) throw new ValidationError("That name is too long (200 characters at most).");
  return value.trim();
}

function fieldInput(raw: Row): { key: FieldKey; title: string; content: string } {
  const key = raw.key ?? "custom";
  if (!["description", "advanced", "system", "custom"].includes(key as string)) throw new ValidationError("Unknown field kind.");
  if (typeof raw.content !== "string") throw new ValidationError("A field's content must be text.");
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : key === "custom" ? "" : (key as string);
  if (key === "custom" && !title) throw new ValidationError("A custom field needs a title.");
  return { key: key as FieldKey, title, content: raw.content };
}

/** A preset colour name, or a hex (any case, with or without #), as `#RRGGBB`. */
function colourInput(value: unknown): string {
  if (typeof value !== "string") throw new ValidationError("A colour is violet, blue, pink or a hex like #FFB547.");
  if (PRESET_COLOURS.includes(value)) return value;
  const hex = `#${value.trim().replace(/^#/, "").toUpperCase()}`;
  if (!HEX.test(hex)) throw new ValidationError("A colour is violet, blue, pink or a hex like #FFB547.");
  return hex;
}

const MATERIALS: Material[] = ["lacquer", "glass"];

/**
 * A stored background, filled in with the defaults. Selenite was retired:
 * a background saved in it comes back as lacquer, and selenite's own
 * readable dim (0.35) goes back to lacquer's.
 */
function backgroundFromStore(stored: unknown): Background {
  const { material, ...rest } = (stored ?? {}) as Partial<Omit<Background, "material">> & { material?: string };
  const out: Background = { ...DEFAULT_BACKGROUND, ...rest, material: MATERIALS.includes(material as Material) ? (material as Material) : "lacquer" };
  if (material === "selenite" && out.dim === 0.35) out.dim = DEFAULT_BACKGROUND.dim;
  return out;
}

function backgroundInput(raw: unknown, current: Background): Background {
  if (typeof raw !== "object" || raw === null) throw new ValidationError("The background settings must be an object.");
  const b = raw as Row;
  const out: Background = { ...current };
  if (b.photo !== undefined) {
    if (typeof b.photo !== "string" || !b.photo) throw new ValidationError("The background photo is a photo's id, or none.");
    out.photo = b.photo;
  }
  // An old open page may still send selenite: it's retired, so it's ignored.
  if (b.material !== undefined && b.material !== "selenite") {
    if (!MATERIALS.includes(b.material as Material)) throw new ValidationError("The material is lacquer or glass.");
    out.material = b.material as Material;
  }
  if (b.finish !== undefined) {
    if (!FINISHES.includes(b.finish as Finish)) throw new ValidationError("The finish is roiro, tamenuri or shunkei.");
    out.finish = b.finish as Finish;
  }
  const range = (key: "tint" | "dim" | "bend", min: number, max: number) => {
    if (b[key] === undefined) return;
    const n = Number(b[key]);
    if (typeof b[key] !== "number" || !Number.isFinite(n) || n < min || n > max) throw new ValidationError(`${key} goes from ${min} to ${max}.`);
    out[key] = n;
  };
  range("tint", 0, 1);
  range("dim", 0, 0.8);
  range("bend", 0, 1.5);
  if (b.window !== undefined) {
    if (b.window === null) out.window = null;
    else if (typeof b.window !== "number" || b.window < 0.3 || b.window > 0.95) throw new ValidationError("window goes from 0.3 to 0.95.");
    else out.window = b.window;
  }
  return out;
}

const PROVIDERS = ["nanogpt", "vertex"];
const EFFORTS = ["none", "low", "medium", "high"];

function profileFields(raw: Row, creating: boolean): Partial<Profile> {
  const out: Partial<Profile> = {};
  if (raw.name !== undefined || creating) out.name = raw.name === undefined ? "New profile" : cleanName(raw.name);
  if (raw.provider !== undefined) {
    if (!PROVIDERS.includes(raw.provider as string)) throw new ValidationError("The provider must be nanogpt or vertex.");
    out.provider = raw.provider as ProviderId;
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string") throw new ValidationError("The model must be text.");
    out.model = raw.model.trim();
  }
  const num = (key: string, min: number, max: number, nullable: boolean) => {
    const v = raw[key];
    if (v === undefined) return;
    if (v === null || v === "") {
      if (!nullable) throw new ValidationError(`${key} is required.`);
      (out as Row)[key] = null;
      return;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new ValidationError(`${key} must be between ${min} and ${max}.`);
    (out as Row)[key] = n;
  };
  num("temperature", 0, 2, false);
  num("maxTokens", 1, 200000, false);
  num("topP", 0, 1, true);
  num("minP", 0, 1, true);
  if (out.maxTokens !== undefined) out.maxTokens = Math.round(out.maxTokens);
  if (raw.reasoningEffort !== undefined) {
    if (raw.reasoningEffort !== null && raw.reasoningEffort !== "" && !EFFORTS.includes(raw.reasoningEffort as string)) throw new ValidationError("Unknown reasoning effort.");
    out.reasoningEffort = raw.reasoningEffort ? (raw.reasoningEffort as ReasoningEffort) : null;
  }
  if (raw.extraParams !== undefined) {
    if (typeof raw.extraParams !== "string") throw new ValidationError("Extra parameters must be JSON text.");
    const text = raw.extraParams.trim();
    if (text) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ValidationError('Extra parameters must be a JSON object, like {"top_k": 40}.');
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ValidationError('Extra parameters must be a JSON object, like {"top_k": 40}.');
    }
    out.extraParams = text;
  }
  return out;
}

function toPhoto(row: Row): Photo {
  return { id: String(row.id), name: String(row.name), url: `media/${row.id}.${row.ext}`, tint: String(row.tint), position: String(row.position), createdAt: String(row.created_at) };
}

/** A message's reasonings, one per version: padded with "" (older replies had none), never longer than its versions. */
function readReasonings(raw: unknown, versions: number): string[] {
  let list: unknown = [];
  try {
    list = JSON.parse(typeof raw === "string" ? raw : "[]");
  } catch {
    list = [];
  }
  const out = Array.isArray(list) ? list.map((r) => (typeof r === "string" ? r : "")) : [];
  while (out.length < versions) out.push("");
  return out.slice(0, versions);
}
