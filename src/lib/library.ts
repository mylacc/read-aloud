import type { BookFigure } from "./bookfigures";
import type { Bubble } from "./bubbles";
import type { PageCoverage } from "./coverage";
import { applyPending, clearPending, readPending, writePending } from "./pageedits";
import { isDemo } from "./readinglog";
import { positionAfterRemoval, type PageRemoval } from "./removepage";
import { mergeReread, type PageRead } from "./reread";
import { loadCommonWords, loadDictionary } from "./dictionary";
import { applyBookGlossary } from "./glossary";
import {
  acquireWakeLock,
  clearPendingProgress,
  friendlyOfflineError,
  offlineDelete,
  offlineGet,
  offlineList,
  offlinePut,
  readPendingProgress,
  saveOfflineProgress,
  waitForWakeOrOnline,
  warmOfflineShell,
} from "./offline";

export interface BookPage {
  /** The page image. Books loaded from the book server have `src` instead until the image is needed. */
  image?: Blob;
  /** URL of the page image on the book server. */
  src?: string;
  width: number;
  height: number;
  bubbles: Bubble[];
  /** Comic pages: what OCR managed to read (missing on books made before it was recorded). */
  coverage?: PageCoverage;
  /**
   * server books: the numbered image file holding this page, when it isn't the
   * page's own number (deleting a page moves one image instead of all later ones).
   */
  file?: number;
}

/** The server image file number of page i. */
const slotOf = (p: BookPage, i: number) => p.file ?? i + 1;

export interface Book {
  id: string;
  title: string;
  kind: "text" | "pages";
  created: number;
  opened: number;
  text?: string;
  pages?: BookPage[];
  /** Text books: the pictures for the text's "[Figure 3]" paragraphs (see bookfigures.ts). */
  figures?: BookFigure[];
  /** Text books: scroll fraction. Page books: page index. */
  position: number;
  /** Comic-style page (all-caps lettering is spoken in normal case). */
  comic?: boolean;
  /** Pages photographed in the reader ("Snap a page"); more can be added. */
  snapped?: boolean;
  /** Where the book is stored. Set when loaded; new books go to the book server when it is reachable. */
  where?: "server" | "device";
  /** Page books: pages deleted by a grown-up, so the reading report can renumber older events. */
  removedPages?: PageRemoval[];
  /** server page books: bumped when page images move, so devices don't show a cached old image. */
  pageRev?: number;
  /** server books: bumped on every save from the app, so a device can tell its copy is out of date. */
  version?: number;
  /** server books: what this device's copy was loaded from (see fingerprint). Never stored. */
  base?: string;
  /** Grown-ups, page books: pages turn only with the arrow buttons or keys, never a swipe. */
  arrowsOnly?: boolean;
  /** Grown-ups: taps in this book give sound-it-out hints before the word (see lib/hintladder.ts). */
  hints?: boolean;
  /** Optional explicit shelf override: true = tucked in Finished books, false = kept on active shelf even at the end. */
  finished?: boolean;
  /** When "Re-read pages" last finished for this book (ms), so grown-ups can see it's done. */
  rereadAt?: number;
  /** Pages already checked in an unfinished "Re-read pages" run, so the next run can resume there. */
  rereadProgress?: number;
}

/** Per-book reader options a grown-up sets; saved with the book so they follow it to every device. */
export type BookOptions = Partial<Pick<Book, "arrowsOnly" | "hints" | "finished">>;

export interface NarratorJobStatus {
  state: string;
  pct?: number;
  minutesLeft?: number;
  reason?: string;
}

export type BookSummary = Pick<Book, "id" | "title" | "kind" | "created" | "opened" | "comic" | "snapped" | "rereadAt" | "rereadProgress" | "finished"> & {
  position?: number;
  size: number;
  where: "server" | "device";
  /** server books: URL of the first page image. */
  cover?: string;
  /** server books: has a narrator pack (see narrator.ts). */
  narrator?: boolean;
  /** server books: an audiobook being turned into narrator clips on the processing machine. */
  narratorJob?: NarratorJobStatus;
  /** True when a complete offline copy is saved in this browser's IndexedDB. */
  offline?: boolean;
  /** Approximate size of the offline copy in bytes. */
  offlineBytes?: number;
  /** Present when an offline download paused mid-way and can be resumed. */
  offlinePartial?: { done: number; total: number };
};

// ---------- Book server ----------

let serverCheck: Promise<boolean> | null = null;

/** True when this page is served by the ebooks book server (on the book server). */
export function serverAvailable(): Promise<boolean> {
  serverCheck ??= (async () => {
    // Over a remote or VPN connection the first request can take several seconds: a
    // 2.5 s limit timed out once and the library showed "no books" until a reload (2026-11-06).
    // A server that isn't there answers at once (404 or refused), so waiting longer costs nothing.
    for (const wait of [6000, 10000]) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), wait);
      try {
        const r = await fetch("/api/health", { signal: ctl.signal, cache: "no-store" });
        return r.ok && (await r.json()).ok === true;
      } catch (e) {
        if ((e as Error).name !== "AbortError") return false;
      } finally {
        clearTimeout(t);
      }
    }
    return false;
  })();
  // Only a server that answered is remembered: after a timeout the next look tries again.
  void serverCheck.then((up) => {
    if (!up) serverCheck = null;
  });
  return serverCheck;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // A PUT of the same body is safe to send again; a POST might not be.
  const send = () => fetch(path, { cache: "no-store", ...init });
  const r = !init?.method || init.method === "GET" || init.method === "PUT" ? await retryNetwork(send) : await send();
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      msg = (await r.json()).error ?? msg;
    } catch {
      /* not JSON */
    }
    throw new Error(`Book server: ${msg}`);
  }
  return r.json() as Promise<T>;
}

