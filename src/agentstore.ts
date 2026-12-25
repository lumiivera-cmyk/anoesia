/**
 * What the agent keeps: its own files (notes, personality, a folder per
 * chat), its sessions and their messages, and the log of every change it
 * makes. The tables are in `db.ts` (layout 3).
 */

import type { Database } from "bun:sqlite";
import { NotFoundError, ValidationError, newId } from "./errors.ts";
import type { AgentEdit, AgentMessage, AgentSession, ApiToolCall } from "./types.ts";

const now = () => new Date().toISOString();
type Row = Record<string, unknown>;

/** The files a new agent starts with. Both are yours to rewrite. */
export const STARTING_FILES: Record<string, string> = {
  "index.md": `# Notes

The agent reads this file at the start of every conversation. Keep here what it should always know: how you like to work, what you're working on now, and decisions already made.
`,
  "personality.md": `# Personality

You help write and tune roleplay in Anoesia: the cards, the prompts, and the chats themselves. Talk plainly and briefly, like a collaborator at the same desk. When you think something won't work, say so and say why.
`,
};

/** The starting personality of a chat's own agent. */
export function chatPersonality(chatName: string): string {
  return `# Personality

You are the agent for the chat "${chatName}". You know this story closely: its cast, what has happened, and the notebook you keep for it. Help with this chat first; the rest of Anoesia is there when it's needed. Talk plainly and briefly, and say when you think something won't work, and why.
`;
}

/** Where a file's path may not go: outside the folder, or empty parts. */
export function cleanFilePath(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("A file's path must be text.");
  const parts = raw.trim().replace(/\\/g, "/").split("/").filter((p) => p !== "");
  if (parts.length === 0) throw new ValidationError("A file needs a name.");
  if (parts.some((p) => p === "." || p === "..")) throw new ValidationError("A file's path can't use . or .. parts.");
  if (parts.some((p) => p.length > 200)) throw new ValidationError("Each part of a file's path must be under 200 characters.");
  return parts.join("/");
}

/** The most text one file you send the agent can hold (a long story export fits). */
export const MAX_UPLOAD = 20_000_000;

export interface AgentFile {
  path: string;
  content: string;
  updatedAt: string;
}

export class AgentStore {
  constructor(readonly db: Database) {
    // Seed the starting files the first time.
    const count = (db.query("SELECT COUNT(*) AS n FROM agent_files").get() as { n: number }).n;
    if (count === 0) for (const [path, content] of Object.entries(STARTING_FILES)) this.writeFile(path, content);
  }

  // --------------------------------------------------------------- files

  files(): AgentFile[] {
    return (this.db.query("SELECT * FROM agent_files ORDER BY path").all() as Row[]).map(toFile);
  }

  file(path: string): AgentFile | null {
    const row = this.db.query("SELECT * FROM agent_files WHERE path = ?").get(path) as Row | null;
    return row ? toFile(row) : null;
  }

  writeFile(rawPath: unknown, content: unknown): AgentFile {
    const path = cleanFilePath(rawPath);
    if (typeof content !== "string") throw new ValidationError("A file's text must be text.");
    if (this.files().some((f) => f.path.startsWith(path + "/"))) throw new ValidationError(`${path} is a folder.`);
    const parent = path.split("/").slice(0, -1);
    for (let i = 1; i <= parent.length; i++) {
      if (this.file(parent.slice(0, i).join("/"))) throw new ValidationError(`${parent.slice(0, i).join("/")} is a file, so it can't hold others.`);
    }
    this.db
      .query("INSERT INTO agent_files (path, content, updated_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at")
      .run(path, content, now());
    return this.file(path)!;
  }

  /**
   * Keep a file you sent the agent as uploads/<name>, under a free name
   * ("notes (2).md" when "notes.md" is taken). JSON that came on one long
   * line is laid out a key per line, so the agent can read it a range of
   * lines at a time. Returns where it went and how many lines it has.
   */
  saveUpload(rawName: unknown, rawContent: unknown): { path: string; lines: number } {
    if (typeof rawName !== "string" || typeof rawContent !== "string") throw new ValidationError("A file you send needs a name and text.");
    if (rawContent.length > MAX_UPLOAD) throw new ValidationError(`${rawName} is too big to send (over ${MAX_UPLOAD / 1_000_000} million characters).`);
    if (rawContent.includes("\u0000")) throw new ValidationError(`${rawName} isn't a text file. The agent can read text files (.md, .txt, .json and the like).`);
    const name = rawName.replace(/\\/g, "/").split("/").pop()!.trim().replace(/^\.+/, "").slice(0, 120) || "file.txt";
    let content = rawContent.replace(/\r\n?/g, "\n");
    if (/\.json$/i.test(name) && content.split("\n").length < 3 && content.length > 2_000) {
      try {
        content = JSON.stringify(JSON.parse(content), null, 1);
      } catch {
        // not JSON after all: keep it as it came
      }
    }
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    let path = `uploads/${name}`;
    for (let n = 2; this.file(path); n++) path = `uploads/${stem} (${n})${ext}`;
    this.writeFile(path, content);
    return { path, lines: content.split("\n").length };
  }

