// Builds public/pron.txt: how each word of public/words.txt is said, from the CMU
// Pronouncing Dictionary, for the reader's sound-it-out hints (src/lib/phonics.ts reads it).
// Run: node scripts/build-prondict.mjs
//
// One word per line: `word codes[?][*]`
//   codes  one character per sound (CODES below; src/lib/phonics.ts has the same table),
//          a vowel followed by 1 or 2 when it carries the main or second stress
//   ?      the dictionary gives two different ways to say it ("read", "live", "wind"):
//          the reader can't know which one the page means, so it gets no hint
//   *      one of the most common words (public/common.txt), for telling red words apart
import fs from "node:fs";
import path from "node:path";
import { dictionary } from "cmu-pronouncing-dictionary";

const CODES = {
  AA: "o", AE: "a", AH: "u", AO: "c", AW: "W", AY: "I", EH: "e", ER: "R", EY: "A", IH: "i", IY: "E", OW: "O", OY: "Y", UH: "q", UW: "U",
  B: "b", CH: "C", D: "d", DH: "D", F: "f", G: "g", HH: "h", JH: "j", K: "k", L: "l", M: "m", N: "n", NG: "G", P: "p", R: "r",
  S: "s", SH: "S", T: "t", TH: "T", V: "v", W: "w", Y: "y", Z: "z", ZH: "Z",
};

const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (name) => fs.readFileSync(path.join(root, "public", name), "utf8").trim().split("\n");
const words = read("words.txt");
const common = new Set(read("common.txt"));

/** "F AY1 N AH0 # org, irish" -> ["F", "AY1", "N", "AH0"] */
const phones = (entry) => entry.split("#")[0].trim().split(/\s+/);
const variants = (w) => {
  const out = [];
  if (dictionary[w]) out.push(phones(dictionary[w]));
  for (let i = 2; dictionary[`${w}(${i})`]; i++) out.push(phones(dictionary[`${w}(${i})`]));
  return out;
};
const stressed = (v) => v.some((p) => p.endsWith("1"));

const base = (p) => p.replace(/\d/, "");
/** Stressed vowels the dictionary lists both ways for accent, not meaning: cot/caught, get/git, as/ez, real/rill. */
function sameVowel(a, b, next) {
  const pair = (x, y) => (a === x && b === y) || (a === y && b === x);
  if (a === b || pair("AA", "AO") || pair("AE", "EH")) return true;
  // Not before r: "tear" (a rip) and "tear" (from crying) differ by exactly this.
  if (pair("EH", "IH")) return next !== "R";
  if (pair("IH", "IY")) return next === "R" || next === "L";
  return false;
}

/**
 * Two ways to say one spelling that a hint must not guess between: the same number of
 * sounds, stressed in the same place, with a different stressed vowel ("read" R EH D /
 * R IY D, "wind", "live") or an S against a Z ("close", "use"). Variants that drop a
 * sound ("center" without its T), weaken an unstressed vowel, or move the stress
 * ("OBject" / "obJECT") keep the first way listed.
 */
function conflict(a, b) {
  if (a.length !== b.length) return false;
  const at = a.findIndex((p) => p.endsWith("1"));
  if (at !== b.findIndex((p) => p.endsWith("1"))) return false;
  if (!sameVowel(base(a[at]), base(b[at]), base(a[at + 1] ?? ""))) return true;
  return a.some((p, i) => (p === "S" && b[i] === "Z") || (p === "Z" && b[i] === "S"));
}

const encode = (v) =>
  v
    .map((p) => {
      const m = /^([A-Z]+)([012])?$/.exec(p);
      if (!m || !CODES[m[1]]) throw new Error(`unknown sound ${p}`);
      return CODES[m[1]] + (m[2] && m[2] !== "0" ? m[2] : "");
    })
    .join("");

// Contractions and possessives aren't in words.txt (letters only): take the dictionary's,
// for a possessive only when the word it belongs to is a listed word.
const extra = Object.keys(dictionary).filter((w) => {
  const m = /^([a-z]+)'(s|t|ll|re|ve|d|m)$/.exec(w);
  if (!m) return false;
  return m[2] !== "s" || words.includes(m[1]);
});

const lines = [];
let ambiguous = 0;
for (const w of [...new Set([...words, ...extra])].sort()) {
  const vs = variants(w);
  if (!vs.length) continue;
  // The first way to say it that has a stressed vowel: function words list their weak form first ("the", "and").
  const main = vs.find(stressed) ?? vs[0];
  const two = vs.some((v) => v !== main && stressed(v) && conflict(main, v));
  if (two) ambiguous++;
  lines.push(`${w} ${encode(main)}${two ? "?" : ""}${common.has(w) ? "*" : ""}`);
}
const out = path.join(root, "public", "pron.txt");
fs.writeFileSync(out, lines.join("\n") + "\n");
// The dictionary's own licence travels with the file made from it.
fs.writeFileSync(
  path.join(root, "public", "pron-COPYRIGHT.txt"),
  `pron.txt is derived from the CMU Pronouncing Dictionary (cmudict), https://github.com/cmusphinx/cmudict

Copyright (C) 1993-2015 Carnegie Mellon University. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
   The contents of this file are deemed to be source code.

2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in
   the documentation and/or other materials provided with the
   distribution.

This work was supported in part by funding from the Defense Advanced
Research Projects Agency, the Office of Naval Research and the National
Science Foundation of the United States of America, and by member
companies of the Carnegie Mellon Sphinx Speech Consortium. We acknowledge
the contributions of many volunteers to the expansion and improvement of
this dictionary.

THIS SOFTWARE IS PROVIDED BY CARNEGIE MELLON UNIVERSITY \`\`AS IS'' AND
ANY EXPRESSED OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL CARNEGIE MELLON UNIVERSITY
NOR ITS EMPLOYEES BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
`,
);
console.log(`${lines.length} words (${ambiguous} said two ways) → ${out}, ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
