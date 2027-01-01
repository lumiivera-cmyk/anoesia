/**
 * The open chat: its header and cast, the messages, the composer, message
 * actions, and chat settings (name, cast, delete).
 */

import {
  $,
  api,
  attempt,
  cardById,
  escapeHtml,
  fitText,
  formatText,
  gem,
  go,
  isPhone,
  isTouch,
  loadState,
  personaOf,
  enterHint,
  sendsOnEnter,
  shortModel,
  shortName,
  showError,
  state,
  timeLabel,
} from "./core.js";
import { icon } from "./icons.js";
import { openBookmark } from "./memories.js";
import { closeOverlay, confirmDialog, openOverlay } from "./overlay.js";
import { isOffstage, openScene, stageLine, toggleStage } from "./scene.js";
import { mark, scrollToMessage } from "./search.js";
import { renderSide } from "./side.js";
import { syncGlass } from "./glasslook.js";

// ------------------------------------------------------------------ opening

export async function openChat(id) {
  state.chatId = id;
  state.replyError = null;
  try {
    localStorage.setItem("anoesia.chat", id ?? "");
  } catch {
    // private mode: fine
  }
  if (!id) {
    state.chat = null;
    state.messages = [];
    document.dispatchEvent(new CustomEvent("anoesia:chat-opened"));
    return;
  }
  const view = await attempt(() => api("GET", `/api/chats/${id}`));
  if (view) {
    applyView(view, false);
    // A reply is being written (the page was reloaded, or you came back to this chat): watch it arrive.
    if (view.busy) watchLive();
  } else {
    state.chatId = null;
    state.chat = null;
    state.messages = [];
  }
  // The open chat's own agent follows the chat (js/agent.js).
  document.dispatchEvent(new CustomEvent("anoesia:chat-opened"));
}

function applyView(view, draw = true) {
  state.chat = view.chat;
  state.messages = view.messages;
  state.summary = view.summary ?? null;
  state.busy = view.busy;
  if (!view.busy) state.live = null;
  if (view.error) state.replyError = view.error;
  const i = state.chats.findIndex((c) => c.id === view.chat.id);
  if (i >= 0) state.chats[i] = view.chat;
  if (draw) renderChat();
}

/** Show the chat page (called by the router). */
export function showChatView() {
  $("enter-hint").textContent = enterHint();
  const jump = state.jump;
  state.jump = null;
  renderChat(!jump);
  if (jump) scrollToMessage(jump);
}

export async function newChat() {
  // A new chat starts with the cast of the chat you're in, if any.
  const cast = state.chat?.cast ?? [];
  const chat = await attempt(() => api("POST", "/api/chats", { name: "New chat", cast }));
  if (!chat) return;
  await loadState();
  await openChat(chat.id);
  go(`#/chat/${chat.id}`);
  openChatSettings();
}

// ------------------------------------------------------------------- header

export function renderChat(scrollToEnd = false) {
  const chat = state.chat;
  const persona = personaOf(chat);
  const cast = (chat?.cast ?? []).map(cardById).filter(Boolean);
  const count = state.messages.length;
  $("chat-name").textContent = chat ? chat.name : "Anoesia";
  $("chat-meta").textContent = chat ? `narrator · ${count} message${count === 1 ? "" : "s"}` : "";
  // Each chip is its card's onstage switch: one tap moves them on or off stage.
  $("cast-chips").innerHTML = cast
    .map((c) => {
      const off = isOffstage(c.id);
      return `<li><button type="button" class="${c.isPersona ? "sunk" : "raised"} press chip${off ? " is-offstage" : ""}" data-chip="${c.id}" aria-pressed="${!off}" title="${escapeHtml(c.name)}: ${stageLine(c.id)}. Tap to move ${off ? "onstage" : "offstage"}">${gem(c, 26)}${escapeHtml(c.name)}${c.isPersona ? ' <span class="chip-you">· you</span>' : ""}${off ? ' <span class="chip-you">· off</span>' : ""}</button></li>`;
    })
    .join("");
  const others = cast.filter((c) => !c.isPersona);
  const onNames = others.filter((c) => !isOffstage(c.id)).map(shortName);
  const offCount = others.length - onNames.length;
  const castLine = others.length ? `${onNames.join(", ") || "nobody onstage"}${offCount ? ` · ${offCount} off` : ""}` : "no cast yet";
  $("phone-title").innerHTML = `<span class="pt-name">${escapeHtml(chat ? chat.name : "Anoesia")}</span>
    <span class="pt-line">${others.length ? `<span class="pt-gems">${others.map((c) => gem(c, 12, { label: false, extraClass: isOffstage(c.id) ? "is-offstage" : "" })).join("")}</span>` : ""}<span class="meta">${escapeHtml(chat ? castLine : "")}</span></span>`;
  $("phone-title").setAttribute("aria-label", `${chat ? `${chat.name} ${castLine}` : "Anoesia"}: chat settings`);
  for (const id of ["go-preview", "go-prompts", "open-chat-settings", "phone-title", "open-scene"]) {
    const el = $(id);
    if (chat) el.removeAttribute("aria-disabled");
    else el.setAttribute("aria-disabled", "true");
  }
  const who = persona ? `Write as ${persona.name}` : "Write your turn";
  $("composer-label").textContent = who;
  $("composer-input").placeholder = `${who}…`;
  $("composer-input").disabled = !chat;
  $("send").hidden = state.busy;
  $("stop").hidden = !state.busy;
  $("send").disabled = !chat;
  $("continue").disabled = !chat || state.busy;
  $("reply-error").hidden = !state.replyError;
  $("reply-error").querySelector("[data-text]").textContent = state.replyError ?? "";
  renderMessages(scrollToEnd);
}

