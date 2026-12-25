#!/usr/bin/env python3
"""Ebooks book server: serves the built web app and stores read-aloud books.

Standard library only, so it runs on a stock python:3.12-alpine image.

Layout under --data:
  books/<id>/meta.json        book metadata, text, word boxes (no images)
  books/<id>/page-0001.jpg    page images (any of .jpg .png .webp)
  books/<id>/narrator/        narrator clip pack (tools/narrator): index.json, context-*.json, *.m4a, overrides.json
  trash/<id>-<timestamp>/     deleted books, kept so a mis-tap can be undone by hand

API (JSON unless noted):
  GET    /api/health                    {"ok", "books", "api"}; api 2 has /words and removedPages in summaries
  GET    /api/books                     summaries, most recently opened first
  GET    /api/books/<id>                metadata; pages carry "src" URLs for their images
  GET    /api/books/<id>/words?pages=0,4 {"id", "removedPages", "pages": {"0": [word, ...]}} just the word boxes
                                         (text, x0, y0, x1, y1) of some pages, 0-based, for the reading report
  PUT    /api/books/<id>                create/replace metadata
  POST   /api/books/<id>/progress       {"position": n, "opened": ms}
  PUT    /api/books/<id>/pages/<n>      raw image body (image/jpeg, image/png, image/webp)
  GET    /api/books/<id>/pages/<n>      the image
  PUT    /api/books/<id>/figures/<n>    text books: a picture (chart, photo) for the text's "[Figure 3]" paragraph,
                                         the n-th of meta "figures" (1-based); same image types as pages (api 4)
  GET    /api/books/<id>/figures/<n>    the picture
  DELETE /api/books/<id>                moves the book to trash/
  GET    /api/books/<id>/narrator/<f>   a narrator pack file
  PUT    /api/books/<id>/narrator/<f>   raw body: audio/mp4 for .m4a, application/json for .json
  POST   /api/books/<id>/narrator/prune removes pack files index.json no longer names
  DELETE /api/books/<id>/narrator        moves the narrator pack to trash/ (grown-ups' "Remove narrator audio")
  GET    /api/books/<id>/narrator-inbox  {"plan", "job", "status", "parts": {name: size}}: an audiobook being added
  PUT    /api/books/<id>/narrator-inbox/<f>  plan.json / job.json / status.json, or f000.part0000 chunks (octet-stream)
  GET    /api/books/<id>/narrator-inbox/<f>  one inbox file (for the processing machine's narrator worker)
  DELETE /api/books/<id>/narrator-inbox  clears the inbox
  GET    /api/narrator-jobs              [{"book", "title", "plan", "job", "status"}] books with a submitted audiobook
  POST   /api/events                    {"events": [...]} reading log; ids already stored are skipped
  GET    /api/events                    {"events": [...]} the whole reading log, oldest first
  GET    /api/names                     {"names": [...], "notNames": [...]} words marked by hand on the reading report
  PUT    /api/names                     same shape; replaces the lists
  GET    /api/grownup-pin               {"pin": {"salt", "hash"} | null} the grown-ups' PIN, as the reader hashed it
  PUT    /api/grownup-pin               same shape; null turns the PIN off
  GET    /api/hints                     {"known": [...], "maxSteps": 1|2, "glowFirst": bool, "marks": bool, "terms": "og"|"animals"|"wilson", "updated": ms} sound-it-out settings
  PUT    /api/hints                     same shape; replaces them
  GET    /api/phonograms/<file>         index.json or sounds.wav of a recorded phonogram pack, when data/phonograms has one
  PUT    /api/phonograms/<file>         save a recorded phonogram pack (sounds.wav or index.json) into data/phonograms
  DELETE /api/phonograms                remove a saved phonogram pack so the app falls back to built-in sounds
  GET    /api/marks                     {"demoSessions": [...]} sessions marked as demo by hand on the reading report
  POST   /api/marks                     {"session": id, "demo": true|false} marks or unmarks one session
                                         {"tap": id, "misclick": true|false} false: that tap was not a misclick after all
  GET    /api/vocab-progress            {"words": {norm: {"stars", "practiced", "lastPracticed", "mastered"}}, "updated": ms}
  PUT    /api/vocab-progress            same shape; replaces saved word practice progress
  POST   /api/vocab-progress            {"word", "result": "correct"|"hint"|"mastered"|"reset"} updates one word atomically
  GET    /api/vocab                     {"generatedAt", "days", "total", "words": [...]} ranked learning words (for practice & Yoto)
  POST   /api/bugs                      {"title", "body", "report", "screenshot"?} opens a Gitea issue; returns its number and url
  GET    /api/bugs                      {"configured", "issuesUrl", "open": [...]} open bug-report issues

JSON bodies over GZIP_MIN bytes are gzipped for clients that accept it. The parsed reading log and book
summaries are cached until their file changes (size and mtime), so the report doesn't re-read them each time.

Reading log: events/events.jsonl under --data, one JSON event per line; hand-marked names in events/names.json;
sessions marked as demo after the fact in events/marks.json (the log itself is never rewritten).

Bug reports become issues on the app's Gitea repo (--gitea-url and --gitea-repo, or EBOOKS_GITEA_URL and
EBOOKS_GITEA_REPO from the environment or settings.env under --data), labelled "bug report",
with the page picture and the full report.json attached. The access token (issue read/write) is read
from $EBOOKS_GITEA_TOKEN or the file gitea-token under --data, on every report.
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import gzip
import json
import mimetypes
import os
import re
import shutil
import sys
import tempfile
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.error
import urllib.request
from urllib.parse import parse_qs, unquote, urlencode, urlparse

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,63}$")
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
MAX_META = 32 * 1024 * 1024
MAX_IMAGE = 25 * 1024 * 1024
MAX_NARRATOR_FILE = 32 * 1024 * 1024
MAX_INBOX_PART = 64 * 1024 * 1024
# An audiobook on its way to the processing machine: the upload plan, its chunks, then job.json once complete;
# the worker reports progress in status.json.
INBOX_RE = re.compile(r"^(plan\.json|job\.json|status\.json|f\d{3}\.part\d{4})$")
# Pack files written by tools/narrator: audio and context files carry a build stamp, so they never change.
NARRATOR_RE = re.compile(r"^(index\.json|overrides\.json|context-[a-z0-9-]{1,40}\.json|[wac][a-z0-9-]{1,40}\.m4a)$")
SUMMARY_FIELDS = ("id", "title", "kind", "created", "opened", "position", "finished", "comic", "snapped", "removedPages", "rereadAt", "rereadProgress")
API_VERSION = 4
PIN_HASH_RE = re.compile(r"^[0-9a-f]{64}$")
GZIP_MIN = 8 * 1024
MAX_EVENTS_BODY = 4 * 1024 * 1024
EVENT_TYPES = {"session_start", "session_end", "view", "tap", "slowtap", "hold"}
# hint / why / pats / miss, step / of: a tap in a book with sound-it-out hints (which rung of the hint ladder,
# what it gave, the phonics patterns in the word). k: the word's number on its page.
EVENT_STR_FIELDS = {
    "id": 64, "type": 16, "session": 64, "book": 64, "chapter": 200, "title": 300, "kind": 8, "word": 500, "norm": 100, "device": 32, "voice": 16,
    "hint": 16, "why": 16, "pats": 400, "miss": 400,
}
EVENT_NUM_FIELDS = ("t", "loc", "words", "names", "ms", "k", "step", "of")
EVENT_FLAGS = ("demo", "name")
MAX_BUG = 1024 * 1024
MAX_PHONOGRAM_WAV = 16 * 1024 * 1024
BUG_LABEL = "bug report"

mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/manifest+json", ".webmanifest")


def write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


class Store:
    def __init__(self, root: Path):
        self.books = root / "books"
        self.trash = root / "trash"
        self.books.mkdir(parents=True, exist_ok=True)
        # book id -> ((mtime_ns, size, inode) of meta.json, the part of its summary that comes from meta.json)
        self._summary_cache: dict[str, tuple[tuple[int, int, int], dict]] = {}

    def dir(self, book_id: str) -> Path:
        if not ID_RE.match(book_id):
            raise ValueError("bad book id")
        return self.books / book_id

    def read_meta(self, book_id: str) -> dict | None:
        p = self.dir(book_id) / "meta.json"
        if not p.exists():
            return None
        return json.loads(p.read_text("utf-8"))

    def write_meta(self, book_id: str, meta: dict) -> None:
        write_atomic(self.dir(book_id) / "meta.json", json.dumps(meta, ensure_ascii=False).encode("utf-8"))

    def page_file(self, book_id: str, n: int, kind: str = "page") -> Path | None:
        for ext in IMAGE_TYPES.values():
            p = self.dir(book_id) / f"{kind}-{n:04d}{ext}"
            if p.exists():
                return p
        return None

    def summary_base(self, d: Path) -> dict | None:
        """The part of a book's summary that comes from meta.json (13 MB for a long comic), parsed
        again only when the file has changed. None when it is missing or damaged."""
        meta_path = d / "meta.json"
        try:
            st = meta_path.stat()
        except OSError:
            return None
        key = (st.st_mtime_ns, st.st_size, st.st_ino)  # write_atomic swaps in a new file
        hit = self._summary_cache.get(d.name)
        if hit and hit[0] == key:
            return hit[1]
        try:
            meta = json.loads(meta_path.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        base = {k: meta.get(k) for k in SUMMARY_FIELDS if meta.get(k) is not None}
        base["size"] = len(meta.get("text") or "") if meta.get("kind") == "text" else len(meta.get("pages") or [])
        if meta.get("kind") == "pages" and meta.get("pages"):
            base["cover"] = f"/api/books/{meta['id']}/pages/1"
        self._summary_cache[d.name] = (key, base)
        return base

    def summaries(self) -> list[dict]:
        out = []
        for d in self.books.iterdir():
            base = self.summary_base(d)
            if base is None:
                continue
            s = dict(base)
            if (d / "narrator" / "index.json").exists():
                s["narrator"] = True
            job = d / "narrator-inbox" / "job.json"
            if job.exists():
                try:
                    status = json.loads((d / "narrator-inbox" / "status.json").read_text("utf-8"))
                except (OSError, json.JSONDecodeError):
                    status = {"state": "queued"}
                s["narratorJob"] = status
            out.append(s)
        out.sort(key=lambda s: s.get("opened") or 0, reverse=True)
        return out

    def narrator_file(self, book_id: str, name: str) -> Path:
        if not NARRATOR_RE.match(name):
            raise ValueError("bad narrator file name")
        return self.dir(book_id) / "narrator" / name

    def prune_narrator(self, book_id: str) -> int:
        """Remove pack files the current index.json no longer names (left over from an older pack)."""
        d = self.dir(book_id) / "narrator"
        try:
            index = json.loads((d / "index.json").read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            return 0
        keep = {"index.json", "overrides.json", *index.get("files", [])}
        if index.get("context"):
            keep.add(index["context"])
        removed = 0
        for f in d.iterdir():
            if f.is_file() and f.name not in keep and NARRATOR_RE.match(f.name):
                f.unlink()
                removed += 1
        return removed

    def inbox(self, book_id: str) -> Path:
        return self.dir(book_id) / "narrator-inbox"

    def inbox_file(self, book_id: str, name: str) -> Path:
        if not INBOX_RE.match(name):
            raise ValueError("bad inbox file name")
        return self.inbox(book_id) / name

    def inbox_state(self, book_id: str) -> dict:
        d = self.inbox(book_id)
        out: dict = {"parts": {}}
        if not d.is_dir():
            return out
        for f in d.iterdir():
            if f.name.endswith(".json") and INBOX_RE.match(f.name):
                try:
                    out[f.stem] = json.loads(f.read_text("utf-8"))
                except (OSError, json.JSONDecodeError):
                    pass
            elif INBOX_RE.match(f.name):
                out["parts"][f.name] = f.stat().st_size
        return out

    def remove_dir(self, path: Path, label: str) -> bool:
        if not path.is_dir():
            return False
        self.trash.mkdir(parents=True, exist_ok=True)
        shutil.move(str(path), str(self.trash / f"{label}-{int(time.time())}"))
        return True

    def delete(self, book_id: str) -> bool:
        d = self.dir(book_id)
        if not d.exists():
            return False
        self.trash.mkdir(parents=True, exist_ok=True)
        shutil.move(str(d), str(self.trash / f"{book_id}-{int(time.time())}"))
        return True


def clean_event(e) -> dict | None:
    """Keep the known fields of a reading-log event, or None if it is unusable."""
    if not isinstance(e, dict) or e.get("type") not in EVENT_TYPES:
        return None
    out = {}
    for key, limit in EVENT_STR_FIELDS.items():
        v = e.get(key)
        if isinstance(v, str):
            out[key] = v[:limit]
    for key in EVENT_NUM_FIELDS:
        v = e.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            out[key] = v
    for key in EVENT_FLAGS:
        if e.get(key) is True:
            out[key] = True
    if not out.get("id") or not out.get("session") or not out.get("book") or "t" not in out:
        return None
    return out


def clean_hints(data) -> dict:
    """Sound-it-out settings as stored: short pattern ids, 1 or 2 steps, when they were last changed."""
    data = data if isinstance(data, dict) else {}
    known = [k for k in data.get("known") or [] if isinstance(k, str) and re.fullmatch(r"[a-z_-]{1,16}", k)]
    updated = data.get("updated")
    return {
        "known": list(dict.fromkeys(known))[:200],
        "maxSteps": 1 if data.get("maxSteps") == 1 else 2,
        "glowFirst": data.get("glowFirst") is True,
        "marks": data.get("marks") is not False,
        "terms": data.get("terms") if data.get("terms") in ("og", "animals", "wilson") else "og",
        "updated": updated if isinstance(updated, (int, float)) and not isinstance(updated, bool) else 0,
    }


def clean_pronunciations(data) -> dict:
    """Custom word -> phonetic spelling overrides managed by grown-ups."""
    data = data if isinstance(data, dict) else {}
    raw_entries = data.get("entries") if isinstance(data.get("entries"), dict) else {}
    entries: dict[str, str] = {}
    for k, v in raw_entries.items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        word = re.sub(r"^[^a-z]+|[^a-z']+$", "", k.replace("\u2019", "'").replace("\u2018", "'").strip().lower())
        say = re.sub(r"\s+", " ", v).strip()[:60]
        if word and len(word) <= 40 and say:
            entries[word] = say
        if len(entries) >= 500:
            break
    updated = data.get("updated")
    return {
        "entries": entries,
        "updated": updated if isinstance(updated, (int, float)) and not isinstance(updated, bool) else 0,
    }


VOCAB_RESULTS = {"correct", "hint", "mastered", "reset"}
MAX_VOCAB_WORDS = 5000
WORD_EDGE_RE = re.compile(r"^[^A-Za-z0-9]+|[^A-Za-z0-9]+$")


def normalize_vocab_word(word: str) -> str:
    """Normalize a word to match src/lib/readinglog.ts normalizeWord."""
    if not isinstance(word, str):
        return ""
    s = word.replace("\u2019", "'").replace("\u2018", "'").strip()
    s = WORD_EDGE_RE.sub("", s).lower()
    return s[:100]


def clean_vocab_entry(entry) -> dict | None:
    if not isinstance(entry, dict):
        return None
    stars = entry.get("stars", 0)
    practiced = entry.get("practiced", 0)
    last_practiced = entry.get("lastPracticed", 0)
    if isinstance(stars, bool) or not isinstance(stars, (int, float)):
        stars = 0
    if isinstance(practiced, bool) or not isinstance(practiced, (int, float)):
        practiced = 0
    if isinstance(last_practiced, bool) or not isinstance(last_practiced, (int, float)):
        last_practiced = 0
    stars_i = max(0, min(3, int(stars)))
    mastered = bool(entry.get("mastered")) or stars_i >= 3
    if mastered:
        stars_i = 3
    return {
        "stars": stars_i,
        "practiced": max(0, int(practiced)),
        "lastPracticed": max(0, int(last_practiced)),
        "mastered": mastered,
    }


def clean_vocab_progress(data) -> dict:
    data = data if isinstance(data, dict) else {}
    raw_words = data.get("words") if isinstance(data.get("words"), dict) else {}
    words = {}
    for k, v in raw_words.items():
        if len(words) >= MAX_VOCAB_WORDS:
            break
        norm = normalize_vocab_word(k)
        if not norm:
            continue
        cleaned = clean_vocab_entry(v)
        if cleaned is not None:
            words[norm] = cleaned
    updated = data.get("updated", 0)
    if isinstance(updated, bool) or not isinstance(updated, (int, float)):
        updated = 0
    return {"words": words, "updated": max(0, int(updated))}


class EventLog:
    """Append-only reading log. Ids are kept in memory so a resent batch is not stored twice."""

    def __init__(self, root: Path):
        self.path = root / "events" / "events.jsonl"
        self.names_path = root / "events" / "names.json"
        self.marks_path = root / "events" / "marks.json"
        self.vocab_progress_path = root / "events" / "vocab-progress.json"
        self.lock = threading.Lock()
        self.ids: set[str] | None = None
        # ((mtime_ns, size) of the log, its events oldest first): the report reads the whole log every time
        self._sorted: tuple[tuple[int, int], list[dict]] | None = None

    def _load_ids(self) -> set[str]:
        if self.ids is None:
            self.ids = {e["id"] for e in self.read()}
        return self.ids

    def read_names(self) -> dict:
        try:
            data = json.loads(self.names_path.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        return {"names": data.get("names") or [], "notNames": data.get("notNames") or []}

    def read_marks(self) -> dict:
        try:
            data = json.loads(self.marks_path.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        if not isinstance(data, dict):
            data = {}
        return {key: [s for s in data.get(key) or [] if isinstance(s, str)] for key in ("demoSessions", "notMisclicks")}

    def _toggle_mark(self, key: str, item: str, on: bool) -> dict:
        """Add or remove one id; one at a time under the lock, so two quick taps can't undo each other."""
        with self.lock:
            marks = self.read_marks()
            items = set(marks[key])
            if on:
                items.add(item)
            else:
                items.discard(item)
            marks[key] = sorted(items)
            write_atomic(self.marks_path, json.dumps(marks).encode("utf-8"))
            return marks

    def mark_session(self, session: str, demo: bool) -> dict:
        return self._toggle_mark("demoSessions", session, demo)

    def mark_misclick(self, tap: str, misclick: bool) -> dict:
        """misclick False: a tap the report took for a misclick was a real one (two hard words in a row)."""
        return self._toggle_mark("notMisclicks", tap, not misclick)

    def read_vocab_progress(self) -> dict:
        try:
            data = json.loads(self.vocab_progress_path.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        return clean_vocab_progress(data)

    def write_vocab_progress(self, data: dict) -> dict:
        cleaned = clean_vocab_progress(data)
        if not cleaned["updated"]:
            cleaned["updated"] = int(time.time() * 1000)
        with self.lock:
            write_atomic(self.vocab_progress_path, json.dumps(cleaned, ensure_ascii=False).encode("utf-8"))
        return cleaned

    def record_vocab_result(self, word: str, result: str, now_ms: int | None = None) -> tuple[str, dict, int]:
        norm = normalize_vocab_word(word)
        if not norm:
            raise ValueError("word is empty")
        if result not in VOCAB_RESULTS:
            raise ValueError("result must be correct, hint, mastered or reset")
        ts = int(now_ms if isinstance(now_ms, (int, float)) and not isinstance(now_ms, bool) and now_ms > 0 else time.time() * 1000)
        with self.lock:
            prog = self.read_vocab_progress()
            cur = prog["words"].get(norm) or {"stars": 0, "practiced": 0, "lastPracticed": 0, "mastered": False}
            stars = cur["stars"]
            practiced = cur["practiced"]
            mastered = cur["mastered"]
            if result == "correct":
                stars = min(3, stars + 1)
                practiced += 1
                mastered = stars >= 3
            elif result == "hint":
                practiced += 1
            elif result == "mastered":
                stars = 3
                practiced += 1
                mastered = True
            elif result == "reset":
                stars = 0
                mastered = False
            entry = {"stars": stars, "practiced": practiced, "lastPracticed": ts, "mastered": mastered}
            prog["words"][norm] = entry
            prog["updated"] = ts
            write_atomic(self.vocab_progress_path, json.dumps(prog, ensure_ascii=False).encode("utf-8"))
            return norm, entry, ts

    def vocab_summary(
        self,
        book_titles: dict[str, str],
        days: int = 30,
        limit: int = 30,
        include_mastered: bool = False,
        now_ms: int | None = None,
    ) -> dict:
        """Ranked learning words from the reading log for practice UI and Daily Yoto Card."""
        now = int(now_ms if now_ms is not None else time.time() * 1000)
        cutoff = now - days * 86400 * 1000 if days > 0 else 0
        recent_cutoff = now - 7 * 86400 * 1000
        names_data = self.read_names()
        manual_names = {normalize_vocab_word(w) for w in names_data["names"]}
        not_names = {normalize_vocab_word(w) for w in names_data["notNames"]}
        marks = self.read_marks()
        demo_sessions = set(marks["demoSessions"])
        progress = self.read_vocab_progress()["words"]

        events = self.read_sorted()
        for e in events:
            if e.get("demo") is True and e.get("session"):
                demo_sessions.add(e["session"])

        agg: dict[str, dict] = {}
        for e in events:
            if e.get("type") != "tap":
                continue
            sess = e.get("session") or ""
            if e.get("demo") is True or sess in demo_sessions:
                continue
            t = int(e.get("t") or 0)
            if cutoff and t < cutoff:
                continue
            raw_word = e.get("word") or e.get("norm") or ""
            norm = normalize_vocab_word(e.get("norm") or raw_word)
            if len(norm) < 2 or norm.isdigit():
                continue
            if norm in manual_names:
                continue
            if e.get("name") is True and norm not in not_names:
                continue
            rec = agg.get(norm)
            if rec is None:
                rec = {
                    "norm": norm,
                    "word": raw_word.strip() or norm,
                    "taps": 0,
                    "sessions": set(),
                    "books": [],
                    "book_ids": set(),
                    "lastTapped": 0,
                    "pats": set(),
                    "miss": set(),
                }
                agg[norm] = rec
            rec["taps"] += 1
            if sess:
                rec["sessions"].add(sess)
            if t >= rec["lastTapped"]:
                rec["lastTapped"] = t
                cleaned_shown = WORD_EDGE_RE.sub("", raw_word.strip())
                if cleaned_shown:
                    rec["word"] = cleaned_shown.lower() if cleaned_shown.isupper() else cleaned_shown
            bid = e.get("book") or ""
            if bid and bid not in rec["book_ids"]:
                rec["book_ids"].add(bid)
                title = book_titles.get(bid) or e.get("title") or bid
                if title:
                    rec["books"].append(title)
            for field, dest in (("pats", "pats"), ("miss", "miss")):
                raw_p = e.get(field)
                if isinstance(raw_p, str) and raw_p:
                    for p in raw_p.split(","):
                        p = p.strip()
                        if p:
                            rec[dest].add(p)

        items = []
        for norm, rec in agg.items():
            p = progress.get(norm) or {"stars": 0, "practiced": 0, "lastPracticed": 0, "mastered": False}
            if p["mastered"] and not include_mastered:
                continue
            sess_count = len(rec["sessions"])
            recency_bonus = 2.0 if rec["lastTapped"] >= recent_cutoff else 0.0
            score = round(sess_count * 4.0 + rec["taps"] + recency_bonus - p["stars"] * 0.5 - (3.0 if p["mastered"] else 0.0), 2)
            items.append({
                "norm": norm,
                "word": rec["word"],
                "taps": rec["taps"],
                "sessions": sess_count,
                "repeated": sess_count >= 2,
                "books": rec["books"][:4],
                "lastTapped": rec["lastTapped"],
                "pats": sorted(rec["pats"]),
                "miss": sorted(rec["miss"]),
                "stars": p["stars"],
                "practiced": p["practiced"],
                "lastPracticed": p["lastPracticed"],
                "mastered": p["mastered"],
                "score": score,
            })

        items.sort(key=lambda x: (-x["score"], -x["lastTapped"], x["norm"]))
        return {
            "generatedAt": now,
            "days": days,
            "total": len(items),
            "words": items[:limit],
        }

    def read(self) -> list[dict]:
        if not self.path.exists():
            return []
        out = []
        with self.path.open("r", encoding="utf-8") as f:
            for line in f:
                try:
                    e = json.loads(line)
                except json.JSONDecodeError:
                    continue  # a line cut short by a power cut
                if isinstance(e, dict) and "id" in e:
                    out.append(e)
        return out

    def read_sorted(self) -> list[dict]:
        """The whole log oldest first, re-read only when the file has changed since last time."""
        try:
            st = self.path.stat()
        except OSError:
            return []
        key = (st.st_mtime_ns, st.st_size)
        cached = self._sorted
        if cached and cached[0] == key:
            return cached[1]
        events = self.read()
        events.sort(key=lambda e: e.get("t") or 0)
        self._sorted = (key, events)
        return events

    def add(self, events: list) -> tuple[int, int]:
        with self.lock:
            ids = self._load_ids()
            fresh = []
            for raw in events:
                e = clean_event(raw)
                if e and e["id"] not in ids:
                    ids.add(e["id"])
                    fresh.append(e)
            if fresh:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                with self.path.open("a", encoding="utf-8") as f:
                    f.write("".join(json.dumps(e, ensure_ascii=False) + "\n" for e in fresh))
                    f.flush()
                    os.fsync(f.fileno())
            return len(fresh), len(events) - len(fresh)


def read_settings(data: Path) -> dict[str, str]:
    """This install's settings: KEY=VALUE lines in settings.env in the data folder,
    overridden by environment variables of the same name. Keeps host names out of
    the code and the compose file."""
    out: dict[str, str] = {}
    try:
        lines = (data / "settings.env").read_text("utf-8").splitlines()
    except OSError:
        lines = []
    for line in lines:
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, _, value = line.partition("=")
            out[key.strip()] = value.strip().strip("\"'")
    for key, value in os.environ.items():
        if key.startswith("EBOOKS_") and value.strip():
            out[key] = value.strip()
    return out


class GiteaError(Exception):
    pass


class GiteaIssues:
    """Opens bug-report issues on the app's own Gitea repo."""

    def __init__(self, base: str, repo: str, token_file: Path, timeout: float = 15):
        self.base = base.rstrip("/")
        self.repo = repo
        self.token_file = token_file
        self.timeout = timeout

    @property
    def configured(self) -> bool:
        return bool(self.base and self.repo and self.token())

    def token(self) -> str:
        env = os.environ.get("EBOOKS_GITEA_TOKEN", "").strip()
        if env:
            return env
        try:
            return self.token_file.read_text("utf-8").strip()
        except OSError:
            return ""

    @property
    def issues_url(self) -> str:
        return f"{self.base}/{self.repo}/issues"

    def call(self, method: str, path: str, body=None, files: tuple[str, str, bytes] | None = None):
        if not (self.base and self.repo):
            raise GiteaError("bug reports are not set up: put EBOOKS_GITEA_URL and EBOOKS_GITEA_REPO in settings.env in the ebooks data folder")
        token = self.token()
        if not token:
            raise GiteaError(f"no Gitea token: put one in {self.token_file.name} in the ebooks data folder")
        headers = {"Authorization": f"token {token}", "Accept": "application/json"}
        data = None
        if files:
            boundary = "ebooks" + os.urandom(8).hex()
            name, ctype, blob = files
            data = (
                f'--{boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="{name}"\r\n'
                f"Content-Type: {ctype}\r\n\r\n"
            ).encode() + blob + f"\r\n--{boundary}--\r\n".encode()
            headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.base}/api/v1/repos/{self.repo}{path}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            raise GiteaError(f"Gitea said {e.code} to {method} {path}: {e.read()[:200].decode('utf-8', 'replace')}") from e
        except (urllib.error.URLError, OSError) as e:
            raise GiteaError(f"Gitea at {self.base} could not be reached ({e})") from e
        return json.loads(raw) if raw else None

    def label_id(self) -> int | None:
        """The "bug report" label, made the first time; None if labels can't be read or made."""
        try:
            for label in self.call("GET", "/labels?limit=50") or []:
                if label.get("name") == BUG_LABEL:
                    return label["id"]
            return self.call("POST", "/labels", {"name": BUG_LABEL, "color": "#5b3fa8", "description": "Sent from the reader's demo mode"})["id"]
        except (GiteaError, KeyError, TypeError):
            return None

    def open_issue(self, title: str, body: str, report: dict, screenshot: bytes | None) -> dict:
        label = self.label_id()
        issue = self.call("POST", "/issues", {"title": title, "body": body, **({"labels": [label]} if label else {})})
        number = issue["number"]
        if screenshot:
            try:
                asset = self.call("POST", f"/issues/{number}/assets?name=page.jpg", files=("page.jpg", "image/jpeg", screenshot))
                body = body.replace("<!-- page picture -->", f"![The page when the bug was reported]({asset['browser_download_url']})", 1)
                self.call("PATCH", f"/issues/{number}", {"body": body})
            except (GiteaError, KeyError, TypeError):
                pass  # the issue is open; the picture is a nice-to-have
        try:
            blob = json.dumps(report, ensure_ascii=False, indent=1).encode("utf-8")
            self.call("POST", f"/issues/{number}/assets?name=report.json", files=("report.json", "application/json", blob))
        except GiteaError:
            pass
        return {"number": number, "url": issue.get("html_url") or f"{self.issues_url}/{number}"}

    def list_open(self) -> list[dict]:
        issues = self.call("GET", "/issues?" + urlencode({"state": "open", "type": "issues", "labels": BUG_LABEL, "limit": 50}))
        return [{"number": i["number"], "title": i["title"], "url": i.get("html_url"), "created": i.get("created_at")} for i in issues or []]


