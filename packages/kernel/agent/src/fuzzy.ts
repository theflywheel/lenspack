// Finding a value from how a person wrote or said it. A name typed with no accents, heard by speech-to-text, or
// spelt from memory rarely matches the data letter for letter. These functions compare names loosely, and only
// ever over a list of values the caller was already allowed to read: they rank what is there, they never fetch.

const FOLDED: Record<string, string> = { "œ": "oe", "æ": "ae", "ß": "ss", "ø": "o", "đ": "d", "ł": "l", "ı": "i" };

/**
 * A value as loose matching compares it: no Latin accents, lower case, letters and digits only, one space between
 * words. "Clinique Sainte-Marie" and "clinique  sainte marie" are the same here. Marks in other scripts (Devanagari
 * vowel signs) are part of the letter and stay.
 */
export function normaliseValue(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/([A-Za-z])[̀-ͯ]+/g, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[œæßøđłı]/g, (c) => FOLDED[c]!)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

const wordsOf = (s: string) => {
  const n = normaliseValue(s);
  return n ? n.split(" ") : [];
};

/**
 * A rough key for how a word sounds in French or English, so two spellings of the same sound meet: c, k and q are
 * one sound, as are ch and sh, ph and f; a doubled letter is one letter; a silent final e, s, t, d, x, z or p goes;
 * and after the first letter, vowels go. Only for words in plain Latin letters (after normaliseValue); any other
 * word is its own key. With `endings` false, a final letter is kept: for the start of a word, where it is not final.
 */
export function soundKey(word: string, endings = true): string {
  if (!/^[a-z]+$/.test(word)) return word;
  let w = word
    .replace(/ph/g, "f")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/g(?=[eiy])/g, "j")
    .replace(/qu|ck|q/g, "k")
    .replace(/[cs]h/g, "9")
    .replace(/c/g, "k")
    .replace(/x/g, "ks")
    .replace(/z/g, "s")
    .replace(/y/g, "i")
    .replace(/h/g, "");
  if (endings && w.length > 3) w = w.replace(/e+$/, "");
  if (endings && w.length > 3) w = w.replace(/[stdxzp]$/, "");
  w = w.replace(/(.)\1+/g, "$1");
  if (!w) return word;
  const first = /[aeiou]/.test(w[0]!) ? "a" : w[0]!;
  return first + w.slice(1).replace(/[aeiou]/g, "");
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}

/** How alike two normalised words are, from 0 to 1: the same, the same sound, the start of it, or a few letters off. */
export function wordLikeness(q: string, c: string): number {
  if (q === c) return 1;
  const kq = soundKey(q);
  const kc = soundKey(c);
  if (kq.length >= 2 && kq === kc) return 0.9;
  if (q.length >= 3 && c.startsWith(q)) return 0.85;
  // The start of a word, by sound ("Cocop…" for "Kokop…"): its last letter is not a silent ending.
  const start = soundKey(q, false);
  if (q.length >= 4 && start.length >= 3 && kc.startsWith(start)) return 0.8;
  const spelt = 1 - editDistance(q, c) / Math.max(q.length, c.length);
  // A sound one letter off counts for less than a spelling one letter off: short keys are easily alike.
  const sounded = kq.length >= 3 ? 1 - editDistance(kq, kc) / Math.max(kq.length, kc.length) - 0.1 : 0;
  return Math.max(spelt, sounded);
}

/** A word this alike (or more) counts as matching. */
export const WORD_MATCH = 0.75;
/** A value this alike (or more), over the words that tell values apart, is a close match. */
export const VALUE_MATCH = 0.7;

/**
 * The values in `candidates` closest to `text`, best first, at most `max`. A value qualifies when the text's most
 * telling word (the one fewest values share) matches one of its words, and the text's words match its words well
 * overall. Words many values share ("centre", "clinic") count for less than rare ones, so "central clinic Kabakoro"
 * ranks the one Kabakoro first rather than every central clinic. A short word that matches no value ("the", "de") is
 * left out. A longer one that matches no value is left out only when the words that do match pick out a few values;
 * otherwise the part of the name that tells values apart is not here, and nothing is offered. Values that contain the
 * text exactly are not special here: look for those first.
 */
export function closeValues(text: string, candidates: readonly string[], max = 5): string[] {
  const asked = wordsOf(text);
  if (!asked.length || !candidates.length || max < 1) return [];
  const words = candidates.map(wordsOf);
  // For each candidate, how well each asked word is matched by its best word.
  const best = words.map((ws) => asked.map((q) => ws.reduce((m, c) => Math.max(m, wordLikeness(q, c)), 0)));
  const shared = asked.map((_, i) => best.filter((b) => b[i]! >= WORD_MATCH).length);
  const useful = asked.map((_, i) => i).filter((i) => shared[i]! > 0);
  if (!useful.length) return [];
  // The most telling word: the one fewest values share, preferring a real word over "de" or "of".
  const telling = [...useful].sort((a, b) => Number(asked[a]!.length < 3) - Number(asked[b]!.length < 3) || shared[a]! - shared[b]! || asked[b]!.length - asked[a]!.length)[0]!;
  const unmatched = asked.some((w, i) => shared[i] === 0 && w.length >= 4);
  if (unmatched && shared[telling]! > Math.max(2, candidates.length / 20)) return [];
  const n = candidates.length;
  const weight = (i: number) => Math.log(1 + n / shared[i]!) * (asked[i]!.length < 3 ? 0.25 : 1);
  const total = useful.reduce((s, i) => s + weight(i), 0);
  const scored: { value: string; score: number; extra: number; at: number }[] = [];
  candidates.forEach((value, at) => {
    const b = best[at]!;
    if (b[telling]! < WORD_MATCH) return;
    const score = useful.reduce((s, i) => s + weight(i) * b[i]!, 0) / total;
    if (score >= VALUE_MATCH) scored.push({ value, score, extra: Math.max(0, words[at]!.length - asked.length), at });
  });
  // Ties: the value with fewer words besides the ones asked, then the one listed first (the most common).
  scored.sort((a, b) => b.score - a.score || a.extra - b.extra || a.at - b.at);
  return [...new Set(scored.map((s) => s.value))].slice(0, max);
}
