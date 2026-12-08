/**
 * Grown-up edit mode for the page reader: fix what OCR got wrong.
 *
 * - Drag on the page to draw a box (or tap an empty spot for a word-sized box,
 *   then drag its corners), type the word or words, and choose the bubble it is
 *   read with (the nearest one by default).
 * - Tap a box to correct its text, move it to another bubble, or delete it.
 *
 * The editor draws its own layer over the page, so the child's tap-to-hear
 * layer underneath never sees these touches. Edit mode is entered from the
 * Aa menu with a press-and-hold, and the Done bar makes it obvious.
 */
import type { Box, Bubble } from "./lib/bubbles";
import { savePageEdits, type Book } from "./lib/library";
import {
  addWords,
  deleteWord,
  editWord,
  nearestBubble,
  normalise,
  typicalWordHeight,
  wordAt,
  type BubbleChoice,
  type EditedWord,
  type WordRef,
} from "./lib/pageedits";
import { BOOK_SERVER } from "./lib/machines";

export interface PageEditor {
  readonly active: boolean;
  enter(): void;
  exit(): void;
  /** Redraw for the page now showing (call after a page turn). */
  refresh(): void;
}

/** The narrator voice's grown-up controls for one word (see reader.ts). */
export interface NarratorFixes {
  /** True when a tap on word k of the page says it with the computer voice (outlined while fixing). */
  usesComputer(word: string, page: number, k: number): boolean;
  /** What a tap on word k of the page plays now, or null when the book has no narrator clips. */
  describe(word: string, page: number, k: number): string | null;
  play(word: string, page: number, k: number): void;
  /** Use the next clip for this word; resolves to the new description. */
  nextClip(word: string, page: number, k: number): Promise<string>;
  /** Always use the computer voice for this word, or stop doing so. */
  toggleComputer(word: string, page: number, k: number): Promise<string>;
}

interface Options {
  frame: HTMLElement;
  narrator?: () => NarratorFixes | null;
  book: () => Book | null;
  /** Called after leaving edit mode, so the reading layer can be rebuilt from the edited words. */
  onExit: () => void;
  say: (text: string) => void;
}

