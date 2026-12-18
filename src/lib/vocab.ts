/**
 * Word Practice Companion logic: enriches tapped words from /api/vocab with
 * Orton-Gillingham phonics analysis, manages 3-star mastery progress, and
 * builds "Listen & Pick" quiz rounds.
 */

import { PATTERNS, patternLabel, studyWord, type PronDict, type SoundedWord } from "./phonics";
import { normalizeWord } from "./readinglog";

export type PracticeResult = "correct" | "hint" | "mastered" | "reset";
export type DeckFilter = "todo" | "repeated" | "mastered" | "all";

export interface VocabEntry {
  stars: number;
  practiced: number;
  lastPracticed: number;
  mastered: boolean;
}

export interface VocabProgress {
  words: Record<string, VocabEntry>;
  updated: number;
}

export interface RawVocabWord {
  norm: string;
  word: string;
  taps: number;
  sessions: number;
  repeated: boolean;
  books: string[];
  lastTapped: number;
  pats: string[];
  miss: string[];
  stars: number;
  practiced: number;
  lastPracticed: number;
  mastered: boolean;
  score: number;
}

export interface VocabResponse {
  generatedAt: number;
  days: number;
  total: number;
  words: RawVocabWord[];
}

export interface PracticeWord extends RawVocabWord {
  kind: "phonics" | "red" | "word";
  sounded: SoundedWord | null;
  /** True when the word is decodable and all of its patterns are taught (or no checklist is set). */
  canSoundOut: boolean;
  /** Every OG pattern this word teaches (from dictionary alignment, falling back to logged `pats`). */
  patterns: string[];
  /** Patterns in this word not yet ticked in the grown-up checklist. */
  missingPatterns: string[];
  syllableParts: string[];
  hintSummary: string;
}

export interface PatternOption {
  id: string;
  label: string;
  count: number;
}

export interface QuizRound {
  target: PracticeWord;
  choices: PracticeWord[];
}

const LOCAL_KEY = "read-aloud.vocab.progress.v1";

export function emptyEntry(): VocabEntry {
  return { stars: 0, practiced: 0, lastPracticed: 0, mastered: false };
}

export function cleanEntry(raw: Partial<VocabEntry> | null | undefined): VocabEntry {
  const starsRaw = typeof raw?.stars === "number" && Number.isFinite(raw.stars) ? Math.round(raw.stars) : 0;
  const practicedRaw = typeof raw?.practiced === "number" && Number.isFinite(raw.practiced) ? Math.round(raw.practiced) : 0;
  const lastRaw = typeof raw?.lastPracticed === "number" && Number.isFinite(raw.lastPracticed) ? Math.round(raw.lastPracticed) : 0;
  const mastered = Boolean(raw?.mastered) || starsRaw >= 3;
  return {
    stars: mastered ? 3 : Math.max(0, Math.min(3, starsRaw)),
    practiced: Math.max(0, practicedRaw),
    lastPracticed: Math.max(0, lastRaw),
    mastered,
  };
}

export function applyPracticeResult(cur: VocabEntry | undefined, result: PracticeResult, now = Date.now()): VocabEntry {
  const base = cleanEntry(cur);
  let { stars, practiced, mastered } = base;
  if (result === "correct") {
    stars = Math.min(3, stars + 1);
    practiced += 1;
    mastered = stars >= 3;
  } else if (result === "hint") {
    practiced += 1;
  } else if (result === "mastered") {
    stars = 3;
    practiced += 1;
    mastered = true;
  } else if (result === "reset") {
    stars = 0;
    mastered = false;
  }
  return { stars, practiced, lastPracticed: Math.round(now), mastered };
}

export function syllableStrings(sounded: SoundedWord | null, fallbackWord: string): string[] {
  if (!sounded || sounded.syllables.length <= 1) return [fallbackWord];
  const src = fallbackWord.length === sounded.word.length ? fallbackWord : sounded.word;
  return sounded.syllables.map((sy) => src.slice(sy.from, sy.to));
}

/** Format syllables for display without placing a dot right next to a hyphen ("half-sis · ter"). */
export function formatSyllables(sounded: SoundedWord | null, fallbackWord: string): string {
  const parts = syllableStrings(sounded, fallbackWord);
  if (parts.length <= 1) return parts[0] ?? fallbackWord;
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    out += out.endsWith("-") ? parts[i] : ` · ${parts[i]}`;
  }
  return out;
}

export function enrichWord(
  raw: RawVocabWord,
  dict: PronDict | null,
  progressOverride?: VocabEntry,
  known?: ReadonlySet<string> | readonly string[],
): PracticeWord {
  const entry = progressOverride ? cleanEntry(progressOverride) : cleanEntry(raw);
  const norm = normalizeWord(raw.norm || raw.word);
  const knownSet = known ? (known instanceof Set ? known : new Set(known)) : null;
  const hasChecklist = Boolean(knownSet);
  let sounded: SoundedWord | null = null;
  let canSoundOut = false;
  let patterns: string[] = Array.isArray(raw.pats) ? [...raw.pats] : [];
  let missingPatterns: string[] = [];
  let kind: "phonics" | "red" | "word" = "word";
  let hintSummary = "Tap the word to hear it clearly.";

  if (dict && norm) {
    const study = studyWord(norm, dict);
    if (study.sounded) {
      sounded = study.sounded;
      patterns = sounded.patterns;
      missingPatterns = hasChecklist ? sounded.patterns.filter((id) => !knownSet!.has(id)) : [];
      canSoundOut = missingPatterns.length === 0;
      if (canSoundOut) {
        kind = "phonics";
        const chunks = sounded.chunks.filter((c) => c.clips.length).map((c) => c.g);
        const syls = syllableStrings(sounded, raw.word);
        if (syls.length > 1) {
          hintSummary = `Syllables: ${formatSyllables(sounded, raw.word)}`;
        } else if (chunks.length > 1) {
          hintSummary = `Sounds: ${chunks.join(" · ")}`;
        } else {
          hintSummary = "One smooth sound — tap to hear it.";
        }
      } else {
        kind = "word";
        hintSummary = `Pattern not taught yet: ${missingPatterns.map(patternLabel).join("; ")}`;
      }
    } else if (study.why === "red") {
      kind = "red";
      hintSummary = "Red word — tricky spelling! Remember this one by sight.";
    } else if (study.why === "irregular") {
      hintSummary = "Tricky spelling — listen and picture the letters.";
    }
  } else if (raw.pats?.length) {
    hintSummary = `Patterns: ${raw.pats.slice(0, 3).map(patternLabel).join(", ")}`;
  }

  return {
    ...raw,
    norm,
    stars: entry.stars,
    practiced: entry.practiced,
    lastPracticed: entry.lastPracticed,
    mastered: entry.mastered,
    kind,
    sounded,
    canSoundOut,
    patterns,
    missingPatterns,
    syllableParts: syllableStrings(sounded, raw.word),
    hintSummary,
  };
}

