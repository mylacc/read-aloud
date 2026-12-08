# Contributing to Read Aloud

Thank you for your interest in improving Read Aloud!

## Local setup

```sh
npm install
npm run dev
```

In a second terminal (optional shared library server):

```sh
npm run build
python3 server/server.py --port 8097
```

## Running checks before opening a PR

```sh
npm run typecheck
npm test
npm run build
npm run test:server
npm run test:narrator   # optional; requires numpy
```

## Guidelines

- Keep the Python server (`server/server.py`) zero-dependency (Python 3.12+ standard library only).
- Do not commit copyrighted book pages, audio clips, or personal data in test fixtures.
- Preserve privacy-first defaults: all OCR, speech synthesis, and reading logs should stay local/self-hosted unless a user explicitly opts into an external API key.
