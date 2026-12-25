/** Lore notes: what wakes one, how long it stays, who knows it, and its text form. */

import { describe, expect, test } from "bun:test";
import { AgentStore } from "../src/agentstore.ts";
import { openDatabase } from "../src/db.ts";
import { cuePattern, lorePrompt, loreText, parseLoreText, wakeOf } from "../src/lore.ts";
import { Store } from "../src/store.ts";
import { repliesAfter } from "../src/turns.ts";
import type { LoreNote, Message } from "../src/types.ts";
import { Workspace } from "../src/workspace.ts";

const note = (over: Partial<LoreNote> = {}): LoreNote => ({ id: "n", chatId: "c", name: "Orla", content: "Runs the ferry.", cues: ["ferry"], wake: "cue", stay: 5, known: null, parked: false, createdAt: "", updatedAt: "", ...over });
const said = (...texts: string[]) => texts.map((content, i) => ({ id: `m${i + 1}`, seq: i + 1, role: i % 2 ? "assistant" : "user", content }) as Message);

describe("cues", () => {
  const hit = (cue: string, text: string) => cuePattern(cue).test(text);

  test("match whole words, with or without a plural s or a possessive", () => {
    expect(hit("Ada", "Ada's here")).toBe(true);
    expect(hit("Ada", "*Ada* waves")).toBe(true);
    expect(hit("Ada", "a trip to Adana")).toBe(false);
    expect(hit("dragon", "two Dragons")).toBe(true);
    expect(hit("Pier Nine", "down by Pier\nNine")).toBe(true);
    expect(hit("d'Or", "the Café d’Or")).toBe(true);
    expect(hit("C++ (old)", "it's C++ (old) code")).toBe(true);
  });

  test("a capital only matches its capital, or all caps; lower case matches any", () => {
    expect(hit("Hope", "I hope so")).toBe(false);
    expect(hit("Hope", "HOPE!")).toBe(true);
    expect(hit("lantern", "Lanterns sway")).toBe(true);
  });

  test("scripts that join particles onto names still match", () => {
    expect(hit("민지", "민지는 웃었다")).toBe(true);
  });
});

describe("waking", () => {
  test("stays for its turns after the last mention, then sleeps", () => {
    const n = note({ stay: 2 });
    expect(wakeOf(n, said("Where's Orla?"), "")).toMatchObject({ awake: true, by: "message", cue: "Orla", messageId: "m1", left: 2 });
    expect(wakeOf(n, said("Where's Orla?", "Out.", "Oh."), "")).toMatchObject({ awake: true, left: 1 });
    expect(wakeOf(n, said("Where's Orla?", "Out.", "Oh.", "Yes.", "Hm."), "").awake).toBe(false);
    // Another mention starts it again.
    expect(wakeOf(n, said("Where's Orla?", "Out.", "Oh.", "On the ferry.", "Hm."), "")).toMatchObject({ awake: true, cue: "ferry", left: 2 });
  });

  test("a mention in Right now keeps it awake; on by hand always; off and held back never", () => {
    expect(wakeOf(note(), [], "They board the ferry.")).toMatchObject({ awake: true, by: "right now", left: null });
    expect(wakeOf(note({ wake: "on" }), [], "")).toMatchObject({ awake: true, by: "hand" });
    expect(wakeOf(note({ wake: "off" }), said("Orla!"), "Orla").awake).toBe(false);
    expect(wakeOf(note({ wake: "on", parked: true }), said("Orla!"), "Orla").awake).toBe(false);
  });

  test("a turn is a reply after the message", () => {
    expect(repliesAfter(said("a", "b", "c", "d"), 1)).toBe(2);
    expect(repliesAfter(said("a", "b", "c", "d"), 4)).toBe(0);
  });
});

