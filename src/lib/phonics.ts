/**
 * Sound-it-out hints: how a word's spelling maps onto its sounds.
 *
 * A word's sounds come from a pronunciation dictionary (public/pron.txt, built from
 * the CMU Pronouncing Dictionary by scripts/build-prondict.mjs). `soundOut` lines
 * the spelling up with those sounds using the phonogram table below, so "night"
 * becomes n + igh + t and "cake" becomes c + a_e + k, each chunk tagged with the
 * Orton-Gillingham pattern it teaches. Nothing here is written per book or per
 * word: a word the table can't line up is simply irregular, and gets no hint.
 *
 * The same code tells the reading report which tapped words are red words
 * (common words that can't be sounded out).
 */

import { cacheAsset, readCachedAsset } from "./offline";

/** One sound: an ARPAbet phoneme and, for vowels, its stress (0 none, 1 main, 2 second); -1 for consonants. */
export interface Phone {
  p: string;
  s: number;
}

/** pron.txt's one-character codes (the same table as scripts/build-prondict.mjs). */
const CODES: Record<string, string> = {
  o: "AA", a: "AE", u: "AH", c: "AO", W: "AW", I: "AY", e: "EH", R: "ER", A: "EY", i: "IH", E: "IY", O: "OW", Y: "OY", q: "UH", U: "UW",
  b: "B", C: "CH", d: "D", D: "DH", f: "F", g: "G", h: "HH", j: "JH", k: "K", l: "L", m: "M", n: "N", G: "NG", p: "P", r: "R",
  s: "S", S: "SH", t: "T", T: "TH", v: "V", w: "W", y: "Y", z: "Z", Z: "ZH",
};
const VOWELS = new Set(["AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"]);

export function isVowel(p: Phone): boolean {
  return VOWELS.has(p.p);
}

/** "nI1t" -> N AY1 T */
export function decodePhones(codes: string): Phone[] {
  const out: Phone[] = [];
  for (const ch of codes) {
    if (ch === "1" || ch === "2") {
      if (out.length) out[out.length - 1].s = Number(ch);
      continue;
    }
    const p = CODES[ch];
    if (!p) return [];
    out.push({ p, s: VOWELS.has(p) ? 0 : -1 });
  }
  return out;
}

export interface PronEntry {
  phones: Phone[];
  /** The dictionary gives two different ways to say this spelling ("read", "wind"). */
  ambiguous: boolean;
  /** One of the most common English words. */
  common: boolean;
}

/** The pronunciation dictionary, looked up by a word in lower case. */
export class PronDict {
  private readonly lines = new Map<string, string>();

  constructor(text: string) {
    for (const line of text.split("\n")) {
      const at = line.indexOf(" ");
      if (at > 0) this.lines.set(line.slice(0, at), line.slice(at + 1));
    }
  }

  get size(): number {
    return this.lines.size;
  }

  lookup(norm: string): PronEntry | undefined {
    const raw = this.lines.get(norm);
    if (!raw) return undefined;
    const m = /^([^?*]+)(\??)(\*?)$/.exec(raw.trim());
    if (!m) return undefined;
    const phones = decodePhones(m[1]);
    return phones.length ? { phones, ambiguous: m[2] === "?", common: m[3] === "*" } : undefined;
  }
}

// ---------- patterns ----------

export interface Pattern {
  id: string;
  /** What a grown-up sees in the checklist. */
  label: string;
  group: string;
  /** A clip that lets a grown-up hear the pattern's sound. */
  clip?: string;
}

const P = (group: string, rows: [string, string, string?][]): Pattern[] => rows.map(([id, label, clip]) => ({ id, label, group, clip }));