// ----------------------------------------------------------------- messages

/**
 * Only a stretch of the chat is on the page: the latest messages, and more as
 * you scroll towards either end of it. A long story with every message drawn
 * made each menu, page change and version flip wait for all of them.
 * `from` and `to` are places in state.messages; `was` is how many there were.
 */
const shown = { chat: null, from: 0, to: 0, was: 0 };
/** How many messages to start with, to add at a time, and to keep at most. */
const TAIL = 30;
const MORE = 30;
const MOST = 120;
/** What each element in the list was drawn from, so a redraw touches only what changed. */
const drawnFrom = new WeakMap();

/** Draw the messages. What's being edited goes back to how it reads. */
function renderMessages(scrollToEnd) {
  const box = $("messages");
  const scroller = $("messages-scroll");
  const n = state.messages.length;
  const atEnd = shown.to >= shown.was && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  if (shown.chat !== state.chatId) box.replaceChildren();
  if (scrollToEnd || shown.chat !== state.chatId) {
    shown.from = Math.max(0, n - TAIL);
    shown.to = n;
  } else {
    // New messages join the page when its latest ones are on it.
    if (shown.to >= shown.was) shown.to = n;
    shown.to = Math.min(shown.to, n);
    shown.from = Math.max(0, Math.min(shown.from, shown.to - TAIL));
  }
  shown.chat = state.chatId;
  shown.was = n;
  drawMessages();
  if (scrollToEnd || atEnd) scroller.scrollTop = scroller.scrollHeight;
  syncGlass();
  fillMessages();
}

/** Bring the list in line with `shown`, keeping every element whose words didn't change. */
function drawMessages({ keepEdits = false } = {}) {
  const box = $("messages");
  const old = new Map([...box.children].map((el) => [el.dataset.key, el]));
  const focused = document.activeElement?.closest?.("#messages > .msg");
  const act = focused && [...focused.querySelectorAll("[data-act]")].indexOf(document.activeElement);
  const wanted = wantedHtml();
  const keys = new Set(wanted.map(([key]) => key));
  let changed = false;
  for (const [key, el] of old) {
    if (keys.has(key)) continue;
    el.remove();
    changed = true;
  }
  let at = box.firstElementChild;
  for (const [key, html] of wanted) {
    const el = old.get(key);
    const editing = el?.classList.contains("editing");
    if (el && (editing ? keepEdits : drawnFrom.get(el) === html)) {
      if (el === at) at = at.nextElementSibling;
      else box.insertBefore(el, at);
      continue;
    }
    const holder = document.createElement("template");
    holder.innerHTML = html;
    const fresh = holder.content.firstElementChild;
    fresh.dataset.key = key;
    drawnFrom.set(fresh, html);
    if (el) {
      if (el === at) at = at.nextElementSibling;
      el.replaceWith(fresh);
      if (fresh.nextElementSibling !== at) box.insertBefore(fresh, at);
      // The button you pressed was redrawn: stay on it.
      if (el === focused && act >= 0) fresh.querySelectorAll("[data-act]")[act]?.focus({ preventScroll: true });
    } else box.insertBefore(fresh, at);
    changed = true;
  }
  if (state.busy && shown.to >= state.messages.length) drawLive();
  if (changed) mark();
}

/** What the list should hold, in order: [key, html] for each element. */
function wantedHtml() {
  if (!state.chat) {
    return [
      [
        "empty",
        state.chats.length
          ? `<div class="empty raised"><p class="disp">Pick a chat</p><p class="meta">Your chats are in the list${isPhone() ? " under the menu button" : " on the left"}.</p></div>`
          : `<div class="empty raised"><p class="disp">No chats yet</p><p class="meta">Start one, then add your cards to its cast.</p><button type="button" class="btn btn-primary press" data-empty-new>${icon.plus(16)} new chat</button></div>`,
      ],
    ];
  }
  const all = state.messages;
  const last = all.at(-1);
  const lastReply = last?.role === "assistant" ? last : null;
  // Where the story so far ends: the messages above the line reach the narrator only through it.
  const through = state.summary?.sent ? state.summary.through : 0;
  const out = [];
  for (let i = shown.from; i < shown.to; i++) {
    const m = all[i];
    out.push([m.id, messageHtml(m, m === lastReply)]);
    if (through && m.seq <= through && all[i + 1]?.seq > through) out.push(["fold-line", foldLineHtml()]);
  }
  if (state.busy && shown.to >= all.length) out.push(["live", liveHtml()]);
  if (!out.length) {
    const castEmpty = !state.chat.cast.length;
    out.push([
      "empty",
      `<div class="empty raised"><p class="disp">Nothing here yet</p><p class="meta">${
        castEmpty ? "Add your cards to this chat's cast first, then write the opening." : "Write the opening, or press continue to let the narrator begin."
      }</p>${castEmpty ? `<button type="button" class="btn raised press" data-empty-cast>${icon.sliders(18)} chat settings</button>` : ""}</div>`,
    ]);
  }
  return out;
}

