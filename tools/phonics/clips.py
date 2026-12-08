#!/usr/bin/env python3
"""Phonogram sound clips for the reader's sound-it-out hints.

The reader plays one short clip per sound ("mmm", "ă", "sh"); the list of sounds
is SOUNDS below, the same ids as SOUNDS in src/lib/phonics.ts. A set of clips is
a pack: one sounds.wav holding every clip, and an index.json saying where each
one starts.

  clips.py script               print the list to read aloud when recording
  clips.py split <recording>    cut one recording of that list into a pack
  clips.py files <folder>       make a pack from one audio file per sound
  clips.py synth                make the stand-in pack (Piper neural voice, or --engine apple on macOS)

`split` is the real thing: a person (ideally whoever teaches the reader) says
each sound once, in the order `script` prints, leaving a second of quiet between
sounds. Any audio file ffmpeg can read will do (a phone voice memo is fine). The
pack goes to the book server's data folder (phonograms/, next to books/), where
the reader finds it ahead of the built-in stand-ins; pass --out for elsewhere.

`files` is for sounds that already exist as separate files, such as an openly
licensed set: name each file after the sound's id (b.wav, sh.mp3, ks.wav: see
`script --ids`) and every sound without a file is filled in from the stand-in
pack, so a set that covers only some sounds can still be used. The pack's index
lists which sounds are fill-ins, and --credit records whose recordings they are.
--first is for files that say the sound, pause, and then an example word.

`synth` makes public/phonograms, the stand-in pack built into the app: by default
it uses Piper TTS (`en_US-lessac-high`, MIT license) from exact IPA so it sounds
natural and reproduces on macOS or Linux (`uv run --with piper-tts --with numpy
python tools/phonics/clips.py synth`). Pass `--engine apple` for the legacy macOS
AVSpeechSynthesizer voice (needs Command Line Tools and ffmpeg).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from localenv import REPO, setting  # noqa: E402

RATE = 22050
GAP_S = 0.08  # quiet between clips in sounds.wav

# id, how to say it when recording, a word that has it, IPA for the stand-in voice,
# and for the stand-in how to voice it: "hold" (stretch the sound), a number (say it
# with "uh" after and keep this many ms from where it starts), or "" (as it is).
SOUNDS = [
    ("b", "b", "bat", "bə", 120), ("d", "d", "dog", "də", 120), ("f", "fff", "fan", "f", "hold"), ("g", "g", "go", "ɡə", 120),
    ("h", "h", "hat", "hə", 110), ("j", "j", "jam", "dʒə", 160), ("k", "k", "kit", "kə", 110), ("l", "lll", "leg", "l", "hold"),
    ("m", "mmm", "man", "m", "hold"), ("n", "nnn", "net", "n", "hold"), ("p", "p", "pig", "pə", 100), ("r", "rrr", "red", "ɹ", "hold"),
    ("s", "sss", "sun", "s", "hold"), ("t", "t", "top", "tə", 100), ("v", "vvv", "van", "v", "hold"), ("w", "w", "wet", "wə", 150),
    ("y", "y", "yes", "jə", 150), ("z", "zzz", "zip", "z", "hold"), ("ch", "ch", "chin", "tʃə", 150), ("sh", "shh", "ship", "ʃ", "hold"),
    ("th", "th (soft)", "thin", "θ", "hold"), ("dh", "th (buzzing)", "this", "ð", "hold"), ("zh", "zh", "treasure", "ʒ", "hold"),
    ("ng", "ng", "ring", "ŋ", "hold"), ("ks", "ks", "box", "ks", ""), ("kw", "kw", "queen", "kwə", 180),
    ("a", "ă", "cat", "æ", ""), ("e", "ĕ", "bed", "ɛ", ""), ("i", "ĭ", "sit", "ɪ", ""), ("o", "ŏ", "hot", "ɑ", ""), ("u", "ŭ", "cup", "ʌ", ""),
    ("ay", "ā", "cake", "eɪ", ""), ("ee", "ē", "tree", "iː", ""), ("ie", "ī", "bike", "aɪ", ""), ("oe", "ō", "home", "oʊ", ""),
    ("yoo", "ū (you)", "cute", "juː", ""), ("oo", "oo", "moon", "uː", ""), ("uu", "oo (short)", "book", "ʊ", ""), ("aw", "aw", "saw", "ɔː", ""),
    ("ow", "ow", "cow", "aʊ", ""), ("oy", "oy", "boy", "ɔɪ", ""), ("uh", "uh (schwa)", "about", "ə", ""), ("er", "er", "her", "ɝː", ""),
    ("ar", "ar", "car", "ɑɹ", ""), ("or", "or", "corn", "ɔɹ", ""), ("air", "air", "hair", "ɛɹ", ""), ("ear", "ear", "hear", "ɪɹ", ""),
]
IDS = [s[0] for s in SOUNDS]


def decode(path: Path, clean: bool = False) -> np.ndarray:
    """Any audio file as mono float samples at RATE. `clean` takes out rumble and steady hiss or hum first."""
    filters = ["-af", "highpass=f=70,afftdn=nr=24:nf=-40:tn=1"] if clean else []
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), *filters, "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"],
        check=True,
        capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def envelope(x: np.ndarray, win_s: float = 0.01) -> np.ndarray:
    """Loudness (RMS) every win_s seconds."""
    win = int(RATE * win_s)
    n = len(x) // win
    return np.sqrt((x[: n * win].reshape(n, win) ** 2).mean(axis=1)) if n else np.zeros(0)


def fade(x: np.ndarray, in_s: float = 0.008, out_s: float = 0.02) -> np.ndarray:
    x = x.copy()
    a, b = min(len(x) // 2, int(RATE * in_s)), min(len(x) // 2, int(RATE * out_s))
    if a:
        x[:a] *= 0.5 - 0.5 * np.cos(np.pi * np.arange(a) / a)
    if b:
        x[-b:] *= 0.5 + 0.5 * np.cos(np.pi * np.arange(b) / b)
    return x


def loud(x: np.ndarray, peak: float = 0.7) -> np.ndarray:
    top = float(np.abs(x).max()) if len(x) else 0.0
    return x * (peak / top) if top > 0 else x


def trim(x: np.ndarray, floor: float = 0.04) -> np.ndarray:
    """Keep the one sound in a clip: the stretch around its loudest moment that stands clear of the quiet.

    Quiet is whatever is under `floor` of the loudest moment or close to the recording's own
    background, so a clip with a second of room noise either side still comes out as just the sound.
    """
    env = envelope(x)
    if not len(env) or env.max() <= 0:
        return x[:0]
    level = max(floor * float(env.max()), 3 * float(np.percentile(env, 15)))
    on = env > min(level, 0.5 * float(env.max()))
    peak = int(env.argmax())
    gap = 8  # 80 ms of quiet ends the sound (the hush inside "ks" or "ch" is shorter)
    a = b = peak
    quiet = 0
    for i in range(peak, -1, -1):
        quiet = 0 if on[i] else quiet + 1
        if on[i]:
            a = i
        if quiet > gap:
            break
    quiet = 0
    for i in range(peak, len(on)):
        quiet = 0 if on[i] else quiet + 1
        if on[i]:
            b = i
        if quiet > gap:
            break
    # A breath before the sound, or its last trace after, is not part of it.
    edge = 0.08 * float(env.max())
    while a < peak and env[a] < edge:
        a += 1
    while b > peak and env[b] < edge:
        b -= 1
    win = int(RATE * 0.01)
    return x[max(0, (a - 1) * win) : (b + 2) * win]


def write_pack(clips: dict[str, np.ndarray], out: Path, source: str, extra: dict | None = None) -> None:
    missing = [i for i in IDS if i not in clips or len(clips[i]) < RATE * 0.03]
    if missing:
        raise SystemExit(f"No usable clip for: {', '.join(missing)}")
    gap = np.zeros(int(RATE * GAP_S), dtype=np.float32)
    parts: list[np.ndarray] = []
    index: dict[str, list[int]] = {}
    at = 0
    for i in IDS:
        clip = fade(loud(clips[i]))
        index[i] = [round(at / RATE * 1000), round(len(clip) / RATE * 1000)]
        parts += [clip, gap]
        at += len(clip) + len(gap)
    out.mkdir(parents=True, exist_ok=True)
    pcm = (np.clip(np.concatenate(parts), -1, 1) * 32767).astype("<i2")
    with wave.open(str(out / "sounds.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())
    (out / "index.json").write_text(json.dumps({"version": 1, "source": source, **(extra or {}), "file": "sounds.wav", "clips": index}, indent=1) + "\n")
    size = (out / "sounds.wav").stat().st_size / 1024
    print(f"{len(index)} sounds → {out} (sounds.wav {size:.0f} KB, {at / RATE:.0f} s)")


def cmd_script(args: argparse.Namespace) -> None:
    if args.ids:
        for i, say, word, _, _ in SOUNDS:
            print(f"{i:4s} {say:14s} as in {word}")
        return
    print(f"Say each of these {len(SOUNDS)} sounds once, in this order, with a second of quiet between them.")
    print("Say the sound, not the letter's name, and keep stops short: \"b\", not \"buh\".\n")
    for n, (_, say, word, _, _) in enumerate(SOUNDS, 1):
        print(f"{n:2d}. {say:14s} as in {word}")


def find_sounds(x: np.ndarray, min_gap_s: float, floor: float) -> list[tuple[int, int]]:
    """Stretches of sound separated by at least min_gap_s of quiet, as sample ranges."""
    env = envelope(x)
    if not len(env):
        return []
    # Quiet is judged against the room's own hum, loudness against the loudest sound.
    noise = float(np.percentile(env, 10))
    level = max(noise * 3, floor * float(env.max()))
    on = env > level
    win = int(RATE * 0.01)
    gap = int(min_gap_s / 0.01)
    spans: list[list[int]] = []
    for i in np.nonzero(on)[0]:
        if spans and i - spans[-1][1] <= gap:
            spans[-1][1] = int(i)
        else:
            spans.append([int(i), int(i)])
    # A click or a breath is shorter than any spoken sound.
    return [(max(0, a - 2) * win, (b + 3) * win) for a, b in spans if b - a >= 3]


def first_sound(x: np.ndarray, gap_s: float = 0.3) -> np.ndarray:
    """The first sound in a recording that goes on to say more after a pause ("b ... bell")."""
    # The sound can be far quieter than the word after it (a soft "th", the puff of a "p"), so quiet is
    # judged from the recording's own background alone.
    env = envelope(x)
    if not len(env):
        return x
    level = max(4 * float(np.percentile(env, 10)), 0.004)
    on = np.nonzero(env > level)[0]
    if not len(on):
        return x
    gap = int(gap_s / 0.01)
    end = on[0]
    for i in on[1:]:
        if i - end > gap:
            break
        end = i
    win = int(RATE * 0.01)
    return x[max(0, int(on[0]) - 3) * win : (int(end) + 4) * win]


def default_out() -> Path:
    share = setting("EBOOKS_SHARE_DIR")
    if not share:
        raise SystemExit("Set EBOOKS_SHARE_DIR in .env.local, or pass --out <folder>.")
    return Path(share) / "data" / "phonograms"


def cmd_split(args: argparse.Namespace) -> None:
    x = decode(Path(args.recording))
    spans = find_sounds(x, args.gap, args.floor)
    if len(spans) != len(SOUNDS):
        print(f"Found {len(spans)} sounds in the recording, but the list has {len(SOUNDS)}. Nothing was written.")
        print("Where each sound starts (seconds), to see which was missed or split in two:")
        for n, (a, b) in enumerate(spans, 1):
            name = SOUNDS[n - 1][1] if n <= len(SOUNDS) else "?"
            print(f"  {n:2d}. {a / RATE:6.1f}–{b / RATE:5.1f}  expected {name}")
        print("Try --gap (seconds of quiet between sounds, now %.2f) or --floor (now %.2f)." % (args.gap, args.floor))
        raise SystemExit(1)
    out = Path(args.out) if args.out else default_out()
    write_pack({i: x[a:b] for i, (a, b) in zip(IDS, spans)}, out, "recorded")


def read_pack(folder: Path) -> tuple[dict[str, np.ndarray], dict]:
    """The clips of an existing pack by sound id, and its index."""
    index = json.loads((folder / "index.json").read_text())
    x = decode(folder / index["file"])
    return {i: x[int(a * RATE / 1000) : int((a + n) * RATE / 1000)] for i, (a, n) in index["clips"].items()}, index


def cmd_files(args: argparse.Namespace) -> None:
    folder = Path(args.folder)
    found = {f.stem: f for f in sorted(folder.iterdir()) if f.is_file() and f.stem in IDS and not f.name.startswith(".")}
    if not found:
        raise SystemExit(f"No file in {folder} is named after a sound id (run `clips.py script --ids` for the ids).")
    # A held sound (mmm, sss) says all it has to in half a second; longer only slows a word's sounds down.
    longest = int(RATE * args.max_ms / 1000)
    def one(f: Path) -> np.ndarray:
        x = decode(f, clean=args.clean)
        return trim(first_sound(x) if args.first else x)[:longest]

    clips = {i: one(f) for i, f in found.items()}
    missing = [i for i in IDS if i not in clips]
    standins: list[str] = []
    credits = [args.credit] if args.credit else []
    if missing:
        fill, index = read_pack(Path(args.fill) if args.fill else REPO / "public" / "phonograms")
        clips.update({i: fill[i] for i in missing})
        # A fill pack can itself be a mix: only what was a stand-in there is one here, and its credit carries over.
        source = index.get("source")
        was = [] if source == "recorded" else index.get("standins", []) if source == "mixed" else list(index["clips"])
        standins = [i for i in missing if i in was]
        if index.get("credit") and any(i not in was for i in missing):
            credits.append(index["credit"])
    extra: dict = {"standins": standins}
    if credits:
        extra["credit"] = "; ".join(credits)
    out = Path(args.out) if args.out else default_out()
    write_pack(clips, out, "mixed" if standins else "recorded", extra)
    print(f"{len(found)} sounds from files, {len(missing) - len(standins)} more kept from the fill pack" + (f"; stand-ins for {len(standins)}: {' '.join(standins)}" if standins else ""))


SYNTH_VOICE = "com.apple.voice.compact.en-US.Samantha"
PIPER_MODEL_NAME = "en_US-lessac-high"
PIPER_MODEL_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/high/en_US-lessac-high.onnx"
PIPER_CREDIT = "Piper TTS (en_US-lessac-high, MIT)"


def _low_freq_env(x: np.ndarray, win_s: float = 0.01) -> np.ndarray:
    """Rough low-frequency energy via an 11-sample moving average (~<1 kHz at 22050 Hz)."""
    kernel = np.ones(11, dtype=np.float32) / 11.0
    return envelope(np.convolve(x, kernel, mode="same"), win_s=win_s)


def _highpass(x: np.ndarray, cutoff_hz: float) -> np.ndarray:
    """Smooth 4th-order FFT high-pass filter to strip low-frequency voicing rumble."""
    if len(x) < 16:
        return x
    freqs = np.fft.rfftfreq(len(x), d=1.0 / RATE)
    gain = 1.0 / (1.0 + (cutoff_hz / np.maximum(freqs, 1.0)) ** 4)
    gain[0] = 0.0
    return np.fft.irfft(np.fft.rfft(x) * gain, n=len(x)).astype(np.float32)



def _frame_stats(x: np.ndarray) -> np.ndarray:
    """Per 10 ms: loudness (RMS), zero-crossing rate, share of energy under 600 Hz, spectral centre."""
    win = int(RATE * 0.01)
    fq = np.fft.rfftfreq(2 * win, 1 / RATE)
    rows = []
    for i in range(len(x) // win - 1):
        f = x[i * win : (i + 1) * win]
        sp = np.abs(np.fft.rfft(x[i * win : (i + 2) * win] * np.hanning(2 * win))) ** 2
        rows.append((float(np.sqrt((f**2).mean())), float(((f[:-1] * f[1:]) < 0).mean()),
                     float(sp[fq < 600].sum() / max(sp.sum(), 1e-12)), float((sp * fq).sum() / max(sp.sum(), 1e-12))))
    return np.array(rows) if rows else np.zeros((0, 4))


def _longest_run(mask: np.ndarray) -> tuple[int, int]:
    best, a = (0, 0), None
    for i, v in enumerate(list(mask) + [False]):
        if v and a is None:
            a = i
        if not v and a is not None:
            best = max(best, (a, i), key=lambda r: r[1] - r[0])
            a = None
    return best


def _hiss_run(x: np.ndarray, zcr_min: float) -> np.ndarray:
    """The longest stretch of unvoiced hiss in a word, judged against the hiss itself (a word-final f is ~2% of the vowel)."""
    st = _frame_stats(x)
    if not len(st):
        return x[:0]
    cand = (st[:, 1] >= zcr_min) & (st[:, 2] <= 0.2) & (st[:, 0] > 0.002 * st[:, 0].max())
    if not cand.any():
        return x[:0]
    a, b = _longest_run(cand & (st[:, 0] > 0.2 * st[cand, 0].max()))
    win = int(RATE * 0.01)
    return x[a * win : b * win]


def _shaped_noise(takes: list[np.ndarray], length_s: float, seed: int) -> np.ndarray:
    """Random noise with the average spectrum of Piper's own hiss takes.

    Piper's vocoder builds audio in 256-sample frames and repeats them in a held fricative, which
    puts an 86 Hz buzz under the hiss (a "robotic" f and th). Noise with the same tone has no frames
    to repeat: it keeps Piper's colour and loses the buzz. A slow 3-6 Hz wobble and a soft rise and
    fall make it breathe like a person holding the sound."""
    n = 2048
    power = np.zeros(n // 2 + 1)
    for r in takes:
        for i in range(0, len(r) - n, n // 4):
            power += np.abs(np.fft.rfft(r[i : i + n] * np.hanning(n))) ** 2
    mag = np.convolve(np.sqrt(power), np.ones(9) / 9, "same")
    total = int(RATE * length_s) + n
    shape = np.interp(np.fft.rfftfreq(total, 1 / RATE), np.fft.rfftfreq(n, 1 / RATE), mag)
    y = np.fft.irfft(np.fft.rfft(np.random.default_rng(seed).standard_normal(total)) * shape, n=total)
    y = y[n // 2 : n // 2 + int(RATE * length_s)]
    t = np.arange(len(y)) / RATE
    y = y * (1 + 0.10 * np.sin(2 * np.pi * 3.7 * t + 0.4) + 0.05 * np.sin(2 * np.pi * 6.1 * t))
    return _rise_fall(y.astype(np.float32), 0.04, 0.10)


def _rise_fall(x: np.ndarray, rise_s: float, fall_s: float) -> np.ndarray:
    e = np.ones(len(x))
    a, b = min(len(x) // 2, int(RATE * rise_s)), min(len(x) // 2, int(RATE * fall_s))
    if a:
        e[:a] = np.sin(np.linspace(0, np.pi / 2, a)) ** 2
    if b:
        e[-b:] = np.cos(np.linspace(0, np.pi / 2, b)) ** 2
    return (x * e).astype(np.float32)


def _download_piper_model(cache_dir: Path) -> Path:
    import urllib.request

    cache_dir.mkdir(parents=True, exist_ok=True)
    onnx = cache_dir / f"{PIPER_MODEL_NAME}.onnx"
    cfg = cache_dir / f"{PIPER_MODEL_NAME}.onnx.json"
    for dst, url in ((onnx, PIPER_MODEL_URL), (cfg, PIPER_MODEL_URL + ".json")):
        if not dst.is_file():
            print(f"Downloading {dst.name}…", flush=True)
            urllib.request.urlretrieve(url, dst)
    return onnx


def _synth_piper(model_path: Path | None) -> dict[str, np.ndarray]:
    try:
        from piper import PiperVoice, SynthesisConfig
    except ImportError as exc:
        raise SystemExit(
            "piper-tts is required for --engine piper.\n"
            "Run: uv run --with piper-tts --with numpy python tools/phonics/clips.py synth"
        ) from exc

    onnx = model_path if model_path else _download_piper_model(Path.home() / ".cache" / "read-aloud-piper")
    voice = PiperVoice.load(str(onnx))

    def synth_ipa(ipa: str, length_scale: float = 1.2, noise_scale: float = 0.35, noise_w: float = 0.0) -> np.ndarray:
        np.random.seed(42)
        cfg = SynthesisConfig(length_scale=length_scale, noise_scale=noise_scale, noise_w_scale=noise_w)
        ids = voice.phonemes_to_ids(list(ipa))
        return np.asarray(voice.phoneme_ids_to_audio(ids, cfg), dtype=np.float32)

    def cut_unvoiced_onset(ipa: str, min_ms: int, max_ms: int, ls: float = 1.05) -> np.ndarray:
        """Keep the unvoiced stop burst/aspiration before voicing starts (no trailing 'uh')."""
        x = trim(synth_ipa(ipa, ls), floor=0.03)
        lf = _low_freq_env(x)
        if not len(lf):
            return x[: int(RATE * max_ms / 1000)]
        p = int(lf.argmax())
        i = p
        while i > 0 and lf[i] > 0.10 * float(lf[p]):
            i -= 1
        end_s = max(min_ms / 1000, min(max_ms / 1000, (i + 1) * 0.01))
        return x[: int(RATE * end_s)]

    def cut_final_stop(carrier: str, hp_hz: float, max_ms: int = 115, ls: float = 1.2) -> np.ndarray:
        """Extract a crisp unvoiced final stop release ('p', 'k') after preceding vowel voicing stops."""
        x = synth_ipa(carrier, length_scale=ls)
        lf = _low_freq_env(x)
        win = int(RATE * 0.01)
        p = int(lf.argmax())
        i = p
        while i < len(lf) and lf[i] > 0.04 * float(lf[p]):
            i += 1
        return trim(_highpass(x[i * win :], hp_hz), floor=0.04)[: int(RATE * max_ms / 1000)]

    def zcr_fricative(carrier: str, zcr_min: float, max_ms: int = 300, min_ms: int = 180, ls: float = 2.0, ns: float = 0.6) -> np.ndarray:
        """Extract the natural, unlooped high-ZCR unvoiced fricative span (retrying if VITS noise shrinks it)."""
        best_seg = np.zeros(0, dtype=np.float32)
        for _ in range(6):
            x = synth_ipa(carrier, length_scale=ls, noise_scale=ns)
            win = int(RATE * 0.01)
            n = len(x) // win
            best_a = best_b = 0
            cur_a = -1
            miss = 0
            for i in range(n):
                frame = x[i * win : (i + 1) * win]
                rms = float(np.sqrt((frame**2).mean()))
                zcr = float(((frame[:-1] * frame[1:]) < 0).mean())
                if rms > 0.0025 and zcr >= zcr_min:
                    if cur_a < 0:
                        cur_a = i
                    miss = 0
                    if (i + 1 - cur_a) > (best_b - best_a):
                        best_a, best_b = cur_a, i + 1
                elif cur_a >= 0 and miss < 1 and rms > 0.002 and zcr >= zcr_min - 0.04:
                    miss += 1
                else:
                    cur_a = -1
                    miss = 0
            a = min(best_b - 2, best_a + 1)
            b = max(a + 4, best_b - 1)
            seg = x[a * win : b * win][: int(RATE * max_ms / 1000)]
            if len(seg) > len(best_seg):
                best_seg = seg
            if len(best_seg) >= int(RATE * min_ms / 1000):
                break
        return best_seg

    def cut_voiced_tail(carrier: str, past_peak_ms: int = 140, drop_end_ms: int = 0, max_s: float = 0.25, thresh: float = 0.14, ls: float = 1.45) -> np.ndarray:
        """Synthesize carrier + lengthened voiced continuant; keep pure steady-state consonant (dropping any release vowel)."""
        x = synth_ipa(carrier, length_scale=ls)
        env = envelope(x)
        win = int(RATE * 0.01)
        half = max(5, len(env) // 2 + 5)
        p = int(env[:half].argmax())
        start_min = min(len(env) - 6, p + int(past_peak_ms / 10))
        tail = env[start_min:]
        if not len(tail) or float(tail.max()) <= 0:
            return x[start_min * win :]
        active = np.where(tail > thresh * float(tail.max()))[0]
        if len(active):
            end_i = start_min + int(active[-1]) + 1
            if drop_end_ms > 0:
                end_i = max(start_min + 14, end_i - int(drop_end_ms / 10))
                start_i = start_min
            else:
                start_i = max(start_min + int(active[0]), end_i - int(max_s * 100))
            end_i = min(end_i, start_i + int(max_s * 100))
        else:
            start_i = start_min
            end_i = min(len(env), start_min + int(max_s * 100))
        return x[start_i * win : end_i * win]

    def synth_pure_h() -> np.ndarray:
        """Warm, natural breathing-out 'h' exhale before voicing starts in slowed 'hˈɑː'."""
        best_seg = np.zeros(0, dtype=np.float32)
        for _ in range(6):
            x = synth_ipa("hˈɑː", length_scale=4.5, noise_scale=0.90)
            lf = _low_freq_env(x)
            env = envelope(x)
            win = int(RATE * 0.01)
            p = int(lf.argmax())
            i = p
            while i > 0 and lf[i] > 0.02 * float(lf[p]):
                i -= 1
            a = i
            while a > 0 and env[a - 1] > 0.002:
                a -= 1
            seg = x[a * win : i * win]
            if len(seg) > int(RATE * 0.18):
                seg = seg[-int(RATE * 0.18) :]
            if len(seg) > len(best_seg):
                best_seg = seg
            if len(best_seg) >= int(RATE * 0.14):
                break
        return fade(best_seg, in_s=0.015, out_s=0.05)

    def cut_final_g() -> np.ndarray:
        """Crisp hard voiced 'g' release after vowel closure in 'ˈɪɡ'."""
        x = synth_ipa("ˈɪɡ", length_scale=1.35, noise_scale=0.45)
        env = envelope(x)
        win = int(RATE * 0.01)
        p = int(env[: len(env) // 2 + 4].argmax())
        post = env[p:]
        dip = p + int(post[: min(len(post), 25)].argmin())
        return trim(x[dip * win :], floor=0.05)[: int(RATE * 0.16)]

    def smooth_fricative(carriers: list[str], zcr_min: float, length_s: float, seed: int) -> np.ndarray:
        """A held fricative (f, th) as noise shaped like Piper's hiss in real words (see _shaped_noise)."""
        takes = []
        for _ in range(12):
            for c in carriers:
                r = _hiss_run(synth_ipa(c, length_scale=1.35, noise_scale=0.667, noise_w=0.8), zcr_min)
                if len(r) > RATE * 0.06:
                    takes.append(r)
        return _shaped_noise(takes, length_s, seed)

    def ng_soft_g(after_ms: int = 15) -> np.ndarray:
        """ng from "finger?": the question's tune holds the nasal level (a word-final ng in "sing" sags
        ~40% in pitch, and Piper drops a final g), and the same take carries a real g burst after it.
        Keep the nasal (up to 210 ms), its g closure and burst, and `after_ms` past the burst."""
        win = int(RATE * 0.01)
        best = None
        for _ in range(8):
            x = synth_ipa("fˈɪŋɡɚ?", length_scale=2.5, noise_scale=0.4)
            st = _frame_stats(x)
            if not len(st):
                continue
            na, nb = _longest_run((st[:, 2] > 0.95) & (st[:, 3] < 700) & (st[:, 0] > 0.2 * st[:, 0].max()))
            if nb - na < 8:
                continue
            level = float(st[na:nb, 0].mean())
            voice = nb
            while voice < len(st) - 1 and not (st[voice, 0] > 0.45 * level and st[voice, 2] > 0.5):
                voice += 1
            if best is None or nb - na > best[2] - best[1]:
                best = (x, na, nb, voice)
        if best is None:
            raise SystemExit("Piper gave no ng in 'finger?'")
        x, na, nb, voice = best
        a = max(na * win + int(RATE * 0.01), nb * win - int(RATE * 0.21))
        return _rise_fall(x[a : voice * win + int(RATE * after_ms / 1000)], 0.02, 0.012)

    # Exact espeak-ng en-us IPA with primary stress ˈ on every stressed vowel (without ˈ, Piper reduces vowels).
    vowel_ipa: dict[str, tuple[str, float, float]] = {
        "a": ("ˈæ", 1.2, 0.28),
        "e": ("ˈɛh", 1.25, 0.24),
        "i": ("ˈɪ", 1.2, 0.26),
        "o": ("ˈɑː", 1.15, 0.28),
        "u": ("ˈʌp", 1.35, 0.23),
        "ay": ("ˈeɪ", 1.2, 0.34),
        "ee": ("ˈiː", 1.25, 0.30),
        "ie": ("ˈaɪ", 1.2, 0.34),
        "oe": ("ˈoʊ", 1.2, 0.34),
        "yoo": ("jˈuː", 1.2, 0.34),
        "oo": ("ˈuː", 1.25, 0.32),
        "uu": ("ˈʊ", 1.15, 0.19),
        "aw": ("ˈɔː", 1.2, 0.32),
        "ow": ("ˈaʊ", 1.2, 0.34),
        "oy": ("ˈɔɪ", 1.2, 0.36),
        "uh": ("ˈʌp", 1.15, 0.18),
        "er": ("ˈɜː", 1.2, 0.30),
        "ar": ("ˈɑːɹ", 1.2, 0.34),
        "or": ("ˈɔːɹ", 1.2, 0.34),
        "air": ("ˈɛɹ", 1.2, 0.32),
        "ear": ("ˈɪɹ", 1.2, 0.32),
    }

    clips: dict[str, np.ndarray] = {}
    for sid, _, _, ipa, _ in SOUNDS:
        if sid == "p":
            clips[sid] = cut_final_stop("ˈɪp", hp_hz=300.0, max_ms=110, ls=1.25)
        elif sid == "t":
            clips[sid] = cut_unvoiced_onset("tˈə", 55, 80)
        elif sid == "k":
            clips[sid] = cut_final_stop("ˈɪk", hp_hz=450.0, max_ms=110, ls=1.2)
        elif sid == "h":
            clips[sid] = synth_pure_h()
        elif sid == "ch":
            clips[sid] = cut_unvoiced_onset("tʃˈə", 105, 145, ls=1.1)
        elif sid == "ks":
            k_part = fade(loud(cut_final_stop("ˈɪk", hp_hz=450.0, max_ms=100, ls=1.2)))
            s_part = fade(loud(zcr_fricative("ˈɑːssss", zcr_min=0.36, max_ms=200, ls=2.0)))
            clips[sid] = np.concatenate([k_part, np.zeros(int(RATE * 0.015), dtype=np.float32), s_part])
        elif sid == "kw":
            k_part = fade(loud(cut_final_stop("ˈɪk", hp_hz=450.0, max_ms=100, ls=1.2)))
            w_part = fade(loud(trim(synth_ipa("wˈʊ", 1.35))[: int(RATE * 0.19)]))
            clips[sid] = np.concatenate([k_part, np.zeros(int(RATE * 0.01), dtype=np.float32), w_part])
        elif sid in ("b", "d"):
            clips[sid] = trim(synth_ipa(ipa, 1.0))[: int(RATE * 0.11)]
        elif sid == "g":
            clips[sid] = trim(synth_ipa("ɡˈʌ", 1.15))[: int(RATE * 0.095)]
        elif sid == "j":
            clips[sid] = trim(synth_ipa("dʒə", 1.0))[: int(RATE * 0.15)]
        elif sid == "w":
            clips[sid] = trim(synth_ipa("wˈʊ", 1.35))[: int(RATE * 0.19)]
        elif sid == "y":
            clips[sid] = trim(synth_ipa("jˈɪ", 1.35))[: int(RATE * 0.18)]
        elif sid == "f":
            clips[sid] = smooth_fricative(["ˈɔːf", "lˈiːf", "ˈʌf", "fˈæn"], zcr_min=0.18, length_s=0.27, seed=1)
        elif sid == "s":
            clips[sid] = zcr_fricative("ˈɑːssss", zcr_min=0.36, max_ms=290, min_ms=220, ls=2.0)
        elif sid == "sh":
            clips[sid] = zcr_fricative("hˈʌʃ", zcr_min=0.30, max_ms=320, min_ms=250, ls=2.4, ns=0.65)
        elif sid == "th":
            clips[sid] = smooth_fricative(["bˈæθ", "mˈæθ", "ˈɔːθ", "θˈɪn"], zcr_min=0.15, length_s=0.24, seed=2)
        elif sid == "l":
            clips[sid] = cut_voiced_tail("ˈɪlːlːlːlː", past_peak_ms=140, drop_end_ms=140, max_s=0.19, thresh=0.12, ls=1.8)
        elif sid == "m":
            clips[sid] = cut_voiced_tail("ˈɪmːmːmːmː", past_peak_ms=140, drop_end_ms=180, max_s=0.26, thresh=0.12, ls=1.8)
        elif sid == "n":
            clips[sid] = cut_voiced_tail("ˈɑːnːnːnːnː", past_peak_ms=170, drop_end_ms=130, max_s=0.26, thresh=0.12, ls=1.6)
        elif sid == "ng":
            clips[sid] = ng_soft_g()
        elif sid == "v":
            clips[sid] = cut_voiced_tail("ˈɑːvːvːvː", past_peak_ms=170, max_s=0.24, thresh=0.14)
        elif sid == "z":
            clips[sid] = cut_voiced_tail("ˈɪzzzz", past_peak_ms=160, drop_end_ms=40, max_s=0.24, thresh=0.12, ls=2.0)
        elif sid == "dh":
            clips[sid] = cut_voiced_tail("ˈɪðððð", past_peak_ms=170, drop_end_ms=40, max_s=0.22, thresh=0.10, ls=2.0)
        elif sid == "zh":
            clips[sid] = cut_voiced_tail("mˈɛʒʒʒʒ", past_peak_ms=260, drop_end_ms=40, max_s=0.23, thresh=0.12, ls=2.0)
        elif sid == "r":
            clips[sid] = cut_voiced_tail("ˈɑː" + (ipa + "ː") * 3, past_peak_ms=170, max_s=0.24, thresh=0.14)
        elif sid == "uu":
            x = trim(synth_ipa("bˈʊk", length_scale=1.7, noise_scale=0.4), floor=0.03)
            clips[sid] = x[int(RATE * 0.07) : int(RATE * 0.23)]
        else:
            v_ipa, ls, max_s = vowel_ipa[sid]
            clips[sid] = trim(synth_ipa(v_ipa, ls))[: int(RATE * max_s)]
    return clips


