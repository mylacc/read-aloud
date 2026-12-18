/**
 * The Orton-Gillingham hint ladder: what each tap on a word does when a book
 * has sound-it-out hints switched on.
 *
 *   tap 1  the word's grapheme chunks light up one by one, each with its sound;
 *          the whole word is not said
 *   tap 2  (same word, within about 10 s) a stronger hint: the word in syllables,
 *          or its sounds run together; when there is no stronger hint, the word
 *   last   the word itself, always
 *
 * A word is said on the first tap when sounding it out isn't the right help: a
 * name, a red word, a word that uses a pattern not yet taught, or one the
 * pronunciation dictionary doesn't know.
 *
 * Nothing here touches the page or plays audio (see ../hints.ts); it only decides.
 */

import { MISCLICK_MS } from "./misclicks";
import { PATTERNS, patternLabel, studyWord, type PronDict, type SayReason, type SoundedWord, type MarkTerms } from "./phonics";

/** One rung: the chunk sounds, the syllables, the sounds run together, or the word. */
export type HintKind = "sounds" | "syllables" | "blend" | "word";

/** A second tap on the same word counts as the next rung for this long after the last hint ended. */
export const LADDER_WINDOW_MS = 10000;
/** A word that is simply said: the same 4 s as books without hints, so its slower second tap is unchanged. */
export const REPEAT_WINDOW_MS = 4000;
/** Fewer sounds than this and running them together is just saying the word. */
const MIN_BLEND_SOUNDS = 3;

export interface HintProfile {
  /** Pattern ids ticked as known (see PATTERNS in phonics.ts). */
  known: string[];
  /** Hints before the word is said: 1 (sounds, word) or 2 (sounds, stronger hint, word). */
  maxSteps: 1 | 2;
  /** Short words that are said straight away glow for a moment first, so a tap meant for the word next to them can cancel it. */
  glowFirst: boolean;
  /** The second hint also shows what a teacher writes under the word: Cs and Vs, the split, syllable types, vowel marks. */
  marks: boolean;
  /** Whose words that card uses (see MARK_TERMS in phonics.ts). */
  terms: MarkTerms;
}

export const DEFAULT_PROFILE: HintProfile = { known: PATTERNS.map((p) => p.id), maxSteps: 2, glowFirst: false, marks: true, terms: "og" };

export interface WordPlan {
  /** What each tap does, in order. The last is always "word". */
  steps: HintKind[];
  /** Why the word is said on the first tap, when it is. */
  why?: SayReason;
  sounded: SoundedWord | null;
  /** The patterns needed to sound the word out (empty when it can't be). */
  patterns: string[];
  /** Those of them not ticked as known. */
  missing: string[];
}

/** Decide the ladder for one word (lower case, edge punctuation stripped). */
export function planWord(norm: string, dict: PronDict, profile: Pick<HintProfile, "known" | "maxSteps">, isName = false): WordPlan {
  const say = (why: SayReason, sounded: SoundedWord | null = null, missing: string[] = []): WordPlan => ({
    steps: ["word"],
    why,
    sounded,
    patterns: sounded?.patterns ?? [],
    missing,
  });
  if (isName) return say("name");
  const study = studyWord(norm, dict);
  if (study.why) return say(study.why, study.sounded);
  const sounded = study.sounded!;
  const known = new Set(profile.known);
  const missing = sounded.patterns.filter((p) => !known.has(p));
  if (missing.length) return say("pattern", sounded, missing);
  const steps: HintKind[] = ["sounds"];
  if (profile.maxSteps >= 2) {
    if (sounded.syllables.length > 1) steps.push("syllables");
    else if (sounded.chunks.filter((c) => c.clips.length).length >= MIN_BLEND_SOUNDS) steps.push("blend");
  }
  steps.push("word");
  return { steps, sounded, patterns: sounded.patterns, missing: [] };
}

/** What a grown-up is told about a tapped word: what the hints did with it, and why. */
export interface PlanNote {
  text: string;
  /** The unticked patterns that kept it from being sounded out; ticking them is all it takes. */
  missing: string[];
}

/**
 * Say in a sentence what a tap on this word does and why, for the grown-ups' settings: a word
 * that is said straight away looks the same on the page whether it is a name, a red word or
 * one lesson short of being sounded out ("animal's": schwa and 's not ticked), and only the
 * last of those is something a grown-up can change.
 */