/** Near either end of what's on the page: add the messages beyond it, without moving what you're reading. */
function fillMessages() {
  const scroller = $("messages-scroll");
  const high = scroller.clientHeight;
  // Hidden, or the FPS test is scrolling.
  if (!high || scroller.dataset.hold) return;
  for (let round = 0; round < 4; round++) {
    const n = state.messages.length;
    const up = shown.from > 0 && scroller.scrollTop < high * 2;
    const down = shown.to < n && scroller.scrollHeight - scroller.scrollTop - high < high * 2;
    if (!up && !down) return;
    const top = scroller.getBoundingClientRect().top;
    const still = [...$("messages").children].find((el) => el.getBoundingClientRect().bottom > top);
    const was = still?.getBoundingClientRect().top;
    const editing = $("messages").querySelector(".editing");
    if (up) shown.from = Math.max(0, shown.from - MORE);
    if (down) shown.to = Math.min(n, shown.to + MORE);
    // Let go of the far end (not while a message is being edited: it may be there).
    if (!editing && shown.to - shown.from > MOST) {
      if (up && !down) shown.to = shown.from + MOST;
      else if (down && !up) shown.from = shown.to - MOST;
    }
    // The browser's own scroll anchoring would move it a second time.
    scroller.style.overflowAnchor = "none";
    drawMessages({ keepEdits: true });
    const moved = still?.isConnected ? still.getBoundingClientRect().top - was : 0;
    if (moved) scroller.scrollTop += moved;
    requestAnimationFrame(() => (scroller.style.overflowAnchor = ""));
    syncGlass();
  }
}

/** Have a message on the page (a search result can be anywhere in the chat). */
export function bringMessage(id) {
  const i = state.messages.findIndex((m) => m.id === id);
  if (i < 0 || (i >= shown.from && i < shown.to)) return;
  shown.from = Math.max(0, i - TAIL / 2);
  shown.to = Math.min(state.messages.length, i + TAIL / 2);
  drawMessages();
  syncGlass();
}

/** The line under the last message the story so far covers. */
function foldLineHtml() {
  const n = state.summary.covered;
  return `<div class="fold-line" title="The ${n} messages above reach the narrator through the Story so far note"><span class="meta">above: told by <button type="button" class="linkish press" data-open-scene>Story so far</button>, not sent word for word${state.summary.stale ? " · check it" : state.summary.long ? " · getting long" : ""}</span></div>`;
}

// ------------------------------------------------------------ the live reply

/**
 * The reply being written, as it arrives: its reasoning in a fold that's
 * open while the model thinks and folds away when the text starts (unless
 * you opened or closed it yourself), then the text with a caret.
 */
function liveHtml() {
  return `<article class="msg narrator live" aria-busy="true" aria-label="Narrator reply, being written">
    <span class="stain" aria-hidden="true"></span><span class="lt" aria-hidden="true"></span>
    <div class="mhead"><span class="eyebrow">Narrator</span><span class="meta" role="status" data-live-status></span></div>
    <details class="thinking" data-live-thinking hidden${foldOpen ? " open" : ""}><summary>${icon.right(14)}<span data-live-thinking-label>thinking</span></summary><div class="thinking-body" data-live-reasoning></div></details>
    <div class="msg-body" data-live-text></div>
  </article>`;
}

/** Whether you've opened or closed the live fold yourself (then it stays as you left it), and whether it's open. */
let foldTouched = false;
let foldOpen = true;
let drawQueued = false;

/** Draw the live reply's words (at most once a frame). */
function queueLive() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    const scroller = $("messages-scroll");
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    drawLive();
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
  });
}

function drawLive() {
  const box = $("messages");
  const fold = box.querySelector("[data-live-thinking]");
  if (!fold) return;
  const live = state.live ?? { reasoning: "", content: "" };
  const caret = `<span class="caret" aria-hidden="true">▍</span>`;
  const thinking = Boolean(live.reasoning) && !live.content;
  box.querySelector("[data-live-status]").innerHTML = `${thinking ? "thinking" : "writing"}${live.content ? "" : caret}`;
  if (live.reasoning) {
    fold.hidden = false;
    box.querySelector("[data-live-thinking-label]").textContent = live.content ? "reasoning" : "thinking";
    const body = box.querySelector("[data-live-reasoning]");
    const following = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    body.innerHTML = formatText(live.reasoning);
    if (following) body.scrollTop = body.scrollHeight;
    // The text has started: fold the thinking away, unless you've opened or closed it yourself.
    if (live.content && fold.open && !foldTouched) fold.open = false;
  }
  if (live.content) {
    const html = formatText(live.content);
    const end = html.endsWith("</p></div>") ? html.lastIndexOf("</p>") : -1;
    box.querySelector("[data-live-text]").innerHTML = end >= 0 ? `${html.slice(0, end)}${caret}${html.slice(end)}` : html + caret;
  } else {
    box.querySelector("[data-live-text]").innerHTML = "";
  }
}

