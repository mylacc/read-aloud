/**
 * Offline book storage & PWA Service Worker support.
 *
 * Designed to work reliably on tablets, phones, and desktop browsers:
 * - Books (metadata + page/figure image Blobs) are saved in a dedicated IndexedDB
 *   (`read-aloud-offline`), which works on BOTH HTTPS and plain LAN HTTP.
 * - Reference files (pron.txt, phonogram audio) are also cached in IndexedDB so
 *   phonics hints keep working offline even without a Service Worker.
 * - When served over HTTPS or localhost, `sw.js` caches the app shell so an
 *   installed home-screen icon launches cleanly offline too.
 * - Reading progress made while offline is queued in localStorage and synced back
 *   to the book server automatically the next time the device is online.
 */

import type { Book } from "./library";

const DB_NAME = "read-aloud-offline";
const BOOKS_STORE = "books";
const ASSETS_STORE = "assets";
const PROGRESS_KEY = "read-aloud.offlineProgress.v1";

export interface OfflineBookRecord {
  id: string;
  book: Book;
  savedAt: number;
  version: number;
  pageRev: number;
  bytes: number;
  /** False while a multi-page download was interrupted mid-way and can be resumed. Default true. */
  complete?: boolean;
  /** Items already downloaded when `complete === false`. */
  done?: number;
  total?: number;
}

export interface PendingProgress {
  position: number;
  opened: number;
}

export type OfflineAppMode = "sw" | "http-only" | "unsupported";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(BOOKS_STORE)) db.createObjectStore(BOOKS_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(ASSETS_STORE)) db.createObjectStore(ASSETS_STORE, { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

async function tx<T>(storeName: string, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const req = fn(t.objectStore(storeName));
    t.oncomplete = () => resolve(req.result);
    t.onerror = () => reject(t.error ?? req.error);
  });
}

export function offlineGet(id: string): Promise<OfflineBookRecord | undefined> {
  return tx<OfflineBookRecord | undefined>(BOOKS_STORE, "readonly", (s) => s.get(id)).catch(() => undefined);
}

export function offlineList(): Promise<OfflineBookRecord[]> {
  return tx<OfflineBookRecord[]>(BOOKS_STORE, "readonly", (s) => s.getAll()).catch(() => []);
}

export async function offlinePut(record: OfflineBookRecord): Promise<void> {
  try {
    await navigator.storage?.persist?.();
  } catch {
    /* optional browser persistence hint */
  }
  await tx(BOOKS_STORE, "readwrite", (s) => s.put(record));
}

export function offlineDelete(id: string): Promise<void> {
  return tx(BOOKS_STORE, "readwrite", (s) => s.delete(id)).then(() => undefined);
}

/** Cache a small reference asset (pron.txt, phonogram pack) in IndexedDB for offline fallback. */
export async function cacheAsset(key: string, value: string | ArrayBuffer): Promise<void> {
  try {
    await tx(ASSETS_STORE, "readwrite", (s) => s.put({ key, value, savedAt: Date.now() }));
  } catch {
    /* offline asset cache is best-effort */
  }
}

export async function readCachedAsset<T extends string | ArrayBuffer = string>(key: string): Promise<T | undefined> {
  try {
    const row = await tx<{ key: string; value: T } | undefined>(ASSETS_STORE, "readonly", (s) => s.get(key));
    return row?.value;
  } catch {
    return undefined;
  }
}

// ---------- pending offline reading progress ----------

