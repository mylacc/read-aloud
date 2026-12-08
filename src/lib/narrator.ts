/**
 * Narrator voice for tapped words: clips of an audiobook's narrator, made
 * offline by tools/narrator and stored next to a server book in narrator/.
 *
 * Two kinds of clip:
 * - word list ("words"): one best clip per distinct word, from anywhere in the
 *   audiobook. Works even when the book's text is not what the audiobook reads.
 * - in context ("context"): the book's own words aligned to the audiobook, so a
 *   tapped word plays the very instance that was read there (dialogue comes out
 *   in the character's voice).
 *
 * This file holds the pack format and the lookups; narratorplayer.ts plays them.
 * The pipeline builds its word positions with bookUnits(), so both sides count
 * words the same way.
 */
import type { Book } from "./library";
import { normalizeWord } from "./readinglog";
import { segmentParagraph } from "./segment";
import { unstretchCandidates, unstutter } from "./speech";

/** What a tapped word says. */
export type TapVoice = "computer" | "words" | "context";

/** A slice of one pack audio file: [file number, start ms, length ms]. */
export type Clip = [number, number, number] | [number, number, number, 0];

/** An in-context clip Whisper couldn't hear the word in: it plays only when a grown-up switches it on. */
export const unclear = (c: Clip) => c.length === 4;

export interface NarratorIndex {
  version: 1;
  /** The audiobook the clips came from. */
  source?: string;
  made?: number;
  /**
   * Chosen when the audio was added: "story" when the book's text was matched to the
   * audiobook (words play as read on the page, the word list fills gaps), "words" when
   * it doesn't match (a graphic novel next to the novel's audiobook). Missing on early packs.
   */
  match?: "story" | "words";
  /** Audio files the clips point into, relative to the pack folder. */
  files: string[];
  /** Word list clips Whisper heard as just their word (a clean stand-alone clip). */
  clean?: string[];
  /** Word list: normalized word → clips, best first (the rest are for "try another clip"). */
  words?: Record<string, Clip[]>;
  /** In-context index file, when the book's text was aligned to the audiobook. */
  context?: string;
}

/** A page (page books) or paragraph (text books), as the pipeline aligned it. */
export interface ContextUnit {
  /** The unit's first words, to find it again after paragraphs or pages were deleted. */
  key: string;
  /** Normalized words in reading order. */
  words: string[];
  /** One per word: its clip, or 0 where the word could not be aligned. */
  clips: (Clip | 0)[];
  /** Words inside quotation marks (dialogue), by number. Missing on early packs. */
  q?: number[];
}

export interface ContextIndex {
  version: 1;
  units: ContextUnit[];
}

/** Grown-up corrections, saved next to the pack as overrides.json. */
export interface NarratorOverrides {
  /** Words that always use the computer voice. */
  computer: string[];
  /** Word list: which candidate to use instead of the first. */
  alt: Record<string, number>;
  /**
   * In context, by "unit:word" position in the pack: "u:k" turns a clip off (the word list
   * plays instead), "+u:k" turns an unclear clip on. (One list, so the book server's
   * overrides.json shape stays the same.)
   */
  ctxOff: string[];
}

export const emptyOverrides = (): NarratorOverrides => ({ computer: [], alt: {}, ctxOff: [] });

/**
 * Short function words: a single clip of these, cut out of running speech, is
 * usually swallowed ("the" said as "thuh"), so they stay with the computer voice.
 */
export const FUNCTION_WORDS = new Set(
  "a an the of to and or but in on at by for with from as is it its be am are was were if so than that this these those then".split(" "),
);

export const UNIT_KEY_WORDS = 8;

export function unitKey(norms: string[]): string {
  return norms.slice(0, UNIT_KEY_WORDS).join(" ");
}

/** The text-book paragraphs exactly as the reader renders them. */
export function textParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** The tappable words of one text-book paragraph, in order. */
export function paragraphWords(paragraph: string): string[] {
  return segmentParagraph(paragraph.replace(/\n/g, " ")).flatMap((s) => s.tokens.filter((t) => t.word).map((t) => t.text));
}

/** The words of one page in reading order (bubble by bubble), as the reader numbers them. */
export function pageWords(page: NonNullable<Book["pages"]>[number]): string[] {
  return page.bubbles.flatMap((b) => b.words.map((w) => w.text));
}

/** Pages or paragraphs with their words as shown, for the pipeline to align. */
export function bookUnits(book: Pick<Book, "kind" | "text" | "pages">): { words: string[] }[] {
  if (book.kind === "text") return textParagraphs(book.text ?? "").map((p) => ({ words: paragraphWords(p) }));
  return (book.pages ?? []).map((p) => ({ words: pageWords(p) }));
}

/**
 * Where each of the open book's units sits in the pack: the same index when its
 * key still matches, otherwise the pack unit with the same key (a page or
 * paragraph deleted after the pack was made shifts everything after it).
 */
