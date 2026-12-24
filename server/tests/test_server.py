"""Tests for OpenJam Host server (AuthZ, Queue CRUD, JIT dispatch, host transfer, and handoff)."""

from __future__ import annotations

from types import SimpleNamespace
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
    # Set an active track mid-playback so JIT feeder keeps newly added tracks in 'queued' state.
    state.nowPlaying.trackUri = "spotify:track:playing0"
    state.nowPlaying.durationMs = 240_000
    state.nowPlaying.positionMs = 30_000
    state.nowPlaying.isPlaying = True
    state.nowPlaying.touch()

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


def test_authenticated_reads_and_single_host_invariant() -> None:
    app, state, _ = _make_test_app(pin="1337")
    client = TestClient(app)

    # Unauthenticated reads are rejected
    assert client.get("/api/snapshot").status_code == 401
    assert client.get("/api/queue").status_code == 401
    assert client.get("/api/devices").status_code == 401

    alice = client.post("/api/join", json={"displayName": "Alice"}).json()
    bob = client.post("/api/join", json={"displayName": "Bob"}).json()

    # Authenticated snapshot works
    snap_res = client.get("/api/snapshot", headers={"Authorization": f"Bearer {alice['token']}"})
    assert snap_res.status_code == 200
    assert snap_res.json()["queueRevision"] == 0

    # Alice verifies PIN -> becomes host
    bad_pin = client.post("/api/host/verify", json={"pin": "0000", "memberId": alice["memberId"]})
    assert bad_pin.status_code == 403

    alice_host = client.post(
        "/api/host/verify", json={"pin": "1337", "memberId": alice["memberId"]}
    ).json()
    assert alice_host["role"] == "host"

    # Bob verifies PIN -> becomes host, Alice is demoted to cohost (single-host invariant)
    bob_host = client.post(
        "/api/host/verify", json={"pin": "1337", "memberId": bob["memberId"]}
    ).json()
    assert bob_host["role"] == "host"
    assert state.members[alice["memberId"]].role == "cohost"
    assert state.members[bob["memberId"]].role == "host"


def test_full_queue_crud_revision_conflict_and_authz() -> None:
    app, state, fake_player = _make_test_app(pin="5555")
    client = TestClient(app)

    host = client.post("/api/host/verify", json={"pin": "5555"}).json()
    g1 = client.post("/api/join", json={"displayName": "Alice"}).json()
    g2 = client.post("/api/join", json={"displayName": "Bob"}).json()
    host_h = {"Authorization": f"Bearer {host['token']}"}
    g1_h = {"Authorization": f"Bearer {g1['token']}"}
    g2_h = {"Authorization": f"Bearer {g2['token']}"}

    # Add 3 tracks -> stay in authoritative 'queued' state (not eagerly dispatched)
    t1 = client.post(
        "/api/queue",
        json={"trackUri": "spotify:track:t1", "title": "Song 1", "artist": "A1"},
        headers=g1_h,
    ).json()["item"]
    t2 = client.post(
        "/api/queue",
        json={"trackUri": "spotify:track:t2", "title": "Song 2", "artist": "A2"},
        headers=g2_h,
    ).json()["item"]
    t3 = client.post(
        "/api/queue",
        json={"trackUri": "spotify:track:t3", "title": "Song 3", "artist": "A3"},
        headers=g1_h,
    ).json()["item"]
    assert t1["status"] == "queued"
    fake_player.add_to_queue.assert_not_called()

    # Duplicate track blocked by default
    dup = client.post(
        "/api/queue",
        json={"trackUri": "spotify:track:t1", "title": "Song 1", "artist": "A1"},
        headers=g2_h,
    )
    assert dup.status_code == 409

    # READ: GET /api/queue returns revision and items
    q_res = client.get("/api/queue", headers=g1_h).json()
    assert [i["id"] for i in q_res["items"]] == [t1["id"], t2["id"], t3["id"]]
    rev = q_res["revision"]

    # UPDATE (Reorder): guest forbidden when allowGuestReorder=False
    assert (
        client.patch(
            "/api/queue/reorder",
            json={"orderedIds": [t3["id"], t2["id"], t1["id"]], "expectedRevision": rev},
            headers=g1_h,
        ).status_code
        == 403
    )

    # UPDATE (Reorder): stale expectedRevision -> 409 Conflict with latest queue
    stale = client.patch(
        "/api/queue/reorder",
        json={"orderedIds": [t3["id"], t2["id"], t1["id"]], "expectedRevision": rev - 1},
        headers=host_h,
    )
    assert stale.status_code == 409
    assert stale.json()["revision"] == rev

    # UPDATE (Reorder): host succeeds with matching revision
    reordered = client.patch(
        "/api/queue/reorder",
        json={"orderedIds": [t3["id"], t1["id"], t2["id"]], "expectedRevision": rev},
        headers=host_h,
    )
    assert reordered.status_code == 200
    assert [i["id"] for i in reordered.json()["items"]] == [t3["id"], t1["id"], t2["id"]]

    # UPDATE (Play Next): host promotes t2 to front
    pn = client.patch(f"/api/queue/{t2['id']}", json={"action": "play_next"}, headers=host_h)
    assert pn.status_code == 200
    assert [i["id"] for i in pn.json()["queue"]["items"]] == [t2["id"], t3["id"], t1["id"]]
    assert [i.id for i in state.queue] == [t2["id"], t3["id"], t1["id"]]

    # DELETE: guest cannot delete another guest's track, CAN delete own track
    assert client.delete(f"/api/queue/{t2['id']}", headers=g1_h).status_code == 403
    assert client.delete(f"/api/queue/{t1['id']}", headers=g1_h).status_code == 200
    assert [i.id for i in state.queue] == [t2["id"], t3["id"]]

    # CLEAR: guest forbidden, host clears remaining unlocked items
    assert client.delete("/api/queue", headers=g1_h).status_code == 403
    clr = client.delete("/api/queue", headers=host_h)
    assert clr.status_code == 200
    assert clr.json()["removed"] == 2
    assert state.queue == []