/** The patterns a grown-up can tick as known, in teaching order. */
export const PATTERNS: Pattern[] = [
  ...P("Consonants", [
    ["cons", "Single consonants (b, d, f, hard c and g, m, s, t…)", "m"],
    ["qu", "qu (queen)", "kw"],
    ["x", "x (box)", "ks"],
    ["s-z", "s says /z/ (is, has, dogs)", "z"],
    ["dbl", "Doubled consonants (off, bell, rabbit)", "l"],
  ]),
  ...P("Short vowels", [
    ["a-short", "Short a (cat)", "a"],
    ["e-short", "Short e (bed)", "e"],
    ["i-short", "Short i (sit)", "i"],
    ["o-short", "Short o (hot)", "o"],
    ["u-short", "Short u (cup)", "u"],
  ]),
  ...P("Consonant digraphs", [
    ["sh", "sh (ship)", "sh"],
    ["ch", "ch (chin)", "ch"],
    ["th", "th (thin, this)", "th"],
    ["wh", "wh (when)", "w"],
    ["ck", "ck (duck)", "k"],
    ["ng", "ng (ring)", "ng"],
    ["nk", "nk (pink)", "ng"],
    ["tch", "tch (catch)", "ch"],
    ["dge", "dge (bridge)", "j"],
    ["ph", "ph (phone)", "f"],
  ]),
  ...P("Blends", [
    ["blend-i", "Beginning blends (stop, flag, string)"],
    ["blend-f", "Ending blends (hand, jump, best)"],
  ]),
  ...P("Silent e", [
    ["a_e", "a_e (cake)", "ay"],
    ["i_e", "i_e (bike)", "ie"],
    ["o_e", "o_e (home)", "oe"],
    ["u_e", "u_e (cute, rule)", "yoo"],
    ["e_e", "e_e (these)", "ee"],
    ["e-silent", "Silent e that leaves the vowel alone (have, horse, dance)"],
  ]),
  ...P("Long vowels and y", [
    ["open", "A vowel at the end of a syllable says its name (me, go, ba-by)", "oe"],
    ["old-ind", "Long i or o before two consonants (kind, wild, old, most)", "ie"],
    ["y-i", "y says /ī/ (my, fly)", "ie"],
    ["y-e", "y says /ē/ (happy, funnier)", "ee"],
    ["y-short", "y says /ĭ/ (gym)", "i"],
  ]),
  ...P("Vowel teams", [
    ["ai", "ai (rain)", "ay"],
    ["ay", "ay (play)", "ay"],
    ["ee", "ee (tree)", "ee"],
    ["ea", "ea says /ē/ (eat)", "ee"],
    ["ea-short", "ea says /ĕ/ (bread)", "e"],
    ["ea-long-a", "ea says /ā/ (great, break)", "ay"],
    ["oa", "oa (boat)", "oe"],
    ["oe", "oe (toe)", "oe"],
    ["ow-long", "ow says /ō/ (snow)", "oe"],
    ["ow", "ow says /ow/ (cow)", "ow"],
    ["ou", "ou (out)", "ow"],
    ["ou-other", "ou says /ŭ/, /oo/, or /ō/ (touch, soup, soul)", "u"],
    ["oo", "oo (moon)", "oo"],
    ["oo-short", "oo (book)", "uu"],
    ["oi", "oi (coin)", "oy"],
    ["oy", "oy (boy)", "oy"],
    ["au", "au (haul)", "aw"],
    ["aw", "aw (saw)", "aw"],
    ["ew", "ew (new, few)", "oo"],
    ["ue", "ue, ui (blue, fruit)", "oo"],
    ["ie", "ie (pie, field)", "ie"],
    ["igh", "igh (night)", "ie"],
    ["ey", "ey (key, they)", "ee"],
    ["ei", "ei, eigh (vein, eight)", "ay"],
  ]),
  ...P("R-controlled vowels", [
    ["ar", "ar (car)", "ar"],
    ["or", "or, ore, oar (corn, more, board)", "or"],
    ["er", "er (her)", "er"],
    ["ir", "ir (bird)", "er"],
    ["ur", "ur (turn)", "er"],
    ["air", "air, are, ear, eer, ere (hair, care, bear, hear, deer, here)", "air"],
    ["er-other", "or and ear say /er/ (word, earth)", "er"],
    ["r-unstr", "-or and -ar endings say /er/ (doctor, dollar)", "er"],
  ]),
  ...P("Soft c and g", [
    ["c-soft", "c says /s/ before e, i, y (city, ice)", "s"],
    ["g-soft", "g says /j/ before e, i, y (gem, page)", "j"],
  ]),
  ...P("More sounds and endings", [
    ["schwa", "Schwa: a weak vowel says /uh/ (about, lemon)", "uh"],
    ["al", "a says /aw/ before l or after w (ball, talk, want)", "aw"],
    ["u-oo", "u says short /oo/ (put, full, push)", "uu"],
    ["cle", "Consonant-le (table, little)"],
    ["ed", "-ed endings (jumped, played, wanted)"],
    ["tion", "-tion, -sion, -cial, -ture (nation, special, picture)"],
    ["ch-k", "ch says /k/ (school)", "k"],
    ["ch-sh", "ch says /sh/ (chef, parachute)", "sh"],
    ["silent", "Silent letters: kn, wr, mb, gn, gu, rh, bt, st, h (knee, write, doubt)"],
    ["ough", "augh, ough (caught, bought, though)", "aw"],
    ["apos", "Contractions and 's (can't, don't, didn't, it's)"],
  ]),
];

const PATTERN_IDS = new Set(PATTERNS.map((p) => p.id));

/** The pattern with this id, for labels in the report. */
export function patternLabel(id: string): string {
  return PATTERNS.find((p) => p.id === id)?.label ?? id;
}

// ---------- the phonogram table ----------

interface Rule {
  g: string;
  /** Each way to say it, as base phonemes; empty for a silent letter. */
  says: string[][];
  pattern: string;
  cost: number;
  /** Only at the start / end of the word. */
  first?: boolean;
  last?: boolean;
  /** The next / previous letter must be one of these ("C" = any consonant letter). */
  next?: string;
  prev?: string;
  /** "0": only an unstressed vowel; "1": only the vowel with the main stress; "2": any vowel but that one. */
  stress?: "0" | "1" | "2";
}

/**
 * `letters sounds pattern [flags]`. Sounds: phonemes joined by +, alternatives by |, - for none.
 * Flags: c2 cost (1 unless given; the cheapest cover of the word wins), ^ word start, $ word end,
 * >abc next letter, <abc previous letter (C = a consonant), s0 only unstressed, s1 only with the main stress, s2 never with it.
 */
