// Builds public/words.txt: ~60k common English words (SCOWL levels 10–50, American spelling),
// used to repair OCR misreads in comic lettering. Run: node scripts/build-wordlist.mjs
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const dir = path.dirname(require.resolve("wordlist-english/package.json"));
const words = new Set();
for (const level of [10, 20, 35, 40, 50]) {
  for (const kind of ["english", "american"]) {
    for (const w of JSON.parse(fs.readFileSync(path.join(dir, `${kind}-words-${level}.json`), "utf8"))) {
      if (/^[a-z]+$/i.test(w)) words.add(w.toLowerCase());
    }
  }
}
// Common comic interjections and informal contractions that SCOWL leaves out.
for (const w of "hmm hmmm er erm uh huh mm ok okay yay nope yup gotta gonna wanna kinda oughta whoa wow ugh oops grr aww ow sis widget widgets bestie besties fellas baddie baddies payback hrumph harrumph".split(" ")) words.add(w);
const out = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "public", "words.txt");
fs.writeFileSync(out, [...words].sort().join("\n") + "\n");
// The most common words (SCOWL level 10): the only pieces a run-together word is split into
// ("ITIS" → "IT IS"), so a word like "CAMPUS" never becomes "CAMP US".
const common = new Set(["i"]);
for (const kind of ["english", "american"]) {
  for (const w of JSON.parse(fs.readFileSync(path.join(dir, `${kind}-words-10.json`), "utf8"))) if (/^[a-z]+$/.test(w)) common.add(w);
}
fs.writeFileSync(out.replace("words.txt", "common.txt"), [...common].sort().join("\n") + "\n");
fs.copyFileSync(path.join(dir, "Copyright"), out.replace("words.txt", "words-COPYRIGHT.txt"));
console.log(`${words.size} words → ${out}`);
