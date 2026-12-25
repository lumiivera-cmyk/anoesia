/**
 * How the scene menu draws the chat's lore notes (src/lore.ts): one row
 * each with whether it's awake and what woke it; opened, its name, text,
 * cue words, how it wakes, how long it stays and who knows it.
 */

import { cardById, escapeHtml, gem, state } from "./core.js";
import { icon } from "./icons.js";

const WAKE_CHOICES = [
  ["cue", "on a cue"],
  ["on", "always"],
  ["off", "off"],
];

/** Whether a note goes with the next reply, and why, in a few words. */
export function loreState(n) {
  if (n.parked) return "held back · written after the point you went back to";
  if (n.wake === "off") return "off";
  if (!n.content.trim()) return "empty, nothing to send";
  if (n.wake === "on") return "always on";
  if (!n.awake) return "asleep";
  if (n.by === "right now") return `awake · “${n.cue}” is in Right now`;
  const at = state.messages.findIndex((m) => m.id === n.messageId);
  return `awake · “${n.cue}”${at >= 0 ? ` in message ${at + 1}` : ""} · ${n.left} more turn${n.left === 1 ? "" : "s"}`;
}

/** Whether a note goes with the next reply. */
export const isAwake = (n) => n.awake && Boolean(n.content.trim());

/** Under "who knows it": what the choice means. */
function knownHint(n) {
  if (n.known === null) return "Not said: only the narrator has it, and nobody is assumed to know.";
  if (n.known === "everyone") return "Common knowledge.";
  return "Only them. The narrator is told no other character knows.";
}

/** One note. `value(field)` is what's typed in a field now; `saved` is its saving line. */
export function loreHtml(n, { open, value, saved }) {
  const name = escapeHtml(n.name);
  const head = `<button type="button" class="sc-lore-row press" data-lore-open="${n.id}" aria-expanded="${open}">
      <span class="sc-lore-dot" aria-hidden="true"></span>
      <span class="sc-text"><span class="sc-n">${name}</span><span class="meta" data-lore-state="${n.id}">${escapeHtml(loreState(n))}</span></span>${icon.right(16)}</button>`;
  const cls = `sc-lore${isAwake(n) ? " is-awake" : ""}${n.wake === "off" || n.parked ? " is-off" : ""}`;
  if (!open) return `<li class="${cls}" data-lore="${n.id}">${head}</li>`;
  const cast = (state.chat?.cast ?? []).map(cardById).filter((c) => c && c.isCharacter && !c.isPersona);
  // Someone who knows it but isn't one of those (out of the cast now, or not a character) still shows, to take off.
  const knowers = Array.isArray(n.known) ? n.known : [];
  const people = [...cast, ...knowers.filter((id) => !cast.some((c) => c.id === id)).map(cardById).filter(Boolean)];
  const knows = (id) => knowers.includes(id);
  return `<li class="${cls} is-open" data-lore="${n.id}">${head}
    <div class="sc-lore-body">
      <label class="field-label" for="lore-n-${n.id}">name</label>
      <input class="sunk sc-lore-in" id="lore-n-${n.id}" data-text="${n.id}:name" value="${escapeHtml(value("name"))}" maxlength="100" autocomplete="off" />
      <label class="field-label" for="lore-c-${n.id}">what's true now</label>
      <textarea class="sunk" id="lore-c-${n.id}" data-text="${n.id}:content" rows="2" maxlength="2000" placeholder="one to three sentences · empty isn't sent">${escapeHtml(value("content"))}</textarea>
      <label class="field-label" for="lore-w-${n.id}">also wakes on</label>
      <input class="sunk sc-lore-in" id="lore-w-${n.id}" data-text="${n.id}:cues" value="${escapeHtml(value("cues"))}" autocomplete="off" placeholder="other names or words, with commas" />
      <div class="sc-lore-seg sunk" role="group" aria-label="When ${name} is sent">${WAKE_CHOICES.map(
        ([wake, label]) => `<button type="button" class="press" data-lore-wake="${wake}" aria-pressed="${!n.parked && n.wake === wake}">${label}</button>`,
      ).join("")}</div>
      ${
        n.wake === "cue"
          ? `<span class="depth" role="group" aria-label="Turns it stays after the last mention"><span class="meta">turns it stays after a mention</span>
        <button type="button" class="step press" data-lore-stay="-1" aria-label="One turn fewer" aria-disabled="${n.stay <= 1}">−</button>
        <span class="dn">${n.stay}</span>
        <button type="button" class="step press" data-lore-stay="1" aria-label="One turn more" aria-disabled="${n.stay >= 50}">+</button></span>`
          : ""
      }
      <span class="field-label" id="lore-k-${n.id}">who knows it</span>
      <div class="bm-holders" role="group" aria-labelledby="lore-k-${n.id}">
        <button type="button" class="chip raised press bm-holder" data-lore-knows="everyone" aria-pressed="${n.known === "everyone"}">everyone</button>
        ${people.map((c) => `<button type="button" class="chip raised press bm-holder" data-lore-knows="${c.id}" aria-pressed="${knows(c.id)}">${gem(c, 22)}${escapeHtml(c.name)}</button>`).join("")}
      </div>
      <p class="meta sc-lore-hint">${knownHint(n)}</p>
      <div class="sc-lore-foot">${saved}<button type="button" class="ghost press ib sc-del" data-lore-remove="${n.id}" aria-label="Remove ${name}" title="Remove">${icon.trash(18)}</button></div>
    </div></li>`;
}
