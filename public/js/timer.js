/**
 * The turn timer's control, in the scene menu and on the prompts page: how
 * many replies a block is sent for (src/turns.ts), and how it stands.
 * "Right now" and a chat's own text blocks can have one.
 */

import { escapeHtml } from "./core.js";

/** The lengths offered. Any other (the agent can set one) is listed while it's in use. */
const LENGTHS = [1, 2, 3, 5, 10, 20];

export const canBeTimed = (b) => b.kind === "text" || (b.kind === "note" && b.title === "Right now");
export const ranOut = (b) => b.timer !== null && b.left === 0;

const lengthLabel = (n) => (n === 1 ? "next reply only" : `next ${n} replies`);

/** Where the count stands, in a few words ("" with no timer). */
export function timerLine(b) {
  if (b.timer === null) return "";
  if (ranOut(b)) return "timer done, not sent";
  return b.timer === 1 ? "then it stops" : `${b.left} left`;
}

export function timerHtml(b, name) {
  const lengths = b.timer === null || LENGTHS.includes(b.timer) ? LENGTHS : [...LENGTHS, b.timer].sort((x, y) => x - y);
  const options = [`<option value="" ${b.timer === null ? "selected" : ""}>every reply</option>`, ...lengths.map((n) => `<option value="${n}" ${b.timer === n ? "selected" : ""}>${lengthLabel(n)}</option>`)];
  return `<div class="timer${ranOut(b) ? " is-done" : ""}" data-timer-of="${b.id}">
    <label class="meta" for="timer-${b.id}">sent with</label>
    <span class="sunk select-well"><select id="timer-${b.id}" data-timer="${b.id}" aria-label="${escapeHtml(name)} is sent with">${options.join("")}</select></span>
    <span class="meta timer-line" role="status">${timerLine(b)}</span>
    ${ranOut(b) ? `<button type="button" class="btn ghost press" data-timer-again="${b.id}">send again</button>` : ""}
  </div>`;
}

/** The timer a change or a click asks for: { id, timer }, or null when it isn't about one. `blocks` finds the length to start again. */
export function timerAsked(e, blocks) {
  const select = e.type === "change" && e.target.closest("[data-timer]");
  if (select) return { id: select.dataset.timer, timer: select.value ? Number(select.value) : null };
  const again = e.type === "click" && e.target.closest("[data-timer-again]");
  return again ? { id: again.dataset.timerAgain, timer: blocks.find((b) => b.id === again.dataset.timerAgain)?.timer ?? null } : null;
}
