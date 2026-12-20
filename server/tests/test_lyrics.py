"""Unit tests for the host-side LRC.red / Deezer ISRC / LRCLib lyrics engine."""

from __future__ import annotations

import asyncio
import json

import httpx

from openjam.lyrics import (
    USER_AGENT,
    LyricsService,
    clean_track_title,
    detect_format_and_sync,
    extract_spotify_track_id,
    match_artist_strict,
    match_title_strict,
)

SAMPLE_WORD_TTML = (
    '<tt xmlns="http://www.w3.org/ns/ttml">'
    '<body><div><p begin="00:01.000" end="00:03.000">'
    '<span begin="00:01.000" end="00:01.500">Hello </span>'
    '<span begin="00:01.500" end="00:03.000">world</span>'
    "</p></div></body></tt>"
)

SAMPLE_LINE_LRC = "[00:01.00] Hello world\n[00:04.00] Second line"


def test_clean_track_title_strips_spotify_editions_preserves_variants() -> None:
    assert clean_track_title("Bohemian Rhapsody - Remastered 2011") == "Bohemian Rhapsody"
    assert clean_track_title("Blinding Lights - Radio Edit") == "Blinding Lights"
    assert clean_track_title("Starboy (feat. Daft Punk)") == "Starboy"
    assert clean_track_title("Levitating (Remix)") == "Levitating (Remix)"
    assert clean_track_title("Hotel California (Live)") == "Hotel California (Live)"


def test_strict_artist_and_title_matching() -> None:
    assert match_artist_strict("Lady Gaga & Bruno Mars", "Bruno Mars, Lady Gaga") is True
    assert match_artist_strict("Queen", "Queen Tribute Band") is False
    assert match_artist_strict("Queen", "Karaoke Hits - Queen") is False
    assert match_title_strict("Yellow", "Yellow") is True
    assert match_title_strict("Yellow", "Yellow Submarine") is False
    assert match_title_strict("Bohemian Rhapsody - Remastered 2011", "Bohemian Rhapsody") is True


def test_detect_format_and_sync() -> None:
    assert detect_format_and_sync(SAMPLE_WORD_TTML) == ("ttml", "word")
    assert detect_format_and_sync(SAMPLE_LINE_LRC) == ("lrc", "line")
    assert detect_format_and_sync("Just plain text\nLine two") == ("plain", "none")


def test_lrc_red_search_short_circuits_and_sends_user_agent() -> None:
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((str(request.url), request.headers.get("user-agent", "")))
        if request.url.host == "lrc.red" and request.url.path == "/api/v1":
            return httpx.Response(
                200,
                json={
                    "results": [
                        {
                            "artist_name": "The Weeknd",
                            "track_name": "Blinding Lights",
                            "duration": 200,
                            "timing_type": "word",
                            "isrc": "USUG11904206",
                            "lyricsUrl": "https://lrc.red/s/USUG11904206.ttml",
                        }
                    ]
                },
            )
        if request.url.host == "lrc.red" and request.url.path == "/s/USUG11904206.ttml":
            return httpx.Response(200, text=SAMPLE_WORD_TTML)
        raise AssertionError(f"Unexpected outbound call: {request.url}")

    async def run() -> None:
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        svc = LyricsService(http_client=client)
        try:
            res = await svc.resolve(
                track_uri="spotify:track:0VjIjW4GlUZAMYd2vXMi3b",
                title="Blinding Lights - Radio Edit",
                artist="The Weeknd",
                duration_ms=200_000,
            )
            assert res.status == "ready"
            assert res.format == "ttml"
            assert res.syncType == "word"
            assert res.sourceLabel == "LRC.red"
            assert res.sourceUrl == "https://lrc.red"
            assert res.isrc == "USUG11904206"
            assert len(calls) == 2
            assert all(ua == USER_AGENT for _, ua in calls)
        finally:
            await client.aclose()

    asyncio.run(run())


