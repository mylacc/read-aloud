/**
 * Bug reports: a "Report a bug" link at the bottom of every page opens an
 * issue on the app's Gitea repo with what went wrong and what Claude needs to fix it
 * (POST /api/bugs; the book server holds the token). The reading report lists open ones.
 */

import { pendingSummary } from "./pageedits";
import { deviceLabelForLog, isDemo, recentEvents, type ReadingEvent } from "./readinglog";
import { BOOK_SERVER } from "./machines";

declare const __BUILD__: string;

/** Which build of the app is running: "2026-10-19 17:58 0000000" (set by vite.config.ts). */
export const BUILD = typeof __BUILD__ === "string" ? __BUILD__ : "dev";

export interface BugReport {
  /** What the grown-up typed. */
  note: string;
  /** Milliseconds since the epoch, on the device. */
  t: number;
  build: string;
  url: string;
  device: string;
  userAgent: string;
  viewport: string;
  demo: boolean;
  /** What the reader had open, from the page that sent the report. */
  context: Record<string, unknown>;
  /** The last taps, holds and page views on this page, oldest first. */
  events: ReadingEvent[];
  /** Errors and console errors/warnings since the page loaded, oldest first. */
  errors: string[];
  /** The page's book-server calls since it loaded, oldest first: every save, and any read that failed. */
  requests?: string[];
  /** Books with word fixes on this device that the book server has not confirmed yet. */
  unsentWordFixes?: string[];
  /** A JPEG data URL of the page with its word boxes drawn on, when a page book is open. */
  screenshot?: string;
}

// ---------- errors, from the moment this module loads ----------

const errors: string[] = [];
const MAX_ERRORS = 30;

function keepError(kind: string, parts: unknown[]): void {
  const text = parts
    .map((p) => (p instanceof Error ? `${p.name}: ${p.message}${p.stack ? `\n${p.stack.split("\n").slice(1, 4).join("\n")}` : ""}` : typeof p === "string" ? p : safeJson(p)))
    .join(" ");
  errors.push(`${new Date().toTimeString().slice(0, 8)} ${kind}: ${text.slice(0, 1500)}`);
  if (errors.length > MAX_ERRORS) errors.shift();
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("error", (e) => keepError("error", [e.error ?? e.message, e.filename ? `(${e.filename}:${e.lineno})` : ""]));
  window.addEventListener("unhandledrejection", (e) => keepError("unhandled promise", [e.reason]));
  for (const level of ["error", "warn"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      keepError(`console.${level}`, args);
      original(...args);
    };
  }
}

// ---------- book-server calls, from the moment this module loads ----------

const requests: string[] = [];
const MAX_REQUESTS = 40;

function keepRequest(line: string): void {
  requests.push(`${new Date().toTimeString().slice(0, 8)} ${line}`);
  if (requests.length > MAX_REQUESTS) requests.shift();
}

/** Saves (anything but GET) are all kept, because a save that went wrong rarely throws; reads only when they fail. */
if (typeof window !== "undefined" && typeof window.fetch === "function") {
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(location.origin, "");
    if (!path.startsWith("/api/") || path.startsWith("/api/bugs")) return originalFetch(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const started = performance.now();
    const took = () => `${Math.round(performance.now() - started)} ms`;
    try {
      const res = await originalFetch(input, init);
      if (method !== "GET" || !res.ok) keepRequest(`${method} ${path} → ${res.status} (${took()})`);
      return res;
    } catch (e) {
      keepRequest(`${method} ${path} → failed: ${(e as Error).message} (${took()})`);
      throw e;
    }
  };
}

// ---------- the report ----------

/**
 * Draws the page image with its word boxes (the tapped one filled) as a small JPEG, or undefined.
 * `mark` adds word numbers (data-k) to fill too: the recent taps of a one-click report.
 */
