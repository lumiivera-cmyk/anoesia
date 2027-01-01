/**
 * Search: the box that finds messages by their exact words (this chat, or
 * every chat), and the bar over the composer that steps through what it
 * found once you've gone to one. The matching rules are in find.js.
 */

import { $, api, escapeHtml, fmt, go, personaOf, showError, state, timeLabel } from "./core.js";
import { needleOf, places } from "./find.js";
import { icon } from "./icons.js";
import { closeOverlay, openOverlay } from "./overlay.js";
import { bringMessage, openChat } from "./chat.js";

/** The last search, kept so opening the box again brings it back. */
const last = { query: "", everywhere: false, result: null, error: null, scroll: 0 };
/** Its hits in list order: { chatId, id }. */
let hits = [];
/** The hit you've gone to (an index in `hits`), or -1 when the bar is closed. */
let at = -1;
/** Counts searches, so a slow answer never replaces a newer one. */
let asked = 0;
let timer = 0;

// ------------------------------------------------------------------ the box

export function openSearch(opener) {
  const d = $("search-dialog");
  // No chat open: there's only everywhere to look.
  if (!state.chatId) last.everywhere = true;
  d.innerHTML = `
    <header class="dlg-head"><h2 class="disp" id="search-title">Search messages</h2>
      <button type="button" class="ghost press ib" data-close aria-label="Close">${icon.close()}</button></header>
    <form class="search-top" role="search">
      <div class="find"><label class="sr" for="search-q">Words to find</label>
        <span class="find-icon">${icon.search()}</span>
        <input id="search-q" class="sunk inp" type="search" enterkeyhint="search" placeholder="exact words" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="500" value="${escapeHtml(last.query)}" /></div>
      <div class="seg sunk" role="group" aria-label="Where to look">
        <button type="button" data-where="here" ${state.chatId ? "" : "disabled"}>this chat</button>
        <button type="button" data-where="all">all chats</button>
      </div>
    </form>
    <p class="meta search-count" id="search-count" role="status"></p>
    <div class="search-list scroll" id="search-list" tabindex="0" aria-label="Messages found"></div>`;
  drawWhere();
  draw();
  openOverlay(d, { opener, focus: "#search-q" });
  $("search-q").select();
  $("search-list").scrollTop = last.scroll;
  // The story may have moved on since, or another chat may be open: look again.
  if (needleOf(last.query)) search();
}

function drawWhere() {
  for (const b of $("search-dialog").querySelectorAll("[data-where]")) b.setAttribute("aria-pressed", String((b.dataset.where === "all") === last.everywhere));
}

async function search() {
  clearTimeout(timer);
  const mine = ++asked;
  let result = null;
  let error = null;
  if (needleOf(last.query)) {
    try {
      result = await api("POST", "/api/search", { query: last.query, chatId: state.chatId, everywhere: last.everywhere });
    } catch (e) {
      error = e.message;
    }
  }
  if (mine !== asked) return;
  // Keep your place in the bar if the message you're at was found again.
  const current = hits[at]?.id;
  last.result = result;
  last.error = error;
  hits = (result?.chats ?? []).flatMap((c) => c.hits.map((h) => ({ chatId: c.id, id: h.id })));
  at = current ? hits.findIndex((h) => h.id === current) : -1;
  drawBar();
  mark();
  if ($("search-dialog").open) draw();
}

function draw() {
  const { result, error, query } = last;
  const list = $("search-list");
  const keep = list.scrollTop;
  const shown = hits.length;
  $("search-count").textContent = error
    ? error
    : !needleOf(query)
      ? "Finds exactly these words. Capitals don't matter."
      : !result
        ? "looking…"
        : !result.total
          ? `Nothing says that in ${last.everywhere ? "any chat" : "this chat"}.`
          : `${fmt(result.total)} message${result.total === 1 ? "" : "s"}${result.total > shown ? `, the first ${fmt(shown)} listed` : ""} · newest first`;
  list.innerHTML = (needleOf(query) ? (result?.chats ?? []) : [])
    .map(
      (c) => `${last.everywhere ? `<h3 class="eyebrow">${escapeHtml(c.name)}</h3>` : ""}<ul>${c.hits.map((h) => hitHtml(c.id, h)).join("")}</ul>`,
    )
    .join("");
  list.scrollTop = keep;
}

function hitHtml(chatId, h) {
  const chat = state.chats.find((c) => c.id === chatId);
  const who = h.role === "user" ? (personaOf(chat)?.name ?? "You") : "Narrator";
  const meta = [who, `#${h.number}`, timeLabel(h.createdAt), h.count > 1 ? `${h.count} times` : "", h.also.length ? `also in ${h.also.length === 1 ? h.also[0] : `${h.also.length} other chats`}` : ""].filter(Boolean).join(" · ");
  const here = hits[at]?.id === h.id;
  return `<li><button type="button" class="press found-row${here ? " is-on" : ""}" data-hit="${h.id}"${here ? ' aria-current="true"' : ""}><span class="meta">${escapeHtml(meta)}</span><span class="found-text">${escapeHtml(h.before)}<mark>${escapeHtml(h.match)}</mark>${escapeHtml(h.after)}</span></button></li>`;
}

