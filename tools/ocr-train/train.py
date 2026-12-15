#!/usr/bin/env python3
"""Fine-tune Tesseract 5 LSTM from tessdata_best/eng.lstm on synthetic comic lines and export int8 .traineddata.gz."""
from __future__ import annotations

import argparse
import gzip
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WORK = ROOT / "work"
BASE_DIR = WORK / "tessdata_best"
CKPT_DIR = WORK / "checkpoints"
LSTMTRAINING = "/opt/homebrew/bin/lstmtraining" if os.path.exists("/opt/homebrew/bin/lstmtraining") else "lstmtraining"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-iterations", type=int, default=3000)
    ap.add_argument("--learning-rate", type=float, default=0.0004)
    ap.add_argument("--target-error-rate", type=float, default=0.2)
    ap.add_argument("--out-name", default="eng_comic")
    args = ap.parse_args()

    eng_td = BASE_DIR / "eng.traineddata"
    eng_lstm = BASE_DIR / "eng.lstm"
    train_list = WORK / "train.list"
    eval_list = WORK / "eval.list"
    for p in (eng_td, eng_lstm, train_list, eval_list):
        if not p.exists():
            sys.exit(f"Missing {p}. Run fetch_assets.py and generate_data.py first.")

    if CKPT_DIR.exists():
        shutil.rmtree(CKPT_DIR)
    CKPT_DIR.mkdir(parents=True)

    model_prefix = CKPT_DIR / args.out_name
    cmd = [
        LSTMTRAINING,
        "--continue_from", str(eng_lstm),
        "--traineddata", str(eng_td),
        "--model_output", str(model_prefix),
        "--train_listfile", str(train_list),
        "--eval_listfile", str(eval_list),
        "--learning_rate", str(args.learning_rate),
        "--max_iterations", str(args.max_iterations),
        "--target_error_rate", str(args.target_error_rate),
        "--debug_interval", "0",
    ]
    print("Running:", " ".join(cmd))
    subprocess.run(cmd, check=True)

    # Pick the best checkpoint (lstmtraining writes `<name>_checkpoint` and `<name>_<err>_<iter>_<total>.checkpoint`)
    ckpt = CKPT_DIR / f"{args.out_name}_checkpoint"
    best_ckpts = sorted(CKPT_DIR.glob(f"{args.out_name}_[0-9]*.checkpoint"))
    if best_ckpts:
        def err_of(p: Path) -> float:
            s = p.name[len(args.out_name) + 1:].split("_")[0]
            try:
                return float(s)
            except ValueError:
                return 999.0
        best = min(best_ckpts, key=err_of)
        print(f"Selected best checkpoint: {best.name} (also have latest {ckpt.name})")
        use_ckpt = best
    else:
        use_ckpt = ckpt

    # IMPORTANT: tesseract.js v7 SIMD WASM crashes on float32 LSTM models (missing DotProductSSE),
    # so we MUST quantize with --convert_to_int!
    out_td = WORK / f"{args.out_name}.traineddata"
    export_cmd = [
        LSTMTRAINING,
        "--stop_training",
        "--continue_from", str(use_ckpt),
        "--traineddata", str(eng_td),
        "--convert_to_int",
        "--model_output", str(out_td),
    ]
    print("Exporting int8 traineddata:", " ".join(export_cmd))
    subprocess.run(export_cmd, check=True)

    # Also write gzipped copy named eng.traineddata.gz inside work/tessdata_comic/ for tesseract.js langPath
    out_dir = WORK / "tessdata_comic"
    out_dir.mkdir(parents=True, exist_ok=True)
    gz_path = out_dir / "eng.traineddata.gz"
    with out_td.open("rb") as fin, gzip.open(gz_path, "wb", compresslevel=9) as fout:
        shutil.copyfileobj(fin, fout)
    print(f"Done: {out_td} ({out_td.stat().st_size:,} B) -> {gz_path} ({gz_path.stat().st_size:,} B)")


if __name__ == "__main__":
    main()