/** Which reply this page is watching (one at a time), so a stream from a chat you've left is let go. */
let watching = null;

/**
 * Follow a reply's events (see the server's `watch`) until it's done. If the
 * connection drops before then (the phone slept, the network blinked) and the
 * reply is still being written, watch it again from where it is.
 */
async function follow(chatId, open) {
  watching?.abort();
  const me = new AbortController();
  watching = me;
  const mine = () => watching === me && state.chatId === chatId;
  let done = false;
  for (let tries = 0; !done && tries < 6 && mine(); tries++) {
    if (tries) await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** tries, 8000)));
    if (!mine()) break;
    let response;
    try {
      response = await (tries === 0 ? open(me.signal) : fetch(`api/chats/${chatId}/live`, { signal: me.signal }));
    } catch {
      continue;
    }
    if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      // Refused (another reply is under way, or a check failed): the reason is in the JSON.
      const data = await response.json().catch(() => null);
      if (response.status === 401 && data?.login) location.href = "login";
      if (mine()) state.replyError = data?.error ?? `The server answered ${response.status}.`;
      break;
    }
    try {
      done = await readEvents(response, (event) => {
        if (!mine()) return;
        onEvent(event);
      });
    } catch {
      // dropped: try again
    }
  }
  if (watching === me) watching = null;
  if (!done && state.chatId === chatId) {
    // Gave up watching, or was refused: show the chat as the server has it.
    state.busy = false;
    state.live = null;
    await refresh();
    renderChat();
  }
}

/** Read server-sent events from a response, calling `each` with each one. Returns whether "done" arrived. */
export async function readEvents(response, each) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return false;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      if (!block.startsWith("data: ")) continue;
      const event = JSON.parse(block.slice(6));
      each(event);
      if (event.type === "done") {
        reader.cancel().catch(() => {});
        return true;
      }
    }
  }
}

function onEvent(event) {
  if (event.type === "start") {
    state.live = event.live ?? { reasoning: "", content: "" };
    applyView(event, false);
    renderChat();
  } else if (event.type === "more") {
    state.live ??= { reasoning: "", content: "" };
    state.live.reasoning += event.reasoning ?? "";
    state.live.content += event.content ?? "";
    queueLive();
  } else if (event.type === "reply") {
    state.live = { reasoning: event.reasoning ?? "", content: event.content ?? "" };
    queueLive();
  } else if (event.type === "done") {
    state.live = null;
    state.replyError = event.error ?? null;
    applyView(event, false);
    renderChat();
    document.dispatchEvent(new CustomEvent("anoesia:reply-done"));
    loadState().then(renderSide, () => {});
  }
}

/** Watch the reply that's being written in the open chat. */
function watchLive() {
  const chatId = state.chatId;
  if (!chatId || watching) return;
  state.live ??= { reasoning: "", content: "" };
  follow(chatId, (signal) => fetch(`api/chats/${chatId}/live`, { signal }));
}

function versionsHtml(m) {
  if (m.swipes.length < 2) return "";
  return `<span class="sunk versions">
    <button type="button" class="ghost press ib" data-act="prev" aria-label="Previous version" ${m.swipeIndex === 0 ? 'aria-disabled="true"' : ""}>${icon.left()}</button>
    <span class="vcount">${m.swipeIndex + 1} / ${m.swipes.length}</span>
    <button type="button" class="ghost press ib" data-act="next" aria-label="Next version" ${m.swipeIndex === m.swipes.length - 1 ? 'aria-disabled="true"' : ""}>${icon.right()}</button>
  </span>`;
}

/** Whether a saved "reasoning" is only the reply again (some providers sent that before it was caught; see src/nanogpt.ts echoes). */
function echoes(reasoning, content) {
  const r = reasoning.replace(/\s+/g, " ").trim();
  const c = content.replace(/\s+/g, " ").trim();
  return Boolean(r && c) && (c.startsWith(r) || r.startsWith(c));
}

