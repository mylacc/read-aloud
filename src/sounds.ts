/**
 * Sound-it-out tester & browser voice recorder page (sounds.html).
 *
 * Lets grown-ups audition the active phonogram pack inside 21 common words
 * covering all 47 sounds, inspect any custom word, and record (or upload)
 * their own voice for any or all 47 sounds right in the browser.
 */

import "./reader.css";
import "./sounds.css";
import { explainPlan, planWord } from "./lib/hintladder";
import { readLocalProfile, saveProfile, syncProfile, tickPatterns, type StoredProfile } from "./lib/hintprofile";
import { loadPronDict, patternLabel, SOUNDS, studyWord, type PronDict, type SoundedWord } from "./lib/phonics";
import { buildPhonogramPack, extractPackClips, mixToMono, PACK_RATE, processRecording, SOUND_IDS } from "./lib/phonogramrecorder";
import { PhonogramPlayer, type SoundGroup } from "./lib/phonograms";
import { syncPronunciations } from "./lib/pronunciations";
import { normalizeWord } from "./lib/readinglog";
import { resolveTestWords, SOUND_GROUPS, type TestWordEntry } from "./lib/soundtest";
import { DEFAULT_SPEECH, speak, stopSpeaking, type SpeechSettings } from "./lib/speech";

const SOUND_GAP_MS = 260;
const SYLLABLE_GAP_MS = 450;
const BLEND_OVERLAP_MS = 40;
const AUTO_STOP_MS = 2200;

const STOPS = new Set(["b", "d", "g", "h", "j", "k", "p", "t", "w", "y", "ch", "kw"]);
const HELD = new Set(["f", "l", "m", "n", "r", "s", "v", "z", "sh", "th", "dh", "zh", "ng"]);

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

// Voice studio state
let hasServerPack = false;
let baseClips: Record<string, Float32Array> = {};
let baseStandins = new Set<string>();
let workingClips: Record<string, Float32Array> = {};
let workingStandins = new Set<string>();
let dirtyIds = new Set<string>();
let studioIdx = 0;
let micStream: MediaStream | null = null;
let mediaRecorder: MediaRecorder | null = null;
let recStopTimer = 0;
let audioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (!audioCtx) {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  return audioCtx;
}

