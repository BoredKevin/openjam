"""Persistent ~/.openjam configuration, session storage, and atomic file helpers."""

from __future__ import annotations

import json
import logging
import os
import tempfile
from pathlib import Path
from typing import Any

logger = logging.getLogger("openjam.config")

SESSION_FILENAME = "session.json"
CLI_CONFIG_FILENAME = "config.json"


def get_config_dir() -> Path:
    """Return the persistent OpenJam config directory (~/.openjam or OPENJAM_CONFIG_DIR)."""
    override = os.environ.get("OPENJAM_CONFIG_DIR", "").strip()
    path = Path(override).expanduser() if override else Path.home() / ".openjam"
    path.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass
    return path


def get_bin_dir(config_dir: Path | None = None) -> Path:
    """Return ~/.openjam/bin for managed runtime binaries such as cloudflared."""
    base = config_dir if config_dir is not None else get_config_dir()
    bin_dir = base / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    return bin_dir


def atomic_write_text(path: Path, text: str, *, mode: int | None = None) -> None:
    """Atomically write UTF-8 text to path via a sibling temp file and os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None and os.name != "nt":
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def atomic_write_json(path: Path, data: Any, *, mode: int | None = None) -> None:
    """Atomically write formatted JSON to path."""
    atomic_write_text(path, json.dumps(data, indent=2, sort_keys=True) + "\n", mode=mode)


def load_saved_sp_dc(config_dir: Path | None = None) -> str:
    """Load persisted Spotify sp_dc cookie from ~/.openjam/session.json."""
    base = config_dir if config_dir is not None else get_config_dir()
    path = base / SESSION_FILENAME
    if not path.exists():
        return ""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            val = raw.get("sp_dc")
            if isinstance(val, str):
                return val.strip()
    except Exception as exc:
        logger.warning("Could not read %s: %s", path, exc)
    return ""


def save_sp_dc(cookie: str, config_dir: Path | None = None) -> Path:
    """Persist Spotify sp_dc cookie atomically to ~/.openjam/session.json (0600)."""
    base = config_dir if config_dir is not None else get_config_dir()
    path = base / SESSION_FILENAME
    atomic_write_json(path, {"sp_dc": cookie.strip()}, mode=0o600)
    return path


def clear_saved_sp_dc(config_dir: Path | None = None) -> None:
    """Remove persisted Spotify session file if present."""
    base = config_dir if config_dir is not None else get_config_dir()
    path = base / SESSION_FILENAME
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def load_cli_config(config_dir: Path | None = None) -> dict[str, Any]:
    """Load optional persistent CLI defaults from ~/.openjam/config.json."""
    base = config_dir if config_dir is not None else get_config_dir()
    path = base / CLI_CONFIG_FILENAME
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception as exc:
        logger.warning("Could not read %s: %s", path, exc)
        return {}


def save_cli_config(patch: dict[str, Any], config_dir: Path | None = None) -> dict[str, Any]:
    """Merge and persist CLI defaults into ~/.openjam/config.json."""
    base = config_dir if config_dir is not None else get_config_dir()
    path = base / CLI_CONFIG_FILENAME
    current = load_cli_config(base)
    current.update({k: v for k, v in patch.items() if v is not None})
    atomic_write_json(path, current, mode=0o600)
    return current