export function pageScreenshot(mark: ReadonlySet<string> = new Set()): string | undefined {
  const img = document.getElementById("page-img") as HTMLImageElement | null;
  const layer = document.getElementById("page-words");
  if (!img || !layer || img.closest("[hidden]") || !img.naturalWidth) return undefined;
  try {
    const scale = Math.min(1, 700 / img.naturalWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const g = canvas.getContext("2d");
    if (!g) return undefined;
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const box of layer.querySelectorAll<HTMLElement>(".wb")) {
      const x = (parseFloat(box.style.left) / 100) * canvas.width;
      const y = (parseFloat(box.style.top) / 100) * canvas.height;
      const w = (parseFloat(box.style.width) / 100) * canvas.width;
      const h = (parseFloat(box.style.height) / 100) * canvas.height;
      const on = box.classList.contains("on") || box.classList.contains("reading") || (box.dataset.k !== undefined && mark.has(box.dataset.k));
      g.strokeStyle = on ? "rgba(220, 30, 30, 0.95)" : "rgba(40, 110, 230, 0.75)";
      g.lineWidth = on ? 3 : 1.5;
      g.strokeRect(x, y, w, h);
      if (on) {
        g.fillStyle = "rgba(255, 220, 0, 0.35)";
        g.fillRect(x, y, w, h);
      }
    }
    return canvas.toDataURL("image/jpeg", 0.6);
  } catch {
    return undefined; // a tainted canvas or no memory: send the report without it
  }
}

export function buildReport(note: string, context: Record<string, unknown>, mark?: ReadonlySet<string>): BugReport {
  return {
    note: note.trim(),
    t: Date.now(),
    build: BUILD,
    url: location.href,
    device: deviceLabelForLog(),
    userAgent: navigator.userAgent,
    viewport: `${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio}x`,
    demo: isDemo(),
    context,
    events: recentEvents(),
    errors: [...errors],
    requests: [...requests],
    unsentWordFixes: pendingSummary(),
    screenshot: pageScreenshot(mark),
  };
}

function when(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function eventLine(e: ReadingEvent, start: number): string {
  const secs = ((e.t - start) / 1000).toFixed(1).padStart(6);
  const where = e.loc !== undefined ? ` loc ${e.loc}` : "";
  const word = e.word ? ` "${e.word.slice(0, 80)}"` : "";
  const voice = e.voice ? ` [${e.voice}]` : "";
  return `${secs}s ${e.type}${where}${word}${voice}`;
}

/** "🐞 Tapped dragon, heard the next word": the issue title. */
export function issueTitle(r: BugReport): string {
  const first = r.note.split("\n")[0].trim();
  return `🐞 ${first ? (first.length > 80 ? `${first.slice(0, 79)}…` : first) : `Bug report from ${r.device}`}`;
}

// ---------- one-click "wrong word" reports ----------

export const WRONG_WORD = "Wrong word said when clicked";

/**
 * The last few taps on one page (or text part) of one book, oldest first: what a one-click
 * report names. Only taps from the last `withinMs`, so a report never blames an old tap.
 */
export function recentTaps(events: readonly ReadingEvent[], book: string, loc: number, now = Date.now(), n = 3, withinMs = 3 * 60_000): ReadingEvent[] {
  return events
    .filter((e) => (e.type === "tap" || e.type === "slowtap") && e.book === book && e.loc === loc && now - e.t <= withinMs)
    .slice(-n);
}

/** "Wrong word said when clicked: “dragon” (page 4; taps before: “the”, “cave”)". */
export function wrongWordNote(taps: readonly ReadingEvent[], place?: string): string {
  const quote = (e: ReadingEvent) => `“${(e.word ?? "?").slice(0, 40)}”`;
  const last = taps.at(-1);
  if (!last) return `${WRONG_WORD} (no word tapped${place ? ` on ${place}` : ""} in the last few minutes)`;
  const before = taps.slice(0, -1).reverse();
  const extra = [place, before.length ? `taps before: ${before.map(quote).join(", ")}` : ""].filter(Boolean).join("; ");
  return `${WRONG_WORD}: ${quote(last)}${extra ? ` (${extra})` : ""}`;
}

/** The report as Markdown: the issue's text, or something to paste into the Claude project chat. */
export function reportText(r: BugReport, forIssue = false): string {
  const lines = [
    `**What went wrong:** ${r.note || "(no note)"}`,
    "",
  ];
  // The server swaps this for the attached picture of the page.
  if (forIssue && r.screenshot) lines.push("<!-- page picture -->", "");
  lines.push(
    `- When: ${when(r.t)} on ${r.device}${r.demo ? " (demo mode)" : ""}`,
    `- App build: ${r.build}`,
    `- Page: ${r.url}`,
    `- Screen: ${r.viewport}`,
    `- Browser: ${r.userAgent}`,
  );
  lines.push("", "**What was open:**", "```json", JSON.stringify(r.context, null, 1), "```");
  if (r.events.length) {
    const start = r.events[0].t;
    lines.push("", `**Last ${r.events.length} reading events** (seconds from the first):`, "```", ...r.events.map((e) => eventLine(e, start)), "```");
  }
  lines.push("", "**Errors on the page:**");
  if (r.errors.length) lines.push("```", ...r.errors, "```");
  else lines.push("None.");
  if (r.requests?.length) lines.push("", "**Book server calls** (every save, and reads that failed):", "```", ...r.requests, "```");
  if (r.unsentWordFixes?.length) lines.push("", `**Word fixes waiting to reach ${BOOK_SERVER}:**`, "```", ...r.unsentWordFixes, "```");
  if (forIssue) lines.push("", "_Sent with 🐞 Report a bug; every event in full is in the attached report.json._");
  return lines.join("\n");
}

/** Opens the issue (POST /api/bugs); throws with the server's reason when it can't. */
export async function sendReport(report: BugReport): Promise<{ number: number; url?: string }> {
  const { screenshot, ...rest } = report;
  const r = await fetch("/api/bugs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: issueTitle(report), body: reportText(report, true), report: rest, screenshot }),
    cache: "no-store",
  });
  const out = (await r.json().catch(() => ({}))) as { number?: number; url?: string; error?: string };
  if (!r.ok || !out.number) throw new Error(out.error || `${BOOK_SERVER} said ${r.status}`);
  return { number: out.number, url: out.url };
}

