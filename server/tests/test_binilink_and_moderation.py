"""Unit tests for BiniLink ISRC waterfall and host/co-host kick & permaban moderation."""

from __future__ import annotations

import asyncio
import tempfile
import unittest
from pathlib import Path

import httpx

from openjam.authz import authorize
from openjam.lyrics import LyricsService
from openjam.state import Member, Permissions, RoomState

SAMPLE_WORD_TTML = (
    '<tt xmlns="http://www.w3.org/ns/ttml">'
    '<body><div><p begin="00:01.000" end="00:03.000">'
    '<span begin="00:01.000" end="00:01.500">Hello </span>'
    '<span begin="00:01.500" end="00:03.000">world</span>'
    "</p></div></body></tt>"
)


class TestBiniLinkLyricsWaterfall(unittest.TestCase):
    def test_binilink_isrc_lrc_red_miss_then_unison_isrc_hit(self) -> None:
        calls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(f"{request.url.host}{request.url.path}?{request.url.query.decode()}")
            if request.url.host == "link.binimum.org":
                return httpx.Response(200, json={"isrc": "USRC17607839"})
            if request.url.host == "lrc.red" and request.url.path.startswith("/s/USRC17607839"):
                return httpx.Response(404)
            if request.url.host == "unison.betterlyrics.org" and request.url.path == "/lyrics":
                self.assertEqual(request.url.params.get("isrc"), "USRC17607839")
                return httpx.Response(
                    200,
                    json={
                        "success": True,
                        "data": {
                            "videoId": "vid123",
                            "isrc": "USRC17607839",
                            "lyrics": SAMPLE_WORD_TTML,
                            "format": "ttml",
                            "syncType": "richsync",
                            "submitter": {"displayName": "kevin", "keyId": "abc"},
                        },
                    },
                )
            raise AssertionError(f"Unexpected call: {request.url}")

        async def run() -> None:
            client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            svc = LyricsService(http_client=client)
            try:
                res = await svc.resolve(
                    track_uri="spotify:track:4cOdK2wGLETKBW3PvgPWqT",
                    title="Never Gonna Give You Up",
                    artist="Rick Astley",
                    duration_ms=213_000,
                )
                self.assertEqual(res.status, "ready")
                self.assertEqual(res.syncType, "word")
                self.assertEqual(res.sourceLabel, "Unison")
                self.assertEqual(res.isrc, "USRC17607839")
                self.assertFalse(any("lrc.red/api/v1" in c for c in calls))
            finally:
                await client.aclose()

        asyncio.run(run())

    def test_binilink_503_retries_once_and_caches_isrc(self) -> None:
        bini_attempts = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal bini_attempts
            if request.url.host == "link.binimum.org":
                bini_attempts += 1
                if bini_attempts == 1:
                    return httpx.Response(503, headers={"Retry-After": "0.05"})
                return httpx.Response(200, json={"isrc": "GBUM71029604"})
            if request.url.host == "lrc.red" and request.url.path == "/s/GBUM71029604.ttml":
                return httpx.Response(200, text=SAMPLE_WORD_TTML)
            raise AssertionError(f"Unexpected call: {request.url}")

        async def run() -> None:
            client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            svc = LyricsService(http_client=client)
            try:
                res = await svc.resolve(
                    track_uri="spotify:track:7tFiyTwD0nx5a1eklYtX2J",
                    title="Bohemian Rhapsody",
                    artist="Queen",
                    duration_ms=354_000,
                )
                self.assertEqual(res.status, "ready")
                self.assertEqual(res.sourceLabel, "LRC.red")
                self.assertEqual(bini_attempts, 2)

                # Clear track cache and resolve again: BiniLink ISRC cache should prevent another BiniLink hit
                svc._cache.clear()
                res2 = await svc.resolve(
                    track_uri="spotify:track:7tFiyTwD0nx5a1eklYtX2J",
                    title="Bohemian Rhapsody",
                    artist="Queen",
                    duration_ms=354_000,
                )
                self.assertEqual(res2.status, "ready")
                self.assertEqual(bini_attempts, 2)
            finally:
                await client.aclose()

        asyncio.run(run())