const TABLE = `
b B cons
d D cons
f F cons
g G cons
h HH cons
j JH cons
k K cons
l L cons
m M cons
n N cons
p P cons
r R cons
s S cons
t T cons
v V cons
w W cons
y Y cons >aeiou
z Z cons
c K cons
r ER cons c3
c S c-soft >eiy
sc S c-soft >eiy
g JH g-soft >eiy
s Z s-z
x K+S|G+Z x
xc K+S x >eiy
qu K+W qu
n NG nk >kcqxg
bb B dbl
cc K dbl
dd D dbl
ff F dbl
gg G dbl
gg JH g-soft >eiy
ll L dbl
mm M dbl
nn N dbl
pp P dbl
rr R dbl
ss S dbl
tt T dbl
zz Z dbl
sh SH sh
ch CH ch
ch K ch-k
ch SH ch-sh c2
th TH|DH th
wh W|HH+W wh
wh HH silent c2 >o
ph F ph
ck K ck
ng NG|NG+K ng
tch CH tch
dge JH dge
dg JH dge
kn N silent
wr R silent
mb M silent
gn N silent
gh G silent ^
gu G silent >aeiy
rh R silent c2
bt T silent c2
mn M silent c2 $
st S silent c2 >el
ft F silent c2 >e
lf F silent c2 <a
lm M silent c2 <a
ps S silent c2 ^
sw S silent c2 >o
h - silent c3 ^
a AE a-short
e EH e-short
i IH i-short
o AA|AO o-short
u AH u-short
u UH u-oo c2
y IH y-short
a EY long c2
e IY long c2
i AY long c2
o OW long c2
u Y+UW|UW long c2
y AY y-i
y IY y-e
i IY y-e c3 s0
a AH|IH schwa c2 s0
e AH schwa c2 s0
e IH schwa c2 s2
i AH schwa c2 s0
o AH schwa c2 s0
u Y+AH schwa c2 s0
ou AH schwa c3 s0
ai AH|IH schwa c3 s0
e - e-silent c2 <C
' - apos
n't AH+N+T|N+T apos c2 $
ai EY ai
ay EY ay
ee IY ee
ea IY ea
ea EH ea-short
ea EY ea-long-a c2
oa OW oa
oe OW oe
ow OW ow-long
ow AW ow
ou AW ou
ou AH ou-other c2 s1
ou UW ou-other c2 >C
ou OW ou-other c2
oo UW oo
oo UH oo-short
oi OY oi
oy OY oy
au AO|AA au
aw AO|AA aw
ew UW|Y+UW ew
iew Y+UW ew
ue UW|Y+UW ue
ui UW ue
ie AY|IY ie
igh AY igh
ey IY|EY ey
ei EY|IY ei
eigh EY ei
augh AO|AA ough
ough AO|AA|OW|UW ough
ar AA+R ar
ear AA+R ar c2
or AO+R or
ore AO+R or
oar AO+R or
oor AO+R or
our AO+R or c2
er ER er
err ER er
ir ER ir
irr ER ir
ur ER ur
urr ER ur
ear ER er-other
or ER er-other <w s1
orr ER er-other <w s1
or ER r-unstr s0
orr ER r-unstr s0
ar ER r-unstr s0
arr ER r-unstr s0
ar AO+R al <wu
air EH+R air
are EH+R air
ar EH+R air
arr EH+R air
er IH+R|IY+R air
ere IH+R|IY+R|EH+R air
ear EH+R|IH+R|IY+R air
eer IH+R|IY+R air
a AO|AA al >l
al AO|AA al >k
a AA|AO al <wu
le AH+L cle <C
ed D|T ed $
ed AH+D|IH+D ed $ <td
ti SH tion c2 >aeiou
ci SH tion c2 >aeiou
tion SH+AH+N|CH+AH+N tion
sion SH+AH+N|ZH+AH+N tion
ssion SH+AH+N tion
cian SH+AH+N tion
tial SH+AH+L tion
cial SH+AH+L tion
tious SH+AH+S tion
cious SH+AH+S tion
ture CH+ER tion
sure ZH+ER tion
ure Y+ER|ER tion c2 s0
`;

const CONSONANT_LETTERS = "bcdfghjklmnpqrstvwxz";

function parseTable(): Map<string, Rule[]> {
  const byFirst = new Map<string, Rule[]>();
  for (const line of TABLE.trim().split("\n")) {
    const [g, says, pattern, ...flags] = line.split(" ");
    const rule: Rule = { g, says: says === "-" ? [[]] : says.split("|").map((s) => s.split("+")), pattern, cost: 1 };
    for (const f of flags) {
      if (f === "^") rule.first = true;
      else if (f === "$") rule.last = true;
      else if (f[0] === ">") rule.next = f.slice(1).replace("C", CONSONANT_LETTERS);
      else if (f[0] === "<") rule.prev = f.slice(1).replace("C", CONSONANT_LETTERS);
      else if (f[0] === "c") rule.cost = Number(f.slice(1));
      else if (/^s[012]$/.test(f)) rule.stress = f[1] as Rule["stress"];
      else throw new Error(`phonics table: unknown flag ${f} in "${line}"`);
    }
    const list = byFirst.get(g[0]);
    if (list) list.push(rule);
    else byFirst.set(g[0], [rule]);
  }
  return byFirst;
}

const RULES = parseTable();

// ---------- lining spelling up with sounds ----------

export interface Chunk {
  /** The letters as taught: "igh", "a_e", "tt". */
  g: string;
  /** Where its letters sit in the word: one range, or two for a silent-e pair. */
  spans: [number, number][];
  phones: Phone[];
  /** A pattern id from PATTERNS, or "irr" for a vowel that follows no taught pattern. */
  pattern: string;
  /** The recorded sounds to play for it, in order (empty for a silent letter). */
  clips: string[];
  /** Which syllable it belongs to. */
  syl: number;
}

export interface Syllable {
  /** Letters [from, to) of the word. */
  from: number;
  to: number;
  /** The chunks sounded in it, in order. */
  chunks: number[];
}

export interface SoundedWord {
  word: string;
  chunks: Chunk[];
  syllables: Syllable[];
  /** Every pattern needed to sound it out, blends included. */
  patterns: string[];
}

const SHORT = new Set(["a-short", "e-short", "i-short", "o-short", "u-short", "y-short", "ea-short"]);

/** Consonant clusters a syllable can start with (single consonants always can). */
const ONSETS = new Set(
  ("P+L P+R B+L B+R T+R D+R K+L K+R G+L G+R F+L F+R TH+R SH+R S+P S+T S+K S+M S+N S+L S+W S+F T+W K+W " +
    "S+P+L S+P+R S+T+R S+K+R S+K+W").split(" "),
);

