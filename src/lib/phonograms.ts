/**
 * Plays the recorded phonogram sounds for sound-it-out hints ("mmm", "ă", "sh").
 *
 * A pack is one sounds.wav holding every clip and an index.json saying where
 * each starts (made by tools/phonics/clips.py). The reader uses a pack recorded
 * by a person when the book server has one (/api/phonograms/), and otherwise
 * the stand-in pack built into the app (./phonograms/).
 *
 * Clips are scheduled on the audio clock, so a run of sounds keeps its rhythm
 * however busy the page is; the highlight callbacks follow the same clock.
 */

import { cacheAsset, readCachedAsset } from "./offline";

export interface PhonogramIndex {
  version: number;
  /** "recorded" by a person, "synthetic" stand-ins, or "mixed": a person's recordings with stand-ins for the sounds they lack. */
  source: string;
  /** mixed packs: the sounds that are stand-ins. */
  standins?: string[];
  /** Whose recordings these are and their licence, when they aren't the family's own. */
  credit?: string;
  file: string;
  /** id -> [start ms, length ms] in the file. */
  clips: Record<string, [number, number]>;
}

/** One group of sounds played close together: a chunk, or a whole syllable. */
export interface SoundGroup {
  clips: string[];
  /** Called as the group starts to sound. */
  onStart?: () => void;
}

export interface PlayOptions {
  /** Quiet between groups, ms. */
  gapMs: number;
  /** Quiet between the clips inside one group, ms; negative overlaps them (a blend). */
  innerGapMs?: number;
  /** Fires once, when the last group has finished or the run was stopped. */
  onEnd?: (finished: boolean) => void;
}

/** When each group starts and the whole run ends, in ms from the start. Pure, for tests. */
export function schedule(groups: { clips: string[] }[], lengthMs: (clip: string) => number, gapMs: number, innerGapMs = 0): { starts: number[][]; end: number } {
  const starts: number[][] = [];
  let t = 0;
  let end = 0;
  groups.forEach((g, gi) => {
    if (gi) t = end + gapMs;
    const mine: number[] = [];
    g.clips.forEach((c, ci) => {
      if (ci) t = Math.max(mine[mine.length - 1] + 20, end + innerGapMs);
      mine.push(t);
      end = t + lengthMs(c);
    });
    starts.push(mine);
  });
  return { starts, end };
}

const PACKS = ["/api/phonograms/", "./phonograms/"];

export class PhonogramPlayer {
  private audio: AudioContext | null = null;
  private buffer: AudioBuffer | null = null;
  private running: { stop(): void } | null = null;

  private constructor(
    private readonly base: string,
    readonly index: PhonogramIndex,
  ) {}

  /** The best pack there is (falling back to the IndexedDB offline cache), or null when none can be fetched. */
  static async load(bases: string[] = PACKS): Promise<PhonogramPlayer | null> {
    for (const base of bases) {
      try {
        const r = await fetch(base + "index.json", { cache: "no-cache" });
        if (!r.ok) continue;
        const index = (await r.json()) as PhonogramIndex;
        if (index.version !== 1 || !index.file || typeof index.clips !== "object") continue;
        const p = new PhonogramPlayer(base, index);
        if (await p.fetchAudio()) return p;
      } catch {
        /* try the next pack */
      }
    }
    // Offline fallback: decode the pack cached in IndexedDB during the last online session.
    try {
      const [rawIndex, rawWav] = await Promise.all([
        readCachedAsset<string>("phonograms.index"),
        readCachedAsset<ArrayBuffer>("phonograms.wav"),
      ]);
      if (rawIndex && rawWav) {
        const index = JSON.parse(rawIndex) as PhonogramIndex;
        const p = new PhonogramPlayer("", index);
        const ac = p.context();
        if (ac) {
          p.buffer = await ac.decodeAudioData(rawWav.slice(0));
          return p;
        }
      }
    } catch {
      /* no cached audio */
    }
    return null;
  }

  /** Create a player directly from an in-memory AudioBuffer (for live previewing recordings). */
  static fromBuffer(buffer: AudioBuffer, index: PhonogramIndex, audio?: AudioContext): PhonogramPlayer {
    const p = new PhonogramPlayer("", index);
    p.buffer = buffer;
    if (audio) p.audio = audio;
    return p;
  }

  /** The decoded AudioBuffer of the loaded pack, if available. */
  get audioBuffer(): AudioBuffer | null {
    return this.buffer;
  }

  /** The sounds that are computer-made stand-ins: all of them in the built-in pack, none in a full recording. */
  get standins(): string[] {
    if (this.index.source === "recorded") return [];
    return this.index.source === "mixed" ? (this.index.standins ?? []) : Object.keys(this.index.clips);
  }

  has(clips: string[]): boolean {
    return !!this.buffer && clips.every((c) => this.index.clips[c]);
  }

  private context(): AudioContext | null {
    if (!this.audio) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AC) this.audio = new AC();
    }
    return this.audio;
  }

  private async fetchAudio(): Promise<boolean> {
    const ac = this.context();
    if (!ac) return false;
    // The file's address changes with its index, so a new pack is never played with an old pack's cached audio.
    const stamp = Object.values(this.index.clips).reduce((n, [start, len]) => (n * 31 + start + len) % 1e9, 7);
    const r = await fetch(`${this.base}${this.index.file}?v=${stamp}`);
    if (!r.ok) return false;
    const raw = await r.arrayBuffer();
    void cacheAsset("phonograms.index", JSON.stringify(this.index));
    void cacheAsset("phonograms.wav", raw.slice(0));
    this.buffer = await ac.decodeAudioData(raw);
    return true;
  }

  /** Call inside the tap handler: Safari only starts audio from a user gesture. */
  unlock(): void {
    const ac = this.context();
    if (ac && ac.state !== "running") void ac.resume().catch(() => {});
  }

  /**
   * Play groups of sounds in order. Returns false, having played nothing, when
   * a clip is missing or audio can't start, so the caller can say the word instead.
   */
  play(groups: SoundGroup[], opts: PlayOptions): boolean {
    this.stop();
    const ac = this.audio;
    const buf = this.buffer;
    const all = groups.flatMap((g) => g.clips);
    if (!ac || !buf || !all.length || !this.has(all)) return false;
    if (ac.state !== "running") void ac.resume().catch(() => {});
    const plan = schedule(groups, (c) => this.index.clips[c][1], opts.gapMs, opts.innerGapMs ?? 0);
    const t0 = ac.currentTime + 0.03;
    const sources: AudioBufferSourceNode[] = [];
    const timers: number[] = [];
    let over = false;
    const finish = (finished: boolean) => {
      if (over) return;
      over = true;
      timers.forEach((t) => clearTimeout(t));
      if (!finished)
        for (const s of sources) {
          try {
            s.stop();
          } catch {
            /* not started */
          }
        }
      if (this.running === handle) this.running = null;
      opts.onEnd?.(finished);
    };
    const handle = { stop: () => finish(false) };
    groups.forEach((g, gi) => {
      g.clips.forEach((c, ci) => {
        const [start, len] = this.index.clips[c];
        const src = ac.createBufferSource();
        src.buffer = buf;
        src.connect(ac.destination);
        src.start(t0 + plan.starts[gi][ci] / 1000, start / 1000, len / 1000);
        sources.push(src);
      });
      if (g.onStart) timers.push(window.setTimeout(() => !over && g.onStart!(), 30 + plan.starts[gi][0]));
    });
    timers.push(window.setTimeout(() => finish(true), 30 + plan.end + 40));
    this.running = handle;
    return true;
  }

  stop(): void {
    this.running?.stop();
  }
}
