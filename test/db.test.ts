/**
 * Database upgrades: migrations 3 to 5 are reconciled by looking at the
 * schema (the agent and lacquer branches each shipped their own 3), and
 * every migration after 5 still runs exactly once.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, openDatabase } from "../src/db.ts";

const dirs: string[] = [];
/** The real migrations; tests that add one take it off again. */
const REAL = MIGRATIONS.length;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (MIGRATIONS.length > REAL) MIGRATIONS.length = REAL;
});

function path() {
  const dir = mkdtempSync(join(tmpdir(), "anoesia-db-"));
  dirs.push(dir);
  return join(dir, "a.db");
}

const tables = (db: ReturnType<typeof openDatabase>) => (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);

test("a migration added after 5 runs, on a new database and on an existing one", () => {
  const file = path();
  openDatabase(file).close();
  MIGRATIONS.push("CREATE TABLE later_thing (x TEXT);");
  const db = openDatabase(file);
  expect(tables(db)).toContain("later_thing");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL + 1);
  db.close();
  // and not twice
  openDatabase(file).close();
  const fresh = openDatabase(path());
  expect(tables(fresh)).toContain("later_thing");
  fresh.close();
});

test("a database from the lacquer branch (colours and photos at 4) gets the agent tables", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec("DROP TABLE agent_edits; DROP TABLE agent_messages; DROP TABLE agent_sessions; DROP TABLE agent_files; ALTER TABLE chat_cast DROP COLUMN onstage; ALTER TABLE messages DROP COLUMN reasonings; ALTER TABLE messages DROP COLUMN story; ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 4");
  old.close();
  const db = openDatabase(file);
  expect(tables(db)).toEqual(expect.arrayContaining(["agent_files", "agent_sessions", "agent_messages", "agent_edits", "photos"]));
  db.close();
});

