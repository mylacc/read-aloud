"""Run: python3 -m unittest server/test_server.py"""

import gzip
import os
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock
from http.server import ThreadingHTTPServer
from pathlib import Path

import importlib.util

_spec = importlib.util.spec_from_file_location("ebooks_server", Path(__file__).parent / "server.py")
server = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(server)


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        (root / "static").mkdir()
        (root / "static" / "index.html").write_text("<h1>app</h1>")
        (root / "static" / "assets").mkdir()
        (root / "static" / "assets" / "a.js").write_text("x=1")
        server.Handler.store = server.Store(root / "data")
        server.Handler.events = server.EventLog(root / "data")
        server.Handler.bugs = server.GiteaIssues("http://127.0.0.1:9", "owner/ebook", root / "data" / "gitea-token")
        server.Handler.static = root / "static"
        self.root = root
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmp.cleanup()

    def req(self, method, path, body=None, ctype="application/json"):
        data = json.dumps(body).encode() if isinstance(body, (dict, list)) else body
        r = urllib.request.Request(self.base + path, data=data, method=method, headers={"Content-Type": ctype})
        try:
            with urllib.request.urlopen(r) as resp:
                raw = resp.read()
                return resp.status, resp.headers, raw
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_report_words_gzip_and_cached_summaries(self):
        w = lambda text, x: {"text": text, "x0": x, "y0": 0, "x1": x + 5, "y1": 4, "confidence": 90}
        meta = {"title": "Comic", "kind": "pages", "created": 1, "opened": 5, "position": 0,
                "removedPages": [{"index": 3, "at": 7}],
                "pages": [{"width": 10, "height": 20, "bubbles": [{"x0": 0, "y0": 0, "x1": 9, "y1": 9, "words": [w("a", 0), w("b", 6)]}]},
                          {"width": 10, "height": 20, "bubbles": [{"x0": 0, "y0": 0, "x1": 9, "y1": 9, "words": [w("c", 0)]}]}]}
        self.req("PUT", "/api/books/abc123", meta)
        got = json.loads(self.req("GET", "/api/books/abc123/words?pages=1,9")[2])
        self.assertEqual(got["removedPages"], [{"index": 3, "at": 7}])
        self.assertEqual(got["pages"], {"1": [{"text": "c", "x0": 0, "y0": 0, "x1": 5, "y1": 4}]})
        self.assertEqual(self.req("GET", "/api/books/nobook1/words?pages=0")[0], 200)
        self.assertEqual(self.req("GET", "/api/books/abc123/words?pages=x")[0], 400)
        self.assertEqual(json.loads(self.req("GET", "/api/health")[2])["api"], 4)

        books = json.loads(self.req("GET", "/api/books")[2])
        self.assertEqual(books[0]["removedPages"], [{"index": 3, "at": 7}])
        # The cached summary follows a change to meta.json.
        meta["title"] = "Renamed"
        self.req("PUT", "/api/books/abc123", meta)
        self.assertEqual(json.loads(self.req("GET", "/api/books")[2])[0]["title"], "Renamed")

        # Big JSON is gzipped for a client that asks; the events cache follows new events.
        self.req("POST", "/api/events", {"events": [{"id": f"e{i}", "type": "tap", "t": 1000 - i, "session": "s", "book": "abc123", "word": "x" * 50} for i in range(300)]})
        r = urllib.request.Request(self.base + "/api/events", headers={"Accept-Encoding": "gzip"})
        with urllib.request.urlopen(r) as resp:
            self.assertEqual(resp.headers["Content-Encoding"], "gzip")
            evs = json.loads(gzip.decompress(resp.read()))["events"]
        self.assertEqual([e["t"] for e in evs[:2]], [701, 702])
        self.req("POST", "/api/events", {"events": [{"id": "late", "type": "tap", "t": 0, "session": "s", "book": "abc123"}]})
        evs = json.loads(self.req("GET", "/api/events")[2])["events"]
        self.assertEqual((len(evs), evs[0]["id"]), (301, "late"))

    def test_text_book_pictures(self):
        """Text books keep their charts and photos: one image file per entry of meta "figures"."""
        png = b"\x89PNG\r\n\x1a\nfake"
        self.assertEqual(self.req("PUT", "/api/books/txt1234/figures/1", png, "image/png")[0], 200)
        status, _, body = self.req("PUT", "/api/books/txt1234/figures/2", b"\xff\xd8jpeg", "image/jpeg")
        self.assertEqual((status, json.loads(body)["src"]), (200, "/api/books/txt1234/figures/2"))
        self.assertEqual(self.req("PUT", "/api/books/txt1234/figures/3", b"x", "text/plain")[0], 415)
        meta = {"title": "Money", "kind": "text", "created": 1, "opened": 1, "position": 0, "text": "Hi.\n\n[Figure 1]\n\n[Figure 2]",
                "figures": [{"label": "Figure 1", "width": 40, "height": 30, "src": "dropped", "image": "dropped"},
                            {"label": "Figure 2", "width": 40, "height": 30}]}
        self.assertEqual(self.req("PUT", "/api/books/txt1234", meta)[0], 200)
        stored = json.loads((self.root / "data" / "books" / "txt1234" / "meta.json").read_text())
        self.assertEqual(stored["figures"][0], {"label": "Figure 1", "width": 40, "height": 30})
        got = json.loads(self.req("GET", "/api/books/txt1234")[2])
        self.assertEqual([f["src"] for f in got["figures"]], ["/api/books/txt1234/figures/1", "/api/books/txt1234/figures/2"])
        status, headers, body = self.req("GET", "/api/books/txt1234/figures/1?v=1")
        self.assertEqual((status, headers["Content-Type"], body), (200, "image/png", png))
        self.assertEqual(self.req("GET", "/api/books/txt1234/figures/9")[0], 404)
        # A save that lists fewer pictures drops the files past the end; page images are not touched.
        meta["figures"] = meta["figures"][:1]
        self.req("PUT", "/api/books/txt1234", meta)
        self.assertEqual(self.req("GET", "/api/books/txt1234/figures/2")[0], 404)
        self.assertEqual(self.req("GET", "/api/books/txt1234/figures/1")[0], 200)
        self.assertEqual(self.req("PUT", "/api/books/txt1234", {**meta, "figures": "nope"})[0], 400)

    def test_book_lifecycle(self):
        meta = {"title": "Comic", "kind": "pages", "created": 1, "opened": 5, "position": 0, "comic": True,
                "pages": [{"width": 10, "height": 20, "bubbles": [], "image": "should be dropped"},
                          {"width": 10, "height": 20, "bubbles": []}]}
        self.assertEqual(self.req("PUT", "/api/books/abc123", meta)[0], 200)
        self.assertEqual(self.req("PUT", "/api/books/abc123/pages/1", b"\xff\xd8jpeg", "image/jpeg")[0], 200)
        self.assertEqual(self.req("PUT", "/api/books/abc123/pages/2", b"png", "image/png")[0], 200)

        status, _, raw = self.req("GET", "/api/books")
        books = json.loads(raw)
        self.assertEqual(books[0]["size"], 2)
        self.assertEqual(books[0]["cover"], "/api/books/abc123/pages/1")

        got = json.loads(self.req("GET", "/api/books/abc123")[2])
        self.assertEqual(got["pages"][1]["src"], "/api/books/abc123/pages/2")
        self.assertNotIn("image", got["pages"][0])

        status, headers, raw = self.req("GET", "/api/books/abc123/pages/2")
        self.assertEqual((status, headers["Content-Type"], raw), (200, "image/png", b"png"))

        self.req("POST", "/api/books/abc123/progress", {"position": 1, "opened": 99})
        self.assertEqual(json.loads(self.req("GET", "/api/books/abc123")[2])["position"], 1)

        # Shrinking the book removes the extra page image.
        meta["pages"] = meta["pages"][:1]
        self.req("PUT", "/api/books/abc123", meta)
        self.assertEqual(self.req("GET", "/api/books/abc123/pages/2")[0], 404)

        self.assertEqual(self.req("DELETE", "/api/books/abc123")[0], 200)
        self.assertEqual(self.req("GET", "/api/books")[2], b"[]")
        self.assertEqual(len(list((self.root / "data" / "trash").iterdir())), 1)

    def test_rejects_bad_input(self):
        self.assertEqual(self.req("PUT", "/api/books/..%2Fetc", {"kind": "text"})[0], 400)
        self.assertEqual(self.req("PUT", "/api/books/abc123", {"kind": "zip"})[0], 400)
        self.assertEqual(self.req("PUT", "/api/books/abc123/pages/1", b"x", "text/html")[0], 415)
        self.assertEqual(self.req("GET", "/../../etc/passwd")[0] in (200, 404), True)
        status, _, raw = self.req("GET", "/../../etc/passwd")
        self.assertNotIn(b"root:", raw)

    def test_events(self):
        tap = {"id": "e1", "type": "tap", "t": 2, "session": "s", "book": "b", "loc": 3, "word": "Cat", "norm": "cat", "name": True, "extra": "dropped"}
        view = {"id": "e0", "type": "view", "t": 1, "session": "s", "book": "b", "loc": 3, "words": 40, "demo": True}
        bad = [{"id": "x", "type": "launch", "t": 1, "session": "s", "book": "b"}, {"type": "tap"}, "nope"]
        status, _, raw = self.req("POST", "/api/events", {"events": [tap, view, *bad]})
        self.assertEqual((status, json.loads(raw)["added"]), (200, 2))
        # Resending (the device didn't hear the reply) stores nothing twice.
        self.assertEqual(json.loads(self.req("POST", "/api/events", {"events": [tap]})[2])["added"], 0)
        got = json.loads(self.req("GET", "/api/events")[2])["events"]
        self.assertEqual([e["id"] for e in got], ["e0", "e1"])
        self.assertNotIn("extra", got[1])
        self.assertTrue(got[0]["demo"])
        self.assertTrue(got[1]["name"])
        # A fresh server process reads the stored ids back.
        server.Handler.events = server.EventLog(self.root / "data")
        self.assertEqual(json.loads(self.req("POST", "/api/events", {"events": [tap]})[2])["added"], 0)
        self.assertEqual(self.req("POST", "/api/events", {"nope": 1})[0], 400)

    def test_marks(self):
        self.assertEqual(json.loads(self.req("GET", "/api/marks")[2]), {"demoSessions": [], "notMisclicks": []})
        self.req("POST", "/api/marks", {"session": "s1", "demo": True})
        self.req("POST", "/api/marks", {"session": "s2", "demo": True})
        self.req("POST", "/api/marks", {"session": "s1", "demo": False})
        self.req("POST", "/api/marks", {"tap": "t1", "misclick": False})
        self.req("POST", "/api/marks", {"tap": "t2", "misclick": False})
        self.req("POST", "/api/marks", {"tap": "t2", "misclick": True})
        self.assertEqual(json.loads(self.req("GET", "/api/marks")[2]), {"demoSessions": ["s2"], "notMisclicks": ["t1"]})
        self.assertEqual(self.req("POST", "/api/marks", {"tap": "t3", "misclick": "no"})[0], 400)
        self.assertEqual(self.req("POST", "/api/marks", {"session": "s3", "demo": "yes"})[0], 400)

    def test_hint_events_keep_their_fields(self):
        tap = {"id": "t1", "type": "tap", "t": 5, "session": "s", "book": "b", "word": "night", "norm": "night", "k": 7,
               "voice": "sounds", "step": 1, "of": 3, "hint": "sounds", "pats": "cons,igh", "junk": "x"}
        said = {"id": "t2", "type": "slowtap", "t": 6, "session": "s", "book": "b", "word": "said", "step": 1, "of": 1,
                "hint": "word", "why": "red", "miss": "x" * 900}
        self.assertEqual(self.req("POST", "/api/events", {"events": [tap, said]})[0], 200)
        stored = {e["id"]: e for e in json.loads(self.req("GET", "/api/events")[2])["events"]}
        self.assertEqual(stored["t1"], {k: v for k, v in tap.items() if k != "junk"})
        self.assertEqual(stored["t2"]["why"], "red")
        self.assertEqual(len(stored["t2"]["miss"]), 400)

    def test_hint_settings(self):
        self.assertEqual(json.loads(self.req("GET", "/api/hints")[2]), {"known": [], "maxSteps": 2, "glowFirst": False, "marks": True, "terms": "og", "updated": 0})
        sent = {"known": ["cons", "a-short", "a_e", "cons", "<script>", 5], "maxSteps": 1, "glowFirst": True, "marks": False, "terms": "wilson", "updated": 1234, "extra": 1}
        want = {"known": ["cons", "a-short", "a_e"], "maxSteps": 1, "glowFirst": True, "marks": False, "terms": "wilson", "updated": 1234}
        self.assertEqual(json.loads(self.req("PUT", "/api/hints", sent)[2]), want)
        self.assertEqual(json.loads(self.req("GET", "/api/hints")[2]), want)
        for bad in ({}, {"known": "cons"}, []):
            self.assertEqual(self.req("PUT", "/api/hints", bad)[0], 400)
        self.assertEqual(json.loads(self.req("GET", "/api/hints")[2]), want)

    def test_pronunciations(self):
        self.assertEqual(json.loads(self.req("GET", "/api/pronunciations")[2]), {"entries": {}, "updated": 0})
        sent = {"entries": {"Quinoa!": "  Keen-wah ", "Siobhan": "Shih-vawn", "": "ignored", "bad": 99}, "updated": 5678}
        want = {"entries": {"quinoa": "Keen-wah", "siobhan": "Shih-vawn"}, "updated": 5678}
        self.assertEqual(json.loads(self.req("PUT", "/api/pronunciations", sent)[2]), want)
        self.assertEqual(json.loads(self.req("GET", "/api/pronunciations")[2]), want)
        for bad in ({}, {"entries": ["quinoa"]}, []):
            self.assertEqual(self.req("PUT", "/api/pronunciations", bad)[0], 400)
        self.assertEqual(json.loads(self.req("GET", "/api/pronunciations")[2]), want)

    def test_recorded_phonograms(self):
        self.assertEqual(self.req("GET", "/api/phonograms/index.json")[0], 404)
        wav = b"RIFF" + (36).to_bytes(4, "little") + b"WAVEfmt " + b"\x00" * 28
        idx = {"version": 1, "source": "recorded", "file": "sounds.wav", "clips": {"a": [0, 200]}}
        # Reject bad filenames, non-WAV data, and invalid indexes
        self.assertEqual(self.req("PUT", "/api/phonograms/secret.txt", b"no", "application/octet-stream")[0], 404)
        self.assertEqual(self.req("PUT", "/api/phonograms/sounds.wav", b"not-a-wav", "audio/wav")[0], 400)
        self.assertEqual(self.req("PUT", "/api/phonograms/index.json", {"version": 2})[0], 400)
        # Save valid WAV and index.json
        self.assertEqual(self.req("PUT", "/api/phonograms/sounds.wav", wav, "audio/wav")[0], 200)
        self.assertEqual(self.req("PUT", "/api/phonograms/index.json", idx)[0], 200)
        self.assertEqual(json.loads(self.req("GET", "/api/phonograms/index.json")[2]), idx)
        self.assertEqual(self.req("GET", "/api/phonograms/sounds.wav")[2], wav)
        self.assertEqual(self.req("GET", "/api/phonograms/secret.txt")[0], 404)
        # Delete reverts cleanly
        self.assertEqual(json.loads(self.req("DELETE", "/api/phonograms")[2]), {"ok": True, "removed": True})
        self.assertEqual(self.req("GET", "/api/phonograms/index.json")[0], 404)
        self.assertEqual(self.req("GET", "/api/phonograms/sounds.wav")[0], 404)

    def test_grownup_pin(self):
        rec = {"salt": "ab12", "hash": "0" * 64}
        self.assertEqual(json.loads(self.req("GET", "/api/grownup-pin")[2]), {"pin": None})
        self.assertEqual(self.req("PUT", "/api/grownup-pin", {"pin": {**rec, "shared": True}})[0], 200)
        self.assertEqual(json.loads(self.req("GET", "/api/grownup-pin")[2]), {"pin": rec})
        # Never the digits themselves, or anything that isn't a hash.
        for bad in ({"pin": "2468"}, {"pin": {"salt": "ab12", "hash": "2468"}}, {"pin": {"hash": "0" * 64}}, {}):
            self.assertEqual(self.req("PUT", "/api/grownup-pin", bad)[0], 400)
        self.assertEqual(json.loads(self.req("GET", "/api/grownup-pin")[2]), {"pin": rec})
        # A forgotten PIN: deleting its file in the data folder turns it off, no restart.
        (self.root / "data" / "grownup-pin.json").unlink()
        self.assertEqual(json.loads(self.req("GET", "/api/grownup-pin")[2]), {"pin": None})
        self.req("PUT", "/api/grownup-pin", {"pin": rec})
        self.assertEqual(self.req("PUT", "/api/grownup-pin", {"pin": None})[0], 200)
        self.assertFalse((self.root / "data" / "grownup-pin.json").exists())

    def test_names(self):
        self.assertEqual(json.loads(self.req("GET", "/api/names")[2]), {"names": [], "notNames": []})
        self.req("PUT", "/api/names", {"names": ["zylar", "baxter", "zylar", 3], "notNames": ["will"]})
        self.assertEqual(json.loads(self.req("GET", "/api/names")[2]), {"names": ["baxter", "zylar"], "notNames": ["will"]})

    def test_static(self):
        status, headers, raw = self.req("GET", "/")
        self.assertEqual((status, raw), (200, b"<h1>app</h1>"))
        self.assertIn("immutable", self.req("GET", "/assets/a.js")[1]["Cache-Control"])
        self.assertEqual(self.req("GET", "/missing.js")[0], 404)

    def test_narrator_pack(self):
        self.assertEqual(self.req("PUT", "/api/books/nobook1/narrator/index.json", {"files": []})[0], 404)
        self.req("PUT", "/api/books/abc123", {"title": "T", "kind": "text", "text": "Hi"})
        base = "/api/books/abc123/narrator/"
        self.assertEqual(self.req("PUT", base + "../meta.json", {"x": 1})[0], 404)
        self.assertEqual(self.req("PUT", base + "evil.sh", b"x", "audio/mp4")[0], 400)
        self.assertEqual(self.req("PUT", base + "w2610-000.m4a", b"x", "text/plain")[0], 415)
        self.assertEqual(self.req("PUT", base + "w2610-000.m4a", b"old", "audio/mp4")[0], 200)
        self.assertEqual(self.req("PUT", base + "w2611-000.m4a", b"new", "audio/mp4")[0], 200)
        self.assertEqual(self.req("PUT", base + "context-2611.json", {"version": 1, "units": []})[0], 200)
        index = {"version": 1, "files": ["w2611-000.m4a"], "context": "context-2611.json", "words": {}}
        self.assertEqual(self.req("PUT", base + "index.json", index)[0], 200)
        status, headers, raw = self.req("GET", base + "w2611-000.m4a")
        self.assertEqual((status, raw), (200, b"new"))
        self.assertIn("immutable", headers["Cache-Control"])
        self.assertEqual(self.req("GET", base + "index.json")[1]["Cache-Control"], "no-cache")
        status, _, raw = self.req("POST", base + "prune", {})
        self.assertEqual(json.loads(raw)["removed"], 1)
        self.assertEqual(self.req("GET", base + "w2610-000.m4a")[0], 404)
        self.assertEqual(self.req("GET", base + "context-2611.json")[0], 200)
        # Grown-up overrides are cleaned up on the way in.
        self.req("PUT", base + "overrides.json", {"computer": ["the", "the", 5], "alt": {"run": 1, "x": True}, "ctxOff": ["3:4"]})
        self.assertEqual(json.loads(self.req("GET", base + "overrides.json")[2]), {"computer": ["the"], "alt": {"run": 1}, "ctxOff": ["3:4"]})

    def test_tap_voice_is_logged(self):
        e = {"id": "e1", "type": "tap", "t": 1, "session": "s", "book": "b", "word": "Run", "voice": "context"}
        self.req("POST", "/api/events", {"events": [e]})
        self.assertEqual(json.loads(self.req("GET", "/api/events")[2])["events"][0]["voice"], "context")

    def fake_gitea(self):
        """A stand-in Gitea that records what the server sends it."""
        seen = []

        class Gitea(server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def handle_any(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                seen.append((self.command, self.path, self.headers.get("Authorization"), raw))
                path = self.path.split("?")[0]
                if path.endswith("/labels") and self.command == "GET":
                    out = [{"id": 7, "name": "bug report"}]
                elif path.endswith("/issues") and self.command == "POST":
                    out = {"number": 12, "html_url": "http://git/owner/ebook/issues/12"}
                elif path.endswith("/issues") and self.command == "GET":
                    out = [{"number": 12, "title": "Bug: x", "html_url": "u", "created_at": "c"}]
                elif "/assets" in path:
                    out = {"browser_download_url": "http://git/attachments/abc"}
                else:
                    out = {}
                body = json.dumps(out).encode()
                self.send_response(201 if self.command == "POST" else 200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = do_PATCH = handle_any

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Gitea)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        server.Handler.bugs.base = f"http://127.0.0.1:{httpd.server_address[1]}"
        return seen

    def test_bug_report_opens_an_issue(self):
        import base64
        seen = self.fake_gitea()
        (self.root / "data").mkdir(exist_ok=True)
        (self.root / "data" / "gitea-token").write_text("secret\n")
        shot = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8jpeg").decode()
        status, _, raw = self.req("POST", "/api/bugs", {"title": "Bug: box is off", "body": "note\n\n<!-- page picture -->\n", "report": {"note": "box is off"}, "screenshot": shot})
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["number"], 12)
        calls = [(m, p.split("?")[0]) for m, p, _, _ in seen]
        self.assertEqual(calls, [
            ("GET", "/api/v1/repos/owner/ebook/labels"),
            ("POST", "/api/v1/repos/owner/ebook/issues"),
            ("POST", "/api/v1/repos/owner/ebook/issues/12/assets"),
            ("PATCH", "/api/v1/repos/owner/ebook/issues/12"),
            ("POST", "/api/v1/repos/owner/ebook/issues/12/assets"),
        ])
        self.assertTrue(all(auth == "token secret" for _, _, auth, _ in seen))
        issue = json.loads(seen[1][3])
        self.assertEqual((issue["title"], issue["labels"]), ("Bug: box is off", [7]))
        self.assertIn(b"\xff\xd8jpeg", seen[2][3])
        self.assertIn("![The page when the bug was reported](http://git/attachments/abc)", json.loads(seen[3][3])["body"])
        self.assertIn(b'"note": "box is off"', seen[4][3])
        listing = json.loads(self.req("GET", "/api/bugs")[2])
        self.assertTrue(listing["configured"])
        self.assertEqual(listing["open"][0]["number"], 12)

    def test_bug_report_without_token(self):
        self.fake_gitea()
        status, _, raw = self.req("POST", "/api/bugs", {"title": "t", "body": "b"})
        self.assertEqual(status, 502)
        self.assertIn("gitea-token", json.loads(raw)["error"])
        self.assertFalse(json.loads(self.req("GET", "/api/bugs")[2])["configured"])
        self.assertEqual(self.req("POST", "/api/bugs", {"title": 1})[0], 400)
    def test_bug_report_without_gitea_settings(self):
        server.Handler.bugs = server.GiteaIssues("", "", self.root / "data" / "gitea-token")
        (self.root / "data" / "gitea-token").write_text("secret\n")
        status, _, raw = self.req("POST", "/api/bugs", {"title": "t", "body": "b"})
        self.assertEqual(status, 502)
        self.assertIn("settings.env", json.loads(raw)["error"])
        self.assertFalse(json.loads(self.req("GET", "/api/bugs")[2])["configured"])

    def test_settings_file_and_environment(self):
        data = self.root / "data"
        data.mkdir(exist_ok=True)
        (data / "settings.env").write_text("# comment\nEBOOKS_GITEA_URL = 'http://git.example:3000'\nEBOOKS_GITEA_REPO=a/b\n")
        with mock.patch.dict(os.environ, {"EBOOKS_GITEA_REPO": "c/d"}):
            got = server.read_settings(data)
        self.assertEqual((got["EBOOKS_GITEA_URL"], got["EBOOKS_GITEA_REPO"]), ("http://git.example:3000", "c/d"))
        self.assertEqual(server.read_settings(self.root / "missing"), {k: v for k, v in os.environ.items() if k.startswith("EBOOKS_") and v.strip()})

    def test_narrator_inbox(self):
        self.req("PUT", "/api/books/abc123", {"title": "T", "kind": "text", "text": "Hi"})
        base = "/api/books/abc123/narrator-inbox"
        self.assertEqual(self.req("PUT", base + "/evil.sh", b"x", "application/octet-stream")[0], 400)
        self.assertEqual(self.req("PUT", base + "/f000.part0000", b"x", "audio/mpeg")[0], 415)
        self.assertEqual(self.req("PUT", base + "/plan.json", {"files": [{"name": "1.mp3", "size": 6}], "mode": "story"})[0], 200)
        self.assertEqual(self.req("PUT", base + "/f000.part0000", b"abc", "application/octet-stream")[0], 200)
        self.assertEqual(self.req("PUT", base + "/f000.part0001", b"def", "application/octet-stream")[0], 200)
        st = json.loads(self.req("GET", base)[2])
        self.assertEqual(st["parts"], {"f000.part0000": 3, "f000.part0001": 3})
        self.assertEqual(st["plan"]["mode"], "story")
        # Not submitted yet: no job for the worker.
        self.assertEqual(json.loads(self.req("GET", "/api/narrator-jobs")[2]), [])
        self.req("PUT", base + "/job.json", {"submitted": 1})
        jobs = json.loads(self.req("GET", "/api/narrator-jobs")[2])
        self.assertEqual((jobs[0]["book"], jobs[0]["title"], jobs[0]["status"]), ("abc123", "T", None))
        self.assertEqual(json.loads(self.req("GET", "/api/books")[2])[0]["narratorJob"], {"state": "queued"})
        self.req("PUT", base + "/status.json", {"state": "transcribing", "pct": 40})
        self.assertEqual(json.loads(self.req("GET", "/api/books")[2])[0]["narratorJob"]["pct"], 40)
        self.assertEqual(self.req("GET", base + "/f000.part0001")[2], b"def")
        self.assertEqual(self.req("DELETE", base)[0], 200)
        self.assertEqual(json.loads(self.req("GET", base)[2]), {"parts": {}})
        # A finished pack shows on the book; removing it moves it to trash.
        self.req("PUT", "/api/books/abc123/narrator/index.json", {"version": 1, "files": []})
        self.assertTrue(json.loads(self.req("GET", "/api/books")[2])[0]["narrator"])
        self.assertTrue(json.loads(self.req("DELETE", "/api/books/abc123/narrator")[2])["ok"])
        self.assertNotIn("narrator", json.loads(self.req("GET", "/api/books")[2])[0])
        self.assertTrue(any(p.name.startswith("abc123-narrator-") for p in (self.root / "data" / "trash").iterdir()))

    def test_narrator_jobs_do_not_read_the_whole_book_again(self):
        self.req("PUT", "/api/books/abc123", {"title": "Comic", "kind": "text", "created": 1, "text": "hello"})
        self.req("PUT", "/api/books/abc123/narrator-inbox/job.json", {"mode": "auto"})
        titles = lambda: [j["title"] for j in json.loads(self.req("GET", "/api/narrator-jobs")[2])]
        self.assertEqual(titles(), ["Comic"])
        with mock.patch.object(server.Store, "read_meta", side_effect=AssertionError("read the whole book")):
            self.assertEqual(titles(), ["Comic"])
        # A renamed book shows its new name at once.
        self.req("PUT", "/api/books/abc123", {"title": "Renamed", "kind": "text", "created": 1, "text": "hello"})
        self.assertEqual(titles(), ["Renamed"])

    def test_vocab_api_and_progress(self):
        self.req("PUT", "/api/books/book01", {"title": "Dragon Quest", "kind": "text", "text": "Hi"})
        now = int(server.time.time() * 1000)
        day = 86400 * 1000
        events = [
            # Repeated word across two sessions with phonics patterns
            {"id": "t1", "type": "tap", "t": now - 2 * day, "session": "s1", "book": "book01", "word": "DRAGON!", "norm": "dragon", "pats": "cons,short", "miss": "r_ctrl"},
            {"id": "t2", "type": "tap", "t": now - 1 * day, "session": "s2", "book": "book01", "word": "dragon", "norm": "dragon", "pats": "cons,short"},
            # Slowtap should not inflate tap count
            {"id": "t2s", "type": "slowtap", "t": now - 1 * day + 500, "session": "s2", "book": "book01", "word": "dragon", "norm": "dragon"},
            # Name flagged on event (skipped unless in notNames)
            {"id": "t3", "type": "tap", "t": now - 1 * day, "session": "s2", "book": "book01", "word": "Zylar", "norm": "zylar", "name": True},
            # Demo session word (excluded)
            {"id": "t4", "type": "tap", "t": now - 1 * day, "session": "sdemo", "book": "book01", "word": "wizard", "norm": "wizard", "demo": True},
            # Hand-marked demo session
            {"id": "t5", "type": "tap", "t": now - 1 * day, "session": "smark", "book": "book01", "word": "goblin", "norm": "goblin"},
            # Another real word
            {"id": "t6", "type": "tap", "t": now - 3 * day, "session": "s1", "book": "book01", "word": "castle", "norm": "castle"},
            # Old word outside 30-day window
            {"id": "t7", "type": "tap", "t": now - 60 * day, "session": "s0", "book": "book01", "word": "ancient", "norm": "ancient"},
        ]
        self.assertEqual(self.req("POST", "/api/events", {"events": events})[0], 200)
        self.assertEqual(self.req("POST", "/api/marks", {"session": "smark", "demo": True})[0], 200)

        # Default 30-day vocab excludes names, demos, and old words; dragon ranks first
        vocab = json.loads(self.req("GET", "/api/vocab?days=30&limit=10")[2])
        self.assertEqual([w["norm"] for w in vocab["words"]], ["dragon", "castle"])
        self.assertEqual(vocab["words"][0]["sessions"], 2)
        self.assertTrue(vocab["words"][0]["repeated"])
        self.assertEqual(vocab["words"][0]["books"], ["Dragon Quest"])
        self.assertEqual(vocab["words"][0]["pats"], ["cons", "short"])
        self.assertEqual(vocab["words"][0]["miss"], ["r_ctrl"])
        # days=0 includes ancient
        all_vocab = json.loads(self.req("GET", "/api/vocab?days=0")[2])
        self.assertIn("ancient", [w["norm"] for w in all_vocab["words"]])

        # Practice progress updates atomically via POST
        self.assertEqual(self.req("POST", "/api/vocab-progress", {"word": "Dragon", "result": "correct"})[0], 200)
        self.assertEqual(self.req("POST", "/api/vocab-progress", {"word": "dragon", "result": "hint"})[0], 200)
        self.assertEqual(self.req("POST", "/api/vocab-progress", {"word": "dragon", "result": "correct"})[0], 200)
        st, _, raw = self.req("POST", "/api/vocab-progress", {"word": "dragon", "result": "correct"})
        self.assertEqual(st, 200)
        entry = json.loads(raw)["entry"]
        self.assertEqual((entry["stars"], entry["practiced"], entry["mastered"]), (3, 4, True))

        # Mastered word is excluded from /api/vocab by default, included when includeMastered=1
        vocab_after = json.loads(self.req("GET", "/api/vocab?days=30")[2])
        self.assertEqual([w["norm"] for w in vocab_after["words"]], ["castle"])
        vocab_inc = json.loads(self.req("GET", "/api/vocab?days=30&includeMastered=1")[2])
        self.assertEqual(sorted(w["norm"] for w in vocab_inc["words"]), ["castle", "dragon"])

        # Reset brings dragon back
        self.assertEqual(self.req("POST", "/api/vocab-progress", {"word": "dragon", "result": "reset"})[0], 200)
        prog = json.loads(self.req("GET", "/api/vocab-progress")[2])
        self.assertEqual((prog["words"]["dragon"]["stars"], prog["words"]["dragon"]["mastered"]), (0, False))

        # PUT replaces progress and rejects bad input
        self.assertEqual(self.req("PUT", "/api/vocab-progress", {"words": {"castle": {"stars": 2, "practiced": 2}}, "updated": 123})[0], 200)
        prog2 = json.loads(self.req("GET", "/api/vocab-progress")[2])
        self.assertEqual(list(prog2["words"].keys()), ["castle"])

    def test_healthz(self):
        (self.root / "static" / "reader.html").write_text("<!doctype html>", "utf-8")
        st, _, raw = self.req("GET", "/healthz")
        self.assertEqual(st, 200)
        body = json.loads(raw)
        self.assertEqual(body["schema"], 1)
        self.assertEqual(body["status"], "pass")
        ids = {c["id"]: c["status"] for c in body["checks"]}
        self.assertEqual(ids, {"books": "pass", "data.writable": "pass", "static": "pass"})
        self.assertEqual(self.req("POST", "/api/vocab-progress", {"word": "castle", "result": "bogus"})[0], 400)
        self.assertEqual(self.req("GET", "/api/vocab?days=abc")[0], 400)

    def test_book_summary_includes_position_and_finished(self):
        meta = {
            "title": "Space Explorer",
            "kind": "pages",
            "created": 1,
            "opened": 10,
            "position": 64,
            "finished": False,
            "pages": [{"width": 10, "height": 20, "bubbles": []} for _ in range(100)],
        }
        self.assertEqual(self.req("PUT", "/api/books/book99", meta)[0], 200)
        books = json.loads(self.req("GET", "/api/books")[2])
        self.assertEqual(books[0]["position"], 64)
        self.assertEqual(books[0]["finished"], False)
        meta["position"] = 99
        meta["finished"] = True
        self.assertEqual(self.req("PUT", "/api/books/book99", meta)[0], 200)
        books2 = json.loads(self.req("GET", "/api/books")[2])
        self.assertEqual(books2[0]["position"], 99)
        self.assertEqual(books2[0]["finished"], True)


if __name__ == "__main__":
    unittest.main()