export function readPendingProgress(): Record<string, PendingProgress> {
  try {
    const raw = JSON.parse(localStorage.getItem(PROGRESS_KEY) ?? "{}") as Record<string, PendingProgress>;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function queuePendingProgress(id: string, position: number, opened: number): void {
  try {
    const all = readPendingProgress();
    all[id] = { position, opened };
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable */
  }
}

export function clearPendingProgress(id: string): void {
  try {
    const all = readPendingProgress();
    if (!(id in all)) return;
    delete all[id];
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
  } catch {
    /* ignore */
  }
}

/** Update reading place in the local offline copy (when present) and queue sync for when online. */
export async function saveOfflineProgress(id: string, position: number, opened: number): Promise<void> {
  queuePendingProgress(id, position, opened);
  const existing = await offlineGet(id);
  if (!existing) return;
  existing.book = { ...existing.book, position, opened };
  await tx(BOOKS_STORE, "readwrite", (s) => s.put(existing)).catch(() => {});
}

// ---------- PWA Service Worker registration ----------

let appMode: OfflineAppMode = "unsupported";

export function offlineAppMode(): OfflineAppMode {
  return appMode;
}

export async function registerOfflineApp(): Promise<OfflineAppMode> {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  if (!("serviceWorker" in navigator)) {
    appMode = window.isSecureContext ? "unsupported" : "http-only";
    return appMode;
  }
  if (!window.isSecureContext) {
    appMode = "http-only";
    return appMode;
  }
  try {
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    appMode = "sw";
    warmOfflineShell();
    return "sw";
  } catch {
    appMode = "unsupported";
    return appMode;
  }
}

/** Ask the Service Worker to cache currently loaded JS/CSS bundles so the shell boots offline. */
export function warmOfflineShell(): void {
  if (typeof document === "undefined" || !("serviceWorker" in navigator)) return;
  const urls = new Set<string>([
    "./reader.html",
    "./practice.html",
    "./manifest.webmanifest",
    "./pron.txt",
    "./phonograms/index.json",
    "./phonograms/sounds.wav",
    "/api/phonograms/index.json",
    "/api/phonograms/sounds.wav",
  ]);
  for (const el of document.querySelectorAll<HTMLScriptElement>("script[src]")) {
    if (el.src.startsWith(location.origin)) urls.add(el.src);
  }
  for (const el of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href], link[rel="modulepreload"][href]')) {
    if (el.href.startsWith(location.origin)) urls.add(el.href);
  }
  const send = (sw: ServiceWorker | null) => sw?.postMessage({ type: "WARM_SHELL", urls: [...urls] });
  if (navigator.serviceWorker.controller) {
    send(navigator.serviceWorker.controller);
  } else {
    void navigator.serviceWorker.ready.then((reg) => send(reg.active)).catch(() => {});
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Keep the screen awake while saving a large comic offline so mobile browsers don't
 * suspend network fetches mid-download. Re-acquires automatically if the user briefly
 * switches tabs or locks/unlocks the screen. Returns a release function.
 */
export async function acquireWakeLock(): Promise<() => void> {
  if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return () => {};
  let sentinel: { release(): Promise<void> } | null = null;
  let released = false;
  const grab = async () => {
    if (released) return;
    try {
      const wl = (navigator as unknown as { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
      sentinel = (await wl?.request("screen")) ?? null;
    } catch {
      /* optional; battery saver or unsupported browser */
    }
  };
  await grab();
  const onVis = () => {
    if (document.visibilityState === "visible") void grab();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
  return () => {
    released = true;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    void sentinel?.release().catch(() => {});
    sentinel = null;
  };
}

/**
 * If the screen is currently asleep or offline, wait up to `maxMs` for it to wake
 * up / reconnect so an in-progress offline download can continue automatically without failing.
 */
export function waitForWakeOrOnline(maxMs = 60000): Promise<boolean> {
  if (typeof document === "undefined" || typeof window === "undefined") return Promise.resolve(false);
  const asleep = document.visibilityState === "hidden";
  const disconnected = typeof navigator !== "undefined" && navigator.onLine === false;
  if (!asleep && !disconnected) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
      resolve(ok);
    };
    const check = () => {
      const visible = document.visibilityState !== "hidden";
      const online = typeof navigator === "undefined" || navigator.onLine !== false;
      if (visible && online) finish(true);
    };
    const timer = setTimeout(() => finish(false), maxMs);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
  });
}

/** Turn a raw network error during offline download into a clear, actionable message. */
export function friendlyOfflineError(err: unknown, done: number, total: number): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const isNetwork = err instanceof TypeError || /failed to fetch|network|load failed|abort/i.test(msg);
  if (isNetwork && done > 0 && total > 0) {
    return (
      `Download paused at ${done} of ${total} pages — the screen turned off or Wi-Fi disconnected.\n\n` +
      `Your ${done} downloaded pages are saved. Tap “Resume offline” to finish the rest.`
    );
  }
  if (isNetwork) {
    return "Download paused because the screen turned off or Wi-Fi disconnected. Keep the screen on and tap “Save offline” to try again.";
  }
  return msg || "Could not save offline.";
}