/** A save was refused because the book server copy changed after this device opened the book. */
export class StaleBookError extends Error {
  constructor() {
    super("This book was changed on another device since it was opened here. Close it, open it again and try once more.");
    this.name = "StaleBookError";
  }
}

/**
 * Identifies one saved state of a server book. Saving a whole book from a copy
 * loaded hours ago would silently undo everything done since (on 2026-10-14 an
 * old copy put back word boxes for pages that had been cropped), so saves check
 * the book server still holds the state the copy was loaded from. pageRev and the page
 * count also catch scripts that change pages without bumping version.
 */
const fingerprint = (m: Pick<Book, "version" | "pageRev" | "pages">) => `${m.version ?? 0}/${m.pageRev ?? 0}/${m.pages?.length ?? 0}`;

/** Book server API version that stores text books' pictures (PUT/GET /api/books/<id>/figures/<n>). */
const FIGURES_API = 4;

const fetchMeta = (id: string) => api<Book>(`/api/books/${encodeURIComponent(id)}`);

/** Throw StaleBookError if the book server copy moved on since b was loaded. Returns the book server copy (none for new books). */
async function checkFresh(b: Book): Promise<Book | undefined> {
  if (b.base === undefined) return undefined; // never loaded from the book server: a new book
  const current = await fetchMeta(b.id);
  if (fingerprint(current) !== b.base) throw new StaleBookError();
  return current;
}

/** The book as stored on the book server: no device-only fields, images or URLs. */
// ---------- reading place ----------

/**
 * Where the reader really is in each book, as stored. In demo mode a grown-up
 * paging around must not move it: progress saves are skipped, and full saves
 * write this stored place instead of the page on screen. Turning demo mode off
 * saves from the next page turn on, never the pages visited during the demo.
 */
const realPlace = new Map<string, { position: number; opened: number }>();

function rememberPlace(b: Book): void {
  realPlace.set(b.id, { position: b.position, opened: b.opened });
}

/** The book as it should be stored: in demo mode, with its real place rather than the demo's. */
function withRealPlace<T extends Book>(b: T): T {
  const kept = realPlace.get(b.id);
  if (isDemo() && kept) return { ...b, ...kept };
  rememberPlace(b);
  return b;
}

function storedMeta(b: Book) {
  const { where: _w, base: _b, ...meta } = withRealPlace(b);
  return {
    ...meta,
    pages: b.pages?.map(({ image: _i, src: _s, ...p }) => p),
    figures: b.figures?.map(({ image: _i, src: _s, ...f }) => f),
  };
}

async function putMeta(b: Book): Promise<void> {
  await api(`/api/books/${b.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(storedMeta(b)),
  });
}

/** Upload progress for a book save: pages sent so far out of those that need sending. */
export type SaveProgress = (done: number, total: number) => void;

async function serverSave(b: Book, onProgress?: SaveProgress): Promise<void> {
  // Before any image goes up: an out-of-date copy could hold different pages in the same slots.
  const current = await checkFresh(b);
  const pages = b.pages ?? [];
  // Images first, so the book never lists a page whose image is missing.
  // A few at a time, in order: a big book is hundreds of megabytes, and the
  // pages already sent (p.src set) are skipped if the save is tried again.
  const todo = pages.map((p, i) => ({ p, i })).filter(({ p }) => !p.src && p.image);
  let done = 0;
  onProgress?.(0, todo.length);
  const sendPage = async ({ p, i }: { p: BookPage; i: number }) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await api<{ src: string }>(`/api/books/${b.id}/pages/${slotOf(p, i)}`, {
          method: "PUT",
          headers: { "Content-Type": p.image!.type || "image/png" },
          body: p.image,
        });
        p.src = res.src;
        break;
      } catch (e) {
        if (attempt >= 3) throw new Error(`Page ${i + 1} did not upload: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    onProgress?.(++done, todo.length);
  };
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, todo.length) }, async () => {
      while (next < todo.length) await sendPage(todo[next++]);
    }),
  );
  await sendFigures(b);
  b.version = (current?.version ?? b.version ?? 0) + 1;
  await putMeta(b);
  b.base = fingerprint(b);
}

