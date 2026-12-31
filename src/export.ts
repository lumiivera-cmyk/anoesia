/**
 * The story export: one JSON file per story, to read outside the app (with
 * Claude, say) the way the agent can read it inside. A story is a chat's
 * family tree: the chat it started as, and every branch off it (and off
 * those). It holds each chat's messages with every version and its
 * reasoning, the notes as they stood at each message, what rewinds cut,
 * the cast's cards, the prompt layout and how it was edited, the profiles
 * that wrote the replies, and every agent conversation that changed the
 * story, in full.
 *
 * Branches repeat their parent's messages up to where they split; the
 * export lists those once, in the parent, and the branch says so.
 */

import type { AgentStore } from "./agentstore.ts";
import { blockLabel } from "./history.ts";
import type { Store } from "./store.ts";
import type { Card, Chat, LoreNote, StoryState } from "./types.ts";

type Row = Record<string, unknown>;

export const EXPORT_FORMAT = "anoesia-story";
export const EXPORT_VERSION = 1;

const README = [
  "An Anoesia story export: one story (a chat and every branch off it), for reading and comparing outside the app.",
  "tree: every chat in the story, its parent and the message it branched at. 'inferred' means the app didn't record the link (branches made before exports existed) and it was worked out from the messages they share.",
  "chats[].messages: in order. 'seq' is the message's place (gaps are deleted messages). 'shown' is the version on screen; 'versions' holds every version with the reasoning behind it, if the model gave any. A branch's messages start after 'sharedWithParent.throughSeq': the ones before are its parent's, listed there.",
  "chats[].storyTimeline: the chat's notes (Right now, Who knows what, Story so far), who was offstage and how far the summary reached, as they stood when each message was the latest. Only what changed since the entry before is listed; the first entry lists everything. Messages from before the app saved this have no entry. chats[].notes is how they stand now.",
  "chats[].memories: bookmarked memories, a passage of a message (seq, the version shown when it was bookmarked, its words) held by cast members, with a line in their voice about why it mattered. 'recall' is off, on (the line goes into the prompt's What comes to mind) or full (the line and the passage). 'intact' is false when the message no longer says it word for word. A branch has its own copy of the memories from before it branched.",
  "chats[].lore: lore notes, short facts sent only when they come up. 'wake' is cue (its name or a cue word in recent messages or Right now; it stays 'stay' turns after the last mention), on (always) or off. 'known' is who knows it: names, everyone, or null when it doesn't say. 'parked' means it isn't sent, whatever 'wake' says: a rewind or branch went back to before it was written. The timeline's 'lore' is the whole list whenever it changed.",
  "chats[].rewound: messages a rewind cut from that chat, oldest rewind first. They are out of the chat and the prompt, kept only for this.",
  "chats[].prompt: the chat's prompt blocks in order (enabled, role, depth: null means in its place, N means N messages from the end). Card fields' text is in cards[]. 'timer' means a block is sent for that many replies, 'left' how many of them are still to come (0: it has run out and isn't sent).",
  "promptHistory: your own edits to this story's blocks, notes, block order and cast, and to the main prompt and the cast's card fields while this story was the one being played (from its first message until another story's next message after its last), oldest first. Logged only since exports existed. A Story so far note tightened by the model, and undoing that, are logged here too (a branch also lists the ones its parent had). The agent's edits are under agent.sessions[].edits.",
  "agent.sessions: every agent conversation that is bound to a chat in this story or changed it (its blocks, notes, messages, cast or agent files; or the main prompt or a cast card while this story was the one being played), in full: 'hidden' marks an earlier, rerolled version of an answer; 'reverted' marks an edit that was undone; 'setAside' marks one undone by a reroll.",
  "Times are UTC (ISO 8601).",
];

export interface StoryExport {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  readme: string[];
  story: { rootChatId: string; requestedFrom: string; chats: number; messages: number; startedAt: string; lastActivityAt: string };
  tree: { id: string; name: string; parent: string | null; branchedAtSeq: number | null; inferred: boolean; createdAt: string }[];
  mainPrompt: string;
  chats: unknown[];
  cards: unknown[];
  profiles: unknown[];
  promptHistory: unknown[];
  agent: { sessions: unknown[]; files: Record<string, string> };
}

