"""Unit tests for 16-bit Spotify Connect volume normalization and AFK member pruning."""

from __future__ import annotations

import sys
import types
import unittest
from types import SimpleNamespace


def _import_normalize_volume():
    """Import _normalize_volume_percent even when spotapi is not installed locally."""
    if "spotapi" not in sys.modules:
        stub = types.ModuleType("spotapi")
        stub.__path__ = []  # mark as package
        for attr in ("AsyncClient", "Player", "Public", "SavedSession", "browser_login"):
            setattr(stub, attr, object)
        cat_stub = types.ModuleType("spotapi.catalogue")
        setattr(cat_stub, "Catalogue", object)
        models_stub = types.ModuleType("spotapi.models")
        models_stub.__path__ = []
        playback_stub = types.ModuleType("spotapi.models.playback")
        setattr(playback_stub, "PlaybackTrack", object)
        sys.modules["spotapi"] = stub
        sys.modules["spotapi.catalogue"] = cat_stub
        sys.modules["spotapi.models"] = models_stub
        sys.modules["spotapi.models.playback"] = playback_stub
    from openjam.spotify import SpotifyService, _normalize_volume_percent

    return _normalize_volume_percent, SpotifyService


class VolumeNormalizationTests(unittest.TestCase):
    def test_16bit_spotify_connect_volume_scaled_to_percent(self) -> None:
        normalize, _ = _import_normalize_volume()
        self.assertEqual(normalize(45874), 70)
        self.assertEqual(normalize(65535), 100)
        self.assertEqual(normalize(32768), 50)
        self.assertEqual(normalize(0), 0)
        self.assertEqual(normalize(70), 70)
        self.assertEqual(normalize(100), 100)
        self.assertEqual(normalize(None, default=80), 80)

    def test_sync_devices_and_list_devices_normalize_volume(self) -> None:
        _, SpotifyService = _import_normalize_volume()
        from openjam.state import RoomState

        state = RoomState(room_name="Test Room")
        svc = SpotifyService(state)
        dev = SimpleNamespace(
            id="dev-1",
            name="WINWARE",
            type="Computer",
            volume=45874,
            is_active=True,
            is_controllable=True,
        )
        svc.player = SimpleNamespace(devices=[dev])

        svc._sync_devices_from_player()
        self.assertEqual(state.nowPlaying.volumePercent, 70)

        devices = svc.list_devices()
        self.assertEqual(len(devices), 1)
        self.assertEqual(devices[0]["volume"], 70)


class PresenceAndStaleMemberTests(unittest.TestCase):
    def test_disconnect_marks_offline_and_excludes_from_active_count(self) -> None:
        from openjam.state import RoomState

        state = RoomState(room_name="Test Room")
        host, _ = state.verify_host_pin(state.hostPin)
        guest1, _ = state.join_guest("Alice")
        guest2, _ = state.join_guest("Bob")

        self.assertEqual(state.active_member_count(), 3)

        changed = state.mark_member_disconnected(guest2.memberId, now=1000.0)
        self.assertTrue(changed)
        self.assertFalse(state.members[guest2.memberId].isOnline)
        self.assertEqual(state.active_member_count(), 2)

        # Reconnecting restores online status
        reconnected = state.mark_member_connected(guest2.memberId, now=1020.0)
        self.assertTrue(reconnected)
        self.assertTrue(state.members[guest2.memberId].isOnline)
        self.assertEqual(state.active_member_count(), 3)
        self.assertIsNotNone(host)
        self.assertIsNotNone(guest1)

    def test_prune_stale_guests_cleans_skip_votes_but_keeps_queue_and_host(self) -> None:
        from openjam.state import RoomState

        state = RoomState(room_name="Test Room")
        host, _ = state.verify_host_pin(state.hostPin)
        guest_online, _ = state.join_guest("OnlineGuest")
        guest_afk, _ = state.join_guest("AfkGuest")

        # AFK guest queues a track and votes skip
        state.add_to_queue(
            guest_afk,
            track_uri="spotify:track:123",
            title="Song",
            artist="Artist",
            album_art_url="",
            duration_ms=200_000,
            is_explicit=False,
        )
        state.nowPlaying.skipVotes.append(guest_afk.memberId)

        # Both host and AFK guest disconnect at t=1000
        state.mark_member_disconnected(host.memberId, now=1000.0)
        state.mark_member_disconnected(guest_afk.memberId, now=1000.0)

        # Before grace period (t=1060): nobody pruned yet
        pruned, _, _ = state.prune_stale_members(
            {guest_online.memberId}, grace_sec=120.0, now=1060.0
        )
        self.assertEqual(pruned, [])
        self.assertIn(guest_afk.memberId, state.members)

        # After grace period (t=1125): AFK guest pruned, skip vote cleaned, queue item kept, host kept
        pruned, members_changed, votes_changed = state.prune_stale_members(
            {guest_online.memberId}, grace_sec=120.0, now=1125.0
        )
        self.assertEqual(pruned, [guest_afk.memberId])
        self.assertTrue(members_changed)
        self.assertTrue(votes_changed)
        self.assertNotIn(guest_afk.memberId, state.members)
        self.assertNotIn(guest_afk.memberId, state.nowPlaying.skipVotes)
        self.assertEqual(len(state.queue), 1)
        self.assertIn(host.memberId, state.members)
        self.assertFalse(state.members[host.memberId].isOnline)
        self.assertEqual(state.active_member_count(), 1)


if __name__ == "__main__":
    unittest.main()