export function matchUnits(current: string[][], packUnits: Pick<ContextUnit, "key">[]): (number | -1)[] {
  const byKey = new Map<string, number[]>();
  packUnits.forEach((u, i) => {
    if (!u.key) return;
    const list = byKey.get(u.key) ?? [];
    list.push(i);
    byKey.set(u.key, list);
  });
  return current.map((words, i) => {
    const key = unitKey(words.map(normalizeWord));
    if (packUnits[i]?.key === key) return i;
    const same = byKey.get(key);
    if (!same?.length) return -1;
    // Nearest unit with this key, so repeated headings pick the right one.
    return same.reduce((best, j) => (Math.abs(j - i) < Math.abs(best - i) ? j : best), same[0]);
  });
}

/** Words that never get a narrator clip. */
export function forcedComputer(norm: string, overrides: NarratorOverrides): boolean {
  return !norm || overrides.computer.includes(norm);
}

/** The word list clip for a word, honouring a grown-up's "try another clip". */
export function wordClip(index: NarratorIndex | null, norm: string, overrides: NarratorOverrides): Clip | null {
  if (!index?.words || forcedComputer(norm, overrides)) return null;
  let key = norm;
  let list = index.words[key];
  if (!list?.length) {
    // Stretched comic exclamations ("yyyyyyyeeeees" → "yes", "yeeeeeaaaaaahhh" → "yeah",
    // "ahhhhhhh" → "ah") use the narrator's clip for the base word when available.
    // A stuttered word ("a-are") uses the clip of the word itself.
    const whole = unstutter(norm);
    const base = [...(whole !== norm ? [whole] : []), ...unstretchCandidates(norm)].find((c) => index.words?.[c]?.length && !forcedComputer(c, overrides));
    if (!base) return null;
    key = base;
    list = index.words[key];
  }
  const pick = overrides.alt[key] ?? 0;
  return list[Math.min(pick, list.length - 1)] ?? null;
}

/**
 * The in-context clip for word k of pack unit u. If the word there is not the
 * tapped one (a word fixed by hand since), look a few words either side.
 */
export function contextClip(ctx: ContextIndex | null, u: number, k: number, norm: string, overrides: NarratorOverrides): { clip: Clip; at: string } | null {
  if (forcedComputer(norm, overrides)) return null;
  const c = contextAt(ctx, u, k, norm);
  if (!c || overrides.ctxOff.includes(c.at)) return null;
  if (unclear(c.clip) && !overrides.ctxOff.includes("+" + c.at)) return null;
  return c;
}

/** The in-context clip at a position whatever the overrides say (for Fix words). */
export function contextAt(ctx: ContextIndex | null, u: number, k: number, norm: string): { clip: Clip; at: string } | null {
  const unit = ctx?.units[u];
  if (!unit || u < 0) return null;
  for (const d of [0, -1, 1, -2, 2, -3, 3]) {
    const j = k + d;
    if (unit.words[j] !== norm) continue;
    const clip = unit.clips[j];
    return clip ? { clip, at: `${u}:${j}` } : null;
  }
  return null;
}

/**
 * Where a clip's fade-out must be over: the next word's start in the same pack file (its clip
 * starts CTX_PAD_BEFORE = 40 ms early). Undefined when the next word is elsewhere or unknown.
 */
export function fadeLimit(ctx: ContextIndex | null, at: string | undefined, clip: Clip): number | undefined {
  if (!ctx || !at) return undefined;
  const [u, k] = at.split(":").map(Number);
  const next = ctx.units[u]?.clips[k + 1];
  return next && next[0] === clip[0] ? next[1] + 40 : undefined;
}

export interface Choice {
  voice: TapVoice;
  clip?: Clip;
  /** In context: the pack position played, for the grown-ups override. */
  at?: string;
}

/**
 * What a tap plays: in context first (when chosen), then the word list, then
 * the computer voice. The reading log records the voice that actually played.
 */
export function chooseClip(
  mode: TapVoice,
  norm: string,
  index: NarratorIndex | null,
  ctx: ContextIndex | null,
  where: { unit: number; k: number } | null,
  overrides: NarratorOverrides,
  /**
   * In context: "page" plays every word as read on the page;
   * "clean" plays narration words (not dialogue) from a clean stand-alone clip when there is one.
   */
  prefer: "page" | "clean" = "page",
): Choice {
  if (mode === "computer") return { voice: "computer" };
  if (mode === "context" && where) {
    const c = contextClip(ctx, where.unit, where.k, norm, overrides);
    const dialogue = ctx?.units[where.unit]?.q?.includes(Number(c?.at.split(":")[1]));
    const clean = prefer === "clean" && !dialogue && index?.clean?.includes(norm);
    if (c && !clean) return { voice: "context", clip: c.clip, at: c.at };
  }
  const w = wordClip(index, norm, overrides);
  return w ? { voice: "words", clip: w } : { voice: "computer" };
}