/** Text books: upload the pictures not on the server yet, before the book that lists them. */
async function sendFigures(b: Book): Promise<void> {
  const todo = (b.figures ?? []).map((f, i) => ({ f, i })).filter(({ f }) => !f.src && f.image);
  if (!todo.length) return;
  const health = await api<{ api?: number }>("/api/health");
  if ((health.api ?? 0) < FIGURES_API)
    throw new Error("The book server is running old code that can't keep a book's pictures yet. Restart the book server, then press Read aloud again.");
  for (const { f, i } of todo) {
    const res = await api<{ src: string }>(`/api/books/${b.id}/figures/${i + 1}`, {
      method: "PUT",
      headers: { "Content-Type": f.image!.type || "image/png" },
      body: f.image,
    });
    f.src = res.src;
  }
}

/**
 * Save one page's words into the book server copy as it is now, so changes made on
 * other devices since this one opened the book are kept rather than undone.
 * Refused when page images moved or changed size since (pageRev or page count
 * differ), because the words are in this copy's page pixels.
 */
async function serverSavePage(b: Book, index: number): Promise<void> {
  const current = await fetchMeta(b.id);
  const pages = current.pages ?? [];
  if ((current.pageRev ?? 0) !== (b.pageRev ?? 0) || pages.length !== b.pages?.length) throw new StaleBookError();
  pages[index].bubbles = b.pages[index].bubbles;
  current.version = (current.version ?? 0) + 1;
  await putMeta(current);
  // Bring this device's copy up to what was just saved.
  pages.forEach((p, i) => (b.pages![i].bubbles = p.bubbles));
  b.title = current.title;
  b.version = current.version;
  b.base = fingerprint(current);
}

/** Set per-book options in the book server copy as it is now, like serverSavePage (no page changes, so never stale). */
async function serverSaveOptions(b: Book, options: BookOptions): Promise<void> {
  const current = await fetchMeta(b.id);
  Object.assign(current, options);
  const sameBase = fingerprint(current) === b.base;
  current.version = (current.version ?? 0) + 1;
  await putMeta(current);
  b.version = current.version;
  // Only move this copy's base along if it was up to date; otherwise a later full save must still be refused.
  if (sameBase) b.base = fingerprint(current);
}

// ---------- device (IndexedDB) ----------

const DB = "read-aloud-library";
const STORE = "books";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => {
      db.close();
      resolve(req.result);
    };
    t.onerror = t.onabort = () => {
      db.close();
      reject(t.error ?? req.error);
    };
  });
}

const deviceGet = (id: string) => tx<Book | undefined>("readonly", (s) => s.get(id));
const devicePut = (b: Book) => {
  const { where: _w, base: _b, ...rest } = withRealPlace(b);
  return tx("readwrite", (s) => s.put(rest));
};
const deviceDelete = (id: string) => tx("readwrite", (s) => s.delete(id));

// ---------- public API ----------

export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Save a book where it lives; new books go to the book server when the app is served from it. */
export async function saveBook(b: Book, onProgress?: SaveProgress): Promise<string> {
  b.where ??= (await serverAvailable()) ? "server" : "device";
  if (b.where === "server") await serverSave(b, onProgress);
  else await devicePut(b);
  return b.id;
}

export interface BookProgress {
  pct: number;
  label: string;
  finished: boolean;
}

/** Reading progress and whether a book belongs on the Finished shelf. */
export function bookProgress(b: Pick<BookSummary, "kind" | "size" | "position" | "finished">): BookProgress {
  if (b.kind === "pages") {
    if (b.size <= 0) return { pct: b.finished ? 100 : 0, label: b.finished ? "Finished" : "", finished: Boolean(b.finished) };
    const pos = Math.max(0, Math.min(b.size - 1, Math.round(b.position ?? 0)));
    const finished = b.finished === true || (b.finished !== false && b.size >= 5 && pos >= b.size - 2);
    const pct = finished ? 100 : pos === 0 ? 0 : Math.min(99, Math.round(((pos + 1) / b.size) * 100));
    const label = finished ? "Finished" : pos > 0 ? `Page ${pos + 1} of ${b.size} · ${pct}%` : "";
    return { pct, label, finished };
  }
  const frac = Math.max(0, Math.min(1, b.position ?? 0));
  const finished = b.finished === true || (b.finished !== false && frac >= 0.96);
  const pct = finished ? 100 : Math.round(frac * 100);
  const label = finished ? "Finished" : pct > 0 ? `${pct}% read` : "";
  return { pct, label, finished };
}

/** Change per-book options (also in demo mode: they are a grown-up's choice, not reading). */
export async function saveBookOptions(b: Pick<Book, "id" | "where"> & Partial<Book>, options: BookOptions): Promise<void> {
  Object.assign(b, options);
  if (b.where === "server") await serverSaveOptions(b as Book, options);
  else {
    const full = await deviceGet(b.id);
    if (full) await devicePut({ ...full, ...options });
  }
}

/**
 * Rename a book. Only the title changes, merged into the book server copy as it is now,
 * so it is never refused as out of date and never resends this device's pages.
 * (A whole-book save from the library used to open the book first, which also
 * resent any unconfirmed word fixes; that resend could land after the rename
 * and put the old title back.)
 */
export async function renameBook(b: Pick<BookSummary, "id" | "where">, title: string): Promise<void> {
  if (b.where === "server") {
    const current = await fetchMeta(b.id);
    current.title = title;
    current.version = (current.version ?? 0) + 1;
    await putMeta(current);
  } else {
    const local = await deviceGet(b.id);
    if (!local) throw new Error("This book is no longer on this device.");
    await devicePut({ ...local, title });
  }
}

