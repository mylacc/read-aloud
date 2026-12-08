/**
 * Client-side phonogram audio processing & WAV pack builder.
 *
 * Mirrors tools/phonics/clips.py so recordings captured right in the browser
 * (from a microphone or uploaded audio file) are trimmed, normalized, faded,
 * and packed into the exact same 22050 Hz mono 16-bit PCM sounds.wav +
 * index.json format the reader expects.
 */

import { SOUNDS } from "./phonics";
import type { PhonogramIndex } from "./phonograms";

export const PACK_RATE = 22050;
export const GAP_S = 0.08;
export const SOUND_IDS = SOUNDS.map((s) => s.id);

/** Mix an AudioBuffer down to mono Float32 samples at its native sample rate. */
export function mixToMono(buf: AudioBuffer): Float32Array {
  const len = buf.length;
  const ch = buf.numberOfChannels;
  if (ch === 1) return new Float32Array(buf.getChannelData(0));
  const out = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += data[i] / ch;
  }
  return out;
}

/** Resample mono Float32 samples to `toRate`, with simple box anti-aliasing when downsampling. */
export function resampleMono(samples: Float32Array, fromRate: number, toRate = PACK_RATE): Float32Array {
  if (!samples.length || fromRate === toRate) return new Float32Array(samples);
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio > 1) {
    // Downsample by averaging over the source window (prevents aliasing hiss).
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j];
      out[i] = sum / (end - start);
    }
  } else {
    // Upsample with linear interpolation.
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(samples.length - 1, i0 + 1);
      const frac = pos - i0;
      out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
    }
  }
  return out;
}

/** 10 ms RMS loudness envelope. */
function envelope(x: Float32Array, rate: number): Float32Array {
  const win = Math.max(1, Math.floor(rate * 0.01));
  const n = Math.floor(x.length / win);
  const env = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const base = i * win;
    for (let j = 0; j < win; j++) {
      const v = x[base + j];
      sum += v * v;
    }
    env[i] = Math.sqrt(sum / win);
  }
  return env;
}

function percentile(arr: Float32Array, p: number): number {
  if (!arr.length) return 0;
  const sorted = Float32Array.from(arr).sort();
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

/** Smooth cosine fade-in / fade-out so clips never click. */
export function fadeClip(x: Float32Array, rate = PACK_RATE, inS = 0.008, outS = 0.02): Float32Array {
  const out = new Float32Array(x);
  const a = Math.min(Math.floor(out.length / 2), Math.floor(rate * inS));
  const b = Math.min(Math.floor(out.length / 2), Math.floor(rate * outS));
  for (let i = 0; i < a; i++) out[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / a);
  for (let i = 0; i < b; i++) out[out.length - b + i] *= 0.5 + 0.5 * Math.cos((Math.PI * i) / b);
  return out;
}

/** Peak-normalize a clip to `peak` (default 0.7). */
export function normalizeClip(x: Float32Array, peak = 0.7): Float32Array {
  let top = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > top) top = a;
  }
  if (top <= 0) return new Float32Array(x);
  const gain = peak / top;
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i] * gain;
  return out;
}

/**
 * Trim silence around the spoken sound, cap length at `maxMs`, normalize loudness,
 * and apply gentle fades. Returns null if the recording is effectively silent.
 */
