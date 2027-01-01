/**
 * The scene, from the chat screen: who's onstage, the chat's notes, and its
 * nudges.
 *
 * Onstage, a cast member's whole card goes into the prompt; offstage, only
 * its Description, and `{{cast}}` leaves them out. On a wide screen each
 * cast chip in the header is the switch (one tap); the scene menu (the
 * "scene" button by the composer, on every screen size) has the same
 * switches plus the chat's two notes, "Right now" and "Who knows what",
 * and its nudges, all written right there: each text saves itself a moment
 * after you stop typing, when it loses focus, and when the sheet closes.
 *
 * A nudge is a text block marked as one (`nudge`): the ones made here or
 * from the ready-made list (src/nudges.ts), and any block the prompts page
 * puts "in the scene menu". New ones go right after your post, as you; the
 * mark stays whatever the block is renamed to or wherever it moves. The
 * sheet lets you switch each on or off, rename, reword or remove it, and
 * adds your own or a ready-made one. Notes and nudges are blocks on the
 * prompts page too: same text, two ways in.
 *
 * "Right now" and each nudge can be sent for a number of replies and then
 * stop by itself (js/timer.js): the next reply only, for a staged beat.
 *
 * "Story so far" is the note that stands in for older messages
 * (src/summary.ts). Under it: how far it reaches, how many of the latest
 * messages go word for word, whether it folds on its own, fold now, and
 * start over. Folding adds to the end of the note; what you wrote stays.
 * Once the note is long there's also tighten, which rewrites all of it
 * shorter, and undo for that.
 *
 * "What comes to mind" lists the chat's bookmarked memories (made from a
 * message's actions, js/memories.js): who holds each, the moment itself,
 * and the line about why it mattered, written right here. Each is on (its
 * line goes into the prompt), on with the moment word for word, or off.
 *
 * "Lore" lists the chat's lore notes (src/lore.ts, drawn by js/lore.js):
 * facts that wait outside the prompt until their name or a cue word comes
 * up. Each row says whether it's awake and why; tap it to write it.
 */

import { $, api, attempt, cardById, escapeHtml, fitText, gem, listNames, state } from "./core.js";
import { icon } from "./icons.js";
import { isAwake, loreHtml, loreState } from "./lore.js";
import { closeOverlay, confirmDialog, openOverlay, place } from "./overlay.js";
import { canBeTimed, ranOut, timerAsked, timerHtml } from "./timer.js";

/** What each note is for, shown in it while it's empty. */
const NOTE_HINTS = {
  "Story so far": "older scenes, in brief · stands in for the messages it covers",
  "Right now": "where the story stands",
  "Who knows what": "one line per secret",
};

/** The ready-made nudges (src/nudges.ts), offered while the chat has none by that name or with its words (renamed). */
const PRESETS = [
  { preset: "pace", title: "Match my pace", label: "match my pace", marker: "{{paceNote}}" },
  { preset: "restraint", title: "Scene restraint", label: "scene restraint", marker: "Stop at the first point where" },
];

/** This chat's notes and nudges, as the server last saved them. */
let blocks = [];
/** This chat's bookmarked memories (GET /api/chats/:id/memories). */
let memories = [];
/** This chat's lore notes, each with whether it's awake (GET /api/chats/:id/lore), and which are open. */
let lore = [];
const openLore = new Set();
/** How the story so far stands (GET /api/chats/:id/summary). */
let summary = null;
let summaryPoll = 0;
const SUMMARY = "Story so far";
/** The button the scene opened from: on a wide screen the menu sits by it, and moves as it grows. */
let anchor = null;

/** How long after the last keystroke a text saves. */
const SAVE_AFTER_MS = 700;
/** Per "block id:field": the pending save timer, and the save in flight (so saves never overlap). */
const timers = new Map();
const inflight = new Map();

const isNudge = (b) => b.kind === "text" && b.nudge;
const notes = () => blocks.filter((b) => b.kind === "note");
const memoriesBlock = () => blocks.find((b) => b.kind === "memories");
const nudges = () => blocks.filter(isNudge);
const menu = () => $("scene-menu");

export const isOffstage = (cardId) => Boolean(state.chat?.offstage?.includes(cardId));

/** Flip one cast member on or off stage, then redraw whatever shows it. */
export async function toggleStage(cardId) {
  const chat = state.chat;
  if (!chat) return null;
  const offstage = isOffstage(cardId) ? chat.offstage.filter((id) => id !== cardId) : [...chat.offstage, cardId];
  const saved = await attempt(() => api("PATCH", `/api/chats/${chat.id}`, { offstage }));
  if (!saved) return null;
  state.chat = saved;
  const i = state.chats.findIndex((c) => c.id === saved.id);
  if (i >= 0) state.chats[i] = saved;
  document.dispatchEvent(new CustomEvent("anoesia:stage-changed"));
  return saved;
}

