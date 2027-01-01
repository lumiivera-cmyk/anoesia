/**
 * The glass look: Settings → Look → material "glass", the other look beside
 * lacquer. It lives on the chat screen; every read or edit surface (prompts,
 * cards, settings, notes, the agent) stays lacquer.
 *
 * On the chat screen (the engine is js/glass/engine.js):
 * - every message is a glass bubble drawn by one WebGL layer from your photo,
 *   with the photo's dim and framing baked in. Your messages are clear; the
 *   narrator's replies are stained in the colour of the one card onstage,
 *   and clear when several are (one reply covers them all).
 * - the header pieces and the composer float over the messages as separate
 *   pieces of bend-only SVG glass.
 * - the reading column isn't drawn: the bubbles carry the text over the photo
 *   (their smoke and text shadow), so the glass shows the photo as it is.
 * - without a photo there's nothing for the glass to bend: the bubbles keep
 *   their smoke and highlight, and nothing runs.
 *
 * The root carries `.glass-look` while the material is glass. A developer
 * FPS meter and the bench's FPS test show on the chat screen after opening
 * the app once with `?dev=1` (`?dev=0` hides them again).
 */

import { $, cardById, escapeHtml, state } from "./core.js";
import { isOffstage } from "./scene.js";
import { createGlassLayer, fpsMeter, glassControl, runFpsTest } from "./glass/engine.js";

/** Bend strength when you haven't set one (Settings → Look). */
export const DEFAULT_BEND = 0.6;

/** The FPS test switches the look for its two passes. */
let forced = null;

/** The look showing now: "glass" or "lacquer". */
export const material = () => forced ?? (state.settings?.background?.material === "glass" ? "glass" : "lacquer");

const bg = () => state.settings?.background ?? {};
const bendOf = () => bg().bend ?? DEFAULT_BEND;
const phone = () => matchMedia("(max-width: 899px)").matches;
const photo = () => {
  const b = bg();
  return b.photo && b.photo !== "none" && document.documentElement.classList.contains("has-photo") ? ((state.photos ?? []).find((p) => p.id === b.photo) ?? null) : null;
};

// ------------------------------------------------------------- stained glass

/** The accent colours behind the preset beads, as "r g b". */
const PRESET_RGB = { violet: [168, 108, 255], blue: [77, 184, 255], pink: [255, 79, 216] };