interface ChatRow {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  branch_of: string | null;
  branch_seq: number | null;
}

/** Every chat in the same story as `chatId`, with each one's parent (recorded, or worked out). */
export function storyTree(store: Store, chatId: string): StoryExport["tree"] {
  store.chat(chatId);
  const rows = store.db.query("SELECT id, name, created_at, updated_at, branch_of, branch_seq FROM chats").all() as ChatRow[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  // A branch copies messages with their seq and time, so a shared message is the mark of a shared story.
  const keys = new Map<string, Set<string>>();
  for (const r of store.db.query("SELECT chat_id, seq, created_at, role FROM messages").all() as Row[]) {
    const key = `${r.seq}|${r.created_at}|${r.role}`;
    if (!keys.has(key)) keys.set(key, new Set());
    keys.get(key)!.add(r.chat_id as string);
  }
  const links = new Map<string, Set<string>>(rows.map((r) => [r.id, new Set()]));
  const link = (a: string, b: string) => {
    if (!links.has(a) || !links.has(b) || a === b) return;
    links.get(a)!.add(b);
    links.get(b)!.add(a);
  };
  for (const r of rows) if (r.branch_of) link(r.id, r.branch_of);
  for (const chats of keys.values()) {
    const list = [...chats];
    for (let i = 1; i < list.length; i++) link(list[0]!, list[i]!);
  }
  // Everyone reachable from the asked-for chat.
  const family = new Set([chatId]);
  const queue = [chatId];
  while (queue.length) for (const next of links.get(queue.shift()!)!) if (!family.has(next)) (family.add(next), queue.push(next));

  const members = [...family].map((id) => byId.get(id)!).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const messageKeys = new Map(members.map((c) => [c.id, (store.db.query("SELECT seq, created_at, role FROM messages WHERE chat_id = ? ORDER BY seq").all(c.id) as Row[]).map((r) => `${r.seq}|${r.created_at}|${r.role}`)]));
  return members.map((c) => {
    if (c.branch_of && family.has(c.branch_of)) return { id: c.id, name: c.name, parent: c.branch_of, branchedAtSeq: c.branch_seq, inferred: false, createdAt: c.created_at };
    // Worked out: the older chat it shares the longest run of first messages with.
    const mine = messageKeys.get(c.id)!;
    let best: { id: string; seq: number; shared: number } | null = null;
    for (const other of members) {
      if (other.id === c.id || other.created_at >= c.created_at) continue;
      const theirs = new Set(messageKeys.get(other.id)!);
      let shared = 0;
      while (shared < mine.length && theirs.has(mine[shared]!)) shared++;
      if (shared && (!best || shared > best.shared)) best = { id: other.id, seq: Number(mine[shared - 1]!.split("|")[0]), shared };
    }
    if (c.branch_of) return { id: c.id, name: c.name, parent: null, branchedAtSeq: c.branch_seq, inferred: false, createdAt: c.created_at }; // its parent was deleted
    return { id: c.id, name: c.name, parent: best?.id ?? null, branchedAtSeq: best?.seq ?? null, inferred: Boolean(best), createdAt: c.created_at };
  });
}

/** Build the export for the story `chatId` belongs to. */
export function exportStory(store: Store, agent: AgentStore, chatId: string): StoryExport {
  const tree = storyTree(store, chatId);
  const ids = new Set(tree.map((t) => t.id));
  const chats = new Map(tree.map((t) => [t.id, store.chat(t.id)]));
  const settings = store.settings();
  const cardIds = new Set([...chats.values()].flatMap((c) => c.cast));
  const cards = store.cards().filter((c) => cardIds.has(c.id));
  const allCards = new Map(store.cards().map((c) => [c.id, c]));
  const cardName = (id: string) => allCards.get(id)?.name ?? "(deleted card)";
  const messages = new Map([...ids].map((id) => [id, store.messages(id)]));
  const rawMessages = new Map([...ids].map((id) => [id, store.db.query("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq").all(id) as Row[]]));

  // When the story ran: its first message (or chat) to its latest activity.
  const times = [...messages.values()].flat().map((m) => m.createdAt);
  const startedAt = [...times, ...tree.map((t) => t.createdAt)].sort()[0]!;
  const lastActivityAt = [...times, ...[...chats.values()].map((c) => c.updatedAt)].sort().at(-1)!;
  // Shared things (the main prompt, the cast's cards) count as this story's
  // from its start until another story's next message after its last one
  // (or until now, if none has come since).
  const others = [...store.db.query("SELECT chat_id, created_at FROM messages WHERE created_at > ? ORDER BY created_at").all(lastActivityAt) as Row[]].find((r) => !ids.has(r.chat_id as string));
  const until = (others?.created_at as string | undefined) ?? "9999";
  const during = (at: string) => at >= startedAt && at < until;

  // Which messages each branch shares with its parent, word for word.
  const shared = new Map<string, number>();
  for (const t of tree) {
    if (!t.parent || t.branchedAtSeq === null) continue;
    const parent = new Map((rawMessages.get(t.parent) ?? []).map((r) => [`${r.seq}|${r.created_at}|${r.role}`, r]));
    let through = 0;
    for (const r of rawMessages.get(t.id)!) {
      if (Number(r.seq) > t.branchedAtSeq) break;
      const p = parent.get(`${r.seq}|${r.created_at}|${r.role}`);
      if (!p || p.swipes !== r.swipes || p.swipe_index !== r.swipe_index || p.reasonings !== r.reasonings || p.edited_at !== r.edited_at) break;
      through = Number(r.seq);
    }
    if (through) shared.set(t.id, through);
  }

  const chatsOut = tree.map((t) => {
    const chat = chats.get(t.id)!;
    const through = shared.get(t.id) ?? 0;
    const blocks = store.blocks(t.id);
    const rewound = (store.db.query("SELECT after_seq, messages, created_at FROM rewound WHERE chat_id = ? ORDER BY created_at").all(t.id) as Row[]).map((r) => ({
      at: r.created_at,
      rewoundToSeq: r.after_seq,
      messages: (JSON.parse(r.messages as string) as Row[]).map(rowMessage),
    }));
    return {
      id: chat.id,
      name: chat.name,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      parent: t.parent,
      sharedWithParent: through ? { chat: t.parent, throughSeq: through } : null,
      cast: chat.cast.map((id) => ({ cardId: id, name: cardName(id), onstage: !chat.offstage.includes(id) })),
      summary: chat.summary,
      notes: Object.fromEntries(blocks.filter((b) => b.kind === "note").map((b) => [b.title, b.content])),
      prompt: blocks.map((b) => ({
        kind: b.kind,
        label: blockLabel(b, cardName),
        enabled: b.enabled,
        role: b.role,
        depth: b.depth,
        ...(b.nudge ? { nudge: true } : {}),
        ...(b.timer !== null ? { timer: b.timer, left: b.left } : {}),
        ...(b.kind === "field" ? { cardId: b.cardId, fieldId: b.fieldId, offstage: b.offstage } : {}),
        ...(b.kind === "text" || b.kind === "memories" || b.kind === "lore" ? { content: b.content } : {}),
      })),
      macroVars: store.vars(t.id),
      messageCount: messages.get(t.id)!.length,
      messages: rawMessages.get(t.id)!.filter((r) => Number(r.seq) > through).map(rowMessage),
      memories: store.memories(t.id).map((mem) => ({ seq: mem.seq, version: mem.version, holders: mem.holders.map(cardName), why: mem.why, recall: mem.recall, quote: mem.quote, intact: mem.intact, createdAt: mem.createdAt, updatedAt: mem.updatedAt })),
      lore: store.loreNotes(t.id).map((n) => loreView(n, cardName)),
      storyTimeline: timeline(rawMessages.get(t.id)!.filter((r) => Number(r.seq) > through), cardName, (hash) => store.loreSnapshot(t.id, hash)?.map((n) => loreView(n, cardName))),
      rewound,
    };
  });

  // Your own prompt edits that touched this story.
  const fieldIds = new Set(cards.flatMap((c) => c.fields.map((f) => f.id)));
  const promptHistory = (store.db.query("SELECT * FROM prompt_history ORDER BY created_at").all() as Row[])
    .filter((r) => (r.chat_id ? ids.has(r.chat_id as string) : r.card_id ? cardIds.has(r.card_id as string) && during(r.created_at as string) : r.target === "main" && during(r.created_at as string)))
    .map((r) => ({ at: r.created_at, chat: r.chat_id ?? undefined, target: r.target, what: r.label, before: r.before ? JSON.parse(r.before as string) : null, after: r.after ? JSON.parse(r.after as string) : null }));

  // Agent conversations: bound to the story, or changed it.
  const messageChat = new Map<string, string>();
  for (const [id, rows] of rawMessages) for (const r of rows) messageChat.set(r.id as string, id);
  for (const id of ids) for (const r of store.db.query("SELECT messages FROM rewound WHERE chat_id = ?").all(id) as Row[]) for (const m of JSON.parse(r.messages as string) as Row[]) messageChat.set(m.id as string, id);
  const memoryChat = new Map((store.db.query("SELECT id, chat_id FROM memories").all() as Row[]).map((r) => [r.id as string, r.chat_id as string]));
  const loreChat = new Map((store.db.query("SELECT id, chat_id FROM lore").all() as Row[]).map((r) => [r.id as string, r.chat_id as string]));
  const blockChat = new Map((store.db.query("SELECT id, chat_id FROM prompt_blocks").all() as Row[]).map((r) => [r.id as string, r.chat_id as string]));
  const copyChat = new Map((store.db.query("SELECT id, chat_id FROM message_copies").all() as Row[]).map((r) => [r.id as string, r.chat_id as string]));
  const touchesStory = (e: { target: string; path: string; createdAt: string }) => {
    const [kind, id = ""] = e.target.split(":");
    const rest = e.target.slice(kind!.length + 1);
    if (kind === "message") return ids.has(messageChat.get(id) ?? "");
    if (kind === "block" || kind === "title" || kind === "timer") return ids.has(blockChat.get(id) ?? "") || [...ids].some((c) => e.path.includes(c));
    if (kind === "cast" || kind === "layout") return ids.has(id);
    if (kind === "copied") return ids.has(copyChat.get(id) ?? "");
    if (kind === "memory") return ids.has(memoryChat.get(id) ?? "");
    if (kind === "lore") return ids.has(loreChat.get(id) ?? "") || tree.some((t) => e.path.startsWith(`chats/${t.name}/`));
    if (kind === "file") return [...ids].some((c) => rest.startsWith(`chats/${c}/`));
    if (kind === "field") return (fieldIds.has(id) || cards.some((c) => e.path.startsWith(`cards/${c.name}/`))) && during(e.createdAt);
    if (kind === "main") return during(e.createdAt);
    return false;
  };
  const allEdits = agent.allEdits();
  const sessions = agent
    .sessions()
    .filter((s) => (s.scope === "chat" && s.chatId && ids.has(s.chatId)) || allEdits.some((e) => e.sessionId === s.id && touchesStory(e)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((s) => ({
      id: s.id,
      title: s.title,
      scope: s.scope,
      chatId: s.chatId,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messages: agent.messages(s.id).map((m) => ({
        at: m.createdAt,
        turn: m.turnId,
        role: m.role,
        content: m.content,
        ...(m.toolCalls ? { toolCalls: m.toolCalls.map((c) => ({ id: c.id, name: c.function.name, arguments: parseArgs(c.function.arguments) })) } : {}),
        ...(m.toolCallId ? { toolCallId: m.toolCallId, toolName: m.toolName } : {}),
        ...(m.hidden ? { hidden: true } : {}),
      })),
      edits: allEdits
        .filter((e) => e.sessionId === s.id)
        .map((e) => ({ at: e.createdAt, turn: e.turnId, path: e.path, target: e.target, before: e.before, after: e.after, ...(e.revertedAt ? { reverted: e.revertedAt } : {}), ...(e.setAside ? { setAside: true } : {}) })),
    }));

  // The agent's own files for these chats (notebook, personality).
  const files = Object.fromEntries(
    agent
      .files()
      .filter((f) => [...ids].some((c) => f.path.startsWith(`chats/${c}/`)))
      .map((f) => [f.path, f.content]),
  );

  const usedProfiles = new Set([...rawMessages.values()].flat().map((r) => r.profile_id as string));
  const profiles = store.profiles().filter((p) => usedProfiles.has(p.id) || p.id === settings.rpProfileId);

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    readme: README,
    story: {
      rootChatId: tree.find((t) => !t.parent)?.id ?? chatId,
      requestedFrom: chatId,
      chats: tree.length,
      messages: [...messages.values()].reduce((n, list) => n + list.length, 0),
      startedAt,
      lastActivityAt,
    },
    tree,
    mainPrompt: settings.mainPrompt,
    chats: chatsOut,
    cards: cards.map(cardView),
    profiles: profiles.map((p) => ({ ...p, ...(p.id === settings.rpProfileId ? { currentRpProfile: true } : {}) })),
    promptHistory,
    agent: { sessions, files },
  };
}

/** A file name for the export: the chat's name, made safe, and the day. */
export function exportFileName(chat: Chat): string {
  const name = chat.name.normalize("NFKD").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "story";
  return `${name}-story-${new Date().toISOString().slice(0, 10)}.json`;
}

// ---------------------------------------------------------------- parts

function cardView(c: Card) {
  return {
    id: c.id,
    name: c.name,
    persona: c.isPersona,
    character: c.isCharacter,
    updatedAt: c.updatedAt,
    fields: c.fields.map((f) => ({ id: f.id, key: f.key, title: f.title, content: f.content })),
  };
}

/** A lore note with names for the cards that know it. */
function loreView(n: LoreNote, cardName: (id: string) => string) {
  return { name: n.name, content: n.content, cues: n.cues, wake: n.wake, stay: n.stay, known: Array.isArray(n.known) ? n.known.map(cardName) : n.known, ...(n.parked ? { parked: true } : {}), createdAt: n.createdAt, updatedAt: n.updatedAt };
}

/** A message row as the export shows it: every version, with its reasoning. */
function rowMessage(r: Row) {
  const swipes = parseList(r.swipes);
  const reasonings = parseList(r.reasonings);
  const shown = Number(r.swipe_index ?? 0);
  return {
    seq: r.seq,
    id: r.id,
    role: r.role,
    author: r.author,
    at: r.created_at,
    ...(r.edited_at ? { editedAt: r.edited_at } : {}),
    ...(r.model ? { model: r.model, profileId: r.profile_id } : {}),
    shown,
    versions: swipes.map((text, i) => ({ text, ...(reasonings[i] ? { reasoning: reasonings[i] } : {}) })),
  };
}

/**
 * The notes, cast switches and summary reach at each message, as changes:
 * the first saved entry in full, then only what moved.
 */
function timeline(rows: Row[], cardName: (id: string) => string, loreAt: (hash: string) => unknown) {
  const out: { seq: number; notes?: Record<string, string>; offstage?: string[]; summaryThrough?: number; lore?: unknown }[] = [];
  let last: StoryState | null = null;
  for (const r of rows) {
    if (!r.story) continue;
    let story: StoryState;
    try {
      story = JSON.parse(r.story as string) as StoryState;
    } catch {
      continue;
    }
    const entry: (typeof out)[number] = { seq: Number(r.seq) };
    const notes = Object.fromEntries(Object.entries(story.notes ?? {}).filter(([k, v]) => !last || last.notes[k] !== v));
    if (Object.keys(notes).length) entry.notes = notes;
    const off = (story.offstage ?? []).map(cardName);
    if (!last || JSON.stringify(last.offstage.map(cardName)) !== JSON.stringify(off)) entry.offstage = off;
    if (story.summary && (!last || last.summary?.through !== story.summary.through)) entry.summaryThrough = story.summary.through;
    if (story.lore && (!last || last.lore !== story.lore)) entry.lore = loreAt(story.lore);
    if (Object.keys(entry).length > 1) out.push(entry);
    last = { notes: story.notes ?? {}, offstage: story.offstage ?? [], summary: story.summary, lore: story.lore };
  }
  return out;
}

function parseList(raw: unknown): string[] {
  try {
    const v = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

