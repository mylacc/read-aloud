/**
 * Adding an audiobook to a server book from the reader: picking the files, and a resumable
 * upload to the book's narrator inbox. The processing machine's narrator worker (tools/narrator/
 * worker.py) takes it from there and reports progress in the inbox's status.json.
 */
import type { NarratorJobStatus } from "./library";
import { PROCESSOR } from "./machines";

export const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|wav|flac|ogg|zip)$/i;
export const DRM_EXT = /\.(aax|aaxc|aa|m4p)$/i;
/** Upload chunk size: under the book server's 64 MB part limit, small enough to retry quickly over Wi-Fi. */
export const CHUNK = 16 * 1024 * 1024;

export type Match = "story" | "words" | "auto";

export interface Picked {
  file: Blob & { name: string; size: number };
  /** Path inside a chosen folder, or the file name. */
  path: string;
  /** Track number from the file's tags, when it has one. */
  track?: number;
}

/** "Chapter 2" before "Chapter 10". */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * The audiobook files of a selection, in reading order (track number, then natural
 * name order); hidden files, covers and cue sheets are left out. Throws on DRM files.
 */
export function selectAudio(picked: Picked[]): Picked[] {
  const drm = picked.find((p) => DRM_EXT.test(p.path));
  if (drm) throw new Error(`"${drm.path.split("/").pop()}" is an Audible (DRM-protected) file. Those can't be used; it needs a DRM-free MP3 or M4B.`);
  const audio = picked.filter((p) => {
    const name = p.path.split("/").pop() ?? "";
    return AUDIO_EXT.test(name) && !name.startsWith(".") && !p.path.includes("__MACOSX");
  });
  const tracked = audio.every((p) => p.track !== undefined) && new Set(audio.map((p) => p.track)).size === audio.length;
  return [...audio].sort((a, b) => (tracked ? a.track! - b.track! : 0) || naturalCompare(a.path, b.path));
}

/** The track number in an MP3's ID3v2 tag (TRCK "3" or "3/12"), if there is one. */
export async function id3Track(file: Blob): Promise<number | undefined> {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return undefined; // "ID3"
  const major = head[3];
  const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
  const tag = new Uint8Array(await file.slice(10, 10 + Math.min(size, 256 * 1024)).arrayBuffer());
  let i = 0;
  while (i + 10 <= tag.length) {
    const id = String.fromCharCode(...tag.subarray(i, i + 4));
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const len =
      major >= 4
        ? ((tag[i + 4] & 0x7f) << 21) | ((tag[i + 5] & 0x7f) << 14) | ((tag[i + 6] & 0x7f) << 7) | (tag[i + 7] & 0x7f)
        : (tag[i + 4] << 24) | (tag[i + 5] << 16) | (tag[i + 6] << 8) | tag[i + 7];
    if (id === "TRCK") {
      const text = new TextDecoder("latin1").decode(tag.subarray(i + 11, i + 10 + len)).replace(/\0/g, "");
      const n = parseInt(text, 10);
      return Number.isFinite(n) ? n : undefined;
    }
    i += 10 + len;
  }
  return undefined;
}

export interface Plan {
  files: { name: string; size: number }[];
  mode: Match;
}

export function planFor(files: Picked[], mode: Match): Plan {
  return { files: files.map((p) => ({ name: p.path.split("/").pop()!, size: p.file.size })), mode };
}

/** The same files as an earlier, unfinished upload: carry on from where it stopped. */
export function samePlan(a: Plan | undefined, b: Plan): boolean {
  return Boolean(a) && JSON.stringify(a!.files) === JSON.stringify(b.files) && a!.mode === b.mode;
}

/** Chunk j of file i, as the inbox names it. */
export const partName = (i: number, j: number) => `f${String(i).padStart(3, "0")}.part${String(j).padStart(4, "0")}`;

/** A book's narrator state in words, for the library. */
/** A job the processing machine is still to do or is doing. */
export const jobBusy = (job: NarratorJobStatus | undefined) => Boolean(job && job.state !== "failed" && job.state !== "done");

/**
 * The book the processing machine is working on while this one waits (it does one book at a time), or
 * undefined. A queued job behind a long book otherwise just says "waiting" for an hour or more.
 */
export function bookAhead(books: { id: string; title: string; job?: NarratorJobStatus }[], id: string): string | undefined {
  return books.find((b) => b.id !== id && jobBusy(b.job) && b.job!.state !== "queued")?.title;
}

const left = (job: NarratorJobStatus) => (job.minutesLeft ? ` (about ${job.minutesLeft} min left)` : "");

export function narratorLabel(narrator: boolean | undefined, job: NarratorJobStatus | undefined, ahead?: string): string {
  // "done": the processing machine finished; the upload is kept on the book server for a later Redo.
  if (job && job.state !== "done") {
    switch (job.state) {
      case "queued":
        return ahead ? `Narrator: waiting its turn (${PROCESSOR} is finishing “${ahead}” first)` : `Narrator: waiting for ${PROCESSOR}`;
      case "transcribing":
        return `Narrator: listening to the audiobook ${job.pct ?? 0}%` + left(job);
      case "failed":
        return `Narrator failed: ${job.reason ?? "unknown error"}`;
      default:
        return job.pct === undefined ? `Narrator: ${job.state}…` : `Narrator: ${job.state} ${job.pct}%` + left(job);
    }
  }
  return narrator ? "Narrator ready" : "";
}

/**
 * Upload the files to the book's narrator inbox, skipping chunks already there from an
 * earlier try, then submit the job. Retries each chunk a few times; a failure part-way
 * leaves what arrived, so pressing Upload again carries on.
 */
export async function uploadAudiobook(
  bookId: string,
  files: Picked[],
  mode: Match,
  onProgress: (done: number, total: number) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const base = `/api/books/${encodeURIComponent(bookId)}/narrator-inbox`;
  const plan = planFor(files, mode);
  const inbox = (await (await fetchImpl(base, { cache: "no-store" })).json()) as { plan?: Plan; job?: unknown; parts: Record<string, number> };
  let have = inbox.parts ?? {};
  if (!samePlan(inbox.plan, plan) || inbox.job) {
    await fetchImpl(base, { method: "DELETE" });
    have = {};
    await put(`${base}/plan.json`, "application/json", JSON.stringify(plan));
  }
  const total = files.reduce((n, p) => n + p.file.size, 0);
  let done = 0;
  for (const [i, p] of files.entries()) {
    const parts = Math.max(1, Math.ceil(p.file.size / CHUNK));
    for (let j = 0; j < parts; j++) {
      const chunk = p.file.slice(j * CHUNK, Math.min(p.file.size, (j + 1) * CHUNK));
      if (have[partName(i, j)] !== chunk.size) await put(`${base}/${partName(i, j)}`, "application/octet-stream", chunk);
      done += chunk.size;
      onProgress(done, total);
    }
  }
  await put(`${base}/job.json`, "application/json", JSON.stringify({ submitted: Date.now() }));

  async function put(url: string, type: string, body: BodyInit): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let r: Response | null = null;
      try {
        r = await fetchImpl(url, { method: "PUT", headers: { "Content-Type": type }, body });
      } catch (e) {
        if (attempt >= 3) throw e; // the network dropped: try again
      }
      if (r?.ok) return;
      // A refusal (4xx) won't change on a retry.
      if (r && (r.status < 500 || attempt >= 3)) throw new Error(`Book server: ${r.status} ${r.statusText}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}
