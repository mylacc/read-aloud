/**
 * Word Practice Companion page (practice.html).
 * Turns words the child tapped while reading into flashcards, phonics sound-out
 * hints, a "Listen & Pick" mini-game, and printable cut-out flashcards.
 */

import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/opendyslexic/400.css";
import "@fontsource/opendyslexic/700.css";
import "./reader.css";
import "./practice.css";

import { loadPronDict, type PronDict } from "./lib/phonics";
import { PhonogramPlayer, type SoundGroup } from "./lib/phonograms";
import { DEFAULT_SPEECH, getVoices, onStopSpeaking, speak, stopSpeaking, type SpeechSettings } from "./lib/speech";
import {
  enrichVocabWords,
  filterPracticeDeck,
  pickQuizRound,
  readLocalProgress,
  recordPracticeResult,
  type DeckFilter,
  type PracticeResult,
  type PracticeWord,
  type QuizRound,
  type VocabResponse,
} from "./lib/vocab";

const READER_SETTINGS_KEY = "ebooks.reader.v1";
const FONTS: Record<string, string> = {
  rounded: 'ui-rounded, "SF Pro Rounded", "Nunito", "Varela Round", system-ui, sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  mono: 'Verdana, "Trebuchet MS", Tahoma, sans-serif',
  clear: '"Atkinson Hyperlegible", Verdana, sans-serif',
  dyslexic: '"OpenDyslexic", Verdana, sans-serif',
};

type Mode = "cards" | "quiz" | "print";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let allWords: PracticeWord[] = [];
let deck: PracticeWord[] = [];
let mode: Mode = "cards";
let filter: DeckFilter = "todo";
let cardIndex = 0;
let showSyllables = false;
let quizRound: QuizRound | null = null;
let quizStreak = 0;
let quizLocked = false;
let phonograms: PhonogramPlayer | null = null;
let dict: PronDict | null = null;
let speechSettings: SpeechSettings = { ...DEFAULT_SPEECH };

function loadReaderPrefs(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(READER_SETTINGS_KEY) ?? "{}") as Partial<SpeechSettings & { font?: string }>;
    if (typeof raw.voiceURI === "string") speechSettings.voiceURI = raw.voiceURI;
    if (typeof raw.rate === "number" && Number.isFinite(raw.rate)) speechSettings.rate = raw.rate;
    if (raw.font && FONTS[raw.font]) {
      document.documentElement.style.setProperty("--practice-font", FONTS[raw.font]);
    }
  } catch {
    /* keep defaults */
  }
}

function announce(msg: string): void {
  const el = $("live-status");
  el.textContent = "";
  window.setTimeout(() => {
    el.textContent = msg;
  }, 20);
}

/** Play a soft, cheerful two-note chime using Web Audio when a star is earned. */
function playChime(): void {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ac = new AC();
    const now = ac.currentTime;
    [523.25, 659.25].forEach((freq, i) => {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.11, now + i * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.22);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.24);
    });
    window.setTimeout(() => void ac.close().catch(() => {}), 500);
  } catch {
    /* audio optional */
  }
}

function starString(stars: number): string {
  return "★".repeat(Math.max(0, Math.min(3, stars))) + "☆".repeat(Math.max(0, 3 - stars));
}

function updateCounts(): void {
  const todo = allWords.filter((w) => !w.mastered).length;
  const repeated = allWords.filter((w) => !w.mastered && w.repeated).length;
  const mastered = allWords.filter((w) => w.mastered).length;
  $("count-todo").textContent = String(todo);
  $("count-repeated").textContent = String(repeated);
  $("count-mastered").textContent = String(mastered);
}

function rebuildDeck(keepNorm?: string): void {
  deck = filterPracticeDeck(allWords, filter);
  if (keepNorm) {
    const idx = deck.findIndex((w) => w.norm === keepNorm);
    cardIndex = idx >= 0 ? idx : Math.min(cardIndex, Math.max(0, deck.length - 1));
  } else {
    cardIndex = Math.min(cardIndex, Math.max(0, deck.length - 1));
  }
  showSyllables = false;
  updateCounts();
  renderAll();
}

function renderWordDisplay(word: PracticeWord, litChunkIndex = -1): void {
  const el = $("card-word");
  el.replaceChildren();
  if (word.sounded && (litChunkIndex >= 0 || showSyllables)) {
    const src = word.word.length === word.sounded.word.length ? word.word : word.sounded.word;
    let lastSyl = 0;
    word.sounded.chunks.forEach((chunk, ci) => {
      if (showSyllables && chunk.syl > lastSyl) {
        const dot = document.createElement("span");
        dot.className = "word-syl-dot";
        dot.textContent = "·";
        dot.setAttribute("aria-hidden", "true");
        el.append(dot);
        lastSyl = chunk.syl;
      }
      const [from, to] = chunk.spans[0];
      const span = document.createElement("span");
      span.className = ci === litChunkIndex ? "word-chunk lit" : "word-chunk";
      span.textContent = src.slice(from, to);
      el.append(span);
    });
    return;
  }
  el.textContent = word.word;
}

