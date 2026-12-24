"""Pytest fixtures to isolate ~/.openjam persistent storage per test."""

from __future__ import annotations

from pathlib import Path

import pytest

from openjam import state as state_mod


@pytest.fixture(autouse=True)
def _isolate_openjam_config_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_dir = tmp_path / ".openjam"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("OPENJAM_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setattr(state_mod, "DEFAULT_BANS_PATH", cfg_dir / "bans.json")
    monkeypatch.setattr(state_mod, "DEFAULT_SETTINGS_PATH", cfg_dir / "settings.json")