/**
 * Plays narrator clips (see narrator.ts) with Web Audio: each pack file is
 * fetched whole and decoded once, then clips are slices of it. The book
 * server has no HTTP Range support, which is why packs are many small files.
 */
import { emptyOverrides, type Clip, type ContextIndex, type NarratorIndex, type NarratorOverrides } from "./narrator";

/** How many decoded pack files to keep (each ~30–45 s of audio, a few MB decoded). */
const KEEP_FILES = 16;
/** A tap waits this long for its clip to arrive before the computer voice says the word instead. */
export const LOAD_PATIENCE_MS = 1200;
/** Fade-in at the start of every clip (raised cosine). */
const FADE_IN_S = 0.015;
/**
 * A tapped word's ending fades out instead of stopping dead: full volume
 * through the word, then a raised-cosine fade that runs this far past the clip's cut,
 * through the audio that follows, but never past the next word's start.
 */
export const TAIL_MS = 100;
/** The pipeline pads a clip's end this far past the aligned word (CTX_PAD_AFTER); the fade starts at the word's end. */
const END_PAD_MS = 30;

/** A raised-cosine ramp for setValueCurveAtTime. */
function ramp(up: boolean): Float32Array {
  const n = 64;
  return Float32Array.from({ length: n }, (_, i) => {
    const v = 0.5 - 0.5 * Math.cos((Math.PI * i) / (n - 1));
    return up ? v : 1 - v;
  });
}

/**
 * Slow a clip down without lowering its pitch (WSOLA: overlap-add of short
 * windows, each nudged to line up with the waveform of the one before).
 */