  deleteFile(path: string): void {
    if (!this.file(path)) throw new NotFoundError("file");
    this.db.query("DELETE FROM agent_files WHERE path = ?").run(path);
  }

  // ------------------------------------------------------------ sessions

  sessions(): AgentSession[] {
    return (this.db.query("SELECT * FROM agent_sessions ORDER BY updated_at DESC").all() as Row[]).map(toSession);
  }

  /** A chat's agent starts with its own personality file, which you can rewrite. */
  ensureChatFiles(chatId: string, chatName: string): void {
    const path = `chats/${chatId}/personality.md`;
    if (!this.file(path)) this.writeFile(path, chatPersonality(chatName));
  }

  session(id: string): AgentSession {
    const row = this.db.query("SELECT * FROM agent_sessions WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("agent session");
    return toSession(row);
  }

  createSession(raw: Row): AgentSession {
    const id = newId();
    const at = now();
    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 200) : "New session";
    const scope = raw.scope === "chat" ? "chat" : "main";
    const chatId = this.chatIdOf(raw.chatId);
    if (scope === "chat" && !chatId) throw new ValidationError("A chat's agent needs a chat. Open one first.");
    this.db.query("INSERT INTO agent_sessions (id, title, scope, chat_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, title, scope, chatId, at, at);
    if (scope === "chat") {
      const name = (this.db.query("SELECT name FROM chats WHERE id = ?").get(chatId) as { name: string }).name;
      this.ensureChatFiles(chatId!, name);
    }
    return this.session(id);
  }

  updateSession(id: string, raw: Row): AgentSession {
    const s = this.session(id);
    const title = raw.title !== undefined ? (typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 200) : s.title) : s.title;
    // A chat's agent stays with its chat; the main agent follows the open one.
    const chatId = s.scope === "chat" ? s.chatId : raw.chatId !== undefined ? this.chatIdOf(raw.chatId) : s.chatId;
    this.db.query("UPDATE agent_sessions SET title = ?, chat_id = ?, updated_at = ? WHERE id = ?").run(title, chatId, now(), id);
    return this.session(id);
  }

  deleteSession(id: string): void {
    this.session(id);
    this.db.query("DELETE FROM agent_sessions WHERE id = ?").run(id);
  }

  private chatIdOf(raw: unknown): string | null {
    if (typeof raw !== "string" || !raw) return null;
    return this.db.query("SELECT id FROM chats WHERE id = ?").get(raw) ? raw : null;
  }

  // ------------------------------------------------------------ messages

  messages(sessionId: string): AgentMessage[] {
    return (this.db.query("SELECT * FROM agent_messages WHERE session_id = ? ORDER BY seq").all(sessionId) as Row[]).map(toMessage);
  }

