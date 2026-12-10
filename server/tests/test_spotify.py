"""Unit tests for Spotify authentication and browser login fallback."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from openjam.spotify import SpotifyService, _browser_login_with_fallback
from openjam.state import RoomState


@pytest.mark.asyncio
async def test_browser_login_falls_back_to_system_channels() -> None:
    saved = MagicMock()
    expected_client = MagicMock()
    attempted_channels: list[str] = []

    async def fake_channel_login(_saved: object, *, channel: str, timeout: float = 180.0) -> object:
        attempted_channels.append(channel)
        if channel == "msedge":
            raise RuntimeError("msedge not found")
        return expected_client

    with (
        patch(
            "openjam.spotify.browser_login",
            new=AsyncMock(side_effect=RuntimeError("Executable doesn't exist")),
        ),
        patch("openjam.spotify._launch_playwright_channel_login", side_effect=fake_channel_login),
    ):
        client = await _browser_login_with_fallback(saved)

    assert client is expected_client
    assert attempted_channels == ["msedge", "chrome"]


@pytest.mark.asyncio
async def test_connect_uses_saved_session_with_present_attribute() -> None:
    state = RoomState(room_name="Test")
    svc = SpotifyService(state)

    fake_saved = MagicMock()
    fake_saved.info.return_value = SimpleNamespace(name="default", present=True)
    fake_saved.open = AsyncMock(return_value=MagicMock())

    async def long_running_start(*, reconnect: bool = True) -> None:
        await asyncio.Event().wait()

    fake_player = MagicMock()
    fake_player.start = MagicMock(side_effect=long_running_start)
    fake_player.wait_until_ready = AsyncMock()
    fake_player.close = AsyncMock()
    fake_player.devices = []

    with (
        patch("openjam.spotify.SavedSession", return_value=fake_saved),
        patch("openjam.spotify._browser_login_with_fallback", new=AsyncMock()) as mock_browser,
        patch("openjam.spotify.Player", return_value=fake_player),
    ):
        ok = await svc.connect(interactive=True)

    assert ok is True
    fake_saved.open.assert_awaited_once()
    mock_browser.assert_not_awaited()
    await svc.close()


@pytest.mark.asyncio
async def test_connect_calls_browser_login_only_once_on_failure() -> None:
    state = RoomState(room_name="Test")
    svc = SpotifyService(state)

    fake_saved = MagicMock()
    fake_saved.info.return_value = SimpleNamespace(name="default", present=False)

    with (
        patch("openjam.spotify.SavedSession", return_value=fake_saved),
        patch(
            "openjam.spotify._browser_login_with_fallback",
            new=AsyncMock(side_effect=RuntimeError("No browser available")),
        ) as mock_browser,
        patch("openjam.spotify.sys.stdin.isatty", return_value=False),
    ):
        ok = await svc.connect(interactive=True)

    assert ok is False
    assert mock_browser.await_count == 1


@pytest.mark.asyncio
async def test_connect_handles_keyring_error_gracefully() -> None:
    state = RoomState(room_name="Test")
    svc = SpotifyService(state)

    fake_saved = MagicMock()
    fake_saved.info.side_effect = RuntimeError("No recommended backend was available")

    async def long_running_start(*, reconnect: bool = True) -> None:
        await asyncio.Event().wait()

    fake_player = MagicMock()
    fake_player.start = MagicMock(side_effect=long_running_start)
    fake_player.wait_until_ready = AsyncMock()
    fake_player.close = AsyncMock()
    fake_player.devices = []

    with (
        patch("openjam.spotify.SavedSession", return_value=fake_saved),
        patch("openjam.spotify._browser_login_with_fallback", new=AsyncMock(return_value=MagicMock())) as mock_browser,
        patch("openjam.spotify.Player", return_value=fake_player),
    ):
        ok = await svc.connect(interactive=True)

    assert ok is True
    mock_browser.assert_awaited_once_with(None)
    await svc.close()