export function timeStretch(input: Float32Array, sampleRate: number, speed: number): Float32Array {
  if (speed >= 0.999 || input.length < sampleRate * 0.05) return input;
  const n = Math.round(sampleRate * 0.03); // window
  const hop = n >> 1; // output hop
  const seek = Math.round(sampleRate * 0.008);
  const outLen = Math.ceil(input.length / speed) + n;
  const out = new Float32Array(outLen);
  const norm = new Float32Array(outLen);
  const win = new Float32Array(n);
  for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  let prevIn = 0;
  for (let o = 0; o + n < outLen; o += hop) {
    const ideal = Math.round(o * speed);
    if (ideal + n >= input.length) break;
    let best = ideal;
    if (o > 0) {
      // Line up with how the previous window would have carried on.
      const natural = prevIn + hop;
      let bestCorr = -Infinity;
      for (let d = -seek; d <= seek; d++) {
        const c = ideal + d;
        if (c < 0 || c + n >= input.length) continue;
        let corr = 0;
        for (let i = 0; i < hop; i += 2) corr += input[c + i] * (input[natural + i] ?? 0);
        if (corr > bestCorr) {
          bestCorr = corr;
          best = c;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      out[o + i] += input[best + i] * win[i];
      norm[o + i] += win[i];
    }
    prevIn = best;
  }
  let end = outLen;
  while (end > 0 && norm[end - 1] === 0) end--;
  for (let i = 0; i < end; i++) if (norm[i] > 1e-3) out[i] /= norm[i];
  return out.subarray(0, end);
}

export class NarratorPlayer {
  readonly base: string;
  index: NarratorIndex;
  overrides: NarratorOverrides = emptyOverrides();
  private ctxIndex: Promise<ContextIndex | null> | null = null;
  private audio: AudioContext | null = null;
  private buffers = new Map<number, Promise<AudioBuffer>>();
  private playing: { stop(): void } | null = null;

  private constructor(base: string, index: NarratorIndex) {
    this.base = base;
    this.index = index;
  }

  /** The narrator pack of a server book, or null when it has none. */
  static async load(bookId: string): Promise<NarratorPlayer | null> {
    const base = `/api/books/${encodeURIComponent(bookId)}/narrator/`;
    try {
      const r = await fetch(base + "index.json", { cache: "no-cache" });
      if (!r.ok) return null;
      const index = (await r.json()) as NarratorIndex;
      if (index.version !== 1 || !Array.isArray(index.files)) return null;
      const p = new NarratorPlayer(base, index);
      try {
        const o = await fetch(base + "overrides.json", { cache: "no-cache" });
        if (o.ok) p.overrides = { ...emptyOverrides(), ...(await o.json()) };
      } catch {
        /* none yet */
      }
      return p;
    } catch {
      return null;
    }
  }

  get hasWords(): boolean {
    return Boolean(this.index.words && Object.keys(this.index.words).length);
  }

  get hasContext(): boolean {
    return Boolean(this.index.context);
  }

  context(): Promise<ContextIndex | null> {
    if (!this.index.context) return Promise.resolve(null);
    this.ctxIndex ??= fetch(this.base + this.index.context)
      .then((r) => (r.ok ? (r.json() as Promise<ContextIndex>) : null))
      .catch(() => null);
    return this.ctxIndex;
  }

  /**
   * Call from inside the tap handler: Safari only lets audio start after a
   * user gesture, and the AudioContext stays usable once resumed in one.
   */
  unlock(): void {
    if (!this.audio) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      this.audio = new AC();
    }
    if (this.audio.state !== "running") void this.audio.resume().catch(() => {});
  }

  /** Start downloading and decoding pack files ahead of a tap. */
  prefetch(files: Iterable<number>): void {
    for (const f of files) void this.buffer(f).catch(() => {});
  }

  private buffer(file: number): Promise<AudioBuffer> {
    const have = this.buffers.get(file);
    if (have) {
      // Most recently used goes to the back.
      this.buffers.delete(file);
      this.buffers.set(file, have);
      return have;
    }
    const name = this.index.files[file];
    if (!name) return Promise.reject(new Error("no such pack file"));
    this.unlockSilently();
    const p = fetch(this.base + name)
      .then((r) => {
        if (!r.ok) throw new Error(`${r.status}`);
        return r.arrayBuffer();
      })
      .then((data) => this.audio!.decodeAudioData(data));
    p.catch(() => this.buffers.delete(file));
    this.buffers.set(file, p);
    while (this.buffers.size > KEEP_FILES) this.buffers.delete(this.buffers.keys().next().value!);
    return p;
  }

  /** decodeAudioData needs a context, which can be made (suspended) before any gesture. */
  private unlockSilently(): void {
    if (this.audio) return;
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AC) this.audio = new AC();
  }

  /**
   * Play a clip. Resolves true once it has started, false if it could not be
   * loaded in time (the caller then uses the computer voice). onEnd fires when it finishes.
   */
  async play(clip: Clip, opts: { speed?: number; onEnd?: () => void; limitMs?: number } = {}): Promise<boolean> {
    const [file, startMs, lenMs] = clip;
    const end = startMs + lenMs;
    // Let the ending fade through what follows, stopping short of the next word.
    const tailEnd = Math.max(end, Math.min(end + TAIL_MS, opts.limitMs ?? Infinity));
    return this.playSpan([file, startMs], [file, tailEnd], { ...opts, fadeFromMs: end - END_PAD_MS });
  }

  /**
   * Play from one point to another, in the same pack file or running on into the
   * next one (a sentence can cross the ~45 s file boundary of in-context audio).
   */
  async playSpan(
    from: [number, number],
    to: [number, number],
    opts: { speed?: number; onEnd?: () => void; fadeFromMs?: number } = {},
  ): Promise<boolean> {
    this.stop();
    if (to[0] !== from[0] && to[0] !== from[0] + 1) return false;
    let bufs: AudioBuffer[];
    try {
      const timeout = new Promise<null>((r) => setTimeout(() => r(null), LOAD_PATIENCE_MS));
      const files = to[0] === from[0] ? [from[0]] : [from[0], to[0]];
      const got = await Promise.race([Promise.all(files.map((f) => this.buffer(f))), timeout]);
      if (!got) return false;
      bufs = got;
    } catch {
      return false;
    }
    const ac = this.audio;
    if (!ac) return false;
    if (ac.state !== "running") await ac.resume().catch(() => {});
    const sr = bufs[0].sampleRate;
    const at = (buf: AudioBuffer, ms: number) => Math.max(0, Math.min(buf.length, Math.round((ms / 1000) * sr)));
    const first = bufs[0].getChannelData(0);
    let samples: Float32Array;
    if (bufs.length === 1) samples = first.subarray(at(bufs[0], from[1]), at(bufs[0], to[1]));
    else {
      const a = first.subarray(at(bufs[0], from[1]));
      const b = bufs[1].getChannelData(0).subarray(0, at(bufs[1], to[1]));
      samples = new Float32Array(a.length + b.length);
      samples.set(a);
      samples.set(b, a.length);
    }
    if (samples.length < sr * 0.03) return false;
    if (opts.speed && opts.speed < 1) samples = timeStretch(samples, sr, opts.speed);
    const slice = ac.createBuffer(1, samples.length, sr);
    slice.copyToChannel(Float32Array.from(samples), 0);
    const src = ac.createBufferSource();
    src.buffer = slice;
    const gain = ac.createGain();
    const t = ac.currentTime + 0.01;
    const dur = slice.duration;
    const stretch = opts.speed && opts.speed < 1 ? 1 / opts.speed : 1;
    // Fade out from the word's end (same file only), or over the last bit of a span.
    const fadeAt = opts.fadeFromMs !== undefined && from[0] === to[0] ? ((opts.fadeFromMs - from[1]) / 1000) * stretch : dur - 0.02;
    const fadeStart = Math.min(Math.max(FADE_IN_S, fadeAt), dur - 0.01);
    gain.gain.setValueCurveAtTime(ramp(true), t, FADE_IN_S);
    gain.gain.setValueCurveAtTime(ramp(false), t + fadeStart, dur - fadeStart);
    src.connect(gain).connect(ac.destination);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (this.playing === handle) this.playing = null;
      opts.onEnd?.();
    };
    const handle = {
      stop: () => {
        try {
          src.stop();
        } catch {
          /* not started */
        }
        finish();
      },
    };
    src.onended = finish;
    src.start(t);
    this.playing = handle;
    return true;
  }

  stop(): void {
    this.playing?.stop();
    this.playing = null;
  }

  /** Save a grown-up's corrections next to the pack. */
  async saveOverrides(): Promise<void> {
    const r = await fetch(this.base + "overrides.json", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.overrides),
    });
    if (!r.ok) throw new Error(`Book server: ${r.status} ${r.statusText}`);
  }
}
