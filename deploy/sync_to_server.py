#!/usr/bin/env python3
"""Copy the built web app and the book server to the book server's share.

EBOOKS_SHARE_DIR in .env.local is the book server's ebooks folder as mounted here
(see .env.example). Books in its data/ are never touched. Static files go live
immediately; a change to server.py needs the "ebooks" container restarted.
"""

import shutil
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "tools"))
from localenv import require, setting  # noqa: E402

TARGET = Path(require("EBOOKS_SHARE_DIR", "the book server's ebooks folder as mounted here"))


def main() -> int:
    if not TARGET.parent.is_dir():
        share = setting("EBOOKS_SHARE_URL")
        how = f'`open "{share}"`' if share else "Finder"
        print(f"{TARGET.parent} is not mounted. Connect to the book server's share with {how} first.", file=sys.stderr)
        return 1
    dist = REPO / "dist"
    if not (dist / "index.html").exists() or not (dist / "reader.html").exists():
        print("dist/ is missing; run `npm run build` first.", file=sys.stderr)
        return 1
    app = TARGET / "app"
    (TARGET / "data").mkdir(parents=True, exist_ok=True)
    staging = TARGET / ".app-new"
    if staging.exists():
        shutil.rmtree(staging)
    # Plain content copies: copying macOS metadata onto the SMB share can hang.
    shutil.copytree(dist, staging / "dist", ignore=shutil.ignore_patterns(".DS_Store", "*.zip"), copy_function=shutil.copyfile)
    (staging / "server").mkdir()
    shutil.copyfile(REPO / "server" / "server.py", staging / "server" / "server.py")
    # Swap in the new copy; the container bind-mounts app/ so swap contents, not the directory.
    app.mkdir(exist_ok=True)
    # Keep app/dist and app/server themselves: the SMB share can refuse to remove a folder
    # ("Resource busy", 2026-11-09), which left an empty dist/ and the site down.
    for name in ("dist", "server"):
        old = app / name
        old.mkdir(exist_ok=True)
        for child in list(old.iterdir()):
            shutil.rmtree(child) if child.is_dir() else child.unlink()
        for child in list((staging / name).iterdir()):
            shutil.move(str(child), str(old / child.name))
        (staging / name).rmdir()
    staging.rmdir()
    files = sum(1 for p in app.rglob("*") if p.is_file())
    # The SMB share has dropped files from a "successful" copy before; check every file landed.
    missing = [p.relative_to(dist) for p in dist.rglob("*") if p.is_file() and p.name != ".DS_Store" and p.suffix != ".zip" and not (app / "dist" / p.relative_to(dist)).is_file()]
    if missing:
        print(f"{len(missing)} files did not reach the book server (e.g. {missing[0]}). Run `npm run deploy` again.", file=sys.stderr)
        return 1
    print(f"Synced {files} files to {app}. Books in {TARGET / 'data'} were left alone.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
