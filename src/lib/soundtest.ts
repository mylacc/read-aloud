/**
 * Common, everyday test words that together exercise all 47 phonogram sounds
 * in SOUNDS (lib/phonics.ts), so a grown-up can hear how each sound behaves
 * inside real words when selecting Orton-Gillingham patterns or auditioning a
 * phonogram voice pack.
 */

import { SOUNDS, studyWord, type PronDict, type SoundedWord } from "./phonics";

export interface TestWordEntry {
  word: string;
  /** Short focus note showing the main sounds/patterns this word exercises. */
  focus: string;
}

/**
 * 21 familiar words verified against public/pron.txt to decode cleanly and
 * cover every single one of the 47 clips in SOUNDS.
 */
export const SOUND_TEST_WORDS: TestWordEntry[] = [
  { word: "sunlit", focus: "Short vowels u, i · single consonants s, n, l, t" },
  { word: "jumping", focus: "Ending blend mp · digraph ng · j, m, p" },
  { word: "box", focus: "x (/ks/) · short o · b" },
  { word: "queen", focus: "qu (/kw/) · vowel team ee" },
  { word: "zipper", focus: "z · doubled pp · r-controlled er" },
  { word: "velvet", focus: "v · short e · unstressed schwa" },
  { word: "cowboy", focus: "Diphthongs ow (/ow/) and oy (/oy/) · hard c" },
  { word: "treasure", focus: "Voiced zh (-sure) · short ea · beginning blend tr" },
  { word: "feather", focus: "Voiced th (/dh/) · f · er" },
  { word: "tooth", focus: "Long oo (moon) · soft th" },
  { word: "chair", focus: "Digraph ch · r-controlled air" },
  { word: "shadow", focus: "Digraph sh · short a · long ow (/ō/)" },
  { word: "garden", focus: "r-controlled ar · hard g · schwa" },
  { word: "popcorn", focus: "r-controlled or · p, o, c" },
  { word: "driftwood", focus: "Short oo (book) · w · blends dr, ft" },
  { word: "lighthouse", focus: "igh (/ī/) · ou (/ow/) · h · silent e" },
  { word: "yellow", focus: "Initial y · doubled ll · ow (/ō/)" },
  { word: "cake", focus: "Silent e a_e (/ā/)" },
  { word: "cute", focus: "Silent e u_e (/ū/)" },
  { word: "hawk", focus: "Vowel team aw" },
  { word: "hear", focus: "r-controlled ear" },
];

export interface SoundGroupSpec {
  title: string;
  ids: string[];
}

/** Logical groupings of all 47 sounds for the soundboard view. */
export const SOUND_GROUPS: SoundGroupSpec[] = [
  {
    title: "Single consonants",
    ids: ["b", "d", "f", "g", "h", "j", "k", "l", "m", "n", "p", "r", "s", "t", "v", "w", "y", "z"],
  },
  {
    title: "Digraphs & consonant pairs",
    ids: ["ch", "sh", "th", "dh", "zh", "ng", "ks", "kw"],
  },
  {
    title: "Short vowels & schwa",
    ids: ["a", "e", "i", "o", "u", "uh"],
  },
  {
    title: "Long vowels & diphthongs",
    ids: ["ay", "ee", "ie", "oe", "yoo", "oo", "uu", "aw", "ow", "oy"],
  },
  {
    title: "R-controlled vowels",
    ids: ["er", "ar", "or", "air", "ear"],
  },
];

export interface SoundTestCoverage {
  words: { entry: TestWordEntry; sounded: SoundedWord }[];
  covered: Set<string>;
  missing: string[];
}

/** Resolve all test words against `dict` and report which sounds in SOUNDS are covered. */
export function resolveTestWords(dict: PronDict): SoundTestCoverage {
  const words: { entry: TestWordEntry; sounded: SoundedWord }[] = [];
  const covered = new Set<string>();
  for (const entry of SOUND_TEST_WORDS) {
    const study = studyWord(entry.word, dict);
    if (!study.sounded || study.why) continue;
    words.push({ entry, sounded: study.sounded });
    for (const chunk of study.sounded.chunks) {
      for (const clip of chunk.clips) covered.add(clip);
    }
  }
  const missing = SOUNDS.map((s) => s.id).filter((id) => !covered.has(id));
  return { words, covered, missing };
}