const DRAG_START_PX = 8;
const DOUBLE_TAP_MS = 330;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export function initPageEditor({ frame, book, onExit, say, narrator }: Options): PageEditor {
  let active = false;
  /** What the sheet is editing: a new box, or an existing word. */
  let mode: { kind: "new"; box: Box } | { kind: "word"; ref: WordRef } | null = null;
  let choiceTouched = false;
  const undo: { page: number; bubbles: Bubble[] }[] = [];

  // ---------- DOM ----------

  const layer = el("div", "page-edit");
  layer.hidden = true;
  frame.append(layer);

  const bar = el("div", "edit-bar");
  bar.hidden = true;
  const barText = el("span", "edit-bar-text", "Fixing words. Drag to add a box, tap a box to fix it.");
  const undoBtn = el("button", "btn", "Undo");
  undoBtn.type = "button";
  const doneBtn = el("button", "btn primary", "Done");
  doneBtn.type = "button";
  bar.append(barText, undoBtn, doneBtn);

  const sheet = el("form", "edit-sheet");
  sheet.hidden = true;
  sheet.dataset.noZoom = "";
  const title = el("p", "edit-title");
  const input = el("input");
  input.type = "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  input.placeholder = "Type the word or words";
  const pickLabel = el("label", "edit-pick", "Read with ");
  const pick = el("select");
  pickLabel.append(pick);
  const buttons = el("div", "edit-buttons");
  const hearBtn = el("button", "btn", "🔊 Hear");
  hearBtn.type = "button";
  const delBtn = el("button", "btn danger", "Delete");
  delBtn.type = "button";
  const cancelBtn = el("button", "btn", "Cancel");
  cancelBtn.type = "button";
  const saveBtn = el("button", "btn primary", "Save");
  saveBtn.type = "submit";
  buttons.append(hearBtn, delBtn, cancelBtn, saveBtn);
  const status = el("p", "edit-status");
  // Narrator voice: what a tap on this word plays, and a way to change it.
  const narr = el("div", "edit-narrator");
  const narrText = el("span", "edit-narrator-text");
  const narrPlay = el("button", "btn", "▶ Tap sound");
  narrPlay.type = "button";
  const narrNext = el("button", "btn", "Try another clip");
  narrNext.type = "button";
  const narrComputer = el("button", "btn", "Computer voice for this word");
  narrComputer.type = "button";
  narr.append(narrText, narrPlay, narrNext, narrComputer);
  sheet.append(title, input, pickLabel, buttons, narr, status);
  document.body.append(bar, sheet);

  // ---------- helpers ----------

  const current = () => {
    const b = book();
    const page = b?.pages?.[b.position];
    return b && page ? { b, page, index: b.position } : null;
  };

  /** Page pixel coordinates under a screen point. */
  function toPage(clientX: number, clientY: number): { x: number; y: number } {
    const c = current();
    const r = layer.getBoundingClientRect();
    if (!c || !r.width) return { x: 0, y: 0 };
    return { x: ((clientX - r.left) / r.width) * c.page.width, y: ((clientY - r.top) / r.height) * c.page.height };
  }

  /** Page pixels per screen pixel. */
  function scale(): number {
    const c = current();
    const w = layer.getBoundingClientRect().width;
    return c && w ? c.page.width / w : 1;
  }

  function place(div: HTMLElement, b: Box): void {
    const c = current();
    if (!c) return;
    div.style.left = `${(b.x0 / c.page.width) * 100}%`;
    div.style.top = `${(b.y0 / c.page.height) * 100}%`;
    div.style.width = `${((b.x1 - b.x0) / c.page.width) * 100}%`;
    div.style.height = `${((b.y1 - b.y0) / c.page.height) * 100}%`;
  }

  function choice(): BubbleChoice {
    return pick.value === "new" ? "new" : Number(pick.value);
  }

  // ---------- drawing the edit layer ----------

  function render(): void {
    layer.innerHTML = "";
    const c = current();
    if (!c) return;
    const picked = sheet.hidden ? null : pick.value;
    const n = narrator?.();
    let k = 0;
    c.page.bubbles.forEach((bubble, bi) => {
      const outline = el("div", "eb");
      if (picked === String(bi)) outline.classList.add("pick");
      place(outline, bubble);
      const num = el("span", "eb-num", String(bi + 1));
      outline.append(num);
      layer.append(outline);
      bubble.words.forEach((w, wi) => {
        const box = el("div", "ew");
        if ((w as EditedWord).manual) box.classList.add("manual");
        if (n?.usesComputer(w.text, c.index, k)) box.classList.add("cv");
        k++;
        if (mode?.kind === "word" && mode.ref.bubble === bi && mode.ref.word === wi) box.classList.add("sel");
        box.title = w.text;
        box.dataset.noZoom = ""; // two quick taps on a box are not a double-tap zoom
        place(box, w);
        layer.append(box);
      });
    });
    if (mode?.kind === "new") {
      const draft = el("div", "ew draft");
      draft.dataset.noZoom = "";
      place(draft, mode.box);
      for (const corner of ["nw", "ne", "sw", "se"]) {
        const h = el("span", `handle ${corner}`);
        h.dataset.corner = corner;
        draft.append(h);
      }
      layer.append(draft);
    }
  }

  // ---------- the sheet ----------

  function fillPicker(selected: BubbleChoice): void {
    const c = current();
    pick.innerHTML = "";
    c?.page.bubbles.forEach((b, i) => {
      const words = b.words.map((w) => w.text);
      const o = el("option", "", `${i + 1}: ${words.slice(0, 4).join(" ")}${words.length > 4 ? "…" : ""}`);
      o.value = String(i);
      pick.append(o);
    });
    const o = el("option", "", "Its own new bubble");
    o.value = "new";
    pick.append(o);
    pick.value = String(selected);
  }

  function openNew(box: Box): void {
    const c = current();
    if (!c) return;
    const keep = mode?.kind === "new" ? input.value : "";
    mode = { kind: "new", box: normalise(box) };
    title.textContent = "New box: type what it says";
    input.value = keep;
    input.autocapitalize = c.b.comic ? "characters" : "sentences";
    delBtn.hidden = true;
    if (!choiceTouched || sheet.hidden) {
      choiceTouched = false;
      const near = nearestBubble(c.page.bubbles, mode.box);
      fillPicker(near < 0 ? "new" : near);
    }
    showSheet();
  }

  function openWord(ref: WordRef): void {
    const c = current();
    const w = c?.page.bubbles[ref.bubble]?.words[ref.word];
    if (!c || !w) return;
    mode = { kind: "word", ref };
    choiceTouched = false;
    title.textContent = "Fix this word (type several words to split the box)";
    input.value = w.text;
    input.autocapitalize = c.b.comic ? "characters" : "sentences";
    delBtn.hidden = false;
    fillPicker(ref.bubble);
    showSheet();
    showNarrator();
  }

  /** The word being fixed as the reader numbers it: its text, page and number on the page. */
  function narratorWord(): [string, number, number] | null {
    const c = current();
    if (!c || mode?.kind !== "word") return null;
    const { bubble, word } = mode.ref;
    const k = c.page.bubbles.slice(0, bubble).reduce((n, b) => n + b.words.length, 0) + word;
    return [c.page.bubbles[bubble].words[word].text, c.index, k];
  }

  function showNarrator(text?: string): void {
    const w = narratorWord();
    const n = narrator?.();
    const d = text ?? (w && n ? n.describe(...w) : null);
    narr.hidden = !d;
    narrText.textContent = d ?? "";
    narrComputer.textContent = d?.startsWith("Computer voice (set") ? "Use the narrator again" : "Computer voice for this word";
  }

  function showSheet(): void {
    sheet.hidden = false;
    narr.hidden = true;
    status.textContent = "";
    render();
    // Only grab focus for a fresh box; on a word, the keyboard would hide the page.
    if (mode?.kind === "new" && !input.value) input.focus();
  }

  function closeSheet(): void {
    sheet.hidden = true;
    mode = null;
    input.blur();
    render();
  }

  async function commit(next: Bubble[], message: string): Promise<void> {
    const c = current();
    if (!c) return;
    undo.push({ page: c.index, bubbles: c.page.bubbles });
    undoBtn.disabled = false;
    c.page.bubbles = next;
    closeSheet();
    await persist(c.b, c.index, message);
  }

  async function persist(b: Book, index: number, message: string): Promise<void> {
    barText.textContent = `${message} Saving…`;
    try {
      const synced = await savePageEdits(b, index);
      barText.textContent = synced ? `${message} Saved.` : `${message} Saved on this device; ${BOOK_SERVER} will get it next time the book opens.`;
    } catch (e) {
      barText.textContent = `Could not save: ${(e as Error).message}`;
    }
  }

  sheet.addEventListener("submit", (e) => {
    e.preventDefault();
    const c = current();
    if (!c || !mode) return;
    const text = input.value.trim();
    if (mode.kind === "new") {
      if (!text) {
        status.textContent = "Type the word first, or press Cancel.";
        input.focus();
        return;
      }
      void commit(addWords(c.page.bubbles, mode.box, text, choice()), `Added "${text}".`);
    } else {
      const old = c.page.bubbles[mode.ref.bubble].words[mode.ref.word].text;
      const moved = choice() !== mode.ref.bubble;
      if (text === old && !moved) return closeSheet();
      void commit(editWord(c.page.bubbles, mode.ref, text, choice()), text ? `Changed "${old}" to "${text}".` : `Deleted "${old}".`);
    }
  });
  delBtn.addEventListener("click", () => {
    const c = current();
    if (!c || mode?.kind !== "word") return;
    const old = c.page.bubbles[mode.ref.bubble].words[mode.ref.word].text;
    void commit(deleteWord(c.page.bubbles, mode.ref), `Deleted "${old}".`);
  });
  cancelBtn.addEventListener("click", closeSheet);
  narrPlay.addEventListener("click", () => {
    const w = narratorWord();
    if (w) narrator?.()?.play(...w);
  });
  for (const [btn, act] of [
    [narrNext, "nextClip"],
    [narrComputer, "toggleComputer"],
  ] as const) {
    btn.addEventListener("click", async () => {
      const w = narratorWord();
      const n = narrator?.();
      if (!w || !n) return;
      try {
        const text = await n[act](...w);
        render(); // the outline of computer-voice words may have changed
        showNarrator(text);
        n.play(...w);
      } catch (e) {
        status.textContent = `Could not save: ${(e as Error).message}`;
      }
    });
  }
  hearBtn.addEventListener("click", () => {
    const t = input.value.trim();
    if (t) say(t);
  });
  pick.addEventListener("change", () => {
    choiceTouched = true;
    render();
  });
  undoBtn.addEventListener("click", () => {
    const b = book();
    const last = undo.pop();
    undoBtn.disabled = !undo.length;
    const page = last && b?.pages?.[last.page];
    if (!b || !last || !page) return;
    page.bubbles = last.bubbles;
    closeSheet();
    void persist(b, last.page, "Undone.");
  });
  doneBtn.addEventListener("click", () => editor.exit());

  // Keep the sheet above the on-screen keyboard.
  const vv = window.visualViewport;
  const lift = () => {
    if (!vv) return;
    sheet.style.bottom = `${Math.max(0, innerHeight - vv.height - vv.offsetTop)}px`;
  };
  vv?.addEventListener("resize", lift);
  vv?.addEventListener("scroll", lift);

  // ---------- touches on the page ----------

  let drag: { id: number; x: number; y: number; start: { x: number; y: number }; drawing: boolean; corner?: string; moveFrom?: Box } | null = null;
  const pointers = new Set<number>();
  let tapTimer = 0;
  let lastTapAt = 0;

  layer.addEventListener("pointerdown", (e) => {
    pointers.add(e.pointerId);
    if (pointers.size > 1) {
      // Two fingers: that's a pinch for the zoom, not drawing.
      drag = null;
      return;
    }
    if (e.button > 0) return;
    const target = e.target as HTMLElement;
    const start = toPage(e.clientX, e.clientY);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, start, drawing: false };
    if (mode?.kind === "new") {
      if (target.dataset.corner) drag = { ...drag, drawing: true, corner: target.dataset.corner };
      else if (target.classList.contains("draft")) drag = { ...drag, moveFrom: mode.box };
    }
    layer.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });

  layer.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id || pointers.size > 1) return;
    if (!drag.drawing && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_START_PX) return;
    drag.drawing = true;
    const p = toPage(e.clientX, e.clientY);
    if (drag.corner && mode?.kind === "new") {
      const b = { ...mode.box };
      if (drag.corner.includes("n")) b.y0 = p.y;
      if (drag.corner.includes("s")) b.y1 = p.y;
      if (drag.corner.includes("w")) b.x0 = p.x;
      if (drag.corner.includes("e")) b.x1 = p.x;
      mode.box = b;
    } else if (drag.moveFrom && mode?.kind === "new") {
      const dx = p.x - drag.start.x;
      const dy = p.y - drag.start.y;
      const f = drag.moveFrom;
      mode.box = { x0: f.x0 + dx, y0: f.y0 + dy, x1: f.x1 + dx, y1: f.y1 + dy };
    } else {
      const keep = mode?.kind === "new" ? input.value : "";
      mode = { kind: "new", box: { x0: drag.start.x, y0: drag.start.y, x1: p.x, y1: p.y } };
      input.value = keep;
    }
    render();
  });

  const release = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (d.drawing && mode?.kind === "new") {
      const box = normalise(mode.box);
      const minSide = 6 * scale();
      if (box.x1 - box.x0 >= minSide && box.y1 - box.y0 >= minSide) return openNew(box);
      closeSheet();
      return;
    }
    if (d.drawing) return;
    const c = current();
    if (!c) return;
    const ref = wordAt(c.page.bubbles, d.start.x, d.start.y, 8 * scale());
    if (ref) return openWord(ref);
    if (mode?.kind === "new" && (e.target as HTMLElement).closest(".draft")) return;
    // An empty spot: a second quick tap is a double-tap zoom, so wait before making a box.
    const now = Date.now();
    clearTimeout(tapTimer);
    if (now - lastTapAt < DOUBLE_TAP_MS) {
      lastTapAt = 0;
      return;
    }
    lastTapAt = now;
    tapTimer = window.setTimeout(() => {
      const h = typicalWordHeight(c.page.bubbles, c.page.height);
      const { x, y } = d.start;
      openNew({ x0: x - h * 1.5, y0: y - h / 2, x1: x + h * 1.5, y1: y + h / 2 });
    }, DOUBLE_TAP_MS);
  };
  layer.addEventListener("pointerup", release);
  layer.addEventListener("pointercancel", (e) => {
    pointers.delete(e.pointerId);
    if (drag?.id === e.pointerId) drag = null;
  });

  const editor: PageEditor = {
    get active() {
      return active;
    },
    enter() {
      if (active || !current()) return;
      active = true;
      undo.length = 0;
      undoBtn.disabled = true;
      barText.textContent = "Fixing words. Drag to add a box, tap a box to fix it.";
      layer.hidden = false;
      bar.hidden = false;
      document.body.classList.add("editing-words");
      render();
    },
    exit() {
      if (!active) return;
      active = false;
      clearTimeout(tapTimer);
      closeSheet();
      layer.hidden = true;
      bar.hidden = true;
      document.body.classList.remove("editing-words");
      onExit();
    },
    refresh() {
      if (!active) return;
      if (!sheet.hidden) closeSheet();
      else render();
    },
  };
  return editor;
}
