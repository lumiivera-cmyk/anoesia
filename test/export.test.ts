/**
 * The story export (src/export.ts): one chat's whole story (it and its
 * branches), with what rewinds cut, your prompt edits and the agent
 * conversations that changed it, and nothing from other stories.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createApp, type App } from "../src/server.ts";

let dir: string;
let app: App;
let fake: ReturnType<typeof Bun.serve>;
let reply: string;

async function call(method: string, path: string, body?: unknown) {
  const response = await app.fetch(
    new Request(`http://127.0.0.1${path}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }),
  );
  const text = await response.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: response.status, data, response };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anoesia-export-"));
  reply = "The lights dim.";
  fake = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { model: string };
      return Response.json({ model: body.model, choices: [{ message: { content: reply, reasoning: "She should hesitate first." }, finish_reason: "stop" }] });
    },
  });
  app = createApp(loadConfig({ DATA_DIR: dir, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: `http://127.0.0.1:${fake.port}/v1` }));
});

afterEach(() => {
  app.close();
  fake.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function story() {
  await call("POST", "/api/profiles", { name: "Warm", model: "test/model", temperature: 0.9 });
  const ada = (await call("POST", "/api/cards", { name: "Ada", fields: [{ key: "description", content: "A singer." }] })).data;
  const bo = (await call("POST", "/api/cards", { name: "Bo", fields: [{ key: "description", content: "A drummer." }] })).data;
  const chat = (await call("POST", "/api/chats", { name: "Backstage", cast: [ada.id, bo.id] })).data;
  return { ada, bo, chat };
}

const notes = async (chatId: string) => (await call("GET", `/api/chats/${chatId}/blocks`)).data.filter((b: any) => b.kind === "note");
const getExport = async (chatId: string) => (await call("GET", `/api/chats/${chatId}/export`)).data;

describe("story export", () => {
  test("a chat and its branch, what a rewind cut, and the notes over time", async () => {
    const { chat, ada, bo } = await story();
    await call("POST", `/api/chats/${chat.id}/send`, { content: "One." });
    const rightNow = (await notes(chat.id)).find((b: any) => b.title === "Right now");
    await call("PATCH", `/api/blocks/${rightNow.id}`, { content: "Ada is on stage." });
    await call("PATCH", `/api/chats/${chat.id}`, { offstage: [bo.id] });
    await call("POST", `/api/chats/${chat.id}/send`, { content: "Two." });
    await call("POST", `/api/chats/${chat.id}/send`, { content: "Three." });
    const all = (await call("GET", `/api/chats/${chat.id}`)).data.messages;
    expect(all).toHaveLength(6);

    // A branch at message 4, which goes its own way.
    const branch = (await call("POST", `/api/chats/${chat.id}/branch`, { messageId: all[3].id })).data.chat;
    reply = "The branch's own reply.";
    await call("POST", `/api/chats/${branch.id}/send`, { content: "Branch only." });

    // The original rewinds to message 2: 4 messages leave it.
    await call("POST", `/api/chats/${chat.id}/rewind`, { messageId: all[1].id });

    // Another story altogether.
    const other = (await call("POST", "/api/chats", { name: "Elsewhere", cast: [ada.id] })).data;
    await call("POST", `/api/chats/${other.id}/send`, { content: "Elsewhere." });

    const res = await call("GET", `/api/chats/${branch.id}/export`);
    expect(res.status).toBe(200);
    expect(res.response.headers.get("content-disposition")).toMatch(/attachment; filename="Backstage-branch-story-\d{4}-\d\d-\d\d\.json"/);
    const out = res.data;
    expect(out.format).toBe("anoesia-story");
    expect(out.story.rootChatId).toBe(chat.id);
    expect(out.story.chats).toBe(2);
    expect(out.tree.map((t: any) => [t.id, t.parent, t.branchedAtSeq, t.inferred])).toEqual([
      [chat.id, null, null, false],
      [branch.id, chat.id, 4, false],
    ]);
    expect(JSON.stringify(out)).not.toContain("Elsewhere");

    const [root, br] = out.chats;
    expect(root.messages.map((m: any) => m.seq)).toEqual([1, 2]);
    expect(root.messages[1].versions[0]).toEqual({ text: "The lights dim.", reasoning: "She should hesitate first." });
    expect(root.messages[1].model).toBe("test/model");
    expect(root.cast).toEqual([
      { cardId: ada.id, name: "Ada", onstage: true },
      { cardId: bo.id, name: "Bo", onstage: false },
    ]);
    // The rewound messages are kept apart.
    expect(root.rewound).toHaveLength(1);
    expect(root.rewound[0].rewoundToSeq).toBe(2);
    expect(root.rewound[0].messages.map((m: any) => m.versions[0].text)).toEqual(["Two.", "The lights dim.", "Three.", "The lights dim."]);
    // The branch lists only what its parent doesn't: messages 1 to 2 are the root's (it rewound past 3 and 4).
    expect(br.sharedWithParent).toEqual({ chat: chat.id, throughSeq: 2 });
    expect(br.messages.map((m: any) => m.seq)).toEqual([3, 4, 5, 6]);
    expect(br.messages.at(-1).versions[0].text).toBe("The branch's own reply.");
    expect(br.notes["Right now"]).toBe("Ada is on stage.");
    // The notes as they stood: changes only.
    expect(br.storyTimeline[0]).toMatchObject({ seq: 3, notes: { "Right now": "Ada is on stage." }, offstage: ["Bo"] });
    expect(br.storyTimeline.slice(1).every((e: any) => !e.notes)).toBe(true);

    // Your edits: the note and the cast switch.
    const what = out.promptHistory.map((h: any) => h.what);
    expect(what).toContain("Note: Right now");
    expect(what).toContain("Cast");
    expect(out.cards.map((c: any) => c.name)).toEqual(["Ada", "Bo"]);
    expect(out.profiles.map((p: any) => p.name)).toEqual(["Warm"]);

    // Exporting from either end gives the same story.
    expect((await getExport(chat.id)).tree.map((t: any) => t.id)).toEqual([chat.id, branch.id]);
    expect((await getExport(other.id)).tree.map((t: any) => t.id)).toEqual([other.id]);
  });

  test("branches made before exports are found from the messages they share", async () => {
    const { chat } = await story();
    await call("POST", `/api/chats/${chat.id}/send`, { content: "One." });
    await call("POST", `/api/chats/${chat.id}/send`, { content: "Two." });
    const all = (await call("GET", `/api/chats/${chat.id}`)).data.messages;
    const branch = (await call("POST", `/api/chats/${chat.id}/branch`, { messageId: all[1].id })).data.chat;
    app.store.db.query("UPDATE chats SET branch_of = NULL, branch_seq = NULL").run();
    const out = await getExport(chat.id);
    expect(out.tree.map((t: any) => [t.id, t.parent, t.branchedAtSeq, t.inferred])).toEqual([
      [chat.id, null, null, false],
      [branch.id, chat.id, 2, true],
    ]);
    expect(out.chats[1].messages).toEqual([]);
    expect(out.chats[1].sharedWithParent).toEqual({ chat: chat.id, throughSeq: 2 });
  });

  test("agent conversations that changed the story come whole; others stay out", async () => {
    const { chat, ada } = await story();
    const other = (await call("POST", "/api/chats", { name: "Elsewhere", cast: [] })).data;
    await call("POST", `/api/chats/${chat.id}/send`, { content: "One." });
    const block = (await notes(chat.id))[0];
    const otherBlock = (await notes(other.id))[0];

    const own = app.agent.createSession({ title: "Chat's own", scope: "chat", chatId: chat.id });
    app.agent.addMessage({ sessionId: own.id, turnId: "t1", role: "user", content: "How's the pacing?" });
    const changed = app.agent.createSession({ title: "Tidied the note" });
    app.agent.addMessage({ sessionId: changed.id, turnId: "t2", role: "user", content: "Tidy the note." });
    app.agent.addEdit({ sessionId: changed.id, turnId: "t2", path: "chats/Backstage/notes/Story so far", target: `block:${block.id}`, before: "", after: "Tidy.", meta: null });
    const card = app.agent.createSession({ title: "Ada's card" });
    app.agent.addEdit({ sessionId: card.id, turnId: "t3", path: "cards/Ada/Description", target: `field:${ada.fields[0].id}`, before: "A singer.", after: "A singer, tired.", meta: null });
    const unrelated = app.agent.createSession({ title: "Elsewhere's note" });
    app.agent.addEdit({ sessionId: unrelated.id, turnId: "t4", path: "chats/Elsewhere/notes/Right now", target: `block:${otherBlock.id}`, before: "", after: "x", meta: null });
    app.agent.createSession({ title: "Just chatting" });
    // Once another story has moved on, a change to a shared card is that story's.
    await Bun.sleep(5);
    await call("POST", `/api/chats/${other.id}/send`, { content: "Elsewhere." });
    await Bun.sleep(5);
    const later = app.agent.createSession({ title: "Ada for the other story" });
    app.agent.addEdit({ sessionId: later.id, turnId: "t5", path: "cards/Ada/Description", target: `field:${ada.fields[0].id}`, before: "A singer, tired.", after: "A singer.", meta: null });

    const out = await getExport(chat.id);
    const titles = out.agent.sessions.map((s: any) => s.title).sort();
    expect(titles).toEqual(["Ada's card", "Chat's own", "Tidied the note"]);
    const tidy = out.agent.sessions.find((s: any) => s.title === "Tidied the note");
    expect(tidy.messages[0].content).toBe("Tidy the note.");
    expect(tidy.edits[0]).toMatchObject({ target: `block:${block.id}`, before: "", after: "Tidy." });
    expect(Object.keys(out.agent.files)).toContain(`chats/${chat.id}/personality.md`);
  });

  test("your edits to the main prompt, card fields and blocks are logged", async () => {
    const { chat, ada } = await story();
    await call("POST", `/api/chats/${chat.id}/send`, { content: "One." });
    const blocks = (await call("GET", `/api/chats/${chat.id}/blocks`)).data;
    const main = blocks.find((b: any) => b.kind === "main");
    await call("PATCH", `/api/blocks/${main.id}`, { content: "Write well." });
    const field = blocks.find((b: any) => b.kind === "field" && b.cardId === ada.id);
    await call("PATCH", `/api/blocks/${field.id}`, { content: "A singer, older.", depth: 2 });
    const made = (await call("POST", `/api/chats/${chat.id}/blocks`, { title: "Tone", content: "Quiet." })).data;
    await call("DELETE", `/api/blocks/${made.id}`);
    const out = await getExport(chat.id);
    const rows = out.promptHistory.map((h: any) => [h.what, h.before, h.after]);
    expect(rows).toContainEqual(["Main prompt", expect.objectContaining({ content: expect.any(String) }), { content: "Write well." }]);
    expect(rows).toContainEqual(["Ada / Description", { content: "A singer." }, { content: "A singer, older." }]);
    expect(rows).toContainEqual(["Ada / Description", { depth: null }, { depth: 2 }]);
    expect(rows).toContainEqual(["Tone", null, expect.objectContaining({ content: "Quiet." })]);
    expect(rows).toContainEqual(["Tone", expect.objectContaining({ content: "Quiet." }), null]);
    expect(out.mainPrompt).toBe("Write well.");
  });
});