def test_deezer_duration_guard_rejects_mismatch_and_falls_back_to_lrclib() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.host)
        if request.url.host == "lrc.red" and request.url.path == "/api/v1":
            return httpx.Response(200, json={"results": []})
        if request.url.host == "api.deezer.com":
            # Candidate duration is 90s off from target 210s -> must be rejected by ±7s guard!
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "title": "Test Song",
                            "artist": {"name": "Test Artist"},
                            "duration": 120,
                            "isrc": "USWRONG12345",
                        }
                    ]
                },
            )
        if request.url.host == "unison.betterlyrics.org":
            return httpx.Response(404, json={"success": False, "code": "NOT_FOUND"})
        if request.url.host == "lrclib.net":
            assert request.headers.get("user-agent") == USER_AGENT
            return httpx.Response(
                200,
                json={
                    "trackName": "Test Song",
                    "artistName": "Test Artist",
                    "syncedLyrics": SAMPLE_LINE_LRC,
                },
            )
        raise AssertionError(f"Unexpected call: {request.url}")

    async def run() -> None:
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        svc = LyricsService(http_client=client)
        try:
            res = await svc.resolve(
                track_uri="spotify:track:test123",
                title="Test Song",
                artist="Test Artist",
                duration_ms=210_000,
            )
            assert res.status == "ready"
            assert res.format == "lrc"
            assert res.syncType == "line"
            assert res.sourceLabel == "LRCLib"
            # Verify we never fetched the wrong Deezer ISRC from lrc.red/s/...
            assert calls.count("lrc.red") == 1
        finally:
            await client.aclose()

    asyncio.run(run())


def test_single_flight_coalescing_and_negative_cache() -> None:
    search_hits = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal search_hits
        await asyncio.sleep(0.02)
        if request.url.host == "lrc.red":
            search_hits += 1
            return httpx.Response(200, json={"results": []})
        if request.url.host == "api.deezer.com":
            return httpx.Response(200, json={"data": []})
        return httpx.Response(404, text=json.dumps({"message": "not found"}))

    async def run() -> None:
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        svc = LyricsService(http_client=client)
        try:
            r1, r2, r3 = await asyncio.gather(
                svc.resolve(track_uri="spotify:track:miss", title="Instrumental", artist="Artist", duration_ms=180_000),
                svc.resolve(track_uri="spotify:track:miss", title="Instrumental", artist="Artist", duration_ms=180_000),
                svc.resolve(track_uri="spotify:track:miss", title="Instrumental", artist="Artist", duration_ms=180_000),
            )
            assert r1.status == "not_found"
            assert r2.status == "not_found"
            assert r3.status == "not_found"
            assert search_hits == 1

            # Subsequent call must hit negative cache with zero network requests.
            r4 = await svc.resolve(
                track_uri="spotify:track:miss",
                title="Instrumental",
                artist="Artist",
                duration_ms=180_000,
            )
            assert r4.status == "not_found"
            assert search_hits == 1
        finally:
            await client.aclose()

    asyncio.run(run())


def test_extract_spotify_track_id() -> None:
    assert extract_spotify_track_id("spotify:track:0VjIjW4GlUZAMYd2vXMi3b") == "0VjIjW4GlUZAMYd2vXMi3b"
    assert extract_spotify_track_id("spotify:episode:12345") is None
    assert extract_spotify_track_id(None) is None


