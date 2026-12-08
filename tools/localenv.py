"""This install's own settings (server address, share folder, ...) from .env.local.

Host-specific values live in .env.local at the repo root, which is gitignored;
.env.example lists every key. Environment variables win over the file. Vite reads
the same file for the web app's VITE_* keys.
"""

from __future__ import annotations

import os
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def read_env_file(path: Path) -> dict[str, str]:
    """KEY=VALUE lines; blank lines and # comments skipped, optional quotes removed."""
    out: dict[str, str] = {}
    try:
        lines = path.read_text("utf-8").splitlines()
    except OSError:
        return out
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip().removeprefix("export ").strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        out[key] = value
    return out


def setting(key: str, default: str = "") -> str:
    """A setting from the environment, else .env.local, else default."""
    if os.environ.get(key, "").strip():
        return os.environ[key].strip()
    return read_env_file(REPO / ".env.local").get(key, "") or default


def require(key: str, what: str) -> str:
    value = setting(key)
    if not value:
        raise SystemExit(f"{key} is not set: add {what} to .env.local (see .env.example).")
    return value
