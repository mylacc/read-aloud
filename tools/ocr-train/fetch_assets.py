#!/usr/bin/env python3
"""Download open-licensed (SIL OFL / Apache-2.0) comic + anchor fonts and tessdata_best/eng.traineddata."""
from __future__ import annotations

import os
import subprocess
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WORK = ROOT / "work"
FONTS_DIR = WORK / "fonts"
BASE_DIR = WORK / "tessdata_best"

# (filename, url, category: "comic" | "anchor")
# Every font below is SIL Open Font License 1.1 or Apache-2.0 from google/fonts.
GF = "https://github.com/google/fonts/raw/main"
FONTS = [
    # --- American comic / graphic-novel balloon lettering (caps & mixed) ---
    ("ComicNeue-Regular.ttf", f"{GF}/ofl/comicneue/ComicNeue-Regular.ttf", "comic"),
    ("ComicNeue-Bold.ttf", f"{GF}/ofl/comicneue/ComicNeue-Bold.ttf", "comic"),
    ("ComicNeue-Italic.ttf", f"{GF}/ofl/comicneue/ComicNeue-Italic.ttf", "comic"),
    ("ComicNeue-BoldItalic.ttf", f"{GF}/ofl/comicneue/ComicNeue-BoldItalic.ttf", "comic"),
    ("BalsamiqSans-Regular.ttf", f"{GF}/ofl/balsamiqsans/BalsamiqSans-Regular.ttf", "comic"),
    ("BalsamiqSans-Bold.ttf", f"{GF}/ofl/balsamiqsans/BalsamiqSans-Bold.ttf", "comic"),
    ("BalsamiqSans-Italic.ttf", f"{GF}/ofl/balsamiqsans/BalsamiqSans-Italic.ttf", "comic"),
    ("BalsamiqSans-BoldItalic.ttf", f"{GF}/ofl/balsamiqsans/BalsamiqSans-BoldItalic.ttf", "comic"),
    ("PatrickHand-Regular.ttf", f"{GF}/ofl/patrickhand/PatrickHand-Regular.ttf", "comic"),
    ("PatrickHandSC-Regular.ttf", f"{GF}/ofl/patrickhandsc/PatrickHandSC-Regular.ttf", "comic"),
    ("ArchitectsDaughter-Regular.ttf", f"{GF}/ofl/architectsdaughter/ArchitectsDaughter-Regular.ttf", "comic"),
    ("ComingSoon-Regular.ttf", f"{GF}/apache/comingsoon/ComingSoon-Regular.ttf", "comic"),
    ("Kalam-Regular.ttf", f"{GF}/ofl/kalam/Kalam-Regular.ttf", "comic"),
    ("Kalam-Bold.ttf", f"{GF}/ofl/kalam/Kalam-Bold.ttf", "comic"),
    ("Handlee-Regular.ttf", f"{GF}/ofl/handlee/Handlee-Regular.ttf", "comic"),
    ("Mali-Regular.ttf", f"{GF}/ofl/mali/Mali-Regular.ttf", "comic"),
    ("Mali-Bold.ttf", f"{GF}/ofl/mali/Mali-Bold.ttf", "comic"),
    ("Mali-Italic.ttf", f"{GF}/ofl/mali/Mali-Italic.ttf", "comic"),
    ("Mali-BoldItalic.ttf", f"{GF}/ofl/mali/Mali-BoldItalic.ttf", "comic"),
    ("Dekko-Regular.ttf", f"{GF}/ofl/dekko/Dekko-Regular.ttf", "comic"),
    ("Schoolbell-Regular.ttf", f"{GF}/apache/schoolbell/Schoolbell-Regular.ttf", "comic"),
    ("WalterTurncoat-Regular.ttf", f"{GF}/apache/walterturncoat/WalterTurncoat-Regular.ttf", "comic"),
    ("Bangers-Regular.ttf", f"{GF}/ofl/bangers/Bangers-Regular.ttf", "comic"),
    ("PermanentMarker-Regular.ttf", f"{GF}/apache/permanentmarker/PermanentMarker-Regular.ttf", "comic"),
    ("Boogaloo-Regular.ttf", f"{GF}/ofl/boogaloo/Boogaloo-Regular.ttf", "comic"),
    ("ShortStack-Regular.ttf", f"{GF}/ofl/shortstack/ShortStack-Regular.ttf", "comic"),
    ("FuzzyBubbles-Regular.ttf", f"{GF}/ofl/fuzzybubbles/FuzzyBubbles-Regular.ttf", "comic"),
    ("FuzzyBubbles-Bold.ttf", f"{GF}/ofl/fuzzybubbles/FuzzyBubbles-Bold.ttf", "comic"),
    ("Pangolin-Regular.ttf", f"{GF}/ofl/pangolin/Pangolin-Regular.ttf", "comic"),
    ("Itim-Regular.ttf", f"{GF}/ofl/itim/Itim-Regular.ttf", "comic"),
    ("Neucha.ttf", f"{GF}/ofl/neucha/Neucha.ttf", "comic"),
    ("CaveatBrush-Regular.ttf", f"{GF}/ofl/caveatbrush/CaveatBrush-Regular.ttf", "comic"),
    ("Sniglet-Regular.ttf", f"{GF}/ofl/sniglet/Sniglet-Regular.ttf", "comic"),
    # --- Standard sans/serif anchor fonts (prevent catastrophic forgetting) ---
    ("Lato-Regular.ttf", f"{GF}/ofl/lato/Lato-Regular.ttf", "anchor"),
    ("Lato-Bold.ttf", f"{GF}/ofl/lato/Lato-Bold.ttf", "anchor"),
    ("Lato-Italic.ttf", f"{GF}/ofl/lato/Lato-Italic.ttf", "anchor"),
    ("PTSans-Regular.ttf", f"{GF}/ofl/ptsans/PT_Sans-Web-Regular.ttf", "anchor"),
    ("PTSerif-Regular.ttf", f"{GF}/ofl/ptserif/PT_Serif-Web-Regular.ttf", "anchor"),
    ("PTSerif-Bold.ttf", f"{GF}/ofl/ptserif/PT_Serif-Web-Bold.ttf", "anchor"),
]