function renderFlashcard(): void {
  const statusEl = $("status");
  const panel = $("panel-cards");
  if (mode !== "cards") {
    panel.hidden = true;
    return;
  }
  if (!deck.length) {
    panel.hidden = true;
    statusEl.hidden = false;
    statusEl.textContent =
      allWords.length === 0
        ? "No words to practice yet — tap words while reading a book and they will appear here!"
        : filter === "mastered"
          ? "No mastered words yet. Earn 3 stars on any word to master it!"
          : filter === "repeated"
            ? "No repeated words right now — switch to 'To practice' to see all words."
            : "Every word in this list is mastered! Check the Mastered filter or read more books.";
    return;
  }
  statusEl.hidden = true;
  panel.hidden = false;

  const w = deck[cardIndex];
  $("deck-counter").textContent = `Word ${cardIndex + 1} of ${deck.length}`;
  const totalStars = allWords.reduce((sum, x) => sum + x.stars, 0);
  $("deck-stars-total").textContent = `★ ${totalStars} stars earned`;

  const badge = $("card-badge");
  badge.className = "word-badge";
  if (w.mastered) {
    badge.textContent = "Mastered!";
    badge.classList.add("mastered");
  } else if (w.kind === "red") {
    badge.textContent = "Red word";
    badge.classList.add("red");
  } else if (w.repeated) {
    badge.textContent = `Seen in ${w.sessions} sessions`;
  } else {
    badge.textContent = w.kind === "phonics" ? "Sound it out" : "Reading word";
  }

  const starsEl = $("card-stars");
  starsEl.textContent = starString(w.stars);
  starsEl.setAttribute("aria-label", `${w.stars} of 3 stars`);

  renderWordDisplay(w);
  $("card-hint").textContent = showSyllables ? w.hintSummary : "Tap the word to hear it, or press Sound it out for a phonics clue.";

  const bookText = w.books.length ? `From: ${w.books.join(", ")}` : "";
  const tapText = `Tapped ${w.taps} time${w.taps === 1 ? "" : "s"}`;
  $("card-context").textContent = [bookText, tapText].filter(Boolean).join(" · ");

  $("btn-sound").hidden = !w.sounded && w.kind !== "red";
  $("btn-got-it").hidden = w.mastered;
  $("btn-practice-more").hidden = w.mastered;
  $("btn-reset-word").hidden = !w.mastered;

  const strip = $("word-strip");
  strip.replaceChildren();
  deck.slice(0, 40).forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = idx === cardIndex ? "strip-chip active" : "strip-chip";
    btn.textContent = item.word + " ";
    const st = document.createElement("span");
    st.className = "mini-stars";
    st.textContent = "★".repeat(item.stars);
    st.setAttribute("aria-hidden", "true");
    btn.append(st);
    btn.addEventListener("click", () => {
      stopSpeaking();
      phonograms?.stop();
      cardIndex = idx;
      showSyllables = false;
      renderFlashcard();
    });
    strip.append(btn);
  });
}

function speakWord(word: PracticeWord, slow = false): void {
  phonograms?.stop();
  const rate = slow ? Math.max(0.5, speechSettings.rate * 0.68) : speechSettings.rate;
  speak(word.word, speechSettings, { rate });
}

function soundOutWord(word: PracticeWord): void {
  stopSpeaking();
  showSyllables = true;
  renderFlashcard();
  if (!word.sounded) {
    speakWord(word, true);
    return;
  }
  const playable = word.sounded.chunks.filter((c) => c.clips.length > 0);
  if (phonograms && playable.length && phonograms.has(playable.flatMap((c) => c.clips))) {
    phonograms.unlock();
    const groups: SoundGroup[] = word.sounded.chunks
      .map((c, ci) => ({
        clips: c.clips,
        onStart: () => renderWordDisplay(word, ci),
      }))
      .filter((g) => g.clips.length > 0);
    const ok = phonograms.play(groups, {
      gapMs: 240,
      onEnd: () => renderWordDisplay(word, -1),
    });
    if (ok) return;
  }
  speakWord(word, true);
}

