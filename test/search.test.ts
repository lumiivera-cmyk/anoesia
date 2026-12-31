/** Search: exact words, whatever their case (public/js/find.js, src/search.ts). */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fold, needleOf, places, readable } from "../public/js/find.js";
import { loadConfig } from "../src/config.ts";
import { createApp, type App } from "../src/server.ts";
import { MAX_FOUND } from "../src/search.ts";

describe("matching", () => {
  const found = (text: string, query: string) => places(readable(text, { asterisks: query.includes("*") }), needleOf(query)).length;

  test("exact words, any case, nothing fuzzy", () => {
    expect(found("The Honmoon hums. honmoon!", "HONMOON")).toBe(2);
    expect(found("The Honmoon hums.", "honmon")).toBe(0);
    expect(found("hums the Honmoon", "honmoon hums")).toBe(0);
    expect(found("a.b", "a?b")).toBe(0);
    expect(found("100% [sure]", "% [s")).toBe(1);
  });

  test("curly and straight quotes are the same, and the space a phone adds is ignored", () => {
    expect(found("“Don’t,” she says.", `"don't,"`)).toBe(1);
    expect(found("Ada.", "ada ")).toBe(1);
  });

  test("asterisks are skipped unless you type one", () => {
    expect(found("She *really* meant it.", "she really meant")).toBe(1);
    expect(found("She *really* meant it.", "*really*")).toBe(1);
    expect(found("She really meant it.", "*really*")).toBe(0);
  });

  test("a visual is searched by its words, not its markup", () => {
    const text = `Look.\n\n<div style="color:red"><b>Exit</b> north</div>\n\nGo.`;
    expect(found(text, "exit north")).toBe(1);
    expect(found(text, "color")).toBe(0);
  });

  test("folding keeps every place where it was", () => {
    for (const t of ["İstanbul’s ADA", "ÉCLAIR “ß”"]) expect(fold(t).length).toBe(t.length);
    expect(places("İİ Ada", "ada")).toEqual([3]);
  });
});

describe("the search API", () => {
  let dir: string;
  let app: App;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anoesia-search-"));
    app = createApp(loadConfig({ DATA_DIR: dir }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const call = async (path: string, body: unknown, method = "POST") => {
    const r = await app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    return { status: r.status, data: (await r.json()) as any };
  };
  const chat = (name: string) => app.store.createChat({ name });
  const say = (chatId: string, content: string, role: "user" | "assistant" = "user") => app.store.addMessage({ chatId, role, author: role === "user" ? "user" : "narrator", content });

  test("this chat or all chats, newest first, with the words around the match", async () => {
    const a = chat("One");
    const b = chat("Two");
    say(a.id, "The setlist is done.");
    say(a.id, "Nothing here.");
    const newer = say(a.id, "A new SETLIST, and another setlist.");
    say(b.id, "Whose setlist?");
    const here = (await call("/api/search", { query: "setlist", chatId: a.id })).data;
    expect(here.total).toBe(2);
    expect(here.chats).toHaveLength(1);
    expect(here.chats[0].hits.map((h: any) => h.number)).toEqual([3, 1]);
    expect(here.chats[0].hits[0]).toMatchObject({ id: newer.id, count: 2, before: "A new ", match: "SETLIST", after: ", and another setlist.", also: [] });
    const all = (await call("/api/search", { query: "setlist", chatId: a.id, everywhere: true })).data;
    expect(all.chats.map((c: any) => c.name)).toEqual(["One", "Two"]);
  });

  test("a message copied into a branch is one hit, until it's edited there", async () => {
    const a = chat("Story");
    const m = say(a.id, "The ferry leaves at nine.");
    const branch = app.store.branchChat(a.id, m.id);
    let r = (await call("/api/search", { query: "ferry", chatId: a.id, everywhere: true })).data;
    expect(r.total).toBe(1);
    expect(r.chats[0].hits[0].also).toEqual([branch.name]);
    app.store.editMessage(app.store.messages(branch.id)[0]!.id, "The ferry leaves at ten.");
    r = (await call("/api/search", { query: "ferry", chatId: a.id, everywhere: true })).data;
    expect(r.total).toBe(2);
  });

  test("only the version shown is searched", async () => {
    const a = chat("Versions");
    const m = say(a.id, "First take.", "assistant");
    app.store.addSwipe(m.id, "Second take.", "", "", "First thoughts.");
    expect((await call("/api/search", { query: "first", chatId: a.id })).data.total).toBe(0);
    app.store.showSwipe(m.id, 0);
    expect((await call("/api/search", { query: "first", chatId: a.id })).data.total).toBe(1);
  });

  test("a common word lists the first ones and counts them all", async () => {
    const a = chat("Long");
    for (let i = 0; i < MAX_FOUND + 5; i++) say(a.id, `Turn ${i}`);
    const r = (await call("/api/search", { query: "turn", chatId: a.id })).data;
    expect(r.total).toBe(MAX_FOUND + 5);
    expect(r.chats[0].hits).toHaveLength(MAX_FOUND);
  });

  test("blank finds nothing, and a bad ask is refused", async () => {
    const a = chat("Blank");
    say(a.id, "Hi there.");
    expect((await call("/api/search", { query: "  ", chatId: a.id })).data).toEqual({ total: 0, chats: [] });
    expect((await call("/api/search", { chatId: a.id })).status).toBe(400);
    expect((await call("/api/search", { query: "hi" })).status).toBe(400);
    expect((await call("/api/search", { query: "hi", chatId: "nope" })).status).toBe(404);
  });
});
