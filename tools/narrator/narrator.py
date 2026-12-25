#!/usr/bin/env python3
"""Narrator clip packs: tapped words in the reader play an audiobook narrator's voice.

Runs offline on the processing machine. Steps (see README.md):

  narrator.py prepare    --audio BOOK.m4b|DIR|FILES... --work WORK
  narrator.py transcribe --work WORK --units units.json   (GPU, mlx-whisper; --model distil-large-v3 = CPU fallback, downloads on first use)
  narrator.py build      --work WORK --units units.json --out PACK --match story|words|auto
  narrator.py sample     --pack PACK --units units.json --out sample.wav
  narrator.py upload     --pack PACK --server http://server:8097 --book BOOK_ID

units.json comes from `node tools/narrator/bookunits.mjs <book>`: the book's pages
or paragraphs with words numbered exactly as the reader numbers them.

The pack holds index.json (word list), context-*.json (in context, when the book's
text was aligned) and .m4a audio files of clips. See src/lib/narrator.ts.

No DRM removal: Audible .aax/.aaxc and other encrypted files are refused.
"""

from __future__ import annotations

import argparse
import difflib
import functools
import json
import math
import os
import re
import subprocess
import sys
import time
import unicodedata
from bisect import bisect_left
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

SR = 24000  # working sample rate for clips (speech; AAC-LC supports it everywhere)
AUDIO_EXTS = {".mp3", ".m4a", ".m4b", ".aac", ".wav", ".flac", ".ogg", ".opus", ".mp4"}
DRM_EXTS = {".aax", ".aaxc", ".aa", ".m4p"}

# Mirrors FUNCTION_WORDS in src/lib/narrator.ts: these stay with the computer voice.
FUNCTION_WORDS = set(
    "a an the of to and or but in on at by for with from as is it its be am are was were if so than that this these those then".split()
)

PAD_S = 0.05  # word list clips: padding each side
CTX_PAD_BEFORE = 0.04  # in-story clips: around the aligned word
CTX_PAD_AFTER = 0.03
FADE_S = 0.01
CUTS = 5  # bump when word_bounds cuts clips differently, or a clip is judged or scored differently (judged.json and scored.json keep the answers per cut)
RUN_ON_S = 0.1  # word list clips: a gap shorter than this between words is no pause
GAP_S = 0.15  # silence between clips inside a pack file
CLIPS_PER_FILE = 40
ALTS = 2  # extra clips per word for "try another clip"
SEGMENT_S = 45.0  # in-context audio files are cut at a pause near this length
TARGET_RMS_DB = -20.0
AUTO_STORY_SHARE = 0.6  # --match auto: share of book words that must line up for "story"
MIN_HEARD = 0.5  # recognizer similarity a word list clip needs
JUDGE_TRIES = 4  # candidates Whisper listens to per word
MORE_TRIES = 12  # ... and how far down the ranking it goes on listening while none is heard as just the word
TRANSCRIBE_MODEL = "mlx-community/whisper-large-v3-turbo"
DEFAULT_JUDGES = "mlx-community/whisper-base.en-mlx"


class NarratorError(Exception):
    pass


# ---------- words ----------

_EDGE = re.compile(r"^[^\w]+|[^\w]+$", re.UNICODE)


def norm(word: str) -> str:
    """Same as normalizeWord in src/lib/readinglog.ts: "Don’t!" -> "don't"."""
    w = unicodedata.normalize("NFKC", word).replace("‘", "'").replace("’", "'").replace("ʼ", "'").lower()
    w = _EDGE.sub("", w)
    return w.strip("_")


_english: set[str] | None = None


def english_words() -> set[str]:
    """The reader's own word list (public/words.txt), lowercase; empty if it isn't there."""
    global _english
    if _english is None:
        path = Path(__file__).resolve().parents[2] / "public" / "words.txt"
        _english = set(path.read_text("utf-8").split()) if path.exists() else set()
    return _english


_sounds: dict[str, str] | None = None


def sounds() -> dict[str, str]:
    """How each word of the reader's pronunciation list (public/pron.txt) is said; empty if it isn't there."""
    global _sounds
    if _sounds is None:
        _sounds = {}
        path = Path(__file__).resolve().parents[2] / "public" / "pron.txt"
        if path.exists():
            for line in path.read_text("utf-8").splitlines():
                word, _, said = line.partition(" ")
                # "De1r*": the sounds, then "?" (said two ways) and "*" (a common word).
                if said.strip("?*"):
                    _sounds[word] = said.strip("?*")
    return _sounds


def american(word: str) -> str:
    """The American spelling of a British one, which the pronunciation list has instead:
    "traveller" is said as "traveler", "colour" as "color", "centre" as "center"."""
    w = re.sub(r"ll(or|ors|ed|ing|er|ers)$", r"l\1", word)
    w = re.sub(r"our(s|ed|ing|ful)?$", r"or\1", w) if len(w) > 5 else w
    w = re.sub(r"is(e|es|ed|ing|ation|ations)$", r"iz\1", w) if len(w) > 6 else w
    return re.sub(r"tre(s?)$", r"ter\1", w) if len(w) > 5 else w


def homophones(a: str, b: str) -> bool:
    """Two spellings said the same way: "their" and "there", "suite" and "sweet". A British
    spelling the list hasn't is said as the American one ("Traveller", heard as "traveler")."""
    said = sounds()
    sa = said.get(a) or said.get(american(a))
    sb = said.get(b) or said.get(american(b))
    return sa is not None and sa == sb


def parts(token: str) -> list[str]:
    """Hyphenated words align part by part ("fir-tree" vs Whisper's "fir tree")."""
    return [p for p in token.split("-") if p]


# ---------- audio ----------


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, capture_output=True, **kw)


def probe(path: Path) -> dict:
    out = run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)]).stdout
    return json.loads(out)


def check_not_drm(path: Path) -> None:
    """Refuse DRM-protected audiobooks; we never strip DRM."""
    if path.suffix.lower() in DRM_EXTS:
        raise NarratorError(f"{path.name} is a DRM-protected audiobook ({path.suffix}). This tool does not remove DRM; it needs a DRM-free MP3/M4B.")
    try:
        info = probe(path)
    except subprocess.CalledProcessError as e:
        raise NarratorError(f"{path.name} couldn't be read as audio (is it a real MP3/M4A/M4B?)")
    audio = [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]
    if not audio:
        raise NarratorError(f"{path.name} has no audio stream")
    for s in audio:
        tag = (s.get("codec_tag_string") or "").lower()
        if tag in ("drms", "aavd", "enca") or s.get("codec_name") in (None, "none", "unknown"):
            raise NarratorError(f"{path.name} looks encrypted (codec tag {tag or s.get('codec_name')}). This tool does not remove DRM.")


def audio_files(inputs: list[str]) -> list[Path]:
    files: list[Path] = []
    for i in inputs:
        p = Path(i).expanduser()
        if p.is_dir():
            found = sorted(f for f in p.rglob("*") if f.suffix.lower() in AUDIO_EXTS | DRM_EXTS)
            if not found:
                raise NarratorError(f"no audio files in {p}")
            files += found
        elif p.is_file():
            files.append(p)
        else:
            raise NarratorError(f"{p} not found")
    return files


def decode(path: Path, sr: int = SR) -> np.ndarray:
    raw = run(["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"]).stdout
    return np.frombuffer(raw, dtype=np.int16)


class Audio:
    """The whole audiobook as one 24 kHz mono int16 stream (memory-mapped)."""

    def __init__(self, work: Path):
        self.path = work / "audio.s16"
        self.pcm = np.memmap(self.path, dtype=np.int16, mode="r")
        self.duration = len(self.pcm) / SR

    def get(self, start: float, end: float) -> np.ndarray:
        a = max(0, int(round(start * SR)))
        b = min(len(self.pcm), int(round(end * SR)))
        return np.asarray(self.pcm[a:b], dtype=np.float32) / 32768.0


def prepare(inputs: list[str], work: Path) -> None:
    files = audio_files(inputs)
    for f in files:
        check_not_drm(f)
    work.mkdir(parents=True, exist_ok=True)
    sources = []
    offset = 0.0
    with open(work / "audio.s16", "wb") as out:
        for f in files:
            pcm = decode(f)
            out.write(pcm.tobytes())
            sources.append({"file": str(f), "start": offset, "duration": len(pcm) / SR})
            offset += len(pcm) / SR
            print(f"  {f.name}: {len(pcm) / SR / 60:.1f} min", file=sys.stderr)
    (work / "sources.json").write_text(json.dumps({"sources": sources, "duration": offset}, indent=1))
    print(f"prepared {len(files)} file(s), {offset / 3600:.2f} h", file=sys.stderr)


def frame_rms(x: np.ndarray, frame: int = 240) -> np.ndarray:
    """RMS per 10 ms frame."""
    n = len(x) // frame
    if n == 0:
        return np.zeros(0)
    return np.sqrt(np.mean(x[: n * frame].reshape(n, frame) ** 2, axis=1) + 1e-12)


def quiet_point(audio: Audio, near: float, search: float = 20.0) -> float:
    """The quietest half second within `search` s before `near` (where to cut long audio)."""
    lo = max(0.0, near - search)
    r = frame_rms(audio.get(lo, near))
    if len(r) < 60:
        return near
    k = np.convolve(r, np.ones(50) / 50, mode="valid")
    return lo + (int(np.argmin(k)) + 25) * 0.01


