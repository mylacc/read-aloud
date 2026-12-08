/**
 * Sound-it-out tester page (sounds.html).
 *
 * Lets grown-ups audition the active phonogram pack inside 21 common words
 * covering all 47 sounds, inspect any custom word, and see which Orton-Gillingham
 * patterns each word uses against the saved profile.
 */

import "./reader.css";
import "./sounds.css";
import { explainPlan, planWord } from "./lib/hintladder";
import { readLocalProfile, saveProfile, syncProfile, tickPatterns, type StoredProfile } from "./lib/hintprofile";
import { loadPronDict, patternLabel, SOUNDS, studyWord, type PronDict, type SoundedWord } from "./lib/phonics";
import { PhonogramPlayer, type SoundGroup } from "./lib/phonograms";
import { normalizeWord } from "./lib/readinglog";
import { resolveTestWords, SOUND_GROUPS, type TestWordEntry } from "./lib/soundtest";
import { DEFAULT_SPEECH, speak, stopSpeaking, type SpeechSettings } from "./lib/speech";

const SOUND_GAP_MS = 260;
const SYLLABLE_GAP_MS = 450;
const BLEND_OVERLAP_MS = 40;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const SOUND_BY_ID = new Map(SOUNDS.map((s) => [s.id, s]));

let dict: PronDict | null = null;
let player: PhonogramPlayer | null = null;
let profile: StoredProfile = readLocalProfile();
let speechSettings: SpeechSettings = readSpeechSettings();
let activeFilter: "all" | "ready" | "needs" = "all";
let activeSoundFilter: string | null = null;
let resolvedWords: { entry: TestWordEntry; sounded: SoundedWord }[] = [];
let activeCleanup: (() => void) | null = null;

function readSpeechSettings(): SpeechSettings {
  try {
    const raw = localStorage.getItem("read-aloud-settings");
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SpeechSettings>;
      return {
        voiceURI: typeof parsed.voiceURI === "string" ? parsed.voiceURI : DEFAULT_SPEECH.voiceURI,
        rate: typeof parsed.rate === "number" ? parsed.rate : DEFAULT_SPEECH.rate,
      };
    }
  } catch {
    /* ignore storage errors */
  }
  return DEFAULT_SPEECH;
}

function announce(msg: string): void {
  $("live-status").textContent = msg;
}

function stopAll(): void {
  player?.stop();
  stopSpeaking();
  activeCleanup?.();
  activeCleanup = null;
  $<HTMLButtonElement>("stop-btn").disabled = true;
}

function playSingleClip(clipId: string, onEnd?: () => void): void {
  stopAll();
  if (!player || !player.has([clipId])) {
    announce(`Sound ${clipId} is not available.`);
    return;
  }
  player.unlock();
  $<HTMLButtonElement>("stop-btn").disabled = false;
  const started = player.play([{ clips: [clipId] }], {
    gapMs: 0,
    onEnd: () => {
      $<HTMLButtonElement>("stop-btn").disabled = true;
      onEnd?.();
    },
  });
  if (!started) {
    $<HTMLButtonElement>("stop-btn").disabled = true;
    onEnd?.();
  }
}

interface WordCardRefs {
  card: HTMLElement;
  pieces: { from: number; to: number; node: HTMLElement }[];
  chips: { from: number; to: number; node: HTMLButtonElement }[];
}

function setHighlight(refs: WordCardRefs, ranges: [number, number][]): void {
  for (const p of refs.pieces) {
    p.node.classList.toggle("g-on", ranges.some(([a, b]) => p.from >= a && p.to <= b));
  }
  for (const ch of refs.chips) {
    ch.node.classList.toggle("active", ranges.some(([a, b]) => ch.from >= a && ch.to <= b));
  }
}

