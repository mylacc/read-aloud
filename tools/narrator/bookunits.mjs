#!/usr/bin/env node
/**
 * Print a book's pages or paragraphs as the reader numbers their words, for
 * narrator.py to align against an audiobook. Uses the reader's own code
 * (src/lib/narrator.ts), so word positions match what a tap reports.
 *
 *   node tools/narrator/bookunits.mjs <book.json | http://server:8097/api/books/<id>> > units.json
 *
 * Output: {"title", "kind", "names": [...], "units": [{"key", "words": [{"t": shown, "n": normalized, "q": in quotes}]}]}
 * "names" are the book's character and place names as the reading report finds them (none for all-caps comics).
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Load the app's TypeScript through Vite, the same way the reader gets it.
const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});
const { bookUnits, unitKey, textParagraphs } = await vite.ssrLoadModule("/src/lib/narrator.ts");
const { normalizeWord } = await vite.ssrLoadModule("/src/lib/readinglog.ts");
const { segmentParagraph } = await vite.ssrLoadModule("/src/lib/segment.ts");
const { findNames, pageSentences } = await vite.ssrLoadModule("/src/lib/names.ts");
await vite.close();

const src = process.argv[2];
if (!src) {
  console.error("usage: bookunits.mjs <book.json | book URL>");
  process.exit(2);
}
const book = /^https?:/.test(src) ? await (await fetch(src)).json() : JSON.parse(await readFile(src, "utf8"));

const QUOTE = /["“”'‘’]/;

/** Which words sit inside quotation marks (dialogue). */
function quotedText(paragraph) {
  const flags = [];
  let open = false;
  const tokens = segmentParagraph(paragraph.replace(/\n/g, " ")).flatMap((s) => s.tokens);
  tokens.forEach((t, i) => {
    if (t.word) {
      flags.push(open);
      return;
    }
    if (!QUOTE.test(t.text)) return;
    const nextIsWord = tokens[i + 1]?.word && !/\s$/.test(t.text);
    const prevIsSpace = i === 0 || /\s$/.test(tokens[i - 1].text) || /^\s/.test(t.text);
    if (/[“]/.test(t.text) || (nextIsWord && prevIsSpace)) open = true;
    else open = false;
  });
  return flags;
}

function quotedWords(words) {
  let open = false;
  return words.map((w) => {
    if (/^["“'‘]/.test(w)) open = true;
    const inside = open;
    if (/["”'’][^\p{L}]*$/u.test(w) && !/^\p{L}+'\p{L}+$/u.test(w)) open = false;
    return inside;
  });
}

const units = bookUnits(book);
const paragraphs = book.kind === "text" ? textParagraphs(book.text ?? "") : [];
const out = units.map((u, i) => {
  const norms = u.words.map((w) => normalizeWord(w));
  const q = book.kind === "text" ? quotedText(paragraphs[i]) : quotedWords(u.words);
  return { key: unitKey(norms), words: u.words.map((t, k) => ({ t, n: norms[k], q: Boolean(q[k]) })) };
});
const sentences =
  book.kind === "text"
    ? paragraphs.flatMap((p) => segmentParagraph(p.replace(/\n/g, " ")).map((s) => s.tokens.filter((t) => t.word).map((t) => t.text)))
    : pageSentences((book.pages ?? []).flatMap((p) => p.bubbles.map((b) => b.words.map((w) => w.text))));
const names = [...findNames(sentences)].sort();
process.stdout.write(JSON.stringify({ title: book.title, kind: book.kind, names, units: out }));