export function processRecording(samples: Float32Array, rate = PACK_RATE, maxMs = 650): Float32Array | null {
  const mono = rate === PACK_RATE ? samples : resampleMono(samples, rate, PACK_RATE);
  const env = envelope(mono, PACK_RATE);
  if (!env.length) return null;
  let maxEnv = 0;
  let peakIdx = 0;
  for (let i = 0; i < env.length; i++) {
    if (env[i] > maxEnv) {
      maxEnv = env[i];
      peakIdx = i;
    }
  }
  if (maxEnv < 0.005) return null;

  const p15 = percentile(env, 15);
  const level = Math.min(Math.max(0.04 * maxEnv, 3 * p15), 0.5 * maxEnv);
  const gap = 8; // 80 ms of quiet ends the sound
  let a = peakIdx;
  let b = peakIdx;
  let quiet = 0;
  for (let i = peakIdx; i >= 0; i--) {
    if (env[i] > level) {
      quiet = 0;
      a = i;
    } else {
      quiet++;
      if (quiet > gap) break;
    }
  }
  quiet = 0;
  for (let i = peakIdx; i < env.length; i++) {
    if (env[i] > level) {
      quiet = 0;
      b = i;
    } else {
      quiet++;
      if (quiet > gap) break;
    }
  }
  const edge = 0.08 * maxEnv;
  while (a < peakIdx && env[a] < edge) a++;
  while (b > peakIdx && env[b] < edge) b--;

  const win = Math.floor(PACK_RATE * 0.01);
  const start = Math.max(0, (a - 1) * win);
  const maxSamples = Math.floor((PACK_RATE * maxMs) / 1000);
  const end = Math.min(mono.length, (b + 2) * win, start + maxSamples);
  if (end - start < Math.floor(PACK_RATE * 0.03)) return null;

  return fadeClip(normalizeClip(mono.subarray(start, end)), PACK_RATE);
}

/** Extract every existing clip from a loaded pack's AudioBuffer, resampled to PACK_RATE. */
export function extractPackClips(buf: AudioBuffer, index: PhonogramIndex): Record<string, Float32Array> {
  const mono = resampleMono(mixToMono(buf), buf.sampleRate, PACK_RATE);
  const out: Record<string, Float32Array> = {};
  for (const [id, [startMs, lenMs]] of Object.entries(index.clips)) {
    const start = Math.max(0, Math.round((startMs * PACK_RATE) / 1000));
    const end = Math.min(mono.length, Math.round(((startMs + lenMs) * PACK_RATE) / 1000));
    if (end > start) out[id] = mono.slice(start, end);
  }
  return out;
}

/** Encode mono Float32 samples at `rate` as a standard 16-bit PCM RIFF/WAVE byte array. */
export function encodeWavPcm16(samples: Float32Array, rate = PACK_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Uint8Array(buf);
}

/**
 * Assemble all 47 sounds into a single sounds.wav + index.json pack.
 * `standins` lists sound ids that are still computer-generated stand-ins.
 */
export function buildPhonogramPack(
  clips: Record<string, Float32Array>,
  standins: string[],
  credit?: string,
): { wav: Uint8Array; index: PhonogramIndex; pcm: Float32Array } {
  const missing = SOUND_IDS.filter((id) => !clips[id] || clips[id].length < Math.floor(PACK_RATE * 0.03));
  if (missing.length) throw new Error(`Missing usable clips for: ${missing.join(", ")}`);

  const gapSamples = Math.floor(PACK_RATE * GAP_S);
  const prepared = SOUND_IDS.map((id) => fadeClip(normalizeClip(clips[id]), PACK_RATE));
  const totalLen = prepared.reduce((acc, c) => acc + c.length + gapSamples, 0);
  const pcm = new Float32Array(totalLen);
  const indexClips: Record<string, [number, number]> = {};
  let at = 0;
  SOUND_IDS.forEach((id, i) => {
    const c = prepared[i];
    pcm.set(c, at);
    indexClips[id] = [Math.round((at / PACK_RATE) * 1000), Math.round((c.length / PACK_RATE) * 1000)];
    at += c.length + gapSamples;
  });

  const standinSet = new Set(standins);
  const keptStandins = SOUND_IDS.filter((id) => standinSet.has(id));
  const source = keptStandins.length === 0 ? "recorded" : keptStandins.length === SOUND_IDS.length ? "synthetic" : "mixed";
  const index: PhonogramIndex = {
    version: 1,
    source,
    ...(source === "mixed" ? { standins: keptStandins } : {}),
    ...(credit ? { credit } : {}),
    file: "sounds.wav",
    clips: indexClips,
  };
  return { wav: encodeWavPcm16(pcm, PACK_RATE), index, pcm };
}