function playSoundedWord(s: SoundedWord, mode: "sounds" | "blend" | "syllables", refs: WordCardRefs): void {
  stopAll();
  if (!player) {
    announce("Sound pack has not loaded.");
    return;
  }
  player.unlock();
  refs.card.classList.add("playing");
  refs.card.classList.toggle("playing-syl", mode === "syllables");
  $<HTMLButtonElement>("stop-btn").disabled = false;

  const cleanup = () => {
    refs.card.classList.remove("playing", "playing-syl");
    setHighlight(refs, []);
    if (activeCleanup === cleanup) activeCleanup = null;
    $<HTMLButtonElement>("stop-btn").disabled = true;
  };
  activeCleanup = cleanup;

  let groups: SoundGroup[];
  let gapMs: number;
  let innerGapMs: number;

  if (mode === "syllables") {
    groups = s.syllables.map((sy) => ({
      clips: sy.chunks.flatMap((i) => s.chunks[i].clips),
      onStart: () => setHighlight(refs, [[sy.from, sy.to]]),
    }));
    gapMs = SYLLABLE_GAP_MS;
    innerGapMs = -BLEND_OVERLAP_MS;
  } else {
    groups = s.chunks
      .filter((c) => c.clips.length)
      .map((c) => ({
        clips: c.clips,
        onStart: () => setHighlight(refs, c.spans),
      }));
    gapMs = mode === "blend" ? -BLEND_OVERLAP_MS : SOUND_GAP_MS;
    innerGapMs = mode === "blend" ? -BLEND_OVERLAP_MS : 0;
  }

  const started = player.play(groups, {
    gapMs,
    innerGapMs,
    onEnd: () => cleanup(),
  });
  if (!started) {
    cleanup();
    announce(`Could not play sounds for ${s.word}.`);
  }
}

