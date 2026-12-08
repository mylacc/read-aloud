import { describe, expect, it } from "vitest";
import { SOUNDS } from "../src/lib/phonics";
import { buildPhonogramPack, encodeWavPcm16, PACK_RATE, processRecording, resampleMono } from "../src/lib/phonogramrecorder";

function sine(freq: number, durS: number, rate = PACK_RATE, amp = 0.5): Float32Array {
  const out = new Float32Array(Math.floor(rate * durS));
  for (let i = 0; i < out.length; i++) out[i] = Math.sin((2 * Math.PI * freq * i) / rate) * amp;
  return out;
}

describe("phonogramrecorder", () => {
  it("trims leading and trailing silence and normalizes loudness", () => {
    const pad = new Float32Array(Math.floor(PACK_RATE * 0.4));
    const tone = sine(440, 0.18, PACK_RATE, 0.2);
    const raw = new Float32Array(pad.length * 2 + tone.length);
    raw.set(tone, pad.length);
    const trimmed = processRecording(raw, PACK_RATE);
    expect(trimmed).not.toBeNull();
    const durMs = (trimmed!.length / PACK_RATE) * 1000;
    expect(durMs).toBeGreaterThan(140);
    expect(durMs).toBeLessThan(260);
    let peak = 0;
    for (let i = 0; i < trimmed!.length; i++) peak = Math.max(peak, Math.abs(trimmed![i]));
    expect(peak).toBeGreaterThan(0.65);
    expect(peak).toBeLessThanOrEqual(0.71);
  });

  it("returns null for near-silent recordings", () => {
    const quiet = new Float32Array(PACK_RATE);
    expect(processRecording(quiet, PACK_RATE)).toBeNull();
  });

  it("downsamples 48kHz audio to 22050Hz preserving duration", () => {
    const src = sine(300, 0.5, 48000, 0.4);
    const dst = resampleMono(src, 48000, PACK_RATE);
    expect(Math.abs(dst.length - Math.round(PACK_RATE * 0.5))).toBeLessThanOrEqual(2);
  });

  it("encodes valid RIFF/WAVE 16-bit mono PCM and builds mixed/recorded packs", () => {
    const clips: Record<string, Float32Array> = {};
    for (const s of SOUNDS) clips[s.id] = sine(350, 0.12);

    const mixed = buildPhonogramPack(clips, ["a", "b"]);
    expect(mixed.index.source).toBe("mixed");
    expect(mixed.index.standins).toEqual(["b", "a"]);
    expect(Object.keys(mixed.index.clips)).toHaveLength(SOUNDS.length);

    // Check WAV header
    const ascii = (a: number, b: number) => String.fromCharCode(...mixed.wav.slice(a, b));
    expect(ascii(0, 4)).toBe("RIFF");
    expect(ascii(8, 12)).toBe("WAVE");
    expect(ascii(12, 16)).toBe("fmt ");
    expect(ascii(36, 40)).toBe("data");
    const view = new DataView(mixed.wav.buffer);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(PACK_RATE);
    expect(view.getUint16(34, true)).toBe(16);

    const full = buildPhonogramPack(clips, []);
    expect(full.index.source).toBe("recorded");
    expect(full.index.standins).toBeUndefined();

    // Direct encode sanity
    const tiny = encodeWavPcm16(new Float32Array([0, 0.5, -0.5, 1]), PACK_RATE);
    expect(tiny.byteLength).toBe(44 + 8);
  });
});