  addMessage(input: { sessionId: string; turnId: string; role: AgentMessage["role"]; content: string; toolCalls?: ApiToolCall[]; toolCallId?: string; toolName?: string }): AgentMessage {
    const id = newId();
    const seq = (this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM agent_messages WHERE session_id = ?").get(input.sessionId) as { n: number }).n;
    this.db
      .query("INSERT INTO agent_messages (id, session_id, seq, turn_id, role, content, tool_calls, tool_call_id, tool_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.sessionId, seq, input.turnId, input.role, input.content, input.toolCalls ? JSON.stringify(input.toolCalls) : null, input.toolCallId ?? null, input.toolName ?? null, now());
    this.db.query("UPDATE agent_sessions SET updated_at = ? WHERE id = ?").run(now(), input.sessionId);
    return toMessage(this.db.query("SELECT * FROM agent_messages WHERE id = ?").get(id) as Row);
  }

  // ------------------------------------------------------------ edit log

  /** The newest changes first. */
  edits(filter: { sessionId?: string; turnId?: string; limit?: number } = {}): AgentEdit[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.sessionId) (where.push("session_id = ?"), args.push(filter.sessionId));
    if (filter.turnId) (where.push("turn_id = ?"), args.push(filter.turnId));
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
    const sql = `SELECT * FROM agent_edits ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`;
    return (this.db.query(sql).all(...args) as Row[]).map(toEdit);
  }

  /** Every change ever logged, oldest first (for the story export). */
  allEdits(): AgentEdit[] {
    return (this.db.query("SELECT * FROM agent_edits ORDER BY created_at, rowid").all() as Row[]).map(toEdit);
  }

  /** These changes in the order they were made (two can share a time). */
  inOrder(edits: AgentEdit[]): AgentEdit[] {
    const row = this.db.query("SELECT rowid AS n FROM agent_edits WHERE id = ?");
    const at = new Map(edits.map((e) => [e.id, (row.get(e.id) as { n: number }).n]));
    return [...edits].sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  }

  edit(id: string): AgentEdit {
    const row = this.db.query("SELECT * FROM agent_edits WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("change");
    return toEdit(row);
  }

  addEdit(input: Omit<AgentEdit, "id" | "createdAt" | "revertedAt" | "setAside">): AgentEdit {
    const id = newId();
    this.db
      .query("INSERT INTO agent_edits (id, session_id, turn_id, path, target, before, after, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.sessionId, input.turnId, input.path, input.target, input.before, input.after, input.meta ? JSON.stringify(input.meta) : null, now());
    return this.edit(id);
  }

  markReverted(id: string, setAside = false): AgentEdit {
    this.db.query("UPDATE agent_edits SET reverted_at = ?, set_aside = ? WHERE id = ?").run(now(), setAside ? 1 : 0, id);
    return this.edit(id);
  }

  setEditMeta(id: string, meta: Record<string, unknown> | null): void {
    this.db.query("UPDATE agent_edits SET meta = ? WHERE id = ?").run(meta ? JSON.stringify(meta) : null, id);
  }

  /** A change put back in place (its answer's version was switched back to). */
  markApplied(id: string): AgentEdit {
    this.db.query("UPDATE agent_edits SET reverted_at = NULL, set_aside = 0 WHERE id = ?").run(id);
    return this.edit(id);
  }

  message(id: string): AgentMessage {
    const row = this.db.query("SELECT * FROM agent_messages WHERE id = ?").get(id) as Row | null;
    if (!row) throw new NotFoundError("agent message");
    return toMessage(row);
  }

  /** Change a message's text (yours, or the agent's words; not a tool call or result). */
  setMessageText(id: string, content: string): AgentMessage {
    this.db.query("UPDATE agent_messages SET content = ? WHERE id = ?").run(content, id);
    return this.message(id);
  }

  setHidden(ids: string[], hidden: boolean): void {
    const q = this.db.query("UPDATE agent_messages SET hidden = ? WHERE id = ?");
    for (const id of ids) q.run(hidden ? 1 : 0, id);
  }

  deleteMessages(ids: string[]): void {
    const q = this.db.query("DELETE FROM agent_messages WHERE id = ?");
    for (const id of ids) q.run(id);
  }

  /** Copy messages into another session, in order, as they are (a branch). */
  copyMessages(toSession: string, messages: AgentMessage[]): void {
    for (const m of messages) this.addMessage({ sessionId: toSession, turnId: m.turnId, role: m.role, content: m.content, toolCalls: m.toolCalls ?? undefined, toolCallId: m.toolCallId ?? undefined, toolName: m.toolName ?? undefined });
  }
}

function toFile(r: Row): AgentFile {
  return { path: r.path as string, content: r.content as string, updatedAt: r.updated_at as string };
}

function toSession(r: Row): AgentSession {
  return { id: r.id as string, title: r.title as string, scope: r.scope === "chat" ? "chat" : "main", chatId: (r.chat_id as string | null) ?? null, createdAt: r.created_at as string, updatedAt: r.updated_at as string };
}

function toMessage(r: Row): AgentMessage {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    turnId: r.turn_id as string,
    role: r.role as AgentMessage["role"],
    content: r.content as string,
    toolCalls: r.tool_calls ? (JSON.parse(r.tool_calls as string) as ApiToolCall[]) : null,
    toolCallId: (r.tool_call_id as string | null) ?? null,
    toolName: (r.tool_name as string | null) ?? null,
    hidden: Boolean(r.hidden),
    createdAt: r.created_at as string,
  };
}

function toEdit(r: Row): AgentEdit {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    turnId: r.turn_id as string,
    path: r.path as string,
    target: r.target as string,
    before: (r.before as string | null) ?? null,
    after: (r.after as string | null) ?? null,
    meta: r.meta ? (JSON.parse(r.meta as string) as Record<string, unknown>) : null,
    createdAt: r.created_at as string,
    revertedAt: (r.reverted_at as string | null) ?? null,
    setAside: Boolean(r.set_aside),
  };
}