function renderWordCard(s: SoundedWord, focusText?: string, allowTick = false): HTMLElement {
  const known = new Set(profile.known);
  const missing = s.patterns.filter((id) => !known.has(id));
  const ready = missing.length === 0;

  const card = document.createElement("article");
  card.className = "word-card";

  // Header: word with live grapheme spans + readiness pill
  const head = document.createElement("div");
  head.className = "word-head";

  const display = document.createElement("div");
  display.className = "word-display";
  const cuts = [...s.chunks.flatMap((c) => c.spans.flat()), ...s.syllables.flatMap((sy) => [sy.from, sy.to])];
  const edges = [...new Set([0, s.word.length, ...cuts.filter((c) => c > 0 && c < s.word.length)])].sort((a, b) => a - b);
  const sylStarts = s.syllables.slice(1).map((sy) => sy.from);
  const pieces: WordCardRefs["pieces"] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const from = edges[i];
    const to = edges[i + 1];
    const span = document.createElement("span");
    span.className = "g";
    if (sylStarts.includes(from)) span.classList.add("g-syl");
    span.textContent = s.word.slice(from, to);
    pieces.push({ from, to, node: span });
    display.append(span);
  }

  const pill = document.createElement("span");
  pill.className = `status-pill ${ready ? "ready" : "needs"}`;
  pill.textContent = ready ? "✓ Ready" : `Needs ${missing.length}`;
  pill.title = ready
    ? "All patterns in this word are ticked in your Grown-up settings."
    : `Unticked patterns: ${missing.map(patternLabel).join("; ")}`;

  head.append(display, pill);
  card.append(head);

  if (focusText) {
    const focus = document.createElement("p");
    focus.className = "word-focus";
    focus.textContent = focusText;
    card.append(focus);
  }

  // Grapheme / sound chips
  const chunkRow = document.createElement("div");
  chunkRow.className = "chunk-row";
  const chips: WordCardRefs["chips"] = [];

  for (const chunk of s.chunks) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chunk-chip";
    const letters = document.createElement("b");
    letters.textContent = chunk.g;
    chip.append(letters);

    if (chunk.clips.length === 0) {
      chip.classList.add("silent");
      chip.disabled = true;
      const small = document.createElement("small");
      small.textContent = "silent";
      chip.append(small);
    } else {
      const sayText = chunk.clips.map((id) => SOUND_BY_ID.get(id)?.say ?? id).join("+");
      if (sayText.toLowerCase() !== chunk.g.toLowerCase()) {
        const small = document.createElement("small");
        small.textContent = sayText;
        chip.append(small);
      }
      chip.setAttribute("aria-label", `Hear sound ${sayText} for ${chunk.g} in ${s.word}`);
      chip.addEventListener("click", () => {
        stopAll();
        if (!player || !player.has(chunk.clips)) return;
        player.unlock();
        card.classList.add("playing");
        chip.classList.add("active");
        setHighlight(refs, chunk.spans);
        $<HTMLButtonElement>("stop-btn").disabled = false;
        const done = () => {
          card.classList.remove("playing");
          chip.classList.remove("active");
          setHighlight(refs, []);
          $<HTMLButtonElement>("stop-btn").disabled = true;
          if (activeCleanup === done) activeCleanup = null;
        };
        activeCleanup = done;
        player.play([{ clips: chunk.clips }], { gapMs: 0, innerGapMs: -BLEND_OVERLAP_MS, onEnd: done });
      });
    }

    chips.push({ from: chunk.spans[0][0], to: chunk.spans[0][1], node: chip });
    chunkRow.append(chip);
  }

  const refs: WordCardRefs = { card, pieces, chips };

  // Playback buttons: Sounds, Blend (or Syllables + Blend), Word
  const actions = document.createElement("div");
  actions.className = "word-actions";

  const soundsBtn = document.createElement("button");
  soundsBtn.type = "button";
  soundsBtn.className = "btn primary";
  soundsBtn.textContent = "▶ Sounds";
  soundsBtn.setAttribute("aria-label", `Sounds for ${s.word}`);
  soundsBtn.addEventListener("click", () => playSoundedWord(s, "sounds", refs));
  actions.append(soundsBtn);

  if (s.syllables.length > 1) {
    const sylBtn = document.createElement("button");
    sylBtn.type = "button";
    sylBtn.className = "btn";
    sylBtn.textContent = "▶ Syllables";
    sylBtn.setAttribute("aria-label", `Syllables for ${s.word}`);
    sylBtn.addEventListener("click", () => playSoundedWord(s, "syllables", refs));
    actions.append(sylBtn);
  }

  const blendBtn = document.createElement("button");
  blendBtn.type = "button";
  blendBtn.className = "btn";
  blendBtn.textContent = "▶ Blend";
  blendBtn.setAttribute("aria-label", `Blend ${s.word}`);
  blendBtn.addEventListener("click", () => playSoundedWord(s, "blend", refs));
  actions.append(blendBtn);

  const wordBtn = document.createElement("button");
  wordBtn.type = "button";
  wordBtn.className = "btn";
  wordBtn.textContent = "🔊 Word";
  wordBtn.setAttribute("aria-label", `Say whole word ${s.word}`);
  wordBtn.addEventListener("click", () => {
    stopAll();
    card.classList.add("playing");
    $<HTMLButtonElement>("stop-btn").disabled = false;
    const done = () => {
      card.classList.remove("playing");
      $<HTMLButtonElement>("stop-btn").disabled = true;
      if (activeCleanup === done) activeCleanup = null;
    };
    activeCleanup = done;
    speak(s.word, speechSettings, { onEnd: done });
  });
  actions.append(wordBtn);

  card.append(actions, chunkRow);

  // OG patterns row
  const patRow = document.createElement("div");
  patRow.className = "pattern-row";
  for (const pid of s.patterns) {
    const tag = document.createElement("span");
    const isKnown = known.has(pid);
    tag.className = `pat-tag${isKnown ? " known" : ""}`;
    // Short readable name before the parenthetical examples
    const full = patternLabel(pid);
    tag.textContent = `${isKnown ? "✓ " : ""}${full.replace(/\s*\([^)]*\)$/, "")}`;
    tag.title = full;
    patRow.append(tag);
  }

  if (allowTick && missing.length > 0) {
    const tickBtn = document.createElement("button");
    tickBtn.type = "button";
    tickBtn.className = "btn tick-btn";
    tickBtn.textContent = missing.length === 1 ? "Tick missing pattern" : `Tick ${missing.length} missing patterns`;
    tickBtn.addEventListener("click", () => {
      let nextKnown = profile.known;
      for (const m of missing) nextKnown = tickPatterns(nextKnown, { pattern: m }, true);
      profile = { ...profile, known: nextKnown, updated: Date.now() };
      void saveProfile(profile);
      renderAll();
      renderCustomWord($<HTMLInputElement>("custom-word").value);
      announce(`Ticked ${missing.length} pattern${missing.length === 1 ? "" : "s"} in your profile.`);
    });
    patRow.append(tickBtn);
  }

  card.append(patRow);
  return card;
}

