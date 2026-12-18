# Apple Vision Local OCR Helper (`vision-ocr`)

Optional native macOS OCR helper powered by Apple's `VNRecognizeTextRequest` (`.accurate`, Apple Neural Engine) and optional on-device macOS FoundationModels A/B disambiguation.

When running on `http://127.0.0.1:8098`, Read Aloud automatically detects it during comic page OCR and uses it as an additional recognition pass alongside in-browser Tesseract on stylized, italic, tinted, and low-contrast speech balloons. When it is **not** running (e.g., on a tablet or another OS), the web app silently falls back to pure in-browser Tesseract with zero errors.

## Quick start

```bash
npm run vision:serve
```

## Auto-start on login (LaunchAgent)

```bash
bash tools/vision-ocr/install-launchagent.sh
```

To stop and remove the LaunchAgent:

```bash
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.read-aloud.vision-ocr.plist
rm ~/Library/LaunchAgents/com.read-aloud.vision-ocr.plist
```

## Custom host / port

By default the helper listens on `127.0.0.1:8098` and the browser probes `http://127.0.0.1:8098`. To bind to a different port or LAN interface:

```bash
tools/vision-ocr/vision-ocr --serve 0.0.0.0:8099
```

Then point the browser at it from DevTools (or disable probing with `"off"`):

```js
localStorage.setItem("read-aloud-vision-url", "http://<mac-host>:8099");
```

## Optional custom vocabulary

Place one word per line in `tools/vision-ocr/custom-words.local.txt` (gitignored) to bias Apple Vision's `customWords` vocabulary toward specialized terms or names in your own library.

## Endpoints

- `GET /healthz` → `{"ok":true,"engine":"apple-vision","customWords":N,"llm":true|false}`
- `POST /ocr` (raw PNG/JPEG bytes) → `{"width":...,"height":...,"lines":[{"text":...,"confidence":...,"words":[...]}]}`
- `POST /choose` (`{"items":[{"sentence":...,"a":...,"b":...}]}`) → `{"available":true|false,"choices":["A"|"B",...]}` (constrained on-device A/B disambiguator on macOS 26+)

Includes CORS + `Access-Control-Allow-Private-Network: true` headers so Chromium browsers allow local helper calls from self-hosted LAN origins.
