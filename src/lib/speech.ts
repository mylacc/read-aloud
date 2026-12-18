export interface SpeechSettings {
  voiceURI: string;
  /** 0.5–1.5; 1 is the voice's normal speed. */
  rate: number;
}

export const DEFAULT_SPEECH: SpeechSettings = { voiceURI: "", rate: 0.85 };

export function speechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

/** Voices load asynchronously in most browsers. */
export function getVoices(): Promise<SpeechSynthesisVoice[]> {
  if (!speechSupported()) return Promise.resolve([]);
  const now = speechSynthesis.getVoices();
  if (now.length) return Promise.resolve(now);
  return new Promise((resolve) => {
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener("voiceschanged", done, { once: true });
    setTimeout(done, 1500);
  });
}

/** Best-sounding default: a local voice in the page language, preferring enhanced/premium ones. */
export function pickDefaultVoice(voices: SpeechSynthesisVoice[], lang = navigator.language || "en-US"): SpeechSynthesisVoice | undefined {
  const base = lang.split("-")[0];
  const inLang = voices.filter((v) => v.lang.replace("_", "-").toLowerCase().startsWith(base.toLowerCase()));
  const pool = inLang.length ? inLang : voices;
  const score = (v: SpeechSynthesisVoice) =>
    (v.lang.replace("_", "-") === lang ? 4 : 0) +
    (/premium|enhanced|natural|neural/i.test(v.name) ? 3 : 0) +
    (v.localService ? 1 : 0) +
    (/samantha|ava|allison|google us english/i.test(v.name) ? 1 : 0);
  return [...pool].sort((a, b) => score(b) - score(a))[0];
}

/**
 * Candidate unstretched forms of a comic exclamation with 3+ repeated letters
 * ("yyyyyyyeeeees" → ["yes", "yees", ...], "yeeeeeaaaaaahhh" → ["yeah", ...],
 * "ahhhhhhh" → ["ah", "ahh"]). Used so the narrator word list can play "yes",
 * "yeah" or "ah" for stretched lettering.
 * Empty when the word has no 3+ letter run or is Roman numeral "iii".
 */
export function unstretchCandidates(norm: string): string[] {
  if (!norm || /^i{3}$/i.test(norm) || !/(\p{L})\1{2,}/iu.test(norm)) return [];
  // Split into alternating non-runs and 3+-letter runs.
  const runs: { text: string; ch?: string }[] = [];
  let last = 0;
  for (const m of norm.matchAll(/(\p{L})\1{2,}/giu)) {
    if (m.index! > last) runs.push({ text: norm.slice(last, m.index) });
    runs.push({ text: m[0], ch: m[1] });
    last = m.index! + m[0].length;
  }
  if (last < norm.length) runs.push({ text: norm.slice(last) });
  const stretchIdx = runs.flatMap((r, i) => (r.ch ? [i] : []));
  if (stretchIdx.length > 4) return [norm.replace(/(\p{L})\1{2,}/giu, "$1")];
  // Prefer single-letter collapses first ("yes", "yeah", "ah", "so"), then doubled ("cool", "hmm").
  const out: string[] = [];
  const total = 1 << stretchIdx.length;
  for (let mask = 0; mask < total; mask++) {
    const parts = runs.map((r) => r.text);
    stretchIdx.forEach((ri, bit) => {
      const ch = runs[ri].ch!;
      parts[ri] = mask & (1 << bit) ? ch + ch : ch;
    });
    out.push(parts.join(""));
  }
  return out;
}

/** Interjections whose stretched form keeps a doubled letter ("hmmmm" → "hmm", "shhhh" → "shh"). */
const DOUBLE_INTERJECTION = /^(?:hm+|sh+|br+|gr+|aw+|er+|z+)$/i;