// --------------------------------------------------------- going to a message

async function goTo(index) {
  const hit = hits[index];
  if (!hit) return;
  if (hit.chatId !== state.chatId) await openChat(hit.chatId);
  if (state.chatId !== hit.chatId) return; // couldn't open it: the toast says why
  if (!state.messages.some((m) => m.id === hit.id)) return showError("That message isn't in the chat any more.");
  at = index;
  drawBar();
  // The chat page scrolls there when it's drawn (see chat.js showChatView).
  state.jump = hit.id;
  go(`#/chat/${hit.chatId}`);
}

/** Scroll the chat to a message, to the found words when they can be seen. Returns whether it's there. */
export function scrollToMessage(id) {
  bringMessage(id);
  const article = $("messages").querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!article) return false;
  const words = mark()?.getBoundingClientRect();
  const scroller = $("messages-scroll");
  const box = scroller.getBoundingClientRect();
  const top = words?.height ? words.top : article.getBoundingClientRect().top;
  scroller.scrollTop += top - box.top - box.height * 0.3;
  return true;
}

/** Mark the found words in the message you're at. Returns the first one's range, if they're there. */
export function mark() {
  globalThis.CSS?.highlights?.delete("found");
  for (const el of $("messages").querySelectorAll(".msg.found")) el.classList.remove("found");
  const hit = hits[at];
  const article = hit && $("messages").querySelector(`[data-id="${CSS.escape(hit.id)}"]`);
  if (!article) return null;
  article.classList.add("found");
  const needle = needleOf(last.query);
  // Asterisks aren't on the page: look for the words between them.
  const words = needle.replaceAll("*", "").trim();
  const ranges = [...article.querySelectorAll(".msg-body .prose p, .msg-body .visual")].flatMap((p) => rangesIn(p, words));
  if (ranges.length && globalThis.Highlight) CSS.highlights.set("found", new Highlight(...ranges));
  return ranges[0] ?? null;
}

/** Where `needle` stands in an element, across its italics and bold. */
function rangesIn(root, needle) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const nodes = [];
  let text = "";
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (n.nodeType === 3) {
      nodes.push([text.length, n]);
      text += n.data;
    } else if (n.tagName === "BR") text += "\n";
  }
  const place = (i) => {
    const [from, node] = nodes.findLast(([start]) => start <= i);
    return [node, i - from];
  };
  return places(text, needle).map((i) => {
    const range = document.createRange();
    range.setStart(...place(i));
    const [node, offset] = place(i + needle.length - 1);
    range.setEnd(node, offset + 1);
    return range;
  });
}

// ------------------------------------------------------------------ the bar

function drawBar() {
  const bar = $("find-bar");
  bar.hidden = at < 0;
  if (at < 0) return;
  $("find-where").textContent = `${fmt(at + 1)} of ${fmt(hits.length)}`;
  $("find-words").textContent = last.query.trim();
  // The list runs newest first, so up the chat (older) is further down the list.
  $("find-older").setAttribute("aria-disabled", String(at >= hits.length - 1));
  $("find-newer").setAttribute("aria-disabled", String(at <= 0));
}

function closeBar() {
  at = -1;
  drawBar();
  mark();
}

export function wireSearch() {
  const d = $("search-dialog");
  d.addEventListener("input", (e) => {
    if (e.target.id !== "search-q") return;
    last.query = e.target.value;
    last.scroll = 0;
    clearTimeout(timer);
    timer = setTimeout(search, 200);
  });
  d.addEventListener("submit", (e) => {
    e.preventDefault();
    search();
    // On a phone, let the keyboard go so the list has the screen.
    $("search-list").focus();
  });
  d.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) return closeOverlay(d);
    const where = e.target.closest("[data-where]");
    if (where) {
      last.everywhere = where.dataset.where === "all";
      drawWhere();
      search();
      return;
    }
    const hit = e.target.closest("[data-hit]");
    if (!hit) return;
    last.scroll = $("search-list").scrollTop;
    closeOverlay(d);
    goTo(hits.findIndex((h) => h.id === hit.dataset.hit));
  });
  $("find-older").innerHTML = icon.up();
  $("find-newer").innerHTML = icon.down();
  $("find-close").innerHTML = icon.close(18);
  const step = (by) => (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") !== "true") goTo(at + by);
  };
  $("find-older").addEventListener("click", step(1));
  $("find-newer").addEventListener("click", step(-1));
  $("find-close").addEventListener("click", closeBar);
  $("find-list").addEventListener("click", (e) => openSearch(e.currentTarget));
}
