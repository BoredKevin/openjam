"""Tests for OpenJam Host server (state, permissions, FastAPI routes, SSE, SpotAPI mock)."""

from __future__ import annotations

import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from openjam.app import create_app
from openjam.cli import format_room_code, render_ascii_qr
from openjam.spotify import SpotifyService, normalize_track
from openjam.state import RoomState


def _make_test_app(pin: str = "4242") -> tuple[Any, RoomState, AsyncMock]:
    state = RoomState(room_name="Test Jam")
    state.hostPin = pin
    spotify = SpotifyService(state)
    fake_player = AsyncMock()
    spotify.player = fake_player
    app = create_app(state=state, spotify=spotify)
    return app, state, fake_player


def test_health_endpoint() -> None:
    app, _, _ = _make_test_app()
    client = TestClient(app)
    res = client.get("/api/health")
    assert res.status_code == 200
    assert res.json() == {"app": "openjam", "version": "1.0.0"}


def test_join_and_host_verify() -> None:
    app, _, _ = _make_test_app(pin="1337")
    client = TestClient(app)

    join_res = client.post("/api/join", json={"displayName": "Alice"})
    assert join_res.status_code == 200
    guest = join_res.json()
    assert guest["role"] == "guest"
    assert guest["memberId"]
    assert guest["token"]

    bad_pin = client.post("/api/host/verify", json={"pin": "0000", "memberId": guest["memberId"]})
    assert bad_pin.status_code == 403

    good_pin = client.post("/api/host/verify", json={"pin": "1337", "memberId": guest["memberId"]})
    assert good_pin.status_code == 200
    host = good_pin.json()
    assert host["role"] == "host"
    assert host["memberId"] == guest["memberId"]


@pytest.mark.asyncio
async def test_queue_dispatches_to_spotify_and_broadcasts_sse() -> None:
    app, _, fake_player = _make_test_app(pin="9999")
    broadcaster = app.state.broadcaster
    sub_queue = broadcaster.subscribe()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        join_res = await client.post("/api/join", json={"displayName": "Bob"})
        token = join_res.json()["token"]

        track_payload = {
            "trackUri": "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
            "title": "Never Gonna Give You Up",
            "artist": "Rick Astley",
            "albumArtUrl": "https://i.scdn.co/image/test",
            "durationMs": 213000,
            "isExplicit": False,
        }
        q_res = await client.post(
            "/api/queue",
            json=track_payload,
            headers={"Authorization": f"Bearer {token}"},
        )
        assert q_res.status_code == 200
        item = q_res.json()["item"]
        assert item["status"] == "dispatched"
        fake_player.add_to_queue.assert_awaited_once_with(track_payload["trackUri"])

        # Drain events until queue_updated is observed
        events: list[str] = []
        while not sub_queue.empty():
            events.append(sub_queue.get_nowait())
        assert any("event: queue_updated" in ev and track_payload["title"] in ev for ev in events)

    broadcaster.unsubscribe(sub_queue)


def test_permissions_explicit_cap_and_approval() -> None:
    app, state, fake_player = _make_test_app(pin="5555")
    client = TestClient(app)

    host = client.post("/api/host/verify", json={"pin": "5555"}).json()
    guest = client.post("/api/join", json={"displayName": "Eve"}).json()
    host_headers = {"Authorization": f"Bearer {host['token']}"}
    guest_headers = {"Authorization": f"Bearer {guest['token']}"}

    # Enable explicit block, requireApproval, and maxQueuedPerGuest=2
    patch_res = client.patch(
        "/api/permissions",
        json={"blockExplicit": True, "requireApproval": True, "maxQueuedPerGuest": 2},
        headers=host_headers,
    )
    assert patch_res.status_code == 200
    assert state.permissions.blockExplicit is True

    # Guest cannot patch permissions
    assert (
        client.patch("/api/permissions", json={"blockExplicit": False}, headers=guest_headers).status_code
        == 403
    )

    # Explicit track blocked for guest
    explicit_res = client.post(
        "/api/queue",
        json={
            "trackUri": "spotify:track:explicit1",
            "title": "Explicit Track",
            "artist": "Artist",
            "isExplicit": True,
        },
        headers=guest_headers,
    )
    assert explicit_res.status_code == 403

    # Clean track goes to pending_approval without dispatching to Spotify
    clean_res = client.post(
        "/api/queue",
        json={
            "trackUri": "spotify:track:clean1",
            "title": "Clean Track",
            "artist": "Artist",
            "isExplicit": False,
        },
        headers=guest_headers,
    )
    assert clean_res.status_code == 200
    item_id = clean_res.json()["item"]["id"]
    assert clean_res.json()["item"]["status"] == "pending_approval"
    fake_player.add_to_queue.assert_not_called()

    # Host approves -> dispatched to Spotify
    approve_res = client.post(f"/api/queue/{item_id}/approve", headers=host_headers)
    assert approve_res.status_code == 200
    assert approve_res.json()["item"]["status"] == "dispatched"
    fake_player.add_to_queue.assert_awaited_once_with("spotify:track:clean1")


def test_vote_skip_and_member_moderation() -> None:
    app, _, fake_player = _make_test_app(pin="7777")
    client = TestClient(app)

    host = client.post("/api/host/verify", json={"pin": "7777"}).json()
    g1 = client.post("/api/join", json={"displayName": "G1"}).json()
    g2 = client.post("/api/join", json={"displayName": "G2"}).json()
    g3 = client.post("/api/join", json={"displayName": "G3"}).json()

    # 4 active members, voteSkipRatio=0.5 -> 2 votes needed
    v1 = client.post("/api/playback/vote-skip", headers={"Authorization": f"Bearer {g1['token']}"})
    assert v1.status_code == 200
    assert v1.json() == {"skipped": False, "votes": 1, "required": 2}
    fake_player.next.assert_not_called()

    v2 = client.post("/api/playback/vote-skip", headers={"Authorization": f"Bearer {g2['token']}"})
    assert v2.status_code == 200
    assert v2.json()["skipped"] is True
    fake_player.next.assert_awaited_once()

    # Host bans G3 -> G3 token rejected
    ban_res = client.post(
        f"/api/members/{g3['memberId']}/ban",
        headers={"Authorization": f"Bearer {host['token']}"},
    )
    assert ban_res.status_code == 200
    assert (
        client.post("/api/playback/vote-skip", headers={"Authorization": f"Bearer {g3['token']}"}).status_code
        == 401
    )


def test_normalize_track_and_cli_helpers() -> None:
    raw = {
        "uri": "spotify:track:123",
        "name": "Song",
        "artists": {"items": [{"profile": {"name": "A1"}}, {"profile": {"name": "A2"}}]},
        "album_of_track": {
            "cover_art": {
                "sources": [
                    {"url": "https://img/small.jpg", "width": 64},
                    {"url": "https://img/large.jpg", "width": 640},
                ]
            }
        },
        "duration": {"total_milliseconds": 180000},
        "content_rating": {"label": "EXPLICIT"},
    }
    norm = normalize_track(raw)
    assert norm == {
        "trackUri": "spotify:track:123",
        "title": "Song",
        "artist": "A1, A2",
        "albumArtUrl": "https://img/large.jpg",
        "durationMs": 180000,
        "isExplicit": True,
    }
    assert format_room_code("482915") == "482 915"
    qr = render_ascii_qr("https://jam.bkev.in/#c=482915")
    assert len(qr.splitlines()) > 10
