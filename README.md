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
- **Orton-Gillingham Sound-It-Out Hints**: Optional per-book hint ladder that plays individual phonogram sounds and shows syllable division / vowel marks before saying the word. Only words made from patterns the reader has learned receive hints; unknown patterns, names, and irregular red words are spoken straight away. See [Sound-It-Out Hints](#sound-it-out-hints-orton-gillingham) for the full list of patterns and how to turn them on and off.
- **Graphic Novel & Comic Mode**: Detects speech bubbles and caption boxes in page images so readers can tap words right on the artwork.
- **Snap a Page**: Take a photo of any paper book or e-ink screen from a phone or tablet — in-browser Tesseract.js OCR turns it into tappable words in seconds.
- **Dyslexia-friendly reading settings**: Includes **OpenDyslexic** and **Atkinson Hyperlegible** fonts, adjustable text size, extra letter/line spacing, voice picker, and speech rate control.
- **Word Practice Companion (`/practice.html`)**: Turns recently tapped words into bite-sized practice cards with star progress and mastery tracking.
- **Grown-up tools & Reading Report (`/review.html`)**: Protected by press-and-hold or an optional shared PIN. Shows reading sessions, tapped words, phonics pattern insights, and page word-box editing.
- **Optional Narrator Audio**: Align a DRM-free audiobook with a book so tapped words play the real narrator's voice (`tools/narrator/`).
- **Privacy-first by design**: OCR runs locally in the browser via Tesseract.js. Books and reading logs stay on your device (IndexedDB) or your own self-hosted server — no accounts, subscriptions, or cloud lock-in.

## Sound-It-Out Hints (Orton-Gillingham)

With hints on, tapping a word plays its sounds first (and, if you like, a second hint) before the word is said. A word only gets hints when every pattern in it has been taught: names, red words (common words that can't be sounded out, like *the* and *said*) and words with an untaught pattern are said straight away, so the reader is never asked to sound out something they haven't learned.

### Turn hints on and tick what has been taught

1. Open a book, press **Aa**, then press and hold **🔒 Grown-up settings** (if a grown-up PIN is set, tap it and type the PIN).
2. Under **Sound-it-out hints**, tick **In this book, a tapped word gives its sounds first, then the word**. Hints are switched on book by book.
3. Open **Patterns the reader knows** and tick each pattern as it is taught. Ticking a group's heading ticks everything in it, and ▶ plays a pattern's sound.

The checklist is one list for every book: it is kept on the book server, so every device agrees, with a copy on each device for reading offline. When a new lesson is taught, tick it once and every book with hints on picks it up. After a tap, **Last word tapped** explains why that word did or didn't get hints and offers a **Tick it** button for any pattern it was missing.

| Setting | Choices | Default |
|---|---|---|
| Hints before the word is said | **1**: its sounds · **2**: its sounds, then syllables or a slow blend | 2 |
| Second hint shows the word marked up | C and V under the letters, where it splits (VC/CV), each syllable's type, short or long vowel marks | On |
| Words used on that card | **Orton-Gillingham**: VC/CV, closed, open, silent e · **Animal names**: rabbit, tiger, camel, lion, turtle; magic e, bossy r · **Wilson**: c, o, v-e, r, d, -le; glued sounds boxed | Orton-Gillingham |
| Short words glow before they are said | A tap on the next word takes it back | Off |

Nothing is ticked at first, so until patterns are ticked every word is simply said.

<!-- phonics-patterns:start -->
<details>
<summary><b>All 74 supported patterns</b>, in 10 groups, as listed in the checklist</summary>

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
| oa | boat | /ō/ |
| oe | toe | /ō/ |
| ow says /ō/ | snow | /ō/ |
| ow says /ow/ | cow | /ow/ |
| ou | out | /ow/ |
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
| Consonant-le | table, little | each letter's own sound |
| -ed endings | jumped, played, wanted | each letter's own sound |
| -tion, -sion, -cial, -ture | nation, special, picture | each letter's own sound |
| ch says /k/ | school | /k/ |
| Silent letters: kn, wr, mb, gn, gu | knee, write, lamb | each letter's own sound |
| augh, ough | caught, bought, though | /aw/ |
| Contractions and 's | can't, it's | each letter's own sound |

</details>
<!-- phonics-patterns:end -->

<!-- phonics-sounds:start -->
<details>
<summary><b>The 47 sounds</b> the hints play, with a sample of each</summary>

Each ▶ Play link opens that sound from the built-in pack (computer-made with Piper) in your browser's audio player.

**Consonant sounds**

| Sound | As in | Hear it |
|---|---|---|
| /b/ | bat | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/b.mp3) |
| /d/ | dog | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/d.mp3) |
| /fff/ | fan | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/f.mp3) |
| /g/ | go | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/g.mp3) |
| /h/ | hat | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/h.mp3) |
| /j/ | jam | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/j.mp3) |
| /k/ | kit | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/k.mp3) |
| /lll/ | leg | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/l.mp3) |
| /mmm/ | man | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/m.mp3) |
| /nnn/ | net | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/n.mp3) |
| /p/ | pig | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/p.mp3) |
| /rrr/ | red | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/r.mp3) |
| /sss/ | sun | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/s.mp3) |
| /t/ | top | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/t.mp3) |
| /vvv/ | van | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/v.mp3) |
| /w/ | wet | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/w.mp3) |
| /y/ | yes | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/y.mp3) |
| /zzz/ | zip | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/z.mp3) |
| /ch/ | chin | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ch.mp3) |
| /shh/ | ship | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/sh.mp3) |
| /th/ (soft) | thin | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/th.mp3) |
| /th/ (buzzing) | this | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/dh.mp3) |
| /zh/ | treasure | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/zh.mp3) |
| /ng/ | ring | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ng.mp3) |
| /ks/ | box | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ks.mp3) |
| /kw/ | queen | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/kw.mp3) |