test("a database at 5 (the agent and lacquer merged) gets the agent sessions' scope (6)", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec("ALTER TABLE agent_sessions DROP COLUMN scope; ALTER TABLE chat_cast DROP COLUMN onstage; ALTER TABLE messages DROP COLUMN reasonings; ALTER TABLE messages DROP COLUMN story; ALTER TABLE agent_messages DROP COLUMN hidden; ALTER TABLE agent_edits DROP COLUMN set_aside; ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 5");
  old.exec("INSERT INTO agent_sessions (id, title, created_at, updated_at) VALUES ('s', 'Old', 'x', 'x')");
  old.close();
  const db = openDatabase(file);
  expect((db.query("SELECT scope FROM agent_sessions WHERE id = 's'").get() as { scope: string }).scope).toBe("main");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 6 gets cast presence and chat notes (7), keeping its blocks", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    ALTER TABLE chat_cast DROP COLUMN onstage; ALTER TABLE messages DROP COLUMN reasonings; ALTER TABLE messages DROP COLUMN story;
    DROP TABLE prompt_blocks;
    CREATE TABLE prompt_blocks (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('main', 'text', 'field', 'history')),
      card_id TEXT REFERENCES cards(id) ON DELETE CASCADE, field_id TEXT REFERENCES card_fields(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'system',
      enabled INTEGER NOT NULL DEFAULT 1, depth INTEGER, position INTEGER NOT NULL
    );
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO prompt_blocks (id, chat_id, kind, title, content, position) VALUES ('b', 'c', 'text', 'Mine', 'Kept.', 0);
    ALTER TABLE agent_messages DROP COLUMN hidden; ALTER TABLE agent_edits DROP COLUMN set_aside; ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 6;
  `);
  old.close();
  const db = openDatabase(file);
  expect((db.query("SELECT content FROM prompt_blocks WHERE id = 'b'").get() as { content: string }).content).toBe("Kept.");
  db.exec("INSERT INTO prompt_blocks (id, chat_id, kind, title, position) VALUES ('n', 'c', 'note', 'Right now', 1)");
  expect((db.query("PRAGMA table_info(chat_cast)").all() as { name: string }[]).map((c) => c.name)).toContain("onstage");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 7 gets a reasoning for each reply's versions (8), older replies with none", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    ALTER TABLE messages DROP COLUMN reasonings;
    ALTER TABLE messages DROP COLUMN story;
    ALTER TABLE prompt_blocks DROP COLUMN nudge;
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO messages (id, chat_id, seq, role, author, swipes, created_at) VALUES ('m', 'c', 1, 'assistant', 'narrator', '["One.","Two."]', 'x');
    ALTER TABLE agent_messages DROP COLUMN hidden; ALTER TABLE agent_edits DROP COLUMN set_aside; ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 7;
  `);
  old.close();
  const db = openDatabase(file);
  expect((db.query("SELECT reasonings FROM messages WHERE id = 'm'").get() as { reasonings: string }).reasonings).toBe("[]");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 8 gets a saved story for each message (9), none for older ones", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    ALTER TABLE messages DROP COLUMN story;
    ALTER TABLE prompt_blocks DROP COLUMN nudge;
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO messages (id, chat_id, seq, role, author, swipes, created_at) VALUES ('m', 'c', 1, 'assistant', 'narrator', '["One."]', 'x');
    ALTER TABLE agent_messages DROP COLUMN hidden; ALTER TABLE agent_edits DROP COLUMN set_aside; ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 8;
  `);
  old.close();
  const db = openDatabase(file);
  expect((db.query("SELECT story FROM messages WHERE id = 'm'").get() as { story: string | null }).story).toBeNull();
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 9 marks its nudges (10): text blocks as you, right after your post", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    ALTER TABLE prompt_blocks DROP COLUMN nudge;
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, depth, position) VALUES ('n', 'c', 'text', 'Pace', '', 'user', 0, 1);
    INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, depth, position) VALUES ('s', 'c', 'text', 'Style', '', 'system', NULL, 2);
    INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, depth, position) VALUES ('d', 'c', 'text', 'Deep', '', 'user', 4, 3);
    ALTER TABLE agent_messages DROP COLUMN hidden; ALTER TABLE agent_edits DROP COLUMN set_aside; ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 9;
  `);
  old.close();
  const db = openDatabase(file);
  const marked = (db.query("SELECT id FROM prompt_blocks WHERE nudge = 1").all() as { id: string }[]).map((r) => r.id);
  expect(marked).toEqual(["n"]);
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 11 gets the story so far (12): every chat keeps its last 50 word for word, folding on its own, nothing folded yet", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    ALTER TABLE chats DROP COLUMN summary_through; ALTER TABLE chats DROP COLUMN summary_hash; ALTER TABLE chats DROP COLUMN summary_keep; ALTER TABLE chats DROP COLUMN summary_auto; DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 11;
  `);
  old.close();
  const db = openDatabase(file);
  expect(db.query("SELECT summary_through, summary_hash, summary_keep, summary_auto FROM chats").get()).toEqual({ summary_through: 0, summary_hash: "", summary_keep: 50, summary_auto: 1 });
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 12 gets what the story export needs (13): no branch links, nothing rewound or logged yet", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    DROP TABLE rewound; DROP TABLE prompt_history; ALTER TABLE chats DROP COLUMN branch_of; ALTER TABLE chats DROP COLUMN branch_seq; PRAGMA user_version = 12;
  `);
  old.close();
  const db = openDatabase(file);
  expect(db.query("SELECT branch_of, branch_seq FROM chats").get()).toEqual({ branch_of: null, branch_seq: null });
  expect(db.query("SELECT COUNT(*) AS n FROM rewound").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM prompt_history").get()).toEqual({ n: 0 });
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 13 gets bookmarked memories (14): their table, and blocks that can be What comes to mind, keeping its blocks", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, depth, position, nudge) VALUES ('n', 'c', 'text', 'Pace', 'Short.', 'user', 0, 1, 1);
    DROP TABLE memories; PRAGMA user_version = 13;
  `);
  old.close();
  const db = openDatabase(file);
  expect(tables(db)).toContain("memories");
  expect(db.query("SELECT id, title, content, nudge FROM prompt_blocks").all()).toEqual([{ id: "n", title: "Pace", content: "Short.", nudge: 1 }]);
  db.exec("INSERT INTO prompt_blocks (id, chat_id, kind, title, position) VALUES ('m', 'c', 'memories', 'What comes to mind', 2)");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 14 gets turn timers (15): its blocks are sent every time, as before", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO prompt_blocks (id, chat_id, kind, title, position) VALUES ('n', 'c', 'text', 'Pace', 1);
    ALTER TABLE prompt_blocks DROP COLUMN timer; ALTER TABLE prompt_blocks DROP COLUMN timer_from; PRAGMA user_version = 14;
  `);
  old.close();
  const db = openDatabase(file);
  expect(db.query("SELECT id, timer, timer_from FROM prompt_blocks").all()).toEqual([{ id: "n", timer: null, timer_from: null }]);
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});

test("a database at 15 gets lore notes (16): their table, and blocks of any kind, keeping its blocks", () => {
  const file = path();
  const old = openDatabase(file);
  old.exec(`
    INSERT INTO chats (id, name, created_at, updated_at) VALUES ('c', 'Old', 'x', 'x');
    INSERT INTO prompt_blocks (id, chat_id, kind, title, content, role, depth, position, nudge, timer, timer_from) VALUES ('n', 'c', 'text', 'Pace', 'Short.', 'user', 0, 1, 1, 2, 7);
    DROP TABLE lore; DROP TABLE lore_snapshots; PRAGMA user_version = 15;
  `);
  old.close();
  const db = openDatabase(file);
  expect(tables(db)).toContain("lore");
  expect(db.query("SELECT id, title, content, role, depth, nudge, timer, timer_from FROM prompt_blocks").all()).toEqual([{ id: "n", title: "Pace", content: "Short.", role: "user", depth: 0, nudge: 1, timer: 2, timer_from: 7 }]);
  db.exec("INSERT INTO prompt_blocks (id, chat_id, kind, title, position) VALUES ('l', 'c', 'lore', 'Lore', 2)");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(REAL);
  db.close();
});
