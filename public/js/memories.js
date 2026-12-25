/**
 * Bookmarking a memory, from a message (src/memories.ts).
 *
 * Tap the paragraphs to keep: the memory is the message's own words, from
 * the first paragraph picked to the last, so it's always one passage of
 * it, word for word. Then who holds it (the cast's characters), and,
 * if you like, one line in their voice about why it mattered (the agent
 * can draft that later). It's switched on as it's made; the scene menu
 * lists the chat's memories to reword, switch or remove.
 */

import { $, api, attempt, escapeHtml, fitText, gem, state, cardById } from "./core.js";
import { icon } from "./icons.js";
import { closeOverlay, openOverlay } from "./overlay.js";

/** The message's paragraphs with where each sits in it: runs of lines with no blank line between. */
export function paragraphsOf(text) {
  return [...text.matchAll(/[^\n]*\S[^\n]*(?:\n(?![ \t]*\n)[^\n]*)*/g)].map((m) => ({ start: m.index, end: m.index + m[0].trimEnd().length, text: m[0].trim() }));
}

/** The passage from paragraph `from` to paragraph `to`, word for word, everything between included. */
export function passageOf(text, paras, from, to) {
  return text.slice(paras[from].start, paras[to].end).trim();
}

/** Light RP formatting, inline (it sits in a button). */
function inline(text) {
  return escapeHtml(text)
    .replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replaceAll("\n", "<br>");
}

/** Who can hold a memory: the chat's characters (not you, not places). */
export function holdersOf(chat) {
  return (chat?.cast ?? []).map(cardById).filter((c) => c && c.isCharacter && !c.isPersona);
}

let picked = null; // { from, to } of paragraph numbers, or null
let holders = new Set();

export function openBookmark(m, opener) {
  const dialog = $("bookmark-dialog");
  const paras = paragraphsOf(m.content);
  const cast = holdersOf(state.chat);
  picked = paras.length === 1 ? { from: 0, to: 0 } : null;
  holders = new Set(cast.length === 1 ? [cast[0].id] : []);
  dialog.innerHTML = `
    <header class="dlg-head"><h2 class="disp" id="bm-title">Bookmark a memory</h2>
      <button type="button" class="ghost press ib" data-close aria-label="Close">${icon.close()}</button></header>
    <div class="dlg-body scroll">
      <p class="meta small">A moment someone carries with them, word for word. Tap the paragraphs to keep: from the first you pick to the last.</p>
      <ol class="bm-paras" aria-label="Paragraphs of the message">${paras
        .map((p, i) => `<li><button type="button" class="bm-para sunk press" data-para="${i}" aria-pressed="false">${inline(p.text)}</button></li>`)
        .join("")}</ol>
      <h3 class="eyebrow" id="bm-who">who holds it</h3>
      <div class="bm-holders" role="group" aria-labelledby="bm-who">${
        cast.map((c) => `<button type="button" class="chip raised press bm-holder" data-holder="${c.id}" aria-pressed="false">${gem(c, 24)}${escapeHtml(c.name)}</button>`).join("") ||
        `<p class="meta small">No characters in this chat's cast yet. Add them in chat settings.</p>`
      }</div>
      <label class="field-label" for="bm-why">why it mattered, in their voice
        <textarea id="bm-why" class="sunk bm-why" rows="2" maxlength="600" placeholder="optional · e.g. “She taught me to hold onto them instead of the shame, and it worked.” · Rook can draft this"></textarea></label>
      <p class="bm-error" role="alert" hidden></p>
    </div>
    <footer class="dlg-foot"><span class="meta" id="bm-count"></span>
      <span class="bm-acts"><button type="button" class="btn ghost press" data-close>cancel</button>
      <button type="button" class="btn btn-primary press" data-save>bookmark</button></span>
    </footer>`;
  const why = dialog.querySelector("#bm-why");
  why.addEventListener("input", () => fitText(why, { reveal: true }));
  dialog.onclick = async (e) => {
    if (e.target.closest("[data-close]")) return closeOverlay(dialog);
    const para = e.target.closest("[data-para]");
    if (para) return pick(Number(para.dataset.para), paras.length);
    const who = e.target.closest("[data-holder]");
    if (who) {
      const id = who.dataset.holder;
      if (holders.has(id)) holders.delete(id);
      else holders.add(id);
      return draw();
    }
    if (e.target.closest("[data-save]")) return save(m, paras, why.value);
  };
  draw();
  openOverlay(dialog, { opener, focus: picked ? "[data-holder], #bm-why" : "[data-para]" });
}

/** Tap a paragraph: start a passage, stretch it to there, or (on an end) take that end off. */
function pick(i, count) {
  if (!picked) picked = { from: i, to: i };
  else if (i < picked.from) picked.from = i;
  else if (i > picked.to) picked.to = i;
  else if (picked.from === picked.to) picked = null;
  else if (i === picked.from) picked.from++;
  else if (i === picked.to) picked.to--;
  else picked = { from: i, to: i };
  void count;
  draw();
}

function draw() {
  const dialog = $("bookmark-dialog");
  for (const b of dialog.querySelectorAll("[data-para]")) {
    const i = Number(b.dataset.para);
    b.setAttribute("aria-pressed", String(Boolean(picked && i >= picked.from && i <= picked.to)));
  }
  for (const b of dialog.querySelectorAll("[data-holder]")) b.setAttribute("aria-pressed", String(holders.has(b.dataset.holder)));
  const n = picked ? picked.to - picked.from + 1 : 0;
  $("bm-count").textContent = n ? `${n} paragraph${n === 1 ? "" : "s"} · ${holders.size ? `held by ${holders.size}` : "pick who holds it"}` : "pick a paragraph";
  dialog.querySelector("[data-save]").setAttribute("aria-disabled", String(!n || !holders.size));
}

async function save(m, paras, why) {
  const dialog = $("bookmark-dialog");
  const error = dialog.querySelector(".bm-error");
  if (!picked || !holders.size) {
    error.hidden = false;
    error.textContent = !picked ? "Pick the paragraphs to keep first." : "Pick who holds it first.";
    return;
  }
  const body = { messageId: m.id, quote: passageOf(m.content, paras, picked.from, picked.to), holders: [...holders], why };
  const made = await attempt(() => api("POST", `/api/chats/${state.chatId}/memories`, body));
  if (!made) return;
  closeOverlay(dialog);
  document.dispatchEvent(new CustomEvent("anoesia:memories-changed"));
}
