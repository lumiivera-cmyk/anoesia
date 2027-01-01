// Types for hangul.js (plain JS in the browser), for the tests.
export function koreanWordAt(text: string, offset: number): { start: number; end: number; word: string } | null;
export function soundsOf(word: string): string[];
export function romanize(word: string): string;