function readSpeechSettings(): SpeechSettings {
  try {
    const raw = localStorage.getItem("read-aloud.reader.v1");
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

  const patRow = document.createElement("div");
  patRow.className = "pattern-row";
  for (const pid of s.patterns) {
    const tag = document.createElement("span");
    const isKnown = known.has(pid);
    tag.className = `pat-tag${isKnown ? " known" : ""}`;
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

// ---------- Browser voice studio ----------

function rebuildLivePlayer(): void {
  const ac = getAudioContext();
  if (!ac) return;
  try {
    const built = buildPhonogramPack(workingClips, [...workingStandins]);
    const buf = ac.createBuffer(1, built.pcm.length, PACK_RATE);
    buf.getChannelData(0).set(built.pcm);
    player?.stop();
    player = PhonogramPlayer.fromBuffer(buf, built.index, ac);
  } catch (e) {
    console.error("Failed to rebuild live phonogram buffer:", e);
  }
}

function setRecFeedback(msg: string, tone: "" | "ok" | "err" = ""): void {
  const el = $("rec-feedback");
  el.textContent = msg;
  el.className = `studio-feedback${tone ? " " + tone : ""}`;
}

function renderStudio(): void {
  const total = SOUND_IDS.length;
  const recordedCount = total - workingStandins.size;
  $("studio-progress-text").textContent = `${recordedCount} of ${total} sounds recorded by you`;
  const prog = $<HTMLProgressElement>("studio-progress");
  prog.max = total;
  prog.value = recordedCount;
  $("studio-dirty-badge").hidden = dirtyIds.size === 0;

  const s = SOUNDS[studioIdx];
  const isStandin = workingStandins.has(s.id);
  const dur = player?.index.clips[s.id]?.[1];
  $("studio-step-num").textContent = `Sound ${studioIdx + 1} of ${total} (${s.id})`;
  $("studio-say").textContent = s.say;
  $("studio-as").textContent = `as in “${s.as}”`;

  const pill = $("studio-source-pill");
  pill.className = `status-pill ${isStandin ? "needs" : "ready"}`;
  pill.textContent = isStandin ? "Stand-in" : `✓ Recorded${dur ? ` · ${dur} ms` : ""}`;

  $("studio-tip").textContent = STOPS.has(s.id)
    ? `Keep it short and crisp — say just the sound “${s.say}” without adding “uh” at the end.`
    : HELD.has(s.id)
      ? `Hold the sound smoothly for a brief moment (“${s.say}”), with no vowel before or after.`
      : `Say the vowel sound clearly on its own (“${s.say}”, as in ${s.as}).`;

  const hasMic = Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia);
  $("studio-insecure").hidden = hasMic;
  const recBtn = $<HTMLButtonElement>("rec-btn");
  recBtn.disabled = !hasMic;
  const isRec = Boolean(mediaRecorder && mediaRecorder.state === "recording");
  recBtn.classList.toggle("recording", isRec);
  recBtn.textContent = isRec ? "■ Stop" : "● Record";

  $<HTMLButtonElement>("rec-undo-btn").hidden = !dirtyIds.has(s.id);
  $<HTMLButtonElement>("rec-prev-btn").disabled = studioIdx === 0;
  $<HTMLButtonElement>("rec-next-btn").disabled = studioIdx === total - 1;
  $<HTMLButtonElement>("rec-next-unrec-btn").disabled = workingStandins.size === 0;
  $<HTMLButtonElement>("studio-save-btn").disabled = dirtyIds.size === 0;
  $("studio-reset-btn").hidden = !hasServerPack && dirtyIds.size === 0;
}

function openStudio(soundId?: string): void {
  if (soundId) {
    const idx = SOUNDS.findIndex((s) => s.id === soundId);
    if (idx >= 0) studioIdx = idx;
  }
  const sec = $("studio-section");
  sec.hidden = false;
  $("studio-toggle-btn").setAttribute("aria-expanded", "true");
  setRecFeedback("");
  renderStudio();
  sec.scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeStudio(): void {
  stopRecordingIfActive();
  releaseMic();
  $("studio-section").hidden = true;
  $("studio-toggle-btn").setAttribute("aria-expanded", "false");
}

function releaseMic(): void {
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
}

function stopRecordingIfActive(): void {
  clearTimeout(recStopTimer);
  if (mediaRecorder && mediaRecorder.state === "recording") {
    try {
      mediaRecorder.stop();
    } catch {
      /* already stopped */
    }
  }
}

async function ingestAudioBlob(blob: Blob, soundId: string): Promise<void> {
  const ac = getAudioContext();
  if (!ac) {
    setRecFeedback("Web Audio is not available in this browser.", "err");
    return;
  }
  if (ac.state !== "running") await ac.resume().catch(() => {});
  let decoded: AudioBuffer;
  try {
    decoded = await ac.decodeAudioData(await blob.arrayBuffer());
  } catch {
    setRecFeedback("Could not decode that audio clip. Try recording again or choosing a WAV/M4A/MP3 file.", "err");
    return;
  }
  const trimmed = processRecording(mixToMono(decoded), decoded.sampleRate);
  if (!trimmed) {
    setRecFeedback("Didn't catch a clear sound — try speaking a little closer to the mic.", "err");
    return;
  }
  workingClips[soundId] = trimmed;
  workingStandins.delete(soundId);
  dirtyIds.add(soundId);
  rebuildLivePlayer();
  renderAll();
  renderStudio();
  const ms = Math.round((trimmed.length / PACK_RATE) * 1000);
  setRecFeedback(`Captured ${ms} ms — trimmed & normalized! Playing it back now…`, "ok");
  announce(`Recorded ${SOUND_BY_ID.get(soundId)?.say ?? soundId}, ${ms} milliseconds.`);
  playSingleClip(soundId);
}

async function toggleRecord(): Promise<void> {
  if (mediaRecorder && mediaRecorder.state === "recording") {
    stopRecordingIfActive();
    return;
  }
  stopAll();
  const s = SOUNDS[studioIdx];
  try {
    if (!micStream || !micStream.active) {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    }
  } catch (e) {
    setRecFeedback(`Microphone permission needed: ${(e as Error).message}`, "err");
    return;
  }

  const chunks: Blob[] = [];
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
  mediaRecorder = rec;
  rec.ondataavailable = (ev) => {
    if (ev.data.size > 0) chunks.push(ev.data);
  };
  rec.onstop = () => {
    clearTimeout(recStopTimer);
    mediaRecorder = null;
    renderStudio();
    if (chunks.length) {
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      void ingestAudioBlob(blob, s.id);
    }
  };
  rec.start();
  setRecFeedback(`Listening for “${s.say}” (as in ${s.as})… click Stop when done.`);
  renderStudio();
  recStopTimer = window.setTimeout(() => stopRecordingIfActive(), AUTO_STOP_MS);
}

async function savePackToServer(): Promise<void> {
  const statusEl = $("studio-save-status");
  const saveBtn = $<HTMLButtonElement>("studio-save-btn");
  saveBtn.disabled = true;
  statusEl.textContent = "Encoding and saving voice pack to server…";
  try {
    const built = buildPhonogramPack(workingClips, [...workingStandins]);
    const r1 = await fetch("/api/phonograms/sounds.wav", {
      method: "PUT",
      headers: { "Content-Type": "audio/wav" },
      body: new Blob([built.wav.buffer as ArrayBuffer], { type: "audio/wav" }),
    });
    if (!r1.ok) throw new Error(`Server returned ${r1.status} while saving sounds.wav`);
    const r2 = await fetch("/api/phonograms/index.json", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.index, null, 1),
    });
    if (!r2.ok) throw new Error(`Server returned ${r2.status} while saving index.json`);
    hasServerPack = true;
    baseClips = { ...workingClips };
    baseStandins = new Set(workingStandins);
    dirtyIds.clear();
    renderAll();
    renderStudio();
    statusEl.textContent = "Saved! Every device connected to your book server will now use your voice pack.";
    announce("Saved voice pack to server.");
  } catch (e) {
    saveBtn.disabled = false;
    statusEl.textContent = `Couldn't save to server (${(e as Error).message}). You can still use Download sounds.wav + index.json below.`;
  }
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function resetToBuiltIn(): Promise<void> {
  if (!window.confirm("Remove your saved voice recordings and revert to the built-in sounds?")) return;
  stopAll();
  const statusEl = $("studio-save-status");
  try {
    if (hasServerPack) {
      const r = await fetch("/api/phonograms", { method: "DELETE" });
      if (!r.ok) throw new Error(`Server returned ${r.status}`);
    }
    hasServerPack = false;
    dirtyIds.clear();
    player = await PhonogramPlayer.load(["./phonograms/"]);
    if (player?.audioBuffer) {
      baseClips = extractPackClips(player.audioBuffer, player.index);
      baseStandins = new Set(player.standins);
      workingClips = { ...baseClips };
      workingStandins = new Set(baseStandins);
    }
    renderAll();
    renderStudio();
    statusEl.textContent = "Reverted to built-in sounds.";
    announce("Reverted to built-in sounds.");
  } catch (e) {
    statusEl.textContent = `Couldn't reset server pack: ${(e as Error).message}`;
  }
}

// ---------- Page rendering ----------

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
  $("pack-title").textContent = `${label} · ${total} sounds${dirtyIds.size ? " (previewing unsaved recordings)" : ""}`;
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
      const isRecorded = !workingStandins.has(id);
      const wrap = document.createElement("div");
      wrap.className = `tile-wrap${isRecorded ? " recorded" : ""}${activeSoundFilter === id ? " selected" : ""}`;

      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "sound-tile";
      tile.setAttribute("aria-label", `Play sound ${s.say}, as in ${s.as}`);

      const top = document.createElement("div");
      top.className = "tile-top";
      const say = document.createElement("span");
      say.className = "tile-say";
      say.textContent = s.say;
      top.append(say);
      if (isRecorded) {
        const badge = document.createElement("span");
        badge.className = "tile-badge";
        badge.textContent = "Yours";
        top.append(badge);
      }

      const as = document.createElement("span");
      as.className = "tile-as";
      as.textContent = s.as;

      tile.append(top, as);
      tile.addEventListener("click", () => playSingleClip(id));

      const meta = document.createElement("div");
      meta.className = "tile-meta";
      const dur = player?.index.clips[id]?.[1];
      const durSpan = document.createElement("span");
      durSpan.textContent = dur ? `${dur} ms` : "—";

      const actions = document.createElement("div");
      actions.className = "tile-actions";

      const recBtn = document.createElement("button");
      recBtn.type = "button";
      recBtn.className = "tile-rec";
      recBtn.textContent = "🎙";
      recBtn.title = `Record your own “${s.say}”`;
      recBtn.setAttribute("aria-label", `Record sound ${s.say}`);
      recBtn.addEventListener("click", () => openStudio(id));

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

      actions.append(recBtn, filterBtn);
      meta.append(durSpan, actions);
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

  $("studio-toggle-btn").addEventListener("click", () => {
    if ($("studio-section").hidden) openStudio();
    else closeStudio();
  });
  $("studio-close-btn").addEventListener("click", closeStudio);
  $("rec-btn").addEventListener("click", () => void toggleRecord());
  $("rec-hear-btn").addEventListener("click", () => playSingleClip(SOUNDS[studioIdx].id));
  $<HTMLInputElement>("rec-upload").addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    (e.target as HTMLInputElement).value = "";
    if (file) void ingestAudioBlob(file, SOUNDS[studioIdx].id);
  });
  $("rec-undo-btn").addEventListener("click", () => {
    const id = SOUNDS[studioIdx].id;
    if (baseClips[id]) workingClips[id] = baseClips[id];
    if (baseStandins.has(id)) workingStandins.add(id);
    else workingStandins.delete(id);
    dirtyIds.delete(id);
    rebuildLivePlayer();
    renderAll();
    renderStudio();
    setRecFeedback(`Reverted “${SOUNDS[studioIdx].say}”.`);
  });
  $("rec-prev-btn").addEventListener("click", () => {
    if (studioIdx > 0) {
      stopRecordingIfActive();
      studioIdx--;
      setRecFeedback("");
      renderStudio();
    }
  });
  $("rec-next-btn").addEventListener("click", () => {
    if (studioIdx + 1 < SOUNDS.length) {
      stopRecordingIfActive();
      studioIdx++;
      setRecFeedback("");
      renderStudio();
    }
  });
  $("rec-next-unrec-btn").addEventListener("click", () => {
    stopRecordingIfActive();
    for (let step = 1; step <= SOUNDS.length; step++) {
      const idx = (studioIdx + step) % SOUNDS.length;
      if (workingStandins.has(SOUNDS[idx].id)) {
        studioIdx = idx;
        setRecFeedback("");
        renderStudio();
        return;
      }
    }
  });
  $("studio-save-btn").addEventListener("click", () => void savePackToServer());
  $("studio-dl-wav-btn").addEventListener("click", () => {
    const built = buildPhonogramPack(workingClips, [...workingStandins]);
    downloadBlob(new Blob([built.wav.buffer as ArrayBuffer], { type: "audio/wav" }), "sounds.wav");
  });
  $("studio-dl-json-btn").addEventListener("click", () => {
    const built = buildPhonogramPack(workingClips, [...workingStandins]);
    downloadBlob(new Blob([JSON.stringify(built.index, null, 1) + "\n"], { type: "application/json" }), "index.json");
  });
  $("studio-reset-btn").addEventListener("click", () => void resetToBuiltIn());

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

  window.addEventListener("pagehide", () => {
    stopRecordingIfActive();
    releaseMic();
  });
}

async function init(): Promise<void> {
  wireEvents();
  const [loadedDict, serverCheck, loadedPlayer, synced] = await Promise.all([
    loadPronDict(),
    fetch("/api/phonograms/index.json", { cache: "no-cache" }).then((r) => r.ok).catch(() => false),
    PhonogramPlayer.load(),
    syncProfile().catch(() => ({ profile, onServer: false })),
    syncPronunciations().catch(() => null),
  ]);
  dict = loadedDict;
  hasServerPack = serverCheck;
  player = loadedPlayer;
  profile = synced.profile;

  if (player?.audioBuffer) {
    baseClips = extractPackClips(player.audioBuffer, player.index);
    baseStandins = new Set(player.standins);
    workingClips = { ...baseClips };
    workingStandins = new Set(baseStandins);
  }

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
