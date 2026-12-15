# Comic OCR Model Training (`eng_comic.traineddata`)

Reproducible Tesseract 5 LSTM fine-tuning pipeline for graphic-novel lettering, producing an **int8-quantized** `.traineddata.gz` compatible with `tesseract.js` v7 SIMD WASM.

> **Why int8?** `tesseract.js-core` v7's SIMD WASM build crashes on float32 `tessdata_best` models (`missing function: DotProductSSE`), so `train.py` always exports with `--convert_to_int`.

## Prerequisites (macOS)

```bash
brew install tesseract
python3 -m venv tools/ocr-train/work/.venv
tools/ocr-train/work/.venv/bin/pip install pillow
```

## Steps

1. **Fetch open-licensed (SIL OFL / Apache-2.0) comic + anchor fonts and `tessdata_best/eng.traineddata`:**
   ```bash
   tools/ocr-train/work/.venv/bin/python tools/ocr-train/fetch_assets.py
   ```
2. **Generate synthetic comic + prose anchor training lines (`.png`, `.box`, `.lstmf`):**
   ```bash
   tools/ocr-train/work/.venv/bin/python tools/ocr-train/generate_data.py --count 3200
   ```
   Uses only `public/words.txt` and `public/common.txt` (no copyrighted book text), simulating ALL-CAPS and mixed-case comic balloons, low-res JPEG downscale/upscale captures, italic slants, and inverted dark balloons.
3. **Fine-tune from `eng.lstm` and export int8 `eng.traineddata.gz`:**
   ```bash
   tools/ocr-train/work/.venv/bin/python tools/ocr-train/train.py --max-iterations 1400 --out-name eng_comic
   ```
   Output lands in `tools/ocr-train/work/tessdata_comic/eng.traineddata.gz`.
4. **Install locally for the optional dual-model ensemble:**
   ```bash
   mkdir -p public/tessdata/comic
   cp tools/ocr-train/work/tessdata_comic/eng.traineddata.gz public/tessdata/comic/eng.traineddata.gz
   ```
   `public/tessdata/` is gitignored. When `public/tessdata/comic/eng.traineddata.gz` is present, `src/lib/ocr.ts` automatically loads it as a secondary comic-ensemble pool; when absent, it falls back seamlessly to stock `eng`.

## Clean-room licensing

Every font in `fetch_assets.py` is SIL OFL 1.1 or Apache-2.0, and all training text comes from `public/words.txt` / `public/common.txt`.