/** Cheap save of reading position. Falls back to offline queue when the book server is unreachable. */
export async function saveProgress(b: Book): Promise<void> {
  if (isDemo()) return;
  rememberPlace(b);
  if (b.where === "server") {
    try {
      await api(`/api/books/${b.id}/progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position: b.position, opened: b.opened }),
      });
      clearPendingProgress(b.id);
      // Keep the local offline copy's place up to date too if this book is saved offline.
      const cached = await offlineGet(b.id);
      if (cached) {
        cached.book = { ...cached.book, position: b.position, opened: b.opened };
        void offlinePut(cached).catch(() => {});
      }
    } catch {
      await saveOfflineProgress(b.id, b.position, b.opened);
    }
  } else {
    await devicePut(b);
  }
}

/** Send any reading positions saved while offline back to the book server. */
export async function flushOfflineProgress(): Promise<void> {
  const pending = readPendingProgress();
  const entries = Object.entries(pending);
  if (!entries.length) return;
  if (!(await serverAvailable())) return;
  for (const [id, p] of entries) {
    try {
      await api(`/api/books/${encodeURIComponent(id)}/progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position: p.position, opened: p.opened }),
      });
      clearPendingProgress(id);
    } catch {
      /* will retry next time online */
    }
  }
}

export async function getBook(id: string): Promise<Book | undefined> {
  const local = await deviceGet(id).catch(() => undefined);
  if (local) {
    rememberPlace(local);
    return { ...local, where: "device" };
  }
  const [srvUp, cached] = await Promise.all([serverAvailable(), offlineGet(id)]);
  const usableOffline = cached && cached.complete !== false ? cached : undefined;
  if (!srvUp) {
    if (!usableOffline) return undefined;
    const offlineBook: Book = { ...usableOffline.book, where: "server" };
    rememberPlace(offlineBook);
    return offlineBook;
  }
  let book: Book;
  try {
    book = { ...(await fetchMeta(id)), where: "server" };
  } catch {
    if (usableOffline) {
      const offlineBook: Book = { ...usableOffline.book, where: "server" };
      rememberPlace(offlineBook);
      return offlineBook;
    }
    return undefined;
  }
  // If we have newer offline reading progress queued, keep it and sync it back.
  const queued = readPendingProgress()[id];
  if (queued && queued.opened > (book.opened ?? 0)) {
    book.position = queued.position;
    book.opened = queued.opened;
    void saveProgress(book).catch(() => {});
  }
  // Page images are cached for good; after a page is deleted the same URL can hold a different page.
  book.pages?.forEach((p, i) => (p.src = `/api/books/${book.id}/pages/${slotOf(p, i)}${book.pageRev ? `?v=${book.pageRev}` : ""}`));
  book.figures?.forEach((f, i) => (f.src = figureSrc(book, i)));
  // Reuse locally saved offline image Blobs when up to date so page turns are instant even on flaky Wi-Fi.
  if (cached && cached.version === (book.version ?? 0) && cached.pageRev === (book.pageRev ?? 0)) {
    book.pages?.forEach((p, i) => {
      if (cached.book.pages?.[i]?.image) p.image = cached.book.pages[i].image;
    });
    book.figures?.forEach((f, i) => {
      if (cached.book.figures?.[i]?.image) f.image = cached.book.figures[i].image;
    });
  }
  book.base = fingerprint(book);
  rememberPlace(book);
  // Word fixes made on this device that the book server never confirmed: show them, and send them again.
  const pending = readPending(id);
  if (applyPending(book.pages, pending, book.pageRev ?? 0)) {
    const at = pending!.at;
    void serverSave(book).then(
      () => clearPending(id, at),
      (e) => e instanceof StaleBookError && clearPending(id, at),
    );
  } else if (pending) {
    // Made against page images that have since moved or been cropped: the boxes would land in the wrong place.
    clearPending(id);
  }
  return book;
}

/**
 * Download a complete server book (metadata + every page/figure image Blob) into this
 * device's IndexedDB so it can be read offline on trips, car rides, or flights.
 *
 * Keeps the screen awake via Wake Lock, automatically waits and retries if the device
 * sleeps briefly, and checkpoints downloaded pages every 15 items (and on any error)
 * so an interrupted download resumes right where it left off.
 */