function messageHtml(m, isLastReply) {
  const you = m.role === "user";
  const isLast = m === state.messages.at(-1);
  const persona = personaOf(state.chat);
  const meta = [timeLabel(m.createdAt), m.editedAt ? "edited" : "", !you && m.model ? shortModel(m.model) : ""].filter(Boolean).join(" · ");
  const versions = versionsHtml(m);
  const regen = isLastReply ? `<button type="button" class="raised press ib act-regen" data-act="regen" aria-label="Regenerate" title="Regenerate">${icon.regen()}</button>` : "";
  const acts = `<span class="acts">
      <button type="button" class="ghost press ib act" data-act="copy" aria-label="Copy" title="Copy">${icon.copy()}</button>
      <button type="button" class="ghost press ib act" data-act="edit" aria-label="Edit" title="Edit">${icon.edit()}</button>
      <button type="button" class="ghost press ib act" data-act="bookmark" aria-label="Bookmark a memory" title="Bookmark a memory">${icon.bookmark()}</button>
      <button type="button" class="ghost press ib act" data-act="branch" aria-label="Branch from here" title="Branch from here">${icon.branch()}</button>
      ${isLast ? "" : `<button type="button" class="ghost press ib act" data-act="rewind" aria-label="Rewind to here" title="Rewind to here">${icon.rewind()}</button>`}
      <button type="button" class="ghost press ib act" data-act="delete" aria-label="Delete" title="Delete">${icon.trash()}</button>
      ${versions}${regen}
    </span>`;
  const label = you
    ? `Your message${persona ? `, as ${persona.name}` : ""}`
    : `Narrator reply${m.swipes.length > 1 ? `, version ${m.swipeIndex + 1} of ${m.swipes.length}` : ""}`;
  const head = you
    ? `<div class="mhead">${persona ? gem(persona, 22) : ""}<span class="you-name">${escapeHtml(persona?.name ?? "You")}</span><span class="meta">${escapeHtml(meta)}</span>${acts}</div>`
    : `<div class="mhead"><span class="eyebrow">Narrator</span><span class="meta">${escapeHtml(meta)}</span>${acts}</div>`;
  // On a phone the last reply keeps its versions and regenerate under it; a tap on any message opens the rest.
  const phoneRow = !you && (isLastReply || versions) ? `<div class="phone-row">${versions}${regen}${isLastReply ? `<span class="meta">tap a message for more</span>` : ""}</div>` : "";
  const thinking = !you && m.reasoning && !echoes(m.reasoning, m.content) ? `<details class="thinking"><summary>${icon.right(14)}<span>reasoning</span></summary><div class="thinking-body">${formatText(m.reasoning)}</div></details>` : "";
  return `<article class="msg ${you ? "you sunk" : "narrator"}" data-id="${m.id}" aria-label="${escapeHtml(label)}">
    <span class="stain" aria-hidden="true"></span><span class="lt" aria-hidden="true"></span>
    ${head}
    ${thinking}
    <div class="msg-body">${formatText(m.content)}</div>
    ${phoneRow}
  </article>`;
}

async function onMessageClick(event) {
  if (event.target.closest("[data-empty-new]")) return newChat();
  if (event.target.closest("[data-empty-cast]")) return openChatSettings(event.target.closest("button"));
  if (event.target.closest("[data-open-scene]")) return openScene($("open-scene"));
  // Opening or reading the reasoning isn't a tap on the message.
  if (event.target.closest(".thinking")) {
    if (event.target.closest("[data-live-thinking] summary")) foldTouched = true;
    return;
  }
  const article = event.target.closest(".msg");
  if (!article || article.classList.contains("editing") || article.classList.contains("live")) return;
  const m = state.messages.find((x) => x.id === article.dataset.id);
  if (!m) return;
  const button = event.target.closest("[data-act]");
  if (!button) {
    // A tap on a phone opens the message's actions.
    if (isPhone() || isTouch()) openMessageMenu(m, article);
    return;
  }
  if (button.getAttribute("aria-disabled") === "true") return;
  await act(button.dataset.act, m, article, button);
}

async function act(what, m, article, opener) {
  if (["bookmark", "branch", "rewind"].includes(what)) await flips;
  if (what === "copy") {
    const ok = await navigator.clipboard?.writeText(m.content).then(() => true, () => false);
    if (!ok) return showError("Couldn't copy. Your browser blocked the clipboard.");
    // A tick for a moment, so the copy is seen (the phone's menu has closed by now).
    if (opener?.dataset.act === "copy") {
      opener.innerHTML = icon.check();
      opener.setAttribute("aria-label", "Copied");
      setTimeout(() => {
        opener.innerHTML = icon.copy();
        opener.setAttribute("aria-label", "Copy");
      }, 1400);
    }
    return;
  }
  if (what === "edit") return startEdit(article, m);
  if (what === "delete") {
    const ok = await confirmDialog({ title: "Delete this message?", body: m.swipes.length > 1 ? `It goes for good, with all ${m.swipes.length} of its versions.` : "It goes for good.", confirm: "delete", keep: "keep it", opener });
    if (!ok) return;
    await attempt(() => api("DELETE", `/api/messages/${m.id}`));
    return refresh();
  }
  if (what === "branch") return branchFrom(m);
  if (what === "bookmark") return openBookmark(m, opener);
  if (what === "rewind") {
    const after = state.messages.length - 1 - state.messages.indexOf(m);
    if (after < 1) return;
    const ok = await confirmDialog({
      title: "Rewind to here?",
      body: [
        after === 1 ? "The message after this one leaves the chat for good (a copy stays in the story export)." : `The ${after} messages after this one leave the chat for good, with all their versions (a copy stays in the story export).`,
        m.storySaved
          ? "The chat\u2019s notes, lore and who\u2019s onstage go back to how they were at this message. Lore written since is kept, but held back."
          : "This message is from before notes were saved with each message, so the notes and cast stay as they are now. Check \u201cRight now\u201d if the story moved on after this point.",
      ],
      confirm: "rewind",
      keep: "keep them",
      alt: "branch instead",
      icon: icon.rewind(16),
      opener,
    });
    if (ok === "alt") return branchFrom(m);
    if (!ok) return;
    const view = await attempt(() => api("POST", `/api/chats/${state.chatId}/rewind`, { messageId: m.id }));
    if (view) await refresh();
    if (view) tellHeld(view.loreParked);
    return;
  }
  if (what === "prev" || what === "next") return flip(m, m.swipeIndex + (what === "next" ? 1 : -1));
  if (what === "regen") return run("regenerate");
}