function unstretchToken(word: string): string {
  if (/^I{3}$/.test(word) || !/(\p{L})\1{2,}/iu.test(word)) return word;
  // A scream drawn out in A's ("AAAA"): "ahh", not the word "a".
  if (/^a{3,}h*$/i.test(word)) return word[0] === "A" ? "AHH" : "ahh";
  const collapsed = word.replace(/(\p{L})\1{2,}/giu, "$1");
  if (DOUBLE_INTERJECTION.test(collapsed)) {
    return word.replace(/(\p{L})\1{2,}/giu, "$1$1");
  }
  return collapsed;
}

/** Initials a voice says as a word once in small letters: kept in capitals. */
const ACRONYMS = new Set("adhd fbi cia ufo dna cpr nyc".split(" "));

/**
 * Letters joined by dots are said as letters: "R.O.F.L." → "R O F L.".
 * The last dot stays, as the sentence may end there.
 */
export function spellDotted(text: string): string {
  return text.replace(/(?<![\p{L}\p{N}.])((?:\p{L}\.){2,}\p{L}?)(?![\p{L}\p{N}])/gu, (all: string) => {
    const letters = all.replace(/\./g, "");
    const end = all.endsWith(".") ? "." : "";
    return letters.toUpperCase().split("").join(" ") + end;
  });
}

/** Real prefixes that also begin the word after their hyphen ("re-read", "co-conspirator"): not a stutter. */
const PREFIXES = new Set("re co de un in pre pro non mis dis sub bi tri".split(" "));
/** A letter named before a word that happens to start with it ("D-Day", "S-shaped"): not a stutter either. */
const LETTER_COMPOUNDS = new Set("d-day s-shaped c-shaped c-clamp c-clef c-section t-tail t-top b-boy b-ball g-girl".split(" "));

/**
 * The word a stutter is of: "A-ARE" → "ARE", "H-HOW?" → "HOW?", "W-W-WHAT" → "WHAT",
 * "TH-THE" → "THE". A voice reads "A-ARE" as the letter
 * A and then "are", and the narrator has no clip for it, so a tap on a stuttered word says the
 * word. Each start must be the word's own first letter or letters; a doubled word ("no-no",
 * "bye-bye"), a real prefix ("re-read") and other hyphenated words stay as they are.
 */
export function unstutter(text: string): string {
  return text.replace(/(?<![\p{L}\p{N}'’-])((?:\p{L}{1,3}-)+)(\p{L}[\p{L}'’]*)(?!-?[\p{L}\p{N}])/gu, (all: string, starts: string, word: string) => {
    if (LETTER_COMPOUNDS.has(all.toLowerCase())) return all;
    const lower = word.toLowerCase();
    const stutter = starts
      .slice(0, -1)
      .toLowerCase()
      .split("-")
      .every((p) => lower.startsWith(p) && (p.length === 1 || (p.length < lower.length && !PREFIXES.has(p))));
    return stutter ? word : all;
  });
}

/**
 * Comic lettering is usually ALL CAPS, which some voices spell out ("US" →
 * "U. S."). Speak caps-heavy text in normal case, read standalone Roman numeral
 * "III" as "three" instead of "Iii", and collapse stretched comic exclamations
 * ("Yyyyyyyeeeees", "YEEEEEAAAAAAHHH", "AHHHHHHH") so voices don't spell them out.
 */
export function speakable(text: string): string {
  // Replace standalone Roman numeral "III" before downcasing (else it becomes "Iii").
  let out = text.replace(/(^|[^\p{L}])III(?=[^\p{L}]|$)/gu, "$1three");
  // A stuttered word ("A-ARE") is said as its word.
  out = unstutter(out);
  out = out.replace(/\p{L}+/gu, unstretchToken);
  const letters = out.replace(/[^\p{L}]/gu, "");
  const upper = letters.replace(/[^\p{Lu}]/gu, "").length;
  if (letters.length >= 2 && upper / letters.length > 0.8) {
    const lowered = out
      .toLowerCase()
      .replace(/\p{L}+/gu, (w: string) => (ACRONYMS.has(w) ? w.toUpperCase() : w))
      .replace(/\bi\b/g, "I")
      .replace(/(^|[.!?]\s+)(\p{Ll})/gu, (_, p, c) => p + c.toUpperCase());
    return spellDotted(lowered);
  }
  return spellDotted(out);
}