export async function saveBookOffline(id: string, onProgress?: SaveProgress): Promise<{ bytes: number }> {
  const releaseWake = await acquireWakeLock();
  try {
    const book = await getBook(id);
    if (!book) throw new Error("Book could not be loaded from the server.");
    warmOfflineShell();
    const version = book.version ?? 0;
    const pageRev = book.pageRev ?? 0;
    const existing = await offlineGet(id);
    const resume = existing && existing.version === version && existing.pageRev === pageRev ? existing : undefined;

    const pages = book.pages ?? [];
    const figures = book.figures ?? [];
    const total = pages.length + figures.length;
    const baseBytes = JSON.stringify({ ...book, pages: undefined, figures: undefined }).length;

    const savedPages: BookPage[] | undefined = book.pages
      ? pages.map((p, i) => {
          const prevImg = p.image ?? resume?.book.pages?.[i]?.image;
          return prevImg ? { ...p, image: prevImg } : { ...p };
        })
      : undefined;
    const savedFigures: BookFigure[] | undefined = book.figures
      ? figures.map((f, i) => {
          const prevImg = f.image ?? resume?.book.figures?.[i]?.image;
          return prevImg ? { ...f, image: prevImg } : { ...f };
        })
      : undefined;

    const countDone = () =>
      (savedPages?.filter((p) => Boolean(p.image)).length ?? 0) + (savedFigures?.filter((f) => Boolean(f.image)).length ?? 0);
    const countBytes = () =>
      baseBytes +
      (savedPages?.reduce((s, p) => s + (p.image?.size ?? 0), 0) ?? 0) +
      (savedFigures?.reduce((s, f) => s + (f.image?.size ?? 0), 0) ?? 0);

    let done = countDone();
    onProgress?.(done, total);

    const checkpoint = async (complete: boolean) => {
      const curDone = countDone();
      if (!complete && curDone === 0) return;
      await offlinePut({
        id: book.id,
        book: { ...book, pages: savedPages, figures: savedFigures },
        savedAt: Date.now(),
        version,
        pageRev,
        bytes: countBytes(),
        complete,
        done: curDone,
        total,
      });
    };

    const fetchWithWakeRetry = async <T>(run: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await run();
        } catch (err) {
          if (attempt >= 2) throw err;
          // If the device screen went to sleep or Wi-Fi blipped, wait for it to wake back up.
          const woke = await waitForWakeOrOnline(60000);
          if (!woke) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        }
      }
      throw new Error("Download failed");
    };

    let sinceCheckpoint = 0;
    try {
      if (savedPages) {
        const todo = savedPages.map((p, i) => ({ p, i })).filter(({ p }) => !p.image);
        let next = 0;
        const worker = async () => {
          while (next < todo.length) {
            const { p, i } = todo[next++];
            const blob = await fetchWithWakeRetry(() => pageBlob(p));
            savedPages[i] = { ...p, image: blob };
            done++;
            sinceCheckpoint++;
            onProgress?.(done, total);
            if (sinceCheckpoint >= 15) {
              sinceCheckpoint = 0;
              await checkpoint(false);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(3, todo.length) }, worker));
      }

      if (savedFigures) {
        const todo = savedFigures.map((f, i) => ({ f, i })).filter(({ f }) => !f.image);
        let next = 0;
        const worker = async () => {
          while (next < todo.length) {
            const { f, i } = todo[next++];
            const blob = await fetchWithWakeRetry(() => figureBlob(f));
            savedFigures[i] = { ...f, image: blob };
            done++;
            sinceCheckpoint++;
            onProgress?.(done, total);
            if (sinceCheckpoint >= 15) {
              sinceCheckpoint = 0;
              await checkpoint(false);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(3, todo.length) }, worker));
      }

      await checkpoint(true);
      return { bytes: countBytes() };
    } catch (err) {
      await checkpoint(false).catch(() => {});
      throw new Error(friendlyOfflineError(err, countDone(), total));
    }
  } finally {
    releaseWake();
  }
}

/** Delete only the local offline copy on this device (leaves the server book untouched). */
export async function removeBookOffline(id: string): Promise<void> {
  await offlineDelete(id);
}

/**
 * Save a corrected page's word boxes. server books keep a copy of the fix on this
 * device until the server confirms it. Resolves to false when only the device
 * copy was saved (the book server will be sent the fix next time the book is opened).
 */
export async function savePageEdits(b: Book, pageIndex: number): Promise<boolean> {
  const page = b.pages?.[pageIndex];
  if (!page) return true;
  if (b.where !== "server") {
    await saveBook(b);
    return true;
  }
  writePending(b.id, pageIndex, page.bubbles, b.pageRev ?? 0);
  const at = Date.now();
  try {
    await serverSavePage(b, pageIndex);
    clearPending(b.id, at);
    return true;
  } catch (e) {
    if (!(e instanceof StaleBookError)) return false;
    clearPending(b.id, at);
    throw e;
  }
}

export interface RereadResult {
  pages: number;
  /** Pages whose words changed. */
  changedPages: number;
  /** Words added or spelled differently. */
  changedWords: number;
  /** Pages that could not be read again (left as they were). */
  failed: number;
}

export interface RereadOptions {
  signal?: AbortSignal;
  /** Start from this 0-based page index (to resume an interrupted re-read). Default 0. */
  startAt?: number;
  /** Save progress to the server/device every N pages so a long re-read keeps partial work. Default 20. */
  checkpointEvery?: number;
  /** Called after each checkpoint or final save so an open book view can refresh its page. */
  onSaved?: () => void;
}

/**
 * Grown-ups: read every page of a page book again with today's OCR and merge
 * it in (see reread.ts: hand fixes are kept). `read` OCRs a batch of page
 * images; pages go in batches so progress shows and checkpoints save every
 * ~20 pages so long books never lose all progress if interrupted.
 */