describe("as sent", () => {
  const names = new Map([["r", "Ada"], ["z", "Hana"]]);
  test("says who knows, and a secret whose holders are gone stays a secret", () => {
    const text = (known: LoreNote["known"]) => lorePrompt([note({ known })], names);
    expect(text(null)).toEndWith("### Orla\nRuns the ferry.");
    expect(text("everyone")).toContain("(Common knowledge.)");
    expect(text(["r"])).toContain("(Only Ada knows this. No other character does.)");
    expect(text(["r", "z"])).toContain("(Only Ada and Hana know this.");
    expect(text(["gone"])).toContain("(No character here knows this.)");
    expect(lorePrompt([note({ content: " " })], names)).toBe("");
  });

  test("its text reads back as itself", () => {
    const n = note({ known: ["r", "gone"], wake: "on", stay: 3, content: "Wake: early, always.\n\nSecond line." });
    const back = parseLoreText(loreText(n, names), (name) => (name === "Ada" ? "r" : name === "gone" ? "gone" : undefined));
    expect(back).toEqual({ name: "Orla", cues: "ferry", wake: "on", stay: 3, known: ["r", "gone"], content: n.content });
    expect(parseLoreText("Just the note.", () => undefined)).toEqual({ content: "Just the note." });
    expect(() => parseLoreText("Wake: sometimes\n\nx", () => undefined)).toThrow("on a cue");
    expect(() => parseLoreText("Known by: Nobody Real\n\nx", () => undefined)).toThrow("no card named");
  });
});

function world() {
  const db = openDatabase(":memory:");
  const store = new Store(db);
  const agent = new AgentStore(db);
  const ws = new Workspace(store, agent);
  const ada = store.createCard({ name: "Ada", fields: [{ key: "description", content: "Sings." }] });
  const chat = store.createChat({ name: "Night Market", cast: [ada.id] });
  const say = (content: string, role: "user" | "assistant" = "user") => store.addMessage({ chatId: chat.id, role, author: role === "user" ? "user" : "narrator", content });
  const session = agent.createSession({ chatId: chat.id });
  const ctx = { sessionId: session.id, turnId: "t1" };
  const sent = (id = chat.id) => store.blocks(id).find((b) => b.kind === "lore")!.content;
  return { db, store, agent, ws, ada, chat, say, ctx, sent };
}

describe("in a chat", () => {
  test("a reply being written again is worked out from what came before it", () => {
    const { store, chat, say } = world();
    store.addLore(chat.id, { name: "Orla", content: "Runs the ferry." });
    say("Hello.");
    say("Orla waves.", "assistant");
    const block = (history?: Message[]) => store.blocks(chat.id, history).find((b) => b.kind === "lore")!.content;
    expect(block()).toContain("Orla");
    expect(block(store.messages(chat.id).slice(0, -1))).toBe("");
  });

  test("switching Right now off, or its timer running out, stops it waking lore", () => {
    const { store, chat, say, sent } = world();
    store.addLore(chat.id, { name: "Orla", content: "Runs the ferry." });
    const now = store.blocks(chat.id).find((b) => b.title === "Right now")!;
    store.updateBlock(now.id, { content: "Waiting for Orla." });
    expect(sent()).toContain("Runs the ferry.");
    store.updateBlock(now.id, { enabled: false });
    expect(sent()).toBe("");
    // So does its timer running out, though its words stay.
    store.updateBlock(now.id, { enabled: true, timer: 1 });
    expect(sent()).toContain("Runs the ferry.");
    say("Quiet.", "assistant");
    expect(sent()).toBe("");
  });

  test("checks what it's given", () => {
    const { store, chat } = world();
    const orla = store.addLore(chat.id, { name: "Orla", cues: " ferry, ferry ,Pier Nine,, " });
    expect(orla).toMatchObject({ cues: ["ferry", "Pier Nine"], wake: "cue", stay: 5, known: null });
    for (const bad of [{ name: "orla" }, { name: " " }, { name: "A/B" }, { name: "X", stay: 0 }, { name: "X", wake: "maybe" }, { name: "X", known: ["nobody"] }, { name: "X", cues: "?!" }, { name: "X", content: "y".repeat(2001) }]) {
      expect(() => store.addLore(chat.id, bad)).toThrow();
    }
  });

  test("rewinding puts lore back as it stood; what was written since is held back until you say", () => {
    const { store, chat, say, sent } = world();
    const orla = store.addLore(chat.id, { name: "Orla", content: "Runs the ferry.", wake: "on" });
    const gone = store.addLore(chat.id, { name: "Pier Nine", content: "Closed at night.", wake: "on" });
    const first = say("One.");
    say("Two.", "assistant");
    store.updateLore(orla.id, { content: "Sold the ferry." });
    store.deleteLore(gone.id);
    const later = store.addLore(chat.id, { name: "Tam", content: "Bought the ferry.", wake: "on" });
    say("Three.");

    expect(store.rewindChat(chat.id, first.id).loreParked).toEqual(["Tam"]);
    expect(store.loreNotes(chat.id).map((n) => [n.id, n.content, n.parked])).toEqual([
      [orla.id, "Runs the ferry.", false],
      [gone.id, "Closed at night.", false],
      [later.id, "Bought the ferry.", true],
    ]);
    expect(sent()).not.toContain("Tam");
    store.updateLore(later.id, { content: "Wants the ferry." });
    expect(sent()).not.toContain("Tam");
    store.updateLore(later.id, { wake: "on" });
    expect(sent()).toContain("Wants the ferry.");
  });

  test("a branch has its own copy, and rewinds inside it still find the older lore", () => {
    const { store, chat, say, sent } = world();
    const orla = store.addLore(chat.id, { name: "Orla", content: "Runs the ferry.", wake: "on" });
    const one = say("One.");
    say("Two.", "assistant");
    store.updateLore(orla.id, { content: "Sold the ferry." });
    const three = say("Three.");
    say("Four.", "assistant");
    store.updateLore(orla.id, { content: "Bought it back." });

    const branch = store.branchChat(chat.id, three.id);
    expect(sent(branch.id)).toContain("Sold the ferry.");
    expect(sent()).toContain("Bought it back.");
    const copy = store.loreNotes(branch.id)[0]!;
    expect(copy.id).not.toBe(orla.id);

    const first = store.messages(branch.id).find((m) => m.seq === one.seq)!;
    expect(store.rewindChat(branch.id, first.id).loreParked).toEqual([]);
    expect(store.loreNotes(branch.id)).toMatchObject([{ id: copy.id, content: "Runs the ferry." }]);
    expect(sent()).toContain("Bought it back.");
  });

  test("lore that hasn't changed is saved once, however many messages there are", () => {
    const { db, store, chat, say } = world();
    store.addLore(chat.id, { name: "Orla", content: "Runs the ferry." });
    for (let i = 0; i < 10; i++) say(`Line ${i}.`, i % 2 ? "assistant" : "user");
    expect(db.query("SELECT COUNT(*) AS n FROM lore_snapshots").get()).toEqual({ n: 1 });
  });
});