async function recordAndAdvance(word: PracticeWord, result: PracticeResult): Promise<void> {
  const prevMastered = word.mastered;
  const entry = await recordPracticeResult(word.norm, result, word);
  word.stars = entry.stars;
  word.practiced = entry.practiced;
  word.lastPracticed = entry.lastPracticed;
  word.mastered = entry.mastered;
  updateCounts();

  if (result === "correct" || result === "mastered") {
    playChime();
    const card = $("flashcard");
    card.classList.add("celebrate");
    announce(entry.mastered && !prevMastered ? `Mastered ${word.word}! 3 stars!` : `Star earned for ${word.word}, ${entry.stars} of 3 stars.`);
    window.setTimeout(() => {
      card.classList.remove("celebrate");
      if (filter !== "all" && entry.mastered && filter !== "mastered") {
        rebuildDeck();
      } else if (deck.length > 1) {
        cardIndex = (cardIndex + 1) % deck.length;
        showSyllables = false;
        renderFlashcard();
      } else {
        renderFlashcard();
      }
    }, 520);
  } else if (result === "reset") {
    announce(`${word.word} moved back to practice.`);
    rebuildDeck();
  } else {
    announce(`We'll keep practicing ${word.word}.`);
    if (deck.length > 1) {
      cardIndex = (cardIndex + 1) % deck.length;
      showSyllables = false;
    }
    renderFlashcard();
  }
}

/* ---------- Listen & Pick Game ---------- */

function startQuizRound(autoSpeak = true): void {
  const pool = deck.length >= 2 ? deck : allWords;
  quizLocked = false;
  quizRound = pickQuizRound(pool, undefined, Math.min(4, pool.length));
  renderQuiz();
  if (autoSpeak && quizRound) {
    speakWord(quizRound.target, false);
  }
}

function renderQuiz(): void {
  const statusEl = $("status");
  const panel = $("panel-quiz");
  if (mode !== "quiz") {
    panel.hidden = true;
    return;
  }
  const pool = deck.length >= 2 ? deck : allWords;
  if (pool.length < 2) {
    panel.hidden = true;
    statusEl.hidden = false;
    statusEl.textContent = "Need at least 2 tapped words to play Listen & Pick!";
    return;
  }
  statusEl.hidden = true;
  panel.hidden = false;
  if (!quizRound) {
    quizRound = pickQuizRound(pool, undefined, Math.min(4, pool.length));
  }
  if (!quizRound) return;

  $("quiz-streak").textContent = `Streak: ${quizStreak} 🔥`;
  const fb = $("quiz-feedback");
  fb.textContent = "Listen to the word, then tap the matching tile!";
  fb.className = "quiz-feedback";

  const grid = $("quiz-choices");
  grid.replaceChildren();
  const round = quizRound;
  for (const choice of round.choices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "quiz-tile";
    btn.textContent = choice.word;
    btn.addEventListener("click", async () => {
      if (quizLocked) return;
      if (choice.norm === round.target.norm) {
        quizLocked = true;
        btn.classList.add("correct");
        quizStreak += 1;
        $("quiz-streak").textContent = `Streak: ${quizStreak} 🔥`;
        fb.textContent = `Yes! "${round.target.word}" ★`;
        fb.className = "quiz-feedback good";
        playChime();
        const entry = await recordPracticeResult(round.target.norm, "correct", round.target);
        round.target.stars = entry.stars;
        round.target.practiced = entry.practiced;
        round.target.lastPracticed = entry.lastPracticed;
        round.target.mastered = entry.mastered;
        updateCounts();
        window.setTimeout(() => startQuizRound(true), 1000);
      } else {
        btn.classList.add("tried");
        btn.disabled = true;
        quizStreak = 0;
        $("quiz-streak").textContent = `Streak: ${quizStreak}`;
        fb.textContent = `That one is "${choice.word}". Listen again and try another!`;
        fb.className = "quiz-feedback";
        speakWord(choice, false);
      }
    });
    grid.append(btn);
  }
}

/* ---------- Printable Flashcards ---------- */

function renderPrintGrid(): void {
  const statusEl = $("status");
  const panel = $("panel-print");
  if (mode !== "print") {
    panel.hidden = true;
    return;
  }
  const list = deck.length ? deck : allWords;
  if (!list.length) {
    panel.hidden = true;
    statusEl.hidden = false;
    statusEl.textContent = "No words to print yet — tap words while reading a book first!";
    return;
  }
  statusEl.hidden = true;
  panel.hidden = false;
  const grid = $("print-grid");
  grid.replaceChildren();
  for (const w of list.slice(0, 32)) {
    const card = document.createElement("div");
    card.className = "print-card";
    const wordEl = document.createElement("div");
    wordEl.className = "print-word";
    wordEl.textContent = w.word;
    card.append(wordEl);

    if (w.syllableParts.length > 1) {
      const sylEl = document.createElement("div");
      sylEl.className = "print-syllables";
      sylEl.textContent = w.syllableParts.join(" · ");
      card.append(sylEl);
    } else if (w.kind === "red") {
      const redEl = document.createElement("div");
      redEl.className = "print-syllables";
      redEl.textContent = "red word";
      card.append(redEl);
    }

    const meta = document.createElement("div");
    meta.className = "print-meta";
    meta.textContent = [w.books[0] ?? "", starString(w.stars)].filter(Boolean).join(" · ");
    card.append(meta);
    grid.append(card);
  }
}