def test_unison_upgrades_lrc_red_line_sync_to_word_sync_with_attribution() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(f"{request.url.host}{request.url.path}?{request.url.query.decode()}")
        if request.url.host == "lrc.red" and request.url.path == "/api/v1":
            return httpx.Response(
                200,
                json={
                    "results": [
                        {
                            "artist_name": "Justice",
                            "track_name": "Explorer",
                            "duration": 249,
                            "timing_type": "line",
                            "isrc": "FR8EU2300090",
                            "lyricsUrl": "https://lrc.red/s/FR8EU2300090.ttml",
                        }
                    ]
                },
            )
        if request.url.host == "lrc.red" and request.url.path == "/s/FR8EU2300090.ttml":
            return httpx.Response(
                200,
                text='<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:01.000" end="00:03.000">Hello</p></div></body></tt>',
            )
        if request.url.host == "api.deezer.com":
            return httpx.Response(200, json={"data": []})
        if request.url.host == "unison.betterlyrics.org" and request.url.path == "/lyrics":
            assert request.headers.get("user-agent") == USER_AGENT
            assert request.url.params.get("spotify") == "abc123XYZ"
            return httpx.Response(
                200,
                headers={"ETag": '"unison-v1"'},
                json={
                    "success": True,
                    "data": {
                        "id": 13529,
                        "videoId": "Ugr4KKK_SqY",
                        "song": "Explorer",
                        "artist": "Justice, Connan Mockasin",
                        "isrc": "FR8EU2300090",
                        "lyrics": SAMPLE_WORD_TTML,
                        "format": "ttml",
                        "syncType": "richsync",
                        "confidence": "low",
                        "matchedBy": "linked_video",
                        "submitter": {
                            "displayName": "boidu",
                            "keyId": "deadbeef1234",
                        },
                    },
                },
            )
        raise AssertionError(f"Unexpected outbound call: {request.url}")

    async def run() -> None:
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        svc = LyricsService(http_client=client)
        try:
            res = await svc.resolve(
                track_uri="spotify:track:abc123XYZ",
                title="Explorer",
                artist="Justice, Connan Mockasin",
                duration_ms=249_000,
            )
            assert res.status == "ready"
            assert res.format == "ttml"
            assert res.syncType == "word"
            assert res.sourceLabel == "Unison"
            assert res.sourceUrl == "https://unison.betterlyrics.org/song/Ugr4KKK_SqY"
            assert res.submitterName == "boidu"
            assert res.submitterUrl == "https://unison.betterlyrics.org/curator/deadbeef1234"
            assert res.isrc == "FR8EU2300090"
        finally:
            await client.aclose()

    asyncio.run(run())


def test_unison_503_lookup_pending_retries_once_and_etag_304_reuses_cache() -> None:
    unison_attempts = 0
    saw_if_none_match = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal unison_attempts, saw_if_none_match
        if request.url.host == "lrc.red":
            return httpx.Response(200, json={"results": []})
        if request.url.host == "api.deezer.com":
            return httpx.Response(200, json={"data": []})
        if request.url.host == "unison.betterlyrics.org" and request.url.path == "/lyrics":
            unison_attempts += 1
            if unison_attempts == 1:
                return httpx.Response(
                    503,
                    headers={"Retry-After": "0.1"},
                    json={"success": False, "code": "LOOKUP_PENDING"},
                )
            if request.headers.get("if-none-match") == '"etag-42"':
                saw_if_none_match = True
                return httpx.Response(304)
            return httpx.Response(
                200,
                headers={"ETag": '"etag-42"'},
                json={
                    "success": True,
                    "data": {
                        "videoId": "vid999",
                        "song": "Neon",
                        "artist": "Artist",
                        "lyrics": SAMPLE_WORD_TTML,
                        "format": "ttml",
                        "syncType": "richsync",
                        "submitter": {"displayName": "curator1", "keyId": "k1"},
                    },
                },
            )
        raise AssertionError(f"Unexpected call: {request.url}")

    async def run() -> None:
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        svc = LyricsService(http_client=client)
        try:
            first = await svc.resolve(
                track_uri="spotify:track:retryTrack1",
                title="Neon",
                artist="Artist",
                duration_ms=180_000,
            )
            assert first.status == "ready"
            assert first.syncType == "word"
            assert unison_attempts == 2

            # Clear track-level cache to force a revalidation request carrying If-None-Match.
            svc._cache.clear()
            second = await svc.resolve(
                track_uri="spotify:track:retryTrack1",
                title="Neon",
                artist="Artist",
                duration_ms=180_000,
            )
            assert saw_if_none_match is True
            assert second.status == "ready"
            assert second.data == SAMPLE_WORD_TTML
            assert second.submitterName == "curator1"
        finally:
            await client.aclose()

    asyncio.run(run())
