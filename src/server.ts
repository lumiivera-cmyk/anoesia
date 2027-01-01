/**
 * The web server: the app's files from `public/`, and a small JSON API
 * under `/api/`. Start it with `bun start`.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { parseCards } from "./cards.ts";
import { loadConfig, type Config } from "./config.ts";
import { openDatabase } from "./db.ts";
import { NotFoundError, ValidationError, newId } from "./errors.ts";
import { addressOf, cookieFor, isPublicPath, Login, overHttps, tokenOf } from "./login.ts";
import { ApiError, CancelledError, createChatCompletion, listModels, streamChatCompletion, type ApiOptions, type LiveReply } from "./nanogpt.ts";
import { KNOWN_MACROS } from "./macros.ts";
import { assemblePrompt, cleanReply } from "./prompt.ts";
import { NUDGES } from "./nudges.ts";
import { FOLD_BATCH, TIGHTEN_OVER, foldMessages, foldStatus, nextFold, tightenMessages, tightenProblem, tokensOf } from "./summary.ts";
import { type AgentImages, branch, editText, prepareTurn, rewind, rewindCount, setAsideLastAnswer, switchVersion } from "./agent.ts";
import { AgentStore } from "./agentstore.ts";
import { compactDiff, diff } from "./diff.ts";
import { ConflictError, Workspace } from "./workspace.ts";
import { PHOTO_TYPES, Store } from "./store.ts";
import { PromptHistory } from "./history.ts";
import { exportFileName, exportStory } from "./export.ts";
import { Providers, VERTEX_REGIONS } from "./providers.ts";
import type { Timer } from "./turns.ts";
import type { AgentEdit, Chat, ChatMessage, Message, PromptBlock, ProviderId } from "./types.ts";

export interface App {
  fetch: (request: Request) => Promise<Response>;
  store: Store;
  agent: AgentStore;
  close: () => void;
}

type Json = Record<string, unknown>;

export function createApp(config: Config): App {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, "anoesia.db"));
  const store = new Store(db);
  const agent = new AgentStore(db);
  const ws = new Workspace(store, agent);
  ws.busy = (chatId) => running.has(chatId);
  const history = new PromptHistory(db);
  const cardName = (id: string) => store.cards().find((c) => c.id === id)?.name ?? "(deleted card)";
  /** The agent turn being run in each session, so Stop can end it and the panel can watch it (see `startTurn`). */
  const agentRunning = new Map<string, Live>();
  const login = new Login(config.dataDir);
  const photoDir = join(config.dataDir, "photos");
  mkdirSync(photoDir, { recursive: true });
  // Pictures you send the agent: kept as agent-images/<id>.<ext>, shown to its model as data: URLs.
  const agentImageDir = join(config.dataDir, "agent-images");
  mkdirSync(agentImageDir, { recursive: true });
  const agentImages: AgentImages = {
    save(bytes) {
      const ext = imageType(bytes);
      if (!ext) return null;
      const stored = `${newId()}.${ext}`;
      writeFileSync(join(agentImageDir, stored), bytes);
      return stored;
    },
    load(stored) {
      if (!/^[\w-]+\.(jpg|png|webp)$/.test(stored)) return null;
      try {
        return `data:${PHOTO_TYPES[stored.split(".")[1]!]};base64,${readFileSync(join(agentImageDir, stored)).toString("base64")}`;
      } catch {
        return null;
      }
    },
  };
  const api: ApiOptions = { apiKey: config.apiKey, baseUrl: config.apiBaseUrl, timeoutMs: config.requestTimeoutMs, vertex: config.vertex };
  // Keys saved in Settings override .env's, and every request reports how the provider answered.
  const providers = new Providers(config, api);
  /**
   * Models seen sending their reply as "reasoning" too (provider:model),
   * so their next replies stream as text from the start. Kept in the data
   * folder; a model that sends real reasoning comes off the list.
   */
  const echoFile = join(config.dataDir, "reasoning-echoes.json");
  const echoModels = new Set<string>(readEchoModels(echoFile));
  function noteEcho(key: string, echoed: boolean | undefined): void {
    if (echoed === undefined || echoed === echoModels.has(key)) return;
    if (echoed) echoModels.add(key);
    else echoModels.delete(key);
    try {
      writeFileSync(echoFile, JSON.stringify([...echoModels], null, 2));
    } catch (error) {
      console.error(error);
    }
  }

  /** The reply being written in each chat, so Stop can end it, a second one can't start, and the page can watch it arrive. */
  const running = new Map<string, Live>();

  /**
   * Start writing a reply in a chat: after your message (`text`, saved first
   * when there is one), or as a new version of the last reply
   * (`regenerate`). Checks that it can start (throws `ValidationError` if
   * not), then writes in the background: the reply is saved when it's done,
   * whether or not anyone is still watching, and `finished` says how it went.
   */
  function startReply(chatId: string, mode: { regenerate: true } | { regenerate: false; text: string }): Live {
    store.chat(chatId);
    if (running.has(chatId)) throw new ValidationError("A reply is already being written in this chat.");
    let history: Message[] | undefined;
    let last: Message | undefined;
    if (mode.regenerate) {
      const messages = store.messages(chatId);
      last = messages.at(-1);
      if (!last || last.role !== "assistant") throw new ValidationError("There's no reply at the end of the chat to regenerate.");
      // Written from everything before the last reply, then added to it as a new version.
      history = messages.slice(0, -1);
    } else if (mode.text) {
      store.addMessage({ chatId, role: "user", author: "user", content: mode.text });
    }
    const live: Live = { controller: new AbortController(), reply: { reasoning: "", content: "" }, watchers: new Set(), finished: Promise.resolve({}) };
    running.set(chatId, live);
    live.finished = (async () => {
      let outcome: { error?: string } = {};
      try {
        const { sent, ...reply } = await generate(chatId, live, history);
        const saved = last ? store.addSwipe(last.id, reply.content, reply.profileId, reply.model, reply.reasoning) : store.addMessage({ chatId, role: "assistant", author: "narrator", ...reply });
        store.settleTimers(saved, sent);
        foldSoon(chatId);
      } catch (error) {
        if (!(error instanceof ApiError || error instanceof ValidationError || error instanceof CancelledError)) console.error(error);
        outcome = { error: errorMessage(error) };
      } finally {
        running.delete(chatId);
      }
      tell(live, { type: "done", ...chatView(chatId), ...outcome });
      return outcome;
    })();
    return live;
  }

  /**
   * Start an agent turn in a session: checks it can start and saves your
   * message (throws `ValidationError` if not), then runs it in the
   * background, telling watchers each reply as it's written ("more",
   * "reply"), each message once it's saved ("saved", with the session), and
   * "done" at the end. Stop keeps what was done so far.
   */
  function startTurn(sessionId: string, input: { text: string; chatId: string | null; again?: boolean; setup?: () => void; files?: { name: string; content: string }[]; images?: { name: string; data: string }[] }): Live {
    agent.session(sessionId);
    if (agentRunning.has(sessionId)) throw new ValidationError("The agent is still working on your last message.");
    const live: Live = { controller: new AbortController(), reply: { reasoning: "", content: "" }, watchers: new Set(), finished: Promise.resolve({}) };
    const turn = prepareTurn({ store, agent, ws, api, images: agentImages }, { sessionId, ...input, signal: live.controller.signal });
    agentRunning.set(sessionId, live);
    live.finished = (async () => {
      let outcome: { error?: string } = {};
      try {
        await turn.run({
          onUpdate: (next) => update(live, next),
          onSaved: () => {
            live.reply = { reasoning: "", content: "" };
            tell(live, { type: "saved", ...sessionView(sessionId), live: live.reply });
          },
        });
      } catch (error) {
        if (!(error instanceof ApiError || error instanceof ValidationError || error instanceof CancelledError)) console.error(error);
        outcome = { error: errorMessage(error) };
      } finally {
        agentRunning.delete(sessionId);
      }
      tell(live, { type: "done", ...sessionView(sessionId), ...outcome });
      return outcome;
    })();
    return live;
  }

  /**
   * Ask the RP profile for the next reply in a chat, from `history` (default:
   * its messages as they are now), streamed into `live`. Stopped partway, it
   * keeps what was written (if anything was). `sent` is the chat's blocks
   * and their timers as the prompt was built from them.
   */
  async function generate(chatId: string, live: Live, history?: Message[]): Promise<{ content: string; reasoning: string; profileId: string; model: string; sent: { block: PromptBlock; timer: Timer | null }[] }> {
    const settings = store.settings();
    if (!settings.rpProfileId) throw new ValidationError("Pick a connection profile first (Settings → Connections).");
    const profile = store.profile(settings.rpProfileId);
    if (!profile.model) throw new ValidationError(`The profile "${profile.name}" has no model yet.`);
    const sent = store.blocks(chatId, history).map((block) => ({ block, timer: store.timer(block.id) }));
    const prompt = buildPrompt(chatId, history);
    let content: string;
    let reasoning: string;
    let model = profile.model;
    const echoKey = `${profile.provider}:${profile.model}`;
    try {
      const result = await streamChatCompletion(
        api,
        {
          model: profile.model,
          provider: profile.provider,
          messages: prompt.messages,
          temperature: profile.temperature,
          maxTokens: profile.maxTokens,
          topP: profile.topP,
          minP: profile.minP,
          reasoningEffort: profile.reasoningEffort,
          extraParams: profile.extraParams ? (JSON.parse(profile.extraParams) as Json) : undefined,
          signal: live.controller.signal,
          reasoningEchoes: echoModels.has(echoKey),
        },
        (next) => update(live, next),
      );
      noteEcho(echoKey, result.reasoningEchoed);
      content = cleanReply(result.content);
      reasoning = result.reasoning;
      model = result.model;
    } catch (error) {
      // Stopped: keep the words that had arrived, like a reply that ended there.
      if (!(error instanceof CancelledError) || !cleanReply(error.partial.content)) throw error;
      content = cleanReply(error.partial.content);
      reasoning = error.partial.reasoning;
    }
    if (!content) throw new ApiError("The model returned an empty reply.");
    // The prompt was really sent: keep what its macros did to the variables.
    store.saveVars(chatId, prompt.vars);
    store.saveVars("global", prompt.globals);
    return { content, reasoning, profileId: profile.id, model, sent };
  }

  /** Tell everyone watching a reply what's new: the added words, or the whole reply when it changed shape (a `<think>` tag closed). */
  function update(live: Live, next: LiveReply): void {
    const before = live.reply;
    live.reply = next;
    if (next.reasoning.startsWith(before.reasoning) && next.content.startsWith(before.content)) {
      const reasoning = next.reasoning.slice(before.reasoning.length);
      const content = next.content.slice(before.content.length);
      if (reasoning || content) tell(live, { type: "more", reasoning, content });
    } else {
      tell(live, { type: "reply", ...next });
    }
  }

  function tell(live: Live, event: Json): void {
    for (const watcher of live.watchers) watcher(event);
  }

  /**
   * A reply arriving, as server-sent events: "start" (the chat as it is now,
   * and the reply so far), then "more" (words added to the reasoning or the
   * text) or "reply" (the whole reply again), then "done" (the chat with the
   * reply saved, and `error` if it failed). With no reply being written,
   * just "done". Leaving early doesn't stop the reply; Stop does.
   */
  function watch(view: () => Json, live: Live | undefined): Response {
    const encoder = new TextEncoder();
    let stopWatching = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: Json) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            stopWatching();
          }
        };
        if (!live) {
          send({ type: "done", ...view() });
          controller.close();
          return;
        }
        // A comment now and then, so nothing between here and the browser gives up on a quiet model.
        const beat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": still here\n\n"));
          } catch {
            stopWatching();
          }
        }, 15000);
        const watcher = (event: Json) => {
          send(event);
          if (event.type === "done") {
            stopWatching();
            try {
              controller.close();
            } catch {
              // already gone
            }
          }
        };
        stopWatching = () => {
          clearInterval(beat);
          live.watchers.delete(watcher);
        };
        live.watchers.add(watcher);
        send({ type: "start", ...view(), live: live.reply });
      },
      cancel() {
        stopWatching();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
  }

  /** Send a profile one tiny request: does it answer, and how fast. A failure is a result here, not an error. */
  async function testProfile(id: string): Promise<{ ok: boolean; ms: number | null; message: string }> {
    const profile = store.profile(id);
    if (!profile.model) throw new ValidationError("Choose a model for this profile first.");
    const started = Date.now();
    try {
      await createChatCompletion(api, {
        model: profile.model,
        provider: profile.provider,
        messages: [{ role: "user", content: "Reply with the single word: ready" }],
        temperature: profile.temperature,
        // Enough room for a reasoning model to think a little and still answer.
        maxTokens: Math.min(profile.maxTokens, 400),
        reasoningEffort: profile.reasoningEffort,
        allowEmpty: true,
      });
      return { ok: true, ms: Date.now() - started, message: "" };
    } catch (error) {
      if (error instanceof ApiError) return { ok: false, ms: null, message: error.message };
      throw error;
    }
  }

  /** A chat's prompt as it would be sent now, from its blocks (or from `history` in place of its messages). */
  function buildPrompt(chatId: string, history?: Message[]) {
    const blocks = store.blocks(chatId, history);
    const cards = new Map(store.cards().map((c) => [c.id, c]));
    const summaryThrough = store.chat(chatId).summary.through;
    return assemblePrompt({ blocks, cards, messages: history ?? store.messages(chatId), summaryThrough, vars: store.vars(chatId), globals: store.vars("global") });
  }

  // ------------------------------------------------------- the story so far

  /** The summary being written in each chat (one at a time), and the last one's error. */
  const folding = new Map<string, Promise<void>>();
  const foldErrors = new Map<string, string>();
  /** The chats whose job in `folding` is a tightening, not a fold. */
  const tightening = new Set<string>();

  /** Who the summary requests say is who: your persona (null without a card for it) and the cast's characters. */
  function summaryNames(chat: Chat) {
    const cards = chat.cast.map((id) => store.card(id));
    return { userName: cards.find((c) => c.isPersona)?.name ?? null, cast: cards.filter((c) => !c.isPersona && c.isCharacter).map((c) => c.name) };
  }

  /** One summary request, on the RP profile. A text cut off at the token limit is an error: it would lose part of the story. */
  async function writeSummary(messages: ChatMessage[], minTokens: number): Promise<string> {
    const settings = store.settings();
    if (!settings.rpProfileId) throw new ValidationError("Pick a connection profile first (Settings → Connections).");
    const profile = store.profile(settings.rpProfileId);
    if (!profile.model) throw new ValidationError(`The profile "${profile.name}" has no model yet.`);
    const result = await createChatCompletion(api, {
      model: profile.model,
      provider: profile.provider,
      messages,
      // A summary wants to be faithful more than surprising.
      temperature: Math.min(profile.temperature, 0.7),
      maxTokens: Math.max(profile.maxTokens, minTokens),
      topP: profile.topP,
      minP: profile.minP,
      reasoningEffort: profile.reasoningEffort,
      extraParams: profile.extraParams ? (JSON.parse(profile.extraParams) as Json) : undefined,
    });
    if (result.finishReason === "length") throw new ApiError("The model ran out of tokens partway through the summary, so nothing was saved. Try raising Longest reply in Settings → Connections.");
    const text = cleanReply(result.content);
    if (!text) throw new ApiError("The model returned an empty summary.");
    return text;
  }

  /**
   * Rewrite a chat's long "Story so far" shorter. The old text is kept, so
   * it can be undone. Nothing is saved if the note changed meanwhile, or
   * if the rewrite is no shorter or suspiciously short.
   */
  function tighten(chatId: string): Promise<void> {
    if (folding.has(chatId)) throw new ValidationError("The summary is being written. Wait for it to finish, then tighten it.");
    const before = store.summaryNote(chatId).content;
    if (tokensOf(before) < TIGHTEN_OVER) throw new ValidationError("The summary is short enough as it is.");
    tightening.add(chatId);
    const job = (async () => {
      foldErrors.delete(chatId);
      try {
        const after = await writeSummary(tightenMessages({ summary: before, ...summaryNames(store.chat(chatId)) }), 12000);
        const problem = tightenProblem(before, after);
        if (problem) throw new ApiError(problem);
        if (!store.tighten(chatId, before, after)) throw new ValidationError("The note changed while it was being tightened, so your version was kept. Try again.");
      } catch (error) {
        if (!(error instanceof ApiError || error instanceof ValidationError || error instanceof NotFoundError)) console.error(error);
        foldErrors.set(chatId, errorMessage(error));
      } finally {
        folding.delete(chatId);
        tightening.delete(chatId);
      }
    })();
    folding.set(chatId, job);
    return job;
  }

  /**
   * Fold a chat's older messages into its "Story so far" note
   * (src/summary.ts): everything past the messages kept word for word, a
   * chunk per request, each part saved as it arrives. Written by the RP
   * profile. A part whose messages changed meanwhile (rewound, edited) is
   * dropped, and folding stops there. Errors are kept for the scene menu.
   */
  function fold(chatId: string): Promise<void> {
    const already = folding.get(chatId);
    if (already) return already;
    const job = (async () => {
      foldErrors.delete(chatId);
      try {
        for (let round = 0; round < 50; round++) {
          const chat = store.chat(chatId);
          const batch = nextFold(chat, store.messages(chatId));
          if (!batch.length) return;
          const { userName, cast } = summaryNames(chat);
          const part = await writeSummary(foldMessages({ summary: store.summaryNote(chatId).content, batch, userName, cast }), 2000);
          if (!store.foldIn(chatId, chat.summary.through, batch, part)) return;
        }
      } catch (error) {
        if (!(error instanceof ApiError || error instanceof ValidationError || error instanceof NotFoundError)) console.error(error);
        foldErrors.set(chatId, errorMessage(error));
      } finally {
        folding.delete(chatId);
      }
    })();
    folding.set(chatId, job);
    return job;
  }

  /** After a reply: fold on its own, when the chat does and enough messages are waiting. */
  function foldSoon(chatId: string): void {
    const chat = store.chat(chatId);
    if (!chat.summary.auto || folding.has(chatId)) return;
    if (foldStatus(chat, store.messages(chatId)).waiting >= FOLD_BATCH) void fold(chatId);
  }

  /** How the summary stands, for the scene menu and the chat. */
  function summaryView(chatId: string) {
    const note = store.summaryNote(chatId);
    const tokens = tokensOf(note.content);
    const t = store.tightened(chatId);
    return {
      ...foldStatus(store.chat(chatId), store.messages(chatId)),
      batch: FOLD_BATCH,
      noteId: note.id,
      sent: note.enabled && Boolean(note.content.trim()),
      folding: folding.has(chatId),
      tightening: tightening.has(chatId),
      error: foldErrors.get(chatId) ?? "",
      tokens,
      /** Long enough to offer tightening. */
      long: tokens >= TIGHTEN_OVER,
      /** The tightening that can be undone: whether the note was edited since, and the names it left out. */
      tightened: t && { edited: t.edited, lost: t.lost },
    };
  }

  function editView(e: AgentEdit) {
    const path = e.target.startsWith("file:") ? ws.displayFilePath(e.target.slice(5)) : e.path;
    return { ...e, path, diff: compactDiff(diff(e.before ?? "", e.after ?? "")) };
  }

  /** A turn's answer: streamed with ?stream=1 (see `watch`), else once it's done. */
  async function turnAnswer(id: string, live: Live, url: URL): Promise<Response> {
    if (url.searchParams.get("stream") === "1") return watch(() => sessionView(id), live);
    const outcome = await live.finished;
    return json({ ...sessionView(id), ...outcome });
  }

  function notBusy(sessionId: string): void {
    if (agentRunning.has(sessionId)) throw new ValidationError("The agent is still working. Stop it first.");
  }

  function sessionView(id: string) {
    return { session: agent.session(id), messages: agent.messages(id), edits: agent.edits({ sessionId: id }).map(editView), busy: agentRunning.has(id) } as Json;
  }

  function filesView() {
    return agent.files().map((f) => ({ path: f.path, display: ws.displayFilePath(f.path), size: f.content.length, updatedAt: f.updatedAt }));
  }

  function chatView(chatId: string) {
    const messages = store.messages(chatId);
    // The last reply's other versions are the ones flipped through: their reasoning comes along, so a flip shows it at once.
    const last = messages.at(-1);
    if (last && last.swipes.length > 1) last.reasonings = store.reasonings(last.id);
    return { chat: store.chat(chatId), messages, busy: running.has(chatId), summary: summaryView(chatId) };
  }

  /** A reply's answer to a plain (not streamed) request: the chat once the reply is saved, or with the error. */
  async function settled(chatId: string, live: Live): Promise<Response> {
    const outcome = await live.finished;
    return json({ ...chatView(chatId), ...outcome });
  }

  async function route(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const method = request.method;
    const body = async (): Promise<Json> => {
      try {
        const parsed = (await request.json()) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
        return parsed as Json;
      } catch {
        throw new ValidationError("The request wasn't valid JSON.");
      }
    };
    const m = (pattern: string) => {
      const re = new RegExp(`^${pattern.replace(/:\w+/g, "([^/]+)")}$`);
      return re.exec(path)?.slice(1);
    };
    let p: string[] | undefined;

    if (path === "/api/state" && method === "GET") {
      const pv = providers.views();
      return json({ settings: store.settings(), profiles: store.profiles(), cards: store.cards(), chats: store.chats(), vertexReady: pv.vertex.set, apiKeySet: pv.nanogpt.set, providers: pv, regions: VERTEX_REGIONS, macros: KNOWN_MACROS, photos: store.photos() });
    }

    // Background photos: the image itself as the body, its name, tint and framing in the query.
    if (path === "/api/photos" && method === "POST") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > MAX_PHOTO_BYTES) throw new ValidationError("That photo is over 15 MB. Try a smaller one.");
      const ext = imageType(bytes);
      if (!ext) throw new ValidationError("That isn't a JPEG, PNG or WebP image.");
      const q = url.searchParams;
      const photo = store.addPhoto({ name: q.get("name"), ext, tint: q.get("tint"), position: q.get("position") });
      await Bun.write(join(photoDir, `${photo.id}.${ext}`), bytes);
      return json(photo);
    }
    if ((p = m("/api/photos/:id")) && method === "DELETE") {
      const { ext } = store.deletePhoto(p[0]!);
      rmSync(join(photoDir, `${p[0]}.${ext}`), { force: true });
      return json({ ok: true, settings: store.settings() });
    }
    // Logged-in devices, for Settings → Login. Only reachable once logged in (or with no password).
    if (path === "/api/login/devices" && method === "GET") return json({ enabled: login.enabled(), devices: login.list(tokenOf(request)) });
    if (path === "/api/login/others" && method === "POST") {
      const count = login.logOutOthers(tokenOf(request));
      return json({ loggedOut: count, devices: login.list(tokenOf(request)) });
    }
    if (path === "/api/login/everywhere" && method === "POST") {
      login.logOutEverywhere();
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Set-Cookie": cookieFor(null, overHttps(request)) } });
    }
    if (path === "/api/settings" && method === "PATCH") {
      const before = store.settings().mainPrompt;
      const after = store.updateSettings(await body());
      history.mainPrompt(before, after.mainPrompt);
      return json(after);
    }

    // Connections
    if (path === "/api/profiles" && method === "POST") return json(store.createProfile(await body()));
    if ((p = m("/api/profiles/:id"))) {
      if (method === "PATCH") return json(store.updateProfile(p[0]!, await body()));
      if (method === "DELETE") return (store.deleteProfile(p[0]!), json({ ok: true }));
    }
    // Providers: the nanoGPT key, Vertex AI's project, region and key file, and a test of each.
    if (path === "/api/providers" && method === "GET") return json(providers.views());
    if ((p = m("/api/providers/:id"))) {
      const id = providerId(p[0]!);
      if (method === "PUT") {
        const b = await body();
        if (id === "nanogpt") providers.setNanogptKey(b.key);
        else providers.setVertex(b);
        return json(providers.views());
      }
      if (method === "DELETE") return (providers.clear(id), json(providers.views()));
    }
    if ((p = m("/api/providers/:id/test")) && method === "POST") {
      const id = providerId(p[0]!);
      const settings = store.settings();
      const using = store.profiles().filter((x) => x.provider === id && x.model);
      // Test with the profile that writes replies or runs the agent if it's on this provider, else any with a model.
      const profile = using.find((x) => x.id === settings.rpProfileId) ?? using.find((x) => x.id === settings.agentProfileId) ?? using[0];
      if (!profile) throw new ValidationError(`No profile uses ${id === "vertex" ? "Vertex AI" : "nanoGPT"} with a model yet, so there's nothing to test it with. Make one, then test again.`);
      const result = await testProfile(profile.id);
      return json({ ...result, providers: providers.views() });
    }
    if ((p = m("/api/profiles/:id/test")) && method === "POST") return json({ ...(await testProfile(p[0]!)), providers: providers.views() });
    if (path === "/api/models" && method === "GET") {
      const provider = (url.searchParams.get("provider") ?? "nanogpt") as ProviderId;
      return json(await listModels(api, provider === "vertex" ? "vertex" : "nanogpt"));
    }

    // Cards
    if (path === "/api/cards" && method === "POST") return json(store.createCard(await body()));
    if (path === "/api/cards/import" && method === "POST") {
      const b = await body();
      if (typeof b.text !== "string") throw new ValidationError("Paste the cards' markdown to import.");
      const parsed = parseCards(b.text);
      if (b.dryRun === true) return json({ cards: parsed });
      return json({ cards: store.importCards(parsed) });
    }
    if ((p = m("/api/cards/:id"))) {
      if (method === "PATCH") {
        const before = store.card(p[0]!);
        const after = store.updateCard(p[0]!, await body());
        history.card(before, after);
        return json(after);
      }
      if (method === "DELETE") return (store.deleteCard(p[0]!), json({ ok: true }));
    }

    // Chats
    if (path === "/api/chats" && method === "POST") return json(store.createChat(await body()));
    if ((p = m("/api/chats/:id"))) {
      if (method === "GET") return json(chatView(p[0]!));
      if (method === "PATCH") {
        const before = store.chat(p[0]!);
        const after = store.updateChat(p[0]!, await body());
        history.cast(before, after, cardName);
        return json(after);
      }
      if (method === "DELETE") return (store.deleteChat(p[0]!), json({ ok: true }));
    }
    if ((p = m("/api/chats/:id/preview")) && method === "GET") {
      return json(buildPrompt(p[0]!));
    }
    // The prompts page: a chat's blocks.
    if ((p = m("/api/chats/:id/blocks"))) {
      if (method === "GET") return json(store.blocks(p[0]!));
      if (method === "POST") {
        const b = await body();
        // A nudge: a ready-made block (src/nudges.ts).
        if (b.preset !== undefined) {
          const preset = typeof b.preset === "string" ? NUDGES[b.preset] : undefined;
          if (!preset) throw new ValidationError(`There's no nudge called ${String(b.preset)}.`);
          const made = store.createBlock(p[0]!, { ...preset, nudge: true });
          history.block(null, made, cardName);
          return json(made);
        }
        const made = store.createBlock(p[0]!, b);
        history.block(null, made, cardName);
        return json(made);
      }
      if (method === "PUT") {
        const before = store.blocks(p[0]!);
        const after = store.orderBlocks(p[0]!, (await body()).ids);
        history.order(p[0]!, before, after, cardName);
        return json(after);
      }
    }
    if ((p = m("/api/blocks/:id"))) {
      if (method === "PATCH") {
        const before = store.block(p[0]!);
        const after = store.updateBlock(p[0]!, await body());
        history.block(before, after, cardName);
        return json(after);
      }
      if (method === "DELETE") {
        const before = store.block(p[0]!);
        store.deleteBlock(p[0]!);
        history.block(before, null, cardName);
        return json({ ok: true });
      }
    }
    // Search: the messages that hold these exact words (src/search.ts). A POST, so the words stay out of address logs.
    if (path === "/api/search" && method === "POST") return json(store.search(await body()));
    // Bookmarked memories (src/memories.ts): passages a character holds, sent through "What comes to mind".
    if ((p = m("/api/chats/:id/memories"))) {
      if (method === "GET") return json(store.memories(p[0]!));
      if (method === "POST") return json(store.addMemory(p[0]!, await body()));
    }
    if ((p = m("/api/memories/:id"))) {
      if (method === "PATCH") return json(store.updateMemory(p[0]!, await body()));
      if (method === "DELETE") return (store.deleteMemory(p[0]!), json({ ok: true }));
    }
    // Lore notes (src/lore.ts): facts that wake when their name or a cue word comes up.
    if ((p = m("/api/chats/:id/lore"))) {
      if (method === "GET") return json(store.loreView(p[0]!));
      if (method === "POST") {
        const made = store.addLore(p[0]!, await body());
        history.lore(null, made, cardName);
        return json(store.loreView(made.chatId).find((n) => n.id === made.id));
      }
    }
    if ((p = m("/api/lore/:id"))) {
      const before = store.loreNote(p[0]!);
      if (method === "PATCH") {
        const after = store.updateLore(before.id, await body());
        history.lore(before, after, cardName);
        return json(store.loreView(after.chatId).find((n) => n.id === after.id));
      }
      if (method === "DELETE") {
        store.deleteLore(before.id);
        history.lore(before, null, cardName);
        return json({ ok: true });
      }
    }
    // The story export: this chat's whole story (it and its branches) as one JSON file (src/export.ts).
    if ((p = m("/api/chats/:id/export")) && method === "GET") {
      const chat = store.chat(p[0]!);
      const body = JSON.stringify(exportStory(store, agent, chat.id), null, 1);
      return new Response(body, {
        headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="${exportFileName(chat)}"`, "Cache-Control": "no-store" },
      });
    }
    // Send: save your message (if any), then write the reply. With ?stream=1 the reply
    // arrives as it's written (see `watch`); without, the answer waits for it.
    if ((p = m("/api/chats/:id/send")) && method === "POST") {
      const chatId = p[0]!;
      const b = await body();
      const live = startReply(chatId, { regenerate: false, text: typeof b.content === "string" ? b.content.trim() : "" });
      return url.searchParams.get("stream") === "1" ? watch(() => chatView(chatId), live) : settled(chatId, live);
    }
    // Regenerate: a new version of the last reply, written from everything before it.
    if ((p = m("/api/chats/:id/regenerate")) && method === "POST") {
      const chatId = p[0]!;
      const live = startReply(chatId, { regenerate: true });
      return url.searchParams.get("stream") === "1" ? watch(() => chatView(chatId), live) : settled(chatId, live);
    }
    // Watch the reply being written (after the page was reloaded, or the phone slept).
    if ((p = m("/api/chats/:id/live")) && method === "GET") {
      const chatId = p[0]!;
      store.chat(chatId);
      return watch(() => chatView(chatId), running.get(chatId));
    }
    // Branch: a new chat with this one's story up to a message (and its cast, notes and blocks).
    if ((p = m("/api/chats/:id/branch")) && method === "POST") {
      const chatId = p[0]!;
      const b = await body();
      const chat = store.branchChat(chatId, b.messageId, b.name);
      // The chat's own agent folder (its notebook and personality) comes along too.
      for (const f of agent.files()) {
        const prefix = `chats/${chatId}/`;
        if (f.path.startsWith(prefix)) agent.writeFile(`chats/${chat.id}/${f.path.slice(prefix.length)}`, f.content);
      }
      // Lore written after that message came along held back: say which.
      const held = new Set(store.loreNotes(chatId).filter((n) => n.parked).map((n) => n.name));
      return json({ ...chatView(chat.id), loreParked: store.loreNotes(chat.id).filter((n) => n.parked && !held.has(n.name)).map((n) => n.name) });
    }
    // Rewind: keep the chat up to this message, and let everything after it go.
    if ((p = m("/api/chats/:id/rewind")) && method === "POST") {
      const chatId = p[0]!;
      const b = await body();
      store.chat(chatId);
      if (running.has(chatId)) throw new ValidationError("A reply is still being written. Stop it first, then rewind.");
      const outcome = store.rewindChat(chatId, b.messageId);
      return json({ ...chatView(chatId), ...outcome });
    }
    // The story so far: how it stands, fold now, the folded messages are fine as they are, tighten it, undo that, start over.
    if ((p = m("/api/chats/:id/summary")) && method === "GET") return json(summaryView(p[0]!));
    if ((p = m("/api/chats/:id/summary/fold")) && method === "POST") {
      await fold(p[0]!);
      return json({ ...summaryView(p[0]!), note: store.summaryNote(p[0]!) });
    }
    if ((p = m("/api/chats/:id/summary/checked")) && method === "POST") {
      store.summaryChecked(p[0]!);
      return json({ ...summaryView(p[0]!), note: store.summaryNote(p[0]!) });
    }
    if ((p = m("/api/chats/:id/summary/tighten")) && method === "POST") {
      await tighten(p[0]!);
      return json({ ...summaryView(p[0]!), note: store.summaryNote(p[0]!) });
    }
    if ((p = m("/api/chats/:id/summary/untighten")) && method === "POST") {
      if (folding.has(p[0]!)) throw new ValidationError("The summary is being written. Wait for it to finish, then undo.");
      store.untighten(p[0]!);
      return json({ ...summaryView(p[0]!), note: store.summaryNote(p[0]!) });
    }
    if ((p = m("/api/chats/:id/summary/reset")) && method === "POST") {
      if (folding.has(p[0]!)) throw new ValidationError("The summary is being written. Wait for it to finish, then start over.");
      store.resetSummary(p[0]!);
      return json({ ...summaryView(p[0]!), note: store.summaryNote(p[0]!) });
    }
    if ((p = m("/api/chats/:id/stop")) && method === "POST") {
      running.get(p[0]!)?.controller.abort();
      return json({ ok: true });
    }

    // The agent: its sessions, messages, tools, files and reversible change log.
    if (path === "/api/agent" && method === "GET") return json({ sessions: agent.sessions(), files: filesView() });
    if (path === "/api/agent/sessions" && method === "POST") return json(agent.createSession(await body()));
    if ((p = m("/api/agent/sessions/:id"))) {
      if (method === "GET") return json(sessionView(p[0]!));
      if (method === "PATCH") return json(agent.updateSession(p[0]!, await body()));
      if (method === "DELETE") return (agent.deleteSession(p[0]!), json({ ok: true }));
    }
    // Send to the agent: your message is saved, then the turn runs in the background.
    // With ?stream=1 it arrives as it's written (see `watch`); without, the answer waits for it.
    if ((p = m("/api/agent/sessions/:id/send")) && method === "POST") {
      const id = p[0]!;
      const b = await body();
      const live = startTurn(id, { text: typeof b.content === "string" ? b.content : "", chatId: typeof b.chatId === "string" ? b.chatId : null, files: Array.isArray(b.files) ? b.files : [], images: Array.isArray(b.images) ? b.images : [] });
      return turnAnswer(id, live, url);
    }
    // Reroll: the last answer's changes are taken back and set aside, and it's written again.
    if ((p = m("/api/agent/sessions/:id/reroll")) && method === "POST") {
      const id = p[0]!;
      const b = await body();
      const live = startTurn(id, { text: "", chatId: typeof b.chatId === "string" ? b.chatId : null, again: true, setup: () => setAsideLastAnswer({ agent, ws }, id, b.force === true) });
      return turnAnswer(id, live, url);
    }
    // Show another version of the last answer, with its changes back in place.
    if ((p = m("/api/agent/sessions/:id/version")) && method === "POST") {
      const id = p[0]!;
      const b = await body();
      notBusy(id);
      switchVersion({ agent, ws }, id, Number(b.index), b.force === true);
      return json(sessionView(id));
    }
    if ((p = m("/api/agent/messages/:id"))) {
      const message = agent.message(p[0]!);
      if (method === "PATCH") {
        notBusy(message.sessionId);
        editText({ agent, ws }, message.id, (await body()).content);
        return json(sessionView(message.sessionId));
      }
    }
    // Rewind: everything after a message goes, and what the agent did after it is undone.
    if ((p = m("/api/agent/messages/:id/rewind"))) {
      const message = agent.message(p[0]!);
      if (method === "GET") return json({ changes: rewindCount({ agent, ws }, message.id) });
      if (method === "POST") {
        notBusy(message.sessionId);
        rewind({ agent, ws }, message.id, (await body()).force === true);
        return json(sessionView(message.sessionId));
      }
    }
    // Your message, edited and answered again: everything after it is rewound first.
    if ((p = m("/api/agent/messages/:id/resend")) && method === "POST") {
      const message = agent.message(p[0]!);
      if (message.role !== "user") throw new ValidationError("Only your own messages can be sent again.");
      const b = await body();
      const content = typeof b.content === "string" ? b.content : message.content;
      const live = startTurn(message.sessionId, {
        text: "",
        chatId: typeof b.chatId === "string" ? b.chatId : null,
        again: true,
        setup: () =>
          agent.db.transaction(() => {
            rewind({ agent, ws }, message.id, b.force === true);
            editText({ agent, ws }, message.id, content);
          })(),
      });
      return turnAnswer(message.sessionId, live, url);
    }
    // Branch: a new session with the conversation up to a message.
    if ((p = m("/api/agent/messages/:id/branch")) && method === "POST") {
      const copy = branch({ agent, ws }, p[0]!);
      return json(sessionView(copy.id));
    }
    // Watch the turn being run (after the page was reloaded, or the phone slept).
    if ((p = m("/api/agent/sessions/:id/live")) && method === "GET") {
      const id = p[0]!;
      agent.session(id);
      return watch(() => sessionView(id), agentRunning.get(id));
    }
    if ((p = m("/api/agent/sessions/:id/stop")) && method === "POST") {
      agentRunning.get(p[0]!)?.controller.abort();
      return json({ ok: true });
    }
    if (path === "/api/agent/edits" && method === "GET") return json(agent.edits({ limit: Number(url.searchParams.get("limit")) || 200 }).map(editView));
    if ((p = m("/api/agent/edits/:id/revert")) && method === "POST") return json(editView(ws.revert(p[0]!, (await body()).force === true)));
    if ((p = m("/api/agent/turns/:id/revert")) && method === "POST") return json(ws.revertTurn(p[0]!, (await body()).force === true).map(editView));
    if (path === "/api/agent/files") {
      if (method === "GET") {
        const filePath = url.searchParams.get("path");
        if (!filePath) return json(filesView());
        const file = agent.file(filePath);
        if (!file) throw new NotFoundError("file");
        return json({ ...file, display: ws.displayFilePath(file.path) });
      }
      if (method === "PUT") {
        const b = await body();
        const file = agent.writeFile(b.path, b.content);
        return json({ ...file, display: ws.displayFilePath(file.path) });
      }
      if (method === "DELETE") return (agent.deleteFile(url.searchParams.get("path") ?? ""), json({ ok: true }));
    }

    // Messages
    if ((p = m("/api/messages/:id"))) {
      if (method === "PATCH") {
        const b = await body();
        if (b.swipeIndex !== undefined) return json(store.showSwipe(p[0]!, b.swipeIndex));
        return json(store.editMessage(p[0]!, b.content));
      }
      if (method === "DELETE") return (store.deleteMessage(p[0]!), json({ ok: true }));
    }

    throw new NotFoundError("page");
  }

  /**
   * The login (src/login.ts, lifted from Amaedori): its page and API, and,
   * once a password is set, "log in first" for everything else. `null` lets
   * the request through. Redirects are relative, so the app also works
   * under a path like yourdomain/rp.
   */
  async function loginGate(request: Request, url: URL): Promise<Response | null> {
    const path = url.pathname;
    const secure = overHttps(request);
    const redirect = (to: string) => new Response(null, { status: 303, headers: { Location: to } });
    if (path === "/login" && request.method === "GET") {
      if (!login.enabled() || login.check(tokenOf(request))) return redirect("./");
      return new Response(Bun.file(join(config.publicDir, "login.html")), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (path === "/api/login") {
      if (request.method === "GET") return json({ enabled: login.enabled(), loggedIn: login.check(tokenOf(request)) });
      if (request.method === "DELETE") {
        login.logOut(tokenOf(request));
        return new Response(null, { status: 204, headers: { "Set-Cookie": cookieFor(null, secure) } });
      }
      if (request.method === "POST") {
        if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return json({ error: "Send the password as JSON." }, 415);
        const origin = request.headers.get("origin");
        if (origin && URL.parse(origin)?.host !== (request.headers.get("host") ?? url.host)) return json({ error: "Log in from Anoesia's own page." }, 403);
        let password = "";
        try {
          password = String(((await request.json()) as { password?: unknown }).password ?? "");
        } catch {
          return json({ error: "Send the password as JSON." }, 400);
        }
        const result = await login.logIn(password, addressOf(request), request.headers.get("user-agent") ?? "");
        if (!result.ok) return json({ error: result.error }, result.status);
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Set-Cookie": cookieFor(result.token, secure) } });
      }
    }
    // On a server, no password means nobody gets in, rather than everybody.
    if (config.hosted && !login.enabled()) {
      return new Response("Anoesia has no password yet. On the server, run: bun run set-password", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (!login.enabled() || isPublicPath(path) || login.check(tokenOf(request))) return null;
    const page = request.method === "GET" && !path.startsWith("/api/") && (request.headers.get("accept") ?? "").includes("text/html");
    if (page) return redirect("login");
    return json({ error: "Log in first.", login: true }, 401);
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!allowedHost(url.hostname, config)) return new Response("This address isn't allowed. Add it to ALLOWED_HOSTS in .env.", { status: 403 });
    try {
      const gate = await loginGate(request, url);
      if (gate) return gate;
      if (url.pathname.startsWith("/api/")) return await route(request, url);
      const sent = /^\/media\/agent\/([\w-]+)\.(jpg|png|webp)$/.exec(url.pathname);
      if (sent) {
        const file = Bun.file(join(agentImageDir, `${sent[1]}.${sent[2]}`));
        if (!(await file.exists())) throw new NotFoundError("picture");
        return new Response(file, { headers: { "Content-Type": PHOTO_TYPES[sent[2]!]!, "Cache-Control": "private, max-age=31536000, immutable" } });
      }
      const media = /^\/media\/([\w-]+)\.(jpg|png|webp)$/.exec(url.pathname);
      if (media) {
        const file = Bun.file(join(photoDir, `${media[1]}.${media[2]}`));
        if (!(await file.exists())) throw new NotFoundError("photo");
        return new Response(file, { headers: { "Content-Type": PHOTO_TYPES[media[2]!]!, "Cache-Control": "private, max-age=31536000, immutable" } });
      }
      return await staticFile(config.publicDir, url.pathname);
    } catch (error) {
      const status = error instanceof NotFoundError ? 404 : error instanceof ConflictError ? 409 : error instanceof ValidationError ? 400 : error instanceof ApiError ? 502 : 500;
      if (status === 500) console.error(error);
      return json({ error: errorMessage(error) }, status);
    }
  }

  return { fetch, store, agent, close: () => db.close() };
}

/** A reply being written: its stop switch, what it has written so far, who's watching, and how it ended. */
interface Live {
  controller: AbortController;
  reply: LiveReply;
  watchers: Set<(event: Json) => void>;
  finished: Promise<{ error?: string }>;
}

function readEchoModels(file: string): string[] {
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

function providerId(raw: string): ProviderId {
  if (raw !== "nanogpt" && raw !== "vertex") throw new NotFoundError("provider");
  return raw;
}

function errorMessage(error: unknown): string {
  if (error instanceof CancelledError) return "Stopped.";
  if (error instanceof NotFoundError || error instanceof ConflictError || error instanceof ValidationError || error instanceof ApiError) return error.message;
  return "Something went wrong on the server. The details are in the server's log.";
}

const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

/** A photo's type from its first bytes, not from what the browser says it is. */
function imageType(b: Uint8Array): "jpg" | "png" | "webp" | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "webp";
  return null;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

/**
 * Only localhost, IP addresses and ALLOWED_HOSTS may open the app, so a web
 * page elsewhere can't reach it through a made-up name (DNS rebinding).
 */
function allowedHost(hostname: string, config: Config): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return true;
  return config.allowedHosts.includes(host);
}

async function staticFile(publicDir: string, pathname: string): Promise<Response> {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  const full = normalize(join(publicDir, rel));
  if (!full.startsWith(publicDir)) throw new NotFoundError("page");
  const file = Bun.file(full);
  if (!(await file.exists())) throw new NotFoundError("page");
  return new Response(file, { headers: { "Cache-Control": "no-cache" } });
}

// Started directly (`bun start`): serve.
if (import.meta.main) {
  const config = loadConfig();
  const app = createApp(config);
  const server = Bun.serve({ hostname: config.host, port: config.port, fetch: app.fetch, idleTimeout: 0 });
  console.log(`Anoesia is running at http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${server.port}`);
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(config.host);
  if (!loopback && !Bun.file(join(config.dataDir, "login.json")).size) {
    console.warn(`Warning: listening on ${config.host} with no password. Anyone who can reach it can open your chats. Set one with \`bun run set-password\`.`);
  }
  if (!config.apiKey) console.log("No NANOGPT_API_KEY in .env: add a key in Settings → Connections if you haven't.");
  // A line in the server's log every 10 minutes with how much memory it holds, so if the
  // server ever runs short, `journalctl -u anoesia | grep Memory` shows whether this app grew.
  const mb = (n: number) => Math.round(n / 1048576);
  setInterval(() => {
    const m = process.memoryUsage();
    console.log(`Memory: ${mb(m.rss)} MB in use (${mb(m.heapUsed)} MB of JavaScript)`);
  }, 10 * 60 * 1000).unref();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      app.close();
      process.exit(0);
    });
  }
}