def test_quota_mute_approval_and_pending_visibility() -> None:
    app, state, _ = _make_test_app(pin="5555")
    client = TestClient(app)

    host = client.post("/api/host/verify", json={"pin": "5555"}).json()
    eve = client.post("/api/join", json={"displayName": "Eve"}).json()
    bob = client.post("/api/join", json={"displayName": "Bob"}).json()
    host_h = {"Authorization": f"Bearer {host['token']}"}
    eve_h = {"Authorization": f"Bearer {eve['token']}"}
    bob_h = {"Authorization": f"Bearer {bob['token']}"}

    client.patch(
        "/api/permissions",
        json={"blockExplicit": True, "requireApproval": True, "maxQueuedPerGuest": 1},
        headers=host_h,
    )

    # Explicit track blocked
    assert (
        client.post(
            "/api/queue",
            json={"trackUri": "spotify:track:exp", "title": "E", "artist": "A", "isExplicit": True},
            headers=eve_h,
        ).status_code
        == 403
    )

    # Clean track goes to pending_approval
    pending = client.post(
        "/api/queue",
        json={"trackUri": "spotify:track:c1", "title": "Clean 1", "artist": "A"},
        headers=eve_h,
    ).json()["item"]
    assert pending["status"] == "pending_approval"

    # Eve sees her own pending item, Host sees it, Bob does not
    assert len(client.get("/api/queue", headers=eve_h).json()["items"]) == 1
    assert len(client.get("/api/queue", headers=host_h).json()["items"]) == 1
    assert len(client.get("/api/queue", headers=bob_h).json()["items"]) == 0

    # Quota enforced even after host approves (maxQueuedPerGuest=1)
    client.post(f"/api/queue/{pending['id']}/approve", headers=host_h)
    second = client.post(
        "/api/queue",
        json={"trackUri": "spotify:track:c2", "title": "Clean 2", "artist": "A"},
        headers=eve_h,
    )
    assert second.status_code == 403

    # Mute Bob -> cannot add tracks
    assert client.post(f"/api/members/{bob['memberId']}/mute", headers=host_h).status_code == 200
    assert (
        client.post(
            "/api/queue",
            json={"trackUri": "spotify:track:b1", "title": "Bob Track", "artist": "A"},
            headers=bob_h,
        ).status_code
        == 403
    )
    assert client.post(f"/api/members/{bob['memberId']}/unmute", headers=host_h).status_code == 200
    assert (
        client.post(
            "/api/queue",
            json={"trackUri": "spotify:track:b1", "title": "Bob Track", "artist": "A"},
            headers=bob_h,
        ).status_code
        == 200
    )


