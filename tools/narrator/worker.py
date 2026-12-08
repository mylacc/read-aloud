#!/usr/bin/env python3
"""Narrator worker: turns audiobooks added in the reader into narrator packs.

Runs on the processing machine as a LaunchAgent (see README.md). Every 30 s it asks the book
server for submitted audiobooks (GET /api/narrator-jobs), and for each one in turn:
downloads the uploaded parts, runs narrator.py (prepare, transcribe, build) with the
grown-up's choice of match, uploads the pack, and clears the inbox. Progress goes to
the inbox's status.json, which the library shows on the book.

    ~/.venvs/narrator/bin/python tools/narrator/worker.py   # book server from EBOOKS_SERVER_URL in .env.local, or --server URL
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
import traceback
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import narrator as N  # noqa: E402
sys.path.insert(0, str(HERE.parent))
from localenv import setting  # noqa: E402

AUDIO = {".mp3", ".m4a", ".m4b", ".aac", ".wav", ".flac", ".ogg"}
DRM = {".aax", ".aaxc", ".aa", ".m4p"}


def natural_key(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


class Server:
    """The book server, reached through curl (see narrator.http)."""

    def __init__(self, base: str):
        self.base = base.rstrip("/")

    def get(self, path: str) -> bytes:
        return N.http("GET", self.base + path)

    def json(self, path: str):
        return json.loads(self.get(path))

    def put_json(self, path: str, obj: dict) -> None:
        N.http("PUT", self.base + path, json.dumps(obj).encode(), "application/json")

    def delete(self, path: str) -> None:
        N.http("DELETE", self.base + path)


# Large files a job leaves behind; everything else in a work folder is small text.
BULKY = ("audio.s16", "src", "pack", "pack-new", "book.json")
FAILED_KEEP_DAYS = 7


def clean_work(work: Path) -> int:
    """Remove a work folder's audio and other bulky files; returns bytes freed."""
    freed = 0
    for name in BULKY:
        p = work / name
        if p.is_dir():
            freed += sum(f.stat().st_size for f in p.rglob("*") if f.is_file())
            shutil.rmtree(p, ignore_errors=True)
        elif p.exists():
            freed += p.stat().st_size
            p.unlink()
    return freed


def sweep(root: Path, active: set[str]) -> None:
    """Audio left by failed or abandoned jobs goes after FAILED_KEEP_DAYS (kept until then for Try again)."""
    cutoff = time.time() - FAILED_KEEP_DAYS * 86400
    for d in root.iterdir():
        audio = d / "audio.s16"
        if d.is_dir() and d.name not in active and audio.exists() and audio.stat().st_mtime < cutoff:
            mb = clean_work(d) / 1e6
            print(f"[{time.strftime('%H:%M:%S')}] removed {mb:.0f} MB of old audio from {d.name}", flush=True)


