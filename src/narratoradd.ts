/**
 * Grown-ups: "Narrator audio…" on a server book in My books. Pick the audiobook (files, a
 * folder or a .zip), say whether the book's text matches it, and upload; the processing machine's
 * narrator worker makes the clips and the library shows how it is getting on.
 */
import type { BookSummary, NarratorJobStatus } from "./lib/library";
import { deviceName } from "./lib/readinglog";
import { bookAhead, CHUNK, id3Track, jobBusy, narratorLabel, selectAudio, uploadAudiobook, type Match, type Picked, type Plan } from "./lib/narratorupload";
import { PROCESSOR, cap } from "./lib/machines";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let book: BookSummary | null = null;
let picked: Picked[] = [];
/** The book whose audiobook is uploading now, if any: one upload at a time. */
let uploading: string | null = null;
let onChange: () => void = () => {};
let poll = 0;
/** The book the processing machine is doing first while this one waits its turn. */
let ahead: string | undefined;

/**
 * The Upload button: off while an upload runs (and saying so) or with nothing picked. Every
 * place that changes the picked files or the box calls this, so none turns it back on mid-upload.
 */
function startButton(): void {
  const start = $<HTMLButtonElement>("nd-start");
  start.disabled = uploading !== null || !picked.length;
  start.textContent = uploading !== null && uploading === book?.id ? "Uploading…" : book?.narrator ? "Replace narrator audio" : "Upload and start";
  start.toggleAttribute("aria-busy", uploading !== null);
}

/** While the box is open on a job the processing machine is still doing, keep its status up to date. */
function watchJob(): void {
  clearTimeout(poll);
  const dialog = $<HTMLDialogElement>("narrator-dialog");
  if (!book || !dialog.open || !jobBusy(book.narratorJob)) return;
  poll = window.setTimeout(() => void checkJob(), 5000);
}

async function checkJob(): Promise<void> {
  const b = book;
  if (!b || document.hidden) return watchJob();
  try {
    const r = await fetch(`/api/books/${encodeURIComponent(b.id)}/narrator-inbox`, { cache: "no-store" });
    const inbox = (await r.json()) as { job?: unknown; status?: NarratorJobStatus };
    if (book !== b) return;
    const job = inbox.job ? (inbox.status ?? { state: "queued" }) : undefined;
    let first = ahead;
    if (job?.state === "queued") {
      const jobs = (await (await fetch("/api/narrator-jobs", { cache: "no-store" })).json()) as { book: string; title?: string; status?: NarratorJobStatus }[];
      if (book !== b) return;
      first = bookAhead(jobs.map((j) => ({ id: j.book, title: j.title ?? "another book", job: j.status ?? { state: "queued" } })), b.id);
    }
    if (first !== ahead) {
      ahead = first;
      render();
    }
    if (JSON.stringify(job) !== JSON.stringify(b.narratorJob)) {
      b.narratorJob = job;
      if (job?.state === "done") b.narrator = true;
      render();
      if (!jobBusy(job)) onChange();
    }
  } catch {
    /* book server away for a moment: try again */
  }
  watchJob();
}

async function withTracks(files: { file: File; path: string }[]): Promise<Picked[]> {
  return Promise.all(
    files.map(async ({ file, path }) => ({ file, path, track: /\.mp3$/i.test(path) ? await id3Track(file).catch(() => undefined) : undefined })),
  );
}

async function choose(files: { file: File; path: string }[]): Promise<void> {
  const err = $("nd-error");
  err.hidden = true;
  try {
    picked = selectAudio(await withTracks(files));
    if (!picked.length) throw new Error("No audio files there (MP3, M4A, M4B, AAC, WAV, FLAC, OGG or a .zip).");
  } catch (e) {
    picked = [];
    err.textContent = (e as Error).message;
    err.hidden = false;
  }
  const list = $("nd-list");
  list.innerHTML = "";
  for (const p of picked) {
    const li = document.createElement("li");
    li.textContent = `${p.path.split("/").pop()} (${Math.round(p.file.size / 1e6)} MB)`;
    list.append(li);
  }
  const mb = Math.round(picked.reduce((n, p) => n + p.file.size, 0) / 1e6);
  if (!uploading) $("nd-status").textContent = picked.length ? `${picked.length} file${picked.length === 1 ? "" : "s"}, ${mb} MB, in this order. Press Upload and start.` : "";
  startButton();
}