# ---------- transcription ----------


def transcribe(
    work: Path, names: list[str], model_name: str, align_model_name: str | None = None, window_s: float = 600.0, progress=None, then_retime: bool = True
) -> None:
    """Whisper (via WhisperX) with word timestamps from wav2vec2 forced alignment.

    Resumable: after every ~10-minute window the words so far are saved to
    transcript.partial.json, and a run that was cut off (sleep, restart) carries on from there.
    """
    from scipy.signal import resample_poly

    if "/" not in model_name:
        import whisperx  # heavy; only needed for the CPU engine

    audio = Audio(work)
    prompt = None
    if names:
        shown = [n.title() for n in names[:60]]
        prompt = "A story with " + ", ".join(shown) + "."
    print(f"loading {model_name}" + (f" with prompt: {prompt[:120]}…" if prompt else ""), file=sys.stderr)
    # "org/name" models run on the Mac's GPU with mlx-whisper (word times from Whisper itself;
    # retime() re-times every word afterwards anyway). Others run on the CPU with WhisperX,
    # which on a busy processing machine managed under half real time (2026-10-19) against ~9x for mlx.
    mlx = "/" in model_name
    if mlx:
        import mlx_whisper
    else:
        model = whisperx.load_model(model_name, "cpu", compute_type="int8", language="en", asr_options={"initial_prompt": prompt} if prompt else None)
        align_model, align_meta = whisperx.load_align_model(language_code="en", device="cpu", model_name=align_model_name)

    words: list[dict] = []
    t = 0.0
    partial = work / "transcript.partial.json"
    if partial.exists():
        try:
            saved = json.loads(partial.read_text())
            if saved.get("model") == model_name and saved.get("prompt") == prompt and saved.get("duration") == audio.duration:
                words, t = saved["words"], float(saved["t"])
                print(f"  carrying on from {t / 60:.1f} min ({len(words)} words already)", file=sys.stderr)
        except (OSError, ValueError, KeyError):
            pass
    resumed_at = t
    started = time.time()
    if progress and t:
        progress(t / audio.duration, 0)
    while t < audio.duration - 0.5:
        end = audio.duration if audio.duration - t < window_s * 1.3 else quiet_point(audio, t + window_s)
        x24 = audio.get(t, end)
        x16 = resample_poly(x24, 2, 3).astype(np.float32)
        if mlx:
            r = mlx_whisper.transcribe(
                x16, path_or_hf_repo=model_name, language="en", word_timestamps=True, condition_on_previous_text=False, initial_prompt=prompt
            )
            for sg in r["segments"]:
                for w in sg.get("words", []):
                    words.append({"w": w["word"].strip(), "s": round(t + w["start"], 3), "e": round(t + w["end"], 3), "p": round(float(w.get("probability", 0)), 3)})
        else:
            result = model.transcribe(x16, batch_size=8, language="en")
            aligned = whisperx.align(result["segments"], align_model, align_meta, x16, "cpu", return_char_alignments=False)
            for w in aligned.get("word_segments", []):
                if "start" not in w or "end" not in w:
                    continue
                words.append({"w": w["word"], "s": round(t + w["start"], 3), "e": round(t + w["end"], 3), "p": round(float(w.get("score", 0)), 3)})
        done = end / audio.duration
        el = time.time() - started
        rate = el / max(1e-6, end - resumed_at)  # seconds of work per second of audio, this run
        left = rate * (audio.duration - end)
        print(f"  {end / 60:.1f}/{audio.duration / 60:.1f} min ({len(words)} words, {el / 60:.1f} min elapsed, ~{left / 60:.0f} min left)", file=sys.stderr)
        t = end
        write_atomic(partial, json.dumps({"model": model_name, "prompt": prompt, "duration": audio.duration, "t": t, "words": words}).encode())
        if progress:
            progress(done, left)
    write_atomic(work / "transcript.json", json.dumps({"model": model_name, "prompt": prompt, "words": words}).encode())
    partial.unlink(missing_ok=True)
    if then_retime:
        retime(work)


