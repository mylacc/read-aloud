# Read Aloud

[![CI](https://github.com/mylacc/read-aloud/actions/workflows/ci.yml/badge.svg)](https://github.com/mylacc/read-aloud/actions/workflows/ci.yml)
[![Docker Image](https://github.com/mylacc/read-aloud/actions/workflows/docker.yml/badge.svg)](https://github.com/mylacc/read-aloud/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A self-hosted, privacy-first **tap-to-read** web app built for emerging and dyslexic readers.

Tap any word to hear it aloud, tap again to hear it slowly, or press and hold to hear a full sentence or graphic novel speech bubble with word-by-word highlighting. Works with **DRM-free EPUBs**, **comic/graphic novel page images**, and **Snap a Page** photos from paper books or e-ink readers.

## Screenshots

### Tap-to-Read & Orton-Gillingham Sound-It-Out Hints
![Reader showing an Orton-Gillingham syllable and vowel mark card on the built-in sample story](docs/screenshots/reader-hints.png)

### Word Practice Companion
![Word Practice flashcards generated from recently tapped words](docs/screenshots/word-practice.png)

### Reading Report (Grown-ups)
![Reading Report showing daily reading time, sessions, and tap rate](docs/screenshots/reading-report.png)

## Features

- **Tap-to-read library (`/reader.html`)**: Works on tablets, phones, and desktops. Includes a built-in **Try a sample story** button so you can test every feature immediately.
- **Orton-Gillingham Sound-It-Out Hints**: Optional per-book hint ladder that plays individual phonogram sounds and shows syllable division / vowel marks before saying the word. Only words made from patterns the reader has learned receive hints; unknown patterns, names, and irregular red words are spoken straight away.
- **Graphic Novel & Comic Mode**: Detects speech bubbles and caption boxes in page images so readers can tap words right on the artwork.
- **Snap a Page**: Take a photo of any paper book or e-ink screen from a phone or tablet — in-browser Tesseract.js OCR turns it into tappable words in seconds.
- **Dyslexia-friendly reading settings**: Includes **OpenDyslexic** and **Atkinson Hyperlegible** fonts, adjustable text size, extra letter/line spacing, voice picker, and speech rate control.
- **Word Practice Companion (`/practice.html`)**: Turns recently tapped words into bite-sized practice cards with star progress and mastery tracking.
- **Grown-up tools & Reading Report (`/review.html`)**: Protected by press-and-hold or an optional shared PIN. Shows reading sessions, tapped words, phonics pattern insights, and page word-box editing.
- **Optional Narrator Audio**: Align a DRM-free audiobook with a book so tapped words play the real narrator's voice (`tools/narrator/`).
- **Privacy-first by design**: OCR runs locally in the browser via Tesseract.js. Books and reading logs stay on your device (IndexedDB) or your own self-hosted server — no accounts, subscriptions, or cloud lock-in.

## Quick Start (Docker Compose)

Run the prebuilt multi-arch (`amd64` / `arm64`) container from GitHub Container Registry:

```sh
docker compose up -d
```

*(To build from local source instead, switch `image:` to `build: .` in [docker-compose.yml](docker-compose.yml) and run `docker compose up -d --build`.)*

Then open:

- **Reader:** `http://localhost:8097/reader.html`
- **Book Maker (EPUB / page images → text or read-aloud):** `http://localhost:8097/`
- **Word Practice:** `http://localhost:8097/practice.html`
- **Sound-It-Out Tester (Grown-ups):** `http://localhost:8097/sounds.html`
- **Reading Report (Grown-ups):** `http://localhost:8097/review.html`
- **Health check:** `http://localhost:8097/healthz`

Books, reading logs, and settings are stored in `./data`.

## Quick Start (Local Development)

Requires Node.js 22+ and Python 3.11+.

```sh
npm install
npm run build
python3 server/server.py --port 8097
```

For hot-reload frontend development (stores books in browser IndexedDB without needing the Python server):

```sh
npm run dev
```

## Adding Books

1. **Try it right away**: Open `/reader.html` and press **Try a sample story**.
2. **Snap a paper or e-ink page**: Press **Snap a page** in the reader on a phone or tablet.
3. **DRM-free EPUB or page images**: Open **Make a book** (`/`), drop a DRM-free `.epub`, individual page images (`.png`, `.jpg`, `.webp`), or a `.zip` of page images, then click **Read aloud: text** or **Read aloud: pages**.
   - Enable **Graphic novel / comic pages** for speech-bubble detection.
   - Optional **Quality mode** lets you supply your own Anthropic API key in the browser to re-read low-confidence OCR pages with Claude.

## Optional Extras

### Custom Phonogram Recordings

The app ships with synthesized phonogram audio in `public/phonograms/` generated with [Piper TTS](https://github.com/rhasspy/piper) (`en_US-lessac-high`, MIT). You can audition all 47 sounds inside 21 common words on `/sounds.html`, regenerate the stand-in pack with `uv run --with piper-tts --with numpy python tools/phonics/clips.py synth`, or record your own voice using `tools/phonics/clips.py` and drop `index.json` and `sounds.wav` into `data/phonograms/`.

### Narrator Audio Worker

To play real audiobook clips when a child taps a word, run the alignment worker on an Apple Silicon Mac (or Python machine with `mlx-whisper` / `ffmpeg`). See [tools/narrator/README.md](tools/narrator/README.md) and `deploy/narrator-worker.example.plist`.

### Optional Gitea Issue Bug Reports

Set `EBOOKS_GITEA_URL` and `EBOOKS_GITEA_REPO` (environment variables or `data/settings.env`) and place an issue read/write token in `data/gitea-token` to enable one-tap bug reporting from the reader footer.

## Tests

```sh
npm run typecheck
npm test
npm run test:server
npm run test:narrator   # optional; requires numpy
```

## Legal & Third-Party Credits

- Licensed under the [MIT License](LICENSE).
- Only use with books and audiobooks you own or have permission to access. DRM-protected EPUBs are rejected.
- Pronunciation dictionary derived from the CMU Pronouncing Dictionary ([public/pron-COPYRIGHT.txt](public/pron-COPYRIGHT.txt)).
- English word list derived from SCOWL ([public/words-COPYRIGHT.txt](public/words-COPYRIGHT.txt)).
- Built-in phonogram sound pack synthesized with [Piper TTS](https://github.com/rhasspy/piper) (`en_US-lessac-high`, MIT License).
- Bundled fonts: OpenDyslexic and Atkinson Hyperlegible via Fontsource.