/** What joins two words into one read token without a space: an ellipsis or a dash (not a hyphen). */
const JOINER = /\.{2,}|…|—|–|-{2,}/gu;

/**
 * The word a tap meant, when the word box holds two words joined by an ellipsis or a dash
 * ("evidence...so", "blaze—or"). The page keeps them as one token
 * (the read and the narrator match it that way), but a tap on one half should say that half,
 * not both with a pause or "dash" between. `at` is where the tap landed across the box, 0 at its
 * left edge and 1 at its right; letters are taken as equally wide. Edge punctuation goes too.
 * Text with no joiner, or a hyphenated word ("well-known"), comes back whole.
 */
export function tappedPart(text: string, at: number): string {
  const parts: { word: string; from: number; to: number }[] = [];
  let from = 0;
  for (const m of [...text.matchAll(JOINER), { index: text.length, 0: "" } as unknown as RegExpMatchArray]) {
    const piece = text.slice(from, m.index);
    const word = piece.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (word) parts.push({ word, from, to: m.index! });
    from = m.index! + m[0].length;
  }
  if (parts.length < 2) return text;
  const x = Math.min(1, Math.max(0, at)) * text.length;
  // The part the tap is on, or the nearest one when it is on the joiner.
  const dist = (p: (typeof parts)[number]) => (x < p.from ? p.from - x : x > p.to ? x - p.to : 0);
  return parts.reduce((best, p) => (dist(p) < dist(best) ? p : best)).word;
}

export interface SpeakOptions {
  rate?: number;
  /** Character offset (into the spoken text) of each word as it is spoken, where the voice reports it. */
  onBoundary?: (charIndex: number) => void;
  onEnd?: () => void;
}

let voiceCache: SpeechSynthesisVoice[] = [];
void getVoices().then((v) => (voiceCache = v));

/** Other audio (the narrator's clips) that must stop when the computer voice speaks or is stopped. */
const otherAudio = new Set<() => void>();

export function onStopSpeaking(stop: () => void): void {
  otherAudio.add(stop);
}

/** Grown-up custom pronunciation overrides (synced from /api/pronunciations). */
const customPronunciations = new Map<string, string>();

export function setCustomPronunciations(entries: Record<string, string>): void {
  customPronunciations.clear();
  for (const [k, v] of Object.entries(entries)) {
    const key = k.trim().toLowerCase();
    const val = v.trim();
    if (key && val) customPronunciations.set(key, val);
  }
}

export function getCustomPronunciations(): Record<string, string> {
  return Object.fromEntries(customPronunciations);
}