function rgbOf(colour) {
  if (typeof colour === "string" && /^#[0-9a-f]{6}$/i.test(colour)) return [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16));
  return PRESET_RGB[colour] ?? PRESET_RGB.violet;
}

/** The lamp (stain) and edge colours for a card colour: the edge is the lamp lifted towards white. */
export function lampOf(colour) {
  const rgb = rgbOf(colour);
  return { lamp: rgb.join(" "), edge: rgb.map((v) => Math.round(v + (255 - v) * 0.45)).join(" ") };
}

/** The one card onstage (not your persona), whose colour stains the narrator's replies; null when there are several or none. */
function lampCard() {
  const cast = (state.chat?.cast ?? []).map(cardById).filter((c) => c && c.isCharacter && !c.isPersona && !isOffstage(c.id));
  return cast.length === 1 ? cast[0] : null;
}

// ----------------------------------------------------------- the chat screen

let layer = null;
/** The floating pieces: { el, ctl }. */
let controls = [];
let sizes = null;
let atEnd = true;
/** What was on screen at the last sync, to wobble what's new. */
let seen = { chat: null, keys: new Set() };

/** The chat screen's floating pieces, by layout. */
function wantedControls() {
  const head = document.querySelector("#view-chat .head-buttons");
  const list = phone() ? [$("open-drawer"), $("phone-title"), head, $("composer")] : [document.querySelector("#view-chat .chat-title"), $("cast-chips"), head, $("composer")];
  return list.filter(Boolean);
}

function setupControls() {
  const want = wantedControls();
  for (const c of controls) if (!want.includes(c.el)) c.ctl.destroy();
  controls = controls.filter((c) => want.includes(c.el));
  for (const el of want) {
    if (!controls.some((c) => c.el === el)) controls.push({ el, ctl: glassControl(el, { bend: bendOf(), tag: el.tagName === "UL" ? "li" : "span" }) });
  }
  // A redraw of a piece's content (the phone title, the cast chips) drops its layers: put them back.
  for (const c of controls) c.ctl.ensure();
  watchSizes();
}

/** The messages scroll under the header and the composer: keep their heights in --glass-head and --glass-foot. */
function watchSizes() {
  if (sizes) return;
  const view = $("view-chat");
  const head = view.querySelector(".chat-head");
  const foot = view.querySelector(".composer-wrap");
  const scroller = $("messages-scroll");
  const set = () => {
    if (!head.offsetHeight) return; // another page is showing
    const end = atEnd;
    view.style.setProperty("--glass-head", `${head.offsetHeight}px`);
    view.style.setProperty("--glass-foot", `${foot.offsetHeight}px`);
    if (end) scroller.scrollTop = scroller.scrollHeight;
    layer?.measure();
  };
  sizes = new ResizeObserver(set);
  sizes.observe(head);
  sizes.observe(foot);
  scroller.addEventListener("scroll", trackEnd, { passive: true });
  set();
}

function trackEnd() {
  const s = $("messages-scroll");
  atEnd = s.scrollHeight - s.scrollTop - s.clientHeight < 80;
}

function dropLayer() {
  layer?.destroy();
  layer = null;
}

function teardown() {
  dropLayer();
  for (const c of controls) c.ctl.destroy();
  controls = [];
  sizes?.disconnect();
  sizes = null;
  $("messages-scroll").removeEventListener("scroll", trackEnd);
  const view = $("view-chat");
  view.style.removeProperty("--glass-head");
  view.style.removeProperty("--glass-foot");
  seen = { chat: null, keys: new Set() };
}

/** Each message's glass, and a wobble for the ones that just landed. */
function syncBubbles() {
  const box = $("messages");
  const card = lampCard();
  box.classList.toggle("lamp", Boolean(card));
  if (card) {
    const { lamp, edge } = lampOf(card.colour);
    box.style.setProperty("--lamp", lamp);
    box.style.setProperty("--edge", edge);
  }
  const msgs = [...box.querySelectorAll(":scope > .msg")];
  const keyOf = (m) => (m.classList.contains("live") ? "live" : m.dataset.id);
  // All of the chat's messages, on the page or not: one you scroll back to isn't new.
  const keys = new Set(state.messages.map((m) => m.id));
  if (layer) {
    layer.measure(); // lets go of the ones that left
    for (const m of msgs) if (!layer.has(m)) layer.register(m, { radii: m.classList.contains("you") ? [18, 18, 6, 18] : [18, 18, 18, 6] });
    // A new message lands: your post when you send it, a reply when it's done (not when it starts).
    if (seen.chat === state.chatId) {
      for (const m of msgs) {
        const k = keyOf(m);
        if (seen.keys.has(k) || k === "live") continue;
        if (m.classList.contains("you") && seen.keys.has("pending")) continue;
        layer.wobble(m, 2.2, 1100);
      }
    }
  }
  seen = { chat: state.chatId, keys };
}

/**
 * Bring the chat screen in line with the look: call after the chat redraws,
 * the background changes, or the page changes. Cheap when nothing changed.
 */
export function syncGlass() {
  const root = document.documentElement;
  const on = material() === "glass";
  root.classList.toggle("glass-look", on);
  const chatShown = (root.dataset.view ?? "chat") === "chat" && !$("view-chat").hidden;
  if (preview && root.dataset.view !== "settings") previewGlass(null);
  if (!on || !chatShown) {
    // On another page the glass only waits: building it again (shaders, the photo's texture) made coming back slow.
    if (!on && (controls.length || layer || sizes)) teardown();
    devSync();
    return;
  }
  const bend = bendOf();
  setupControls();
  for (const c of controls) c.ctl.setBend(bend);
  const p = photo();
  if (p) {
    const wall = { dim: bg().dim ?? 0.3, position: p.position || "50% 50%" };
    if (!layer) layer = createGlassLayer($("view-chat"), $("bg-img"), { scroller: $("messages-scroll"), content: $("messages"), bend, ...wall });
    else layer.setWallpaper($("bg-img"), wall);
    layer.setBend(bend);
  } else dropLayer();
  syncBubbles();
  devSync();
}

/** A tap on a bubble or a piece: it bends harder for a moment and settles. */
function onTap(e) {
  if (material() !== "glass") return;
  const piece = controls.find((c) => c.el.contains(e.target));
  if (piece) return piece.ctl.wobble(1.8, 700);
  const msg = e.target.closest("#messages > .msg");
  if (msg && layer) layer.wobble(msg, 1.8, 700);
}

export function wireGlass() {
  $("view-chat").addEventListener("pointerdown", onTap);
  matchMedia("(max-width: 899px)").addEventListener("change", () => syncGlass());
}

// ------------------------------------------------------- the Look preview

let preview = null;

/** Settings → Look: the preview's story as a glass bubble over your photo (a WebGL layer of its own while Look is open). */
export function previewGlass(box) {
  preview?.destroy();
  preview = null;
  if (!box || material() !== "glass") return;
  const img = box.querySelector(".pv-img");
  const story = box.querySelector(".pv-story");
  if (!img || !story) return;
  const p = photo();
  preview = createGlassLayer(box, img, { before: box.querySelector(".pv-col") ?? story, bend: bendOf(), dim: bg().dim ?? 0.3, position: p?.position || "50% 50%" });
  preview.register(story, { radii: [18, 18, 18, 6] });
}

/** The preview follows the dim and bend sliders. */
export function previewFollow() {
  if (!preview) return;
  if (!preview.canvas?.isConnected) return previewGlass(null);
  preview.setWallpaper(null, { dim: bg().dim ?? 0.3 });
  preview.setBend(bendOf());
}

// ---------------------------------------------------- the developer FPS test

const devOn = (() => {
  try {
    const q = new URLSearchParams(location.search).get("dev");
    if (q !== null) localStorage.setItem("anoesia.dev", q === "0" ? "" : "1");
    return localStorage.getItem("anoesia.dev") === "1";
  } catch {
    return false;
  }
})();

let dev = null;

function devSync() {
  if (!devOn) return;
  if ((document.documentElement.dataset.view ?? "chat") !== "chat") {
    if (dev) dev.el.hidden = true;
    return;
  }
  if (dev) {
    dev.el.hidden = false;
    return;
  }
  const el = document.createElement("div");
  el.className = "glass-dev";
  el.innerHTML = `<button type="button" class="vfd press" aria-expanded="false" aria-controls="glass-dev-pop" title="Frames per second (developer)"><span data-fps>--</span><span class="vfd-u">fps</span></button>
    <div class="gd-pop raised" id="glass-dev-pop" hidden>
      <p class="eyebrow">FPS test</p>
      <p class="meta">Scrolls through the messages on the page and back for 6 seconds, with glass off and then on.</p>
      <button type="button" class="btn raised press" data-run>run the test</button>
      <div class="gd-out" role="status" aria-live="polite"></div>
    </div>`;
  document.body.append(el);
  const toggle = el.querySelector(".vfd");
  const pop = el.querySelector(".gd-pop");
  toggle.addEventListener("click", () => {
    pop.hidden = !pop.hidden;
    toggle.setAttribute("aria-expanded", String(!pop.hidden));
  });
  el.querySelector("[data-run]").addEventListener("click", (e) => runTest(e.currentTarget, el.querySelector(".gd-out")));
  dev = { el, stop: fpsMeter(el.querySelector("[data-fps]")) };
}

async function runTest(button, out) {
  const scroller = $("messages-scroll");
  if (scroller.scrollHeight - scroller.clientHeight < scroller.clientHeight) {
    out.innerHTML = `<p class="meta">This chat is too short to scroll much. Open a longer one.</p>`;
    return;
  }
  button.disabled = true;
  scroller.dataset.hold = "1"; // no messages added or let go while it scrolls (chat.js)
  out.innerHTML = `<p class="meta">Running… keep your hands off the screen.</p>`;
  const rows = [];
  const fmt = (n) => Math.round(n);
  try {
    for (const mode of ["lacquer", "glass"]) {
      forced = mode;
      syncGlass();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const s = await runFpsTest(scroller, { onFrame: () => layer?.draw() });
      rows.push([mode === "glass" ? "glass on" : "glass off", s]);
    }
  } finally {
    forced = null;
    delete scroller.dataset.hold;
    syncGlass();
    button.disabled = false;
  }
  const on = rows[1][1];
  const off = rows[0][1];
  const verdict = on.avg < 55 || on.low < 45 ? "Worth looking into: under 55 average or 45 low." : off.avg - on.avg > 4 ? "Glass costs more than a few FPS here." : "Passes: glass on is within a few FPS of glass off.";
  out.innerHTML = `<table class="gd-table"><thead><tr><th></th><th>avg</th><th>5% low</th></tr></thead><tbody>${rows
    .map(([name, s]) => `<tr><th>${name}</th><td>${fmt(s.avg)}</td><td>${fmt(s.low)}</td></tr>`)
    .join("")}</tbody></table><p class="meta">${escapeHtml(verdict)}${photo() ? "" : " No photo is set, so the bubbles' WebGL glass wasn't running."}</p>`;
}