**Vowel sounds**

| Sound | As in | Hear it |
|---|---|---|
| /ă/ | cat | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/a.mp3) |
| /ĕ/ | bed | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/e.mp3) |
| /ĭ/ | sit | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/i.mp3) |
| /ŏ/ | hot | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/o.mp3) |
| /ŭ/ | cup | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/u.mp3) |
| /ā/ | cake | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ay.mp3) |
| /ē/ | tree | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ee.mp3) |
| /ī/ | bike | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ie.mp3) |
| /ō/ | home | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/oe.mp3) |
| /ū/ (you) | cute | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/yoo.mp3) |
| /oo/ | moon | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/oo.mp3) |
| /oo/ (short) | book | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/uu.mp3) |
| /aw/ | saw | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/aw.mp3) |
| /ow/ | cow | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ow.mp3) |
| /oy/ | boy | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/oy.mp3) |
| /uh/ (schwa) | about | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/uh.mp3) |
| /er/ | her | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/er.mp3) |
| /ar/ | car | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ar.mp3) |
| /or/ | corn | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/or.mp3) |
| /air/ | hair | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/air.mp3) |
| /ear/ | hear | [▶ Play](https://cdn.jsdelivr.net/gh/mylacc/read-aloud@main/docs/sounds/ear.mp3) |

Hear every sound inside 21 common words, or try any word against your ticked patterns, on the **Sound-It-Out Tester** (`/sounds.html`). The built-in sounds are computer-made stand-ins; see [Custom Phonogram Recordings](#custom-phonogram-recordings) to use your own voice.

</details>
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

## Adding Books

1. **Try it right away**: Open `/reader.html` and press **Try a sample story**.
2. **Snap a paper or e-ink page**: Press **Snap a page** in the reader on a phone or tablet.
3. **DRM-free EPUB or page images**: Open **Make a book** (`/`), drop a DRM-free `.epub`, individual page images (`.png`, `.jpg`, `.webp`), or a `.zip` of page images, then click **Read aloud: text** or **Read aloud: pages**.
   - Enable **Graphic novel / comic pages** for speech-bubble detection.
   - Optional **Quality mode** lets you supply your own Anthropic API key in the browser to re-read low-confidence OCR pages with Claude.

## Optional Extras

### Custom Phonogram Recordings

The app ships with synthesized phonogram audio in `public/phonograms/` generated with [Piper TTS](https://github.com/rhasspy/piper) (`en_US-lessac-high`, MIT). You can audition all 47 sounds inside 21 common words on `/sounds.html`, regenerate the stand-in pack with `uv run --with piper-tts --with numpy python tools/phonics/clips.py synth`, or record your own voice using `tools/phonics/clips.py` and drop `index.json` and `sounds.wav` into `data/phonograms/`. After changing the built-in pack, run `python3 scripts/readme_phonics.py` to refresh the sound list and samples in this README (`--check` reports whether it is out of date).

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
