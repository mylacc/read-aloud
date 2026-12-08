export interface Token {
  text: string;
  /** True for a word the reader can tap. */
  word: boolean;
}

export interface Sentence {
  tokens: Token[];
  text: string;
}

const hasSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl;

/** Split a paragraph into sentences of word / non-word tokens. */
export function segmentParagraph(paragraph: string, locale = "en"): Sentence[] {
  const sentences = hasSegmenter
    ? Array.from(new Intl.Segmenter(locale, { granularity: "sentence" }).segment(paragraph), (s) => s.segment)
    : paragraph.match(/[^.!?]+[.!?]*["'”’)]*\s*/g) ?? [paragraph];
  return sentences.map((s) => ({ text: s.trim(), tokens: tokenize(s, locale) }));
}

export function tokenize(text: string, locale = "en"): Token[] {
  if (hasSegmenter) {
    const out: Token[] = [];
    for (const seg of new Intl.Segmenter(locale, { granularity: "word" }).segment(text)) {
      const prev = out[out.length - 1];
      // Keep contractions and hyphenated words together ("don't", "well-known").
      if (prev?.word && seg.isWordLike && /['’-]$/.test(prev.text) === false && /^['’]/.test(seg.segment)) {
        prev.text += seg.segment;
      } else if (prev?.word && !seg.isWordLike && /^['’-]$/.test(seg.segment)) {
        prev.text += seg.segment;
        prev.word = true;
      } else if (prev?.word && seg.isWordLike && /['’-]$/.test(prev.text)) {
        prev.text += seg.segment;
      } else {
        out.push({ text: seg.segment, word: Boolean(seg.isWordLike) });
      }
    }
    // A trailing apostrophe/hyphen that never got a second half goes back to punctuation.
    return out.flatMap((t) =>
      t.word && /['’-]$/.test(t.text) ? [{ text: t.text.slice(0, -1), word: true }, { text: t.text.slice(-1), word: false }] : [t],
    );
  }
  return (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*|[^\p{L}\p{N}]+/gu) ?? []).map((t) => ({
    text: t,
    word: /[\p{L}\p{N}]/u.test(t),
  }));
}