/** Copy text even on the server's plain-http address, where navigator.clipboard is missing. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.append(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

// ---------- styles (shared by the reader and the reading report) ----------

function addStyles(): void {
  if (document.getElementById("bug-styles")) return;
  const s = document.createElement("style");
  s.id = "bug-styles";
  s.textContent = `
.bug-footer { text-align: center; padding: 28px 16px 36px; }
.bug-footer button { font: inherit; font-size: 14px; background: none; border: none; color: inherit; opacity: 0.65; text-decoration: underline; cursor: pointer; padding: 8px; }
.bug-footer button:hover { opacity: 1; }
.bug-footer .quick-bug { display: block; margin: 0 auto; font-size: 13px; opacity: 0.5; padding: 6px 8px; }
.bug-footer .quick-bug-done { display: block; font-size: 12px; opacity: 0.6; min-height: 1.3em; transition: opacity 0.6s; }
.bug-footer .quick-bug-done.gone { opacity: 0; }
.bug-dialog { color-scheme: light; max-width: min(560px, calc(100vw - 32px)); width: 100%; border: none; border-radius: 14px; padding: 18px; box-shadow: 0 10px 40px rgba(0,0,0,.3); font: inherit; color: #222; background: #fff; }
.bug-dialog::backdrop { background: rgba(0,0,0,.4); }
.bug-dialog h2 { margin: 0 0 6px; font-size: 20px; }
.bug-dialog p { margin: 0 0 10px; font-size: 15px; color: #555; }
.bug-dialog textarea { width: 100%; box-sizing: border-box; min-height: 110px; font: inherit; font-size: 16px; padding: 8px; border-radius: 8px; border: 1px solid #bbb; background: #fff; color: #222; }
.bug-dialog .bug-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 12px; }
.bug-dialog .bug-status { min-height: 1.2em; margin-top: 8px; font-size: 15px; }
.bug-dialog .bug-shot { max-width: 100%; max-height: 180px; display: block; margin: 8px 0 0; border: 1px solid #ddd; border-radius: 6px; }
.bug-dialog button, .bug-list button { font: inherit; font-size: 15px; padding: 6px 14px; border-radius: 8px; border: 1px solid #5b3fa8; background: #fff; color: #5b3fa8; cursor: pointer; }
.bug-dialog button.primary { background: #5b3fa8; color: #fff; }
.bug-list .bug { border-top: 1px solid #ddd; padding: 10px 0; }
.bug-list .bug-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.bug-list .bug-head b { flex: 1 1 200px; }
.bug-list .bug-meta { font-size: 14px; color: #666; margin: 4px 0; }
.bug-list img { max-width: 100%; max-height: 240px; border: 1px solid #ddd; border-radius: 6px; margin-top: 6px; }
.bug-list pre { white-space: pre-wrap; font-size: 12px; max-height: 300px; overflow: auto; background: #f6f6f6; padding: 8px; border-radius: 6px; }
`;
  document.head.append(s);
}

// ---------- reader: the button and the form ----------

/**
 * Puts "Report a bug" at the bottom of the page. `context` says what the page has open;
 * it is called when the form opens, so the report shows the moment the bug was seen.
 */