TESSDATA_BEST_URL = "https://github.com/tesseract-ocr/tessdata_best/raw/main/eng.traineddata"


def download(url: str, dest: Path) -> bool:
    if dest.exists() and dest.stat().st_size > 1000:
        return True
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "read-aloud-ocr-train/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            dest.write_bytes(resp.read())
        return True
    except Exception as e:
        print(f"  WARN: failed {dest.name}: {e}")
        return False


def main() -> None:
    FONTS_DIR.mkdir(parents=True, exist_ok=True)
    (FONTS_DIR / "comic").mkdir(exist_ok=True)
    (FONTS_DIR / "anchor").mkdir(exist_ok=True)
    ok = 0
    for name, url, cat in FONTS:
        if download(url, FONTS_DIR / cat / name):
            ok += 1
    print(f"Fonts ready: {ok}/{len(FONTS)}")

    eng_td = BASE_DIR / "eng.traineddata"
    print("Ensuring tessdata_best/eng.traineddata...")
    if not download(TESSDATA_BEST_URL, eng_td):
        raise SystemExit("Failed to download tessdata_best/eng.traineddata")

    eng_lstm = BASE_DIR / "eng.lstm"
    if not eng_lstm.exists():
        combine = "/opt/homebrew/bin/combine_tessdata" if os.path.exists("/opt/homebrew/bin/combine_tessdata") else "combine_tessdata"
        subprocess.run([combine, "-u", str(eng_td), str(BASE_DIR / "eng.")], check=True)
    print(f"Unpacked base LSTM: {eng_lstm} ({eng_lstm.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
