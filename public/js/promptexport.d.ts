// Types for promptexport.js (plain JS in the browser), for the tests.
import type { AssembledPrompt } from "../../src/prompt.ts";
export type HistoryMode = "full" | "placeholder" | "none";
export const HISTORY_MODES: HistoryMode[];
export function promptText(preview: Pick<AssembledPrompt, "blocks"> & { summarized?: number }, history?: HistoryMode): string;
export function promptFileName(chatName: string, now?: Date): string;