export function initBugReport(context: () => Record<string, unknown> = () => ({}), quick?: QuickReport): void {
  if (document.getElementById("bug-btn")) return;
  addStyles();
  const footer = document.createElement("footer");
  footer.className = "bug-footer";
  const btn = document.createElement("button");
  btn.id = "bug-btn";
  btn.type = "button";
  btn.textContent = "🐞 Report a bug";
  footer.append(btn);
  if (quick) footer.append(...quickButton(context, quick));
  document.body.append(footer);

  const dlg = document.createElement("dialog");
  dlg.className = "bug-dialog";
  dlg.innerHTML = `
    <h2>Report a bug</h2>
    <p>Say what you did and what went wrong. The book, page, your last taps, any errors and a picture of the page go with it.</p>
    <textarea id="bug-note" placeholder="I tapped “dragon” and it said the word next to it…"></textarea>
    <img class="bug-shot" alt="The page as it will be sent" hidden />
    <div class="bug-status" role="status"></div>
    <div class="bug-actions">
      <button type="button" data-act="cancel">Close</button>
      <button type="button" data-act="copy" hidden>Copy for Claude</button>
      <button type="button" data-act="send" class="primary">Send report</button>
    </div>`;
  document.body.append(dlg);
  const note = dlg.querySelector<HTMLTextAreaElement>("#bug-note")!;
  const shot = dlg.querySelector<HTMLImageElement>(".bug-shot")!;
  const status = dlg.querySelector<HTMLElement>(".bug-status")!;
  const send = dlg.querySelector<HTMLButtonElement>("[data-act=send]")!;
  const copy = dlg.querySelector<HTMLButtonElement>("[data-act=copy]")!;
  let report: BugReport | null = null;

  btn.addEventListener("click", () => {
    // Snapshot now, before the form covers anything; the note is added on save.
    let ctx: Record<string, unknown>;
    try {
      ctx = context();
    } catch (e) {
      ctx = { contextError: String(e) };
    }
    report = buildReport("", ctx);
    note.value = "";
    status.textContent = "";
    send.hidden = false;
    send.disabled = false;
    copy.hidden = true;
    shot.hidden = !report.screenshot;
    if (report.screenshot) shot.src = report.screenshot;
    dlg.showModal();
    note.focus();
  });
  dlg.querySelector("[data-act=cancel]")!.addEventListener("click", () => dlg.close());
  send.addEventListener("click", async () => {
    if (!report) return;
    report.note = note.value.trim();
    send.disabled = true;
    status.textContent = "Opening an issue…";
    try {
      const out = await sendReport(report);
      status.replaceChildren(`Opened issue #${out.number} on the repo. `);
      if (out.url) {
        const a = document.createElement("a");
        a.href = out.url;
        a.target = "_blank";
        a.textContent = "See it";
        status.append(a);
      }
      send.hidden = true;
    } catch (e) {
      status.textContent = `Couldn't open an issue: ${(e as Error).message}. Copy it and paste it into the project chat instead.`;
      send.disabled = false;
    }
    copy.hidden = false;
  });
  copy.addEventListener("click", async () => {
    if (!report) return;
    report.note = note.value.trim();
    status.textContent = (await copyText(reportText(report))) ? "Copied. Paste it into the Claude project chat." : "Couldn't copy on this device; open the reading report on the Mac and copy it there.";
  });
}

