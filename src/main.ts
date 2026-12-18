import "./style.css";
import { DEFAULT_CLEANUP, cleanPage, countWords, dropRunningHeads, joinPages, type CleanupOptions } from "./lib/cleanup";
import { extractEpub, type EpubMode, type EpubResult } from "./lib/epub";
import { classify, exactDuplicates, imagesFromZip, naturalCompare, repeatedPages, type PageImage } from "./lib/files";
import type { Bubble } from "./lib/bubbles";
import { describeCoverage, needsCheck, type PageCoverage } from "./lib/coverage";
import { OCR_LANGUAGES } from "./lib/languages";
import { newId, saveBook, type Book, type BookPage } from "./lib/library";
import { dropMarkers, FIGURE_MARKER, pageFurniture, type PageFigure } from "./lib/figures";
import { keptFigures } from "./lib/bookfigures";
import type { PreparedPage } from "./lib/staticink";
import { checkVisionServer, configuredVisionUrl, ocrPages } from "./lib/ocr";
import { loadDictionary, type IsWord } from "./lib/dictionary";
import type { EpubImage } from "./lib/epubwriter";
import { DEFAULT_QUALITY, transcribeWithClaude, type QualitySettings } from "./lib/quality";
import { initBugReport } from "./lib/bugreport";
import { BOOK_SERVER } from "./lib/machines";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- settings ----------

interface Settings {
  workers: number;
  comic: boolean;
  languages: string[];
  cleanup: CleanupOptions;
  epubMode: EpubMode;
  quality: Omit<QualitySettings, "apiKey" | "enabled">;
  rememberKey: boolean;
  apiKey?: string;
}

const SETTINGS_KEY = "read-aloud.settings.v1";

function loadSettings(): Settings {
  const defaults: Settings = {
    workers: 4,
    comic: false,
    languages: ["eng"],
    cleanup: { ...DEFAULT_CLEANUP },
    epubMode: "structured",
    quality: { model: DEFAULT_QUALITY.model, threshold: DEFAULT_QUALITY.threshold },
    rememberKey: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null");
    if (saved && typeof saved === "object") {
      return {
        ...defaults,
        ...saved,
        cleanup: { ...defaults.cleanup, ...saved.cleanup },
        quality: { ...defaults.quality, ...saved.quality },
      };
    }
  } catch {
    /* storage unavailable */
  }
  return defaults;
}

function saveSettings(): void {
  const s = readSettings();
  const toSave: Settings = { ...s };
  if (s.rememberKey) toSave.apiKey = $<HTMLInputElement>("q-key").value.trim();
  else delete toSave.apiKey;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(toSave));
  } catch {
    /* storage unavailable */
  }
}

function readSettings(): Settings {
  const languages = Array.from(document.querySelectorAll<HTMLInputElement>("#langs input:checked")).map((i) => i.value);
  const mode = document.querySelector<HTMLInputElement>('input[name="epub-mode"]:checked')?.value as EpubMode;
  return {
    workers: clamp(parseInt($<HTMLInputElement>("workers").value, 10) || 4, 1, 8),
    comic: $<HTMLInputElement>("opt-comic").checked,
    languages: languages.length ? languages : ["eng"],
    cleanup: readCleanup(),
    epubMode: mode ?? "structured",
    quality: {
      model: $<HTMLInputElement>("q-model").value.trim() || DEFAULT_QUALITY.model,
      threshold: clamp(parseInt($<HTMLInputElement>("q-threshold").value, 10) || 0, 0, 100),
    },
    rememberKey: $<HTMLInputElement>("q-remember").checked,
  };
}

