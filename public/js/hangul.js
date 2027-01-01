/**
 * How a Korean word sounds, in Latin letters: Revised Romanization, the
 * standard spelling (annyeong, hamnida). It follows the sounds, not the
 * letters, because syllables change each other: 합니다 is hamnida, 같이 is
 * gachi, 좋아 is joa. As the standard has it, tensed sounds aren't marked
 * (먹다 is meokda) and ㅢ is always ui. Where the standard keeps the h of a
 * noun for the eye (축하, chukha), this writes what you hear: chuka.
 *
 * Rules can't know everything: where two words are joined into one, an n
 * can appear from nowhere (꽃잎, kkonnip). The common ones are listed.
 */

const L = [..."ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"];
const V = [..."ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"];
const T = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];

const ONSET = { ㄱ: "g", ㄲ: "kk", ㄴ: "n", ㄷ: "d", ㄸ: "tt", ㄹ: "r", ㅁ: "m", ㅂ: "b", ㅃ: "pp", ㅅ: "s", ㅆ: "ss", ㅇ: "", ㅈ: "j", ㅉ: "jj", ㅊ: "ch", ㅋ: "k", ㅌ: "t", ㅍ: "p", ㅎ: "h" };
const VOWEL = Object.fromEntries("a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i".split(" ").map((r, i) => [V[i], r]));
const CODA = { "": "", ㄱ: "k", ㄴ: "n", ㄷ: "t", ㄹ: "l", ㅁ: "m", ㅂ: "p", ㅇ: "ng" };

/** Two-letter endings. */
const PAIR = { ㄳ: "ㄱㅅ", ㄵ: "ㄴㅈ", ㄶ: "ㄴㅎ", ㄺ: "ㄹㄱ", ㄻ: "ㄹㅁ", ㄼ: "ㄹㅂ", ㄽ: "ㄹㅅ", ㄾ: "ㄹㅌ", ㄿ: "ㄹㅍ", ㅀ: "ㄹㅎ", ㅄ: "ㅂㅅ" };
/** The seven sounds a syllable can end in, and the endings that become each. */
const ENDS = {};
for (const [sound, letters] of Object.entries({ ㄱ: "ㄱㄲㅋㄳㄺ", ㄴ: "ㄴㄵㄶ", ㄷ: "ㄷㅅㅆㅈㅊㅌㅎ", ㄹ: "ㄹㄼㄽㄾㅀ", ㅁ: "ㅁㄻ", ㅂ: "ㅂㅍㅄㄿ", ㅇ: "ㅇ" })) for (const c of letters) ENDS[c] = sound;
const NASAL = { ㄱ: "ㅇ", ㄷ: "ㄴ", ㅂ: "ㅁ" };
/** What ㄱ ㄷ ㅂ ㅈ become when they meet an ㅎ. */
const BREATHY = { ㄱ: "ㅋ", ㄷ: "ㅌ", ㅂ: "ㅍ", ㅈ: "ㅊ" };

/** Joined words the rules would get wrong, written the way they're said. */
const SAID = [
  ["맛없", "마덦"], ["멋없", "머덦"], ["첫인", "처딘"], ["못알", "모달"], ["못움", "모둠"],
  ["꽃잎", "꼰닢"], ["깻잎", "깬닢"], ["나뭇잎", "나문닢"], ["색연필", "생년필"], ["담요", "담뇨"], ["한여름", "한녀름"],
  ["집안일", "지반닐"], ["무슨일", "무슨닐"], ["볼일", "볼릴"], ["할일", "할릴"], ["알약", "알략"], ["물약", "물략"], ["서울역", "서울력"],
  ["솜이불", "솜니불"], ["식용유", "시굥뉴"], ["판단력", "판단녁"], ["결단력", "결단녁"], ["공권력", "공꿘녁"], ["생산량", "생산냥"],
];

const SYLLABLES = "\\u1100-\\u11ff\\u3131-\\u3163\\uac00-\\ud7a3";
const WORD = new RegExp(`[${SYLLABLES}]+`, "g");

/** The Korean word at `offset` in `text` (touching either end of it counts), or null. */
export function koreanWordAt(text, offset) {
  for (const m of text.matchAll(WORD)) {
    const end = m.index + m[0].length;
    if (m.index <= offset && offset <= end) return { start: m.index, end, word: m[0] };
  }
  return null;
}