function updatePackCard(): void {
  const card = $("pack-card");
  card.hidden = false;
  if (!player) {
    $("pack-title").textContent = "Sound pack unavailable";
    $("pack-detail").textContent = "Could not load phonogram sounds. Check that public/phonograms/sounds.wav is built.";
    return;
  }
  const idx = player.index;
  const total = Object.keys(idx.clips).length;
  const standins = player.standins.length;
  const label =
    idx.source === "recorded"
      ? "Recorded human voice pack"
      : idx.source === "mixed"
        ? `Mixed voice pack (${total - standins} recorded, ${standins} stand-in)`
        : "Built-in stand-in voice pack";
  $("pack-title").textContent = `${label} · ${total} sounds`;
  const parts: string[] = [];
  if (idx.credit) parts.push(idx.credit);
  parts.push(`${profile.known.length} OG patterns currently ticked in Grown-up settings.`);
  $("pack-detail").textContent = parts.join(" · ");
}

function renderWords(): void {
  const known = new Set(profile.known);
  const readyCount = resolvedWords.filter((w) => w.sounded.patterns.every((p) => known.has(p))).length;
  const needsCount = resolvedWords.length - readyCount;
  $("count-all").textContent = String(resolvedWords.length);
  $("count-ready").textContent = String(readyCount);
  $("count-needs").textContent = String(needsCount);

  let items = resolvedWords;
  if (activeSoundFilter) {
    items = items.filter((w) => w.sounded.chunks.some((c) => c.clips.includes(activeSoundFilter!)));
  }
  if (activeFilter === "ready") {
    items = items.filter((w) => w.sounded.patterns.every((p) => known.has(p)));
  } else if (activeFilter === "needs") {
    items = items.filter((w) => w.sounded.patterns.some((p) => !known.has(p)));
  }

  const bar = $("sound-filter-bar");
  if (activeSoundFilter) {
    const info = SOUND_BY_ID.get(activeSoundFilter);
    $("sound-filter-text").textContent = info
      ? `Showing test words with “${info.say}” (as in ${info.as})`
      : `Showing test words with ${activeSoundFilter}`;
    bar.hidden = false;
  } else {
    bar.hidden = true;
  }

  const grid = $("word-grid");
  grid.replaceChildren(...items.map((w) => renderWordCard(w.sounded, w.entry.focus, false)));
  $("words-empty").hidden = items.length > 0;
}