export async function rereadBook(
  b: Book,
  read: (images: Blob[]) => Promise<PageRead[]>,
  onProgress?: (done: number, total: number) => void,
  opts: RereadOptions = {},
): Promise<RereadResult & { completed: number; aborted?: boolean }> {
  const pages = b.pages ?? [];
  const startAt = Math.max(0, Math.min(pages.length, Math.floor(opts.startAt ?? 0)));
  const pending = new Map<number, PageRead>();
  let failed = 0;
  let changedPages = 0;
  let changedWords = 0;
  let completed = startAt;
  const isWord = await loadDictionary();
  const common = await loadCommonWords();
  const apply = (target: BookPage[], batchReads: Map<number, PageRead>) => {
    let anyChanged = false;
    batchReads.forEach((r, i) => {
      const m = mergeReread(target[i].bubbles, r.bubbles, isWord, common.size ? common : undefined, r.art);
      if (!m.changed && JSON.stringify(m.bubbles) === JSON.stringify(target[i].bubbles)) return;
      target[i].bubbles = m.bubbles;
      if (r.coverage) target[i].coverage = r.coverage;
      changedPages++;
      changedWords += m.changed;
      anyChanged = true;
    });
    return anyChanged;
  };
  const flush = async (final: boolean): Promise<void> => {
    if (!final && !pending.size && completed <= startAt) return;
    if (b.where === "server") {
      const current = await fetchMeta(b.id);
      if ((current.pageRev ?? 0) !== (b.pageRev ?? 0) || current.pages?.length !== pages.length) throw new StaleBookError();
      apply(current.pages!, pending);
      if (final) {
        if (b.comic && current.pages!.length >= 3) {
          changedWords += applyBookGlossary(current.pages!, isWord, common);
        }
        current.rereadAt = Date.now();
        delete current.rereadProgress;
      } else {
        current.rereadProgress = completed;
      }
      current.version = (current.version ?? 0) + 1;
      await putMeta(current);
      if (final) {
        b.rereadAt = current.rereadAt;
        delete b.rereadProgress;
      } else {
        b.rereadProgress = completed;
      }
      current.pages!.forEach((p, i) => Object.assign(pages[i], { bubbles: p.bubbles, coverage: p.coverage }));
      b.version = current.version;
      b.base = fingerprint(current);
    } else {
      apply(pages, pending);
      if (final) {
        if (b.comic && pages.length >= 3) {
          changedWords += applyBookGlossary(pages, isWord, common);
        }
        b.rereadAt = Date.now();
        delete b.rereadProgress;
      } else {
        b.rereadProgress = completed;
      }
      await devicePut(b);
    }
    pending.clear();
    opts.onSaved?.();
  };
  const batch = 4;
  const checkpointEvery = opts.checkpointEvery ?? 20;
  let sinceSave = 0;
  let aborted = false;
  for (let s = startAt; s < pages.length; s += batch) {
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    // A page whose image still won't load is left as it was, not the end of the whole read.
    const blobs = await Promise.all(pages.slice(s, s + batch).map((p, k) => pageBlob(p).then((blob) => ({ i: s + k, blob }), () => null)));
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    const ok = blobs.filter((x) => x !== null);
    failed += blobs.length - ok.length;
    const idx = ok.map((x) => x.i);
    const got = idx.length ? await read(ok.map((x) => x.blob)) : [];
    idx.forEach((i, k) => {
      const r = got[k];
      // A different size means a different image than the words were placed on: leave the page.
      if (!r || r.error || r.width !== pages[i].width || r.height !== pages[i].height) failed++;
      else pending.set(i, r);
    });
    completed = Math.min(pages.length, s + batch);
    onProgress?.(completed, pages.length);
    sinceSave += batch;
    if (completed < pages.length && sinceSave >= checkpointEvery) {
      await flush(false);
      sinceSave = 0;
    }
  }
  await flush(!aborted);
  return { pages: pages.length, completed, changedPages, changedWords, failed, ...(aborted ? { aborted: true } : {}) };
}

/** Grown-ups: re-read just one page of a saved page book and merge it in (keeping hand fixes). */
export async function rereadBookPage(
  b: Book,
  pageIndex: number,
  read: (images: Blob[]) => Promise<PageRead[]>,
): Promise<{ changed: boolean; changedWords: number; failed: boolean }> {
  const pages = b.pages ?? [];
  const targetPage = pages[pageIndex];
  if (!targetPage) return { changed: false, changedWords: 0, failed: true };
  const blob = await pageBlob(targetPage);
  const [r] = await read([blob]);
  if (!r || r.error || r.width !== targetPage.width || r.height !== targetPage.height) {
    return { changed: false, changedWords: 0, failed: true };
  }
  const isWord = await loadDictionary();
  const common = await loadCommonWords();
  const applyOne = (list: BookPage[]) => {
    const m = mergeReread(list[pageIndex].bubbles, r.bubbles, isWord, common.size ? common : undefined, r.art);
    const changed = m.changed > 0 || JSON.stringify(m.bubbles) !== JSON.stringify(list[pageIndex].bubbles);
    if (changed) {
      list[pageIndex].bubbles = m.bubbles;
      if (r.coverage) list[pageIndex].coverage = r.coverage;
    }
    return { changed, changedWords: m.changed };
  };
  if (b.where === "server") {
    const current = await fetchMeta(b.id);
    if ((current.pageRev ?? 0) !== (b.pageRev ?? 0) || current.pages?.length !== pages.length) throw new StaleBookError();
    const res = applyOne(current.pages!);
    if (res.changed) {
      current.version = (current.version ?? 0) + 1;
      await putMeta(current);
      Object.assign(pages[pageIndex], { bubbles: current.pages![pageIndex].bubbles, coverage: current.pages![pageIndex].coverage });
      b.version = current.version;
      b.base = fingerprint(current);
    }
    return { ...res, failed: false };
  }
  const res = applyOne(pages);
  if (res.changed) await devicePut(b);
  return { ...res, failed: false };
}