describe("the agent", () => {
  test("writes, edits, renames and deletes notes, and every step can be undone and redone", () => {
    const { store, agent, ws, ada, chat, ctx } = world();
    const path = "chats/Night Market/lore/Orla";
    ws.write(path, "Cues: ferry\nKnown by: Ada\n\nRuns the ferry.", ctx);
    const made = store.loreNotes(chat.id)[0]!;
    expect(made).toMatchObject({ name: "Orla", cues: ["ferry"], known: [ada.id], stay: 5, content: "Runs the ferry." });
    expect(ws.read(path).text).toBe("Name: Orla\nCues: ferry\nWake: on a cue\nStay: 5\nKnown by: Ada\n\nRuns the ferry.");
    // Lines left out stay as they are.
    ws.write(path, "Sold the ferry.", ctx);
    expect(store.loreNote(made.id)).toMatchObject({ known: [ada.id], content: "Sold the ferry." });
    ws.write(path, "Name: Captain Orla\n\nSold the ferry.", ctx);
    expect(ws.list("chats/Night Market/lore")[0]!.path).toBe("chats/Night Market/lore/Captain Orla");
    ws.remove("chats/Night Market/lore/Captain Orla", ctx);
    expect(store.loreNotes(chat.id)).toEqual([]);

    const edits = agent.edits({ turnId: "t1" });
    expect(edits).toHaveLength(4);
    const undone = ws.revertEdits(edits, false, true);
    expect(store.loreNotes(chat.id)).toEqual([]);
    ws.reapplyEdits(undone.slice().reverse().slice(0, 3));
    expect(store.loreNote(made.id)).toMatchObject({ name: "Captain Orla", known: [ada.id], content: "Sold the ferry." });
  });

  test("the Lore block itself is read only, and notes are found by grep's walk", () => {
    const { store, ws, chat, ctx } = world();
    store.addLore(chat.id, { name: "Orla", content: "Runs the ferry.", wake: "on" });
    expect(() => ws.write("chats/Night Market/blocks/Lore", "Mine.", ctx)).toThrow("lore/");
    expect([...ws.texts("chats/Night Market")].map((t) => t.path)).toContain("chats/Night Market/lore/Orla");
  });
});
