#!/usr/bin/env python3
"""Keep the README's phonics lists and their sound samples in step with the app.

  python3 scripts/readme_phonics.py            rewrite both lists in README.md and docs/sounds/*.mp3
  python3 scripts/readme_phonics.py --check    exit 1 if README.md is out of date (no files written)

The patterns and sounds come from src/lib/phonics.ts; the samples are cut from the built-in pack
(public/phonograms, made by tools/phonics/clips.py synth), one MP3 per sound with a little quiet
either side so a very short sound such as "t" is not clipped when a browser starts playing.

GitHub strips audio players from READMEs, so each sound links to its MP3 through jsDelivr, which
serves files from a public GitHub repo with an audio type a browser plays (GitHub itself sends them
as downloads). jsDelivr caches a branch for up to 12 hours, so a changed sound can take that long to
show. Needs ffmpeg (with libmp3lame) to write the samples.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import wave
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
README = REPO / "README.md"
PHONICS = REPO / "src" / "lib" / "phonics.ts"
PACK = REPO / "public" / "phonograms"
OUT = REPO / "docs" / "sounds"
CDN = "https://cdn.jsdelivr.net/gh/{repo}@main/docs/sounds/{id}.mp3"
DEFAULT_REPO = "mylacc/read-aloud"
LEAD_S, TAIL_S = 0.15, 0.10
CONSONANTS = 26  # SOUNDS lists the consonant sounds first, then the vowels


def parse_phonics() -> tuple[list[tuple[str, list[tuple[str, str, str]]]], list[tuple[str, str, str]]]:
    src = PHONICS.read_text(encoding="utf-8")
    sb = src[src.index("export const SOUNDS") :]
    sounds = re.findall(r'\["([^"]+)", "([^"]+)", "([^"]+)"\]', sb[: sb.index("].map(")])
    pb = src[src.index("export const PATTERNS") :]
    pb = pb[: pb.index("\n];")]
    groups = [(g, re.findall(r'\["([^"]+)", "([^"]+)"(?:, "([^"]+)")?\]', body)) for g, body in re.findall(r'\.\.\.P\("([^"]+)", \[(.*?)\]\),', pb, re.S)]
    return groups, sounds


def slashes(say: str) -> str:
    """"th (soft)" -> "/th/ (soft)": the sound between slashes, a note after it."""
    m = re.match(r"^(\S+) \((.+)\)$", say)
    return f"/{m.group(1)}/ ({m.group(2)})" if m else f"/{say}/"


def patterns_md(groups, say: dict[str, str]) -> str:
    total = sum(len(rows) for _, rows in groups)
    out = [f"<details>\n<summary><b>All {total} supported patterns</b>, in {len(groups)} groups, as listed in the checklist</summary>\n"]
    for g, rows in groups:
        out.append(f"**{g}**\n\n| Pattern | Examples | Hint plays |\n|---|---|---|")
        for pid, label, snd in rows:
            m = re.match(r"^(.*) \(([^()]*)\)$", label)
            pat, ex = (m.group(1), m.group(2)) if m else (label, "")
            # A family pattern's ▶ plays one member's sound as an example.
            play = (slashes(say[snd]) + (" (one example)" if pid in ("cons", "dbl") else "")) if snd else "each letter's own sound"
            out.append(f"| {pat} | {ex} | {play} |")
        out.append("")
    out.append("</details>")
    return "\n".join(out)


def sounds_md(sounds, repo: str) -> str:
    def table(rows):
        lines = ["| Sound | As in | Hear it |", "|---|---|---|"]
        lines += [f"| {slashes(say)} | {word} | [▶ Play]({CDN.format(repo=repo, id=sid)}) |" for sid, say, word in rows]
        return "\n".join(lines)

    return "\n".join([
        f"<details>\n<summary><b>The {len(sounds)} sounds</b> the hints play, with a sample of each</summary>\n",
        "Each ▶ Play link opens that sound from the built-in pack (computer-made with Piper) in your browser's audio player.\n",
        "**Consonant sounds**\n", table(sounds[:CONSONANTS]), "", "**Vowel sounds**\n", table(sounds[CONSONANTS:]), "",
        "Hear every sound inside 21 common words, or try any word against your ticked patterns, on the **Sound-It-Out Tester** (`/sounds.html`). "
        "The built-in sounds are computer-made stand-ins; see [Custom Phonogram Recordings](#custom-phonogram-recordings) to use your own voice.\n",
        "</details>",
    ])


def replace_block(text: str, name: str, body: str) -> str:
    start, end = f"<!-- {name}:start -->", f"<!-- {name}:end -->"
    if text.count(start) != 1 or text.count(end) != 1:
        raise SystemExit(f"README.md needs exactly one {start} … {end} block")
    a, b = text.index(start) + len(start), text.index(end)
    return text[:a] + "\n" + body + "\n" + text[b:]


def write_samples(ids: list[str]) -> None:
    index = json.loads((PACK / "index.json").read_text())
    with wave.open(str(PACK / index["file"]), "rb") as w:
        rate, width, ch = w.getframerate(), w.getsampwidth(), w.getnchannels()
        pcm = w.readframes(w.getnframes())
    frame = width * ch
    OUT.mkdir(parents=True, exist_ok=True)
    for sid in ids:
        start_ms, len_ms = index["clips"][sid]
        a, b = int(start_ms * rate / 1000) * frame, int((start_ms + len_ms) * rate / 1000) * frame
        clip = bytes(int(LEAD_S * rate) * frame) + pcm[a:b] + bytes(int(TAIL_S * rate) * frame)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-f", f"s{8 * width}le", "-ar", str(rate), "-ac", str(ch), "-i", "-",
             "-codec:a", "libmp3lame", "-q:a", "4", "-map_metadata", "-1", "-fflags", "+bitexact", str(OUT / f"{sid}.mp3")],
            input=clip, check=True,
        )
    for stale in OUT.glob("*.mp3"):
        if stale.stem not in ids:
            stale.unlink()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true", help="only report whether README.md is up to date")
    ap.add_argument("--repo", default=DEFAULT_REPO, help=f"owner/name the ▶ links point at (default {DEFAULT_REPO})")
    args = ap.parse_args()
    groups, sounds = parse_phonics()
    say = {i: s for i, s, _ in sounds}
    text = README.read_text(encoding="utf-8")
    new = replace_block(replace_block(text, "phonics-patterns", patterns_md(groups, say)), "phonics-sounds", sounds_md(sounds, args.repo))
    if args.check:
        sys.exit(0 if new == text else "README.md phonics lists are out of date: run python3 scripts/readme_phonics.py")
    README.write_text(new, encoding="utf-8")
    write_samples([s[0] for s in sounds])
    print(f"README.md: {sum(len(r) for _, r in groups)} patterns, {len(sounds)} sounds; samples in {OUT.relative_to(REPO)}/")


if __name__ == "__main__":
    main()