/** Copy the image of one server page file into another file number. */
async function copySlot(b: Book, from: BookPage, to: number): Promise<void> {
  const blob = await pageBlob(from);
  from.image = blob; // its old file may be overwritten next
  await api(`/api/books/${b.id}/pages/${to}`, { method: "PUT", headers: { "Content-Type": blob.type || "image/png" }, body: blob });
}

/**
 * Delete one page from a page book, wherever it is stored.
 *
 * On the book server, image files are numbered 1..n and the server drops file n when
 * the book shrinks to n-1 pages. So the page stored in file n moves into the
 * deleted page's file, and pages remember their file number: one image is
 * copied, however long the book. File 1 is the library cover, so it is kept
 * holding the first page.
 */
export async function removePage(b: Book, index: number): Promise<void> {
  const pages = b.pages ?? [];
  if (index < 0 || index >= pages.length) throw new Error("No such page.");
  if (pages.length === 1) throw new Error("A book needs at least one page. Delete the whole book instead.");
  const n = pages.length;
  if (b.where === "server") {
    // Image files are about to move: make sure they are the ones this copy lists.
    await checkFresh(b);
    pages.forEach((p, i) => (p.file = slotOf(p, i)));
    const freed = pages[index].file!;
    pages.splice(index, 1);
    const last = pages.find((p) => p.file === n);
    if (last) {
      await copySlot(b, last, freed);
      last.file = freed;
    }
    if (pages[0].file !== 1) {
      // Swap so the cover (file 1) is the first page.
      const first = pages[0];
      const inOne = pages.find((p) => p.file === 1)!;
      [first.image, inOne.image] = await Promise.all([pageBlob(first), pageBlob(inOne)]);
      await copySlot(b, first, 1);
      await copySlot(b, inOne, first.file!);
      [inOne.file, first.file] = [first.file, 1];
    }
    pages.forEach((p, i) => {
      if (p.file === i + 1) delete p.file;
    });
    b.pageRev = (b.pageRev ?? 0) + 1;
    // Every page keeps a URL, so the save below sends only the word list.
    pages.forEach((p, i) => (p.src = `/api/books/${b.id}/pages/${slotOf(p, i)}?v=${b.pageRev}`));
  } else {
    pages.splice(index, 1);
  }
  b.pages = pages;
  b.removedPages = [...(b.removedPages ?? []), { index, at: Date.now() }];
  b.position = positionAfterRemoval(b.position, index, pages.length);
  await saveBook(b);
  if (b.where === "server") {
    // Word fixes waiting to be resent are numbered by the old pages, and the save above included them.
    clearPending(b.id);
    // The library's cover is the plain page-1 URL: refresh this device's cached copy.
    if (index === 0) void fetch(`/api/books/${b.id}/pages/1`, { cache: "reload" }).catch(() => {});
  }
}

export async function deleteBook(b: Pick<Book, "id" | "where">): Promise<void> {
  if (b.where === "server") await api(`/api/books/${b.id}`, { method: "DELETE" });
  else await deviceDelete(b.id);
  clearPendingProgress(b.id);
  await offlineDelete(b.id).catch(() => {});
}