/** A word's sound, one string per syllable: 안녕 → ["an", "nyeong"]. Anything not Korean is left as it is. */
export function soundsOf(word) {
  let text = String(word).normalize("NFC");
  for (const [spelt, said] of SAID) text = text.replaceAll(spelt, said);
  const parts = [...text].map((ch) => {
    const n = ch.charCodeAt(0) - 0xac00;
    if (n < 0 || n > 11171) return { raw: loose(ch) };
    return { ch, l: L[Math.floor(n / 588)], v: V[Math.floor((n % 588) / 28)], t: T[n % 28] };
  });
  parts.forEach((s, i) => {
    if (s.raw === undefined) meet(s, parts[i + 1]?.raw === undefined ? parts[i + 1] : undefined);
  });
  return parts.map((s, i) => {
    if (s.raw !== undefined) return s.raw;
    // ㄹ after ㄹ is a long l: 설날, seollal.
    const onset = s.l === "ㄹ" && parts[i - 1]?.t === "ㄹ" ? "l" : ONSET[s.l];
    return onset + VOWEL[s.v] + CODA[s.t];
  });
}

export const romanize = (word) => soundsOf(word).join("");

/** A letter on its own, as in ㅋㅋㅋ or ㅠㅠ: a consonant is said with a short "eu". */
function loose(ch) {
  if (VOWEL[ch]) return VOWEL[ch];
  return [...(PAIR[ch] ?? ch)].map((c) => (ONSET[c] ? `${ONSET[c]}eu` : c === "ㅇ" ? "eu" : c)).join("");
}

/** Settle how syllable `a` ends, and what that does to how `b` (the next one, if any) starts. */
function meet(a, b) {
  let t = a.t;
  if (!t) return;
  if (!b) {
    a.t = ENDS[t];
    return;
  }
  const [stay, last] = PAIR[t] ?? ["", t];
  // 이, 히 and 여, 혀 (bare, or 였, 혔) turn a ㄷ or ㅌ before them into ㅈ or ㅊ.
  const soft = b.v === "ㅣ" || (b.v === "ㅕ" && (b.t === "" || b.t === "ㅆ"));

  if (b.l === "ㅇ") {
    if (t === "ㅇ") return;
    // The ending moves over to the empty start; an ㅎ just goes: 좋아, joa.
    a.t = stay;
    if (last !== "ㅎ") b.l = soft && last === "ㄷ" ? "ㅈ" : soft && last === "ㅌ" ? "ㅊ" : last;
    else if (stay) [a.t, b.l] = ["", stay];
    return;
  }
  if (last === "ㅎ") {
    if (BREATHY[b.l] && b.l !== "ㅂ") {
      a.t = stay;
      b.l = BREATHY[b.l];
      return;
    }
    if (b.l === "ㅅ" || b.l === "ㅎ") {
      a.t = stay;
      return;
    }
  } else if (b.l === "ㅎ") {
    const sound = last === "ㅈ" && soft ? "ㅈ" : t === "ㄵ" ? "ㅈ" : ENDS[last];
    if (BREATHY[sound]) {
      a.t = t === "ㅄ" || t === "ㄳ" ? "" : stay;
      b.l = t === "ㅄ" ? "ㅍ" : t === "ㄳ" ? "ㅋ" : soft && last === "ㄷ" ? "ㅊ" : BREATHY[sound];
      return;
    }
  }

  // 읽고 is ilgo, but the nouns keep their k: 닭고기, dakgogi. 밟다 is bapda.
  if (t === "ㄺ" && b.l === "ㄱ" && !"닭흙칡".includes(a.ch)) t = "ㄹ";
  else if (a.ch === "밟") t = "ㅂ";
  else t = ENDS[t];
  if (b.l === "ㄹ" && t !== "ㄹ") {
    if (t === "ㄴ") t = "ㄹ";
    else b.l = "ㄴ";
  } else if (b.l === "ㄴ" && t === "ㄹ") b.l = "ㄹ";
  if (NASAL[t] && (b.l === "ㄴ" || b.l === "ㅁ")) t = NASAL[t];
  a.t = t;
}