@pytest.mark.asyncio
async def test_seamless_host_transfer_and_server_handoff() -> None:
    app, state, _ = _make_test_app(pin="9090")
    state.roomCode = "482915"
    state.brokerRevokeToken = "broker-secret-1"
    broadcaster = app.state.broadcaster

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        host = (await client.post("/api/host/verify", json={"pin": "9090"})).json()
        guest = (await client.post("/api/join", json={"displayName": "DJ2"})).json()
        host_h = {"Authorization": f"Bearer {host['token']}"}
        guest_h = {"Authorization": f"Bearer {guest['token']}"}

        # Guest adds a track before transfer
        added = (
            await client.post(
                "/api/queue",
                json={"trackUri": "spotify:track:keep1", "title": "Keep Me", "artist": "Band"},
                headers=guest_h,
            )
        ).json()["item"]

        sub_q = broadcaster.subscribe(guest["memberId"])

        # 1. In-room role transfer: host -> guest (with PIN rotation)
        tr = await client.post(
            "/api/host/transfer",
            json={"targetMemberId": guest["memberId"], "demoteSelfTo": "cohost", "rotatePin": True},
            headers=host_h,
        )
        assert tr.status_code == 200
        assert state.members[guest["memberId"]].role == "host"
        assert state.members[host["memberId"]].role == "cohost"
        new_pin = tr.json()["hostPin"]
        assert new_pin and len(new_pin) == 4

        # 2. Cross-machine server handoff initiated by the new host (DJ2)
        init_res = await client.post("/api/host/handoff/init", headers=guest_h)
        assert init_res.status_code == 200
        handoff_token = init_res.json()["handoffToken"]
        assert "openjam takeover --code 482915" in init_res.json()["cliCommand"]

        # Export full state bundle
        export_res = await client.get(
            "/api/host/handoff/export",
            headers={"X-Handoff-Token": handoff_token},
        )
        assert export_res.status_code == 200
        bundle = export_res.json()

        # Reconstruct state on New Host machine -> existing guest Bearer token STILL VALID!
        new_state = RoomState.from_handoff_bundle(bundle)
        assert new_state.roomCode == "482915"
        assert new_state.brokerRevokeToken == "broker-secret-1"
        assert len(new_state.queue) == 1
        assert new_state.queue[0].id == added["id"]
        verified_member = new_state.verify_token(guest["token"])
        assert verified_member is not None
        assert verified_member.memberId == guest["memberId"]
        assert verified_member.role == "host"

        # Complete handoff -> broadcasts host_migrated to connected clients
        comp = await client.post(
            "/api/host/handoff/complete",
            headers={"X-Handoff-Token": handoff_token},
            json={"newTunnelUrl": "https://new-host-999.trycloudflare.com"},
        )
        assert comp.status_code == 200

        events: list[str] = []
        while not sub_q.empty():
            events.append(sub_q.get_nowait())
        assert any("event: host_transferred" in ev for ev in events)
        assert any(
            "event: host_migrated" in ev and "https://new-host-999.trycloudflare.com" in ev
            for ev in events
        )
        broadcaster.unsubscribe(sub_q)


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


def test_host_pin_brute_force_lockout() -> None:
    app, _, _ = _make_test_app(pin="2468")
    client = TestClient(app)

    for attempt in range(4):
        res = client.post("/api/host/verify", json={"pin": f"000{attempt}"})
        assert res.status_code == 403

    fifth = client.post("/api/host/verify", json={"pin": "9999"})
    assert fifth.status_code == 429
    assert "Retry-After" in fifth.headers

    sixth = client.post("/api/host/verify", json={"pin": "2468"})
    assert sixth.status_code == 429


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
