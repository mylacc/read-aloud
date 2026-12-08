#!/usr/bin/env python3
"""Keep the README's phonics lists and their sound samples in step with the app.

  python3 scripts/readme_phonics.py            rewrite both lists in README.md and docs/sounds/*.mp3
  python3 scripts/readme_phonics.py --check    exit 1 if README.md is out of date (no files written)

The patterns and sounds come from src/lib/phonics.ts; the samples are cut from the built-in pack
(public/phonograms, made by tools/phonics/clips.py synth), one MP3 per sound with a little quiet
either side so a very short sound such as "t" is not clipped when a browser starts playing.

GitHub strips audio players and scripts from READMEs, so a README can't play a sound in place. The
script also writes docs/sounds/index.html, a sound board with a real play button per sound, served by
GitHub Pages (Settings > Pages > Deploy from a branch: main, /docs) at BOARD below; each README
"Hear it" link opens the board at that sound. Needs ffmpeg (with libmp3lame) to write the samples.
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
BOARD = "https://{owner}.github.io/{name}/sounds/"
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


def board_url(repo: str) -> str:
    owner, name = repo.split("/", 1)
    return BOARD.format(owner=owner, name=name)


def sounds_md(sounds, repo: str) -> str:
    board = board_url(repo)

    def table(rows):
        lines = ["| Sound | As in | Hear it |", "|---|---|---|"]
        lines += [f"| {slashes(say)} | {word} | [▶ Play]({board}#{sid}) |" for sid, say, word in rows]
        return "\n".join(lines)

    return "\n".join([
        f"<details>\n<summary><b>The {len(sounds)} sounds</b> the hints play, with a sample of each</summary>\n",
        f"🔊 **[Open the sound board]({board})**: every sound plays in place with one tap. "
        "GitHub can't play audio inside a README, so each ▶ Play below opens the board at that sound. "
        "The samples are the built-in pack's computer-made Piper voice.\n",
        "**Consonant sounds**\n", table(sounds[:CONSONANTS]), "", "**Vowel sounds**\n", table(sounds[CONSONANTS:]), "",
        "Hear every sound inside 21 common words, or try any word against your ticked patterns, on the **Sound-It-Out Tester** (`/sounds.html`). "
        "The built-in sounds are computer-made stand-ins; see [Custom Phonogram Recordings](#custom-phonogram-recordings) to use your own voice.\n",
        "</details>",
    ])


def board_html(sounds, repo: str) -> str:
    """The sound board: one row per sound, a button that plays it in place (no page change)."""
    def esc(t: str) -> str:
        return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")

    def rows(lst):
        return "\n".join(
            f'      <tr id="{sid}"><td class="say">{esc(slashes(say))}</td><td>{esc(word)}</td>'
            f'<td><button type="button" data-src="{sid}.mp3" aria-label="Play {esc(slashes(say))} as in {esc(word)}">'
            f'<span class="icon" aria-hidden="true">▶</span> <span class="label">Play</span></button></td></tr>'
            for sid, say, word in lst
        )

    def table(title, lst):
        return (f"  <h2>{title}</h2>\n  <table>\n    <thead><tr><th>Sound</th><th>As in</th><th>Hear it</th></tr></thead>\n"
                f"    <tbody>\n{rows(lst)}\n    </tbody>\n  </table>")

    return f"""<!DOCTYPE html>
<!-- Written by scripts/readme_phonics.py from src/lib/phonics.ts and public/phonograms: do not edit by hand. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Read Aloud: the {len(sounds)} phonogram sounds</title>
<style>
  :root {{ color-scheme: light dark; --line: #8888; }}
  body {{ font: 17px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 640px; margin: 0 auto; padding: 24px 16px 48px; }}
  h1 {{ font-size: 1.5em; margin: 0 0 .3em; }}
  h2 {{ font-size: 1.15em; margin: 1.6em 0 .4em; }}
  p {{ margin: .4em 0; }}
  table {{ width: 100%; border-collapse: collapse; }}
  th, td {{ text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); }}
  td.say {{ font-weight: 600; white-space: nowrap; }}
  button {{ font: inherit; min-width: 7.5em; padding: 6px 12px; border: 2px solid currentColor; border-radius: 999px; background: none; color: inherit; cursor: pointer; }}
  button.playing {{ border-style: dashed; }}
  tr:target td {{ outline: 2px dashed currentColor; outline-offset: -2px; }}
  tr:target td.say::before {{ content: "→ "; }}
</style>
</head>
<body>
  <h1>The {len(sounds)} phonogram sounds</h1>
  <p>The sounds behind <a href="https://github.com/{repo}">Read Aloud</a>'s Orton-Gillingham sound-it-out hints. Tap ▶ to hear one.</p>
  <p>These are the built-in computer-made samples (Piper TTS, <code>en_US-lessac-high</code>). A grown-up can record their own voice in the app to replace them.</p>
{table("Consonant sounds", sounds[:CONSONANTS])}
{table("Vowel sounds", sounds[CONSONANTS:])}
<script>
  let current = null;
  function reset(btn) {{ btn.classList.remove("playing"); btn.querySelector(".icon").textContent = "▶"; btn.querySelector(".label").textContent = "Play"; }}
  document.addEventListener("click", (e) => {{
    const btn = e.target.closest("button[data-src]");
    if (!btn) return;
    if (current) {{ current.audio.pause(); reset(current.btn); if (current.btn === btn) {{ current = null; return; }} }}
    const audio = new Audio(btn.dataset.src);
    current = {{ audio, btn }};
    btn.classList.add("playing"); btn.querySelector(".icon").textContent = "■"; btn.querySelector(".label").textContent = "Playing";
    audio.onended = () => {{ reset(btn); if (current && current.btn === btn) current = null; }};
    audio.play().catch(() => {{ reset(btn); btn.querySelector(".label").textContent = "Can't play"; }});
  }});
  // Opened from the README at one sound: bring its row into view and focus its button.
  // (After load: the browser's own jump to the row comes after this script and would take the focus back.)
  addEventListener("load", () => setTimeout(() => {{
    const row = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (row) row.querySelector("button").focus({{ preventScroll: true }});
  }}, 0));
</script>
</body>
</html>
"""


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
    for stale in OUT.glob("*.mp3"):  # index.html is written after this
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
    (OUT / "index.html").write_text(board_html(sounds, args.repo), encoding="utf-8")
    (REPO / "docs" / ".nojekyll").write_text("")  # plain files: no Jekyll build on GitHub Pages
    print(f"README.md: {sum(len(r) for _, r in groups)} patterns, {len(sounds)} sounds; samples in {OUT.relative_to(REPO)}/")


if __name__ == "__main__":
    main()
