/**
 * The prompt as plain text, for "export prompt" on the prompts page: to
 * copy, save as a file, or read in one piece. Plain functions, no page.
 */

/** What to do with the chat's messages: all of them, a [chat history] line in their place, or nothing. */
export const HISTORY_MODES = ["full", "placeholder", "none"];

const count = (n) => `${n} message${n === 1 ? "" : "s"}`;

/**
 * Every block of a preview (src/prompt.ts AssembledPrompt), in send order,
 * each under a `===== role · name =====` line (so it can't be mistaken for a
 * card's own `##` headings). Only the messages change with `history`: blocks
 * set at a depth stay where they sit, so a placeholder can appear on both
 * sides of one.
 */
export function promptText(preview, history = "full") {
  const parts = [];
  let run = 0;
  let older = preview.summarized ?? 0;
  const endRun = () => {
    if (!run) return;
    const covered = older ? `, after ${older} older covered by Story so far` : "";
    parts.push(`[chat history: ${count(run)}${covered}]`);
    run = 0;
    older = 0;
  };
  for (const b of preview.blocks) {
    // "start" stands in for the messages when there are none yet.
    const isChat = b.source.startsWith("message:") || b.source === "start";
    if (isChat && history === "none") continue;
    if (isChat && history === "placeholder") {
      if (b.source === "start") parts.push("[chat history: no messages yet]");
      else run++;
      continue;
    }
    endRun();
    const depth = b.depth === undefined ? "" : ` · depth ${b.depth}`;
    parts.push(`===== ${b.role} · ${b.label.replace(/: /, " · ")}${depth} =====\n\n${b.content}`);
  }
  endRun();
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

/** The file's name: the chat's, made safe, and the day. */
export function promptFileName(chatName, now = new Date()) {
  const name = chatName.replace(/[^\p{L}\p{M}\p{N}_\- ]+/gu, "").trim().replace(/\s+/g, "-").slice(0, 60) || "chat";
  const two = (n) => String(n).padStart(2, "0");
  return `${name}-prompt-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}.txt`;
}