/** Flips on their way to the server, one after another. Whatever depends on the version shown waits for them. */
let flips = Promise.resolve();

/** Show another version: at once on the page (its words are already here), then on the server. */
function flip(m, index) {
  if (!(index in m.swipes)) return;
  const chatId = state.chatId;
  // The server sends the reasoning of the version shown, and of all the last reply's.
  m.reasonings ??= [];
  m.reasonings[m.swipeIndex] = m.reasoning;
  m.swipeIndex = index;
  m.content = m.swipes[index];
  m.reasoning = m.reasonings[index] ?? "";
  renderChat();
  flips = flips.then(async () => {
    const saved = await attempt(() => api("PATCH", `/api/messages/${m.id}`, { swipeIndex: index }));
    if (state.chatId !== chatId) return;
    if (!saved) return reload(); // it didn't save: show what the server has
    const now = state.messages.find((x) => x.id === m.id);
    if (now?.swipeIndex === index && now.reasoning !== saved.reasoning) {
      now.reasoning = saved.reasoning;
      renderChat();
    }
    // A folded message: whether the story so far still fits it may have changed.
    if (state.summary && m.seq <= state.summary.through) {
      const summary = await attempt(() => api("GET", `/api/chats/${chatId}/summary`));
      if (!summary || state.chatId !== chatId) return;
      state.summary = summary;
      renderChat();
    }
  });
  return flips;
}

/** A new chat with this one's story up to `m` (cast, notes and blocks too), opened. */
async function branchFrom(m) {
  const view = await attempt(() => api("POST", `/api/chats/${state.chatId}/branch`, { messageId: m.id }));
  if (!view) return;
  await loadState();
  await openChat(view.chat.id);
  go(`#/chat/${view.chat.id}`);
  tellHeld(view.loreParked);
}

/** After a rewind or branch: say which lore notes were written later, so they're held back. */
function tellHeld(names) {
  if (names?.length) showError(`Held back, because ${names.length === 1 ? "it was" : "they were"} written after this point: ${names.join(", ")}. You can use ${names.length === 1 ? "it" : "them"} anyway in the scene menu, under Lore.`);
}

function openMessageMenu(m, article) {
  const isLastReply = m === state.messages.at(-1) && m.role === "assistant";
  $("lifted").innerHTML = article.querySelector(".mhead").outerHTML + article.querySelector(".msg-body").innerHTML;
  for (const a of $("lifted").querySelectorAll(".acts")) a.remove();
  const items = [
    ["copy", icon.copy(20), "Copy"],
    ["edit", icon.edit(20), "Edit"],
    ...(isLastReply ? [["regen", icon.regen(20), "Regenerate"]] : []),
    ["bookmark", icon.bookmark(20), "Bookmark a memory"],
    ["branch", icon.branch(20), "Branch from here"],
    ...(m === state.messages.at(-1) ? [] : [["rewind", icon.rewind(20), "Rewind to here"]]),
    ["delete", icon.trash(20), "Delete"],
  ];
  $("message-menu-items").innerHTML = items
    .map(([k, ic, label]) => `${k === "delete" ? '<span class="menu-rule" aria-hidden="true"></span>' : ""}<button type="button" role="menuitem" class="press${k === "delete" ? " danger" : ""}" data-menu-act="${k}"><span class="mi">${ic}</span>${label}</button>`)
    .join("");
  const dialog = $("message-menu");
  dialog.onclick = (e) => {
    const b = e.target.closest("[data-menu-act]");
    if (!b) return;
    closeOverlay(dialog);
    const fresh = $("messages").querySelector(`[data-id="${m.id}"]`);
    act(b.dataset.menuAct, m, fresh, fresh);
  };
  openOverlay(dialog, { opener: article, focus: "[role=menuitem]" });
}

function startEdit(article, m) {
  article.classList.add("editing");
  const body = article.querySelector(".msg-body");
  body.innerHTML = `<form class="msg-edit"><label class="sr" for="edit-${m.id}">Edit message</label>
    <textarea id="edit-${m.id}" class="sunk">${escapeHtml(m.content)}</textarea>
    <div class="edit-buttons"><button type="button" class="btn ghost press" data-cancel>cancel</button><button type="submit" class="btn btn-primary press">save</button></div></form>`;
  const form = body.querySelector("form");
  const area = form.querySelector("textarea");
  area.addEventListener("input", () => fitText(area, { pad: 4, reveal: true }));
  fitText(area, { pad: 4 });
  area.focus();
  form.querySelector("[data-cancel]").addEventListener("click", () => renderMessages(false));
  area.addEventListener("keydown", (e) => {
    if (e.key === "Escape") renderMessages(false);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    await flips; // the server changes the version it shows
    if (await attempt(() => api("PATCH", `/api/messages/${m.id}`, { content: area.value }))) refresh();
  });
}