export function enrichVocabWords(
  rawWords: RawVocabWord[],
  dict: PronDict | null,
  local?: VocabProgress,
  known?: ReadonlySet<string> | readonly string[],
): PracticeWord[] {
  const localWords = local?.words ?? {};
  const knownSet = known ? (known instanceof Set ? known : new Set(known)) : undefined;
  return rawWords.map((raw) => {
    const norm = normalizeWord(raw.norm || raw.word);
    const loc = localWords[norm];
    const useLocal = loc && loc.lastPracticed > (raw.lastPracticed || 0);
    return enrichWord(raw, dict, useLocal ? loc : undefined, knownSet);
  });
}

export function filterPracticeDeck(words: PracticeWord[], filter: DeckFilter, patternId?: string | null): PracticeWord[] {
  let list: PracticeWord[];
  if (filter === "mastered") list = words.filter((w) => w.mastered);
  else if (filter === "repeated") list = words.filter((w) => !w.mastered && w.repeated);
  else if (filter === "todo") list = words.filter((w) => !w.mastered);
  else list = [...words];
  if (patternId) {
    list = list.filter((w) => w.patterns.includes(patternId) || w.pats.includes(patternId));
  }
  return list;
}

/** OG patterns present in `words`, in teaching order with counts, for the pattern drill picker. */
export function availablePatterns(words: PracticeWord[]): PatternOption[] {
  const counts = new Map<string, number>();
  for (const w of words) {
    const seen = new Set([...w.patterns, ...w.pats]);
    for (const id of seen) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return PATTERNS.filter((p) => counts.has(p.id)).map((p) => ({
    id: p.id,
    label: p.label,
    count: counts.get(p.id)!,
  }));
}

/**
 * Pick one target word and up to (count - 1) distinct distractors for "Listen & Pick".
 * Prefers distractors with similar length or the same starting letter so the reader
 * looks closely at the whole word.
 */
export function pickQuizRound(
  deck: PracticeWord[],
  targetNorm?: string,
  count = 4,
  rng: () => number = Math.random,
): QuizRound | null {
  if (!deck.length) return null;
  const target =
    (targetNorm ? deck.find((w) => w.norm === targetNorm) : undefined) ??
    deck[Math.floor(rng() * deck.length)];
  const pool = deck.filter((w) => w.norm !== target.norm);
  const scored = pool.map((w) => {
    const sameStart = w.norm[0] === target.norm[0] ? 2 : 0;
    const lenDiff = Math.abs(w.norm.length - target.norm.length);
    const lenScore = lenDiff <= 2 ? 2 : lenDiff <= 4 ? 1 : 0;
    return { w, rank: sameStart + lenScore + rng() * 2.5 };
  });
  scored.sort((a, b) => b.rank - a.rank);
  const chosen = [target, ...scored.slice(0, Math.max(0, count - 1)).map((s) => s.w)];
  // Fisher-Yates shuffle
  for (let i = chosen.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
  }
  return { target, choices: chosen };
}

export function readLocalProgress(): VocabProgress {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "null") as Partial<VocabProgress> | null;
    if (!raw || typeof raw !== "object" || typeof raw.words !== "object" || !raw.words) {
      return { words: {}, updated: 0 };
    }
    const words: Record<string, VocabEntry> = {};
    for (const [k, v] of Object.entries(raw.words)) {
      const norm = normalizeWord(k);
      if (norm) words[norm] = cleanEntry(v);
    }
    return { words, updated: typeof raw.updated === "number" ? raw.updated : 0 };
  } catch {
    return { words: {}, updated: 0 };
  }
}

export function writeLocalProgress(progress: VocabProgress): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(progress));
  } catch {
    /* ignore storage failures */
  }
}

export async function recordPracticeResult(
  norm: string,
  result: PracticeResult,
  current?: VocabEntry,
): Promise<VocabEntry> {
  const now = Date.now();
  const next = applyPracticeResult(current, result, now);
  const local = readLocalProgress();
  local.words[norm] = next;
  local.updated = now;
  writeLocalProgress(local);
  try {
    const r = await fetch("/api/vocab-progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ word: norm, result, t: now }),
    });
    if (r.ok) {
      const data = (await r.json()) as { entry?: VocabEntry; updated?: number };
      if (data.entry) {
        local.words[norm] = cleanEntry(data.entry);
        local.updated = data.updated ?? now;
        writeLocalProgress(local);
        return local.words[norm];
      }
    }
  } catch {
    /* offline: local progress already saved */
  }
  return next;
}