/** "onstage · whole card" or "offstage · description only". */
export function stageLine(cardId) {
  return isOffstage(cardId) ? "offstage · description only" : "onstage · whole card";
}

// ---------------------------------------------------------------- the menu

export async function openScene(opener) {
  if (!state.chat) return;
  anchor = opener;
  const show = () => {
    menu().replaceChildren(); // what's known now, not what an earlier visit left typed
    render();
    openOverlay(menu(), { opener, anchor: opener, focus: "[data-stage], [data-text]", onClose: () => void flushAll() });
    fit();
  };
  const unsaved = timers.size || inflight.size;
  if (loadedFor !== state.chatId || unsaved) {
    await flushAll();
    if (await reload()) show();
    return;
  }
  // Open at once with what was loaded before, and look for news meanwhile. Until
  // it's in, texts can't be typed in and taps wait (see onClick), so nothing old is saved over something new.
  const before = snapshot();
  show();
  for (const box of menu().querySelectorAll("[data-text]")) box.readOnly = true;
  const mine = (checking = reload());
  const ok = await mine;
  if (checking === mine) checking = null;
  if (!menu().open) return;
  if (!ok) return closeOverlay(menu());
  if (snapshot() === before) {
    for (const box of menu().querySelectorAll("[data-text]")) box.readOnly = false;
    return;
  }
  const top = menu().scrollTop;
  const active = document.activeElement;
  const again = active?.dataset.stage ? `[data-stage="${CSS.escape(active.dataset.stage)}"]` : active?.id && menu().contains(active) ? `#${CSS.escape(active.id)}` : "[data-stage], [data-text]";
  menu().replaceChildren();
  redraw();
  menu().querySelector(again)?.focus({ preventScroll: true });
  menu().scrollTop = top;
}

/** The chat the menu's contents were last loaded for, and the look for news under way while it's open. */
let loadedFor = null;
let checking = null;

const snapshot = () => JSON.stringify([blocks, summary, memories, lore]);

/** Load the open chat's scene ahead of time, so the menu opens at once. Quiet when it fails: opening tries again. */
function warm() {
  loadedFor = null;
  clearTimeout(warmTimer);
  if (state.chatId) warmTimer = setTimeout(() => !menu().open && loadedFor !== state.chatId && reload(true), 400);
}
let warmTimer = 0;

async function reload(quiet = false) {
  const chatId = state.chatId;
  const get = (what) => (quiet ? api("GET", `/api/chats/${chatId}/${what}`).catch(() => null) : attempt(() => api("GET", `/api/chats/${chatId}/${what}`)));
  const [all, sum, mems, notesOfLore] = await Promise.all(["blocks", "summary", "memories", "lore"].map(get));
  if (!all || !sum || !mems || !notesOfLore || state.chatId !== chatId) return false;
  if (quiet && loadedFor === chatId) return true; // the menu was opened meanwhile, and has newer
  loadedFor = chatId;
  lore = notesOfLore;
  blocks = all.filter((b) => b.kind === "note" || isNudge(b) || b.kind === "memories" || b.kind === "lore");
  memories = mems;
  summary = sum;
  watchFolding();
  return true;
}

/** While a summary is being written on its own, look again now and then, and show it when it's done. */
function watchFolding() {
  clearTimeout(summaryPoll);
  if (!summary?.folding) return;
  const chatId = state.chatId;
  summaryPoll = setTimeout(async () => {
    if (!menu().open || state.chatId !== chatId) return;
    const sum = await api("GET", `/api/chats/${chatId}/summary`).catch(() => null);
    if (!sum || !menu().open || state.chatId !== chatId) return;
    if (!sum.folding) await takeNote(sum);
    else summary = sum;
    watchFolding();
  }, 3000);
}

