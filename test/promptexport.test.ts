/** Export prompt: the prompt as text, with the chat's messages, a placeholder, or neither. */

import { describe, expect, test } from "bun:test";
import { promptFileName, promptText } from "../public/js/promptexport.js";
import type { SentBlock } from "../src/prompt.ts";

const blocks: SentBlock[] = [
  { label: "Main prompt", source: "settings", role: "system", content: "You are the narrator." },
  { label: "Ada Vale: Description", source: "card:a", role: "system", content: "## Ada Vale\n\nA singer." },
  { label: "Hana", source: "message:1", role: "user", content: "Hello?" },
  { label: "Narrator", source: "message:2", role: "assistant", content: "Ada looks up." },
  { label: "Match my pace", source: "block:p", role: "user", content: "Keep it short.", depth: 1 },
  { label: "Hana", source: "message:3", role: "user", content: "Long day?" },
  { label: "After", source: "block:z", role: "system", content: "Stay in scene." },
];

describe("promptText", () => {
  test("full: every block and message, in order, under its role and name", () => {
    const text = promptText({ blocks }, "full");
    expect(text).toStartWith("===== system · Main prompt =====\n\nYou are the narrator.\n\n===== system · Ada Vale · Description =====\n\n## Ada Vale");
    expect(text).toContain("===== assistant · Narrator =====\n\nAda looks up.");
    expect(text).toContain("===== user · Match my pace · depth 1 =====");
    expect(text).not.toContain("[chat history");
  });

  test("placeholder: a line for each stretch of messages, around a block with a depth", () => {
    const text = promptText({ blocks, summarized: 20 }, "placeholder");
    expect(text).not.toContain("Ada looks up.");
    expect(text).not.toContain("Long day?");
    const at = ["A singer.", "[chat history: 2 messages, after 20 older covered by Story so far]", "Keep it short.", "[chat history: 1 message]", "Stay in scene."].map((s) => text.indexOf(s));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test("none: only the blocks", () => {
    const text = promptText({ blocks }, "none");
    expect(text.match(/=====\n/g)).toHaveLength(4);
    expect(text).not.toContain("Hello?");
    expect(text).not.toContain("[chat history");
  });

  test("a chat with no messages yet, and an empty prompt", () => {
    const start: SentBlock = { label: "Start (no messages yet)", source: "start", role: "user", content: "(Begin the scene.)" };
    expect(promptText({ blocks: [start] }, "full")).toContain("(Begin the scene.)");
    expect(promptText({ blocks: [start] }, "placeholder")).toBe("[chat history: no messages yet]\n");
    expect(promptText({ blocks: [start] }, "none")).toBe("");
  });
});

test("promptFileName keeps letters of any alphabet and drops what a file name can't hold", () => {
  const day = new Date(2027, 0, 1);
  expect(promptFileName("New chat: branch / 22", day)).toBe("New-chat-branch-22-prompt-2027-01-01.txt");
  expect(promptFileName("혼문", day)).toBe("혼문-prompt-2027-01-01.txt");
  expect(promptFileName("???", day)).toBe("chat-prompt-2027-01-01.txt");
});
