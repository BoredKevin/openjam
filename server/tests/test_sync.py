"""Unit tests for authoritative playback clock projection and multi-resync behavior."""

from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from openjam.state import NowPlaying, RoomState


class TestPlaybackSync(unittest.TestCase):
    def test_touch_advances_position_instead_of_rewinding(self) -> None:
        np = NowPlaying(
            trackUri="spotify:track:abc",
            durationMs=200_000,
            positionMs=10_000,
            isPlaying=True,
            updatedAt=1_000_000,
        )
        np.touch(now_ms=1_005_500)
        self.assertEqual(np.positionMs, 15_500)
        self.assertEqual(np.updatedAt, 1_005_500)

    def test_touch_when_paused_keeps_position_frozen(self) -> None:
        np = NowPlaying(
            trackUri="spotify:track:abc",
            durationMs=200_000,
            positionMs=42_000,
            isPlaying=False,
            updatedAt=1_000_000,
        )
        np.touch(now_ms=1_010_000)
        self.assertEqual(np.positionMs, 42_000)
        self.assertEqual(np.updatedAt, 1_010_000)

    def test_to_dict_projects_live_position_and_clamps_to_duration(self) -> None:
        np = NowPlaying(
            trackUri="spotify:track:abc",
            durationMs=180_000,
            positionMs=175_000,
            isPlaying=True,
            updatedAt=2_000_000,
        )
        projected = np.to_dict(now_ms=2_003_200)
        self.assertEqual(projected["positionMs"], 178_200)
        self.assertEqual(projected["updatedAt"], 2_003_200)
        self.assertEqual(projected["serverTimeMs"], 2_003_200)

        clamped = np.to_dict(now_ms=2_020_000)
        self.assertEqual(clamped["positionMs"], 180_000)
        self.assertEqual(clamped["updatedAt"], 2_020_000)

    def test_snapshot_includes_aligned_server_time_and_live_position(self) -> None:
        state = RoomState(room_name="Sync Room")
        state.nowPlaying = NowPlaying(
            trackUri="spotify:track:xyz",
            durationMs=240_000,
            positionMs=30_000,
            isPlaying=True,
            updatedAt=1_700_000_000_000,
        )
        snap = state.snapshot()
        self.assertIn("serverTimeMs", snap)
        self.assertEqual(snap["nowPlaying"]["updatedAt"], snap["serverTimeMs"])
        self.assertEqual(snap["nowPlaying"]["serverTimeMs"], snap["serverTimeMs"])
        self.assertEqual(snap["nowPlaying"]["positionMs"], 240_000)

    def test_spotify_service_drift_threshold_and_refresh_throttle(self) -> None:
        # Stub spotapi so we can import SpotifyService in environments without spotapi installed.
        if "spotapi" not in sys.modules:
            spotapi_mod = types.ModuleType("spotapi")
            for name in ("AsyncClient", "Player", "Public", "SavedSession", "browser_login"):
                setattr(spotapi_mod, name, object)
            cat_mod = types.ModuleType("spotapi.catalogue")
            setattr(cat_mod, "Catalogue", object)
            models_mod = types.ModuleType("spotapi.models")
            playback_mod = types.ModuleType("spotapi.models.playback")
            setattr(playback_mod, "PlaybackTrack", object)
            sys.modules["spotapi"] = spotapi_mod
            sys.modules["spotapi.catalogue"] = cat_mod
            sys.modules["spotapi.models"] = models_mod
            sys.modules["spotapi.models.playback"] = playback_mod

        from openjam.spotify import DRIFT_BROADCAST_THRESHOLD_MS, SpotifyService

        self.assertLessEqual(DRIFT_BROADCAST_THRESHOLD_MS, 500)
        svc = SpotifyService(RoomState())
        # No player connected -> request_http_refresh is a safe no-op
        self.assertFalse(svc.request_http_refresh())

        # With a dummy player -> triggers once, then respects min_gap_sec
        svc.player = object()  # type: ignore[assignment]
        self.assertTrue(svc.request_http_refresh(min_gap_sec=1.0))
        self.assertTrue(svc._force_http_refresh)
        svc._last_refresh_at = 10**12  # simulate just-refreshed
        self.assertFalse(svc.request_http_refresh(min_gap_sec=1.0))


if __name__ == "__main__":
    unittest.main()