export function explainPlan(word: string, plan: WordPlan): PlanNote {
  const quoted = `“${word}”`;
  if (!plan.why) {
    const sounds = plan.sounded!.chunks.filter((c) => c.clips.length).map((c) => c.g).join(" · ");
    const next = plan.steps.includes("syllables") ? ", then given in syllables" : plan.steps.includes("blend") ? ", then its sounds are run together" : "";
    return { text: `${quoted} is sounded out (${sounds})${next}, then said.`, missing: [] };
  }
  const said = `${quoted} was said, not sounded out`;
  if (plan.why === "pattern") {
    const n = plan.missing.length;
    const labels = plan.missing.map(patternLabel).join("; ");
    const need = n === 1 ? "a pattern that isn't ticked yet" : `${n} patterns that aren't ticked yet`;
    return { text: `${said}: it needs ${need}. ${labels}. With ${n === 1 ? "that" : "those"} ticked, it is sounded out.`, missing: plan.missing };
  }
  const because: Record<Exclude<SayReason, "pattern">, string> = {
    name: "it is a name in this book",
    red: "it is a red word, a common word whose spelling doesn't follow the patterns",
    irregular: "its spelling doesn't follow the patterns in the list",
    unmapped: "it isn't in the pronunciation dictionary (a name, a made-up word, a number or a misread)",
    ambiguous: "it can be said two ways, and the page doesn't say which",
    short: "it has only one sound, so there is nothing to blend",
  };
  return { text: `${said}: ${because[plan.why]}.`, missing: [] };
}

export interface LadderTap {
  /** Which rung this tap is, from 1. */
  step: number;
  kind: HintKind;
  /** A further tap on a word already being worked on (logged as a re-tap, not a new word tapped). */
  again: boolean;
  /** The same rung as the tap before: the word was already said, and this says it once more. */
  repeat: boolean;
  /** The tap before this one landed on a neighbouring word by mistake; this word's ladder carried on. */
  afterSlip: boolean;
}

interface Rung {
  key: string;
  step: number;
  /** When its window started: the tap, then the end of the hint's audio. */
  at: number;
  tappedAt: number;
  window: number;
}

/**
 * Which rung each tap is. One word is worked on at a time; the word before it
 * is remembered just long enough to tell a slip from a change of mind: tapping
 * word A, catching the word above or below it by mistake, and going straight
 * back to A carries A's ladder on, so the slip is never a hint step.
 */
export class HintLadder {
  private cur: Rung | null = null;
  private before: Rung | null = null;

  /**
   * `key` names the tapped word on screen. `nextTo(otherKey)` says whether that
   * other word sits on the line just above or below this one (a misclick's shape).
   */
  tap(key: string, plan: WordPlan, now: number, nextTo: (otherKey: string) => boolean = () => false): LadderTap {
    const window = plan.steps.length > 1 ? LADDER_WINDOW_MS : REPEAT_WINDOW_MS;
    const live = (r: Rung | null): boolean => !!r && r.key === key && now - r.at <= r.window;
    const cur = this.cur;
    let from: Rung | null = null;
    let afterSlip = false;
    if (live(cur)) from = cur;
    else if (live(this.before) && cur && now - cur.tappedAt <= MISCLICK_MS && nextTo(cur.key)) {
      from = this.before;
      afterSlip = true;
    }
    const step = from ? Math.min(from.step + 1, plan.steps.length) : 1;
    if (!from) this.before = cur && now - cur.at <= cur.window ? cur : null;
    else if (afterSlip) this.before = null;
    this.cur = { key, step, at: now, tappedAt: now, window };
    return { step, kind: plan.steps[step - 1], again: !!from, repeat: !!from && from.step === step, afterSlip };
  }

  /** The hint for the current word has finished playing: its window runs from now. */
  settle(now: number): void {
    if (this.cur) this.cur.at = Math.max(this.cur.at, now);
  }

  reset(): void {
    this.cur = this.before = null;
  }
}

/** A short word, for the glow-first delay: small on the page and easy to catch by mistake. */
export const SHORT_WORD_LETTERS = 3;
/** How long a short word glows before it is said, when that is switched on. */
export const GLOW_FIRST_MS = 300;

/** Should this tap glow first and speak a moment later? Only words that are said outright, and only short ones. */
export function glowsFirst(norm: string, kind: HintKind, profile: Pick<HintProfile, "glowFirst">): boolean {
  return profile.glowFirst && kind === "word" && norm.replace(/[^\p{L}]/gu, "").length <= SHORT_WORD_LETTERS;
}
