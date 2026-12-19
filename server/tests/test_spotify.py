"""Unit tests for Spotify authentication, JIT queue feeding, and read-only autoplay preview."""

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
    fake_player.add_listener.assert_called_once_with(svc._on_player_state_update, "state_update")
    fake_saved.open.assert_awaited_once()
    mock_browser.assert_not_awaited()
    await svc.close()


@pytest.mark.asyncio
async def test_jit_feeder_preserves_authoritative_queue_and_dispatches_near_end() -> None:
    state = RoomState(room_name="JIT Room")
    queue_notifications = 0

    async def _on_q() -> None:
        nonlocal queue_notifications
        queue_notifications += 1

    svc = SpotifyService(state, on_queue_change=_on_q)
    svc.client = MagicMock()
    svc.player = MagicMock()
    svc.player.devices = []
    svc.player.add_to_queue = AsyncMock()

    guest, _ = state.join_guest("Alice")
    q1 = state.add_to_queue(
        guest,
        track_uri="spotify:track:oj1",
        title="OpenJam Song 1",
        artist="Artist 1",
        album_art_url="",
        duration_ms=190_000,
        is_explicit=False,
    )
    q2 = state.add_to_queue(
        guest,
        track_uri="spotify:track:oj2",
        title="OpenJam Song 2",
        artist="Artist 2",
        album_art_url="",
        duration_ms=210_000,
        is_explicit=False,
    )

    # Poll mid-track (remaining = 180s > 15s) with unrelated Spotify next_tracks:
    # OpenJam queue MUST stay intact and NOT be dispatched or overwritten!
    pstate_mid = SimpleNamespace(
        track=SimpleNamespace(uri="spotify:track:now1", name="Now", artist="A", image_url=""),
        duration_ms=200_000,
        position_ms=20_000,
        is_playing=True,
        next_tracks=(
            SimpleNamespace(uri="spotify:track:sp_auto", name="Auto", artist="SP", image_url="", duration_ms=180_000, provider="context"),
        ),
    )
    await svc._process_player_state(pstate_mid, now_ms=100_000)

    assert [i.id for i in state.queue] == [q1.id, q2.id]
    assert q1.status == "queued"
    assert q2.status == "queued"
    svc.player.add_to_queue.assert_not_awaited()
    assert len(state.autoplayPreview) == 1
    assert state.autoplayPreview[0]["trackUri"] == "spotify:track:sp_auto"

    # Poll near end of track (remaining = 10s <= 15s):
    # JIT feeder dispatches ONLY q1 and locks it; q2 remains editable 'queued'.
    pstate_end = SimpleNamespace(
        track=SimpleNamespace(uri="spotify:track:now1", name="Now", artist="A", image_url=""),
        duration_ms=200_000,
        position_ms=190_000,
        is_playing=True,
        next_tracks=(),
    )
    await svc._process_player_state(pstate_end, now_ms=270_000)

    svc.player.add_to_queue.assert_awaited_once_with("spotify:track:oj1")
    assert q1.status == "locked"
    assert q2.status == "queued"

    # Playback advances to q1 -> q1 pops cleanly from queue; q2 stays queued.
    pstate_next = SimpleNamespace(
        track=SimpleNamespace(uri="spotify:track:oj1", name="OpenJam Song 1", artist="Artist 1", image_url=""),
        duration_ms=190_000,
        position_ms=1_000,
        is_playing=True,
        next_tracks=(),
    )
    await svc._process_player_state(pstate_next, now_ms=282_000)
    assert [i.id for i in state.queue] == [q2.id]
    assert q2.status == "queued"


@pytest.mark.asyncio
async def test_jit_idle_prefers_play_and_recovers_stale_lock() -> None:
    state = RoomState(room_name="Idle Room")
    svc = SpotifyService(state)
    svc.client = MagicMock()
    svc.player = MagicMock()
    svc.player.devices = []
    svc.player.play = AsyncMock()
    svc.player.add_to_queue = AsyncMock()

    guest, _ = state.join_guest("Alice")
    q1 = state.add_to_queue(
        guest,
        track_uri="spotify:track:idle1",
        title="Idle Song",
        artist="Artist",
        album_art_url="",
        duration_ms=180_000,
        is_explicit=False,
    )

    locked = await svc.maybe_dispatch_next(force=False, now_ms=10_000)
    assert locked is not None
    assert locked.status == "locked"
    svc.player.play.assert_awaited_once_with("spotify:track:idle1")
    svc.player.add_to_queue.assert_not_awaited()

    # If Spotify never picked up the locked track after >45s, it unlocks back to queued.
    pstate_other = SimpleNamespace(
        track=SimpleNamespace(uri="spotify:track:other", name="Other", artist="X", image_url=""),
        duration_ms=200_000,
        position_ms=30_000,
        is_playing=True,
        next_tracks=(),
    )
    await svc._process_player_state(pstate_other, now_ms=70_000)
    assert q1.status == "queued"
    assert q1.dispatchedAt is None