function renderAll(): void {
  renderFlashcard();
  renderQuiz();
  renderPrintGrid();
}

function setMode(next: Mode): void {
  mode = next;
  stopSpeaking();
  phonograms?.stop();
  (["cards", "quiz", "print"] as Mode[]).forEach((m) => {
    $(`tab-${m}`).setAttribute("aria-selected", String(m === mode));
  });
  if (mode === "quiz") {
    startQuizRound(true);
  } else {
    renderAll();
  }
}

function wireEvents(): void {
  $("tab-cards").addEventListener("click", () => setMode("cards"));
  $("tab-quiz").addEventListener("click", () => setMode("quiz"));
  $("tab-print").addEventListener("click", () => setMode("print"));

  document.querySelectorAll<HTMLButtonElement>(".filter-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      filter = (btn.dataset.filter as DeckFilter) || "todo";
      document.querySelectorAll<HTMLButtonElement>(".filter-chip").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      quizRound = null;
      rebuildDeck();
    });
  });

  $("card-word-btn").addEventListener("click", () => deck[cardIndex] && speakWord(deck[cardIndex], false));
  $("btn-hear").addEventListener("click", () => deck[cardIndex] && speakWord(deck[cardIndex], false));
  $("btn-slow").addEventListener("click", () => deck[cardIndex] && speakWord(deck[cardIndex], true));
  $("btn-sound").addEventListener("click", () => deck[cardIndex] && soundOutWord(deck[cardIndex]));
  $("btn-got-it").addEventListener("click", () => deck[cardIndex] && void recordAndAdvance(deck[cardIndex], "correct"));
  $("btn-practice-more").addEventListener("click", () => deck[cardIndex] && void recordAndAdvance(deck[cardIndex], "hint"));
  $("btn-reset-word").addEventListener("click", () => deck[cardIndex] && void recordAndAdvance(deck[cardIndex], "reset"));

  $("btn-prev").addEventListener("click", () => {
    if (!deck.length) return;
    stopSpeaking();
    phonograms?.stop();
    cardIndex = (cardIndex - 1 + deck.length) % deck.length;
    showSyllables = false;
    renderFlashcard();
  });
  $("btn-next").addEventListener("click", () => {
    if (!deck.length) return;
    stopSpeaking();
    phonograms?.stop();
    cardIndex = (cardIndex + 1) % deck.length;
    showSyllables = false;
    renderFlashcard();
  });
  $("btn-shuffle").addEventListener("click", () => {
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    cardIndex = 0;
    showSyllables = false;
    renderFlashcard();
    announce("Shuffled flashcards.");
  });

  $("quiz-play").addEventListener("click", () => quizRound && speakWord(quizRound.target, false));
  $("quiz-slow").addEventListener("click", () => quizRound && speakWord(quizRound.target, true));
  $("quiz-hint").addEventListener("click", () => {
    if (!quizRound) return;
    const w = quizRound.target;
    $("quiz-feedback").textContent = w.hintSummary;
    if (w.sounded && phonograms) {
      const groups = w.sounded.chunks.filter((c) => c.clips.length).map((c) => ({ clips: c.clips }));
      if (groups.length && phonograms.has(groups.flatMap((g) => g.clips))) {
        phonograms.unlock();
        phonograms.play(groups, { gapMs: 240 });
        return;
      }
    }
    speakWord(w, true);
  });

  $("btn-print").addEventListener("click", () => window.print());

  document.addEventListener("keydown", (e) => {
    if (mode !== "cards" || !deck.length) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      $("btn-next").click();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      $("btn-prev").click();
    } else if (e.key === "s" || e.key === "S") {
      e.preventDefault();
      soundOutWord(deck[cardIndex]);
    }
  });
}

async function init(): Promise<void> {
  loadReaderPrefs();
  wireEvents();
  void getVoices();
  const [vocabRes, loadedDict, loadedPhonograms] = await Promise.all([
    fetch("/api/vocab?days=0&limit=200&includeMastered=1").then((r) => (r.ok ? (r.json() as Promise<VocabResponse>) : null)).catch(() => null),
    loadPronDict().catch(() => null),
    PhonogramPlayer.load().catch(() => null),
  ]);
  dict = loadedDict;
  phonograms = loadedPhonograms;
  if (phonograms) onStopSpeaking(() => phonograms?.stop());

  if (!vocabRes) {
    $("status").textContent = "Could not load words from the book server. Check that you are connected and try again.";
    return;
  }
  const local = readLocalProgress();
  allWords = enrichVocabWords(vocabRes.words ?? [], dict, local);
  rebuildDeck();
}

void init();