class Handler(BaseHTTPRequestHandler):
    server_version = "ebooks/1"
    store: Store
    events: EventLog
    bugs: GiteaIssues
    static: Path

    # ---------- helpers ----------

    def send_json(self, obj, status=HTTPStatus.OK):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if len(body) > GZIP_MIN and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gzip.compress(body, compresslevel=5)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def error(self, status, message):
        self.send_json({"error": message}, status)

    def read_body(self, limit: int) -> bytes | None:
        length = int(self.headers.get("Content-Length") or 0)
        if length > limit:
            self.error(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, f"body over {limit} bytes")
            return None
        return self.rfile.read(length)

    def route(self):
        parts = [unquote(p) for p in urlparse(self.path).path.split("/") if p]
        return parts

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    # ---------- dispatch ----------

    def do_GET(self):
        parts = self.route()
        try:
            if parts == ["healthz"]:
                return self.send_healthz()
            if parts[:1] == ["api"]:
                return self.api_get(parts[1:])
            return self.serve_static(parts)
        except ValueError as e:
            return self.error(HTTPStatus.BAD_REQUEST, str(e))

    def send_healthz(self):
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        checks = []
        data_root = self.store.books.parent
        try:
            books = self.store.summaries()
            checks.append({
                "id": "books",
                "label": "Book library",
                "status": "pass",
                "value": len(books),
                "unit": "books",
                "detail": f"{len(books)} book{'s' if len(books) != 1 else ''} readable",
            })
        except OSError as e:
            checks.append({
                "id": "books",
                "label": "Book library",
                "status": "fail",
                "detail": f"Cannot read books directory: {e}",
                "notify": "page",
            })
        writable = data_root.is_dir() and os.access(data_root, os.W_OK | os.X_OK)
        checks.append({
            "id": "data.writable",
            "label": "Data directory writable",
            "status": "pass" if writable else "fail",
            "detail": "Writable" if writable else f"Data directory is not writable: {data_root}",
            "notify": "page",
        })
        has_reader = (self.static / "reader.html").is_file()
        checks.append({
            "id": "static",
            "label": "Web app bundle",
            "status": "pass" if has_reader else "warn",
            "detail": "reader.html present" if has_reader else "reader.html missing in static directory",
            "notify": "digest",
        })
        statuses = {c["status"] for c in checks}
        overall = "fail" if "fail" in statuses else "warn" if "warn" in statuses else "pass"
        http_status = HTTPStatus.SERVICE_UNAVAILABLE if overall == "fail" else HTTPStatus.OK
        summary = "All checks passing" if overall == "pass" else "; ".join(
            f"{c['label']}: {c['detail']}" for c in checks if c["status"] != "pass"
        )
        self.send_json({
            "schema": 1,
            "app": os.environ.get("EBOOKS_APP_NAME", "ebooks"),
            "version": os.environ.get("EBOOKS_COMMIT", ""),
            "status": overall,
            "time": now,
            "summary": summary,
            "checks": checks,
        }, http_status)

    def do_HEAD(self):
        return self.do_GET()

    def do_PUT(self):
        parts = self.route()
        try:
            if len(parts) == 3 and parts[:2] == ["api", "books"]:
                return self.put_meta(parts[2])
            if len(parts) == 5 and parts[:2] == ["api", "books"] and parts[3] == "pages":
                return self.put_page(parts[2], int(parts[4]))
            if len(parts) == 5 and parts[:2] == ["api", "books"] and parts[3] == "figures":
                return self.put_page(parts[2], int(parts[4]), "figure")
            if len(parts) == 5 and parts[:2] == ["api", "books"] and parts[3] == "narrator":
                return self.put_narrator(parts[2], parts[4])
            if len(parts) == 5 and parts[:2] == ["api", "books"] and parts[3] == "narrator-inbox":
                return self.put_inbox(parts[2], parts[4])
            if parts == ["api", "names"]:
                return self.put_names()
            if parts == ["api", "grownup-pin"]:
                return self.put_pin()
            if parts == ["api", "hints"]:
                return self.put_hints()
            if parts == ["api", "pronunciations"]:
                return self.put_pronunciations()
            if len(parts) == 3 and parts[:2] == ["api", "phonograms"]:
                return self.put_phonogram(parts[2])
            if parts == ["api", "vocab-progress"]:
                return self.put_vocab_progress()
        except ValueError as e:
            return self.error(HTTPStatus.BAD_REQUEST, str(e))
        self.error(HTTPStatus.NOT_FOUND, "not found")

    def do_POST(self):
        parts = self.route()
        try:
            if len(parts) == 4 and parts[:2] == ["api", "books"] and parts[3] == "progress":
                return self.post_progress(parts[2])
            if parts[:2] == ["api", "books"] and parts[3:] == ["narrator", "prune"] and len(parts) == 5:
                self.store.dir(parts[2])
                return self.send_json({"ok": True, "removed": self.store.prune_narrator(parts[2])})
            if parts == ["api", "events"]:
                return self.post_events()
            if parts == ["api", "marks"]:
                return self.post_mark()
            if parts == ["api", "vocab-progress"]:
                return self.post_vocab_progress()
            if parts == ["api", "bugs"]:
                return self.post_bug()
        except ValueError as e:
            return self.error(HTTPStatus.BAD_REQUEST, str(e))
        self.error(HTTPStatus.NOT_FOUND, "not found")

    def do_DELETE(self):
        parts = self.route()
        try:
            if len(parts) == 3 and parts[:2] == ["api", "books"]:
                if self.store.delete(parts[2]):
                    return self.send_json({"ok": True})
                return self.error(HTTPStatus.NOT_FOUND, "no such book")
            if len(parts) == 4 and parts[:2] == ["api", "books"] and parts[3] in ("narrator", "narrator-inbox"):
                d = self.store.dir(parts[2]) / parts[3]
                if parts[3] == "narrator-inbox":
                    shutil.rmtree(d, ignore_errors=True)  # uploads in progress: nothing worth keeping
                    return self.send_json({"ok": True})
                return self.send_json({"ok": self.store.remove_dir(d, f"{parts[2]}-narrator")})
            if parts == ["api", "phonograms"]:
                return self.delete_phonograms()
        except ValueError as e:
            return self.error(HTTPStatus.BAD_REQUEST, str(e))
        self.error(HTTPStatus.NOT_FOUND, "not found")

    # ---------- API ----------

    def api_get(self, parts):
        if parts == ["health"]:
            return self.send_json({"ok": True, "books": len(self.store.summaries()), "api": API_VERSION})
        if parts == ["books"]:
            return self.send_json(self.store.summaries())
        if parts == ["names"]:
            return self.send_json(self.events.read_names())
        if parts == ["marks"]:
            return self.send_json(self.events.read_marks())
        if parts == ["grownup-pin"]:
            return self.send_json({"pin": self.read_pin()})
        if parts == ["hints"]:
            return self.send_json(self.read_hints())
        if parts == ["pronunciations"]:
            return self.send_json(self.read_pronunciations())
        if parts == ["vocab-progress"]:
            return self.send_json(self.events.read_vocab_progress())
        if parts == ["vocab"]:
            return self.get_vocab()
        if len(parts) == 2 and parts[0] == "phonograms":
            # A phonogram pack recorded by a person (tools/phonics/clips.py split); without one the app uses its built-in sounds.
            if parts[1] not in ("index.json", "sounds.wav"):
                return self.error(HTTPStatus.NOT_FOUND, "not found")
            f = self.store.books.parent / "phonograms" / parts[1]
            if not f.is_file():
                return self.error(HTTPStatus.NOT_FOUND, "no recorded phonograms")
            return self.send_file(f, "no-cache")
        if parts == ["bugs"]:
            out = {"configured": self.bugs.configured, "issuesUrl": self.bugs.issues_url}
            try:
                out["open"] = self.bugs.list_open() if out["configured"] else []
            except GiteaError as e:
                out["error"] = str(e)
            return self.send_json(out)
        if parts == ["events"]:
            return self.send_json({"events": self.events.read_sorted()})
        if len(parts) == 2 and parts[0] == "books":
            meta = self.store.read_meta(parts[1])
            if meta is None:
                return self.error(HTTPStatus.NOT_FOUND, "no such book")
            for i, page in enumerate(meta.get("pages") or []):
                page["src"] = f"/api/books/{parts[1]}/pages/{i + 1}"
            for i, fig in enumerate(meta.get("figures") or []):
                fig["src"] = f"/api/books/{parts[1]}/figures/{i + 1}"
            return self.send_json(meta)
        if len(parts) == 3 and parts[0] == "books" and parts[2] == "words":
            return self.send_json(self.page_words(parts[1]))
        if len(parts) == 4 and parts[0] == "books" and parts[2] == "pages":
            f = self.store.page_file(parts[1], int(parts[3]))
            if not f:
                return self.error(HTTPStatus.NOT_FOUND, "no such page")
            return self.send_file(f, "public, max-age=31536000, immutable")
        if len(parts) == 4 and parts[0] == "books" and parts[2] == "figures":
            f = self.store.page_file(parts[1], int(parts[3]), "figure")
            if not f:
                return self.error(HTTPStatus.NOT_FOUND, "no such picture")
            # The app asks with ?v=<book version>, so a re-saved book's pictures are fetched again.
            return self.send_file(f, "public, max-age=31536000, immutable")
        if parts == ["narrator-jobs"]:
            jobs = []
            for d in self.store.books.iterdir():
                if (d / "narrator-inbox" / "job.json").exists() and ID_RE.match(d.name):
                    st = self.store.inbox_state(d.name)
                    # The narrator worker asks every 30 s, and finished jobs stay listed: the title comes
                    # from the summary kept in memory, not from reading the whole book each time.
                    base = self.store.summary_base(d) or {}
                    jobs.append({"book": d.name, "title": base.get("title"), "plan": st.get("plan"), "job": st.get("job"), "status": st.get("status")})
            return self.send_json(jobs)
        if len(parts) == 3 and parts[0] == "books" and parts[2] == "narrator-inbox":
            return self.send_json(self.store.inbox_state(parts[1]))
        if len(parts) == 4 and parts[0] == "books" and parts[2] == "narrator-inbox":
            f = self.store.inbox_file(parts[1], parts[3])
            if not f.is_file():
                return self.error(HTTPStatus.NOT_FOUND, "no such inbox file")
            return self.send_file(f, "no-store")
        if len(parts) == 4 and parts[0] == "books" and parts[2] == "narrator":
            f = self.store.narrator_file(parts[1], parts[3])
            if not f.is_file():
                return self.error(HTTPStatus.NOT_FOUND, "no such narrator file")
            fixed = parts[3] not in ("index.json", "overrides.json")
            return self.send_file(f, "public, max-age=31536000, immutable" if fixed else "no-cache")
        return self.error(HTTPStatus.NOT_FOUND, "not found")

    def page_words(self, book_id: str) -> dict:
        """Word boxes of the asked-for pages only: whole books run to 13 MB, the report needs a handful of pages."""
        q = parse_qs(urlparse(self.path).query).get("pages", [""])[0]
        try:
            wanted = {int(x) for x in q.split(",") if x.strip()}
        except ValueError:
            raise ValueError("pages: comma-separated page numbers, 0-based")
        meta = self.store.read_meta(book_id)
        if meta is None:
            return {"id": book_id, "missing": True, "pages": {}}
        pages = meta.get("pages") or []
        out = {}
        for i in sorted(wanted):
            if 0 <= i < len(pages):
                out[str(i)] = [
                    {k: w.get(k) for k in ("text", "x0", "y0", "x1", "y1")}
                    for b in pages[i].get("bubbles") or []
                    for w in b.get("words") or []
                ]
        return {"id": book_id, "removedPages": meta.get("removedPages") or [], "pages": out}

    def put_meta(self, book_id):
        body = self.read_body(MAX_META)
        if body is None:
            return
        try:
            meta = json.loads(body)
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(meta, dict) or meta.get("kind") not in ("text", "pages"):
            return self.error(HTTPStatus.BAD_REQUEST, "book needs kind text or pages")
        meta["id"] = book_id
        pages = meta.get("pages") or []
        figures = meta.get("figures") or []
        if not isinstance(figures, list) or not all(isinstance(f, dict) for f in figures):
            return self.error(HTTPStatus.BAD_REQUEST, "figures must be a list of objects")
        for item in pages + figures:
            # Images travel separately; never store blobs or URLs in metadata.
            item.pop("image", None)
            item.pop("src", None)
        self.store.write_meta(book_id, meta)
        # Drop page images and pictures beyond the new counts.
        for kind, count in (("page", len(pages)), ("figure", len(figures))):
            for f in self.store.dir(book_id).glob(f"{kind}-*"):
                m = re.match(rf"{kind}-(\d+)\.", f.name)
                if m and int(m.group(1)) > count:
                    f.unlink()
        return self.send_json({"ok": True, "id": book_id})

    def put_page(self, book_id, n, kind="page"):
        if n < 1 or n > 100000:
            raise ValueError(f"bad {kind} number")
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip()
        ext = IMAGE_TYPES.get(ctype)
        if not ext:
            return self.error(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "send image/jpeg, image/png or image/webp")
        body = self.read_body(MAX_IMAGE)
        if body is None:
            return
        old = self.store.page_file(book_id, n, kind)
        new = self.store.dir(book_id) / f"{kind}-{n:04d}{ext}"
        write_atomic(new, body)
        if old and old != new:
            old.unlink(missing_ok=True)
        return self.send_json({"ok": True, "src": f"/api/books/{book_id}/{kind}s/{n}"})

    def put_narrator(self, book_id, name):
        path = self.store.narrator_file(book_id, name)
        if self.store.read_meta(book_id) is None:
            return self.error(HTTPStatus.NOT_FOUND, "no such book")
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip()
        want = "application/json" if name.endswith(".json") else "audio/mp4"
        if ctype != want:
            return self.error(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, f"send {want}")
        body = self.read_body(MAX_NARRATOR_FILE if name != "overrides.json" else 256 * 1024)
        if body is None:
            return
        if name.endswith(".json"):
            try:
                data = json.loads(body)
            except json.JSONDecodeError:
                return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
            if not isinstance(data, dict):
                return self.error(HTTPStatus.BAD_REQUEST, "send a JSON object")
            if name == "overrides.json":
                computer = data.get("computer") or []
                alt = data.get("alt") or {}
                off = data.get("ctxOff") or []
                if not (isinstance(computer, list) and isinstance(alt, dict) and isinstance(off, list)):
                    return self.error(HTTPStatus.BAD_REQUEST, "send {\"computer\": [...], \"alt\": {...}, \"ctxOff\": [...]}")
                data = {
                    "computer": sorted({w[:100] for w in computer if isinstance(w, str) and w}),
                    "alt": {k[:100]: v for k, v in alt.items() if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 10},
                    "ctxOff": sorted({p[:40] for p in off if isinstance(p, str) and p}),
                }
                body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        write_atomic(path, body)
        return self.send_json({"ok": True})

    def put_inbox(self, book_id, name):
        path = self.store.inbox_file(book_id, name)
        if self.store.read_meta(book_id) is None:
            return self.error(HTTPStatus.NOT_FOUND, "no such book")
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip()
        want = "application/json" if name.endswith(".json") else "application/octet-stream"
        if ctype != want:
            return self.error(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, f"send {want}")
        body = self.read_body(MAX_INBOX_PART if want != "application/json" else 256 * 1024)
        if body is None:
            return
        if name.endswith(".json"):
            try:
                if not isinstance(json.loads(body), dict):
                    raise ValueError
            except ValueError:
                return self.error(HTTPStatus.BAD_REQUEST, "send a JSON object")
        write_atomic(path, body)
        return self.send_json({"ok": True, "size": len(body)})

    def post_progress(self, book_id):
        body = self.read_body(4096)
        if body is None:
            return
        meta = self.store.read_meta(book_id)
        if meta is None:
            return self.error(HTTPStatus.NOT_FOUND, "no such book")
        data = json.loads(body or b"{}")
        for key in ("position", "opened"):
            if isinstance(data.get(key), (int, float)):
                meta[key] = data[key]
        self.store.write_meta(book_id, meta)
        return self.send_json({"ok": True})

    def post_events(self):
        body = self.read_body(MAX_EVENTS_BODY)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        events = data.get("events") if isinstance(data, dict) else None
        if not isinstance(events, list):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"events\": [...]}")
        added, skipped = self.events.add(events)
        return self.send_json({"ok": True, "added": added, "skipped": skipped})

    def put_names(self):
        body = self.read_body(1024 * 1024)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"names\": [...], \"notNames\": [...]}")
        lists = {k: sorted({w[:100] for w in data.get(k) or [] if isinstance(w, str) and w}) for k in ("names", "notNames")}
        write_atomic(self.events.names_path, json.dumps(lists, ensure_ascii=False).encode("utf-8"))
        return self.send_json({"ok": True, **lists})

    def pin_path(self) -> Path:
        # Next to books/ in the data folder. Deleting this file is how a forgotten PIN is reset.
        return self.store.books.parent / "grownup-pin.json"

    def read_pin(self) -> dict | None:
        """The grown-ups' PIN as the reader stores it: a salt and the hash of salt + PIN, never the digits."""
        try:
            data = json.loads(self.pin_path().read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(data, dict) or not PIN_HASH_RE.match(str(data.get("hash"))) or not isinstance(data.get("salt"), str):
            return None
        return {"salt": data["salt"], "hash": data["hash"]}

    def put_pin(self):
        body = self.read_body(4096)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        # Only an explicit null turns the PIN off: an empty or garbled body must not unlock the reader.
        pin = data["pin"] if isinstance(data, dict) and "pin" in data else False
        if pin is None:
            self.pin_path().unlink(missing_ok=True)
            return self.send_json({"ok": True, "pin": None})
        if not isinstance(pin, dict) or not PIN_HASH_RE.match(str(pin.get("hash"))) or not isinstance(pin.get("salt"), str) or len(pin["salt"]) > 64:
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"pin\": {\"salt\": \"...\", \"hash\": \"<sha-256 hex>\"}} or {\"pin\": null}")
        pin = {"salt": pin["salt"], "hash": pin["hash"]}
        write_atomic(self.pin_path(), json.dumps(pin).encode("utf-8"))
        return self.send_json({"ok": True, "pin": pin})

    def hints_path(self) -> Path:
        return self.store.books.parent / "hints.json"

    def read_hints(self) -> dict:
        """The grown-ups' sound-it-out settings: the phonics patterns ticked as known and how many hints come before the word."""
        try:
            data = json.loads(self.hints_path().read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        return clean_hints(data)

    def put_hints(self):
        body = self.read_body(64 * 1024)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict) or not isinstance(data.get("known"), list):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"known\": [...], \"maxSteps\": 1|2, \"glowFirst\": bool, \"updated\": ms}")
        hints = clean_hints(data)
        write_atomic(self.hints_path(), json.dumps(hints).encode("utf-8"))
        return self.send_json(hints)

    def pronunciations_path(self) -> Path:
        return self.store.books.parent / "pronunciations.json"

    def read_pronunciations(self) -> dict:
        try:
            data = json.loads(self.pronunciations_path().read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            data = {}
        return clean_pronunciations(data)

    def put_pronunciations(self):
        body = self.read_body(128 * 1024)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict) or not isinstance(data.get("entries"), dict):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"entries\": {\"word\": \"say as\"}, \"updated\": ms}")
        prons = clean_pronunciations(data)
        write_atomic(self.pronunciations_path(), json.dumps(prons).encode("utf-8"))
        return self.send_json(prons)

    def get_vocab(self):
        qs = parse_qs(urlparse(self.path).query)
        try:
            days = int(qs.get("days", ["30"])[0])
            limit = int(qs.get("limit", ["30"])[0])
        except ValueError:
            raise ValueError("days and limit must be integers")
        days = max(0, min(3650, days))
        limit = max(1, min(200, limit))
        include_mastered = qs.get("includeMastered", ["0"])[0].lower() in ("1", "true", "yes")
        titles = {s["id"]: s.get("title") or s["id"] for s in self.store.summaries() if s.get("id")}
        return self.send_json(self.events.vocab_summary(titles, days=days, limit=limit, include_mastered=include_mastered))

    def put_vocab_progress(self):
        body = self.read_body(1024 * 1024)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict) or not isinstance(data.get("words"), dict):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"words\": {...}, \"updated\": ms}")
        saved = self.events.write_vocab_progress(data)
        return self.send_json(saved)

    def put_phonogram(self, name: str):
        if name not in ("index.json", "sounds.wav"):
            return self.error(HTTPStatus.NOT_FOUND, "not found")
        body = self.read_body(MAX_PHONOGRAM_WAV if name == "sounds.wav" else 256 * 1024)
        if body is None:
            return
        if name == "sounds.wav":
            if len(body) < 44 or body[:4] != b"RIFF" or body[8:12] != b"WAVE":
                return self.error(HTTPStatus.BAD_REQUEST, "expected a WAV audio file")
        else:
            try:
                data = json.loads(body or b"{}")
            except json.JSONDecodeError:
                return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
            if (
                not isinstance(data, dict)
                or data.get("version") != 1
                or data.get("file") != "sounds.wav"
                or not isinstance(data.get("clips"), dict)
            ):
                return self.error(HTTPStatus.BAD_REQUEST, "invalid phonogram index")
            body = (json.dumps(data, indent=1) + "\n").encode("utf-8")
        dest = self.store.books.parent / "phonograms" / name
        write_atomic(dest, body)
        return self.send_json({"ok": True, "file": name, "bytes": len(body)})

    def delete_phonograms(self):
        pack = self.store.books.parent / "phonograms"
        removed = False
        for name in ("index.json", "sounds.wav"):
            p = pack / name
            if p.is_file():
                p.unlink()
                removed = True
        return self.send_json({"ok": True, "removed": removed})

    def post_vocab_progress(self):
        body = self.read_body(16 * 1024)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict) or not isinstance(data.get("word"), str) or not isinstance(data.get("result"), str):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"word\": \"...\", \"result\": \"correct\"|\"hint\"|\"mastered\"|\"reset\"}")
        norm, entry, ts = self.events.record_vocab_result(data["word"], data["result"], data.get("t"))
        return self.send_json({"ok": True, "word": norm, "entry": entry, "updated": ts})

    def post_mark(self):
        body = self.read_body(64 * 1024)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict):
            data = {}
        tap = data.get("tap")
        if tap is not None:
            if not isinstance(tap, str) or not tap or len(tap) > 64 or not isinstance(data.get("misclick"), bool):
                return self.error(HTTPStatus.BAD_REQUEST, "send {\"tap\": id, \"misclick\": true|false}")
            return self.send_json({"ok": True, **self.events.mark_misclick(tap, data["misclick"])})
        session = data.get("session")
        if not isinstance(session, str) or not session or len(session) > 64 or not isinstance(data.get("demo"), bool):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"session\": id, \"demo\": true|false}")
        return self.send_json({"ok": True, **self.events.mark_session(session, data["demo"])})

    def post_bug(self):
        body = self.read_body(MAX_BUG)
        if body is None:
            return
        try:
            data = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.error(HTTPStatus.BAD_REQUEST, "invalid JSON")
        if not isinstance(data, dict) or not isinstance(data.get("title"), str) or not isinstance(data.get("body"), str):
            return self.error(HTTPStatus.BAD_REQUEST, "send {\"title\": ..., \"body\": ..., \"report\": {...}}")
        shot = None
        m = re.match(r"^data:image/jpeg;base64,(.+)$", data.get("screenshot") or "", re.S)
        if m:
            try:
                shot = base64.b64decode(m.group(1), validate=True)
            except ValueError:
                shot = None
        report = data.get("report") if isinstance(data.get("report"), dict) else {}
        try:
            issue = self.bugs.open_issue(data["title"].strip()[:200] or "Bug report", data["body"][:60000], report, shot)
        except GiteaError as e:
            return self.error(HTTPStatus.BAD_GATEWAY, str(e))
        return self.send_json({"ok": True, **issue})

    # ---------- static app ----------

    def serve_static(self, parts):
        rel = Path(*parts) if parts else Path("index.html")
        target = (self.static / rel).resolve()
        if not str(target).startswith(str(self.static.resolve())) or not target.is_file():
            if not parts or "." not in parts[-1]:
                target = self.static / "index.html"
            else:
                return self.error(HTTPStatus.NOT_FOUND, "not found")
        cache = "public, max-age=31536000, immutable" if parts[:1] == ["assets"] else "no-cache"
        return self.send_file(target, cache)

    def send_file(self, path: Path, cache: str):
        data = path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8097)
    ap.add_argument("--static", type=Path, default=Path(__file__).resolve().parent.parent / "dist")
    ap.add_argument("--gitea-url", help="Gitea for bug reports, e.g. http://gitea.local:3000 (default: EBOOKS_GITEA_URL)")
    ap.add_argument("--gitea-repo", help="owner/repo for bug reports (default: EBOOKS_GITEA_REPO)")
    ap.add_argument("--data", type=Path, default=Path(__file__).resolve().parent.parent / "data")
    args = ap.parse_args(argv)
    settings = read_settings(args.data)
    args.gitea_url = args.gitea_url or settings.get("EBOOKS_GITEA_URL", "")
    args.gitea_repo = args.gitea_repo or settings.get("EBOOKS_GITEA_REPO", "")
    Handler.store = Store(args.data)
    Handler.events = EventLog(args.data)
    Handler.bugs = GiteaIssues(args.gitea_url, args.gitea_repo, args.data / "gitea-token")
    Handler.static = args.static
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"ebooks server on http://{args.host}:{args.port} (app {args.static}, data {args.data})", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
