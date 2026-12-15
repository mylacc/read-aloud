#!/usr/bin/env python3
"""Generate synthetic comic + anchor text-line training data (.png, .box, .lstmf) for Tesseract 5 LSTM fine-tuning.

Uses only open-licensed fonts (from fetch_assets.py) and the repo's public word lists
(public/words.txt, public/common.txt) — zero copyrighted book text.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import io
import os
import random
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[1]
WORK = ROOT / "work"
FONTS_DIR = WORK / "fonts"
DATA_DIR = WORK / "data"
TESSERACT = "/opt/homebrew/bin/tesseract" if os.path.exists("/opt/homebrew/bin/tesseract") else "tesseract"

CONTRACTIONS = [
    "I'm", "I'll", "I'd", "I've", "don't", "can't", "won't", "isn't", "aren't",
    "wasn't", "weren't", "didn't", "doesn't", "haven't", "hasn't", "hadn't",
    "couldn't", "shouldn't", "wouldn't", "it's", "that's", "there's", "what's",
    "who's", "let's", "here's", "where's", "how's", "how'd", "you're", "you've",
    "you'll", "you'd", "we're", "we've", "we'll", "we'd", "they're", "they've",
    "they'll", "they'd", "he's", "he'll", "he'd", "she's", "she'll", "she'd",
]

EXCLAMATIONS = [
    "NO!", "YES!", "WAIT!", "STOP!", "WHAT?!", "HOW?!", "WHY?!", "RUN!",
    "HEY!", "HUH?", "WHOA!", "HRUMPH.", "AHEM.", "HMPH.", "BAH!", "UGH!",
    "HURRY!", "LOOK OUT!", "COME ON!", "OH NO!", "GO!", "WAIT...", "WELL...",
    "~cough~", "~huff~", "~yawn~", "~sigh~", "~sniff~", "I...I", "A-ARE",
]

CONFUSABLE_WORDS = [
    # Bare-bar I, D/P/V, A/R/N, U/J, IV/N, W, S/5, O/0, c/e, a/o, h/n, rn/m
    "I", "is", "it", "in", "if", "at", "that", "and", "big", "kids", "dare",
    "duck", "dealt", "gone", "forward", "vanguard", "market's", "driver's",
    "duty", "worried", "busy", "activities", "arrived", "idea", "widget",
    "sacrifice", "appropriate", "jealousy", "hatred", "obedient", "ended",
    "speak", "search", "destroy", "never", "living", "irresponsible", "mercy",
    "concerns", "gave", "photographic", "scrambled", "convinced", "so", "too",
    "of", "door", "poor", "head", "herd", "fades", "wait", "days", "ashes",
    "blade", "sword", "old", "indeed", "re-routed", "half-back", "dive-bombed",
    "duck-billed", "boys", "excels", "proud", "movie", "three", "two", "from",
    "knock", "replace", "courage", "sponsor", "children", "foolish", "traitor",
    "surrender", "remember", "control", "brain", "powers", "nothing", "enemy",
    "property", "decision", "battle", "island", "cave", "ocean", "bridge",
]


def load_vocab() -> tuple[list[str], list[str]]:
    common = [w.strip() for w in (REPO / "public/common.txt").read_text("utf8").splitlines() if w.strip() and w.strip().isalpha()]
    all_w = [w.strip() for w in (REPO / "public/words.txt").read_text("utf8").splitlines() if w.strip() and w.strip().isalpha() and 2 <= len(w.strip()) <= 14]
    return common, all_w


def make_line(rng: random.Random, common: list[str], all_w: list[str], mode: str) -> str:
    """Build one realistic line of text in 'caps', 'mixed', or 'anchor' style."""
    if mode == "caps":
        r = rng.random()
        if r < 0.14:
            # Short 1-3 word comic burst or reply
            parts = [rng.choice(EXCLAMATIONS)]
            if rng.random() < 0.45:
                parts.append(rng.choice(CONFUSABLE_WORDS).upper())
            if rng.random() < 0.35:
                parts.append(rng.choice(common).upper())
            return " ".join(parts)
        n = rng.randint(2, 6)
        toks: list[str] = []
        for _ in range(n):
            p = rng.random()
            if p < 0.22:
                w = rng.choice(CONTRACTIONS)
            elif p < 0.48:
                w = rng.choice(CONFUSABLE_WORDS)
            elif p < 0.80:
                w = rng.choice(common)
            else:
                w = rng.choice(all_w)
            w = w.upper()
            if rng.random() < 0.08 and len(w) >= 3 and w.isalpha():
                w += "'S"
            toks.append(w)
        # Sprinkle comic punctuation
        if rng.random() < 0.12 and len(toks) >= 2:
            k = rng.randint(0, len(toks) - 2)
            toks[k] = toks[k] + rng.choice([",", "...", "--"])
        if rng.random() < 0.08:
            toks[0] = rng.choice(["--", "...", "“", '"', "~cough~ ", "~huff~ "]) + toks[0]
        end = rng.choice(["!", ".", "?", "?!", "...", "", ",", "!”", '."'])
        s = " ".join(toks) + end
        return s.strip()

    if mode == "mixed":
        n = rng.randint(3, 7)
        toks = []
        for i in range(n):
            p = rng.random()
            if p < 0.20:
                w = rng.choice(CONTRACTIONS)
            elif p < 0.45:
                w = rng.choice(CONFUSABLE_WORDS)
            elif p < 0.80:
                w = rng.choice(common)
            else:
                w = rng.choice(all_w)
            if i == 0 and w[0].islower():
                w = w[0].upper() + w[1:]
            elif w == "i":
                w = "I"
            toks.append(w)
        if rng.random() < 0.15 and len(toks) >= 2:
            k = rng.randint(0, len(toks) - 2)
            toks[k] = toks[k] + rng.choice([",", "...", "—"])
        if rng.random() < 0.10:
            toks[0] = rng.choice(["I...I ", "I'm ", "I'll ", "So ", "Wait..."]) + toks[0].lower()
        end = rng.choice([".", "!", "?", "...", "", ","])
        return (" ".join(toks) + end).strip()

    # anchor (book/prose/numbers)
    n = rng.randint(4, 8)
    toks = []
    for i in range(n):
        p = rng.random()
        if p < 0.08:
            w = rng.choice([str(rng.randint(1, 999)), f"${rng.randint(1, 99)}.{rng.randint(10, 99)}", f"{rng.randint(10, 95)}%", f"{rng.randint(1950, 2026)}"])
        elif p < 0.70:
            w = rng.choice(common)
        else:
            w = rng.choice(all_w)
        if i == 0 and w[0].islower():
            w = w[0].upper() + w[1:]
        toks.append(w)
    end = rng.choice([".", ",", "?", "!", ";", ""])
    return (" ".join(toks) + end).strip()


def render_line(text: str, font_path: Path, rng: random.Random, mode: str) -> tuple[Image.Image, tuple[int, int, int, int]]:
    """Render a text line with realistic comic capture augmentations."""
    aug = rng.random()
    # Pick rendering scale: low-res capture (12-19px) upscaled vs native crisp (32-48px)
    if mode != "anchor" and aug < 0.42:
        # Simulate low-res e-reader/browser comic capture -> JPEG -> upscale to ~38px
        small_px = rng.randint(13, 21)
        font = ImageFont.truetype(str(font_path), small_px)
        target_scale = rng.uniform(2.0, 3.2)
        do_jpeg = True
        jpeg_q = rng.randint(65, 92)
    else:
        px = rng.randint(30, 46)
        font = ImageFont.truetype(str(font_path), px)
        target_scale = 1.0
        do_jpeg = mode != "anchor" and rng.random() < 0.35
        jpeg_q = rng.randint(72, 95)

    # Measure text tightly
    dummy = Image.new("L", (10, 10), 255)
    d0 = ImageDraw.Draw(dummy)
    bbox = d0.textbbox((0, 0), text, font=font)
    tw = max(4, bbox[2] - bbox[0])
    th = max(4, bbox[3] - bbox[1])
    pad_x = max(8, int(th * 0.35))
    pad_y = max(6, int(th * 0.25))

    inverted_sim = mode != "anchor" and rng.random() < 0.14
    if inverted_sim:
        bg = rng.randint(18, 70)
        fg = rng.randint(225, 255)
    else:
        bg = rng.randint(245, 255)
        fg = rng.randint(0, 30)

    img = Image.new("L", (tw + 2 * pad_x, th + 2 * pad_y), bg)
    draw = ImageDraw.Draw(img)
    tx, ty = pad_x - bbox[0], pad_y - bbox[1]
    draw.text((tx, ty), text, fill=fg, font=font)
    if mode != "anchor" and rng.random() < 0.12:
        draw.text((tx + 1, ty), text, fill=fg, font=font)

    # Optional comic italic shear (slant top right)
    if mode != "anchor" and rng.random() < 0.14:
        shear = rng.uniform(0.08, 0.18)
        extra = int(img.height * shear) + 4
        img = img.transform(
            (img.width + extra, img.height),
            Image.Transform.AFFINE,
            (1, shear, -extra * 0.5, 0, 1, 0),
            resample=Image.Resampling.BICUBIC,
            fillcolor=bg,
        )

    # Optional JPEG compression artifact simulation (before upscaling, like real screenshots)
    if do_jpeg:
        buf = io.BytesIO()
        img.convert("RGB").save(buf, format="JPEG", quality=jpeg_q)
        buf.seek(0)
        img = Image.open(buf).convert("L")

    # If inverted dark-balloon sim, invert + autocontrast back to black-on-white like lightTextToDark
    if inverted_sim:
        img = ImageOps.invert(img)
        img = ImageOps.autocontrast(img, cutoff=1)

    # Upscale low-res capture to target LSTM height (~36-46px)
    if target_scale > 1.0:
        nw = max(16, int(round(img.width * target_scale)))
        nh = max(16, int(round(img.height * target_scale)))
        img = img.resize((nw, nh), Image.Resampling.BICUBIC)

    if mode != "anchor" and rng.random() < 0.06:
        img = img.filter(ImageFilter.GaussianBlur(radius=rng.uniform(0.25, 0.55)))

    # Crop tightly around actual dark ink and add a small uniform border (matches text2image line boxes!)
    inv = ImageOps.invert(img).point(lambda p: 255 if p > 35 else 0)
    ink_box = inv.getbbox()
    if ink_box:
        x0, y0, x1, y1 = ink_box
        img = img.crop((max(0, x0 - 2), max(0, y0 - 2), min(img.width, x1 + 2), min(img.height, y1 + 2)))
    border = 6
    img = ImageOps.expand(img, border=border, fill=255)
    # Return image plus tight WordStr box in Tesseract bottom-left pixel coordinates
    w, h = img.size
    box = (border - 2, border - 2, w - border + 2, h - border + 2)
    return img, box


def make_lstmf(args: tuple[str, str]) -> str | None:
    png_path, base_path = args
    p = subprocess.run(
        [TESSERACT, png_path, base_path, "--psm", "7", "lstm.train"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    lstmf = base_path + ".lstmf"
    return lstmf if p.returncode == 0 and os.path.exists(lstmf) and os.path.getsize(lstmf) > 100 else None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--count", type=int, default=3200, help="Total synthetic lines to generate")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--jobs", type=int, default=min(8, os.cpu_count() or 4))
    args = ap.parse_args()

    # Skip wild decorative/display fonts that distort balloon lettering priors
    skip_display = {"Bangers-Regular.ttf", "PermanentMarker-Regular.ttf", "CaveatBrush-Regular.ttf", "Boogaloo-Regular.ttf", "Schoolbell-Regular.ttf", "Sniglet-Regular.ttf"}
    comic_fonts = sorted(f for f in (FONTS_DIR / "comic").glob("*.ttf") if f.name not in skip_display)
    anchor_fonts = sorted((FONTS_DIR / "anchor").glob("*.ttf"))
    if not comic_fonts or not anchor_fonts:
        sys.exit("Run fetch_assets.py first to download fonts.")

    common, all_w = load_vocab()
    rng = random.Random(args.seed)
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    # Clean old files if regenerating
    for old in DATA_DIR.glob("*"):
        if old.is_file():
            old.unlink()

    print(f"Generating {args.count} lines across {len(comic_fonts)} comic + {len(anchor_fonts)} anchor fonts...")
    jobs: list[tuple[str, str]] = []
    for i in range(args.count):
        r = rng.random()
        if r < 0.45:
            mode = "caps"
            font = rng.choice(comic_fonts)
        elif r < 0.70:
            mode = "mixed"
            font = rng.choice(comic_fonts)
        else:
            mode = "anchor"
            font = rng.choice(anchor_fonts)

        text = make_line(rng, common, all_w, mode)
        img, (bx0, by0, bx1, by1) = render_line(text, font, rng, mode)
        base = DATA_DIR / f"line_{i:05d}"
        png = base.with_suffix(".png")
        img.save(png, dpi=(300, 300))
        base.with_suffix(".gt.txt").write_text(text + "\n", "utf8")
        # Tight WordStr box format required by `tesseract ... lstm.train`
        base.with_suffix(".box").write_text(f"WordStr {bx0} {by0} {bx1} {by1} 0 #{text}\n\t {bx0} {by0} {bx1} {by1} 0\n", "utf8")
        jobs.append((str(png), str(base)))

    print(f"Building .lstmf files with {args.jobs} workers...")
    lstmf_files: list[str] = []
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.jobs) as ex:
        for res in ex.map(make_lstmf, jobs, chunksize=32):
            if res:
                lstmf_files.append(res)

    rng.shuffle(lstmf_files)
    eval_n = max(100, int(len(lstmf_files) * 0.1))
    eval_list = lstmf_files[:eval_n]
    train_list = lstmf_files[eval_n:]
    (WORK / "train.list").write_text("\n".join(train_list) + "\n", "utf8")
    (WORK / "eval.list").write_text("\n".join(eval_list) + "\n", "utf8")
    print(f"Ready: {len(train_list)} train + {len(eval_list)} eval .lstmf files")


if __name__ == "__main__":
    main()