function readCleanup(): CleanupOptions {
  return {
    joinLines: $<HTMLInputElement>("opt-join").checked,
    fixHyphens: $<HTMLInputElement>("opt-hyphen").checked,
    dropPageNumbers: $<HTMLInputElement>("opt-pagenum").checked,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function applySettings(s: Settings): void {
  $<HTMLInputElement>("workers").value = String(s.workers);
  $<HTMLInputElement>("opt-comic").checked = s.comic;
  $("langs").innerHTML = "";
  for (const lang of OCR_LANGUAGES) {
    const label = document.createElement("label");
    label.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = lang.code;
    input.checked = s.languages.includes(lang.code);
    label.append(input, " " + lang.name);
    $("langs").append(label);
  }
  $<HTMLInputElement>("opt-join").checked = s.cleanup.joinLines;
  $<HTMLInputElement>("opt-hyphen").checked = s.cleanup.fixHyphens;
  $<HTMLInputElement>("opt-pagenum").checked = s.cleanup.dropPageNumbers;
  const radio = document.querySelector<HTMLInputElement>(`input[name="epub-mode"][value="${s.epubMode}"]`);
  if (radio) radio.checked = true;
  $<HTMLInputElement>("q-model").value = s.quality.model;
  $<HTMLInputElement>("q-threshold").value = String(s.quality.threshold);
  $<HTMLInputElement>("q-remember").checked = s.rememberKey;
  if (s.apiKey) $<HTMLInputElement>("q-key").value = s.apiKey;
}

// ---------- queue ----------

let queue: File[] = [];

function addFiles(files: Iterable<File>): void {
  const rejected: string[] = [];
  const twice: string[] = [];
  for (const f of files) {
    if (classify(f) === "unsupported") rejected.push(f.name);
    else if (queue.some((q) => q.name === f.name && q.size === f.size && q.lastModified === f.lastModified)) twice.push(f.name);
    else queue.push(f);
  }
  queue.sort((a, b) => naturalCompare(a.name, b.name));
  renderQueue();
  showError(
    [
      rejected.length && `Skipped unsupported files: ${rejected.join(", ")}`,
      twice.length && `Already added, skipped: ${twice.join(", ")}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

function renderQueue(): void {
  $("queue").hidden = queue.length === 0;
  $<HTMLButtonElement>("extract-btn").disabled = queue.length === 0 || running !== null;
  const counts = { image: 0, zip: 0, epub: 0 };
  const list = $("queue-list");
  list.innerHTML = "";
  for (const f of queue) {
    const kind = classify(f);
    if (kind !== "unsupported") counts[kind]++;
    const li = document.createElement("li");
    li.textContent = f.name;
    li.title = f.name;
    list.append(li);
  }
  const parts = [
    counts.image && `${counts.image} image${counts.image === 1 ? "" : "s"}`,
    counts.zip && `${counts.zip} ZIP${counts.zip === 1 ? "" : "s"}`,
    counts.epub && `${counts.epub} EPUB${counts.epub === 1 ? "" : "s"}`,
  ].filter(Boolean);
  $("queue-summary").textContent = parts.join(", ");
}

// ---------- extraction ----------

interface PageState {
  name: string;
  url: string;
  blob: Blob;
  raw: string;
  confidence: number;
  source: "tesseract" | "claude";
  bubbles: Bubble[];
  width: number;
  height: number;
  coverage?: PageCoverage;
  figures?: PageFigure[];
  /** Starts or ends inside a table row the page break cut. */
  rowCut?: { top: boolean; bottom: boolean };
  /** Index (in its segment) of the page just before it, when this one reads exactly the same. */
  repeatOf?: number;
  /** The image could not be read (empty or damaged file); the page is left out of the text. */
  error?: string;
}

type Segment = { kind: "pages"; pages: PageState[] } | { kind: "epub"; name: string; epub: EpubResult };

let segments: Segment[] = [];
let running: AbortController | null = null;
let edited = false;
let downloadName = "extracted.txt";
let lastComic = false;

function setProgress(fraction: number, message: string): void {
  $("progress").hidden = false;
  $("bar-fill").style.width = `${Math.round(clamp(fraction, 0, 1) * 100)}%`;
  $("status").textContent = message;
}

function showError(message: string): void {
  $("error").hidden = !message;
  $("error").textContent = message;
}

function baseName(name: string): string {
  return (name.split("/").pop() ?? name).replace(/\.[^.]+$/, "");
}

function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "extracted";
}

async function extract(): Promise<void> {
  if (!queue.length || running) return;
  const settings = readSettings();
  saveSettings();
  lastComic = settings.comic;
  const quality: QualitySettings = {
    ...settings.quality,
    enabled: $<HTMLInputElement>("q-enabled").checked,
    apiKey: $<HTMLInputElement>("q-key").value.trim(),
  };
  if (quality.enabled && !quality.apiKey) {
    showError("Quality mode needs an Anthropic API key. Add one or turn Quality mode off.");
    return;
  }
  showError("");
  running = new AbortController();
  const signal = running.signal;
  $<HTMLButtonElement>("extract-btn").disabled = true;
  $("cancel-btn").hidden = false;
  releasePages();
  segments = [];
  const warnings: string[] = [];

  try {
    // 1. Expand inputs into ordered segments; read EPUBs directly.
    setProgress(0, "Reading files…");
    let pending: PageImage[] = [];
    const flush = () => {
      if (pending.length) segments.push({ kind: "pages", pages: pending.map(toPageState) });
      pending = [];
    };
    for (const file of queue) {
      if (signal.aborted) return;
      const kind = classify(file);
      if (kind === "image") pending.push({ name: file.name, blob: file });
      else if (kind === "zip") {
        const imgs = await imagesFromZip(file);
        if (!imgs.length) warnings.push(`${file.name} has no PNG, JPG or WEBP images.`);
        pending.push(...imgs);
      } else if (kind === "epub") {
        flush();
        try {
          const epub = await extractEpub(file, settings.epubMode);
          if (!epub.chapters.length) {
            warnings.push(`${file.name}: no text found. Fixed-layout EPUBs made of page images need screenshots + OCR instead.`);
          }
          segments.push({ kind: "epub", name: file.name, epub });
        } catch (e) {
          warnings.push(`${file.name}: ${(e as Error).message}`);
        }
      }
    }
    flush();

    // A page added twice (the same screenshot dropped again, or in a ZIP twice) is skipped.
    for (const seg of segments) {
      if (seg.kind !== "pages") continue;
      const dups = new Set(await exactDuplicates(seg.pages.map((p) => p.blob)));
      if (!dups.size) continue;
      warnings.push(
        `Skipped ${dups.size} page${dups.size === 1 ? "" : "s"} identical to an earlier one: ${seg.pages
          .filter((_, i) => dups.has(i))
          .map((p) => baseName(p.name))
          .join(", ")}`,
      );
      seg.pages.filter((_, i) => dups.has(i)).forEach((p) => URL.revokeObjectURL(p.url));
      seg.pages = seg.pages.filter((_, i) => !dups.has(i));
    }

    const first = segments[0];
    downloadName =
      safeFileName(first?.kind === "epub" && first.epub.title ? first.epub.title : baseName(queue[0].name)) + ".txt";

    // 2. OCR every page image with the worker pool.
    const allPages = segments.flatMap((s) => (s.kind === "pages" ? s.pages : []));
    if (allPages.length) {
      let usingVision = false;
      if (settings.comic) {
        const visionUrl = await checkVisionServer();
        usingVision = Boolean(visionUrl);
        refreshVisionStatus(visionUrl);
        const targetUrl = configuredVisionUrl();
        if (!usingVision && targetUrl) {
          const ok = confirm(
            `Apple Vision helper (${targetUrl}) is NOT running.\n\n` +
              `Comic OCR is much more accurate with Apple Vision enabled. Start it on your Mac with:\n` +
              `  npm run vision:serve\n` +
              `(or install the LaunchAgent once with: bash tools/vision-ocr/install-launchagent.sh)\n\n` +
              `Click Cancel to start Apple Vision first, or OK to continue with browser-only OCR.`,
          );
          if (!ok) {
            running.abort();
            return;
          }
        }
      }
      const t0 = performance.now();
      setProgress(0, `Looking for reading-app toolbars on the pages…`);
      const prepare = settings.comic ? undefined : await toolbarBlankers(segments);
      if (signal.aborted) return;
      setProgress(0, `Loading OCR (${settings.languages.join("+")}${usingVision ? " + Apple Vision" : ""})…`);
      await ocrPages(
        allPages.map((p) => p.blob),
        {
          languages: settings.languages,
          workers: settings.workers,
          comic: settings.comic,
          signal,
          prepare,
          onWorkerReady: (r, n) => setProgress(0, `Starting OCR workers ${r}/${n}…`),
          onPage: (res, done, total) => {
            allPages[res.index].raw = res.text;
            Object.assign(allPages[res.index], {
              confidence: res.confidence,
              bubbles: res.bubbles,
              width: res.width,
              height: res.height,
              coverage: res.coverage,
              figures: res.figures,
              rowCut: res.rowCut,
              error: res.error,
            });
            const secs = (performance.now() - t0) / 1000;
            setProgress(
              done / total,
              `OCR ${done}/${total} pages${usingVision ? " · Apple Vision" : ""} · ${(done / secs).toFixed(1)} pages/s`,
            );
            if (done % 5 === 0 || done === total) renderOutput();
          },
        },
      );
      if (signal.aborted) return;

      const unreadable = allPages.filter((p) => p.error);
      if (unreadable.length) {
        warnings.push(
          `Could not read ${unreadable.length} page${unreadable.length === 1 ? "" : "s"}, left out of the text (marked in the Pages tab):\n` +
            unreadable.map((p) => `  ${baseName(p.name)}: ${p.error}`).join("\n") +
            "\nCapture those pages again and add them, or press Remove on them in the Pages tab.",
        );
      }

      // 3. Optional cloud second pass for low-confidence pages.
      if (quality.enabled) {
        const low = allPages.filter((p) => !p.error && p.confidence < quality.threshold);
        let done = 0;
        for (const page of low) {
          if (signal.aborted) return;
          setProgress(done / low.length, `Quality pass ${done + 1}/${low.length}: ${baseName(page.name)}`);
          try {
            const text = await transcribeWithClaude(page.blob, quality);
            if (text) {
              page.raw = text;
              page.source = "claude";
            }
          } catch (e) {
            warnings.push(`Quality pass failed on ${page.name}: ${(e as Error).message}`);
            if (/401|authentication|api.key/i.test((e as Error).message)) break;
          }
          done++;
          renderOutput();
        }
        if (!low.length) warnings.push(`Quality mode: no pages under ${quality.threshold}% confidence, nothing sent.`);
      }
    }

    // A page captured twice (it didn't turn) reads the same even when the images differ a little.
    for (const seg of segments) {
      if (seg.kind !== "pages") continue;
      for (const [a, b] of repeatedPages(seg.pages.map((p) => p.raw))) {
        seg.pages[b].repeatOf = a;
        warnings.push(`${baseName(seg.pages[b].name)} reads the same as ${baseName(seg.pages[a].name)}. If it is a repeat, press Remove on it in the Pages tab.`);
      }
    }

    edited = false;
    renderOutput();
    const pageCount = allPages.length;
    const epubCount = segments.filter((s) => s.kind === "epub").length;
    const lowCount = allPages.filter((p) => !p.error && p.confidence < settings.quality.threshold && p.source === "tesseract").length;
    const badCount = allPages.filter((p) => p.error).length;
    const checkCount = allPages.filter((p) => needsCheck(p.coverage)).length;
    setProgress(
      1,
      [
        pageCount && `OCR'd ${pageCount - badCount} page${pageCount - badCount === 1 ? "" : "s"}`,
        badCount && `${badCount} could not be read (see Pages)`,
        epubCount && `read ${epubCount} EPUB${epubCount === 1 ? "" : "s"}`,
        lowCount && `${lowCount} low-confidence page${lowCount === 1 ? "" : "s"} (see Pages)`,
        checkCount && `${checkCount} comic page${checkCount === 1 ? "" : "s"} to check (see Pages)`,
      ]
        .filter(Boolean)
        .join(" · ") || "Done",
    );
  } catch (e) {
    if (!signal.aborted) showError((e as Error).message || String(e));
  } finally {
    if (signal.aborted) setProgress(0, "Cancelled.");
    if (warnings.length) showError(warnings.join("\n"));
    running = null;
    $("cancel-btn").hidden = true;
    renderQueue();
  }
}

/**
 * Screenshots taken with the reading app's toolbars showing (browser-based e-reader with
 * pointer over the page) get them painted out before they are read, so they don't become
 * "pictures" or swallow the first line of text. Each set of pages is checked on its own.
 */
async function toolbarBlankers(segs: Segment[]): Promise<((img: Blob, index: number) => Promise<PreparedPage | null>) | undefined> {
  const { toolbarBlanker } = await import("./lib/staticink");
  const perPage: (((img: Blob) => Promise<PreparedPage | null>) | null)[] = [];
  for (const s of segs) {
    if (s.kind !== "pages") continue;
    let blank: ((img: Blob) => Promise<PreparedPage | null>) | null = null;
    try {
      blank = await toolbarBlanker(s.pages.map((p) => p.blob));
    } catch (e) {
      console.warn("Toolbar check failed", e);
    }
    for (let i = 0; i < s.pages.length; i++) perPage.push(blank);
  }
  if (!perPage.some(Boolean)) return undefined;
  return (img, index) => perPage[index]?.(img) ?? Promise.resolve(null);
}

function toPageState(p: PageImage): PageState {
  return { name: p.name, blob: p.blob, url: URL.createObjectURL(p.blob), raw: "", confidence: 0, source: "tesseract", bubbles: [], width: 0, height: 0 };
}

function releasePages(): void {
  for (const s of segments) if (s.kind === "pages") for (const p of s.pages) URL.revokeObjectURL(p.url);
}

// ---------- output ----------

/** Pictures and unreadable tables in the current text, by their marker ("Figure 3"). */
let figureAssets = new Map<string, PageFigure>();

/**
 * Number the "[Figure]"/"[Table]" markers of OCR'd pages in reading order and remember their images.
 * Markers of the reading app's own toolbars (`furniture`, by marker order) are dropped with their paragraph.
 */
function numberFigures(p: PageState, counts: { Figure: number; Table: number }, furniture: (k: number) => boolean): string {
  const figures = p.figures?.filter((_, k) => !furniture(k));
  let k = 0;
  return dropMarkers(p.raw, furniture).replace(FIGURE_MARKER, (m, kind: "Figure" | "Table") => {
    const fig = figures?.[k++];
    if (!fig?.image) return m;
    const label = `${kind} ${++counts[kind]}`;
    figureAssets.set(label, fig);
    return `[${label}]`;
  });
}

/** A text book's text and the pictures its "[Figure 3]" paragraphs stand for, so the reader shows them. */
function textWithFigures(text: string): Pick<Book, "text" | "figures"> {
  const figures = keptFigures(text, figureAssets);
  return figures.length ? { text, figures } : { text };
}

// For joining a table cell cut by a page break ("Averag" + "e Cost"); text builds without it until it loads.
let isWord: IsWord | undefined;
void loadDictionary().then((f) => (isWord = f));

/** Each page's text with its figure markers numbered, leaving out toolbars captured with every page. */
function pagesText(pages: PageState[], counts: { Figure: number; Table: number }): string[] {
  const furniture = pageFurniture(pages);
  return pages.map((p, i) => numberFigures(p, counts, (k) => furniture.has(`${i}:${k}`)));
}

function buildText(): string {
  const cleanup = readCleanup();
  figureAssets = new Map();
  const counts = { Figure: 0, Table: 0 };
  return segments
    .map((s) =>
      s.kind === "epub"
        ? s.epub.text
        : joinPages(
            (cleanup.dropPageNumbers ? dropRunningHeads : (t: string[]) => t)(pagesText(s.pages, counts)).map((t) => cleanPage(t, cleanup)),
            cleanup,
            s.pages.map((p, i) => !!(p.rowCut?.top && s.pages[i - 1]?.rowCut?.bottom)),
            isWord,
          ),
    )
    .filter((t) => t.trim())
    .join("\n\n\n");
}

function renderOutput(): void {
  const out = $<HTMLTextAreaElement>("output");
  out.value = buildText();
  updateStats();
  renderPages();
}

function updateStats(): void {
  // The result changed: a half-saved book from before no longer matches it.
  unsavedBook = null;
  const text = $<HTMLTextAreaElement>("output").value;
  const has = text.trim().length > 0;
  $<HTMLButtonElement>("copy-btn").disabled = !has;
  $<HTMLButtonElement>("download-btn").disabled = !has;
  $<HTMLButtonElement>("download-epub-btn").disabled = !has;
  $<HTMLButtonElement>("read-text-btn").disabled = !has;
  $("read-pages-btn").hidden = !segments.some((s) => s.kind === "pages" && s.pages.some((p) => p.bubbles.length));
  const pages = segments.reduce((n, s) => n + (s.kind === "pages" ? s.pages.length : 0), 0);
  const chapters = segments.reduce((n, s) => n + (s.kind === "epub" ? s.epub.chapters.length : 0), 0);
  $("stats").textContent = has
    ? [
        `${text.length.toLocaleString()} chars`,
        `${countWords(text).toLocaleString()} words`,
        pages && `${pages} pages`,
        chapters && `${chapters} chapters`,
        edited && "edited",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
}

function renderPages(): void {
  const container = $("pages");
  container.innerHTML = "";
  const threshold = readSettings().quality.threshold;
  const cleanup = readCleanup();
  for (const s of segments) {
    if (s.kind === "epub") {
      const head = document.createElement("div");
      head.className = "page-meta";
      head.textContent = `${s.name} · ${s.epub.title || "Untitled"}${s.epub.author ? ` by ${s.epub.author}` : ""}`;
      container.append(head);
      for (const ch of s.epub.chapters) {
        const div = document.createElement("div");
        div.className = "chapter";
        const b = document.createElement("b");
        b.textContent = ch.title || ch.href;
        const span = document.createElement("span");
        span.textContent = `${countWords(ch.text).toLocaleString()} words · ${ch.href}`;
        div.append(b, span);
        container.append(div);
      }
      continue;
    }
    s.pages.forEach((p, i) => {
      const card = document.createElement("div");
      const isLow = p.raw !== "" && p.source === "tesseract" && (p.confidence < threshold || needsCheck(p.coverage));
      card.className = "page" + (isLow || p.error ? " low" : "");
      const img = document.createElement("img");
      img.src = p.url;
      img.alt = p.error ? "This image could not be read" : `Page ${i + 1}`;
      img.loading = "lazy";
      img.addEventListener("click", () => window.open(p.url, "_blank"));
      const body = document.createElement("div");
      const meta = document.createElement("div");
      meta.className = "page-meta";
      meta.textContent = `${i + 1}. ${p.name} · ${
        p.error ? "not read" : p.coverage ? describeCoverage(p.coverage) : p.raw ? `${Math.round(p.confidence)}% confidence` : "pending"
      }`;
      if (p.error) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = ` · could not read: ${p.error}`;
        meta.append(tag);
      }
      if (p.source === "claude") meta.textContent += " · re-read by Claude";
      if (isLow) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = needsCheck(p.coverage) ? " · check this page" : " · low confidence";
        meta.append(tag);
      }
      if (p.repeatOf !== undefined && s.pages[p.repeatOf]) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = ` · same text as page ${p.repeatOf + 1}`;
        meta.append(tag);
      }
      if (!running) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn page-remove";
        remove.textContent = "Remove";
        remove.title = "Leave this page out of the text, the downloads and the reader";
        remove.addEventListener("click", () => removeExtractedPage(s, p));
        meta.append(" ", remove);
      }
      const pre = document.createElement("pre");
      pre.textContent = p.raw ? cleanPage(p.raw, cleanup) : "";
      body.append(meta, pre);
      card.append(img, body);
      container.append(card);
    });
  }
}