/** A new summary state, with the note's text as the server has it now (folding wrote to it). */
async function takeNote(sum) {
  summary = sum;
  const note = sum.note ?? (await attempt(() => api("GET", `/api/chats/${state.chatId}/blocks`)))?.find((b) => b.kind === "note" && b.title === SUMMARY);
  if (note) {
    blocks = blocks.map((b) => (b.id === note.id ? { ...b, content: note.content } : b));
    const area = menu().querySelector(`[data-text="${CSS.escape(note.id)}:content"]`);
    if (area) area.value = note.content;
  }
  document.dispatchEvent(new CustomEvent("anoesia:summary-changed", { detail: sum }));
  redraw();
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Under the Story so far note: its reach, what's waiting, and its controls. */
function summaryHtml(n) {
  if (!summary) return "";
  const s = summary;
  let line;
  if (s.folding) line = s.tightening ? "Tightening the note… it can take a minute." : "Writing the next part…";
  else if (s.covered) line = `Covers the first ${plural(s.covered, "message")}${s.sent ? ", which aren't sent word for word" : `, but it's ${n.enabled ? "empty" : "switched off"}, so they're sent word for word`}.`;
  else line = "Nothing folded in yet: every message is sent word for word.";
  if (!s.folding && s.waiting) line += ` ${plural(s.waiting, "older message")} could be folded in${s.auto ? `; it folds on its own at ${s.batch}` : ""}.`;
  const stale = s.stale && !s.folding ? `<p class="sc-sum-warn" role="status">A folded message was edited, deleted or swapped for another version since. Check the summary still fits. <button type="button" class="btn ghost press sc-inline" data-sum="checked">it fits</button></p>` : "";
  const error = s.error && !s.folding ? `<p class="sc-sum-warn" role="alert">Couldn't update the summary: ${escapeHtml(s.error)}</p>` : "";
  const long = s.long && !s.folding ? `<p class="meta sc-sum-line">It's long, about ${s.tokens.toLocaleString("en")} tokens. Tighten rewrites all of it shorter, your own lines too. You can undo it.</p>` : "";
  const lost = s.tightened?.lost.length && !s.folding ? `<p class="sc-sum-warn" role="status">Names tightening left out: ${escapeHtml(s.tightened.lost.join(", "))}. Add back any that matter, or undo it.</p>` : "";
  return `<div class="sc-sum" aria-live="polite">
      <p class="meta sc-sum-line">${escapeHtml(line)}</p>${long}${lost}${stale}${error}
      <div class="sc-sum-row">
        <span class="depth" role="group" aria-label="Messages kept word for word"><span class="meta">latest kept word for word</span>
          <button type="button" class="step press" data-keep="-10" aria-label="Keep 10 fewer word for word" aria-disabled="${s.keep <= 10}">−</button>
          <span class="dn">${s.keep}</span>
          <button type="button" class="step press" data-keep="10" aria-label="Keep 10 more word for word" aria-disabled="${s.keep >= 990}">+</button></span>
        <span class="sc-sum-auto"><span class="meta">on its own</span><button type="button" role="switch" class="switch" aria-checked="${s.auto}" aria-label="Fold on its own" data-sum-auto><span class="knob"></span></button></span>
      </div>
      <div class="sc-add sc-sum-acts">
        <button type="button" class="raised press btn" data-sum="fold" ${s.folding || !s.waiting ? 'aria-disabled="true"' : ""}>${icon.text(16)}fold now</button>
        ${s.long ? `<button type="button" class="raised press btn" data-sum="tighten" ${s.folding ? 'aria-disabled="true"' : ""}>tighten</button>` : ""}
        ${s.tightened ? `<button type="button" class="ghost press btn" data-sum="untighten" ${s.folding ? 'aria-disabled="true"' : ""}>undo tighten</button>` : ""}
        ${s.covered || n.content.trim() ? `<button type="button" class="ghost press btn" data-sum="reset" ${s.folding ? 'aria-disabled="true"' : ""}>start over</button>` : ""}
      </div>
    </div>`;
}

async function onSummary(e) {
  const keep = e.target.closest("[data-keep]");
  if (keep) {
    if (keep.getAttribute("aria-disabled") === "true") return;
    const next = Math.min(990, Math.max(10, Math.round((summary.keep + Number(keep.dataset.keep)) / 10) * 10));
    const done = await attempt(() => api("PATCH", `/api/chats/${state.chatId}`, { summaryKeep: next }));
    if (done) await refreshSummary(`[data-keep="${keep.dataset.keep}"]`);
    return true;
  }
  if (e.target.closest("[data-sum-auto]")) {
    const done = await attempt(() => api("PATCH", `/api/chats/${state.chatId}`, { summaryAuto: !summary.auto }));
    if (done) await refreshSummary("[data-sum-auto]");
    return true;
  }
  const act = e.target.closest("[data-sum]");
  if (!act) return false;
  if (act.getAttribute("aria-disabled") === "true") return true;
  const what = act.dataset.sum;
  if (what === "reset" && !(await confirmDialog({ title: "Start the story so far over?", body: ["The note is emptied, and every message is sent word for word again until it's folded anew."], confirm: "start over", opener: act }))) return true;
  await flushAll();
  if (what === "untighten") {
    // The edits just saved may be the ones undoing would lose.
    const now = await attempt(() => api("GET", `/api/chats/${state.chatId}/summary`));
    if (!now) return true;
    if (now.tightened?.edited && !(await confirmDialog({ title: "Undo the tightening?", body: ["The note goes back to how it read before. It was edited since, and those edits are lost.", "Messages folded in since then are sent word for word again until they're folded anew."], confirm: "undo it", opener: act }))) return true;
  }
  if (what === "fold" || what === "tighten") {
    summary = { ...summary, folding: true, tightening: what === "tighten", error: "" };
    redraw();
  }
  const done = await attempt(() => api("POST", `/api/chats/${state.chatId}/summary/${what}`));
  if (done) await takeNote(done);
  else await refreshSummary();
  (menu().querySelector(`[data-sum="${what}"]`) ?? menu().querySelector("[data-sum=fold]"))?.focus();
  return true;
}

async function refreshSummary(focus) {
  const sum = await attempt(() => api("GET", `/api/chats/${state.chatId}/summary`));
  if (sum) summary = sum;
  document.dispatchEvent(new CustomEvent("anoesia:summary-changed", { detail: summary }));
  watchFolding();
  redraw(focus);
}

/** Size every text to what's in it, then put the menu back by its button (its height changed). */
function fit() {
  for (const area of menu().querySelectorAll("textarea")) autosize(area);
  if (anchor?.isConnected && menu().open) place(menu(), anchor);
}

const saved = (id) => `<span class="sc-saved" data-saved="${id}" aria-live="polite"></span>`;

function render() {
  // A redraw keeps whatever is typed, saved or not.
  const typed = new Map([...menu().querySelectorAll("[data-text]")].map((a) => [a.dataset.text, a.value]));
  const value = (b, field) => typed.get(`${b.id}:${field}`) ?? b[field];
  const cast = (state.chat?.cast ?? []).map(cardById).filter(Boolean);
  const castRows = cast
    .map(
      (c) => `<li class="sc-row">${gem(c, 28)}<span class="sc-text"><span class="sc-n">${escapeHtml(c.name)}${c.isPersona ? ' <span class="chip-you">· you</span>' : ""}</span><span class="meta">${stageLine(c.id)}</span></span>
        <button type="button" role="switch" class="switch" aria-checked="${!isOffstage(c.id)}" aria-label="${escapeHtml(c.name)} onstage" data-stage="${c.id}"><span class="knob"></span></button></li>`,
    )
    .join("");
  const noteRows = notes()
    .map((n) => {
      const hint = NOTE_HINTS[n.title] ?? "this chat only";
      return `<li class="sc-note"><span class="sc-note-head"><label class="sc-n" for="sc-${n.id}">${escapeHtml(n.title)}${n.enabled ? "" : ' <span class="chip-you">· switched off</span>'}</label>${saved(n.id)}</span>
        <textarea class="sunk" id="sc-${n.id}" data-text="${n.id}:content" rows="2" placeholder="${escapeHtml(hint)} · empty isn't sent">${escapeHtml(value(n, "content"))}</textarea>${n.title === SUMMARY ? summaryHtml(n) : ""}${canBeTimed(n) ? timerHtml(n, n.title) : ""}</li>`;
    })
    .join("");
  const nudgeRows = nudges()
    .map((n) => {
      const title = value(n, "title");
      return `<li class="sc-note sc-nudge${n.enabled && !ranOut(n) ? "" : " is-off"}"><span class="sc-note-head">
          <input class="sc-title" id="sc-t-${n.id}" data-text="${n.id}:title" value="${escapeHtml(title)}" aria-label="Nudge name" maxlength="200" />${saved(n.id)}
          <button type="button" class="ghost press ib sc-del" data-remove="${n.id}" aria-label="Remove ${escapeHtml(title)}" title="Remove">${icon.trash(18)}</button>
          <button type="button" role="switch" class="switch" aria-checked="${n.enabled}" aria-label="${escapeHtml(title)} on" data-enable="${n.id}"><span class="knob"></span></button></span>
        <textarea class="sunk" id="sc-${n.id}" data-text="${n.id}:content" rows="2" aria-label="${escapeHtml(title)} text" placeholder="what the narrator should keep in mind next · empty isn't sent">${escapeHtml(value(n, "content"))}</textarea>${timerHtml(n, title)}${whereLine(n)}</li>`;
    })
    .join("");
  const memoryRows = memories.map((m) => memoryHtml(m, value)).join("");
  const mb = memoriesBlock();
  const memoriesNote = mb && !mb.enabled ? "switched off on the prompts page" : "sent while on, for whoever's onstage";
  const loreRows = lore.map((n) => loreHtml(n, { open: openLore.has(n.id), value: (field) => typed.get(`${n.id}:${field}`) ?? loreField(n, field), saved: saved(n.id) })).join("");
  const held = lore.filter((n) => n.parked).length;
  const heldRow = held
    ? `<li class="sc-note"><p class="sc-sum-warn" role="note">${plural(held, "note")} held back: written after the point you went back to, so ${held === 1 ? "it" : "they"} may tell what hasn't happened yet. <button type="button" class="btn ghost press sc-inline" data-lore-release>use ${held === 1 ? "it" : "them"} anyway</button></p></li>`
    : "";
  const presetButtons = PRESETS.filter((p) => !nudges().some((n) => n.title === p.title || n.content.includes(p.marker)))
    .map((p) => `<button type="button" class="raised press btn" data-preset="${p.preset}">${icon.plus(16)}${p.label}</button>`)
    .join("");
  // Only the body is redrawn, so the sheet itself stays put.
  let body = menu().querySelector(":scope > .sc-body");
  if (!body) menu().append((body = Object.assign(document.createElement("div"), { className: "sc-body" })));
  body.innerHTML = `
    <div class="menu-head"><span class="mh-t" id="scene-title">This scene</span><span class="meta">${escapeHtml(state.chat.name)}</span></div>
    <h3 class="eyebrow sc-h" id="sc-cast-h">On stage</h3>
    <ul class="sc-list" aria-labelledby="sc-cast-h">${castRows || `<li class="meta sc-empty">No cast yet. Add cards in chat settings.</li>`}</ul>
    <h3 class="eyebrow sc-h" id="sc-notes-h">Notes <span class="meta">sent when they have text</span></h3>
    <ul class="sc-list" aria-labelledby="sc-notes-h">${noteRows}</ul>
    <h3 class="eyebrow sc-h" id="sc-mem-h">What comes to mind <span class="meta">${memoriesNote}</span></h3>
    <ul class="sc-list" aria-labelledby="sc-mem-h">${memoryRows || `<li class="meta sc-empty">No memories yet. Bookmark one from a message's actions.</li>`}</ul>
    <h3 class="eyebrow sc-h" id="sc-lore-h">Lore <span class="meta" data-lore-count>${loreCount()}</span></h3>
    <ul class="sc-list" aria-labelledby="sc-lore-h">${heldRow}${loreRows || `<li class="meta sc-empty">None yet. A side character, a place, a birthday: it costs nothing until someone mentions it.</li>`}</ul>
    <div class="sc-add"><button type="button" class="raised press btn" data-new-lore>${icon.plus(16)}lore note</button></div>
    <h3 class="eyebrow sc-h" id="sc-nudges-h">Nudges <span class="meta">sent right after your post, as you</span></h3>
    <ul class="sc-list" aria-labelledby="sc-nudges-h">${nudgeRows || `<li class="meta sc-empty">None in this chat.</li>`}</ul>
    <div class="sc-add"><button type="button" class="raised press btn" data-new-nudge>${icon.plus(16)}your own</button>${presetButtons}</div>`;
}

/** A lore note's field as it's typed: its cues as one line. */
const loreField = (n, field) => (field === "cues" ? n.cues.join(", ") : n[field]);

function loreCount() {
  const block = blocks.find((b) => b.kind === "lore");
  if (block && !block.enabled) return "switched off on the prompts page";
  return lore.length ? `${lore.filter(isAwake).length} of ${lore.length} awake for the next reply` : "sent only when it comes up";
}

/** Show each note's state as it is now, without redrawing what's being typed. */
function showLoreStates() {
  for (const n of lore) {
    const el = menu().querySelector(`[data-lore-state="${CSS.escape(n.id)}"]`);
    if (!el) continue;
    el.textContent = loreState(n);
    el.previousElementSibling.textContent = n.name;
    el.closest("[data-lore]").classList.toggle("is-awake", isAwake(n));
  }
  const count = menu().querySelector("[data-lore-count]");
  if (count) count.textContent = loreCount();
}

/** A bookmarked memory: who holds it, the moment, its line, and how it comes back. */
function memoryHtml(m, value) {
  const who = m.holders.map(cardById).filter(Boolean);
  const at = state.messages.findIndex((x) => x.id === m.messageId);
  const from = at >= 0 ? `message ${at + 1}` : "a message no longer here";
  const line = value(m, "why");
  const name = listNames(who.map((c) => c.name)) || "Nobody in the cast";
  const away = who.length > 0 && who.every((c) => isOffstage(c.id));
  const when = `from ${from}${away ? " · offstage, so not sent" : ""}`;
  return `<li class="sc-note sc-mem${m.recall === "off" ? " is-off" : ""}"><span class="sc-note-head">
      <span class="sc-mem-who">${who.map((c) => gem(c, 22)).join("")}</span>
      <span class="sc-text"><span class="sc-n">${escapeHtml(name)}</span><span class="meta">${when}</span></span>${saved(m.id)}
      <button type="button" class="ghost press ib sc-del" data-mem-remove="${m.id}" aria-label="Remove this memory" title="Remove">${icon.trash(18)}</button>
      <button type="button" role="switch" class="switch" aria-checked="${m.recall !== "off"}" aria-label="${escapeHtml(name)}'s memory on" data-mem-on="${m.id}"><span class="knob"></span></button></span>
    <details class="sc-quote"><summary>${icon.right(14)}<span>the moment</span></summary><p>${escapeHtml(m.quote)}</p></details>
    ${m.intact ? "" : `<p class="sc-sum-warn" role="note">The message doesn't say this word for word any more (edited or another version). The memory keeps the words it had.</p>`}
    <textarea class="sunk" id="sc-${m.id}" data-text="${m.id}:why" rows="2" aria-label="Why it mattered, in ${escapeHtml(name)}'s voice" placeholder="why it mattered, in their voice · Rook can draft this · with no line, only the moment can go">${escapeHtml(line)}</textarea>
    <button type="button" class="ghost press btn sc-mem-full" data-mem-full="${m.id}" aria-pressed="${m.recall === "full"}" ${m.recall === "off" ? 'aria-disabled="true"' : ""}>${m.recall === "full" ? icon.tick(14) : ""}with the moment word for word</button>
  </li>`;
}

/** Where a nudge goes, when it isn't the usual right after your post, as you (moved on the prompts page). */
function whereLine(n) {
  if (n.role === "user" && n.depth === 0) return "";
  const who = n.role === "user" ? "as you" : n.role === "assistant" ? "as the narrator" : "as instructions";
  const where = n.depth === null ? "in its place in the prompt" : n.depth === 0 ? "after the last message" : `${n.depth} message${n.depth === 1 ? "" : "s"} from the end`;
  return `<span class="meta sc-where">sent ${who}, ${where} · change it on the prompts page</span>`;
}

/** Redraw, size the texts, and put focus on `selector` (the control that was used, or what replaced it). */
function redraw(selector) {
  render();
  fit();
  if (selector) menu().querySelector(selector)?.focus();
}

/** Which lore is awake may have changed: look again, touching only what each row says. */
async function refreshLore() {
  if (!lore.length) return;
  const chatId = state.chatId;
  const now = await api("GET", `/api/chats/${chatId}/lore`).catch(() => null);
  if (!now || state.chatId !== chatId) return;
  lore = now;
  showLoreStates();
}

/** A block as the server has it now, its timer redrawn alone, so nothing being typed is touched. */
function takeTimer(fresh) {
  blocks = blocks.map((b) => (b.id === fresh.id ? { ...b, timer: fresh.timer, left: fresh.left } : b));
  const el = menu().querySelector(`[data-timer-of="${CSS.escape(fresh.id)}"]`);
  const block = blocks.find((b) => b.id === fresh.id);
  if (!el || !block) return;
  el.outerHTML = timerHtml(block, block.title);
  menu().querySelector(`[data-timer-of="${CSS.escape(fresh.id)}"]`).closest(".sc-nudge")?.classList.toggle("is-off", !block.enabled || ranOut(block));
}

async function onTimer(e) {
  const asked = timerAsked(e, blocks);
  if (!asked) return false;
  const done = await attempt(() => api("PATCH", `/api/blocks/${asked.id}`, { timer: asked.timer }));
  takeTimer(done ?? blocks.find((b) => b.id === asked.id));
  menu().querySelector(`[data-timer="${CSS.escape(asked.id)}"]`)?.focus();
  void refreshLore();
  return true;
}

/** A reply was saved while the menu is open: the timers moved on, and lore with them. */
async function refreshTimers() {
  if (!menu().open) return;
  const chatId = state.chatId;
  const all = await api("GET", `/api/chats/${chatId}/blocks`).catch(() => null);
  if (!all || !menu().open || state.chatId !== chatId) return;
  for (const b of all) {
    const old = blocks.find((x) => x.id === b.id);
    if (old && (old.timer !== b.timer || old.left !== b.left)) takeTimer(b);
  }
  void refreshLore();
}

async function onClick(e) {
  if (checking) {
    await checking;
    if (!e.target.isConnected) return; // it was redrawn: what you tapped may have changed
  }
  if (await onTimer(e)) return;
  if (await onSummary(e)) return;
  if (await onMemory(e)) return;
  if (await onLore(e)) return;
  const sw = e.target.closest("[data-stage]");
  if (sw) {
    const id = sw.dataset.stage;
    if (await toggleStage(id)) redraw(`[data-stage="${CSS.escape(id)}"]`);
    return;
  }
  const on = e.target.closest("[data-enable]");
  if (on) {
    const id = on.dataset.enable;
    const block = blocks.find((b) => b.id === id);
    const done = block && (await attempt(() => api("PATCH", `/api/blocks/${id}`, { enabled: !block.enabled })));
    if (!done) return;
    blocks = blocks.map((b) => (b.id === id ? { ...b, enabled: done.enabled } : b));
    redraw(`[data-enable="${CSS.escape(id)}"]`);
    return;
  }
  const rm = e.target.closest("[data-remove]");
  if (rm) {
    const id = rm.dataset.remove;
    const area = menu().querySelector(`[data-text="${CSS.escape(id)}:content"]`);
    const title = menu().querySelector(`[data-text="${CSS.escape(id)}:title"]`)?.value || "this nudge";
    // An empty nudge goes at once; one with words in it asks first.
    if (area?.value.trim() && !(await confirmDialog({ title: `Remove ${title}?`, body: "It goes from this chat's prompt, here and on the prompts page.", confirm: "remove", opener: rm }))) return;
    for (const key of [`${id}:title`, `${id}:content`]) clearTimeout(timers.get(key)), timers.delete(key);
    await Promise.all([inflight.get(`${id}:title`), inflight.get(`${id}:content`)]);
    if (!(await attempt(() => api("DELETE", `/api/blocks/${id}`)))) return;
    blocks = blocks.filter((b) => b.id !== id);
    redraw("[data-new-nudge]");
    return;
  }
  const add = e.target.closest("[data-new-nudge], [data-preset]");
  if (add) {
    const body = add.dataset.preset ? { preset: add.dataset.preset } : { title: "Nudge", content: "", role: "user", depth: 0, nudge: true };
    const made = await attempt(() => api("POST", `/api/chats/${state.chatId}/blocks`, body));
    if (!made) return;
    blocks = [...blocks, made];
    redraw(add.dataset.preset ? "[data-new-nudge]" : `[data-text="${CSS.escape(made.id)}:content"]`);
    menu().querySelector(`[data-text="${CSS.escape(made.id)}:content"]`)?.scrollIntoView({ block: "nearest" });
  }
}

async function onMemory(e) {
  const on = e.target.closest("[data-mem-on]");
  const full = e.target.closest("[data-mem-full]");
  const rm = e.target.closest("[data-mem-remove]");
  const el = on ?? full ?? rm;
  if (!el) return false;
  if (el.getAttribute("aria-disabled") === "true") return true;
  const id = on?.dataset.memOn ?? full?.dataset.memFull ?? rm.dataset.memRemove;
  const m = memories.find((x) => x.id === id);
  if (!m) return true;
  if (rm) {
    const area = menu().querySelector(`[data-text="${CSS.escape(id)}:why"]`);
    if (area?.value.trim() && !(await confirmDialog({ title: "Remove this memory?", body: "The bookmark and its line go. The message stays as it is.", confirm: "remove", opener: rm }))) return true;
    clearTimeout(timers.get(`${id}:why`));
    timers.delete(`${id}:why`);
    await inflight.get(`${id}:why`);
    if (!(await attempt(() => api("DELETE", `/api/memories/${id}`)))) return true;
    memories = memories.filter((x) => x.id !== id);
    redraw();
    return true;
  }
  const recall = on ? (m.recall === "off" ? "on" : "off") : m.recall === "full" ? "on" : "full";
  const done = await attempt(() => api("PATCH", `/api/memories/${id}`, { recall }));
  if (!done) return true;
  memories = memories.map((x) => (x.id === id ? { ...x, recall: done.recall } : x));
  redraw(on ? `[data-mem-on="${CSS.escape(id)}"]` : `[data-mem-full="${CSS.escape(id)}"]`);
  return true;
}

async function onLore(e) {
  if (e.target.closest("[data-new-lore]")) {
    const taken = new Set(lore.map((n) => n.name.toLowerCase()));
    let name = "New note";
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `New note ${i}`;
    const made = await attempt(() => api("POST", `/api/chats/${state.chatId}/lore`, { name }));
    if (!made) return true;
    lore = [...lore, made];
    openLore.add(made.id);
    redraw(`[data-text="${CSS.escape(made.id)}:name"]`);
    const input = menu().querySelector(`[data-text="${CSS.escape(made.id)}:name"]`);
    input?.select();
    input?.closest("li").scrollIntoView({ block: "nearest" });
    return true;
  }
  if (e.target.closest("[data-lore-release]")) {
    for (const n of lore.filter((x) => x.parked)) {
      const done = await attempt(() => api("PATCH", `/api/lore/${n.id}`, { wake: n.wake }));
      if (!done) break;
      lore = lore.map((x) => (x.id === n.id ? done : x));
    }
    redraw("[data-new-lore]");
    return true;
  }
  const row = e.target.closest("[data-lore]");
  const el = e.target.closest("[data-lore-open], [data-lore-wake], [data-lore-stay], [data-lore-knows], [data-lore-remove]");
  if (!row || !el) return false;
  if (el.getAttribute("aria-disabled") === "true") return true;
  const id = row.dataset.lore;
  const n = lore.find((x) => x.id === id);
  if (!n) return true;
  const within = (sel) => `[data-lore="${CSS.escape(id)}"] ${sel}`;
  if (el.dataset.loreOpen) {
    // Closing takes its fields away, so what's typed goes first.
    if (openLore.has(id)) {
      await flushAll();
      openLore.delete(id);
    } else openLore.add(id);
    redraw(within("[data-lore-open]"));
    return true;
  }
  if (el.dataset.loreRemove) {
    const text = menu().querySelector(`[data-text="${CSS.escape(id)}:content"]`)?.value ?? n.content;
    if (text.trim() && !(await confirmDialog({ title: `Remove ${n.name}?`, body: "This lore note goes from this chat. Branches keep their own copy.", confirm: "remove", opener: el }))) return true;
    for (const field of ["name", "content", "cues"]) clearTimeout(timers.get(`${id}:${field}`)), timers.delete(`${id}:${field}`);
    await Promise.all(["name", "content", "cues"].map((field) => inflight.get(`${id}:${field}`)));
    if (!(await attempt(() => api("DELETE", `/api/lore/${id}`)))) return true;
    lore = lore.filter((x) => x.id !== id);
    openLore.delete(id);
    redraw("[data-new-lore]");
    return true;
  }
  let change;
  let focus;
  if (el.dataset.loreWake) (change = { wake: el.dataset.loreWake }), (focus = `[data-lore-wake="${el.dataset.loreWake}"]`);
  else if (el.dataset.loreStay) (change = { stay: n.stay + Number(el.dataset.loreStay) }), (focus = `[data-lore-stay="${el.dataset.loreStay}"]`);
  else {
    const who = el.dataset.loreKnows;
    const now = Array.isArray(n.known) ? n.known : [];
    change = { known: who === "everyone" ? (n.known === "everyone" ? null : "everyone") : now.includes(who) ? now.filter((x) => x !== who) : [...now, who] };
    focus = `[data-lore-knows="${CSS.escape(who)}"]`;
  }
  const done = await attempt(() => api("PATCH", `/api/lore/${id}`, change));
  if (!done) return true;
  lore = lore.map((x) => (x.id === id ? done : x));
  redraw(within(focus));
  return true;
}

// ---------------------------------------------------------------- texts written in place

function autosize(area, reveal = false) {
  fitText(area, { reveal });
}

/** "saving…", "saved" and so on, by the block's name. */
function showSaved(key, text) {
  const el = menu().querySelector(`[data-saved="${CSS.escape(key.split(":")[0])}"]`);
  if (el) el.textContent = text;
}

function onInput(e) {
  const box = e.target.closest("[data-text]");
  if (!box) return;
  if (box.tagName === "TEXTAREA") {
    const before = box.offsetHeight;
    autosize(box, true);
    if (box.offsetHeight !== before && anchor?.isConnected) place(menu(), anchor);
  }
  const key = box.dataset.text;
  showSaved(key, "");
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => void save(key, box.value), SAVE_AFTER_MS));
}

/** Save one text ("block id:content" or "block id:title"), if it changed. Waits for an earlier save of the same text first. */
async function save(key, text) {
  clearTimeout(timers.get(key));
  timers.delete(key);
  const [id, field] = key.split(":");
  const before = inflight.get(key);
  const run = (async () => {
    await before;
    const memory = memories.find((m) => m.id === id);
    if (memory) {
      if (memory[field] === text.trim()) return showSaved(key, "");
      showSaved(key, "saving…");
      const done = await attempt(() => api("PATCH", `/api/memories/${id}`, { [field]: text }));
      if (!done) return showSaved(key, "not saved");
      memories = memories.map((m) => (m.id === id ? { ...m, [field]: done[field] } : m));
      return showSaved(key, "saved");
    }
    const note = lore.find((n) => n.id === id);
    if (note) {
      if (field === "name" && !text.trim()) return showSaved(key, "needs a name");
      if (loreField(note, field) === text.trim()) return showSaved(key, "");
      showSaved(key, "saving…");
      const done = await attempt(() => api("PATCH", `/api/lore/${id}`, { [field]: text }));
      if (!done) return showSaved(key, "not saved");
      lore = lore.map((n) => (n.id === id ? done : n));
      showLoreStates();
      return showSaved(key, "saved");
    }
    const block = blocks.find((b) => b.id === id);
    if (!block) return;
    const value = field === "title" ? text.trim() : text;
    if (field === "title" && !value) return showSaved(key, "needs a name");
    if (block[field] === value) return showSaved(key, "");
    showSaved(key, "saving…");
    const done = await attempt(() => api("PATCH", `/api/blocks/${id}`, { [field]: value }));
    if (!done) return showSaved(key, "not saved");
    blocks = blocks.map((b) => (b.id === id ? { ...b, [field]: done[field] } : b));
    if (block.left !== done.left) takeTimer(done); // new words start a timer that had run out again
    showSaved(key, "saved");
    // A name in "Right now" wakes its lore.
    if (block.title === "Right now") void refreshLore();
  })();
  inflight.set(key, run);
  await run;
  if (inflight.get(key) === run) inflight.delete(key);
}

/** Save whatever is still waiting: when a text loses focus, and when the sheet closes. */
function flushAll() {
  const pending = [];
  for (const box of menu().querySelectorAll("[data-text]")) {
    if (timers.has(box.dataset.text)) pending.push(save(box.dataset.text, box.value));
  }
  return Promise.all([...pending, ...inflight.values()]);
}

export function wireScene() {
  $("open-scene").insertAdjacentHTML("afterbegin", icon.text(18));
  menu().addEventListener("click", onClick);
  menu().addEventListener("input", onInput);
  menu().addEventListener("change", async (e) => {
    if (checking) await checking;
    if (e.target.isConnected) await onTimer(e);
  });
  document.addEventListener("anoesia:reply-done", refreshTimers);
  document.addEventListener("anoesia:chat-opened", warm);
  menu().addEventListener("focusout", (e) => {
    const box = e.target.closest?.("[data-text]");
    if (box && timers.has(box.dataset.text)) void save(box.dataset.text, box.value);
  });
  // Leaving the page with a text still waiting: send it anyway.
  addEventListener("pagehide", () => void flushAll());
}
