"""Unit tests for persistent settings.json, session-only globalLyricsOffsetMs, and CLI --sp-dc."""

from __future__ import annotations

import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

from openjam.state import Permissions, RoomState


def _ensure_optional_stubs() -> None:
    """Stub optional runtime packages (spotapi, qrcode, uvicorn) if absent in minimal test envs."""
    if "spotapi" not in sys.modules:
        try:
            __import__("spotapi")
        except ModuleNotFoundError:
            spotapi_mod = types.ModuleType("spotapi")
            for name in ("AsyncClient", "Player", "Public", "SavedSession", "browser_login"):
                setattr(spotapi_mod, name, object)
            cat_mod = types.ModuleType("spotapi.catalogue")
            cat_mod.Catalogue = object  # type: ignore[attr-defined]
            models_mod = types.ModuleType("spotapi.models")
            pb_mod = types.ModuleType("spotapi.models.playback")
            pb_mod.PlaybackTrack = object  # type: ignore[attr-defined]
            sys.modules["spotapi"] = spotapi_mod
            sys.modules["spotapi.catalogue"] = cat_mod
            sys.modules["spotapi.models"] = models_mod
            sys.modules["spotapi.models.playback"] = pb_mod

    for mod_name in ("qrcode", "uvicorn"):
        if mod_name not in sys.modules:
            try:
                __import__(mod_name)
            except ModuleNotFoundError:
                sys.modules[mod_name] = types.ModuleType(mod_name)


class TestSettingsPersistenceAndGlobalDelay(unittest.TestCase):
    def test_settings_persist_permissions_and_room_name_but_exclude_global_delay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bans_file = Path(tmp) / "bans.json"
            settings_file = Path(tmp) / "settings.json"

            # First session: pass explicit room name and tweak permissions + global delay
            s1 = RoomState(
                room_name="Kevin's Lounge",
                bans_path=bans_file,
                settings_path=settings_file,
            )
            self.assertEqual(s1.roomName, "Kevin's Lounge")
            self.assertEqual(s1.permissions.globalLyricsOffsetMs, 0)

            s1.permissions.allowGuestReorder = True
            s1.permissions.allowGuestSkip = "anyone"
            s1.permissions.maxQueuedPerGuest = 12
            s1.permissions.globalLyricsOffsetMs = 600
            s1.save_settings()

            # Verify settings.json on disk omits globalLyricsOffsetMs
            raw = json.loads(settings_file.read_text(encoding="utf-8"))
            self.assertEqual(raw["roomName"], "Kevin's Lounge")
            self.assertTrue(raw["permissions"]["allowGuestReorder"])
            self.assertEqual(raw["permissions"]["allowGuestSkip"], "anyone")
            self.assertEqual(raw["permissions"]["maxQueuedPerGuest"], 12)
            self.assertNotIn("globalLyricsOffsetMs", raw["permissions"])

            # Second session without --name: loads roomName & permissions, resets global delay to 0
            s2 = RoomState(
                room_name=None,
                bans_path=bans_file,
                settings_path=settings_file,
            )
            self.assertEqual(s2.roomName, "Kevin's Lounge")
            self.assertTrue(s2.permissions.allowGuestReorder)
            self.assertEqual(s2.permissions.allowGuestSkip, "anyone")
            self.assertEqual(s2.permissions.maxQueuedPerGuest, 12)
            self.assertEqual(s2.permissions.globalLyricsOffsetMs, 0)

    def test_handoff_preserves_live_global_lyrics_delay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bans_file = Path(tmp) / "bans.json"
            settings_file = Path(tmp) / "settings.json"
            s1 = RoomState(
                room_name="Live Party",
                bans_path=bans_file,
                settings_path=settings_file,
            )
            host, _ = s1.join_guest("Host")
            host.role = "host"
            s1.permissions.globalLyricsOffsetMs = -400
            handoff = s1.init_handoff(host)
            bundle = s1.export_handoff_bundle(handoff.token)
            self.assertIsNotNone(bundle)

            s2 = RoomState.from_handoff_bundle(
                bundle,  # type: ignore[arg-type]
                bans_path=bans_file,
                settings_path=settings_file,
            )
            self.assertEqual(s2.permissions.globalLyricsOffsetMs, -400)
            self.assertEqual(s2.roomName, "Live Party")

    def test_global_lyrics_offset_clamping(self) -> None:
        p = Permissions.from_dict({"globalLyricsOffsetMs": 99999})
        self.assertEqual(p.globalLyricsOffsetMs, 5000)
        p2 = Permissions.from_dict({"globalLyricsOffsetMs": -99999})
        self.assertEqual(p2.globalLyricsOffsetMs, -5000)


class TestCliSpDcAndHostFlags(unittest.TestCase):
    def test_cli_parses_sp_dc_host_and_optional_name(self) -> None:
        _ensure_optional_stubs()
        from openjam.cli import build_parser
        from openjam.spotify import _normalize_sp_dc

        parser = build_parser()
        args = parser.parse_args(
            ["start", "--sp-dc", "AQTestCookie123", "--host", "0.0.0.0", "--port", "9000", "--no-tunnel"]
        )
        self.assertEqual(args.command, "start")
        self.assertEqual(args.sp_dc, "AQTestCookie123")
        self.assertEqual(args.host, "0.0.0.0")
        self.assertEqual(args.port, 9000)
        self.assertTrue(args.no_tunnel)
        self.assertIsNone(args.name)

        t_args = parser.parse_args(
            ["takeover", "--code", "123456", "--handoff", "tok", "--sp-dc", "sp_dc=AQTakeover"]
        )
        self.assertEqual(t_args.sp_dc, "sp_dc=AQTakeover")
        self.assertEqual(t_args.host, "127.0.0.1")

        # Normalization checks
        self.assertEqual(_normalize_sp_dc("AQRawToken"), "AQRawToken")
        self.assertEqual(_normalize_sp_dc("sp_dc=AQPrefixed; sp_key=foo"), "AQPrefixed")
        self.assertEqual(_normalize_sp_dc('  "foo=1; sp_dc=AQHeaderVal; bar=2"  '), "AQHeaderVal")


if __name__ == "__main__":
    unittest.main()
