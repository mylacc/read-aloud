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

    def synth_ipa(ipa: str, length_scale: float = 1.15, noise_scale: float = 0.35, noise_w: float = 0.0) -> np.ndarray:
        np.random.seed(42)
        cfg = SynthesisConfig(length_scale=length_scale, noise_scale=noise_scale, noise_w_scale=noise_w)
        ids = voice.phonemes_to_ids(list(ipa))
        return np.asarray(voice.phoneme_ids_to_audio(ids, cfg), dtype=np.float32)

    def tail_continuant(ph: str, reps: int = 3, target_s: float = 0.25, unvoiced: bool = False, length_scale: float = 1.4) -> np.ndarray:
        """Synthesize schwa + lengthened consonant and slice out the pure steady-state consonant tail."""
        x = synth_ipa("ə" + (ph + "ː") * reps, length_scale=length_scale)
        env = envelope(x, win_s=0.01)
        win = int(RATE * 0.01)
        if unvoiced:
            lf = _low_freq_env(x, win_s=0.01)
            peak_i = int(lf.argmax())
            min_start = peak_i
            while min_start < len(lf) and lf[min_start] > 0.05 * float(lf[peak_i]):
                min_start += 1
            min_start = min(len(env) - 5, min_start + 3)
        else:
            nz = np.where(env > 0.05 * float(env.max()))[0]
            first = int(nz[0]) if len(nz) else 0
            last = int(nz[-1]) if len(nz) else len(env) - 1
            min_start = first + max(18, int(0.42 * (last - first)))
        tail = env[min_start:]
        if not len(tail) or float(tail.max()) <= 0:
            return x[min_start * win :]
        active = np.where(tail > 0.15 * float(tail.max()))[0]
        if not len(active):
            end_i = len(env)
            start_i = max(min_start, end_i - int(target_s / 0.01))
        else:
            end_i = min_start + int(active[-1]) + 1
            start_i = max(min_start + int(active[0]), end_i - int(target_s / 0.01))
            if end_i - start_i < 16 and end_i - min_start >= 16:
                start_i = max(min_start, end_i - 22)
        return x[start_i * win : end_i * win]

    def synth_light_l() -> np.ndarray:
        """Bright initial alveolar 'lll' (avoids dark post-vocalic 'ool')."""
        x = synth_ipa("lːlːlːiː", length_scale=1.35)
        env = envelope(x, win_s=0.01)
        win = int(RATE * 0.01)
        peak_i = int(env.argmax())
        nz = np.where(env > 0.08 * float(env[peak_i]))[0]
        start_i = int(nz[0]) + 1 if len(nz) else 0
        end_i = min(start_i + 24, max(start_i + 16, peak_i - 6))
        return x[start_i * win : end_i * win]

    def synth_carrier_tail(carrier: str, past_peak_frames: int, threshold: float) -> np.ndarray:
        x = synth_ipa(carrier, length_scale=1.45)
        env = envelope(x, win_s=0.01)
        win = int(RATE * 0.01)
        peak_i = int(env[: len(env) // 2 + 5].argmax())
        min_start = peak_i + past_peak_frames
        tail = env[min_start:]
        tpeak = float(tail.max()) if len(tail) else 0.0
        active = np.where(tail > threshold * tpeak)[0] if tpeak > 0 else np.array([])
        if len(active):
            end_i = min_start + int(active[-1]) + 1
            start_i = max(min_start + int(active[0]), end_i - 26)
        else:
            start_i = min_start
            end_i = min(len(env), min_start + 24)
        return x[start_i * win : end_i * win]

    ipa_map = {"ɝː": "ɜːɹ", "ɑɹ": "ɑːɹ", "ɔɹ": "ɔːɹ", "ɛɹ": "ɛɹ", "ɪɹ": "ɪɹ"}
    clips: dict[str, np.ndarray] = {}
    for sid, _, _, ipa, how in SOUNDS:
        if sid == "l":
            clips[sid] = synth_light_l()
        elif sid == "zh":
            clips[sid] = synth_carrier_tail("mɛʒːʒːʒːʒː", 12, 0.15)
        elif sid == "dh":
            clips[sid] = synth_carrier_tail("bɹiːðːðːðːðː", 14, 0.12)
        elif sid in ("f", "s", "sh", "th"):
            clips[sid] = tail_continuant(ipa, reps=3, target_s=0.26, unvoiced=True, length_scale=1.45)
        elif sid in ("v", "z", "m", "n", "ng", "r"):
            clips[sid] = tail_continuant(ipa, reps=3, target_s=0.25, unvoiced=False, length_scale=1.4)
        elif sid == "ks":
            x = synth_ipa("əksː", length_scale=1.2)
            lf = _low_freq_env(x, win_s=0.01)
            win = int(RATE * 0.01)
            peak_i = int(lf.argmax())
            i = peak_i
            while i < len(lf) and lf[i] > 0.06 * float(lf[peak_i]):
                i += 1
            clips[sid] = trim(x[i * win :], floor=0.04)[: int(RATE * 0.28)]
        elif isinstance(how, int):
            clips[sid] = trim(synth_ipa(ipa, length_scale=1.05))[: int(RATE * (how + 30) / 1000.0)]
        elif sid == "ee":
            clips[sid] = trim(synth_ipa("iːiː", length_scale=1.45))[: int(RATE * 0.28)]
        else:
            clips[sid] = trim(synth_ipa(ipa_map.get(ipa, ipa), length_scale=1.15))
    return clips


def cmd_synth(args: argparse.Namespace) -> None:
    out = Path(args.out) if args.out else REPO / "public" / "phonograms"
    if args.engine == "piper":
        clips = _synth_piper(Path(args.model) if args.model else None)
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
    sy.add_argument("--voice", default=SYNTH_VOICE, help="macOS voice id when --engine apple")
    sy.set_defaults(fn=cmd_synth)
    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