def write_atomic(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def retime(work: Path, window_s: float = 20.0) -> None:
    """Re-time the transcript's words with torchaudio's MMS forced aligner.

    WhisperX's wav2vec2 word edges are loose in running speech; MMS_FA's are tighter
    (Peter Rabbit test, 150 words cut from running speech: 44 heard as just the word,
    against 27). Keeps WhisperX's times in "wx" and skips words it can't spell in letters.
    torchaudio's forced_align is deprecated and leaves in 2.9; whisperx pins 2.8.
    """
    import torch
    import torchaudio
    from scipy.signal import resample_poly

    audio = Audio(work)
    path = work / "transcript.json"
    data = json.loads(path.read_text())
    tw = data["words"]
    if data.get("retimed"):
        return
    bundle = torchaudio.pipelines.MMS_FA
    model = bundle.get_model(with_star=False).eval()
    dic = bundle.get_dict(star=None)

    def letters(w: str) -> list[str]:
        return [c for c in re.sub(r"[^a-z']", "", unicodedata.normalize("NFKD", w).lower()) if c in dic]

    started = time.time()
    # Carry on where a cut-off run stopped (saved every 100 windows).
    i = int(data.get("retime_from", 0))
    from_s = tw[i]["s"] if i < len(tw) else 0.0
    moved = []
    windows = 0
    while i < len(tw):
        j = i
        while j + 1 < len(tw) and tw[j + 1]["e"] - tw[i]["s"] < window_s:
            j += 1
        lo, hi = max(0.0, tw[i]["s"] - 0.5), tw[j]["e"] + 0.5
        x = resample_poly(audio.get(lo, hi), 2, 3).astype(np.float32)
        words = [(k, letters(tw[k]["w"])) for k in range(i, j + 1)]
        words = [(k, t) for k, t in words if t]
        if words:
            tokens = [dic[c] for _, t in words for c in t]
            with torch.inference_mode():
                em, _ = model(torch.from_numpy(x)[None])
            try:
                ali, scores = torchaudio.functional.forced_align(em, torch.tensor([tokens], dtype=torch.int32), blank=0)
                spans = torchaudio.functional.merge_tokens(ali[0], scores[0].exp())
                step = (hi - lo) / em.shape[1]
                p = 0
                for k, t in words:
                    sp = spans[p : p + len(t)]
                    p += len(t)
                    s, e = round(lo + sp[0].start * step, 3), round(lo + sp[-1].end * step, 3)
                    moved.append(e - tw[k]["e"])
                    tw[k]["wx"] = [tw[k]["s"], tw[k]["e"]]
                    tw[k]["s"], tw[k]["e"] = s, e
            except RuntimeError as err:  # e.g. more letters than audio frames: keep WhisperX's times
                print(f"  retime: kept WhisperX times at {lo:.0f} s ({err})", file=sys.stderr)
        i = j + 1
        windows += 1
        if windows % 100 == 0:
            data["retime_from"] = i
            write_atomic(path, json.dumps(data).encode())
            # Same shape as transcribe's progress line: the worker shows it on the book.
            done, el = tw[i - 1]["e"], time.time() - started
            left = el / max(done - from_s, 1.0) * (audio.duration - done)
            print(f"  {done / 60:.1f}/{audio.duration / 60:.1f} min re-timed ({el / 60:.1f} min elapsed, ~{left / 60:.0f} min left)", file=sys.stderr, flush=True)
    data["retimed"] = "MMS_FA"
    data.pop("retime_from", None)
    write_atomic(path, json.dumps(data).encode())
    print(f"  re-timed {len(moved)} words with MMS_FA in {(time.time() - started) / 60:.1f} min", file=sys.stderr)


# ---------- names ----------


def fix_names(words: list[dict], book_vocab: set[str], names: list[str], english: set[str] | None = None) -> int:
    """Map Whisper's misspellings of the book's names onto the names ("Maribell" -> "maribel").

    Also joins two transcript words that spell a name ("anna beth"). A heard word that is a real
    English word is what the narrator said, not a misspelt name: "wandered" stays "wandered" next
    to the name WANDERERS (it became "wanderers", and the word list played "wandered" for it).
    Edits `words` in place.
    """
    english = english_words() if english is None else english
    name_set = set(names)
    fixed = 0
    i = 0
    while i < len(words):
        n = norm(words[i]["w"])
        if i + 1 < len(words):
            joined = n + norm(words[i + 1]["w"])
            if joined in name_set and n not in book_vocab:
                words[i] = {**words[i], "w": joined, "e": words[i + 1]["e"], "p": min(words[i]["p"], words[i + 1]["p"])}
                del words[i + 1]
                fixed += 1
                continue
        if n and n not in book_vocab and len(n) >= 3:
            # "Clarice's" -> "clarine's": match the name, keep the possessive.
            base, tail = (n[:-2], "'s") if n.endswith("'s") else (n, "")
            if base in english:
                i += 1
                continue
            best = max(names, key=lambda m: difflib.SequenceMatcher(None, base, m).ratio(), default=None)
            # Nor is the name's singular or plural ("wanderer" for WANDERERS): a different word.
            plural = best is not None and (best in (base + "s", base + "es") or base in (best + "s", best + "es"))
            if best and not plural and best[0] == base[0] and difflib.SequenceMatcher(None, base, best).ratio() >= 0.75:
                words[i] = {**words[i], "w": best + tail}
                fixed += 1
        i += 1
    return fixed


def heard_names(words: list[dict], book_vocab: set[str]) -> list[str]:
    """Book words the narrator says but Whisper spells differently, for books whose names can't
    be found from capitals (comics are all caps): CLARINE in the book, "Clarice" in the
    transcript. A book word that never appears in the transcript is paired with a transcript
    name (capitalised in the middle of sentences, nearly always) the book never uses, when
    the two spell nearly alike."""
    caps: dict[str, int] = {}
    seen: dict[str, int] = {}
    for i, w in enumerate(words):
        raw = w["w"].strip()
        n = norm(raw)
        if not n or not n.isalpha():
            continue
        seen[n] = seen.get(n, 0) + 1
        mid = i > 0 and not re.search(r"[.!?]['\"”’]?$", words[i - 1]["w"].strip())
        if raw[:1].isupper() and mid:
            caps[n] = caps.get(n, 0) + 1
    spoken_names = [n for n, c in caps.items() if c >= 2 and c >= 0.6 * seen[n] and n not in book_vocab and len(n) >= 4]
    found = []
    for b in book_vocab:
        if len(b) < 4 or not b.isalpha() or b in seen:
            continue
        best = max(spoken_names, key=lambda t: difflib.SequenceMatcher(None, b, t).ratio(), default=None)
        # Strict: a near-alike spelling of the same length, same start and end, neither word inside
        # the other (looser rules paired "international" with INTERVENTION and
        # "geographic" with GRAPHIC).
        if (
            best
            and seen[best] >= 3
            and difflib.SequenceMatcher(None, b, best).ratio() >= 0.8
            and abs(len(b) - len(best)) <= 2
            and b[:3] == best[:3]
            and b[-1] == best[-1]
            and b not in best
            and best not in b
        ):
            found.append(b)
    # Invented words that are not proper names (creatures, coined adjectives). Whisper writes them
    # in lowercase so the capitals test above misses them (e.g. a coined word spelled slightly
    # differently in the transcript, causing the reader to fall back to computer speech).
    # Match a non-English book word that is never heard verbatim against a nearby non-English
    # transcript word starting with the same letters. Both must be non-dictionary words so a real
    # heard word is never confused with a similar book word ("wandered" beside WANDERERS).
    english = english_words()
    odd = [t for t in seen if len(t) >= 5 and t not in book_vocab and t not in english]
    for b in book_vocab:
        if len(b) < 5 or not b.isalpha() or b in seen or b in english or b in found:
            continue
        best = max(odd, key=lambda t: difflib.SequenceMatcher(None, b, t).ratio(), default=None)
        plural = best is not None and (best in (b + "s", b + "es") or b in (best + "s", best + "es"))
        if best and not plural and b[:3] == best[:3] and abs(len(b) - len(best)) <= 3 and difflib.SequenceMatcher(None, b, best).ratio() >= 0.8:
            found.append(b)
    # And one the narrator says that Whisper writes as two words ("HYPERDASH", heard "hyper dash").
    pairs = {norm(words[i]["w"]) + norm(words[i + 1]["w"]) for i in range(len(words) - 1) if words[i + 1]["s"] - words[i]["e"] < 0.25}
    for b in book_vocab:
        if len(b) >= 6 and b.isalpha() and b not in seen and b not in english and b not in found and b in pairs:
            found.append(b)
    return sorted(found)


# ---------- aligning the book's text to the transcript ----------


@dataclass
class BookToken:
    text: str  # normalized (one part of a hyphenated word, or two words joined over a line break)
    unit: int
    words: tuple[int, ...]  # word numbers in the unit this token belongs to


def book_tokens(units: list[dict], vocab: set[str]) -> list[BookToken]:
    """The book as a token stream: hyphenated words split, words broken over a line ("amaz-" "ing") rejoined."""
    out: list[BookToken] = []
    for u, unit in enumerate(units):
        ws = unit["words"]
        k = 0
        while k < len(ws):
            t = ws[k]["t"]
            n = ws[k]["n"]
            if re.search(r"[^\W\d_]-$", t) and k + 1 < len(ws) and not ws[k + 1]["t"][:1].isupper():
                joined = n + ws[k + 1]["n"]
                if joined in vocab:
                    out.append(BookToken(joined, u, (k, k + 1)))
                    k += 2
                    continue
            # "cotton-tail" read as Whisper's "cottontail".
            if "-" in n and n.replace("-", "") in vocab:
                out.append(BookToken(n.replace("-", ""), u, (k,)))
                k += 1
                continue
            for p in parts(n):
                out.append(BookToken(p, u, (k,)))
            k += 1
    return out


def similar(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, a, b).ratio()


def lis_pairs(pairs: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Longest chain of pairs increasing in both coordinates (pairs sorted by the first)."""
    tails: list[int] = []
    tails_idx: list[int] = []
    prev = [-1] * len(pairs)
    for i, (_, j) in enumerate(pairs):
        k = bisect_left(tails, j)
        if k == len(tails):
            tails.append(j)
            tails_idx.append(i)
        else:
            tails[k] = j
            tails_idx[k] = i
        prev[i] = tails_idx[k - 1] if k > 0 else -1
    out = []
    i = tails_idx[-1] if tails_idx else -1
    while i >= 0:
        out.append(pairs[i])
        i = prev[i]
    return out[::-1]


def unique_anchors(a: list[str], b: list[str], n: int) -> list[tuple[int, int]]:
    def grams(s: list[str]) -> dict:
        seen: dict = {}
        for i in range(len(s) - n + 1):
            g = tuple(s[i : i + n])
            seen[g] = -1 if g in seen else i
        return seen

    ga, gb = grams(a), grams(b)
    pairs = sorted((i, gb[g]) for g, i in ga.items() if i >= 0 and gb.get(g, -1) >= 0)
    return lis_pairs(pairs)


def small_align(a: list[str], b: list[str]) -> list[tuple[int, int]]:
    """Needleman-Wunsch for short stretches; matches words that are similar enough (OCR slips)."""
    n, m = len(a), len(b)
    if n == 0 or m == 0:
        return []
    gap = -0.6
    score = np.zeros((n + 1, m + 1))
    score[:, 0] = np.arange(n + 1) * gap
    score[0, :] = np.arange(m + 1) * gap
    sim = np.array([[similar(x, y) for y in b] for x in a])
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            s = sim[i - 1, j - 1]
            score[i, j] = max(score[i - 1, j - 1] + (s * 2 - 1 if s >= 0.6 else -1.2), score[i - 1, j] + gap, score[i, j - 1] + gap)
    out = []
    i, j = n, m
    while i > 0 and j > 0:
        s = sim[i - 1, j - 1]
        if score[i, j] == score[i - 1, j - 1] + (s * 2 - 1 if s >= 0.6 else -1.2):
            if s >= 0.6:
                out.append((i - 1, j - 1))
            i, j = i - 1, j - 1
        elif score[i, j] == score[i - 1, j] + gap:
            i -= 1
        else:
            j -= 1
    return out[::-1]


def align_sequences(a: list[str], b: list[str], depth: int = 0) -> list[tuple[int, int]]:
    """Monotone word matches between book tokens a and transcript tokens b."""
    if not a or not b:
        return []
    if len(a) * len(b) <= 400:
        return small_align(a, b)
    anchors = unique_anchors(a, b, 3 if depth == 0 else 2) if depth < 3 else []
    if not anchors:
        out = []
        sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                out += [(i1 + k, j1 + k) for k in range(i2 - i1)]
            elif tag == "replace" and (i2 - i1) * (j2 - j1) <= 400:
                out += [(i1 + x, j1 + y) for x, y in small_align(a[i1:i2], b[j1:j2])]
        return out
    out: list[tuple[int, int]] = []
    n = 3 if depth == 0 else 2
    pi, pj = 0, 0
    for ai, bj in anchors:
        if ai < pi or bj < pj:
            continue
        out += [(pi + x, pj + y) for x, y in align_sequences(a[pi:ai], b[pj:bj], depth + 1)]
        out += [(ai + k, bj + k) for k in range(n)]
        pi, pj = ai + n, bj + n
    out += [(pi + x, pj + y) for x, y in align_sequences(a[pi:], b[pj:], depth + 1)]
    return out


def align_book(units: list[dict], twords: list[dict]) -> list[list[tuple[float, float, int] | None]]:
    """For each book word: (start, end, transcript index of its first part) or None."""
    tnorm = [norm(w["w"]) for w in twords]
    ttok: list[str] = []
    towner: list[int] = []
    for i, n in enumerate(tnorm):
        for p in parts(n):
            ttok.append(p)
            towner.append(i)
    btok = book_tokens(units, set(ttok) | set(tnorm))
    matches = align_sequences([t.text for t in btok], ttok)
    # word -> list of matched transcript word indices (for every part)
    got: dict[tuple[int, int], list[int]] = {}
    needed: dict[tuple[int, int], int] = {}
    for t in btok:
        for k in t.words:
            needed[(t.unit, k)] = needed.get((t.unit, k), 0) + 1
    for bi, tj in matches:
        t = btok[bi]
        for k in t.words:
            got.setdefault((t.unit, k), []).append(towner[tj])
    out: list[list] = []
    for u, unit in enumerate(units):
        row = []
        for k in range(len(unit["words"])):
            m = got.get((u, k))
            # Every part of the word must be heard, in one run of the transcript.
            if not m or len(m) < needed.get((u, k), 1) or max(m) - min(m) > 2:
                row.append(None)
                continue
            row.append((twords[min(m)]["s"], twords[max(m)]["e"], min(m)))
        out.append(row)
    return out


# ---------- choosing clips ----------


@dataclass
class Instance:
    word: str
    s: float
    e: float
    p: float  # alignment score 0..1
    gap_before: float
    gap_after: float
    quoted: bool = False
    # Middles of the neighbouring heard words: a cut never reaches past them.
    lo_lim: float = 0.0
    hi_lim: float = 0.0
    f0: float = 0.0
    heard: float = 0.0
    score: float = 0.0
    feats: dict = field(default_factory=dict)


def refine(audio: Audio, s: float, e: float, lo: float, hi: float) -> tuple[float, float]:
    """Stretch a word's edges over sound that forced alignment tends to leave out (a final "s" or "t")."""
    x = audio.get(lo, hi)
    r = frame_rms(x)
    if len(r) == 0:
        return s, e
    a = int((s - lo) * 100)
    b = int((e - lo) * 100)
    a = max(0, min(a, len(r) - 1))
    b = max(a + 1, min(b, len(r)))
    peak = float(np.max(r[a:b])) if b > a else float(np.max(r))
    floor = peak * 10 ** (-32 / 20)
    while a > 0 and r[a - 1] > floor and (s - lo) - (a - 1) * 0.01 < 0.06:
        a -= 1
    while b < len(r) and r[b] > floor and b * 0.01 - (e - lo) < 0.12:
        b += 1
    return max(lo, lo + a * 0.01), min(hi, lo + b * 0.01)


def valley(audio: Audio, a: float, b: float, late: bool = False, word: float | None = None) -> float:
    """The quietest moment between a and b: where one word ends and the next begins.

    Of the near-quietest frames it takes the earliest (or with late=True the latest), so a
    long pause doesn't push the cut away from the word it belongs to. `word` is the word's
    aligned edge: a dip outside the word (before it with late=True, after it otherwise) nearly
    as quiet as the quietest wins (used for starts only: at the end, the first dip after the
    aligned end can be inside the next word, "Lord, a-"). The aligner can put a word's start inside a hissed first sound,
    and the dip between that sound and the vowel is as quiet as the gap before the word:
    taking the later one cut the "s" off "sanity" ("anity").
    """
    if b - a < 0.02:
        return (a + b) / 2
    r = frame_rms(audio.get(a, b))
    if len(r) < 3:
        return (a + b) / 2
    # Averaged over the frames there are: zero padding made both ends of the window look
    # quiet, so a cut landed on its first frame, inside the word ("knowin" for "knowing").
    sm = np.convolve(r, np.ones(3), mode="same") / np.convolve(np.ones(len(r)), np.ones(3), mode="same")
    if word is not None:
        t = a + (np.arange(len(sm)) + 0.5) * 0.01
        out = (t <= word + 0.01) if late else (t >= word - 0.01)
        # Outside the word, a dip within about 3.5 dB of the quietest is quiet enough.
        if out.any() and sm[out].min() <= sm.min() * 1.5:
            sm = np.where(out, sm, np.inf)
    quiet = np.nonzero(sm <= sm.min() * 1.12 + 1e-5)[0]
    k = int(quiet[-1] if late else quiet[0])
    return a + (k + 0.5) * 0.01


def fade_end(audio: Audio, s: float, e: float, limit: float) -> float:
    """Where a word's sound has died away after e (smoothed level 32 dB under its peak), at most limit."""
    word = frame_rms(audio.get(s, e))
    r = frame_rms(audio.get(e, limit))
    if not len(word) or len(r) < 3:
        return e
    sm = np.convolve(r, np.ones(5), mode="same") / np.convolve(np.ones(len(r)), np.ones(5), mode="same")
    gone = np.nonzero(sm < float(np.max(word)) * 10 ** (-32 / 20))[0]
    return e + (int(gone[0]) if len(gone) else len(r)) * 0.01


def word_bounds(audio: Audio, s: float, e: float, lo_lim: float, hi_lim: float, gap_before: float = 1.0, gap_after: float = 1.0) -> tuple[float, float]:
    """Cut points for one heard word: the valleys towards its neighbours (never past their middles), then its sound plus padding inside them.

    Where a neighbour follows on with no pause (gap under RUN_ON_S), there is no real valley
    to find: the quietest moment can be inside the neighbour (the f of "after" in "aspirin
    after", played as "aspirin-af"). On that side the clip ends as in-story clips do, at the
    aligned edge plus CTX_PAD_BEFORE/AFTER.
    """
    # Only near the aligned edge: in running speech the quietest spot further out is inside the neighbour.
    lo = valley(audio, max(s - 0.15, min(lo_lim, s - 0.02)), s + 0.05, late=True, word=s)
    hi = valley(audio, max(e - 0.05, s + (e - s) * 0.5), min(e + 0.15, max(hi_lim, e + 0.02)))
    if hi - lo < 0.05:
        lo, hi = min(lo, s), max(hi, e)
    # Before a pause the aligner often ends a drawn-out word early ("me?" ending a question,
    # its vowel still sounding for a third of a second): follow the sound down instead.
    if hi_lim - e > 0.4:
        end = fade_end(audio, s, e, min(e + 0.6, hi_lim - 0.15))
        if end > hi:
            e, hi = end, end + PAD_S
    rs, re_ = refine(audio, max(s, lo), min(e, hi), lo, hi)
    a, b = max(lo, rs - PAD_S), min(hi, re_ + PAD_S)
    if gap_before < RUN_ON_S:
        a = max(a, s - CTX_PAD_BEFORE)
    if gap_after < RUN_ON_S:
        b = min(b, e + CTX_PAD_AFTER)
    return a, b


class Recognizer:
    """wav2vec2 (the aligner's own model) listening to a clip on its own: does it hear the word?"""

    def __init__(self):
        import torch
        import torchaudio

        self.torch = torch
        bundle = torchaudio.pipelines.WAV2VEC2_ASR_BASE_960H
        self.model = bundle.get_model().eval()
        self.labels = bundle.get_labels()

    def hear(self, x24: np.ndarray) -> str:
        from scipy.signal import resample_poly

        x = resample_poly(x24, 2, 3).astype(np.float32)
        x = np.concatenate([np.zeros(1600, np.float32), x, np.zeros(1600, np.float32)])
        with self.torch.inference_mode():
            em, _ = self.model(self.torch.from_numpy(x)[None])
        ids = em[0].argmax(-1).tolist()
        out, prev = [], None
        for i in ids:
            if i != prev and self.labels[i] not in ("-",):
                out.append(self.labels[i])
            prev = i
        return "".join(out).replace("|", " ").strip().lower()

    def similarity(self, x24: np.ndarray, word: str) -> float:
        heard = self.hear(x24)
        target = word.replace("-", "")
        return difflib.SequenceMatcher(None, target, heard.replace(" ", "")).ratio() - (0.15 if " " in heard else 0.0)


class Judge:
    """Whisper listening to a clip on its own. It hears clean single words reliably, and a bit of
    the next word comes out as an extra word ("tail of"), so it has the final say on a clip.

    Runs on the Mac's GPU with mlx-whisper (~50 ms a clip); a model name without a "/" uses
    faster-whisper on the CPU instead (several times slower). Clips are judged one at a time:
    with several in one window Whisper reads neighbours as a phrase ("french beans").
    """

    def __init__(self, model: str):
        self.name = model
        if "/" in model:
            import mlx_whisper

            self.mlx = mlx_whisper
        else:
            from faster_whisper import WhisperModel

            self.mlx = None
            self.model = WhisperModel(model, device="cpu", compute_type="int8")

    def hear(self, x24: np.ndarray) -> str:
        from scipy.signal import resample_poly

        x = resample_poly(x24, 2, 3).astype(np.float32)
        x = np.concatenate([np.zeros(8000, np.float32), x, np.zeros(8000, np.float32)])
        if self.mlx:
            r = self.mlx.transcribe(x, path_or_hf_repo=self.name, language="en", condition_on_previous_text=False, temperature=0.0, without_timestamps=True)
            return r["text"].strip()
        segs, _ = self.model.transcribe(x, language="en", beam_size=5, without_timestamps=True, condition_on_previous_text=False)
        return " ".join(sg.text for sg in segs).strip()

    def words(self, x24: np.ndarray) -> list[tuple[str, float, float]]:
        """The words Whisper hears in a clip, with their times in the clip (seconds)."""
        from scipy.signal import resample_poly

        x = resample_poly(x24, 2, 3).astype(np.float32)
        x = np.concatenate([np.zeros(8000, np.float32), x, np.zeros(8000, np.float32)])
        if self.mlx:
            r = self.mlx.transcribe(x, path_or_hf_repo=self.name, language="en", condition_on_previous_text=False, temperature=0.0, word_timestamps=True)
            ws = [(w["word"], w["start"], w["end"]) for sg in r["segments"] for w in sg.get("words", [])]
        else:
            segs, _ = self.model.transcribe(x, language="en", beam_size=5, word_timestamps=True, condition_on_previous_text=False)
            ws = [(w.word, w.start, w.end) for sg in segs for w in sg.words or []]
        return [(w.strip(), a - 0.5, b - 0.5) for w, a, b in ws]

    @staticmethod
    def same(word: str, heard: str, name: bool = False) -> bool:
        """Heard as exactly this one word. Whisper can't know how made-up names are spelled, so names need only be close.

        A word that sounds the same is the word too: a clip can't say which spelling was meant, so
        Whisper wrote "There." for every clean take of "their" and "sweet" for "suite", no take was
        ever heard as the word, and the clip a tap played was one nobody had listened to."""
        flat = lambda t: re.sub(r"[^a-z0-9']", "", unicodedata.normalize("NFKC", t).lower().replace("’", "'"))
        if not heard or len(heard.split()) != 1:
            return False
        a, b = flat(heard), flat(word).replace("-", "")
        if a == b or homophones(a, b) or (name and difflib.SequenceMatcher(None, a, b).ratio() >= 0.6):
            return True
        # Part by part, for a hyphened word: "Co-Traveller" heard as "Co-traveler".
        wp, hp = word.split("-"), heard.split("-")
        return len(wp) > 1 and len(wp) == len(hp) and all(flat(h) == flat(w) or homophones(flat(h), flat(w)) for w, h in zip(wp, hp))


class Judges:
    """A quick model screens every try; a second, larger one must agree before a clip is kept
    (the quick one lets a trailing scrap of the next word through: "veryf" as "very")."""

    def __init__(self, models: list[str]):
        self.judges = [Judge(m) for m in models]

    def accepts(self, word: str, x: np.ndarray, name: bool) -> bool:
        return all(Judge.same(word, j.hear(x), name) for j in self.judges)

    def level(self, word: str, x: np.ndarray, name: bool) -> int:
        """2: heard as just this word by every judge; 1: the quick judge hears the word in
        it, with a scrap of a neighbour ("tale of"); 0: the word can't be heard in it."""
        heard = self.judges[0].hear(x)
        if Judge.same(word, heard, name):
            return 2 if all(Judge.same(word, j.hear(x), name) for j in self.judges[1:]) else 1
        return 1 if any(Judge.same(word, t, name) for t in heard.split()) else 0


class JudgeCache:
    """Whisper's verdicts on word list clips, saved as they come so a cut-off build carries on."""

    def __init__(self, path: Path | None):
        self.path = path
        self.seen: dict[str, bool] = {}
        self.new = 0
        if path and path.exists():
            try:
                self.seen = json.loads(path.read_text())
            except (OSError, ValueError):
                pass

    def accepts(self, judge: "Judges", audio: "Audio", word: str, c: "Instance", trim: float, name: bool) -> bool:
        # CUTS: how clips are cut (word_bounds); a verdict on an older cut doesn't count.
        key = f"{CUTS}|{word}|{c.s:.3f}|{c.e:.3f}|{trim}"
        if key not in self.seen:
            self.seen[key] = judge.accepts(word, word_clip(audio, c, trim), name)
            self.new += 1
            if self.new % 200 == 0:
                self.save()
        return self.seen[key]

    def save(self) -> None:
        if self.path:
            write_atomic(self.path, json.dumps(self.seen).encode())


class ScoreCache:
    """Each take's pitch and how well the recognizer hears the word in it, saved as they come: a pack
    made again from the same audiobook ("Redo") measures only the takes it has not measured before."""

    def __init__(self, path: Path | None, samples: int = 0):
        self.path = path
        self.samples = samples  # the audiobook's length: another recording in the same folder shares nothing
        self.seen: dict[str, float] = {}
        self.new = 0
        if path and path.exists():
            try:
                self.seen = json.loads(path.read_text())
            except (OSError, ValueError):
                pass

    def get(self, what: str, c: "Instance", measure) -> float:
        # Everything word_clip cuts by, exactly: the same key is the same clip.
        key = f"{CUTS}|{self.samples}|{what}|{c.word}|{c.s!r}|{c.e!r}|{c.lo_lim!r}|{c.hi_lim!r}|{c.gap_before!r}|{c.gap_after!r}"
        if key not in self.seen:
            self.seen[key] = measure()
            self.new += 1
            if self.new % 2000 == 0:
                self.save()
        return self.seen[key]

    def save(self) -> None:
        if self.path and self.new:
            write_atomic(self.path, json.dumps(self.seen).encode())


def judge_word(audio: Audio, judge: Judges, word: str, name: bool, cands: list[Instance], cache: JudgeCache | None = None) -> list[tuple[int, float]]:
    """Word list: (candidate number, end trim) of 1 + ALTS candidates, the ones Whisper hears as
    the word first. Whisper only orders them: a word the narrator says always gets a clip.

    The first JUDGE_TRIES candidates are listened to. While none of them is heard as just the
    word, the rest (up to MORE_TRIES) are too, until one is: a word said a hundred times was
    given up on after its four best-ranked takes, and the clip a tap played was one of those."""
    good: list[tuple[int, float]] = []
    for i, c in enumerate(cands):
        if len(good) > ALTS or (i >= JUDGE_TRIES and good):
            break
        for trim in (0.0, 0.04):
            ok = cache.accepts(judge, audio, word, c, trim, name) if cache else judge.accepts(word, word_clip(audio, c, trim), name)
            if ok:
                good.append((i, trim))
                break
    clean = len(good)
    taken = {i for i, _ in good}
    good += [(i, 0.0) for i in range(len(cands)) if i not in taken][: 1 + ALTS - len(good)]
    return good, clean


def trim_context(audio: Audio, judge: Judge, word: str, name: bool, lo: float, hi: float) -> tuple[tuple[float, float], bool]:
    """In context: if Whisper hears the word with a neighbour ("tale of"), cut at its own word
    boundary (snapped to the quietest point within 40 ms) and check again.
    Returns the cut and whether it is heard as just the word; an unclean cut keeps the original."""
    ws = judge.words(audio.get(lo, hi))
    if Judge.same(word, " ".join(w for w, _, _ in ws), name):
        return (lo, hi), True
    mine = [(a, b) for w, a, b in ws if Judge.same(word, w, name)]
    if len(mine) != 1:
        return (lo, hi), False
    a, b = lo + mine[0][0] - 0.03, lo + mine[0][1] + 0.05
    a = valley(audio, max(lo, a - 0.04), min(hi, a + 0.04), late=True)
    b = valley(audio, max(lo, b - 0.04), min(hi, b + 0.04))
    a, b = max(lo, a), min(hi, b)
    if b - a < 0.08:
        return (lo, hi), False
    if Judge.same(word, judge.hear(audio.get(a, b)), name):
        return (a, b), True
    return (lo, hi), False


def judge_context(audio: Audio, judge: Judges, word: str, name: bool, lo: float, hi: float, prev_lim: float, next_lim: float) -> tuple[tuple[float, float], int]:
    """In context: the best of a few cuts around the word and its level (see Judges.level).

    A word read as part of a sentence is rarely clean on its own, and as read in the
    story that is fine: a level 1 clip (the word with a scrap of a neighbour) plays.
    Level 0 clips are kept too, for a grown-up to switch on in Fix words.
    """
    best, best_level = (lo, hi), 0
    for dlo, dhi in ((0, 0), (-0.05, 0), (0, -0.04), (-0.05, -0.04), (0, 0.05)):
        a, b = max(prev_lim, lo + dlo), min(next_lim, hi + dhi)
        if b - a < 0.05:
            continue
        lv = judge.level(word, audio.get(a, b), name)
        if lv > best_level:
            best, best_level = (a, b), lv
        if lv == 2:
            break
    return best, best_level


_recognizer: Recognizer | None = None


def recognizer() -> Recognizer:
    global _recognizer
    if _recognizer is None:
        _recognizer = Recognizer()
    return _recognizer


def median_f0(x: np.ndarray) -> float:
    """Median pitch of the voiced part of a clip, 0 if none."""
    import librosa

    if len(x) < SR * 0.08:
        return 0.0
    f0 = librosa.yin(x, fmin=65, fmax=450, sr=SR, frame_length=1024, hop_length=240)
    r = frame_rms(x)[: len(f0)]
    if len(r) < len(f0):
        f0 = f0[: len(r)]
    voiced = f0[(r > np.max(r) * 0.25) & (f0 > 66) & (f0 < 445)]
    return float(np.median(voiced)) if len(voiced) >= 3 else 0.0


def instances(twords: list[dict], quoted: dict[int, bool], wanted: set[str] | None) -> dict[str, list[Instance]]:
    """Every heard instance of every wanted word, with the pauses around it. Hyphenated words also match two heard words."""
    out: dict[str, list[Instance]] = {}

    def add(n: str, i: int, j: int) -> None:
        if wanted is not None and n not in wanted:
            return
        before = twords[i]["s"] - twords[i - 1]["e"] if i > 0 else 1.0
        after = twords[j + 1]["s"] - twords[j]["e"] if j + 1 < len(twords) else 1.0
        p = min(twords[k]["p"] for k in range(i, j + 1))
        lo_lim = (twords[i - 1]["s"] + twords[i - 1]["e"]) / 2 if i > 0 else twords[i]["s"] - 0.5
        hi_lim = (twords[j + 1]["s"] + twords[j + 1]["e"]) / 2 if j + 1 < len(twords) else twords[j]["e"] + 0.5
        out.setdefault(n, []).append(Instance(n, twords[i]["s"], twords[j]["e"], p, max(0.0, before), max(0.0, after), quoted.get(i, False), lo_lim, hi_lim))

    for i, w in enumerate(twords):
        n = norm(w["w"])
        if n:
            add(n, i, i)
        if i + 1 < len(twords):
            n2 = norm(w["w"]) + "-" + norm(twords[i + 1]["w"])
            if twords[i + 1]["s"] - w["e"] < 0.25:
                add(n2, i, i + 1)
    return out


def pauses(audio: Audio, s: float, e: float) -> tuple[float, float]:
    """Measured silence (seconds, up to 0.3) just before and just after a word's sound."""
    r = frame_rms(audio.get(s - 0.3, e + 0.3))
    if len(r) < 40:
        return 0.0, 0.0
    a, b = 30, max(31, len(r) - 30)
    peak = float(np.max(r[a:b]))
    loud = r > peak * 10 ** (-30 / 20)
    inside = np.nonzero(loud[a - 5 : b + 10])[0]
    if not len(inside):
        return 0.0, 0.0
    first, last = a - 5 + inside[0], a - 5 + inside[-1]
    before = 0
    while first - before - 1 >= 0 and not loud[first - before - 1]:
        before += 1
    after = 0
    while last + after + 1 < len(r) and not loud[last + after + 1]:
        after += 1
    return before * 0.01, after * 0.01


def score_instances(audio: Audio, cands: list[Instance], narrator_f0: float, top: int = 12, cache: ScoreCache | None = None) -> list[Instance]:
    """Rank one word's instances: confident alignment, a pause after it, a typical length, the narrator's own pitch."""
    if not cands:
        return []
    durs = np.array([c.e - c.s for c in cands])
    med = float(np.median(durs))
    for c in cands:
        d = c.e - c.s
        r = d / med if med > 0 else 1.0
        c.feats = {
            "align": 2.0 * c.p,
            "after": 1.2 * min(c.gap_after, 0.3) / 0.3,
            "before": 0.6 * min(c.gap_before, 0.25) / 0.25,
            "length": 0.8 * min(r, 1.3) - 1.0 * max(0.0, r - 1.8) - (1.5 if d < 0.12 else 0.0),
            "quoted": -0.7 if c.quoted else 0.0,
        }
        c.score = sum(c.feats.values())
    cands.sort(key=lambda c: -c.score)
    # The front runners are cut and listened to: a character voice sits far from the
    # narrator's usual pitch, and a clip the recognizer can't hear as the word (a bit
    # of the next word in it, a swallowed ending) loses.
    cache = cache or ScoreCache(None)
    for c in cands[:top]:
        x = functools.cache(lambda c=c: word_clip(audio, c))  # cut only when something has to be measured
        # Pauses measured in the audio, not the aligner's gaps (which can be invented).
        pb, pa = pauses(audio, c.s, c.e)
        c.feats["after"] = 1.5 * min(pa, 0.25) / 0.25
        c.feats["before"] = 1.0 * min(pb, 0.2) / 0.2
        if narrator_f0 > 0:
            c.f0 = cache.get("f0", c, lambda: median_f0(x()))
            off = abs(math.log2(c.f0 / narrator_f0)) if c.f0 > 0 else 0.3
            c.feats["pitch"] = -2.5 * max(0.0, off - 0.2)
        c.heard = cache.get("heard", c, lambda: recognizer().similarity(x(), c.word))
        c.feats["heard"] = 4.0 * c.heard
        c.score = sum(c.feats.values())
    cands[:top] = sorted(cands[:top], key=lambda c: -c.score)
    return cands


def narrator_pitch(audio: Audio, twords: list[dict], n: int = 300) -> float:
    rng = np.random.default_rng(1)
    picks = rng.choice(len(twords), size=min(n, len(twords)), replace=False) if twords else []
    f0s = [median_f0(audio.get(twords[i]["s"], twords[i]["e"])) for i in picks if twords[i]["e"] - twords[i]["s"] > 0.15]
    f0s = [f for f in f0s if f > 0]
    return float(np.median(f0s)) if f0s else 0.0


# ---------- rendering clips ----------


def word_clip(audio: Audio, inst: Instance, trim: float = 0.0) -> np.ndarray:
    """The clip for one instance; trim (seconds) cuts its end earlier."""
    s, e = word_bounds(audio, inst.s, inst.e, inst.lo_lim, inst.hi_lim, inst.gap_before, inst.gap_after)
    x = audio.get(s, max(s + 0.05, e - trim)).copy()
    x = normalize_level(x)
    f = int(FADE_S * SR)
    if len(x) > 2 * f:
        ramp = np.linspace(0, 1, f, dtype=np.float32)
        x[:f] *= ramp
        x[-f:] *= ramp[::-1]
    return x


def normalize_level(x: np.ndarray) -> np.ndarray:
    r = frame_rms(x)
    if not len(r):
        return x
    loud = r[r > np.max(r) * 0.2]
    rms = float(np.sqrt(np.mean(loud**2))) if len(loud) else float(np.max(r))
    gain = 10 ** (TARGET_RMS_DB / 20) / max(rms, 1e-4)
    peak = float(np.max(np.abs(x))) or 1.0
    gain = min(gain, 0.89 / peak, 8.0)
    return x * gain


def encode(x: np.ndarray, path: Path, bitrate: str) -> None:
    pcm = (np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes()
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "-", "-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart", str(path)],
        input=pcm,
        check=True,
    )


def pack_clips(clips: list[np.ndarray], out: Path, prefix: str, files: list[str]) -> list[list[int]]:
    """Concatenate clips into files of CLIPS_PER_FILE with silence between; returns a [file, start ms, length ms] per clip."""
    refs: list[list[int]] = []
    gap = np.zeros(int(GAP_S * SR), dtype=np.float32)
    for c0 in range(0, len(clips), CLIPS_PER_FILE):
        chunk = clips[c0 : c0 + CLIPS_PER_FILE]
        name = f"{prefix}-{len(files):03d}.m4a"
        fileno = len(files)
        files.append(name)
        pieces = [gap]
        pos = len(gap)
        for c in chunk:
            refs.append([fileno, round(pos / SR * 1000), round(len(c) / SR * 1000)])
            pieces += [c, gap]
            pos += len(c) + len(gap)
        encode(np.concatenate(pieces), out / name, "64k")
    return refs


# ---------- building a pack ----------


def load_units(path: Path) -> dict:
    return json.loads(path.read_text("utf-8"))


def build(
    work: Path, units_path: Path, out: Path, match: str, all_words: bool, source: str | None, judge_model: str | None = None, verify_context: str = "none"
) -> dict:
    audio = Audio(work)
    book = load_units(units_path)
    units = book["units"]
    tr = json.loads((work / "transcript.json").read_text())
    twords = tr["words"]
    book_vocab = {w["n"] for u in units for w in u["words"] if w["n"]}
    # The book's names (found from capitals), names marked by hand on the reading report (the
    # worker adds them to units.json), and names the narrator says that Whisper spells differently.
    names = sorted(set(book.get("names", [])) | set(heard_names(twords, book_vocab)))
    book["names"] = names
    fixed = fix_names(twords, book_vocab, names)
    build_id = time.strftime("%y%m%d%H%M")
    out.mkdir(parents=True, exist_ok=True)
    for old in list(out.glob("*.m4a")) + list(out.glob("context-*.json")):
        old.unlink()
    files: list[str] = []
    report: dict = {"names_fixed": fixed, "transcript_words": len(twords)}

    # In context: align the book to the transcript first; it also tells which heard words are dialogue.
    # "story": the book's text is what the audiobook reads; "words": it isn't (a graphic novel
    # next to the novel's audiobook); "auto" decides by how much of the book lines up.
    aligned = align_book(units, twords) if match != "words" else None
    quoted: dict[int, bool] = {}
    if aligned:
        for u, row in enumerate(aligned):
            for k, a in enumerate(row):
                if a:
                    quoted[a[2]] = units[u]["words"][k]["q"]
        n_words = sum(len(r) for r in aligned)
        n_ok = sum(1 for r in aligned for a in r if a)
        report["context_aligned"] = f"{n_ok}/{n_words}"
        if match == "auto" and n_ok < AUTO_STORY_SHARE * n_words:
            print(f"  only {n_ok}/{n_words} book words line up with the audiobook: making word clips only", file=sys.stderr)
            aligned, quoted = None, {}
    report["match"] = "story" if aligned else "words"

    # Word list.
    first_seen: dict[str, int] = {}
    for u in units:
        for w in u["words"]:
            if w["n"] and w["n"] not in first_seen:
                first_seen[w["n"]] = len(first_seen)
    wanted = None if all_words else set(first_seen) | {w.replace("-", "") for w in first_seen if "-" in w}
    inst = instances(twords, quoted, wanted)
    # Hyphenated book words heard as one word ("sand-bank" -> "sandbank").
    for w in first_seen:
        if "-" in w and w.replace("-", "") in inst:
            inst.setdefault(w, []).extend(Instance(w, c.s, c.e, c.p, c.gap_before, c.gap_after, c.quoted, c.lo_lim, c.hi_lim) for c in inst[w.replace("-", "")])
    f0 = narrator_pitch(audio, twords)
    report["narrator_f0"] = round(f0, 1)
    # Every word the narrator says gets a clip, short words too (narrator for nearly every tap).
    order = sorted(inst, key=lambda w: first_seen.get(w, 10**9))
    best: list[np.ndarray] = []
    alts: list[tuple[str, np.ndarray]] = []
    chosen: dict[str, list[Instance]] = {}
    names = set(book.get("names", []))
    clips: dict[str, list[np.ndarray]] = {}
    rejected = 0
    jobs: list[tuple[str, bool, list[Instance]]] = []
    scores = ScoreCache(work / "scored.json", len(audio.pcm))
    # Words whose first clip Whisper heard as just that word.
    clean_words: set[str] = set()
    for w in order:
        ranked = score_instances(audio, inst[w], f0, cache=scores)
        # Forced alignment gives one-letter words ("I", "a") a sliver; refine() widens it when cut.
        usable = [c for c in ranked[:12] if c.p >= 0.3 and c.e - c.s >= (0.03 if len(w) == 1 else 0.08)] or ranked[:12]
        # Clips the aligner's own model can make out go first.
        ranked = sorted(usable, key=lambda c: c.heard < MIN_HEARD)
        if ranked:
            jobs.append((w, w in names, ranked[:MORE_TRIES]))
    scores.save()
    judge = Judges(judge_model.split(",")) if judge_model else None
    cache = JudgeCache(work / "judged.json")
    started = time.time()
    for n, (w, name, cands) in enumerate(jobs):
        good, clean = judge_word(audio, judge, w, name, cands, cache) if judge else ([(i, 0.0) for i in range(min(len(cands), 1 + ALTS))], 0)
        if clean:
            clean_words.add(w)
        if n % 200 == 199:
            print(f"  word list: {n + 1}/{len(jobs)} words judged", file=sys.stderr)
        if not good:
            rejected += 1
            continue
        chosen[w] = [cands[i] for i, _ in good]
        clips[w] = [word_clip(audio, cands[i], trim) for i, trim in good]
        for (i, trim) in good:
            cands[i].feats["trim"] = trim
    cache.save()
    report["judge_rejected"] = rejected
    print(f"  word list judged in {(time.time() - started) / 60:.1f} min", file=sys.stderr)
    words_order = list(chosen)
    best_refs = pack_clips([clips[w][0] for w in words_order], out, f"w{build_id}", files)
    alt_list = [(w, x) for w in words_order for x in clips[w][1:]]
    alt_refs = pack_clips([x for _, x in alt_list], out, f"a{build_id}", files)
    words_index: dict[str, list[list[int]]] = {w: [best_refs[i]] for i, w in enumerate(words_order)}
    for (w, _), ref in zip(alt_list, alt_refs):
        words_index[w].append(ref)
    missing = sorted(w for w in first_seen if w not in words_index and w not in FUNCTION_WORDS)
    report["word_list"] = f"{len(words_index)} words with clips, {len(missing)} without"
    report["words_without_clip"] = missing[:300]
    picks = {w: [{"s": c.s, "e": c.e, "score": round(c.score, 2), **{k: round(v, 2) for k, v in c.feats.items()}} for c in chosen[w]] for w in words_order}

    index: dict = {
        "version": 1,
        "made": int(time.time() * 1000),
        "match": report["match"],
        "files": files,
        "words": words_index,
        "clean": sorted(clean_words & set(words_index)),
    }
    if source:
        index["source"] = source

    # In context: the audiobook cut into ~45 s files at pauses; each aligned word is a slice of one.
    if aligned:
        ctx_units, seg_count, ctx_rejected = context_pack(audio, units, aligned, out, build_id, files, judge, names, verify_context)
        report["context_unclear"] = ctx_rejected
        name = f"context-{build_id}.json"
        (out / name).write_text(json.dumps({"version": 1, "units": ctx_units}, separators=(",", ":")))
        index["context"] = name
        report["context_files"] = seg_count

    index["files"] = files
    (out / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    (work / "picks.json").write_text(json.dumps(picks, indent=0))
    (out / "report.json").write_text(json.dumps(report, indent=1))
    size = sum(f.stat().st_size for f in out.iterdir() if f.is_file())
    report["pack_mb"] = round(size / 1e6, 2)
    print(json.dumps({k: v for k, v in report.items() if k != "words_without_clip"}, indent=1), file=sys.stderr)
    return report


def context_pack(audio: Audio, units: list[dict], aligned: list, out: Path, build_id: str, files: list[str], judge: Judges | None, names: set[str], verify: str):
    # Every aligned word with its neighbours' times, in audio order.
    flat = sorted(((a[0], a[1], u, k) for u, row in enumerate(aligned) for k, a in enumerate(row) if a), key=lambda x: x[0])
    clip_of: dict[tuple[int, int], tuple[float, float]] = {}
    # The aligned word plus a little either side, never past the middle of a neighbour. Tried on
    # 150 words from running speech (see retime): snapping to quiet points, padding more or
    # trimming tighter all came out the same or worse than this.
    mid = lambda i: (flat[i][0] + flat[i][1]) / 2
    for i, (s, e, u, k) in enumerate(flat):
        lo = max(s - CTX_PAD_BEFORE, mid(i - 1) if i > 0 else s - 1)
        hi = min(e + CTX_PAD_AFTER, mid(i + 1) if i + 1 < len(flat) else e + 1)
        clip_of[(u, k)] = (lo, max(hi, lo + 0.05))
    # Words cut out of fast speech often carry part of a neighbour or lose an edge; Whisper
    # grades each clip (2 clean, 1 word heard with a scrap of a neighbour, 0 not heard).
    # Level 0 clips don't play (the word list or computer voice does) unless a grown-up says so.
    rejected = 0
    level_of: dict[tuple[int, int], int] = {}
    clean_at: set[tuple[int, int]] = set()
    if judge and verify == "trim":
        # Every in-story clip: trim a neighbour's scrap where Whisper can place the word, and mark
        # the clips heard as just the word (the reader prefers those, or a clean word-list clip).
        started = time.time()
        quick = judge.judges[0]
        for n, (_, _, u, k) in enumerate(flat):
            w = units[u]["words"][k]["n"]
            got, ok = trim_context(audio, quick, w, w in names, *clip_of[(u, k)])
            clip_of[(u, k)] = got
            if ok:
                clean_at.add((u, k))
            if n % 1000 == 999:
                el = time.time() - started
                print(f"  in context: {n + 1}/{len(flat)} trimmed, ~{el / (n + 1) * (len(flat) - n - 1) / 60:.0f} min left", file=sys.stderr)
        print(f"  {len(flat)} in-context clips checked in {(time.time() - started) / 60:.1f} min: {len(clean_at)} heard as just the word", file=sys.stderr)
    elif judge and verify != "none":
        keys = [
            (u, k)
            for (s, e, u, k) in flat
            # As read in the story, short words like "the" play too when Whisper can hear them.
            if verify == "all" or units[u]["words"][k]["q"]
        ]
        pos = {(u, k): i for i, (_, _, u, k) in enumerate(flat)}
        jobs = []
        for key in keys:
            i = pos[key]
            lo, hi = clip_of[key]
            prev_lim = (flat[i - 1][0] + flat[i - 1][1]) / 2 if i > 0 else lo - 0.2
            next_lim = (flat[i + 1][0] + flat[i + 1][1]) / 2 if i + 1 < len(flat) else hi + 0.2
            w = units[key[0]]["words"][key[1]]["n"]
            jobs.append((w, w in names, lo, hi, prev_lim, next_lim))
        started = time.time()
        for n, (key, job) in enumerate(zip(keys, jobs)):
            got, lv = judge_context(audio, judge, *job)
            if n % 1000 == 999:
                el = time.time() - started
                print(f"  in context: {n + 1}/{len(keys)} judged, ~{el / (n + 1) * (len(keys) - n - 1) / 60:.0f} min left", file=sys.stderr)
            clip_of[key] = got
            level_of[key] = lv
            rejected += lv == 0
        counts = [sum(1 for v in level_of.values() if v == lv) for lv in (2, 1, 0)]
        print(f"  {len(keys)} in-context clips judged in {(time.time() - started) / 60:.1f} min: {counts[0]} clean, {counts[1]} with a scrap of a neighbour, {counts[2]} unclear", file=sys.stderr)
    # Cut points between words, roughly every SEGMENT_S seconds.
    spans = sorted(clip_of.values())
    segments: list[tuple[float, float]] = []
    i = 0
    while i < len(spans):
        start = spans[i][0]
        j = i
        while j + 1 < len(spans) and spans[j + 1][1] - start <= SEGMENT_S:
            j += 1
        # Prefer to end at the longest pause in the last third.
        best_j, best_gap = j, -1.0
        for m in range(j, i, -1):
            if spans[m][1] - start < SEGMENT_S * 0.66:
                break
            gap = spans[m + 1][0] - spans[m][1] if m + 1 < len(spans) else 9.9
            if gap > best_gap:
                best_j, best_gap = m, gap
        end = max(sp[1] for sp in spans[i : best_j + 1])
        segments.append((start, end))
        i = best_j + 1
    # Level: one gain for the whole book, matched to the word list clips.
    sample = np.concatenate([audio.get(s, e) for s, e in spans[:: max(1, len(spans) // 400)]]) if spans else np.zeros(1)
    r = frame_rms(sample)
    loud = r[r > np.max(r) * 0.2] if len(r) else r
    gain = 10 ** (TARGET_RMS_DB / 20) / max(float(np.sqrt(np.mean(loud**2))) if len(loud) else 1.0, 1e-4)
    gain = min(gain, 8.0)
    seg_files: list[int] = []
    starts = [s for s, _ in segments]
    for n, (s, e) in enumerate(segments):
        name = f"c{build_id}-{n:04d}.m4a"
        seg_files.append(len(files))
        files.append(name)
        x = audio.get(s, e) * gain
        peak = float(np.max(np.abs(x))) if len(x) else 1.0
        if peak > 0.97:
            x = x * (0.97 / peak)
        encode(x, out / name, "48k")
    ctx_units = []
    for u, unit in enumerate(units):
        clips: list = []
        for k in range(len(unit["words"])):
            c = clip_of.get((u, k))
            if not c:
                clips.append(0)
                continue
            seg = max(0, bisect_left(starts, c[0] + 1e-6) - 1)
            s0, e0 = segments[seg]
            if c[0] < s0 - 1e-3 or c[1] > e0 + 1e-3:
                clips.append(0)
                continue
            clip = [seg_files[seg], round((c[0] - s0) * 1000), round((c[1] - c[0]) * 1000)]
            # A fourth number: 0 a clip Whisper couldn't hear the word in, 2 one it heard as just the word.
            if level_of.get((u, k), 2) == 0:
                clip.append(0)
            elif (u, k) in clean_at:
                clip.append(2)
            clips.append(clip)
        # "q": the words inside quotation marks (dialogue), which always play as read on the page.
        ctx_units.append({"key": unit["key"], "words": [w["n"] for w in unit["words"]], "clips": clips, "q": [k for k, w in enumerate(unit["words"]) if w["q"]]})
    return ctx_units, len(segments), rejected


# ---------- listening sample ----------


def sample(pack: Path, units_path: Path, out: Path, words: list[str], context_n: int) -> None:
    """A WAV to listen to: some word list clips, then in-context clips from dialogue."""
    index = json.loads((pack / "index.json").read_text())
    cache: dict[int, np.ndarray] = {}

    def file_pcm(n: int) -> np.ndarray:
        if n not in cache:
            cache[n] = decode(pack / index["files"][n]).astype(np.float32) / 32768.0
        return cache[n]

    def cut(ref) -> np.ndarray:
        f, s, ln = ref
        return file_pcm(f)[int(s * SR / 1000) : int((s + ln) * SR / 1000)]

    pause = np.zeros(int(0.55 * SR), dtype=np.float32)
    pieces = []
    lines = ["Word list (same clip every time):"]
    for w in words:
        if w in index["words"]:
            pieces += [cut(index["words"][w][0]), pause]
            lines.append(f"  {w}")
    if index.get("context"):
        ctx = json.loads((pack / index["context"]).read_text())
        units = load_units(units_path)["units"]
        lines.append("In context (dialogue words, as read in the story):")
        shown = 0
        for u, unit in enumerate(ctx["units"]):
            for k, c in enumerate(unit["clips"]):
                bw = units[u]["words"][k]
                if c and bw["q"] and bw["n"] not in FUNCTION_WORDS and len(bw["n"]) > 3 and shown < context_n:
                    pieces += [cut(c), pause]
                    lines.append(f"  {bw['t']} (unit {u}, word {k})")
                    shown += 1
    x = np.concatenate(pieces) if pieces else pause
    import soundfile as sf

    sf.write(out, x, SR)
    out.with_suffix(".txt").write_text("\n".join(lines) + "\n")
    print("\n".join(lines), file=sys.stderr)


# ---------- upload ----------


def http(method: str, url: str, data: bytes | None = None, ctype: str | None = None, timeout: int = 300, tries: int = 5) -> bytes:
    """One request to the book server, made by curl.

    Under launchd, macOS keeps this venv's Python off the local network (it was never given
    Local Network access) but lets the curl it starts through, so the narrator worker can run
    as a LaunchAgent without changing privacy settings. HTTP errors raise OSError.

    A transfer that stalls (under 20 kB/s for 30 s; seen with a busy server, 2026-10-24) is
    dropped and tried again from scratch here, not with curl's --retry: that appends the
    retried body to what already arrived, which doubled part of a downloaded chunk.
    """
    cmd = ["/usr/bin/curl", "-sS", "--fail-with-body", "-m", str(timeout), "--speed-limit", "20000", "--speed-time", "30", "-X", method]
    if ctype:
        cmd += ["-H", f"Content-Type: {ctype}"]
    if data is not None:
        cmd += ["--data-binary", "@-"]
    for attempt in range(tries):
        r = subprocess.run(cmd + [url], input=data, capture_output=True)
        if r.returncode == 0:
            return r.stdout
        # 22: the server answered with an error (4xx/5xx); a 4xx won't change on a retry.
        if r.returncode == 22 and re.search(rb'"error"', r.stdout or b"") and not re.search(rb"50\d", r.stderr or b""):
            break
        time.sleep(min(30, 2 * 2**attempt))
    raise OSError(f"{method} {url}: {(r.stdout or r.stderr).decode(errors='replace').strip()[:300]} (curl exit {r.returncode})")


def upload(pack: Path, server: str, book: str) -> None:
    """PUT the pack's files to the book server (audio first, index.json last), then drop files of older packs."""
    index = json.loads((pack / "index.json").read_text())
    names = list(index["files"]) + ([index["context"]] if index.get("context") else []) + ["index.json"]
    base = f"{server.rstrip('/')}/api/books/{book}/narrator/"
    title = json.loads(http("GET", f"{server.rstrip('/')}/api/books/{book}")).get("title")
    print(f"uploading {len(names)} files to {title!r}", file=sys.stderr)
    for n in names:
        http("PUT", base + n, (pack / n).read_bytes(), "application/json" if n.endswith(".json") else "audio/mp4")
    print(http("POST", base + "prune", b"{}", "application/json").decode(), file=sys.stderr)


# ---------- CLI ----------


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("prepare", help="check for DRM and decode the audiobook")
    p.add_argument("--audio", nargs="+", required=True)
    p.add_argument("--work", type=Path, required=True)
    p = sub.add_parser("transcribe", help="Whisper with word timestamps")
    p.add_argument("--work", type=Path, required=True)
    p.add_argument("--units", type=Path, help="book units (for the names in Whisper's prompt)")
    p.add_argument("--names", nargs="*", default=[], help="extra names to spell right")
    p.add_argument("--model", default=TRANSCRIBE_MODEL, help="an mlx-community/... model runs on the GPU; a faster-whisper name (distil-large-v3) on the CPU via WhisperX")
    p.add_argument("--align-model", default="WAV2VEC2_ASR_LARGE_LV60K_960H", help="wav2vec2 model for word timings")
    p.add_argument("--no-retime", action="store_true", help="leave re-timing to a separate `retime` run")
    p = sub.add_parser("retime", help="re-time an existing transcript's words with MMS_FA (transcribe does this itself)")
    p.add_argument("--work", type=Path, required=True)
    p = sub.add_parser("build", help="choose clips and write the pack")
    p.add_argument("--work", type=Path, required=True)
    p.add_argument("--units", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument(
        "--match",
        choices=("story", "words", "auto"),
        default="auto",
        help="story: the book's text is what the audiobook reads (words play as read on the page); words: it isn't, word clips only; auto: story if most of the book lines up",
    )
    p.add_argument("--all-words", action="store_true", help="clips for every heard word, not just the book's")
    p.add_argument("--source", help="audiobook name, shown to grown-ups")
    p.add_argument("--judge", default=DEFAULT_JUDGES, help="comma-separated Whisper models that must all hear each clip as its word ('' to skip)")
    p.add_argument("--verify-context", choices=("trim", "all", "dialogue", "none"), default="none", help="which in-context clips the judge grades (graded 'unclear' ones only play when a grown-up switches them on)")
    p = sub.add_parser("sample", help="render a listening sample")
    p.add_argument("--pack", type=Path, required=True)
    p.add_argument("--units", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--words", nargs="*", default=[])
    p.add_argument("--context", type=int, default=12)
    p = sub.add_parser("upload", help="send a pack to the book server")
    p.add_argument("--pack", type=Path, required=True)
    p.add_argument("--server", required=True)
    p.add_argument("--book", required=True)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "prepare":
            prepare(a.audio, a.work)
        elif a.cmd == "transcribe":
            names = list(a.names)
            if a.units:
                names = sorted(set(names) | set(load_units(a.units).get("names", [])))
            transcribe(a.work, names, a.model, a.align_model, then_retime=not a.no_retime)
        elif a.cmd == "retime":
            retime(a.work)
        elif a.cmd == "build":
            build(a.work, a.units, a.out, a.match, a.all_words, a.source, a.judge or None, a.verify_context)
        elif a.cmd == "sample":
            sample(a.pack, a.units, a.out, a.words, a.context)
        elif a.cmd == "upload":
            upload(a.pack, a.server, a.book)
    except NarratorError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
