export type IsWord = (word: string) => boolean;

const CONTRACTIONS = new Set(
  (
    "don't can't won't isn't aren't wasn't weren't didn't doesn't haven't hasn't hadn't couldn't shouldn't wouldn't " +
    "mustn't needn't ain't i'm i've i'll i'd you're you've you'll you'd he's he'll he'd she's she'll she'd it's it'll " +
    "we're we've we'll we'd they're they've they'll they'd that's there's what's who's let's here's where's how's y'all"
  ).split(" "),
);

/**
 * Word test that understands contractions (listed, or a word plus 've, 'll, 'd, 're), possessives, hyphenated words and
 * ellipsis-joined words ("UH...STYLIZED"). Case-insensitive.
 */
export function makeIsWord(words: Set<string>): IsWord {
  const part = (p: string): boolean => {
    const w = p.toLowerCase().replace(/^'+|'+$/g, "").replace(/’/g, "'");
    if (!w) return true;
    if (w.length === 1) return w === "a" || w === "i" || w === "o";
    if (words.has(w) || CONTRACTIONS.has(w)) return true;
    // Possessives, and contractions made from any word ("could've", "who'll", "it'd").
    const poss = w.match(/^(.+)'(?:s|ve|ll|d|re)$/);
    return poss ? words.has(poss[1]) : false;
  };
  return (word) => {
    const parts = word.split(/[^\p{L}'’]+/u).filter(Boolean);
    return parts.length > 0 && parts.every(part);
  };
}

/** Splits a run-together word into common words ("ITIS" → ["IT", "IS"]), or null. */
export type SplitWord = (core: string) => string[] | null;

/**
 * Split letters into the fewest common words (2 to 4), as comic lettering's
 * narrow word gaps often run together ("ITIS", "YOUWILL", "BUTIDIDN'T").
 * Pieces must be common words or contractions, so a rarer word or a name is
 * left whole rather than chopped into look-alikes.
 */
export function makeSplitWord(common: Set<string>, isWord?: IsWord): SplitWord {
  const piece = (p: string) => {
    const w = p.toLowerCase().replace(/’/g, "'");
    return w.length === 1 ? w === "a" || w === "i" : common.has(w) || CONTRACTIONS.has(w);
  };
  return (core) => {
    if (core === "IAM") return ["I", "AM"];
    // "A" or "I" run into a longer real word the common list lacks ("ALIAR" → "A LIAR").
    if (isWord && /^[AI]\p{Lu}{4,}$/u.test(core) && isWord(core.slice(1)) && !isWord(core)) return [core[0], core.slice(1)];
    if (core.length < 3 || core.length > 14 || !/^[\p{Lu}']+$/u.test(core)) return null;
    // best[i]: fewest pieces covering core[0..i), with where the last piece starts.
    const best: { n: number; from: number }[] = [{ n: 0, from: -1 }];
    for (let i = 1; i <= core.length; i++) {
      for (let j = 0; j < i; j++) {
        if (best[j] && piece(core.slice(j, i)) && (!best[i] || best[j].n + 1 < best[i].n)) best[i] = { n: best[j].n + 1, from: j };
      }
    }
    const end = best[core.length];
    if (!end || end.n < 2 || end.n > 4) {
      // Fallback for tight kerning of a function word + longer dictionary word ("SMASHIT" → "SMASH IT",
      // "THEPROFESSOR" → "THE PROFESSOR") when the joined token is not itself a word.
      // Exclude short trailing prepositions (-ON, -IN, -AT, -IS, -TO, -OF) that collide with proper names.
      if (isWord && !isWord(core)) {
        const lo = core.toLowerCase();
        const prefixFns = ["the", "and", "for", "not", "you", "our", "his", "her", "are", "was", "with", "from", "into", "this", "that"];
        const suffixFns = ["the", "and", "for", "not", "you", "our", "his", "her", "with", "from", "into", "this", "that", "it"];
        for (const fn of prefixFns) {
          if (lo.startsWith(fn) && lo.length - fn.length >= 4 && isWord(lo.slice(fn.length))) {
            return [core.slice(0, fn.length), core.slice(fn.length)];
          }
        }
        for (const fn of suffixFns) {
          const minRest = fn.length <= 2 ? 5 : 4;
          if (lo.endsWith(fn) && lo.length - fn.length >= minRest && isWord(lo.slice(0, -fn.length))) {
            return [core.slice(0, -fn.length), core.slice(-fn.length)];
          }
        }
      }
      return null;
    }
    const parts: string[] = [];
    for (let i = core.length; i > 0; i = best[i].from) parts.unshift(core.slice(best[i].from, i));
    // "I"/"A" begin or sit inside a phrase ("A MAGIC", "BUT I DIDN'T"); trailing, doubled or in a
    // tiny word they are noise or slang ("OUGHTA", "AAAA", "IIS").
    const single = parts.map((p) => p.length === 1);
    // Four letters split only as "A" or "I" and a word of three ("ALIE" → "A LIE").
    if (single.at(-1) || single.some((s, k) => s && single[k + 1]) || (single.some(Boolean) && core.length < 5 && !(core.length === 4 && parts.length === 2 && single[0]))) return null;
    return parts;
  };
}

let commonWords: Promise<Set<string>> | null = null;

/** The most common words (public/common.txt); offline, none. */
export function loadCommonWords(): Promise<Set<string>> {
  commonWords ??= fetch(`${import.meta.env.BASE_URL}common.txt`)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((t) => new Set(t.split("\n").filter(Boolean)))
    .catch(() => new Set<string>());
  return commonWords;
}

/** Load public/common.txt for splitting run-together words; offline, nothing is split. */
export function loadSplitWord(): Promise<SplitWord> {
  return Promise.all([loadCommonWords(), loadDictionary()]).then(([common, isWord]) => (common.size ? makeSplitWord(common, isWord) : () => null));
}

/**
 * When the reads of one place disagree between two real words a letter apart, the common word
 * of the two. This lettering's n and h, t and f, c and e read as each other, and no count of
 * reads settles it: the one read that differs is right about as often as the rest together
 * ("told" once against "fold" five times, "need" once against "heed" three times; but "not"
 * three times against "hot" once). A word everyone uses beside
 * one hardly anyone does is the better guess ("told", "need", "needs", "new" over "fold", "heed",
 * "heeds", "hew"). Two common words ("now"/"how", "not"/"hot") or two rare ones ("scar"/"sear")
 * are left as read. Returns the word to use instead of `mine`, or null.
 */
export function commonerWord(mine: string, others: string[], common: Set<string>, isWord: IsWord): string | null {
  const plain = (t: string) => t.replace(/[‘’]/g, "'").toLowerCase();
  const me = plain(mine);
  if (me.length < 2 || !/^[\p{L}']+$/u.test(me) || (!isWord(me) && me.length > 2) || common.has(me)) return null;
  const oneOff = (a: string, b: string) => a.length === b.length && [...a].filter((ch, i) => ch !== b[i]).length === 1;
  const seen = others.filter((o) => /^[\p{L}'’]+$/u.test(o) && common.has(plain(o)) && oneOff(plain(o), me)).map(plain);
  const found = [...new Set(seen)];
  if (found.length !== 1) return null;
  // Two letters (a word or not) only on two reads' say: "NE CAN'T STAY" read alike by every bubble
  // read, "WE" by both whole-page reads.
  if (me.length === 2 && seen.length < 2) return null;
  // In the lettering of the word it replaces, or with the capital every read of the word has: "ls
  // that helping" read "Is" by both page reads, the l a capital I.
  const word = found[0];
  const capital = others.filter((o) => plain(o) === word).every((o) => /^\p{Lu}/u.test(o));
  return mine === mine.toUpperCase() ? word.toUpperCase() : /^\p{Lu}/u.test(mine) || capital ? word[0].toUpperCase() + word.slice(1) : word;
}

let loading: Promise<IsWord> | null = null;

/** Load the bundled word list (public/words.txt). Falls back to "everything is a word" so OCR still works offline. */
export function loadDictionary(): Promise<IsWord> {
  loading ??= fetch(`${import.meta.env.BASE_URL}words.txt`)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((t) => makeIsWord(new Set(t.split("\n").filter(Boolean))))
    .catch(() => () => true);
  return loading;
}

/** Single-edit repairs for letters comic fonts confuse (U read as LI or L, D as P or V, I as 1, …). */
function candidates(p: string): string[] {
  const out: string[] = [];
  const at = (re: RegExp, to: string) => {
    for (const m of p.matchAll(re)) out.push(p.slice(0, m.index) + to + p.slice(m.index! + m[0].length));
  };
  at(/LI/g, "U");
  at(/L/g, "U");
  at(/1/g, "I");
  at(/0/g, "O");
  at(/5/g, "S");
  at(/RN/g, "M");
  // Comic lettering's IV often fuses into N ("ACTNITIES" → "ACTIVITIES", "ARRNED" → "ARRIVED").
  at(/N/g, "IV");
  at(/VV/g, "W");
  // A bare-bar I lost between two letters ("POSSBILITY" → "POSSIBILITY"), in a long word only:
  // a short one has too many ways to take an I.
  if (p.length >= 6) for (let i = 1; i < p.length; i++) if (/\p{Lu}{2}/u.test(p.slice(i - 1, i + 1))) out.push(p.slice(0, i) + "I" + p.slice(i));
  at(/CL/g, "D");
  at(/^P/g, "D");
  at(/^O/g, "D");
  // A word's first D, its upright faint, can read as V ("VIDNT" → "DIDN'T").
  at(/^V/g, "D");
  // This lettering's D can read as P anywhere in a word ("KINGPOM"), or as PD ("WRONGEPD").
  at(/PD|DP/g, "D");
  at(/VD|DV/g, "D");
  at(/P/g, "D");
  // Slanted lettering's V can read as U ("NEUER" → "NEVER", white on teal). Last, so
  // every older repair is tried first.
  at(/U/g, "V");
  // "PONT" → "DONT" → "DON'T"
  for (const c of [...out, p]) if (/NT$/.test(c)) out.push(c.slice(0, -1) + "'T");
  return out;
}

/**
 * A contraction whose apostrophe the OCR didn't see: comic lettering's
 * apostrophe is a faint tick, so "HE'LL" reads as "HELL", and with so little
 * confidence that the word would be dropped. Only for words that would
 * otherwise be dropped, so a confidently read "WELL" stays "WELL".
 */
export function restoreApostrophe(text: string): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{Lu}{4,})([^\p{L}]*)$/u);
  if (!m) return null;
  const [, lead, core, trail] = m;
  for (const end of ["LL", "RE", "VE", "M", "D", "S", "T"]) {
    if (!core.endsWith(end)) continue;
    const c = core.slice(0, -end.length) + "'" + end;
    if (CONTRACTIONS.has(c.toLowerCase())) return lead + c + trail;
  }
  return null;
}

/**
 * Lettering whose capital I is a plain bar (no serifs) reads as "|", very
 * confidently, and a word with no letters is dropped: "I can't", "if I did",
 * "I'M" all lost their I. Put the I back where that makes "I" itself, a
 * contraction of it ("|'M"), read surely, or a real word ("|T" → "IT"). Null
 * if there is no bar or it can't be an I.
 */
export function barAsI(text: string, isWord: IsWord, confidence: number): string | null {
  // The bar can also lean a little and read as "/" inside a word ("IRRESPONS/BLE...",
  // "AR/STOCRATS", "W/DGET"), or at the start of an all-caps word ("/PEA" → "IDEA").
  const slashed = text.replace(/(?<=\p{L})\/(?=\p{L})/gu, "I");
  if (slashed !== text) {
    const core = slashed.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const rawCore = text.replace(/^[^\p{L}\p{N}/]+|[^\p{L}\p{N}/]+$/gu, "");
    const sides = rawCore.split("/");
    const capsName =
      /^\p{Lu}[\p{Lu}'’]{2,}$/u.test(core) &&
      sides.length >= 2 &&
      sides.some((s) => s.length >= 2) &&
      !sides.every((s) => isWord(s));
    // The bar read twice, as "/" and as the I beside it ("SECT/IONS"): drop the slash.
    const dropped = text.replace(/(?<=\p{L})\/(?=\p{L})/gu, "");
    const dcore = dropped.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!(/^\p{L}+$/u.test(core) && isWord(core)) && /\/I|I\//.test(text) && /^\p{L}+$/u.test(dcore) && isWord(dcore)) return dropped;
    if ((/^\p{L}+$/u.test(core) && isWord(core)) || capsName) return barAsI(slashed, isWord, confidence) ?? slashed;
  }
  const leadSlash = text.match(/^([^\p{L}\p{N}/]*)\/(\p{Lu}{2,})([^\p{L}\p{N}]*)$/u);
  if (leadSlash) {
    const asI = "I" + leadSlash[2];
    const repaired = isWord(asI) ? asI : correctWord(asI, isWord);
    if (isWord(repaired)) return leadSlash[1] + repaired + leadSlash[3];
  }
  if (!text.includes("|")) return null;
  const fixed = text.replace(/\|/g, "I");
  const core = fixed.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  // A bubble's tail or outline edge reads as a bar too, but less surely (~60-75).
  if ((core === "I" || /^I['’](M|LL|D|VE|m|ll|d|ve)$/u.test(core)) && confidence >= 85) return fixed;
  if (core.length > 1 && /^[\p{L}'’]+(?:(?:\.{2,}|…|—|–|-)[\p{L}'’]+)*$/u.test(core) && isWord(core)) return fixed;
  return null;
}

/**
 * A comic capital W whose first stroke reads as an opening bracket, its second as a letter or
 * nothing: "(JORRIED", "(DORRIED", "(VORRIED" and "(ORRIED" were four reads of "WORRIED".
 * A W for the bracket (and the letter after it) when that makes a word and the
 * word without the bracket isn't one ("(JUST" is just a bracket). Null otherwise.
 */
export function parenAsW(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}\p{N}(]*)\((\p{Lu}+)([^\p{L}\p{N}]*)$/u);
  if (!m || isWord(m[2])) return null;
  for (const rest of [m[2].slice(1), m[2]]) if (rest.length >= 3 && isWord("W" + rest)) return m[1] + "W" + rest + m[3];
  return null;
}

/**
 * A capital U whose left stroke is short, read as J, in a word in capitals that isn't one while
 * the same word with each J a U is ("BJT" for "BUT", "HRJMPH" for "HRUMPH"). Null otherwise.
 */
export function jAsU(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}\p{N}]*)(\p{Lu}*J\p{Lu}*)([^\p{L}\p{N}]*)$/u);
  if (!m || m[2].length < 3 || isWord(m[2])) return null;
  const u = m[2].replace(/J/g, "U");
  return isWord(u) ? m[1] + u + m[3] : null;
}

/**
 * The same bare-bar capital I, read as a small l instead of "|": Tesseract does that when
 * the bar hangs off other marks ("l...l was just trying" for "I...I", "Um...l don't") or
 * starts a word ("lzzy" for "Izzy", "lt's"). Three shapes, each of which no English word has:
 *  - a piece of the word that is a lone l, or l with I's contractions ("l'm"): no word is spelled "l";
 *  - a non-word that a capital I for its first l makes a word ("lt" → "It", "lsn't");
 *  - a non-word of four letters or more starting l + consonant ("lg…", "lr…"; ll is "llama"): words
 *    and names can start I + consonant, never l + consonant, so it is a name with I ("Izzy").
 * A lone l with nothing around it can also be a bubble's tail, like the bar: only when read surely.
 */
export function ellAsI(text: string, isWord: IsWord, confidence: number): string | null {
  if (!text.includes("l")) return null;
  const pieces = text.split(/([^\p{L}'’]+)/u);
  const lettered = pieces.filter((p, i) => i % 2 === 0 && p).length;
  const fixed = pieces
    .map((p, i) => {
      if (i % 2 || p[0] !== "l") return p;
      const asI = "I" + p.slice(1);
      if (/^l(['’](m|ll|d|ve))?$/iu.test(p)) return p === "l" && lettered === 1 && confidence < 85 ? p : asI;
      if (!/^l[\p{Ll}'’]+$/u.test(p) || isWord(p)) return p;
      if (isWord(asI) && asI.length > 1) return asI;
      return p.replace(/[^\p{L}]/gu, "").length >= 4 && /^l[bcdfghjkmnpqrstvwxz]/.test(p) ? asI : p;
    })
    .join("");
  return fixed === text ? null : fixed;
}

/**
 * Some comic lettering draws A with a flat top and a long leg (Stylized's white-on-black
 * balloons in some graphic novels), and it reads as R: "SPERK", "SERRCH",
 * "MRKE", "JERLOUSY", "HRS". A capitalised non-word of four or more letters that turns
 * into a word with A for one or more of its R's shows a page has that lettering.
 */
export function showsAReadAsR(text: string, isWord: IsWord): boolean {
  const core = text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (core.length < 4 || !/R/.test(core) || !/^\p{Lu}[\p{Lu}'-]*$/u.test(core) || isWord(core)) return false;
  return rForA(core).some((t) => isWord(t));
}

/** Every way of reading some of a word's R's (up to four of them) as A. */
function rForA(core: string): string[] {
  const at = [...core.matchAll(/R/g)].map((m) => m.index!).slice(0, 4);
  const out: string[] = [];
  for (let mask = 1; mask < 1 << at.length; mask++) {
    let t = core;
    at.forEach((i, k) => {
      if (mask & (1 << k)) t = t.slice(0, i) + "A" + t.slice(i + 1);
    });
    out.push(t);
  }
  return out;
}

/**
 * Real but rare words that, in A-as-R lettering, are the A word misread: "RS" for "AS", "DRYS"
 * for "DAYS" (read "PRYS", its P mended to D before the page showed its A's read as R),
 * "RASHES" for "ASHES", "HERD" for "HEAD", "FAVES" for "FADES" (read "FRVES").
 * Not every swap to a commoner word: "LORD" is no "LOAD".
 */
const RARE_R_FOR_A = new Map([["RS", "AS"], ["WRIT", "WAIT"], ["HRS", "HAS"], ["DRYS", "DAYS"], ["RASHES", "ASHES"], ["HERD", "HEAD"], ["FAVES", "FADES"]]);

/** "RS" -> "AS" for a word in RARE_R_FOR_A, keeping punctuation; null otherwise. */
export function rareRForA(text: string): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{Lu}+)([^\p{L}]*)$/u);
  const a = m && RARE_R_FOR_A.get(m[2]);
  return a ? m[1] + a + m[3] : null;
}

/**
 * On a page with that lettering: a capitalised non-word that reading some of its R's as A,
 * its P's and V's as D (this lettering's D reads as both) and its N's as H ("NUMAN" for
 * "HUMAN"), turns into a word gets it,
 * with as few letters changed as can be ("SPERK" -> "SPEAK", "RS" -> "AS", "PRRE" -> "DARE",
 * "ENPEP" -> "ENDED", "KIVS" -> "KIDS"; a last Y is its D too: "SHOULY",
 * "INSTERY"); or, when none does, one that also needs a single repair
 * of the lettering's other slips ("VETONRTE" -> "DETONATE"). Null when no such word, or more than
 * one with the fewest changes, comes out. A rare word it comes to is mended on (RARE_R_FOR_A:
 * "FRVES" -> "FAVES" -> "FADES").
 */
export function swapRA(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{Lu}[\p{Lu}'’-]*)([^\p{L}]*)$/u);
  if (!m || !/[RPVN]|Y$/.test(m[2]) || isWord(m[2])) return null;
  const w = m[2];
  const at = [...w.matchAll(/[RPVN]|Y$/g)].map((x) => x.index!).slice(0, 6);
  const byChanges = new Map<number, Set<string>>();
  const swapped: string[] = [];
  for (let mask = 1; mask < 1 << at.length; mask++) {
    let t = w;
    let k = 0;
    at.forEach((i, b) => {
      if (mask & (1 << b)) {
        t = t.slice(0, i) + (w[i] === "R" ? "A" : w[i] === "N" ? "H" : "D") + t.slice(i + 1);
        k++;
      }
    });
    if (isWord(t)) (byChanges.get(k) ?? byChanges.set(k, new Set()).get(k)!).add(t);
    swapped.push(t);
  }
  const fewest = [...byChanges.keys()].sort((a, b) => a - b)[0];
  let found = fewest === undefined ? new Set<string>() : byChanges.get(fewest)!;
  if (!found.size && w.length >= 4) found = new Set(rForA(w).flatMap((t) => candidates(t).filter((c) => isWord(c))));
  // Its A read as RA: "HRALF-" is "HALF-".
  if (!found.size && w.length >= 4)
    found = new Set([...w.matchAll(/RA/g)].map((x) => w.slice(0, x.index!) + w.slice(x.index! + 1)).filter((t) => isWord(t.replace(/-$/, ""))));
  // Its D read both as V and as VD: "INVEEVD" is "INDEED". Long words only.
  if (!found.size && w.length >= 6) found = new Set(swapped.flatMap((t) => candidates(t).filter((c) => /VD|DV|PD|DP/.test(t) && isWord(c))));
  // Its A read as N as well, and a first A as J or S: "NPPROPRINTE", "SPPROPRIRTE" and
  // "JPPROPRINTE" are "APPROPRIATE". Long words only, with the fewest changes.
  if (!found.size && w.length >= 8) {
    const v = w.replace(/^[JSN](?=[^AEIOU])/, "A");
    const ats = [...v.matchAll(/[RN]/g)].map((x) => x.index!).slice(0, 6);
    let best = Infinity;
    for (let mask = 1; mask < 1 << ats.length; mask++) {
      let t = v;
      ats.forEach((i, b) => { if (mask & (1 << b)) t = t.slice(0, i) + "A" + t.slice(i + 1); });
      if (!isWord(t)) continue;
      const k = [...t].filter((ch, i) => ch !== w[i]).length;
      if (k < best) { best = k; found = new Set([t]); } else if (k === best) found.add(t);
    }
  }
  if (found.size !== 1) return null;
  const t = m[1] + [...found][0] + m[3];
  return rareRForA(t) ?? t;
}

/**
 * Some comic lettering's D reads as P. A non-word that becomes a word with a D
 * for a P ("KINGPOM", "OLPER") shows a page has that lettering.
 */
export function showsDReadAsP(text: string, isWord: IsWord): boolean {
  const core = text.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (!/P/.test(core) || !/^\p{Lu}[\p{Lu}'-]*$/u.test(core) || isWord(core)) return false;
  if (/PD|DP/.test(core) && isWord(core.replace(/PD|DP/, "D"))) return true;
  return [...core.matchAll(/P/g)].some((m) => isWord(core.slice(0, m.index) + "D" + core.slice(m.index! + 1)));
}

/**
 * Real but rare words that, on a page with that lettering, are almost always
 * the common D word misread: SCOWL level 35+ words whose D-for-P twin is level 10
 * ("PARE" → "DARE", "PONE" → "DONE"), minus ones a story plausibly means (pear, mop, harp, "earn your rep").
 */
const RARE_P_FOR_D = new Map(
  (
    "pare:dare pared:dared pone:done pied:died pate:date pates:dates peal:deal peals:deals pealing:dealing reap:read " +
    "reaps:reads reaping:reading reaper:reader reapers:readers goop:good wiper:wider prawn:drawn " +
    "propped:dropped propping:dropping"
  )
    .split(" ")
    .map((p) => p.split(":") as [string, string]),
);

/**
 * "PARE" → "DARE" for a word in RARE_P_FOR_D, keeping punctuation; null otherwise.
 * After "TO", "PIE" is a verb, so it's "DIE" ("TOO EARLY TO PIE").
 */
export function rareDReadAsP(text: string, prev = ""): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{Lu}+)([^\p{L}]*)$/u);
  if (m && m[2] === "PIE" && prev.replace(/[^\p{L}]/gu, "") === "TO") return m[1] + "DIE" + m[3];
  const d = m && RARE_P_FOR_D.get(m[2].toLowerCase());
  return d ? m[1] + d.toUpperCase() + m[3] : null;
}

/**
 * A bold D read as P in a set phrase, making another real word ("LUCKY PUCK" → "LUCKY DUCK").
 * After the phrase's first word, on a page lettered in capitals, return the D word.
 */
const PHRASE_P_FOR_D = new Map([
  ["lucky", ["puck", "duck"]],
  ["sitting", ["puck", "duck"]],
  ["odd", ["puck", "duck"]],
]);
export function phrasePForD(text: string, prev = ""): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{Lu}+)([^\p{L}]*)$/u);
  const pair = m && PHRASE_P_FOR_D.get(prev.replace(/[^\p{L}]/gu, "").toLowerCase());
  return pair && m[2].toLowerCase() === pair[0] ? m[1] + pair[1].toUpperCase() + m[3] : null;
}

/**
 * "YOU PARED TO CROSS THE BRIDGE": "pared to" + a verb is "dared to" on any
 * page, whatever its lettering; nobody pares to do something.
 */
export function paredTo(text: string, next = ""): string | null {
  const m = text.match(/^([^\p{L}]*)(PARED?|PARES|PARING)([^\p{L}]*)$/u);
  if (!m || next.replace(/[^\p{L}]/gu, "") !== "TO") return null;
  return m[1] + "D" + m[2].slice(1) + m[3];
}

/**
 * Rounded lowercase comic lettering closes its c nearly into an e, and Tesseract reads it
 * as e in every read and in a close-up ("merey" for "mercy", "ean" for "can", "ean't",
 * "erush"; over a hundred words in one long book). A non-word of three or more letters
 * that exactly one c/e swap turns into a word gets it. A word with two c's can lose both
 * ("eonvineed" for "convinced"): when no single swap makes a word, two e's read as c do,
 * if only one pair does. Names and other non-words no such swap makes a word of stay as read.
 *
 * A long word the dictionary lacks is often a front part plus a word it has: "flycatching"
 * (fly + catching), "Hydrodynamics" (hydro + dynamic + s), read "flycatehing" and
 * "Hydrodynamies". When no
 * swap makes a whole word, one that makes the word end in a dictionary word of five or more
 * letters (or one plus s) is taken, with the swapped letter inside that word, not its first
 * letter: a swap at the seam builds a word out of nothing ("chaperone" is not "chap" + "crone").
 */
export function swapCE(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{L}[\p{Ll}'’-]{2,})([^\p{L}]*)$/u);
  if (!m || m[2].replace(/[^\p{L}]/gu, "").length < 3 || isWord(m[2])) return null;
  const w = m[2];
  const swap = (t: string, i: number) => t.slice(0, i) + (t[i] === "c" ? "e" : "c") + t.slice(i + 1);
  const one = new Set<string>();
  for (let i = 0; i < w.length; i++) if ((w[i] === "c" || w[i] === "e") && isWord(swap(w, i))) one.add(swap(w, i));
  const found = one;
  if (!found.size) {
    for (let i = 0; i < w.length; i++) {
      if (w[i] !== "e") continue;
      for (let j = i + 1; j < w.length; j++) if (w[j] === "e" && isWord(swap(swap(w, i), j))) found.add(swap(swap(w, i), j));
    }
  }
  if (!found.size) {
    for (let i = 0; i < w.length; i++) if ((w[i] === "c" || w[i] === "e") && endsInWord(swap(w, i), i, isWord)) found.add(swap(w, i));
  }
  return found.size === 1 ? m[1] + [...found][0] + m[3] : null;
}

/** Does t end in a dictionary word of 5+ letters (or one plus s) that starts after a front part of 3+ letters and before position i? */
function endsInWord(t: string, i: number, isWord: IsWord): boolean {
  if (!/^\p{L}+$/u.test(t)) return false;
  for (let k = 3; k < i; k++) {
    const tail = t.slice(k);
    const core = tail.replace(/s$/, "");
    if (core.length >= 5 && (isWord(tail) || isWord(core))) return true;
  }
  return false;
}

/**
 * Round-hand lettering's a (one bowl, no stroke on top) reads as o: "gove" for "gave".
 * A lowercase non-word of four or more letters that exactly one
 * o-to-a swap turns into a word gets it. Capitalised words stay as read, as names often
 * are ("San Diego", "Capitol"), and so do shorter ones, too easily made into some word.
 */
export function swapOA(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{Ll}[\p{Ll}'’-]{3,})([^\p{L}]*)$/u);
  if (!m || m[2].replace(/[^\p{L}]/gu, "").length < 4 || isWord(m[2])) return null;
  const w = m[2];
  const found = new Set<string>();
  for (let i = 0; i < w.length; i++) {
    if (w[i] !== "o") continue;
    const t = w.slice(0, i) + "a" + w.slice(i + 1);
    if (isWord(t)) found.add(t);
  }
  return found.size === 1 ? m[1] + [...found][0] + m[3] : null;
}

/**
 * An h whose ascender is lost (touching a descender from the line above, "outstanding"'s g
 * on "photographic") reads as n in every read: "pnotographic". And an
 * n with a mark on it reads as h. A lowercase non-word of four or more letters that exactly
 * one h/n swap turns into a word gets it. Names and other non-words no swap makes a word of
 * stay as read.
 */
export function swapHN(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{L}[\p{Ll}'’-]{3,})([^\p{L}]*)$/u);
  if (!m || m[2].replace(/[^\p{L}]/gu, "").length < 4 || isWord(m[2])) return null;
  const w = m[2];
  const found = new Set<string>();
  for (let i = 0; i < w.length; i++) {
    if (w[i] !== "h" && w[i] !== "n") continue;
    const t = w.slice(0, i) + (w[i] === "h" ? "n" : "h") + w.slice(i + 1);
    if (isWord(t)) found.add(t);
  }
  return found.size === 1 ? m[1] + [...found][0] + m[3] : null;
}

/**
 * Rounded lowercase comic lettering fuses "rn" into "m" ("concems" for "concerns", or
 * combined with c-as-e: "eoncems" for "concerns"). A non-word of
 * four or more letters that one m→rn swap (or one m→rn plus one e→c swap) turns into a
 * unique word gets it.
 */
export function swapRNM(text: string, isWord: IsWord): string | null {
  const m = text.match(/^([^\p{L}]*)(\p{L}[\p{Ll}'’-]{3,})([^\p{L}]*)$/u);
  if (!m || !m[2].includes("m") || m[2].replace(/[^\p{L}]/gu, "").length < 4 || isWord(m[2])) return null;
  const w = m[2];
  const found = new Set<string>();
  for (let i = 0; i < w.length; i++) {
    if (w[i] !== "m") continue;
    const t = w.slice(0, i) + "rn" + w.slice(i + 1);
    if (isWord(t)) found.add(t);
  }
  if (!found.size) {
    for (let i = 0; i < w.length; i++) {
      if (w[i] !== "m") continue;
      const rn = w.slice(0, i) + "rn" + w.slice(i + 1);
      for (let j = 0; j < rn.length; j++) {
        if (rn[j] !== "e") continue;
        const t = rn.slice(0, j) + "c" + rn.slice(j + 1);
        if (isWord(t)) found.add(t);
      }
    }
  }
  return found.size === 1 ? m[1] + [...found][0] + m[3] : null;
}

/**
 * In bare-bar-I lettering, Roman numeral "III" reads as "Ill" ("Pont Alexandre Ill").
 * Capitalised "Ill" mid-sentence right after a capitalised name
 * or title is never the adjective "ill"; it is "III".
 */
export function romanThree(text: string, prev = ""): string | null {
  const m = text.match(/^([^\p{L}]*)(Ill)([^\p{L}]*)$/u);
  if (!m || !prev) return null;
  if (!/^[^\p{L}]*\p{Lu}/u.test(prev) || /[.!?]["”’)]*$/.test(prev)) return null;
  return m[1] + "III" + m[3];
}

/**
 * A drawn-out "So" starting a token joined to the next word by an ellipsis, its round
 * letters read as digits: "Sooooo...where" as "500000...Where",
 * which a tap would say as a number. A 5 and then only 0s, before an ellipsis and a
 * word, becomes S and o's. Numbers anywhere else stay.
 */
export function digitsAsLetters(text: string): string | null {
  const m = text.match(/^([^\p{L}\p{N}]*)(50+)(\.{2,}|…)(?=[^\p{N}]*\p{L}{2})/u);
  return m ? m[1] + "S" + "o".repeat(m[2].length - 1) + text.slice(m[1].length + m[2].length) : null;
}

const SENTENCE_END = /[.!?…]["'”’)]*$/;

/**
 * Slanted lettering's capital I and exclamation mark read as a slash
 * ("ON FINN!" read "FINN/", and "I do not!" read "/ do not!", its "/" then dropped):
 * a lone "/" that starts a sentence with a word after it is "I", and a "/" ending a word is "!".
 */
export function slantAsSlash(text: string, prev: string | undefined, next: string | undefined): string | null {
  if (text === "/") return next && /^\p{L}/u.test(next) && (!prev || SENTENCE_END.test(prev)) ? "I" : null;
  return /^[^\p{L}]*\p{L}{2,}\/$/u.test(text) ? text.slice(0, -1) + "!" : null;
}

/**
 * "I'll" whose apostrophe went unseen, in lettering with small letters ("Yes. Ill cooperate."):
 * "Ill" starting a sentence with a small-letter word after it.
 * (After a name, "Ill" is the numeral III: see romanThree.)
 */
export function illAsIll(text: string, prev: string | undefined, next: string | undefined): string | null {
  return text === "Ill" && next && /^\p{Ll}/u.test(next) && (!prev || SENTENCE_END.test(prev)) ? "I'll" : null;
}

/**
 * "so" read as "50" in lettering with small letters ("Shopping here is 50 expensive!", "and
 * 50 we waited"). A number reads as that number
 * every time; this one came back "50" from some reads and "$0" from another, and it is the
 * disagreement that tells them apart. `others` are the other reads of the same place.
 */
export function soAsFifty(text: string, others: string[]): string | null {
  const m = text.match(/^([$5sS][0oO])([.,!?…]*)$/);
  if (!m || /^(so|So|SO)$/.test(m[1])) return null;
  const forms = new Set([m[1], ...others.map((o) => o.match(/^([$5sS][0oO])[.,!?…]*$/)?.[1]).filter((o): o is string => !!o)]);
  const digits = [...forms].some((f) => f === "50");
  const notDigits = [...forms].some((f) => f !== "50");
  return digits && notDigits ? "so" + m[2] : null;
}

/** Repair a word (letters part only) when it isn't a word but one simple edit makes it one. */
export function correctWord(word: string, isWord: IsWord): string {
  if (isWord(word)) return word;
  return word
    .split(/([^\p{L}\p{N}'’]+)/u)
    .map((p, i) => {
      if (i % 2 || !p || isWord(p)) return p;
      return candidates(p).find((c) => isWord(c)) ?? p;
    })
    .join("");
}