/** The word a possessive is of, and its ending: "CLARA'S" → ["CLARA", "'S"]; curly apostrophes too. */
function possessive(word: string): [string, string] | null {
  const m = /^(.+?)(['’][sS]?)$/u.exec(word);
  return m && /\p{L}{2}$/u.test(m[1]) ? [m[1], m[2]] : null;
}

/**
 * Apply custom grown-up pronunciation overrides to `text`, returning the respelled
 * string plus a character-index mapper back into `text` so Web Speech `onBoundary`
 * word highlights stay aligned.
 */
export function applyPronunciations(text: string): { said: string; position: (i: number) => number } {
  const changes: { end: number; delta: number }[] = [];
  let delta = 0;
  const said = text.replace(/[\p{L}]+(?:['’][\p{L}]+)*['’]?/gu, (word, start: number) => {
    const key = word.toLowerCase().replace(/’/g, "'");
    let sound = customPronunciations.get(key);
    const owner = sound ? null : possessive(key);
    if (owner) {
      const base = customPronunciations.get(owner[0]);
      if (base) sound = base + owner[1].replace("’", "'").toLowerCase();
    }
    if (!sound) return word;
    delta += word.length - sound.length;
    changes.push({ end: start + word.length - delta, delta });
    return sound;
  });
  const position = (i: number) => {
    let shift = 0;
    for (const c of changes) {
      if (i >= c.end) shift = c.delta;
      else break;
    }
    return Math.max(0, i + shift);
  };
  return { said, position };
}

/**
 * How long the computer voice gets to start before a tap counts as unheard. Voices start in
 * well under half a second; a stuck one never starts at all.
 */
export const VOICE_START_MS = 2000;

const voiceTrouble = new Set<(why: string) => void>();

/** Called when the computer voice has said nothing, even after one more try with the browser's own voice. */
export function onVoiceTrouble(listener: (why: string) => void): void {
  voiceTrouble.add(listener);
}

/** Each speak or stop starts a new turn; a late event from an older turn changes nothing. */
let turn = 0;
/** The utterance being said, kept so the browser can't garbage-collect it mid-word. */
let current: SpeechSynthesisUtterance | null = null;

/**
 * Say `text` with the computer voice.
 *
 * Browser speech synthesizers can occasionally get stuck (paused, or a queue that never
 * advances) and drop utterances without erroring. Each utterance must start within
 * VOICE_START_MS; if it doesn't, or fails before starting, the synthesizer is reset
 * (cancel + resume) and the word is tried once more with the browser's default voice.
 * If that is quiet too, onVoiceTrouble listeners are notified so the UI can alert the user.
 */
export function speak(text: string, settings: SpeechSettings, opts: SpeakOptions = {}): void {
  otherAudio.forEach((stop) => stop());
  if (!speechSupported()) return;
  const synth = window.speechSynthesis;
  const mine = ++turn;
  if (!voiceCache.length) voiceCache = synth.getVoices();
  const normal = speakable(text);
  const attempt = (ownVoice: boolean, lastTry: boolean): void => {
    synth.cancel();
    // A paused synthesizer queues every utterance and says none of them.
    synth.resume();
    const voice = ownVoice ? voiceCache.find((v) => v.voiceURI === settings.voiceURI) ?? pickDefaultVoice(voiceCache) : undefined;
    const names = customPronunciations.size > 0 ? applyPronunciations(normal) : null;
    const u = new SpeechSynthesisUtterance(names?.said ?? normal);
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang;
    }
    u.rate = opts.rate ?? settings.rate;
    let started = false;
    let over = false;
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (current === u) current = null;
      opts.onEnd?.();
    };
    const unheard = (why: string) => {
      if (over || mine !== turn) return;
      over = true;
      clearTimeout(timer);
      if (!lastTry) {
        console.warn(`computer voice: ${why}; trying again with the browser's own voice`);
        return attempt(false, true);
      }
      console.warn(`computer voice: ${why}, again with the browser's own voice; nothing was said`);
      synth.cancel();
      if (current === u) current = null;
      opts.onEnd?.();
      voiceTrouble.forEach((listener) => listener(why));
    };
    u.onstart = () => {
      started = true;
    };
    u.onboundary = (e) => {
      started = true;
      if (opts.onBoundary && e.name !== "sentence") opts.onBoundary(names ? names.position(e.charIndex) : e.charIndex);
    };
    u.onend = finish;
    u.onerror = (e) => {
      // A newer word or a stop cancelled this one: that's not the voice failing.
      if (started || mine !== turn) return finish();
      unheard(`error "${e.error}"${voice ? ` with voice "${voice.name}"` : ""}`);
    };
    const timer = setTimeout(() => {
      if (!started && !over && mine === turn) unheard(`did not start within ${VOICE_START_MS} ms${voice ? ` with voice "${voice.name}"` : ""}`);
    }, VOICE_START_MS);
    current = u;
    synth.speak(u);
  };
  attempt(true, false);
}

export function stopSpeaking(): void {
  otherAudio.forEach((stop) => stop());
  turn++;
  current = null;
  if (speechSupported()) speechSynthesis.cancel();
}