function renderSoundboard(): void {
  const host = $("soundboard");
  const groups: HTMLElement[] = [];

  for (const spec of SOUND_GROUPS) {
    const box = document.createElement("div");
    box.className = "sound-group";
    const h3 = document.createElement("h3");
    h3.textContent = spec.title;
    box.append(h3);

    const grid = document.createElement("div");
    grid.className = "tile-grid";

    for (const id of spec.ids) {
      const s = SOUND_BY_ID.get(id);
      if (!s) continue;
      const wrap = document.createElement("div");
      wrap.className = `tile-wrap${activeSoundFilter === id ? " selected" : ""}`;

      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "sound-tile";
      tile.setAttribute("aria-label", `Play sound ${s.say}, as in ${s.as}`);

      const say = document.createElement("span");
      say.className = "tile-say";
      say.textContent = s.say;

      const as = document.createElement("span");
      as.className = "tile-as";
      as.textContent = s.as;

      tile.append(say, as);
      tile.addEventListener("click", () => {
        playSingleClip(id);
      });

      const meta = document.createElement("div");
      meta.className = "tile-meta";
      const dur = player?.index.clips[id]?.[1];
      const durSpan = document.createElement("span");
      durSpan.textContent = dur ? `${dur} ms` : "—";

      const filterBtn = document.createElement("button");
      filterBtn.type = "button";
      filterBtn.className = "tile-filter";
      filterBtn.textContent = activeSoundFilter === id ? "Showing" : "Words";
      filterBtn.setAttribute("aria-label", `Filter test words using ${s.say}`);
      filterBtn.addEventListener("click", () => {
        activeSoundFilter = activeSoundFilter === id ? null : id;
        renderWords();
        renderSoundboard();
        if (activeSoundFilter) {
          $("words-section").scrollIntoView({ behavior: "smooth", block: "start" });
          announce(`Filtered test words to sound ${s.say}.`);
        }
      });

      meta.append(durSpan, filterBtn);
      wrap.append(tile, meta);
      grid.append(wrap);
    }

    box.append(grid);
    groups.push(box);
  }

  host.replaceChildren(...groups);
}

function renderCustomWord(raw: string): void {
  const box = $("custom-result");
  const norm = normalizeWord(raw.trim());
  if (!norm) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  if (!dict) return;

  const study = studyWord(norm, dict);
  const plan = planWord(norm, dict, profile, false);
  const note = explainPlan(norm, plan);
  box.hidden = false;

  if (study.sounded && !study.why) {
    box.replaceChildren(renderWordCard(study.sounded, note.text, true));
    announce(`Loaded ${norm}: ${note.text}`);
  } else {
    const p = document.createElement("p");
    p.className = "custom-note";
    p.textContent = `${norm}: ${note.text}`;
    box.replaceChildren(p);
    announce(`${norm}: ${note.text}`);
  }
}

function renderAll(): void {
  updatePackCard();
  renderWords();
  renderSoundboard();
}

function wireEvents(): void {
  $("stop-btn").addEventListener("click", stopAll);

  $("custom-form").addEventListener("submit", (e) => {
    e.preventDefault();
    renderCustomWord($<HTMLInputElement>("custom-word").value);
  });

  $("sound-filter-clear").addEventListener("click", () => {
    activeSoundFilter = null;
    renderWords();
    renderSoundboard();
    announce("Showing all 21 test words.");
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>(".filter-chip")) {
    btn.addEventListener("click", () => {
      activeFilter = btn.dataset.filter as typeof activeFilter;
      for (const b of document.querySelectorAll<HTMLButtonElement>(".filter-chip")) {
        b.setAttribute("aria-pressed", String(b === btn));
      }
      renderWords();
    });
  }
}

async function init(): Promise<void> {
  wireEvents();
  const [loadedDict, loadedPlayer, synced] = await Promise.all([
    loadPronDict(),
    PhonogramPlayer.load(),
    syncProfile().catch(() => ({ profile, onServer: false })),
  ]);
  dict = loadedDict;
  player = loadedPlayer;
  profile = synced.profile;

  const status = $("status");
  if (!dict) {
    status.textContent = "Could not load the pronunciation dictionary (pron.txt).";
    return;
  }

  const coverage = resolveTestWords(dict);
  resolvedWords = coverage.words;
  $("words-heading").textContent = `${resolvedWords.length} everyday words · ${coverage.covered.size} of ${SOUNDS.length} sounds`;

  status.hidden = true;
  $("custom-section").hidden = false;
  $("words-section").hidden = false;
  $("board-section").hidden = false;
  renderAll();
}

void init();
