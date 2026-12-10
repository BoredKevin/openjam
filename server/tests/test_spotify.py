"""Unit tests for Spotify authentication and browser login fallback."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from fastapi.testclient import TestClient

from openjam.app import create_app
from openjam.spotify import SpotifyService, _browser_login_with_fallback
from openjam.state import SPOTIFY_QUEUE_ACTOR, RoomState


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


@pytest.mark.asyncio
async def test_sparse_track_enrichment_and_connect_queue_sync() -> None:
    state = RoomState(room_name="Connect Sync")
    np_events: list[dict] = []
    q_events: list[list[dict]] = []

    async def _on_np(payload: dict) -> None:
        np_events.append(payload)

    async def _on_q(payload: list[dict]) -> None:
        q_events.append(payload)

    svc = SpotifyService(state, on_now_playing_change=_on_np, on_queue_change=_on_q)
    svc.client = MagicMock()
    svc.player = MagicMock()
    svc.player.devices = []

    guest, _ = state.join_guest("Alice")
    openjam_item = state.add_to_queue(
        guest,
        track_uri="spotify:track:oj1",
        title="OpenJam Song",
        artist="OpenJam Artist",
        album_art_url="https://i.scdn.co/image/oj1",
        duration_ms=190000,
        is_explicit=False,
    )
    openjam_item.status = "dispatched"

    pending_item = state.add_to_queue(
        guest,
        track_uri="spotify:track:pend1",
        title="Pending Song",
        artist="Pending Artist",
        album_art_url="",
        duration_ms=150000,
        is_explicit=False,
    )
    pending_item.status = "pending_approval"

    def _make_details(uri: str, name: str, artist_name: str, img_url: str, ms: int) -> SimpleNamespace:
        return SimpleNamespace(
            uri=uri,
            name=name,
            first_artist=SimpleNamespace(items=[SimpleNamespace(profile=SimpleNamespace(name=artist_name))]),
            other_artists=None,
            album_of_track=SimpleNamespace(cover_art=SimpleNamespace(sources=[SimpleNamespace(url=img_url, width=640)])),
            duration=SimpleNamespace(total_milliseconds=ms),
            content_rating=SimpleNamespace(label="NONE"),
        )

    fetch_calls: list[list[str]] = []

    class FakeCatalogue:
        def __init__(self, _client: object) -> None:
            pass

        async def __aenter__(self) -> FakeCatalogue:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def fetch_many(self, uris: list[str]) -> list[SimpleNamespace]:
            fetch_calls.append(list(uris))
            results = []
            for uri in uris:
                if uri == "spotify:track:now1":
                    results.append(
                        SimpleNamespace(
                            ok=True,
                            value=uri,
                            result=_make_details(
                                uri, "Midnight City", "M83", "https://i.scdn.co/image/m83", 243000
                            ),
                        )
                    )
                elif uri == "spotify:track:sp2":
                    results.append(
                        SimpleNamespace(
                            ok=True,
                            value=uri,
                            result=_make_details(
                                uri, "Instant Crush", "Daft Punk", "https://i.scdn.co/image/dp", 337000
                            ),
                        )
                    )
            return results

    pstate = SimpleNamespace(
        track=SimpleNamespace(uri="spotify:track:now1", name="", artist="", image_url=None, duration_ms=0),
        duration_ms=0,
        position=12000,
        position_ms=15500,
        is_playing=True,
        next_tracks=(
            SimpleNamespace(uri="spotify:delimiter", name="", artist="", image_url=None, uid="d0", provider="context"),
            SimpleNamespace(uri="spotify:track:oj1", name="", artist="", image_url=None, uid="uid-oj1", provider="queue"),
            SimpleNamespace(uri="spotify:track:sp2", name="", artist="", image_url=None, uid="uid-sp2", provider="context"),
        ),
    )

    with patch("openjam.spotify.Catalogue", FakeCatalogue):
        await svc._process_player_state(pstate, now_ms=50_000)
        # Second poll with same sparse track should hit cache, not Catalogue.
        await svc._process_player_state(pstate, now_ms=51_000)

    assert len(fetch_calls) == 1
    assert set(fetch_calls[0]) == {"spotify:track:now1", "spotify:track:sp2"}

    assert state.nowPlaying.title == "Midnight City"
    assert state.nowPlaying.artist == "M83"
    assert state.nowPlaying.albumArtUrl == "https://i.scdn.co/image/m83"
    assert state.nowPlaying.durationMs == 243000
    assert state.nowPlaying.positionMs == 15500

    assert len(state.queue) == 3
    assert state.queue[0].id == openjam_item.id
    assert state.queue[0].addedBy == guest.memberId
    assert state.queue[0].connectUid == "uid-oj1"
    assert state.queue[0].source == "openjam"

    assert state.queue[1].trackUri == "spotify:track:sp2"
    assert state.queue[1].title == "Instant Crush"
    assert state.queue[1].addedBy == SPOTIFY_QUEUE_ACTOR
    assert state.queue[1].source == "connect"
    assert state.queue[1].connectUid == "uid-sp2"

    assert state.queue[2].id == pending_item.id
    assert state.queue[2].status == "pending_approval"


def test_connect_queue_delete_uid_and_reorder_sync() -> None:
    state = RoomState(room_name="Queue Ops")
    host, host_token = state.verify_host_pin(state.hostPin)  # type: ignore[misc]
    guest, guest_token = state.join_guest("Bob")

    svc = SpotifyService(state)
    svc.player = MagicMock()
    svc.player.devices = []
    svc.player.remove_from_queue = AsyncMock()
    svc.player.set_queue = AsyncMock()

    state.sync_connect_queue(
        [
            {
                "trackUri": "spotify:track:ext1",
                "uid": "uid-1",
                "provider": "queue",
                "title": "Track One",
                "artist": "Artist One",
                "albumArtUrl": "",
                "durationMs": 180000,
            },
            {
                "trackUri": "spotify:track:ext2",
                "uid": "uid-2",
                "provider": "context",
                "title": "Track Two",
                "artist": "Artist Two",
                "albumArtUrl": "",
                "durationMs": 200000,
            },
        ]
    )

    app = create_app(state=state, spotify=svc)
    client = TestClient(app)

    # Guest cannot remove Spotify-originated Connect items
    res_forbidden = client.delete(
        "/api/queue/connect:uid-1",
        headers={"Authorization": f"Bearer {guest_token}"},
    )
    assert res_forbidden.status_code == 403

    # Host reorders Connect queue -> syncs to player.set_queue
    res_reorder = client.patch(
        "/api/queue/reorder",
        json={"orderedIds": ["connect:uid-2", "connect:uid-1"]},
        headers={"Authorization": f"Bearer {host_token}"},
    )
    assert res_reorder.status_code == 200
    svc.player.set_queue.assert_awaited_once()
    reordered_arg = svc.player.set_queue.await_args.args[0]
    assert [t.uid for t in reordered_arg] == ["uid-2", "uid-1"]

    # Host deletes item -> calls player.remove_from_queue with PlaybackTrack(uid="uid-1")
    res_del = client.delete(
        "/api/queue/connect:uid-1",
        headers={"Authorization": f"Bearer {host_token}"},
    )
    assert res_del.status_code == 200
    svc.player.remove_from_queue.assert_awaited_once()
    removed_arg = svc.player.remove_from_queue.await_args.args[0]
    assert removed_arg.uri == "spotify:track:ext1"
    assert removed_arg.uid == "uid-1"