function legalOnset(ps: string[]): boolean {
  if (ps.length === 0) return true;
  if (ps.length === 1) return ps[0] !== "NG";
  return ONSETS.has(ps.join("+"));
}

/** The clips that say a chunk's sounds. */
function clipsFor(pattern: string, phones: Phone[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < phones.length; i++) {
    const { p, s } = phones[i];
    const next = phones[i + 1]?.p;
    if (p === "K" && next === "S" && pattern === "x") out.push("ks"), i++;
    else if (p === "K" && next === "W" && pattern === "qu") out.push("kw"), i++;
    else if (p === "Y" && next === "UW") out.push("yoo"), i++;
    else if (p === "AA" && next === "R") out.push("ar"), i++;
    else if (p === "AO" && next === "R") out.push("or"), i++;
    else if (p === "EH" && next === "R" && pattern === "air") out.push("air"), i++;
    else if ((p === "IH" || p === "IY") && next === "R" && pattern === "air") out.push("ear"), i++;
    else if (p === "AO") out.push(pattern === "o-short" ? "o" : "aw");
    else if (p === "AA") out.push(pattern === "au" || pattern === "aw" || pattern === "ough" ? "aw" : "o");
    else if (p === "AH") out.push(s > 0 || pattern === "u-short" ? "u" : "uh");
    else out.push(CLIP_OF[p] ?? "");
  }
  return out;
}

const CLIP_OF: Record<string, string> = {
  B: "b", D: "d", F: "f", G: "g", HH: "h", JH: "j", K: "k", L: "l", M: "m", N: "n", P: "p", R: "r", S: "s", T: "t", V: "v", W: "w", Y: "y", Z: "z",
  CH: "ch", SH: "sh", TH: "th", DH: "dh", ZH: "zh", NG: "ng",
  AE: "a", EH: "e", IH: "i", EY: "ay", IY: "ee", AY: "ie", OW: "oe", UW: "oo", UH: "uu", AW: "ow", OY: "oy", ER: "er",
};

/** Every sound a set of clips has to cover, with a word that has it, for whoever records them. */
export const SOUNDS: { id: string; say: string; as: string }[] = [
  ["b", "b", "bat"], ["d", "d", "dog"], ["f", "fff", "fan"], ["g", "g", "go"], ["h", "h", "hat"], ["j", "j", "jam"], ["k", "k", "kit"],
  ["l", "lll", "leg"], ["m", "mmm", "man"], ["n", "nnn", "net"], ["p", "p", "pig"], ["r", "rrr", "red"], ["s", "sss", "sun"], ["t", "t", "top"],
  ["v", "vvv", "van"], ["w", "w", "wet"], ["y", "y", "yes"], ["z", "zzz", "zip"], ["ch", "ch", "chin"], ["sh", "shh", "ship"],
  ["th", "th (soft)", "thin"], ["dh", "th (buzzing)", "this"], ["zh", "zh", "treasure"], ["ng", "ng", "ring"], ["ks", "ks", "box"], ["kw", "kw", "queen"],
  ["a", "ă", "cat"], ["e", "ĕ", "bed"], ["i", "ĭ", "sit"], ["o", "ŏ", "hot"], ["u", "ŭ", "cup"],
  ["ay", "ā", "cake"], ["ee", "ē", "tree"], ["ie", "ī", "bike"], ["oe", "ō", "home"], ["yoo", "ū (you)", "cute"], ["oo", "oo", "moon"],
  ["uu", "oo (short)", "book"], ["aw", "aw", "saw"], ["ow", "ow", "cow"], ["oy", "oy", "boy"], ["uh", "uh (schwa)", "about"],
  ["er", "er", "her"], ["ar", "ar", "car"], ["or", "or", "corn"], ["air", "air", "hair"], ["ear", "ear", "hear"],
].map(([id, say, as]) => ({ id, say, as }));

interface Step {
  rule: Rule;
  from: number;
  phones: Phone[];
}

/** The cheapest way to cover every letter and every sound with table rules, or null. */
function align(word: string, phones: Phone[]): Step[] | null {
  const n = word.length;
  const m = phones.length;
  const W = m + 1;
  const cost = new Float64Array((n + 1) * W).fill(Infinity);
  const back: ({ i: number; j: number; rule: Rule } | null)[] = new Array((n + 1) * W).fill(null);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const rules = RULES.get(word[i]);
    if (!rules) continue;
    for (let j = 0; j <= m; j++) {
      const c = cost[i * W + j];
      if (c === Infinity) continue;
      for (const r of rules) {
        const end = i + r.g.length;
        if (end > n || !word.startsWith(r.g, i)) continue;
        if (r.first && i !== 0) continue;
        if (r.last && end !== n) continue;
        if (r.next !== undefined && !(end < n && r.next.includes(word[end]))) continue;
        if (r.prev !== undefined && !(i > 0 && r.prev.includes(word[i - 1]))) continue;
        for (const says of r.says) {
          if (j + says.length > m) continue;
          let ok = true;
          for (let k = 0; k < says.length && ok; k++) {
            const ph = phones[j + k];
            if (ph.p !== says[k]) ok = false;
            else if (r.stress && ph.s >= 0 && !(r.stress === "0" ? ph.s === 0 : r.stress === "1" ? ph.s === 1 : ph.s !== 1)) ok = false;
          }
          if (!ok) continue;
          const to = end * W + j + says.length;
          // Ties go to the earlier rule in the table, so results never depend on rule order past cost.
          if (c + r.cost < cost[to]) {
            cost[to] = c + r.cost;
            back[to] = { i, j, rule: r };
          }
        }
      }
    }
  }
  if (cost[n * W + m] === Infinity) return null;
  const steps: Step[] = [];
  for (let i = n, j = m; i > 0 || j > 0; ) {
    const b = back[i * W + j]!;
    steps.unshift({ rule: b.rule, from: b.i, phones: phones.slice(b.j, j) });
    i = b.i;
    j = b.j;
  }
  return steps;
}