async function refresh() {
  await flips;
  await reload();
}

async function reload() {
  if (!state.chatId) return;
  await attempt(async () => applyView(await api("GET", `/api/chats/${state.chatId}`)));
}

/** Write a reply (`send` after your message, or `regenerate`), showing it as it arrives. */
async function run(what, body = {}) {
  const chatId = state.chatId;
  state.busy = true;
  state.live = { reasoning: "", content: "" };
  state.replyError = null;
  foldTouched = false;
  foldOpen = true;
  renderChat(true);
  await follow(chatId, async (signal) => {
    await flips;
    return fetch(`api/chats/${chatId}/${what}?stream=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  });
  if (state.chatId === chatId) renderChat();
}

// ------------------------------------------------------------------ composer

async function send(event) {
  event?.preventDefault();
  if (!state.chatId || state.busy) return;
  const input = $("composer-input");
  const content = input.value;
  input.value = "";
  autosize();
  // Show your message straight away, before the reply comes back.
  if (content.trim()) state.messages.push({ id: "pending", role: "user", content, swipes: [content], swipeIndex: 0, createdAt: new Date().toISOString(), editedAt: null, model: "" });
  await run("send", { content });
}

function autosize() {
  const input = $("composer-input");
  fitText(input, { max: Math.round(innerHeight * 0.4) });
}

// ------------------------------------------------------------- chat settings

export function openChatSettings(opener = document.activeElement) {
  if (!state.chat) return;
  renderChatSettings();
  openOverlay($("chat-dialog"), { opener, focus: "#chat-name-input" });
}

function kindOf(card) {
  return card.isPersona ? "your persona" : card.isCharacter ? "character" : "world, not in cast";
}

function renderChatSettings() {
  const chat = state.chat;
  const cast = chat.cast.map(cardById).filter(Boolean);
  const free = state.cards.filter((c) => !chat.cast.includes(c.id));
  $("chat-dialog").innerHTML = `
    <header class="dlg-head"><h2 class="disp" id="chat-dialog-title">Chat settings</h2>
      <button type="button" class="ghost press ib" data-close aria-label="Close">${icon.close()}</button></header>
    <div class="dlg-body scroll">
      <label class="field-label" for="chat-name-input">name</label>
      <div class="sunk well"><input id="chat-name-input" class="inp" value="${escapeHtml(chat.name)}" maxlength="200" autocomplete="off" /></div>
      <h3 class="eyebrow">cast</h3>
      <p class="meta small">The cards in this chat. Each one's fields arrive as a folder on the prompts page, where you set their order.</p>
      <ul class="cast-list">${
        cast
          .map(
            (c) => `<li class="raised cast-row">${gem(c, 30)}<span class="cr-text"><span class="cr-n">${escapeHtml(c.name)}</span><span class="meta">${kindOf(c)}</span></span>
            <a class="ghost press ib" href="#/cards/${c.id}" aria-label="Open ${escapeHtml(c.name)}'s card">${icon.edit()}</a>
            <button type="button" class="ghost press ib" data-remove="${c.id}" aria-label="Take ${escapeHtml(c.name)} out of the cast">${icon.close(18)}</button></li>`,
          )
          .join("") || `<li class="meta">No cards in this chat yet.</li>`
      }</ul>
      <div class="add-cast">
        <label class="sr" for="cast-add">Add a card to the cast</label>
        <div class="sunk well select-well"><select id="cast-add" class="inp">${
          free.length
            ? `<option value="">add a card…</option>${free.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}${c.isPersona ? " (you)" : ""}</option>`).join("")}`
            : `<option value="">${state.cards.length ? "every card is in the cast" : "no cards yet: import some on the cards page"}</option>`
        }</select></div>
        <button type="button" class="btn raised press" id="cast-add-go" disabled>${icon.plus(16)} add</button>
      </div>
      <h3 class="eyebrow">story export</h3>
      <p class="meta small">One file with this whole story: this chat and every branch of it, every version of every message with its reasoning, the notes as they stood at each message, what rewinds cut, the cast's cards, prompt edits, and every agent conversation that changed it. Made to be read by Claude or another model.</p>
      <a class="btn raised press" id="export-story" href="api/chats/${chat.id}/export" download>${icon.import(16)} export story</a>
    </div>
    <footer class="dlg-foot">
      <button type="button" class="btn btn-quiet-danger press" id="delete-chat">${icon.trash()} delete this chat</button>
      <button type="button" class="btn btn-primary press" data-close>done</button>
    </footer>`;
}

async function saveCast(cast) {
  const chat = await attempt(() => api("PATCH", `/api/chats/${state.chatId}`, { cast }));
  if (!chat) return;
  state.chat = chat;
  renderChatSettings();
  renderChat();
}

function wireChatDialog() {
  const d = $("chat-dialog");
  // add waits for a card to be picked
  d.addEventListener("change", (e) => {
    if (e.target.id === "cast-add") $("cast-add-go").disabled = !e.target.value;
  });
  d.addEventListener("click", async (e) => {
    if (e.target.closest("[data-close]")) return closeOverlay(d);
    const remove = e.target.closest("[data-remove]");
    if (remove) return saveCast(state.chat.cast.filter((id) => id !== remove.dataset.remove));
    if (e.target.closest("#cast-add-go")) {
      const id = $("cast-add").value;
      if (id) saveCast([...state.chat.cast, id]);
      return;
    }
    if (e.target.closest("#export-story")) return; // the browser downloads it
    if (e.target.closest("a[href]")) return closeOverlay(d, "replace");
    if (e.target.closest("#delete-chat")) {
      const chat = state.chat;
      const ok = await confirmDialog({
        title: `Delete ${chat.name}?`,
        body: [`Its ${state.messages.length} message${state.messages.length === 1 ? "" : "s"} and its prompt go with it. The cards stay.`],
        confirm: "delete chat",
        keep: "keep it",
        opener: e.target.closest("button"),
      });
      if (!ok) return;
      if (!(await attempt(() => api("DELETE", `/api/chats/${chat.id}`)))) return;
      closeOverlay(d, "replace");
      await loadState();
      await openChat(state.chats[0]?.id ?? null);
      go(state.chatId ? `#/chat/${state.chatId}` : "#/");
    }
  });
  d.addEventListener("change", async (e) => {
    if (e.target.id !== "chat-name-input" || !e.target.value.trim()) return;
    const chat = await attempt(() => api("PATCH", `/api/chats/${state.chatId}`, { name: e.target.value }));
    if (!chat) return;
    state.chat = chat;
    await loadState();
    renderChat();
    renderSide();
  });
}

// --------------------------------------------------------------------- wire

export function wireChat() {
  $("send").innerHTML = icon.send();
  $("stop").innerHTML = icon.stop();
  $("continue").insertAdjacentHTML("beforeend", icon.go());
  $("open-chat-settings").innerHTML = icon.sliders();
  $("go-preview").innerHTML = icon.eye();
  $("go-prompts").innerHTML = icon.prompts(20, false);
  $("dismiss-error").innerHTML = icon.close(18);

  $("messages").addEventListener("click", onMessageClick);
  $("messages-scroll").addEventListener("scroll", fillMessages, { passive: true });
  $("cast-chips").addEventListener("click", async (e) => {
    const chip = e.target.closest("[data-chip]");
    if (!chip) return;
    const id = chip.dataset.chip;
    if (await toggleStage(id)) $("cast-chips").querySelector(`[data-chip="${CSS.escape(id)}"]`)?.focus();
  });
  document.addEventListener("anoesia:stage-changed", () => renderChat());
  // Folding, start over, or "it fits" in the scene menu: the line in the chat moves.
  document.addEventListener("anoesia:summary-changed", (e) => {
    if (!state.chat || e.detail?.noteId === undefined) return;
    state.summary = e.detail;
    renderChat();
  });
  $("composer").addEventListener("submit", send);
  $("continue").addEventListener("click", () => {
    if (!state.busy && state.chatId) run("send", { content: "" });
  });
  $("retry").addEventListener("click", () => {
    if (state.busy || !state.chatId) return;
    // A failed reply kept your message, so trying again lets the narrator answer it.
    const last = state.messages.at(-1);
    if (last?.role === "assistant") run("regenerate");
    else run("send", { content: "" });
  });
  $("dismiss-error").addEventListener("click", () => {
    state.replyError = null;
    $("reply-error").hidden = true;
  });
  $("composer-input").addEventListener("input", autosize);
  $("composer-input").addEventListener("keydown", (e) => {
    // Enter sends on a computer (Settings → Typing can make it Ctrl+Enter); on a phone it's a new line and only Send sends.
    if (sendsOnEnter(e)) {
      e.preventDefault();
      send();
    }
  });
  $("stop").addEventListener("click", () => api("POST", `/api/chats/${state.chatId}/stop`).catch(() => {}));
  // Back from another app with a reply under way: pick it up again if the connection was lost.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.busy && !watching) watchLive();
  });
  // toggle doesn't bubble: listen on the way down. Keeps the live fold as it was when the chat is redrawn.
  $("messages").addEventListener(
    "toggle",
    (e) => {
      if (e.target.matches?.("[data-live-thinking]")) foldOpen = e.target.open;
    },
    true,
  );
  const guard = (fn) => (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
      e.preventDefault();
      return;
    }
    fn(e);
  };
  $("open-chat-settings").addEventListener("click", guard((e) => openChatSettings(e.currentTarget)));
  $("phone-title").addEventListener("click", guard((e) => openChatSettings(e.currentTarget)));
  $("open-scene").addEventListener("click", guard((e) => openScene(e.currentTarget)));
  $("go-preview").addEventListener("click", guard(() => {}));
  $("go-prompts").addEventListener("click", guard(() => {}));
  wireChatDialog();
  void showError;
}
