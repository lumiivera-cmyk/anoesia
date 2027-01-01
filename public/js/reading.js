/**
 * Tap a Korean word in a story message to see how it sounds (hangul.js).
 *
 * Messages are drawn exactly as they were: nothing is wrapped or marked up
 * front. The tap itself says which word it landed on, so this costs nothing
 * until you use it. The popup is a light-dismiss popover: a tap anywhere
 * else, Esc or scrolling puts it away.
 */

import { $ } from "./core.js";
import { koreanWordAt, soundsOf } from "./hangul.js";

/** A finger may land this far outside the word, in px. */
const SLACK = 4;

/** The word showing, and what was showing when the current press began: { node, start } or null. */
let open = null;
let pressed = null;

/** The Korean word under a point, as a Range with its text, or null. */
function wordUnder(x, y) {
  const spot = document.caretPositionFromPoint?.(x, y);
  const range = spot ? null : document.caretRangeFromPoint?.(x, y);
  const node = spot?.offsetNode ?? range?.startContainer;
  if (node?.nodeType !== Node.TEXT_NODE || !node.parentElement.closest(".msg-body")) return null;
  const found = koreanWordAt(node.data, spot?.offset ?? range.startOffset);
  if (!found) return null;
  const word = document.createRange();
  word.setStart(node, found.start);
  word.setEnd(node, found.end);
  // The nearest letter isn't always under the finger: past the end of a line, say.
  const box = [...word.getClientRects()].find((r) => x >= r.left - SLACK && x <= r.right + SLACK && y >= r.top - SLACK && y <= r.bottom + SLACK);
  return box ? { node, start: found.start, word: found.word, range: word, box } : null;
}

function show(hit) {
  const pop = $("reading");
  const sounds = soundsOf(hit.word);
  pop.querySelector("[data-word]").textContent = hit.word;
  pop.querySelector("[data-sound]").textContent = sounds.join("");
  const split = pop.querySelector("[data-split]");
  split.textContent = sounds.join(" · ");
  split.hidden = sounds.length < 2;
  pop.showPopover();
  const size = pop.getBoundingClientRect();
  const left = Math.min(Math.max(8, (hit.box.left + hit.box.right - size.width) / 2), innerWidth - size.width - 8);
  // Above the word, where a finger doesn't cover it; below when there's no room.
  const above = hit.box.top - size.height - 8;
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(above >= 8 ? above : hit.box.bottom + 8)}px`;
  open = { node: hit.node, start: hit.start };
  if (globalThis.Highlight && CSS.highlights) CSS.highlights.set("reading", new Highlight(hit.range));
}

export function wireReading() {
  const pop = $("reading");
  if (!pop.showPopover) return; // an old browser: taps do what they did
  pop.addEventListener("toggle", (e) => {
    if (e.newState !== "closed" || pop.matches(":popover-open")) return;
    open = null;
    globalThis.CSS?.highlights?.delete("reading");
  });
  // The popover closes itself before the click arrives: remember what was open.
  document.addEventListener("pointerdown", () => (pressed = open), true);
  document.addEventListener("scroll", () => open && pop.hidePopover(), { capture: true, passive: true });
  // On the way down, so a tap on a word doesn't also open the message's menu.
  $("messages").addEventListener(
    "click",
    (e) => {
      const was = pressed;
      pressed = null;
      if (e.target.closest("button, a, summary, input, textarea, select") || !getSelection().isCollapsed) return;
      const hit = wordUnder(e.clientX, e.clientY);
      // With a word showing, a tap elsewhere (or on it again) only puts it away.
      if (!hit && !was) return;
      e.stopPropagation();
      if (hit && !(was && was.node === hit.node && was.start === hit.start)) show(hit);
    },
    true,
  );
}