export async function listBooks(): Promise<BookSummary[]> {
  const [device, srvUp, offlineRecords] = await Promise.all([
    tx<Book[]>("readonly", (s) => s.getAll()).catch(() => [] as Book[]),
    serverAvailable(),
    offlineList(),
  ]);
  const offlineById = new Map(offlineRecords.map((r) => [r.id, r]));
  let srv: Omit<BookSummary, "where">[] = [];
  if (srvUp) {
    void flushOfflineProgress();
    srv = await api<Omit<BookSummary, "where">[]>("/api/books").catch(() => []);
  }
  const fromDevice: BookSummary[] = device.map((b) => ({
    id: b.id,
    title: b.title,
    kind: b.kind,
    created: b.created,
    opened: b.opened,
    comic: b.comic,
    snapped: b.snapped,
    rereadAt: b.rereadAt,
    rereadProgress: b.rereadProgress,
    position: b.position,
    finished: b.finished,
    size: b.kind === "text" ? (b.text?.length ?? 0) : (b.pages?.length ?? 0),
    where: "device",
  }));
  const seen = new Set(fromDevice.map((b) => b.id));
  const fromServer: BookSummary[] = srv.map((s) => {
    seen.add(s.id);
    const off = offlineById.get(s.id);
    const isComplete = Boolean(off && off.complete !== false);
    const partial = off && off.complete === false ? { done: off.done ?? 0, total: off.total ?? s.size } : undefined;
    return {
      ...s,
      where: "server" as const,
      offline: isComplete,
      offlineBytes: isComplete ? off?.bytes : undefined,
      offlinePartial: partial,
    };
  });
  // Offline (server unreachable) or cached books not currently listed by server: surface complete offline copies.
  const fromOffline: BookSummary[] = offlineRecords
    .filter((r) => !seen.has(r.id) && r.complete !== false)
    .map((r) => ({
      id: r.book.id,
      title: r.book.title,
      kind: r.book.kind,
      created: r.book.created,
      opened: r.book.opened,
      comic: r.book.comic,
      snapped: r.book.snapped,
      rereadAt: r.book.rereadAt,
      rereadProgress: r.book.rereadProgress,
      position: r.book.position,
      finished: r.book.finished,
      size: r.book.kind === "text" ? (r.book.text?.length ?? 0) : (r.book.pages?.length ?? 0),
      where: "server",
      offline: true,
      offlineBytes: r.bytes,
    }));
  return [...fromDevice, ...fromServer, ...fromOffline].sort((a, b) => b.opened - a.opened);
}

/** URL of a server text book's picture. The version keeps a device from showing a cached older picture. */
const figureSrc = (b: Book, i: number) => `/api/books/${b.id}/figures/${i + 1}?v=${b.version ?? 0}`;

/** Image for a page, fetching it from the book server if needed. */
export async function pageBlob(p: BookPage): Promise<Blob> {
  if (p.image) return p.image;
  if (!p.src) throw new Error("Page has no image.");
  const r = await retryNetwork(() => fetch(p.src!));
  if (!r.ok) throw new Error(`Could not load page image (${r.status}).`);
  return r.blob();
}

/** Image for a text book's picture, fetching it from the book server if needed. */
export async function figureBlob(f: BookFigure): Promise<Blob> {
  if (f.image) return f.image;
  if (!f.src) throw new Error("Picture has no image.");
  const r = await retryNetwork(() => fetch(f.src!));
  if (!r.ok) throw new Error(`Could not load picture (${r.status}).`);
  return r.blob();
}

/**
 * Try a request again when the network drops it ("Failed to fetch"): over Wi-Fi or a remote network a
 * single request in a long run can fail, and one failure an hour into "Re-read pages" used to
 * throw the whole read away. An answer from the server (even an error status) is not retried.
 */
async function retryNetwork<T>(run: () => Promise<T>, waits = [1000, 3000, 10000, 30000]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i >= waits.length || !(e instanceof TypeError)) throw e;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** Copy a book from this device to the book server, then remove the device copy. */
export async function moveToServer(id: string): Promise<void> {
  const b = await deviceGet(id);
  if (!b) throw new Error("Book not found on this device.");
  await serverSave({ ...b, where: "server" });
  await deviceDelete(id);
}

// ---------- export / import (move a book to another device) ----------

interface ExportedBook extends Omit<Book, "pages" | "figures" | "where"> {
  format: "read-aloud-book";
  version: 1;
  pages?: (Omit<BookPage, "image" | "src"> & { image: string })[];
  figures?: (Omit<BookFigure, "image" | "src"> & { image: string })[];
}

function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

export async function exportBook(b: Book): Promise<Blob> {
  const { where: _w, base: _b, pages, figures, ...rest } = b;
  const out: ExportedBook = {
    ...rest,
    format: "read-aloud-book",
    version: 1,
    pages: pages
      ? await Promise.all(
          pages.map(async ({ image: _i, src: _s, file: _f, ...p }, i) => ({ ...p, image: await blobToDataUrl(await pageBlob(pages[i])) })),
        )
      : undefined,
    figures: figures
      ? await Promise.all(figures.map(async ({ image: _i, src: _s, ...f }, i) => ({ ...f, image: await blobToDataUrl(await figureBlob(figures[i])) })))
      : undefined,
  };
  return new Blob([JSON.stringify(out)], { type: "application/json" });
}

export async function importBook(file: Blob): Promise<Book> {
  const data = JSON.parse(await file.text()) as ExportedBook;
  if (data.format !== "read-aloud-book") throw new Error("Not a book file exported from this reader.");
  // base: an older export carried the server state it was loaded from, which a new book must not check against.
  const { format: _f, version: _v, pages, figures, base: _b, ...rest } = data;
  const book: Book = {
    ...rest,
    id: newId(),
    opened: Date.now(),
    pages: pages
      ? await Promise.all(pages.map(async (p) => ({ ...p, image: await (await fetch(p.image)).blob() })))
      : undefined,
    figures: figures
      ? await Promise.all(figures.map(async (f) => ({ ...f, image: await (await fetch(f.image)).blob() })))
      : undefined,
  };
  await saveBook(book);
  return book;
}