def cmd_synth(args: argparse.Namespace) -> None:
    out = Path(args.out) if args.out else REPO / "public" / "phonograms"
    only = {s.strip() for s in args.only.split(",") if s.strip()} if args.only else None
    if args.engine == "piper":
        fresh = _synth_piper(Path(args.model) if args.model else None)
        if only:
            existing, _ = read_pack(out)
            clips = {sid: (fresh[sid] if sid in only else existing[sid]) for sid in IDS}
        else:
            clips = fresh
        write_pack(clips, out, "synthetic", {"credit": PIPER_CREDIT})
        return
    here = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        subprocess.run(["swiftc", "-O", str(here / "synth.swift"), "-o", str(work / "synth")], check=True)
        jobs = ""
        for i, _, word, ipa, how in SOUNDS:
            # A held sound is the phoneme with two length marks.
            ph = ipa + "ːː" if how == "hold" else ipa
            jobs += f'{i}\t<speak><phoneme alphabet="ipa" ph="{ph}">{word}</phoneme></speak>\n'
        subprocess.run([str(work / "synth"), args.voice, str(work)], input=jobs.encode(), check=True, timeout=300)
        clips = {}
        for i, _, _, _, how in SOUNDS:
            x = trim(decode(work / f"{i}.caf"))
            if isinstance(how, int):
                # Said with "uh" after it: keep the consonant and only the start of the vowel.
                x = x[: int(RATE * how / 1000)]
            clips[i] = x
        write_pack(clips, out, "synthetic")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sc = sub.add_parser("script")
    sc.add_argument("--ids", action="store_true", help="list the sound ids instead, for naming files")
    sc.set_defaults(fn=cmd_script)
    fi = sub.add_parser("files")
    fi.add_argument("folder", help="audio files named after sound ids: b.wav, sh.wav, ks.wav ...")
    fi.add_argument("--out", help="pack folder (default: the book server's data/phonograms)")
    fi.add_argument("--fill", help="pack that supplies the sounds with no file (default: the stand-ins in public/phonograms)")
    fi.add_argument("--max-ms", type=int, default=550, help="cut a sound off (with a fade) after this long")
    fi.add_argument("--first", action="store_true", help="each file says its sound, pauses, then says more (an example word): keep only the sound")
    fi.add_argument("--clean", action="store_true", help="take steady background hiss or hum out of the files first")
    fi.add_argument("--credit", help="whose recordings these are and their licence, kept in the pack's index")
    fi.set_defaults(fn=cmd_files)
    sp = sub.add_parser("split")
    sp.add_argument("recording")
    sp.add_argument("--out", help="pack folder (default: the book server's data/phonograms)")
    sp.add_argument("--gap", type=float, default=0.35, help="seconds of quiet that separate two sounds")
    sp.add_argument("--floor", type=float, default=0.03, help="quieter than this share of the loudest sound is silence")
    sp.set_defaults(fn=cmd_split)
    sy = sub.add_parser("synth")
    sy.add_argument("--out", help="pack folder (default: public/phonograms)")
    sy.add_argument("--engine", choices=["piper", "apple"], default="piper", help="voice engine (default: piper)")
    sy.add_argument("--model", help="path to a local Piper .onnx voice model (downloads en_US-lessac-high if omitted)")
    sy.add_argument("--only", help="comma-separated sound ids to regenerate while keeping all other existing clips unchanged")
    sy.add_argument("--voice", default=SYNTH_VOICE, help="macOS voice id when --engine apple")
    sy.set_defaults(fn=cmd_synth)
    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
