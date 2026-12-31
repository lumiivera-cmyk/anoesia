// Types for find.js (plain JS in the browser), for the server and tests.
export function fold(text: string): string;
export function needleOf(query: string): string;
export function places(text: string, needle: string): number[];
export function readable(content: string, options?: { asterisks?: boolean }): string;