/** Files of a dropped folder (desktop browsers). */
async function dropped(items: DataTransferItemList): Promise<{ file: File; path: string }[]> {
  const out: { file: File; path: string }[] = [];
  const walk = async (entry: FileSystemEntry | null, path: string): Promise<void> => {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, path: path + entry.name });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${path}${entry.name}/`);
      }
    }
  };
  for (const item of [...items]) await walk(item.webkitGetAsEntry?.() ?? null, "");
  return out;
}

function render(): void {
  if (!book) return;
  $("nd-title").textContent = book.title;
  const job = book.narratorJob;
  const busy = jobBusy(job);
  $("nd-current").textContent = narratorLabel(book.narrator, job, ahead) || "This book has no narrator audio yet.";
  $("nd-add").hidden = busy;
  $("nd-start").hidden = busy;
  startButton();
  $("nd-remove").hidden = !book.narrator || busy;
  $("nd-redo").hidden = !book.narrator || busy;
  $("nd-cancel-job").hidden = !job || job.state === "done";
  $("nd-retry").hidden = job?.state !== "failed";
  watchJob();
}

export function openNarratorDialog(b: BookSummary, changed: () => void): void {
  book = b;
  onChange = changed;
  ahead = undefined;
  picked = [];
  $("nd-list").innerHTML = "";
  const mine = uploading === b.id;
  $("nd-status").textContent = !uploading ? "" : mine ? "Uploading… Keep this page open." : "Another audiobook is still uploading. Wait for it to finish first.";
  $("nd-error").hidden = true;
  $<HTMLProgressElement>("nd-progress").hidden = !mine;
  render();
  $<HTMLDialogElement>("narrator-dialog").showModal();
  if (b.narratorJob?.state === "queued") void checkJob();
  else watchJob();
  void showUnfinished(b);
}

/** An upload that stopped part-way (no job yet): say how far it got and how to carry on. */
async function showUnfinished(b: BookSummary): Promise<void> {
  if (b.narratorJob || uploading) return;
  try {
    const r = await fetch(`/api/books/${encodeURIComponent(b.id)}/narrator-inbox`, { cache: "no-store" });
    const inbox = (await r.json()) as { plan?: Plan; job?: unknown; parts: Record<string, number> };
    if (!inbox.plan || inbox.job || book !== b) return;
    const total = inbox.plan.files.reduce((n, f) => n + Math.max(1, Math.ceil(f.size / CHUNK)), 0);
    const have = Object.keys(inbox.parts).length;
    $("nd-status").textContent =
      `An upload stopped part-way: ${have} of ${total} pieces arrived (${inbox.plan.files.length} file${inbox.plan.files.length === 1 ? "" : "s"}). ` +
      "Choose the same files and press the button to carry on from there.";
  } catch {
    /* no inbox */
  }
}

export function initNarratorDialog(): void {
  // iPhone and iPad can't pick a folder; several files at once still works there.
  const ios = /iPad|iPhone/.test(deviceName());
  $("nd-folder-btn").hidden = ios || !("webkitdirectory" in HTMLInputElement.prototype);
  $("nd-drop").hidden = ios;
  for (const id of ["nd-files", "nd-folder"]) {
    const input = $<HTMLInputElement>(id);
    input.addEventListener("change", () => {
      const files = [...(input.files ?? [])].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
      input.value = "";
      void choose(files);
    });
  }
  const drop = $("nd-drop");
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    if (e.dataTransfer) void dropped(e.dataTransfer.items).then(choose);
  });
  $("nd-start").addEventListener("click", async () => {
    if (!book || !picked.length || uploading) return;
    if (book.narrator && !confirm(`Replace the narrator audio of "${book.title}"? The new audiobook takes its place when ${PROCESSOR} is done.`)) return;
    // Lock first, before anything awaits, so a second press (or a double tap) finds it taken.
    const b = book;
    const files = picked;
    uploading = b.id;
    startButton();
    const mode = (document.querySelector<HTMLInputElement>('input[name="nd-match"]:checked')?.value ?? "auto") as Match;
    const bar = $<HTMLProgressElement>("nd-progress");
    const status = $("nd-status");
    // Only while the box still shows this book (it can be closed and opened on another).
    const here = () => book === b;
    bar.value = 0;
    bar.hidden = false;
    status.textContent = "Uploading… Keep this page open.";
    try {
      await uploadAudiobook(b.id, files, mode, (done, total) => {
        if (!here()) return;
        bar.value = done / total;
        status.textContent = `Uploading… ${Math.round((done / total) * 100)}% (${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB). Keep this page open.`;
      });
      b.narratorJob = { state: "queued" };
      uploading = null;
      if (here()) {
        // Sent: the same files (or a second pick of them made mid-upload) can't be sent again.
        picked = [];
        $("nd-list").innerHTML = "";
        status.textContent = `Uploaded. ${cap(PROCESSOR)} will make the narrator clips; My books shows how it is going. A long audiobook takes a few hours.`;
        render();
      } else {
        // The box is on another book that was waiting for this upload: it can go now.
        if (status.textContent?.startsWith("Another audiobook")) status.textContent = "";
        startButton();
      }
      onChange();
    } catch (e) {
      uploading = null;
      if (here()) status.textContent = `Upload stopped: ${(e as Error).message}. Press the button again to carry on from where it stopped.`;
      startButton();
    }
  });
  // After Fix words: the processing machine lines the same audiobook up with the book's text again (no upload).
  $("nd-redo").addEventListener("click", async () => {
    if (!book) return;
    const mode = (document.querySelector<HTMLInputElement>('input[name="nd-match"]:checked')?.value ?? "auto") as Match;
    const base = `/api/books/${encodeURIComponent(book.id)}/narrator-inbox`;
    const put = (name: string, body: object) =>
      fetch(`${base}/${name}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // Keep the uploaded audiobook in the inbox: the processing machine fetches it again if it needs the audio.
    const ok = (await put("job.json", { submitted: Date.now(), redo: true, mode })).ok && (await put("status.json", { state: "queued" })).ok;
    if (!ok) return alert("Could not reach the book server.");
    book.narratorJob = { state: "queued" };
    render();
    onChange();
  });
  $("nd-remove").addEventListener("click", async () => {
    if (!book || !confirm(`Remove the narrator audio from "${book.title}"? Taps go back to the computer voice.`)) return;
    const r = await fetch(`/api/books/${encodeURIComponent(book.id)}/narrator`, { method: "DELETE" });
    if (!r.ok) return alert(`Could not remove it: ${r.status}`);
    // The kept upload goes too.
    await fetch(`/api/books/${encodeURIComponent(book.id)}/narrator-inbox`, { method: "DELETE" });
    book.narratorJob = undefined;
    book.narrator = false;
    render();
    onChange();
  });
  // A failed job keeps its upload: queue it again for the processing machine.
  $("nd-retry").addEventListener("click", async () => {
    if (!book) return;
    const r = await fetch(`/api/books/${encodeURIComponent(book.id)}/narrator-inbox/status.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "queued" }),
    });
    if (!r.ok) return alert("Could not reach the book server.");
    book.narratorJob = { state: "queued" };
    render();
    onChange();
  });
  $("nd-cancel-job").addEventListener("click", async () => {
    if (!book) return;
    const failed = book.narratorJob?.state === "failed";
    if (!failed && !confirm(`Stop adding this audiobook? If ${PROCESSOR} is already working on it, it finishes the step it is on and then stops.`)) return;
    await fetch(`/api/books/${encodeURIComponent(book.id)}/narrator-inbox`, { method: "DELETE" });
    book.narratorJob = undefined;
    render();
    onChange();
  });
  $<HTMLDialogElement>("narrator-dialog").addEventListener("close", () => {
    if (uploading) $("nd-status").textContent += " (still uploading in the background)";
    clearTimeout(poll);
    // The library skips its own refresh while the box is open: bring it up to date now.
    if (jobBusy(book?.narratorJob)) onChange();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && $<HTMLDialogElement>("narrator-dialog").open) void checkJob();
  });
}
