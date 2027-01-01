/** Korean words as they sound (public/js/hangul.js). */

import { describe, expect, test } from "bun:test";
import { koreanWordAt, romanize, soundsOf } from "../public/js/hangul.js";

const all = (pairs: Record<string, string>) => {
  for (const [word, sound] of Object.entries(pairs)) expect(`${word} ${romanize(word)}`).toBe(`${word} ${sound}`);
};

describe("romanizing", () => {
  test("plain words", () =>
    all({ 안녕하세요: "annyeonghaseyo", 사랑해: "saranghae", 언니: "eonni", 한국어: "hangugeo", 영어: "yeongeo", 괜찮아: "gwaenchana", 빨리: "ppalli", 왜: "wae", 서울: "seoul", 의사: "uisa", 진우: "jinu", 루미: "rumi" }));
  test("an ending moves to an empty start", () =>
    all({ 있어: "isseo", 없어: "eopseo", 읽어: "ilgeo", 앉아: "anja", 값이: "gapsi", 부엌에: "bueoke", 맛있다: "masitda", 밖에: "bakke", 젊은: "jeolmeun" }));
  test("endings that go nasal, and l and n", () =>
    all({ 합니다: "hamnida", 감사합니다: "gamsahamnida", 미안합니다: "mianhamnida", 국물: "gungmul", 있는: "inneun", 없는: "eomneun", 읽는: "ingneun", 밟는: "bamneun", 독립: "dongnip", 종로: "jongno", 신라: "silla", 설날: "seollal", 한라산: "hallasan", 몰라: "molla" }));
  test("h joins, or goes", () =>
    all({ 좋아: "joa", 좋고: "joko", 좋다: "jota", 좋네: "jonne", 좋습니다: "joseumnida", 않다: "anta", 않아: "ana", 않는: "anneun", 많이: "mani", 싫어: "sireo", 싫다: "silta", 뚫는: "ttulleun", 못해: "motae", 축하해: "chukahae", 입학: "ipak", 밝히다: "balkida", 밟히다: "balpida", 앉히다: "anchida", 맞혀: "machyeo", 전화: "jeonhwa", 비슷한: "biseutan", 착하다: "chakada" }));
  test("t and d soften before i", () =>
    all({ 같이: "gachi", 굳이: "guji", 끝이: "kkeuchi", 붙여: "buchyeo", 붙였어: "buchyeosseo", 닫혀: "dachyeo", 닫힌: "dachin", 묻히다: "muchida", 같아: "gata", 어디: "eodi" }));
  test("doubled endings before a consonant", () => all({ 읽고: "ilgo", 닭고기: "dakgogi", 밟다: "bapda", 넓다: "neolda", 삶: "sam", 꽃: "kkot", 앞: "ap", 부엌: "bueok" }));
  test("joined words from the list", () => all({ 꽃잎: "kkonnip", 나뭇잎이: "namunnipi", 맛없어: "madeopseo", 서울역: "seoullyeok", 첫인상: "cheodinsang" }));
  test("letters on their own, and decomposed Hangul", () => {
    all({ ㅋㅋ: "keukeu", ㅠㅠ: "yuyu", 아ㅋ: "akeu" });
    expect(romanize("같이".normalize("NFD"))).toBe("gachi");
  });
  test("syllable by syllable", () => expect(soundsOf("한국어")).toEqual(["han", "gu", "geo"]));
  test("every syllable, and every pair of ending and start, comes out as letters", () => {
    for (let i = 0; i < 11172; i++) expect(romanize(String.fromCharCode(0xac00 + i))).toMatch(/^[a-z]+$/);
    for (let t = 0; t < 28; t++) for (let l = 0; l < 19; l++) for (const v of [0, 6, 20]) expect(romanize(String.fromCharCode(0xac00 + t, 0xac00 + l * 588 + v * 28))).toMatch(/^[a-z]+$/);
  });
});

test("finding the word at a place", () => {
  const text = "“언니, 같이 가.” Mira";
  expect(koreanWordAt(text, 2)?.word).toBe("언니");
  expect(koreanWordAt(text, 3)?.word).toBe("언니");
  expect(koreanWordAt(text, 5)?.word).toBe("같이");
  expect(koreanWordAt(text, 14)).toBe(null);
});