const hasVowel = (c: Chunk) => c.phones.some(isVowel);
/** A bare r said as "er" after a long vowel ("fire") rides on that vowel's syllable. */
const isNucleus = (c: Chunk) => hasVowel(c) && !(c.g === "r" && c.pattern === "cons");
const consonantOnly = (c: Chunk) => c.phones.length > 0 && !isNucleus(c);

/**
 * Line a word's spelling up with its sounds. `word` is lower case, letters and
 * apostrophes only. Null when the phonogram table can't account for it: an
 * irregular word ("said", "one"), which is said rather than sounded out.
 */
export function soundOut(word: string, phones: Phone[]): SoundedWord | null {
  if (!/^[a-z']+$/.test(word) || !phones.length) return null;
  const steps = align(word, phones);
  if (!steps) return null;
  let chunks: Chunk[] = steps.map((s) => ({
    g: s.rule.g,
    spans: [[s.from, s.from + s.rule.g.length]],
    phones: s.phones,
    pattern: s.rule.pattern,
    clips: [],
    syl: 0,
  }));

  // Silent e: a long vowel (or y saying /ī/), one or two consonants, then the e that makes it long.
  for (let i = 0; i < chunks.length; i++) {
    const v = chunks[i];
    if (v.pattern !== "long" && !(v.g === "y" && v.pattern === "y-i")) continue;
    for (const k of [1, 2]) {
      const e = chunks[i + k + 1];
      if (!e || e.pattern !== "e-silent") continue;
      if (!chunks.slice(i + 1, i + k + 1).every(consonantOnly)) continue;
      if (v.pattern === "long") v.pattern = `${v.g}_e`;
      v.g = `${v.g}_e`;
      v.spans.push(e.spans[0]);
      chunks.splice(i + k + 1, 1);
      break;
    }
  }

  syllabify(chunks);

  // The long vowels left: open syllables, -ed words (hoped), and the kind / old families.
  for (let i = 0; i < chunks.length; i++) {
    const v = chunks[i];
    if (v.pattern !== "long") continue;
    const after = chunks[i + 1];
    const tail = word.slice(v.spans[0][1]);
    const endsSyllable = !after || after.syl !== v.syl || after.pattern === "apos";
    if (endsSyllable) v.pattern = "open";
    else if ([1, 2].some((k) => chunks[i + k + 1]?.pattern === "ed" && chunks.slice(i + 1, i + k + 1).every(consonantOnly))) v.pattern = `${v.g}_e`;
    else if ((v.g === "i" && /^(ld|nd|gn|mb)/.test(tail)) || (v.g === "o" && /^(ld|lt|st|ll)/.test(tail))) v.pattern = "old-ind";
    // "change" is a silent-e word; "changing", "danger" and "angel" keep its long a.
    else if (v.g === "a" && /^ng[eiy]/.test(tail)) v.pattern = "a_e";
    else return null;
  }

  for (const c of chunks) c.clips = clipsFor(c.pattern, c.phones);
  if (chunks.some((c) => c.clips.includes("") || (c.pattern !== "irr" && !PATTERN_IDS.has(c.pattern)))) return null;

  const syllables = syllableRanges(word, chunks);
  const patterns = new Set(chunks.map((c) => c.pattern));
  for (const p of blends(chunks, syllables)) patterns.add(p);
  chunks = chunks.map((c) => ({ ...c, spans: c.spans.map((s) => [s[0], s[1]]) as [number, number][] }));
  return { word, chunks, syllables, patterns: PATTERNS.map((p) => p.id).filter((id) => patterns.has(id)) };
}

/** Give every chunk its syllable: one per vowel sound, consonants between them shared out. */
function syllabify(chunks: Chunk[]): void {
  const nuclei = chunks.map((c, i) => (isNucleus(c) ? i : -1)).filter((i) => i >= 0);
  if (!nuclei.length) return;
  chunks.forEach((c) => (c.syl = 0));
  for (let s = 0; s + 1 < nuclei.length; s++) {
    const a = nuclei[s];
    const b = nuclei[s + 1];
    const left = chunks[a];
    const right = chunks[b];
    // The sounded chunks between the two vowels, in order.
    const mid: number[] = [];
    for (let i = a + 1; i < b; i++) if (chunks[i].phones.length) mid.push(i);
    // Consonants a vowel chunk itself starts with ("tion" = SH + vowel); a y-glide is part of the vowel.
    const pre: string[] = [];
    for (const ph of right.phones) {
      if (isVowel(ph)) break;
      if (ph.p !== "Y") pre.push(ph.p);
    }
    // As many consonants as can start a syllable go to the right-hand one.
    let k = 0;
    for (; k < mid.length; k++) {
      const onset = [...mid.slice(k).flatMap((i) => chunks[i].phones.map((p) => p.p)), ...pre];
      if (legalOnset(onset)) break;
    }
    // A single short vowel keeps a consonant to close its syllable (rab-bit, lem-on, dis-like, with-out),
    // except before consonant-le when a single 1-letter consonant sits in between (tri-ple).
    const isSingleShort = SHORT.has(left.pattern) && left.spans[0][1] - left.spans[0][0] === 1;
    const singleMidC = mid.length === 1 && chunks[mid[0]].spans[0][1] - chunks[mid[0]].spans[0][0] === 1;
    const keepForCle = right.pattern === "cle" && singleMidC;
    if (k === 0 && mid.length && isSingleShort && !keepForCle) k = 1;
    // Consonants inside a silent-e pair stay with its vowel (safe-ly).
    if (left.spans.length > 1) k = Math.max(k, mid.filter((i) => chunks[i].spans[0][0] < left.spans[1][0]).length);
    const firstRight = k < mid.length ? mid[k] : b;
    for (let i = firstRight; i < chunks.length; i++) chunks[i].syl = s + 1;
  }
  // Silent letters go with the sound before them.
  for (let i = 1; i < chunks.length; i++) if (!chunks[i].phones.length) chunks[i].syl = chunks[i - 1].syl;
}

/** The letters of each syllable. A doubled consonant between two vowels is split down the middle (rab-bit), but kept intact before another consonant (class-room). */
function syllableRanges(word: string, chunks: Chunk[]): Syllable[] {
  const count = Math.max(...chunks.map((c) => c.syl)) + 1;
  const out: Syllable[] = [];
  let from = 0;
  for (let s = 0; s < count; s++) {
    const mine = chunks.map((c, i) => (c.syl === s ? i : -1)).filter((i) => i >= 0);
    const lastChunk = chunks[mine[mine.length - 1]];
    const nextChunk = chunks[mine[mine.length - 1] + 1];
    let to = s === count - 1 ? word.length : Math.max(...mine.flatMap((i) => chunks[i].spans.map((sp) => sp[1])));
    if (s < count - 1) {
      if ((lastChunk.pattern === "dbl" || (lastChunk.g === "st" && nextChunk?.pattern === "cle")) && nextChunk && isNucleus(nextChunk))
        to = lastChunk.spans[0][0] + 1;
      else if (nextChunk?.pattern === "dbl") to = nextChunk.spans[0][0] + 1;
    }
    out.push({ from, to, chunks: mine.filter((i) => chunks[i].clips.length) });
    from = to;
  }
  return out;
}

/** Blends: two consonant sounds side by side at the start or end of a syllable. */
function blends(chunks: Chunk[], syllables: Syllable[]): string[] {
  const out = new Set<string>();
  const lastSounded = chunks.reduce((n, c, i) => (c.phones.length ? i : n), -1);
  syllables.forEach((_, s) => {
    const mine = chunks.map((c, i) => ({ c, i })).filter((x) => x.c.syl === s && x.c.phones.length);
    const v = mine.findIndex((x) => isNucleus(x.c));
    if (v < 0) return;
    if (mine.slice(0, v).length >= 2) out.add("blend-i");
    // After the vowel: not the n of -nk (taught as one sound) and not an added -s or -ed.
    const coda = mine
      .slice(v + 1)
      .filter((x) => x.c.pattern !== "nk" && !(x.i === lastSounded && (x.c.pattern === "ed" || x.c.g === "s" || x.c.pattern === "apos")));
    const consonants = coda.filter((x) => consonantOnly(x.c)).length;
    if (consonants >= 2) out.add("blend-f");
  });
  return [...out];
}

// ---------- what to do with a word ----------

/** Why a word is said straight away instead of sounded out. */
export type SayReason =
  /** A name in this book. */
  | "name"
  /** A common word that can't be sounded out ("said", "one"): a red word. */
  | "red"
  /** A less common word that can't be sounded out. */
  | "irregular"
  /** It could be sounded out, but with a pattern not ticked as known. */
  | "pattern"
  /** Not in the pronunciation dictionary (a misread, a made-up word, a number). */
  | "unmapped"
  /** Said two ways ("read", "wind"). */
  | "ambiguous"
  /** One sound only ("a", "I"): nothing to blend. */
  | "short";

export interface WordStudy {
  norm: string;
  /** The sounding-out, when the word is regular and said one way. */
  sounded: SoundedWord | null;
  /** Set when the word can't be sounded out at all, whatever patterns are known. */
  why?: Exclude<SayReason, "name" | "pattern">;
}

const studies = new WeakMap<PronDict, Map<string, WordStudy>>();

/** Everything the dictionary and the table say about one word (lower case, edge punctuation stripped). */
export function studyWord(norm: string, dict: PronDict): WordStudy {
  let cache = studies.get(dict);
  if (!cache) studies.set(dict, (cache = new Map()));
  const have = cache.get(norm);
  if (have) return have;
  const entry = dict.lookup(norm);
  let study: WordStudy;
  if (!entry && norm.includes("-")) {
    study = studyHyphenated(norm, dict);
  } else if (!entry) study = { norm, sounded: null, why: "unmapped" };
  else if (entry.ambiguous) study = { norm, sounded: null, why: "ambiguous" };
  else {
    const sounded = soundOut(norm, entry.phones);
    if (!sounded) study = { norm, sounded: null, why: entry.common ? "red" : "irregular" };
    else if (sounded.chunks.filter((c) => c.clips.length).length < 2) study = { norm, sounded, why: "short" };
    else study = { norm, sounded };
  }
  cache.set(norm, study);
  return study;
}

/** Sound out a hyphenated compound ("half-sister", "well-known") by joining its parts. */
function studyHyphenated(norm: string, dict: PronDict): WordStudy {
  const parts = norm.split("-");
  if (parts.length < 2 || parts.some((p) => !/^[a-z']+$/.test(p))) return { norm, sounded: null, why: "unmapped" };
  const studied = parts.map((p) => studyWord(p, dict));
  const fail = studied.find((st) => !st.sounded || (st.why && st.why !== "short"));
  if (fail) return { norm, sounded: null, why: fail.why ?? "unmapped" };

  const chunks: Chunk[] = [];
  const syllables: Syllable[] = [];
  const patternSet = new Set<string>();
  let charOff = 0;
  let sylOff = 0;
  studied.forEach((st, idx) => {
    const s = st.sounded!;
    const chunkBase = chunks.length;
    for (const c of s.chunks) {
      chunks.push({
        ...c,
        spans: c.spans.map(([a, b]) => [a + charOff, b + charOff] as [number, number]),
        syl: c.syl + sylOff,
      });
    }
    const partSyls = s.syllables.map((sy) => ({
      from: sy.from + charOff,
      to: sy.to + charOff,
      chunks: sy.chunks.map((ci) => ci + chunkBase),
    }));
    for (const p of s.patterns) patternSet.add(p);
    charOff += s.word.length;
    if (idx + 1 < studied.length) {
      const lastSylIdx = sylOff + partSyls.length - 1;
      chunks.push({ g: "-", spans: [[charOff, charOff + 1]], phones: [], pattern: "cons", clips: [], syl: lastSylIdx });
      partSyls[partSyls.length - 1].to += 1;
      charOff += 1;
    }
    syllables.push(...partSyls);
    sylOff += partSyls.length;
  });
  const patterns = PATTERNS.map((p) => p.id).filter((id) => patternSet.has(id));
  const sounded: SoundedWord = { word: norm, chunks, syllables, patterns };
  if (chunks.filter((c) => c.clips.length).length < 2) return { norm, sounded, why: "short" };
  return { norm, sounded };
}

/** A red word: common, and not something the phonogram table can sound out. */
export function isRedWord(norm: string, dict: PronDict): boolean {
  return studyWord(norm, dict).why === "red";
}

let loading: Promise<PronDict | null> | null = null;

/** Fetch the pronunciation dictionary once (about 800 KB, cached in IndexedDB for offline reading). */
export function loadPronDict(url = "./pron.txt"): Promise<PronDict | null> {
  loading ??= fetch(url)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((text) => {
      void cacheAsset("pron.txt", text);
      return new PronDict(text);
    })
    .catch(async () => {
      const cached = await readCachedAsset<string>("pron.txt");
      if (cached) return new PronDict(cached);
      loading = null;
      return null;
    });
  return loading;
}

// ---------- what a teacher writes under the word ----------

/** The six syllable types, plus an ending taught whole (-tion, -ed). */
export type SyllableType = "closed" | "open" | "silent-e" | "team" | "r" | "cle" | "ending";

export const SYLLABLE_TYPE_NAMES: Record<SyllableType, string> = {
  closed: "closed",
  open: "open",
  "silent-e": "silent e",
  team: "vowel team",
  r: "r-controlled",
  cle: "consonant-le",
  ending: "ending",
};

export interface WordMarks {
  /** What goes under the letters [from, to): C, V, "e" for a silent e, or the letters of an ending taught whole. */
  labels: { from: number; to: number; label: string }[];
  /** A short (˘) or long (¯) mark over a single vowel letter. */
  vowels: { at: number; mark: "short" | "long" }[];
  /** Character indices of single-letter schwa vowels (marked with ə on the card). */
  schwas: number[];
  /** One per syllable. */
  types: SyllableType[];
  /** One per place the word splits: "VC/CV", "V/CV", "VC/V", "V/V", "V/Cle". Empty before an ending taught whole. */
  splits: string[];
  /** Letters that make one sound together (sh, ck, igh, ai), for underlining. */
  teams: [number, number][];
  /** Glued (welded) sounds, taught as one unit: -ng and -nk families, all, am, an. */
  glued: [number, number][];
}

const R_PATTERNS = new Set(["ar", "or", "er", "ir", "ur", "air", "er-other", "r-unstr"]);
const LONG_SINGLE = new Set(["open", "old-ind", "y-i", "y-e", "a_e", "e_e", "i_e", "o_e", "u_e"]);
const CLOSED_LONG = new Set(["old-ind"]);

/**
 * The marks Orton-Gillingham teaches for a word: C and V under the letters, where it
 * splits and by which pattern, each syllable's type, and short or long over the vowel.
 * A digraph (sh, ck) is one consonant and a vowel team (ai, igh) one vowel; a doubled
 * consonant is two, which is what makes "rabbit" VC/CV.
 */
export function markWord(s: SoundedWord): WordMarks {
  const labels: WordMarks["labels"] = [];
  const vowels: WordMarks["vowels"] = [];
  const schwas: number[] = [];
  const nucleusOf = s.syllables.map((_, syl) => s.chunks.findIndex((c) => c.syl === syl && isNucleus(c)));
  s.chunks.forEach((c) => {
    const [from, to] = c.spans[0];
    if ((c.pattern === "apos" && !c.phones.length) || c.g === "-") return;
    if (c.pattern === "e-silent") labels.push({ from, to, label: "e" });
    else if (c.pattern === "tion" || c.pattern === "ed" || c.pattern === "apos") labels.push({ from, to, label: s.word.slice(from, to) });
    else if (c.pattern === "cle") labels.push({ from, to, label: "le" });
    else if (!isNucleus(c)) {
      // Each letter of a doubled consonant counts; any other consonant chunk is one sound, one C.
      if (c.pattern === "dbl") for (let i = from; i < to; i++) labels.push({ from: i, to: i + 1, label: "C" });
      else labels.push({ from, to, label: "C" });
    } else {
      labels.push({ from, to, label: "V" });
      if (c.spans[1]) labels.push({ from: c.spans[1][0], to: c.spans[1][1], label: "e" });
      // y is left alone: "long y" isn't one sound (my, happy).
      if (to - from === 1 && s.word[from] !== "y") {
        if (SHORT.has(c.pattern)) vowels.push({ at: from, mark: "short" });
        else if (LONG_SINGLE.has(c.pattern)) vowels.push({ at: from, mark: "long" });
        else if (c.pattern === "schwa") schwas.push(from);
      }
    }
  });
  labels.sort((a, b) => a.from - b.from);

  const types = s.syllables.map((sy, i): SyllableType => {
    const v = s.chunks[nucleusOf[i]];
    if (!v) return "closed";
    if (v.pattern === "cle") return "cle";
    if (v.pattern === "tion" || v.pattern === "ed" || v.pattern === "apos") return "ending";
    if (v.spans.length > 1 || /_e$/.test(v.pattern)) return "silent-e";
    if (R_PATTERNS.has(v.pattern) || (v.pattern === "al" && v.g.endsWith("r"))) return "r";
    if (v.spans[0][1] - v.spans[0][0] > 1) return "team";
    // A single vowel letter: closed when a consonant follows it in the syllable, open when it ends it.
    const closed = s.chunks.some((c, k) => k > nucleusOf[i] && c.syl === i && c.phones.length > 0 && c.pattern !== "e-silent");
    return closed || CLOSED_LONG.has(v.pattern) ? "closed" : "open";
  });

  const splits = s.syllables.slice(1).map((sy, i) => {
    if (types[i + 1] === "ending") return "";
    if (sy.from > 0 && s.word[sy.from - 1] === "-") return "";
    // The consonants between the two vowels, by which side of the split their letters fall on.
    const between = labels.filter((l) => l.label === "C" && l.from >= s.chunks[nucleusOf[i]].spans[0][1] && l.to <= s.chunks[nucleusOf[i + 1]].spans[0][0]);
    const left = between.filter((l) => l.from < sy.from).length;
    return `V${"C".repeat(left)}/${"C".repeat(between.length - left)}${types[i + 1] === "cle" ? "le" : "V"}`;
  });
  const teams = s.chunks
    .filter((c) => c.spans.length === 1 && c.spans[0][1] - c.spans[0][0] > 1 && c.phones.length > 0)
    .filter((c) => !["dbl", "cle", "tion", "ed", "apos"].includes(c.pattern) && !R_PATTERNS.has(c.pattern) && !(c.pattern === "al" && c.g.endsWith("r")))
    .map((c) => c.spans[0]);

  const glued: [number, number][] = [];
  s.chunks.forEach((c, i) => {
    const [next, after] = [s.chunks[i + 1], s.chunks[i + 2]];
    if (!next || next.syl !== c.syl || c.spans[0][1] - c.spans[0][0] !== 1) return;
    const from = c.spans[0][0];
    if ((SHORT.has(c.pattern) || c.pattern === "al") && next.pattern === "ng") glued.push([from, next.spans[0][1]]);
    else if (SHORT.has(c.pattern) && next.pattern === "nk" && after?.syl === c.syl && after.phones[0]?.p === "K") glued.push([from, after.spans[0][1]]);
    else if (c.pattern === "al" && next.g === "ll") glued.push([from, next.spans[0][1]]);
    else if (c.pattern === "a-short" && (next.g === "m" || next.g === "n") && (!after || after.syl !== c.syl)) glued.push([from, next.spans[0][1]]);
    else if (c.pattern === "old-ind" && next.pattern !== "silent" && consonantOnly(next)) {
      // Wilson closed-syllable exceptions: -ild, -ind, -old, -olt, -ost (and -oll).
      const end = after && after.syl === c.syl && consonantOnly(after) ? after.spans[0][1] : next.spans[0][1];
      if (end - from >= 3) glued.push([from, end]);
    }
  });
  return { labels, vowels, schwas, types, splits, teams, glued };
}

// ---------- the words the card uses ----------

/** Whose words the card uses: plain Orton-Gillingham, the animal names many classrooms use, or Wilson's. */
export type MarkTerms = "og" | "animals" | "wilson";

export const MARK_TERMS: { id: MarkTerms; label: string }[] = [
  { id: "og", label: "Orton-Gillingham: VC/CV, closed, open, silent e" },
  { id: "animals", label: "Animal names: rabbit, tiger, camel, lion, turtle; magic e, bossy r" },
  { id: "wilson", label: "Wilson: c, o, v-e, r, d, -le; glued sounds boxed" },
];

/** The animal each split pattern is named for. */
const ANIMALS: Record<string, string> = { "VC/CV": "rabbit", "V/CV": "tiger", "VC/V": "camel", "V/V": "lion", "V/Cle": "turtle", "VC/Cle": "turtle" };

const TYPE_WORDS: Record<MarkTerms, Record<SyllableType, string>> = {
  og: SYLLABLE_TYPE_NAMES,
  animals: { ...SYLLABLE_TYPE_NAMES, "silent-e": "magic e", r: "bossy r" },
  wilson: { closed: "c  closed", open: "o  open", "silent-e": "v-e", team: "d  double vowel", r: "r  r-controlled", cle: "-le", ending: "suffix" },
};

export interface CardWords {
  /** The line above the word: how it splits, or a one-syllable word's shape. Empty in Wilson's wording, which names neither. */
  head: string;
  /** Under each syllable. */
  types: string[];
  /** Whether C and V go under the letters. */
  cv: boolean;
  /** Whether letter teams are underlined and glued sounds boxed (Wilson's marking). */
  marked: boolean;
}

/** What the card says for a word, in the chosen wording. */
export function cardWords(s: SoundedWord, marks: WordMarks, terms: MarkTerms): CardWords {
  const types = marks.types.map((t) => TYPE_WORDS[terms][t]);
  if (terms === "wilson") return { head: "", types, cv: false, marked: true };
  const splits = [...new Set(marks.splits.filter(Boolean))];
  const head =
    s.syllables.length > 1
      ? splits.map((p) => (terms === "animals" && ANIMALS[p] ? `${ANIMALS[p]}  ${p}` : p)).join("  ·  ")
      : marks.labels.map((l) => (l.label.length > 1 ? `+${l.label}` : l.label)).join("");
  return { head, types, cv: true, marked: false };
}