/** Leave a page out of the result: the text, .txt/.epub downloads and "Read aloud" all follow. */
function removeExtractedPage(seg: Extract<Segment, { kind: "pages" }>, page: PageState): void {
  if (edited && !confirm("Removing a page rebuilds the text. This replaces your edits to the text.")) return;
  const i = seg.pages.indexOf(page);
  if (i < 0) return;
  URL.revokeObjectURL(page.url);
  seg.pages.splice(i, 1);
  for (const p of seg.pages) {
    if (p.repeatOf === undefined) continue;
    if (p.repeatOf === i) p.repeatOf = undefined;
    else if (p.repeatOf > i) p.repeatOf--;
  }
  if (!seg.pages.length) segments = segments.filter((x) => x !== seg);
  edited = false;
  renderOutput();
}

function switchTab(tab: "text" | "pages"): void {
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  $("output").hidden = tab !== "text";
  $("pages").hidden = tab !== "pages";
}

// ---------- wiring ----------

function init(): void {
  applySettings(loadSettings());

  const drop = $("drop");
  const input = $<HTMLInputElement>("file-input");
  input.addEventListener("change", () => {
    if (input.files) addFiles(input.files);
    input.value = "";
  });
  for (const ev of ["dragenter", "dragover"]) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add("over");
    });
  }
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files) addFiles(e.dataTransfer.files);
  });
  // Paste screenshots straight from the clipboard.
  document.addEventListener("paste", (e) => {
    if ((e.target as HTMLElement)?.id === "output") return;
    const files = Array.from(e.clipboardData?.files ?? []).map(
      (f, i) => new File([f], f.name && f.name !== "image.png" ? f.name : `pasted-${Date.now()}-${i}.png`, { type: f.type }),
    );
    if (files.length) addFiles(files);
  });

  $("clear-btn").addEventListener("click", () => {
    queue = [];
    renderQueue();
  });
  $("extract-btn").addEventListener("click", () => void extract());
  $("cancel-btn").addEventListener("click", () => running?.abort());

  // Re-render with new cleanup options (asks first if the text was edited by hand).
  for (const id of ["opt-join", "opt-hyphen", "opt-pagenum"]) {
    $(id).addEventListener("change", () => {
      saveSettings();
      if (!segments.length) return;
      if (edited && !confirm("Re-apply cleanup? This replaces your edits to the text.")) return;
      edited = false;
      renderOutput();
    });
  }
  for (const el of document.querySelectorAll("#opt-comic, #workers, #langs, input[name='epub-mode'], #q-model, #q-threshold, #q-remember")) {
    el.addEventListener("change", saveSettings);
  }
  const syncBadge = () => {
    const on = $<HTMLInputElement>("q-enabled").checked;
    $("quality-badge").textContent = on ? "on" : "off";
    $("quality-badge").classList.toggle("on", on);
  };
  $("q-enabled").addEventListener("change", syncBadge);
  syncBadge();

  $("output").addEventListener("input", () => {
    edited = true;
    updateStats();
  });
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((b) =>
    b.addEventListener("click", () => switchTab(b.dataset.tab as "text" | "pages")),
  );

  $("copy-btn").addEventListener("click", async () => {
    const text = $<HTMLTextAreaElement>("output").value;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      $<HTMLTextAreaElement>("output").select();
      document.execCommand("copy");
    }
    $("copied").hidden = false;
    setTimeout(() => ($("copied").hidden = true), 1500);
  });
  $("read-text-btn").addEventListener("click", () =>
    void openInReader({ kind: "text", ...textWithFigures($<HTMLTextAreaElement>("output").value) }),
  );
  $("read-pages-btn").addEventListener("click", () =>
    void openInReader({ kind: "pages", comic: lastComic }, async () => {
      const { compactPage, trimMargins } = await import("./lib/snap");
      const source = segments.flatMap((s) => (s.kind === "pages" ? s.pages : [])).filter((p) => p.width > 0);
      const pages: BookPage[] = [];
      // One page at a time: decoding a whole book's images at once runs an iPad out of memory.
      for (const p of source) {
        setSaveProgress(pages.length / source.length / 4, `Preparing page ${pages.length + 1} of ${source.length}…`);
        // Blank page margins just make the page smaller on screen.
        const trimmed = await trimMargins(p.blob, p.width, p.height, p.bubbles);
        pages.push({ ...trimmed, image: await compactPage(trimmed.image), coverage: p.coverage });
      }
      return pages;
    }),
  );
  $("download-btn").addEventListener("click", () => {
    const blob = new Blob([$<HTMLTextAreaElement>("output").value], { type: "text/plain;charset=utf-8" });
    saveBlob(blob, downloadName);
  });
  $("download-epub-btn").addEventListener("click", async () => {
    const { buildEpub, ocrLangToBcp47 } = await import("./lib/epubwriter");
    const first = segments[0];
    const epub = first?.kind === "epub" ? first.epub : null;
    const images: Record<string, EpubImage> = {};
    for (const [label, fig] of figureAssets)
      if (fig.image) images[label] = { data: new Uint8Array(await fig.image.arrayBuffer()), width: fig.width, height: fig.height };
    const bytes = await buildEpub($<HTMLTextAreaElement>("output").value, {
      title: epub?.title || downloadName.replace(/\.txt$/, ""),
      images,
      author: epub?.author,
      language: ocrLangToBcp47(epub ? undefined : readSettings().languages[0]),
    });
    saveBlob(new Blob([bytes as BlobPart], { type: "application/epub+zip" }), downloadName.replace(/\.txt$/, "") + ".epub");
  });
}