class TestModerationAndBans(unittest.TestCase):
    def test_kick_allows_rejoin_while_permaban_persists_and_blocks_device_only_by_default(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bans_file = Path(tmp) / "bans.json"
            state = RoomState("Test Room", bans_path=bans_file)

            guest1, _ = state.join_guest("Alice", device_id="dev-alice", client_ip="10.0.0.5")
            kicked, votes_changed = state.kick_member(guest1.memberId)
            self.assertFalse(votes_changed)
            self.assertIsNotNone(kicked)
            self.assertNotIn(guest1.memberId, state.members)
            self.assertIsNone(state.find_active_ban(device_id="dev-alice", client_ip="10.0.0.5"))

            # Alice rejoins, then gets permabanned (deviceId only, ban_ip=False)
            guest2, _ = state.join_guest("Alice", device_id="dev-alice", client_ip="10.0.0.5")
            record, votes_changed = state.permaban_member(
                guest2.memberId,
                reason="Spamming the queue",
                banned_by="Host",
                ban_ip=False,
            )
            self.assertFalse(votes_changed)
            self.assertIsNotNone(record)
            self.assertEqual(record.reason, "Spamming the queue")
            self.assertFalse(record.banIp)

            # Public dict never leaks raw IP or deviceId
            pub = record.to_dict()
            self.assertNotIn("deviceId", pub)
            self.assertNotIn("clientIp", pub)
            self.assertEqual(pub["displayName"], "Alice")

            # Same deviceId from a different IP is blocked
            self.assertIsNotNone(state.find_active_ban(device_id="dev-alice", client_ip="192.168.1.99"))
            # Different deviceId on same Wi-Fi IP is NOT blocked when ban_ip=False
            self.assertIsNone(state.find_active_ban(device_id="dev-bob", client_ip="10.0.0.5"))

            # Persists across RoomState restart
            reloaded = RoomState("Test Room", bans_path=bans_file)
            self.assertEqual(len(reloaded.bans_list()), 1)
            found = reloaded.find_active_ban(device_id="dev-alice", client_ip="1.2.3.4")
            self.assertIsNotNone(found)
            self.assertEqual(found.reason, "Spamming the queue")

            # Deleting the ban removes it from memory and disk
            self.assertTrue(reloaded.delete_ban(record.banId))
            self.assertEqual(len(reloaded.bans_list()), 0)
            self.assertIsNone(reloaded.find_active_ban(device_id="dev-alice", client_ip="10.0.0.5"))

            reloaded_again = RoomState("Test Room", bans_path=bans_file)
            self.assertEqual(len(reloaded_again.bans_list()), 0)

    def test_permaban_with_ip_blocks_shared_ip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bans_file = Path(tmp) / "bans.json"
            state = RoomState("Test Room", bans_path=bans_file)

            guest, _ = state.join_guest("Troll", device_id="dev-troll", client_ip="203.0.113.7")
            record, votes_changed = state.permaban_member(
                guest.memberId,
                reason="",
                banned_by="Co-host",
                ban_ip=True,
            )
            self.assertFalse(votes_changed)
            self.assertIsNotNone(record)
            self.assertTrue(record.banIp)
            # Even with a brand new deviceId, same IP is blocked
            self.assertIsNotNone(state.find_active_ban(device_id="dev-new", client_ip="203.0.113.7"))

    def test_authz_allows_host_and_cohost_for_bans_and_unban(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = RoomState("Authz Room", bans_path=Path(tmp) / "bans.json")
            host = Member(memberId="h1", displayName="Host", avatarColor="#fff", role="host")
            cohost = Member(memberId="c1", displayName="Co-host", avatarColor="#fff", role="cohost")
            guest = Member(memberId="g1", displayName="Guest", avatarColor="#fff", role="guest")
            target = Member(memberId="g2", displayName="Target", avatarColor="#fff", role="guest")

            for action in ("member:kick", "member:ban", "member:unban", "bans:read"):
                self.assertTrue(authorize(state, host, action, target_member=target).allowed)
                self.assertTrue(authorize(state, cohost, action, target_member=target).allowed)
                self.assertFalse(authorize(state, guest, action, target_member=target).allowed)


if __name__ == "__main__":
    unittest.main()