/**
 * A one-click report under "Report a bug" (the reader's "Wrong word said"): no form, so a
 * grown-up can flag a word right after it was misread without stopping the child's reading.
 * `build` names the note (and the tapped words to mark on the page picture), or says
 * there is nothing to report; the only feedback is a small "✓ Sent" that fades.
 */
export interface QuickReport {
  label: string;
  build: () => { note: string; context?: Record<string, unknown>; mark?: string[] };
}

let quickBtn: HTMLButtonElement | null = null;

/** Shows or hides the one-click button (the reader hides it in the library). */
export function showQuickReport(show: boolean): void {
  if (quickBtn) quickBtn.hidden = !show;
}

function quickButton(context: () => Record<string, unknown>, quick: QuickReport): HTMLElement[] {
  const b = document.createElement("button");
  b.type = "button";
  b.id = "quick-bug-btn";
  b.className = "quick-bug";
  b.textContent = quick.label;
  const done = document.createElement("span");
  done.className = "quick-bug-done gone";
  done.setAttribute("role", "status");
  let fade = 0;
  const say = (text: string, ms: number) => {
    clearTimeout(fade);
    done.textContent = text;
    done.classList.remove("gone");
    fade = window.setTimeout(() => done.classList.add("gone"), ms);
  };
  b.addEventListener("click", async () => {
    if (b.disabled) return;
    b.disabled = true; // one issue per click, however fast the clicks come
    try {
      let ctx: Record<string, unknown>;
      try {
        ctx = context();
      } catch (e) {
        ctx = { contextError: String(e) };
      }
      const what = quick.build();
      const report = buildReport(what.note, { oneClick: true, ...ctx, ...what.context }, new Set(what.mark ?? []));
      say("Sending…", 20000);
      const out = await sendReport(report);
      say(`✓ Sent (#${out.number})`, 2500);
    } catch (e) {
      say(`Not sent: ${(e as Error).message.slice(0, 80)}`, 6000);
    } finally {
      window.setTimeout(() => (b.disabled = false), 1500);
    }
  });
  quickBtn = b;
  return [b, done];
}

// ---------- reading report: the list ----------

/** A "Bug reports" card for the reading report: the open bug-report issues on the repo. */
export function bugListSection(): HTMLElement {
  addStyles();
  const sec = document.createElement("section");
  sec.className = "card bug-list";
  sec.innerHTML = `<h2>Bug reports</h2><p class="chart-sub">🐞 Report a bug at the bottom of any page opens an issue on the app's repo. A fix closes its issue.</p>`;
  const list = document.createElement("div");
  list.textContent = "Loading…";
  sec.append(list);
  void (async () => {
    try {
      const r = await fetch("/api/bugs", { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const out = (await r.json()) as { configured: boolean; issuesUrl: string; open?: { number: number; title: string; url?: string; created?: string }[]; error?: string };
      list.replaceChildren();
      if (!out.configured) {
        list.textContent = `Not set up yet: ${BOOK_SERVER} needs the Gitea address and repo in settings.env and an access token in a file named gitea-token, both in the ebooks data folder.`;
        return;
      }
      if (out.error) list.append(Object.assign(document.createElement("p"), { textContent: `Couldn't read the issues: ${out.error}` }));
      const open = out.open ?? [];
      if (!out.error) list.append(Object.assign(document.createElement("p"), { textContent: open.length ? `${open.length} open:` : "None open." }));
      for (const i of open) {
        const row = document.createElement("div");
        row.className = "bug";
        const a = document.createElement("a");
        a.href = i.url || `${out.issuesUrl}/${i.number}`;
        a.target = "_blank";
        a.textContent = `#${i.number} ${i.title}`;
        row.append(a);
        if (i.created) row.append(Object.assign(document.createElement("span"), { className: "bug-meta", textContent: ` · ${i.created.slice(0, 10)}` }));
        list.append(row);
      }
      const all = document.createElement("a");
      all.href = out.issuesUrl;
      all.target = "_blank";
      all.textContent = "All issues on the repo";
      list.append(all);
    } catch {
      list.textContent = `Bug reports need the updated ${BOOK_SERVER} (restart the ebooks container).`;
    }
  })();
  return sec;
}