function saveBlob(blob: Blob, name: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function setSaveProgress(fraction: number, message: string): void {
  $("save-progress").hidden = false;
  $("save-bar-fill").style.width = `${Math.round(clamp(fraction, 0, 1) * 100)}%`;
  $("save-status").textContent = message;
}

/** A save that failed part way, kept so "Read aloud" again resumes it instead of starting over. */
let unsavedBook: Book | null = null;
let saving = false;

/**
 * Save the current result as a book (on the book server when the app is served from
 * it, else on this device) and open it in the read-aloud reader. Progress and
 * errors show right under the buttons; a big book takes minutes to upload.
 */
async function openInReader(
  content: Pick<Book, "kind" | "text" | "comic" | "figures">,
  makePages?: () => Promise<BookPage[]>,
): Promise<void> {
  if (saving) return;
  saving = true;
  const buttons = [$<HTMLButtonElement>("read-pages-btn"), $<HTMLButtonElement>("read-text-btn")];
  const wasDisabled = buttons.map((b) => b.disabled);
  buttons.forEach((b) => (b.disabled = true));
  $("save-error").hidden = true;
  $("save-progress").scrollIntoView({ block: "nearest" });
  try {
    let book = unsavedBook?.kind === content.kind ? unsavedBook : null;
    if (!book) {
      book = {
        id: newId(),
        title: downloadName.replace(/\.txt$/, ""),
        created: Date.now(),
        opened: Date.now(),
        position: 0,
        ...content,
        pages: makePages ? await makePages() : undefined,
      };
    }
    unsavedBook = book;
    setSaveProgress(0.25, "Saving the book…");
    const pageStep = makePages ? 0.7 : 0;
    await saveBook(book, (done, total) =>
      setSaveProgress(
        0.25 + (total ? (done / total) * pageStep : pageStep),
        done < total ? `Sending page ${done + 1} of ${total} to ${BOOK_SERVER}…` : "Saving the book…",
      ),
    );
    unsavedBook = null;
    setSaveProgress(1, "Saved. Opening the reader…");
    // "new": the reader offers to add the audiobook's narrator voice to a book just saved to the book server.
    location.href = `./reader.html#book=${book.id}${book.where === "server" ? "&new=1" : ""}`;
  } catch (e) {
    $("save-progress").hidden = true;
    $("save-error").hidden = false;
    $("save-error").textContent =
      `Could not save the book: ${(e as Error).message}\nTap Read aloud again to try again` +
      (unsavedBook?.where === "server" ? "; pages already sent are kept." : ".");
    buttons.forEach((b, i) => (b.disabled = wasDisabled[i]));
  } finally {
    saving = false;
  }
}

function refreshVisionStatus(connectedUrl: string | null): void {
  const badge = document.getElementById("vision-badge");
  const note = document.getElementById("vision-note");
  if (!badge || !note) return;
  const available = Boolean(connectedUrl);
  const targetUrl = connectedUrl ?? configuredVisionUrl();
  badge.classList.toggle("on", available);
  badge.classList.toggle("warn", !available);
  badge.textContent = available ? "Apple Vision ready" : "Apple Vision off";
  note.textContent = available
    ? `Local Apple Vision helper connected (${connectedUrl}) — active for comic pages.`
    : targetUrl
      ? `Apple Vision helper not detected at ${targetUrl} — run npm run vision:serve on your Mac for best comic accuracy.`
      : "Apple Vision helper disabled in browser settings (localStorage read-aloud-vision-url = off).";
}

async function probeVisionBadge(): Promise<void> {
  const badge = document.getElementById("vision-badge");
  if (badge) badge.textContent = "checking…";
  refreshVisionStatus(await checkVisionServer());
}

init();
document.getElementById("vision-refresh")?.addEventListener("click", () => void probeVisionBadge());
void probeVisionBadge();
initBugReport(() => ({ page: "Read Aloud — Book Maker" }));
