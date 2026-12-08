#!/usr/bin/env python3
"""Re-encode a saved book's big PNG pages as JPEG, same size in pixels.

Books saved before the reader started compacting pages on save (see
compactPage in src/lib/snap.ts) hold ~8 MB PNGs, which makes page turns slow.
This converts each PNG page over 1.5 MB to a quality-90 JPEG with macOS
`sips`, uploads it through the book server (which swaps page-NNNN.png for
page-NNNN.jpg), then bumps the book's pageRev so devices fetch the new files.
The original PNGs are copied to --backup first.

  python3 scripts/compact_book.py <book id> --backup ~/ebooks-backups/<id>
"""

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
from localenv import setting  # noqa: E402

SERVER = setting("EBOOKS_SERVER_URL")
DATA = Path(setting("EBOOKS_SHARE_DIR", "/nonexistent")) / "data" / "books"
MAX_BYTES = 1_500_000


def request(method: str, url: str, body: bytes | None = None, ctype: str | None = None) -> dict:
    req = urllib.request.Request(url, data=body, method=method)
    if ctype:
        req.add_header("Content-Type", ctype)
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("book")
    ap.add_argument("--backup", type=Path, required=True)
    ap.add_argument("--server", default=SERVER)
    args = ap.parse_args()
    if not args.server:
        print("Set EBOOKS_SERVER_URL in .env.local (see .env.example) or pass --server.", file=sys.stderr)
        return 1
    book_dir = DATA / args.book
    if not book_dir.is_dir():
        print(f"{book_dir} not found (is EBOOKS_SHARE_DIR in .env.local mounted?)", file=sys.stderr)
        return 1
    pngs = sorted(p for p in book_dir.glob("page-*.png") if p.stat().st_size > MAX_BYTES)
    if not pngs:
        print("No big PNG pages; nothing to do.")
        return 0
    args.backup.mkdir(parents=True, exist_ok=True)
    for p in pngs:
        dest = args.backup / p.name
        if not dest.exists() or dest.stat().st_size != p.stat().st_size:
            shutil.copyfile(p, dest)
    print(f"Backed up {len(pngs)} PNG pages to {args.backup}")
    before = after = 0
    with tempfile.TemporaryDirectory() as tmp:
        for p in pngs:
            n = int(p.stem.split("-")[1])
            jpg = Path(tmp) / f"{p.stem}.jpg"
            src = args.backup / p.name
            subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "90", str(src), "--out", str(jpg)],
                           check=True, capture_output=True)
            data = jpg.read_bytes()
            if len(data) >= src.stat().st_size:
                continue
            request("PUT", f"{args.server}/api/books/{args.book}/pages/{n}", data, "image/jpeg")
            before += src.stat().st_size
            after += len(data)
            print(f"page {n}: {src.stat().st_size / 1e6:.1f} MB -> {len(data) / 1e6:.1f} MB", flush=True)
    meta = request("GET", f"{args.server}/api/books/{args.book}")
    meta["pageRev"] = (meta.get("pageRev") or 0) + 1
    request("PUT", f"{args.server}/api/books/{args.book}", json.dumps(meta).encode(), "application/json")
    print(f"Done: {before / 1e6:.0f} MB -> {after / 1e6:.0f} MB, pageRev {meta['pageRev']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