class Job:
    def __init__(self, server: Server, entry: dict, root: Path, node: str):
        self.s = server
        self.book = entry["book"]
        self.title = entry.get("title") or self.book
        self.plan = entry.get("plan") or {}
        self.job = entry.get("job") or {}
        self.inbox = f"/api/books/{self.book}/narrator-inbox"
        # One folder per book. Its decoded audio and transcript stay after a pack is made, so
        # "Redo with the book's current text" (after Fix words) only re-aligns and re-cuts.
        self.work = root / self.book
        self.node = node
        self.started = time.time()

    def status(self, state: str, **extra) -> None:
        self.s.put_json(self.inbox + "/status.json", {"state": state, "at": int(time.time() * 1000), **extra})
        print(f"[{time.strftime('%H:%M:%S')}] {self.title}: {state} {extra or ''}", flush=True)

    def download(self) -> list[Path]:
        src = self.work / "src"
        src.mkdir(parents=True, exist_ok=True)
        inbox = self.s.json(self.inbox)
        files = []
        for i, f in enumerate(self.plan.get("files", [])):
            name = re.sub(r"[^\w.() -]", "_", Path(f["name"]).name)
            ext = Path(name).suffix.lower()
            if ext in DRM:
                raise N.NarratorError(f"{f['name']} is an Audible/DRM file; those can't be used.")
            out = src / f"{i:03d}-{name}"
            if out.exists() and out.stat().st_size == f.get("size"):
                files += self.unzip(out) if ext == ".zip" else [out]
                continue
            parts = sorted((p for p in inbox["parts"] if p.startswith(f"f{i:03d}.part")), key=natural_key)
            with open(out, "wb") as w:
                for p in parts:
                    for attempt in range(3):
                        chunk = self.s.get(f"{self.inbox}/{p}")
                        if len(chunk) == inbox["parts"][p]:
                            break
                    else:
                        raise N.NarratorError(f"piece {p} of {f['name']} kept arriving the wrong size; upload it again")
                    w.write(chunk)
            if out.stat().st_size != f.get("size"):
                raise N.NarratorError(f"{f['name']} arrived incomplete ({out.stat().st_size} of {f.get('size')} bytes); upload it again.")
            files += self.unzip(out) if ext == ".zip" else [out]
        if not files:
            raise N.NarratorError("no audio files were uploaded")
        return files

    def unzip(self, path: Path) -> list[Path]:
        dest = path.with_suffix("")
        out = []
        with zipfile.ZipFile(path) as z:
            names = [n for n in z.namelist() if not n.endswith("/") and not Path(n).name.startswith(".") and "__MACOSX" not in n]
            if any(Path(n).suffix.lower() in DRM for n in names):
                raise N.NarratorError("the zip holds Audible/DRM files; those can't be used.")
            for n in sorted((n for n in names if Path(n).suffix.lower() in AUDIO), key=natural_key):
                target = dest / f"{len(out):03d}-{re.sub(r'[^\\w.() -]', '_', Path(n).name)}"
                target.parent.mkdir(parents=True, exist_ok=True)
                with z.open(n) as r, open(target, "wb") as w:
                    shutil.copyfileobj(r, w)
                out.append(target)
        path.unlink()
        return out

    def run(self) -> None:
        mode = self.job.get("mode") or self.plan.get("mode")
        mode = mode if mode in ("story", "words", "auto") else "auto"
        # "Redo with the book's current text": the transcript stays on the processing machine; the audio is
        # fetched again from the upload kept on the book server if it was cleared away after the last job.
        redo = bool(self.job.get("redo") or self.plan.get("redo"))
        if redo and not (self.work / "transcript.json").exists():
            raise N.NarratorError("the processing machine no longer has this book's transcript; add the audiobook again")
        # The same audiobook as last time (a run cut off by sleep or a restart, or a retry):
        # carry on from what is already done on the processing machine instead of starting over.
        same = self.same_audio()
        if not redo and not same:
            # A fresh start, except for audio files already downloaded.
            for f in self.work.glob("*"):
                if f.name != "src":
                    shutil.rmtree(f) if f.is_dir() else f.unlink()
        self.work.mkdir(parents=True, exist_ok=True)
        if not same:
            if not self.plan.get("files"):
                raise N.NarratorError("the audiobook isn't on the book server any more; add it again")
            self.status("downloading")
            files = self.download()
        units = self.read_book()
        if not same:
            self.status("checking the audio")
            N.prepare([str(f) for f in files], self.work)
            # Marks audio.s16 as complete for this audiobook.
            (self.work / "plan.json").write_text(json.dumps(self.plan.get("files")))
            shutil.rmtree(self.work / "src", ignore_errors=True)
        if (self.work / "transcript.json").exists() and (redo or same):
            return self.finish(units, mode)
        self.status("transcribing", pct=0)
        self.stage(["transcribe", "--work", str(self.work), "--units", str(units), "--model", N.TRANSCRIBE_MODEL, "--no-retime"], self.progress("transcribing"))
        self.finish(units, mode)

    def stage(self, args: list[str], on_line=None) -> None:
        """Run one heavy step (narrator.py <args>) in its own process, so its models and memory
        go when it ends: one long-lived process grew to 13 GB on a 10-hour book (2026-10-20) and
        a 16 GB processing machine spent hours swapping."""
        p = subprocess.Popen([sys.executable, str(HERE / "narrator.py"), *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        tail: list[str] = []
        for text in p.stdout:
            print(text, end="", flush=True)
            tail = (tail + [text.strip()])[-5:]
            if on_line:
                on_line(text)
        if p.wait():
            raise N.NarratorError(f"{args[0]} stopped: {' | '.join(t for t in tail if t)[-250:]}")

    def same_audio(self) -> bool:
        """The processing machine already decoded this exact audiobook (same files, same sizes)."""
        try:
            return (self.work / "audio.s16").exists() and json.loads((self.work / "plan.json").read_text()) == self.plan.get("files")
        except (OSError, ValueError):
            return False

    def read_book(self) -> Path:
        """The book's words as they are on the book server now (pages read again or words fixed since count)."""
        self.status("reading the book")
        units = self.work / "units.json"
        # The book comes through curl too: under launchd macOS keeps node off the local network as well.
        book_json = self.work / "book.json"
        book_json.write_bytes(self.s.get(f"/api/books/{self.book}"))
        r = subprocess.run([self.node, str(HERE / "bookunits.mjs"), str(book_json)], capture_output=True, cwd=HERE.parent.parent)
        if r.returncode:
            raise N.NarratorError(f"couldn't read the book's words: {r.stderr.decode(errors='replace').strip()[-200:]}")
        units.write_bytes(r.stdout)
        return units

    # A step's progress lines ("  9.8/602.3 min (1508 words, … ~69 min left)") become the book's status.
    PROGRESS = re.compile(r"^\s+([\d.]+)/([\d.]+) min .*~(\d+) min left")

    def progress(self, state: str):
        def on_line(text: str) -> None:
            m = self.PROGRESS.match(text)
            if m:
                self.status(state, pct=round(100 * float(m[1]) / float(m[2])), minutesLeft=int(m[3]))

        return on_line

    def finish(self, units: Path, mode: str) -> None:
        # Finishes re-timing a cut-off run (a no-op when it's done). Re-timing a 6-hour book took
        # an hour on 2026-11-05 with no sign of life on the book: it reports progress now.
        self.status("lining up the words")
        self.stage(["retime", "--work", str(self.work)], self.progress("lining up the words"))
        # Transcribing a long book takes an hour or more: match the clips to the book as it is now.
        units = self.read_book()
        # Names marked by hand on the reading report spell Whisper's guesses right too.
        try:
            marked = self.s.json("/api/names").get("names", [])
            data = json.loads(units.read_text())
            data["names"] = sorted(set(data.get("names", [])) | set(marked))
            units.write_text(json.dumps(data))
        except (OSError, ValueError):
            pass
        self.status("making clips")
        args = ["build", "--work", str(self.work), "--units", str(units), "--out", str(self.work / "pack"), "--match", mode]
        if self.plan.get("source"):
            args += ["--source", self.plan["source"]]
        self.stage(args)
        report = json.loads((self.work / "pack" / "report.json").read_text())
        self.status("uploading")
        N.upload(self.work / "pack", self.s.base, self.book)
        # Done. The upload stays on the book server (for a later Redo); the processing machine keeps only the small
        # text files (transcript, word timings, Whisper's verdicts) and drops the audio.
        self.status("done")
        clean_work(self.work)
        print(f"[{time.strftime('%H:%M:%S')}] {self.title}: done in {(time.time() - self.started) / 60:.0f} min, {report.get('match')}, {report.get('word_list')}", flush=True)

    def fail(self, reason: str) -> None:
        """Say why on the book. The upload stays in the inbox, so "Try again" needs no re-upload."""
        try:
            # Work files are numbered ("003-Chapter 3.mp3"); say the name as uploaded.
            self.status("failed", reason=re.sub(r"\b\d{3}-", "", reason)[:300])
        except OSError as e:
            print(f"could not report failure: {e}", flush=True)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--server", default=setting("EBOOKS_SERVER_URL"), help="book server URL (default: EBOOKS_SERVER_URL)")
    ap.add_argument("--work", type=Path, default=Path.home() / "narrator-work")
    ap.add_argument("--node", default="/opt/homebrew/bin/node")
    ap.add_argument("--once", action="store_true", help="handle what is waiting, then exit")
    a = ap.parse_args(argv)
    if not a.server:
        ap.error("no book server: set EBOOKS_SERVER_URL in .env.local (see .env.example) or pass --server")
    a.work.mkdir(parents=True, exist_ok=True)
    lock = open(a.work / ".worker.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another narrator worker is running", file=sys.stderr)
        return 1
    server = Server(a.server)
    print(f"narrator worker watching {a.server}", flush=True)
    first = True
    last_error = ""
    last_sweep = 0.0
    while True:
        try:
            # Only one worker runs (the lock), so on start any job still "in progress" was cut off
            # (a restart mid-transcription): start it again.
            jobs = [
                j
                for j in server.json("/api/narrator-jobs")
                if not j.get("status")
                or j["status"].get("state") == "queued"
                or (first and j["status"].get("state") not in ("failed", "done"))
            ]
            first = False
        except OSError as e:
            # Said once, not every 30 s (e.g. a book server that has no narrator jobs route yet).
            if str(e) != last_error:
                print(f"book server: {e}", flush=True)
            last_error = str(e)
            jobs = []
        for entry in jobs:
            job = Job(server, entry, a.work, a.node)
            # Keep the processing machine awake until this job is done (idle and system sleep).
            awake = subprocess.Popen(["/usr/bin/caffeinate", "-i", "-s", "-w", str(os.getpid())])
            try:
                job.run()
            except N.NarratorError as e:
                job.fail(str(e))
            except Exception as e:  # keep the worker alive for the next book
                traceback.print_exc()
                job.fail(f"something went wrong on the processing machine: {type(e).__name__}: {e}")
            finally:
                awake.terminate()
        if time.time() - last_sweep > 3600:
            last_sweep = time.time()
            try:
                busy = {j["book"] for j in server.json("/api/narrator-jobs") if (j.get("status") or {}).get("state") not in ("failed", "done")}
                sweep(a.work, busy)
            except OSError:
                pass
        if a.once:
            return 0
        time.sleep(30)


if __name__ == "__main__":
    sys.exit(main())
