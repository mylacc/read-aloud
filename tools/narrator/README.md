# Narrator clips

Tapped words in the reader can play an audiobook narrator's recorded voice
instead of the computer voice. This folder adds the audio to a book, offline, on
the processing machine; the reader plays it (src/lib/narrator.ts, src/lib/narratorplayer.ts).

How the audio matches the book is chosen when it is added (`build --match`):

- **story**: the book's text is what the audiobook reads. The text is aligned to
  the audiobook, and a tapped word plays the very instance read on that page, so
  dialogue comes out in the character's voice. A word list is made too, for words
  the alignment missed.
- **words**: the text is not what the audiobook reads (a graphic novel next to
  the original novel's audiobook). Each word plays one best clip of it from
  anywhere in the audiobook.
- **auto** (the default): story if most of the book lines up, else words.

In the reader, books with narrator audio get **Aa → Tapped words say: Narrator /
Computer voice**. Words without a usable clip (and short function words like
"the", "of") use the computer voice. Press and hold always reads the sentence
with the computer voice. Each tap in the reading log records `voice`: computer,
words or context. In **Fix words** (page books), tapping a word's box shows
what a tap plays, with "Try another clip" and "Computer voice for this word";
those choices are saved next to the pack as `overrides.json`.

## Adding an audiobook from the reader

My books → Grown-ups (press and hold) → **🎙 Narrator audio…** on a book saved to the book server. Pick
the audiobook (files, a .zip, or a folder on a computer; drop a folder on desktop
browsers), check the order, say whether the book's text matches the audiobook
(story / word clips only / not sure), and press **Upload and start**. The upload
goes in 16 MB parts to the book's `narrator-inbox` on the book server; if it stops, pressing
the button again carries on. The book then shows "Narrator: waiting for the processing
computer", "listening to the audiobook 40%", … and finally "Narrator ready". The same
dialog replaces or removes a book's narrator audio.

The processing machine side is `worker.py`, a LaunchAgent (`deploy/narrator-worker.example.plist`,
label `local.ebooks-narrator` unless you renamed it, log `~/Library/Logs/ebooks-narrator.log`). It
polls `/api/narrator-jobs`, runs the steps below with the chosen match, uploads the
pack and clears the inbox; on failure the book says why and keeps any earlier
narrator audio. It reaches the book server through curl (see `narrator.http`): under
launchd macOS keeps the venv's Python off the local network. After changing worker
code: `launchctl kickstart -k gui/$(id -u)/local.ebooks-narrator`.

## The audiobook

It must be DRM-free: MP3s, an M4B/M4A, or a folder of them (in reading order
by file name). Audible `.aax`/`.aaxc` and other encrypted files are refused;
this tool does not remove DRM.

## Setup (once)

```sh
/opt/homebrew/bin/python3.13 -m venv ~/.venvs/narrator
~/.venvs/narrator/bin/pip install -r tools/narrator/requirements.txt
```

The first transcription downloads the Whisper model (~1.5 GB) and the
wav2vec2 alignment model (~360 MB).

## Making a pack by hand

```sh
PY=~/.venvs/narrator/bin/python
SERVER=http://<book server>:8097   # EBOOKS_SERVER_URL from .env.local
BOOK=<book id from the reader's #book=... URL>
W=~/narrator-work/$BOOK

# 1. The book's words, numbered as the reader numbers them (plus its names, for Whisper's spelling).
node tools/narrator/bookunits.mjs $SERVER/api/books/$BOOK > $W.units.json

# 2. Decode the audiobook (refuses DRM).
$PY tools/narrator/narrator.py prepare --audio "/path/to/audiobook" --work $W

# 3. Transcribe with word timings. A 10-hour book takes a few hours on the processing machine.
#    Comics have all-caps text, so their names can't be found automatically: pass them.
$PY tools/narrator/narrator.py transcribe --work $W --units $W.units.json [--names zylar maribel baxter]

# 4. Choose clips and write the pack. --match story: the book is what the audiobook reads
#    (taps play the word as read on the page); --match words: it is not (graphic novel; word clips only).
$PY tools/narrator/narrator.py build --work $W --units $W.units.json --out $W/pack --match story --source "Audiobook title"

# 5. Listen before uploading.
$PY tools/narrator/narrator.py sample --pack $W/pack --units $W.units.json --out $W/sample.wav --words rabbit garden

# 6. Upload (audio first, index.json last, then older pack files are removed).
$PY tools/narrator/narrator.py upload --pack $W/pack --server $SERVER --book $BOOK
```

`build` prints a report (also in `pack/report.json`): how many book words got
a clip, which did not, and for in-context packs how many words aligned.
`work/picks.json` shows why each clip won.

## How clips are chosen

Word list: of every heard instance of a word, prefer a confident alignment, a
pause after it (and before it), a typical-or-longer length, and the narrator's
usual pitch (character voices sit far from it); instances inside quotation
marks lose points when the book's text is aligned. Clips are padded 50 ms each
side over sound the aligner tends to drop (final s, t), faded 10 ms, and
levelled. The two runners-up are kept for "Try another clip".

In context: book words are matched to transcript words by sequence alignment
(unique three-word anchors, then difflib and a small Needleman-Wunsch for OCR
slips; hyphenated words and words broken over a line are handled). A word
that does not line up is left out and falls back to the word list.

## Pack layout

On the book server under `data/books/<id>/narrator/`:

- `index.json`: files list and the word list (`word → [[file, start ms, length ms], …]`, best first)
- `context-<stamp>.json`: per page/paragraph its key, normalized words and one clip (or 0) per word
- `w<stamp>-NNN.m4a`, `a<stamp>-NNN.m4a`: word list clips (best, alternates), 40 per file
- `c<stamp>-NNNN.m4a`: the audiobook in ~45 s pieces cut at pauses (in context)
- `overrides.json`: the grown-up's choices from Fix words

AAC in .m4a plays everywhere (Opus doesn't on older iPads). The book server
has no HTTP Range support, so audio comes in small files the reader fetches
whole and decodes once.
