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

- **Tap-to-read library (`/reader.html`)**: Works on tablets, phones, and desktops, with shelf reading-progress bars, an automatic **Finished** shelf for completed books, and a built-in **Try a sample story** button so you can test every feature immediately.
- **Offline Reading & Installable PWA**: Save any server book (including every comic/page image and phonics audio/dictionary data) to your tablet or phone for trips without Wi-Fi. Interrupted downloads resume where they left off, reading progress queues locally and syncs automatically when reconnected, and the app can be installed to your Home Screen over HTTPS. See [Offline Reading & HTTPS Setup](#offline-reading--https-setup).
- **Orton-Gillingham Sound-It-Out Hints**: Optional per-book hint ladder that plays individual phonogram sounds and shows syllable division, schwa (`ə`), and vowel marks before saying the word. Only words made from patterns the reader has learned receive hints; unknown patterns, names, and irregular red words are spoken straight away. See [Sound-It-Out Hints](#sound-it-out-hints-orton-gillingham) for the full list of patterns and how to customize them.
- **Reading Ruler**: Built-in adjustable reading ruler / focus bar in the **Aa** menu that highlights the current line and dims distractions while tracking across a page.
- **Custom Pronunciations**: Grown-ups can add phonetic overrides for tricky words or character names (for example, *quinoa* → *Keen-wah*) right from the reader or reading report. Overrides sync across devices via the book server and work offline, alongside automatic handling of possessives, dotted acronyms, and stretched comic exclamations.
- **Graphic Novel & Comic Mode**: Detects speech bubbles and caption boxes in page images so readers can tap words right on the artwork, with automatic bubble-tail and edge-scrap cleanup.
- **Snap a Page**: Take a photo of any paper book or e-ink screen from a phone or tablet — in-browser Tesseract.js OCR turns it into tappable words in seconds.
- **Dyslexia-friendly reading settings & reliable speech**: Includes **OpenDyslexic** and **Atkinson Hyperlegible** fonts, adjustable text size, extra letter/line spacing, voice picker, speech rate control, and automatic browser speech-engine recovery if Web Speech stalls.
- **Word Practice Companion (`/practice.html`)**: Turns recently tapped words into bite-sized practice cards with star progress, Listen & Pick quizzes, printable flashcards, and mastery tracking.
- **Grown-up tools & Reading Report (`/review.html`)**: Protected by press-and-hold or an optional shared PIN. Shows reading sessions, tapped words, quick name/pronunciation actions, phonics pattern insights, and page word-box editing.
- **Optional Narrator Audio**: Align a DRM-free audiobook with a book so tapped words play the real narrator's voice (`tools/narrator/`).
- **Privacy-first by design**: OCR runs locally in the browser via Tesseract.js. Books and reading logs stay on your device (IndexedDB) or your own self-hosted server — no accounts, subscriptions, or cloud lock-in.

## Sound-It-Out Hints (Orton-Gillingham)

With hints on, tapping a word plays its sounds first (and, if you like, a second hint) before the word is said. A word only gets hints when every pattern in it has been taught: names, red words (common words that can't be sounded out, like *the* and *said*) and words with an untaught pattern are said straight away, so the reader is never asked to sound out something they haven't learned.

### Turn hints on and tick what has been taught

1. Open a book, press **Aa**, then press and hold **🔒 Grown-up settings** (if a grown-up PIN is set, tap it and type the PIN).
2. Under **Sound-it-out hints**, tick **In this book, a tapped word gives its sounds first, then the word**. Hints are switched on book by book.
3. Open **Patterns the reader knows** to adjust which patterns are active. Use **Select all** / **Clear all** or click a group's heading to toggle a whole group at once, and press ▶ to hear a pattern's sound.

The checklist is one list for every book: it is kept on the book server, so every device agrees, with a copy on each device for reading offline. When a new lesson is taught, tick it once and every book with hints on picks it up. After a tap, **Last word tapped** explains why that word did or didn't get hints and offers a **Tick it** button for any pattern it was missing.

| Setting | Choices | Default |
|---|---|---|
| Hints before the word is said | **1**: its sounds · **2**: its sounds, then syllables or a slow blend | 2 |
| Second hint shows the word marked up | C and V under the letters, where it splits (VC/CV, V/CV, VC/V, V/V, V/Cle), each syllable's type, short/long vowel marks, and schwa (`ə`) | On |
| Words used on that card | **Orton-Gillingham**: VC/CV, closed, open, silent e · **Animal names**: rabbit, tiger, camel, lion, turtle; magic e, bossy r · **Wilson**: c, o, v-e, r, d, -le; glued sounds boxed | Orton-Gillingham |
| Short words glow before they are said | A tap on the next word takes it back | Off |

All 78 patterns start ticked by default so hints work right out of the box — untick any patterns the reader hasn't learned yet (or press **Clear all** to build up lesson by lesson).

<!-- phonics-patterns:start -->
<details>
<summary><b>All 78 supported patterns</b>, in 10 groups, as listed in the checklist</summary>

**Consonants**

| Pattern | Examples | Hint plays |
|---|---|---|
| Single consonants | b, d, f, hard c and g, m, s, t… | /mmm/ (one example) |
| qu | queen | /kw/ |
| x | box | /ks/ |
| s says /z/ | is, has, dogs | /zzz/ |
| Doubled consonants | off, bell, rabbit | /lll/ (one example) |

**Short vowels**

| Pattern | Examples | Hint plays |
|---|---|---|
| Short a | cat | /ă/ |
| Short e | bed | /ĕ/ |
| Short i | sit | /ĭ/ |
| Short o | hot | /ŏ/ |
| Short u | cup | /ŭ/ |

**Consonant digraphs**

| Pattern | Examples | Hint plays |
|---|---|---|
| sh | ship | /shh/ |
| ch | chin | /ch/ |
| th | thin, this | /th/ (soft) |
| wh | when | /w/ |
| ck | duck | /k/ |
| ng | ring | /ng/ |
| nk | pink | /ng/ |
| tch | catch | /ch/ |
| dge | bridge | /j/ |
| ph | phone | /fff/ |

**Blends**

| Pattern | Examples | Hint plays |
|---|---|---|
| Beginning blends | stop, flag, string | each letter's own sound |
| Ending blends | hand, jump, best | each letter's own sound |

**Silent e**

| Pattern | Examples | Hint plays |
|---|---|---|
| a_e | cake | /ā/ |
| i_e | bike | /ī/ |
| o_e | home | /ō/ |
| u_e | cute, rule | /ū/ (you) |
| e_e | these | /ē/ |
| Silent e that leaves the vowel alone | have, horse, dance | each letter's own sound |

**Long vowels and y**

| Pattern | Examples | Hint plays |
|---|---|---|
| A vowel at the end of a syllable says its name | me, go, ba-by | /ō/ |
| Long i or o before two consonants | kind, wild, old, most | /ī/ |
| y says /ī/ | my, fly | /ī/ |
| y says /ē/ | happy, funnier | /ē/ |
| y says /ĭ/ | gym | /ĭ/ |

**Vowel teams**

| Pattern | Examples | Hint plays |
|---|---|---|
| ai | rain | /ā/ |
| ay | play | /ā/ |
| ee | tree | /ē/ |
| ea says /ē/ | eat | /ē/ |
| ea says /ĕ/ | bread | /ĕ/ |
| ea says /ā/ | great, break | /ā/ |
| oa | boat | /ō/ |
| oe | toe | /ō/ |
| ow says /ō/ | snow | /ō/ |
| ow says /ow/ | cow | /ow/ |
| ou | out | /ow/ |
| ou says /ŭ/, /oo/, or /ō/ | touch, soup, soul | /ŭ/ |
| oo | moon | /oo/ |
| oo | book | /oo/ (short) |
| oi | coin | /oy/ |
| oy | boy | /oy/ |
| au | haul | /aw/ |
| aw | saw | /aw/ |
| ew | new, few | /oo/ |
| ue, ui | blue, fruit | /oo/ |
| ie | pie, field | /ī/ |
| igh | night | /ī/ |
| ey | key, they | /ē/ |
| ei, eigh | vein, eight | /ā/ |

**R-controlled vowels**

| Pattern | Examples | Hint plays |
|---|---|---|
| ar | car | /ar/ |
| or, ore, oar | corn, more, board | /or/ |
| er | her | /er/ |
| ir | bird | /er/ |
| ur | turn | /er/ |
| air, are, ear, eer, ere | hair, care, bear, hear, deer, here | /air/ |
| or and ear say /er/ | word, earth | /er/ |
| -or and -ar endings say /er/ | doctor, dollar | /er/ |

**Soft c and g**

| Pattern | Examples | Hint plays |
|---|---|---|
| c says /s/ before e, i, y | city, ice | /sss/ |
| g says /j/ before e, i, y | gem, page | /j/ |

**More sounds and endings**

| Pattern | Examples | Hint plays |
|---|---|---|
| Schwa: a weak vowel says /uh/ | about, lemon | /uh/ (schwa) |
| a says /aw/ before l or after w | ball, talk, want | /aw/ |
| u says short /oo/ | put, full, push | /oo/ (short) |
| Consonant-le | table, little | each letter's own sound |
| -ed endings | jumped, played, wanted | each letter's own sound |
| -tion, -sion, -cial, -ture | nation, special, picture | each letter's own sound |
| ch says /k/ | school | /k/ |
| ch says /sh/ | chef, parachute | /shh/ |
| Silent letters: kn, wr, mb, gn, gu, rh, bt, st, h | knee, write, doubt | each letter's own sound |
| augh, ough | caught, bought, though | /aw/ |
| Contractions and 's | can't, don't, didn't, it's | each letter's own sound |

</details>
<!-- phonics-patterns:end -->

<!-- phonics-sounds:start -->
**The 47 sounds the hints play:** 🔊 **[hear every one on the sound board](https://mylacc.github.io/read-aloud/sounds/)**, where each sound plays in place with one tap. The samples are the built-in pack's computer-made Piper voice.

In the app, the **Sound-It-Out Tester** (`/sounds.html`) plays every sound inside 21 common words and tries any word against your ticked patterns. To use your own voice instead of the computer-made sounds, see [Custom Phonogram Recordings](#custom-phonogram-recordings).
<!-- phonics-sounds:end -->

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

## Offline Reading & HTTPS Setup

Read Aloud supports saving books directly onto a tablet, phone, or laptop for reading without an internet connection (for example, on flights or road trips):

- **Save books for offline reading**: On **My books**, tap **Save offline** on any server book. The app downloads the book's metadata, every page or figure image, and the phonics dictionary/audio pack into the browser's IndexedDB storage (`read-aloud-offline`), keeping the screen awake during large downloads and resuming automatically if interrupted.
- **Automatic progress sync**: Pages read while offline are queued locally in the browser and synced back to the book server automatically the next time the device reconnects.

### Why HTTPS is strongly recommended for offline use

Browsers enforce strict security rules for Progressive Web Apps (PWAs) and Service Workers:

- **Over HTTPS (or `http://localhost`) — full offline PWA support:** The browser registers `sw.js`, caches the app shell (`reader.html`, `practice.html`, scripts, styles, and phonics assets), and lets you **Add to Home Screen** on iPadOS/iOS Safari, Android Chrome, and desktop browsers. You can close the app completely and relaunch it cold from the Home Screen icon while in airplane mode.
- **Over plain LAN HTTP (e.g., `http://192.168.1.50:8097`) — limited offline support:** Browsers block Service Workers on non-HTTPS LAN origins. Saved books still store in IndexedDB and remain readable **as long as the browser tab stays open**, but reloading the tab or opening the bookmark fresh while offline will fail because the browser cannot load the app shell without a Service Worker.

For reliable airplane-mode reading on tablets and phones, put a lightweight HTTPS reverse proxy in front of port `8097` — for example:

- **Tailscale Serve** (zero certificate management on your private tailnet):
  ```sh
  tailscale serve --bg http://127.0.0.1:8097
  ```
- **Caddy**, **Nginx Proxy Manager**, or **Traefik** with a local domain and TLS certificate (Let's Encrypt DNS-01 or an internal CA trusted by your tablets).

## Adding Books

1. **Try it right away**: Open `/reader.html` and press **Try a sample story**.
2. **Snap a paper or e-ink page**: Press **Snap a page** in the reader on a phone or tablet.
3. **DRM-free EPUB or page images**: Open **Make a book** (`/`), drop a DRM-free `.epub`, individual page images (`.png`, `.jpg`, `.webp`), or a `.zip` of page images, then click **Read aloud: text** or **Read aloud: pages**.
   - Enable **Graphic novel / comic pages** for speech-bubble detection.
   - Optional **Quality mode** lets you supply your own Anthropic API key in the browser to re-read low-confidence OCR pages with Claude.

## Optional Extras

### Custom Phonogram Recordings

The app ships with synthesized phonogram audio in `public/phonograms/` generated with [Piper TTS](https://github.com/rhasspy/piper) (`en_US-lessac-high`, MIT). You can audition all 47 sounds inside 21 common words on `/sounds.html`, regenerate the stand-in pack with `uv run --with piper-tts --with numpy python tools/phonics/clips.py synth`, or record your own voice using `tools/phonics/clips.py` and drop `index.json` and `sounds.wav` into `data/phonograms/`. After changing the built-in pack, run `python3 scripts/readme_phonics.py` to refresh this README's phonics lists and the sound board's samples (`--check` reports whether the README is out of date).

### Narrator Audio Worker

To play real audiobook clips when a child taps a word, run the alignment worker on an Apple Silicon Mac (or Python machine with `mlx-whisper` / `ffmpeg`). See [tools/narrator/README.md](tools/narrator/README.md) and `deploy/narrator-worker.example.plist`.

### Optional macOS Apple Vision OCR Helper

On macOS, you can optionally run the bundled local Apple Vision helper (`tools/vision-ocr/`) alongside **Make a book** to boost graphic-novel OCR accuracy on difficult or stylized balloons and optionally use Apple's on-device Foundation Models for constrained word disambiguation. See [tools/vision-ocr/README.md](tools/vision-ocr/README.md).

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
