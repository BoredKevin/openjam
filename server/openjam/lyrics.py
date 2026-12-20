"""Host-side lyrics resolution engine powered by BiniLink ISRC bridge, LRC.red, Unison, and LRCLib.

Runs exclusively on the OpenJam host machine so lyrics are fetched at most once
per track, cached in a bounded LRU cache (including negative caching), and
broadcast to all connected clients over WS/SSE.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urljoin, urlparse

import httpx

from . import __version__

logger = logging.getLogger("openjam.lyrics")

LyricsFormat = Literal["ttml", "lrc", "plain"]
LyricsSyncType = Literal["word", "line", "none"]
LyricsStatus = Literal["idle", "loading", "ready", "not_found", "error"]

USER_AGENT = f"OpenJam/{__version__} (+https://github.com/BoredKevin/openjam)"
BINILINK_BASE_URL = os.environ.get("OPENJAM_BINILINK_BASE_URL", "https://link.binimum.org").rstrip("/")
BINILINK_RETRY_DEFAULT_SEC = 1.0
BINILINK_RETRY_MAX_SEC = 2.0
LRC_RED_BASE = "https://lrc.red"
LRC_RED_SEARCH_URL = "https://lrc.red/api/v1"
UNISON_BASE = "https://unison.betterlyrics.org"
UNISON_LYRICS_URL = f"{UNISON_BASE}/lyrics"
LRCLIB_GET_URL = "https://lrclib.net/api/get"

DEFAULT_CACHE_MAX_ENTRIES = 100
DEFAULT_NOT_FOUND_TTL_SEC = 900.0  # 15 minutes
DEFAULT_ERROR_TTL_SEC = 30.0  # 30 seconds
DEFAULT_REQUEST_TIMEOUT_SEC = 4.0
DURATION_TOLERANCE_SEC = 7.0
UNISON_RETRY_DEFAULT_SEC = 1.0
UNISON_RETRY_MAX_SEC = 2.0

# Parenthetical/bracketed featured artists: (feat. ...), [ft. ...], (with ...)
_FEAT_WITH_RE = re.compile(
    r"\s*[\(\[](?:feat\.?|ft\.?|featuring|with)\s+([^\)\]]+)[\)\]]",
    re.IGNORECASE,
)

# Upload / platform noise tags in brackets or parentheses
_NOISE_TAGS_RE = re.compile(
    r"\s*[\(\[](?:(?:official\s+)?(?:music\s+video|lyric\s+video|video|audio|visualizer)"
    r"|official|lyrics?|4k|hd|explicit|clean)[\)\]]",
    re.IGNORECASE,
)

# Spotify hyphenated edition suffixes that hurt search accuracy (preserves Remix/Live/Acoustic/Demo!)
_SPOTIFY_HYPHEN_EDITION_RE = re.compile(
    r"\s+-\s+(?:"
    r"(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?"
    r"|radio\s+edit"
    r"|single\s+version"
    r"|album\s+version"
    r"|original\s+(?:mix|version)"
    r"|mono|stereo"
    r"|bonus\s+track"
    r"|deluxe(?:\s+edition)?"
    r"|explicit|clean"
    r"|from\s+[\"'].+[\"']"
    r")$",
    re.IGNORECASE,
)

# Parenthetical edition tags to strip for clean query/matching while keeping Remix/Live/Acoustic
_PAREN_EDITION_RE = re.compile(
    r"\s*[\(\[](?:"
    r"(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?"
    r"|radio\s+edit"
    r"|single\s+version"
    r"|album\s+version"
    r"|bonus\s+track"
    r"|deluxe(?:\s+edition)?"
    r")[\)\]]",
    re.IGNORECASE,
)

_ALL_PARENS_RE = re.compile(r"\s*[\(\[][^\)\]]+[\)\]]")
_NON_ALNUM_RE = re.compile(r"[^\w\s]", re.UNICODE)
_WHITESPACE_RE = re.compile(r"\s+")
_ARTIST_SPLIT_RE = re.compile(
    r"[,/&+]|\b(?:and|feat\.?|ft\.?|featuring|with|vs\.?)\b",
    re.IGNORECASE,
)
_TRIBUTE_RE = re.compile(
    r"\b(?:tribute|karaoke|cover|soundtrack|orchestral|in the style of)\b",
    re.IGNORECASE,
)
_LRC_LINE_RE = re.compile(r"\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]")
_LRC_WORD_RE = re.compile(r"<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>")
_TTML_SPAN_BEGIN_RE = re.compile(r"<span\b[^>]*\bbegin=", re.IGNORECASE)
_SPOTIFY_TRACK_ID_RE = re.compile(r"^spotify:track:([A-Za-z0-9]+)$")
_ISRC_RE = re.compile(r"^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$")


@dataclass
class LyricsResult:
    """Resolved lyrics payload ready for room state and client broadcast."""

    trackUri: str | None
    status: LyricsStatus
    data: str | None = None
    format: LyricsFormat | None = None
    syncType: LyricsSyncType = "none"
    sourceLabel: str | None = None
    sourceUrl: str | None = None
    submitterName: str | None = None
    submitterUrl: str | None = None
    isrc: str | None = None
    updatedAt: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "trackUri": self.trackUri,
            "status": self.status,
            "data": self.data,
            "format": self.format,
            "syncType": self.syncType,
            "sourceLabel": self.sourceLabel,
            "sourceUrl": self.sourceUrl,
            "submitterName": self.submitterName,
            "submitterUrl": self.submitterUrl,
            "isrc": self.isrc,
            "updatedAt": self.updatedAt or int(time.time() * 1000),
        }


@dataclass
class _CacheEntry:
    result: LyricsResult
    expires_at: float | None  # None means no TTL expiration (evicted only by LRU)


def clean_track_title(title: str) -> str:
    """Clean Spotify edition suffixes and platform noise while preserving Remix/Live/Acoustic."""
    if not title:
        return ""
    cleaned = _FEAT_WITH_RE.sub("", title)
    cleaned = _NOISE_TAGS_RE.sub("", cleaned)
    cleaned = _PAREN_EDITION_RE.sub("", cleaned)
    cleaned = _SPOTIFY_HYPHEN_EDITION_RE.sub("", cleaned)
    return _WHITESPACE_RE.sub(" ", cleaned).strip()


def extract_featured_artists(title: str) -> list[str]:
    """Extract featured artist names from parenthetical feat/with clauses."""
    if not title:
        return []
    artists: list[str] = []
    for match in _FEAT_WITH_RE.finditer(title):
        group = match.group(1)
        if not group:
            continue
        for part in re.split(r"[,/&+]|\band\b", group, flags=re.IGNORECASE):
            cleaned = part.strip()
            if cleaned:
                artists.append(cleaned)
    return artists


def normalize_to_comma_separated(artist: str) -> str:
    """Normalize multi-artist separators into comma-separated names."""
    if not artist:
        return ""
    s = re.sub(r"\s+&\s+", ", ", artist)
    s = re.sub(r"\s*\+\s*", ", ", s)
    s = re.sub(r"\s+/\s+", ", ", s)
    s = re.sub(r"\s+(?:feat\.?|ft\.?|featuring|vs\.?)\s+", ", ", s, flags=re.IGNORECASE)
    s = re.sub(r"\s+and\s+", ", ", s, flags=re.IGNORECASE)
    parts = [p.strip() for p in s.split(",") if p.strip()]
    return ", ".join(parts)


def get_primary_artist(artist: str) -> str:
    """Return the first/primary artist name."""
    if not artist:
        return ""
    comma = normalize_to_comma_separated(artist)
    return comma.split(",")[0].strip() if comma else artist.strip()


def split_artists(artist: str) -> list[str]:
    """Split an artist credit string into distinct artist names."""
    if not artist:
        return []
    return [part.strip() for part in _ARTIST_SPLIT_RE.split(artist) if part.strip()]


def get_artist_variations(artist: str) -> list[str]:
    """Return prioritized artist query strings: comma-normalized, raw, primary."""
    comma = normalize_to_comma_separated(artist)
    raw = artist.strip()
    primary = get_primary_artist(artist)
    variations: list[str] = []
    for candidate in (comma, raw, primary):
        if candidate and candidate not in variations:
            variations.append(candidate)
    return variations


def normalize_simple(text: str) -> str:
    """Lowercase and strip punctuation/underscores for token-safe comparison."""
    if not text:
        return ""
    # Replace punctuation and underscores with spaces while keeping Unicode letters/numbers.
    cleaned = _NON_ALNUM_RE.sub(" ", text.lower()).replace("_", " ")
    return _WHITESPACE_RE.sub(" ", cleaned).strip()


def match_artist_strict(query: str, candidate: str) -> bool:
    """Match query and candidate artist with entity boundaries and tribute rejection."""
    if not query or not candidate:
        return False
    q_norm = normalize_simple(query)
    c_norm = normalize_simple(candidate)
    if not q_norm or not c_norm:
        return False

    if not _TRIBUTE_RE.search(q_norm) and _TRIBUTE_RE.search(c_norm):
        return False

    if q_norm == c_norm:
        return True

    q_list = [normalize_simple(a) for a in split_artists(query)]
    q_list = [a for a in q_list if a]
    c_list = [normalize_simple(a) for a in split_artists(candidate)]
    c_list = [a for a in c_list if a]

    if any(c == q_norm for c in c_list):
        return True
    if any(q == c_norm for q in q_list):
        return True
    if q_list and c_list and q_list[0] == c_list[0]:
        return True
    if len(q_list) > 1 and len(c_list) > 1 and all(q in c_list for q in q_list):
        return True

    return False


def clean_title_for_match(title: str) -> str:
    """Clean a title for matching by stripping edition suffixes, parens, and punctuation."""
    if not title:
        return ""
    stripped = _SPOTIFY_HYPHEN_EDITION_RE.sub("", title)
    stripped = _ALL_PARENS_RE.sub("", stripped)
    return normalize_simple(stripped)


def match_title_strict(query: str, candidate: str) -> bool:
    """Match query title and candidate title with strict single-word and 75% multi-word overlap."""
    if not query or not candidate:
        return False
    q_clean = clean_title_for_match(query)
    c_clean = clean_title_for_match(candidate)
    if not q_clean or not c_clean:
        return False
    if q_clean == c_clean:
        return True

    q_tokens = q_clean.split()
    c_tokens = c_clean.split()
    if not q_tokens or not c_tokens:
        return False

    if len(q_tokens) == 1:
        return len(c_tokens) == 1 and c_tokens[0] == q_tokens[0]

    c_set = set(c_tokens)
    common = sum(1 for tok in q_tokens if tok in c_set)
    return (common / len(q_tokens)) >= 0.75


def detect_format_and_sync(
    raw_lyrics: str,
    hint_sync: str | None = None,
) -> tuple[LyricsFormat, LyricsSyncType]:
    """Detect lyrics format (ttml/lrc/plain) and synchronization granularity (word/line/none)."""
    trimmed = raw_lyrics.strip()
    lower = trimmed.lower()
    if "<tt" in lower or "<p " in lower or "<p>" in lower:
        fmt: LyricsFormat = "ttml"
        if hint_sync == "word" or _TTML_SPAN_BEGIN_RE.search(trimmed):
            return fmt, "word"
        return fmt, "line"

    if _LRC_LINE_RE.search(trimmed):
        fmt = "lrc"
        if hint_sync == "word" or _LRC_WORD_RE.search(trimmed):
            return fmt, "word"
        return fmt, "line"

    return "plain", "none"


def _validate_lrc_red_url(raw_url: str | None) -> str | None:
    """Allow only https://lrc.red/... URLs (or safe relative paths on lrc.red)."""
    if not raw_url:
        return None
    text = raw_url.strip()
    if not text:
        return None
    if text.startswith("/"):
        return urljoin(LRC_RED_BASE, text)
    parsed = urlparse(text)
    if parsed.scheme == "https" and parsed.netloc.lower() == "lrc.red":
        return text
    return None


def _validate_unison_url(raw_url: str | None) -> str | None:
    """Allow only https://unison.betterlyrics.org/... URLs (or safe relative paths)."""
    if not raw_url:
        return None
    text = raw_url.strip()
    if not text:
        return None
    if text.startswith("/"):
        return urljoin(UNISON_BASE, text)
    parsed = urlparse(text)
    if parsed.scheme == "https" and parsed.netloc.lower() == "unison.betterlyrics.org":
        return text
    return None


def extract_spotify_track_id(track_uri: str | None) -> str | None:
    """Extract the bare Spotify track ID from a spotify:track:<id> URI."""
    if not track_uri:
        return None
    match = _SPOTIFY_TRACK_ID_RE.match(track_uri.strip())
    return match.group(1) if match else None


def _map_unison_sync_type(
    raw_sync: str | None,
    raw_lyrics: str,
) -> tuple[LyricsFormat, LyricsSyncType]:
    """Map Unison syncType (richsync/linesync/plain) into OpenJam's format & syncType."""
    normalized = (raw_sync or "").strip().lower()
    hint: str | None = None
    if normalized == "richsync":
        hint = "word"
    elif normalized == "linesync":
        hint = "line"
    return detect_format_and_sync(raw_lyrics, hint)


def _duration_matches(candidate_sec: float | int | None, target_sec: float | None) -> bool:
    if not target_sec or target_sec <= 0:
        return True
    if candidate_sec is None or candidate_sec <= 0:
        return False
    return abs(float(candidate_sec) - float(target_sec)) <= DURATION_TOLERANCE_SEC


class LyricsService:
    """Host-side lyrics resolver with BiniLink ISRC -> LRC.red -> Unison -> LRCLib waterfall and LRU cache."""

    def __init__(
        self,
        *,
        http_client: httpx.AsyncClient | None = None,
        max_cache_entries: int = DEFAULT_CACHE_MAX_ENTRIES,
        not_found_ttl_sec: float = DEFAULT_NOT_FOUND_TTL_SEC,
        error_ttl_sec: float = DEFAULT_ERROR_TTL_SEC,
        timeout_sec: float = DEFAULT_REQUEST_TIMEOUT_SEC,
        binilink_base_url: str | None = None,
        binilink_token: str | None = None,
    ) -> None:
        self._owns_client = http_client is None
        self._client = http_client or httpx.AsyncClient(
            timeout=timeout_sec,
            follow_redirects=True,
            headers={"User-Agent": USER_AGENT},
        )
        self._max_cache_entries = max(1, max_cache_entries)
        self._not_found_ttl_sec = not_found_ttl_sec
        self._error_ttl_sec = error_ttl_sec
        self._binilink_base_url = (binilink_base_url or BINILINK_BASE_URL).rstrip("/")
        self._binilink_token = (
            binilink_token
            if binilink_token is not None
            else os.environ.get("OPENJAM_BINILINK_TOKEN", "").strip() or None
        )
        self._cache: OrderedDict[str, _CacheEntry] = OrderedDict()
        self._binilink_isrcs: OrderedDict[str, str | None] = OrderedDict()
        self._unison_etags: OrderedDict[str, tuple[str, LyricsResult]] = OrderedDict()
        self._inflight: dict[str, asyncio.Task[LyricsResult]] = {}

    async def close(self) -> None:
        """Cancel any in-flight lookups and close the owned HTTP client."""
        for task in list(self._inflight.values()):
            task.cancel()
        self._inflight.clear()
        if self._owns_client:
            await self._client.aclose()

    def _cache_key(self, track_uri: str | None, title: str, artist: str) -> str:
        if track_uri:
            return track_uri
        return f"meta:{normalize_simple(artist)}|{normalize_simple(title)}"

    def get_cached(
        self,
        track_uri: str | None,
        title: str = "",
        artist: str = "",
    ) -> LyricsResult | None:
        """Return a fresh cached result if present, else None."""
        key = self._cache_key(track_uri, title, artist)
        entry = self._cache.get(key)
        if entry is None:
            return None
        if entry.expires_at is not None and time.monotonic() >= entry.expires_at:
            self._cache.pop(key, None)
            return None
        self._cache.move_to_end(key)
        return entry.result

    def _put_cache(self, key: str, result: LyricsResult) -> None:
        expires_at: float | None = None
        if result.status == "not_found":
            expires_at = time.monotonic() + self._not_found_ttl_sec
        elif result.status == "error":
            expires_at = time.monotonic() + self._error_ttl_sec

        self._cache[key] = _CacheEntry(result=result, expires_at=expires_at)
        self._cache.move_to_end(key)
        while len(self._cache) > self._max_cache_entries:
            self._cache.popitem(last=False)

    async def resolve(
        self,
        *,
        track_uri: str | None,
        title: str,
        artist: str,
        duration_ms: int = 0,
    ) -> LyricsResult:
        """Resolve lyrics for a track with single-flight coalescing and LRU caching."""
        clean_title = (title or "").strip()
        clean_artist = (artist or "").strip()
        if not clean_title or not clean_artist:
            return LyricsResult(
                trackUri=track_uri,
                status="not_found",
                updatedAt=int(time.time() * 1000),
            )

        cached = self.get_cached(track_uri, clean_title, clean_artist)
        if cached is not None:
            return cached

        key = self._cache_key(track_uri, clean_title, clean_artist)
        existing_task = self._inflight.get(key)
        if existing_task is not None:
            return await asyncio.shield(existing_task)

        duration_sec = duration_ms / 1000.0 if duration_ms > 0 else None
        task = asyncio.create_task(
            self._resolve_waterfall(track_uri, clean_title, clean_artist, duration_sec)
        )
        self._inflight[key] = task
        try:
            result = await task
            self._put_cache(key, result)
            return result
        finally:
            if self._inflight.get(key) is task:
                self._inflight.pop(key, None)

    def prefetch(
        self,
        *,
        track_uri: str | None,
        title: str,
        artist: str,
        duration_ms: int = 0,
    ) -> None:
        """Warm the LRU cache for an upcoming track without blocking callers."""
        if not title or not artist:
            return
        if self.get_cached(track_uri, title, artist) is not None:
            return
        key = self._cache_key(track_uri, title, artist)
        if key in self._inflight:
            return

        async def _run() -> None:
            try:
                await self.resolve(
                    track_uri=track_uri,
                    title=title,
                    artist=artist,
                    duration_ms=duration_ms,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("Lyrics prefetch failed for %s: %s", track_uri or title, exc)

        asyncio.create_task(_run())

    async def _resolve_waterfall(
        self,
        track_uri: str | None,
        title: str,
        artist: str,
        duration_sec: float | None,
    ) -> LyricsResult:
        """Execute host lyrics waterfall:
        1) BiniLink Spotify ID -> ISRC
        2) Direct ISRC lookup on LRC.red, then Unison
        3) Metadata fallback on LRC.red search -> Unison -> LRCLib
        """
        best_line: LyricsResult | None = None
        best_plain: LyricsResult | None = None
        tried_isrcs: set[str] = set()
        had_network_error = False

        # Step 1: BiniLink Spotify Track ID -> Verified ISRC
        binilink_isrc, binilink_err = await self._fetch_binilink_isrc(track_uri)
        had_network_error = had_network_error or binilink_err

        # Step 2: Direct ISRC lookups — LRC.red first, then Unison
        if binilink_isrc:
            tried_isrcs.add(binilink_isrc)
            lrc_direct, lrc_direct_err = await self._fetch_lrc_red_by_isrc(
                track_uri, binilink_isrc
            )
            had_network_error = had_network_error or lrc_direct_err
            if lrc_direct is not None:
                if lrc_direct.syncType == "word":
                    return lrc_direct
                if lrc_direct.syncType == "line":
                    best_line = lrc_direct
                elif best_plain is None:
                    best_plain = lrc_direct

            unison_direct, unison_direct_err = await self._fetch_unison(
                track_uri,
                title,
                artist,
                duration_sec,
                isrc=binilink_isrc,
                include_spotify=False,
                include_meta=False,
            )
            had_network_error = had_network_error or unison_direct_err
            if unison_direct is not None:
                if unison_direct.syncType == "word":
                    return unison_direct
                if unison_direct.syncType == "line" and best_line is None:
                    best_line = unison_direct
                elif best_plain is None:
                    best_plain = unison_direct

        # Step 3: Metadata fallback when BiniLink missed or ISRC did not yield word-sync
        search_res, search_isrc, search_err = await self._fetch_lrc_red_search(
            track_uri, title, artist, duration_sec
        )
        had_network_error = had_network_error or search_err
        if search_res is not None:
            if search_res.syncType == "word":
                return search_res
            if search_res.syncType == "line" and best_line is None:
                best_line = search_res
            elif best_plain is None:
                best_plain = search_res

        fallback_isrc = search_isrc if (search_isrc and search_isrc not in tried_isrcs) else None
        unison_fallback, unison_fb_err = await self._fetch_unison(
            track_uri,
            title,
            artist,
            duration_sec,
            isrc=fallback_isrc,
            include_spotify=True,
            include_meta=True,
        )
        had_network_error = had_network_error or unison_fb_err
        if unison_fallback is not None:
            if unison_fallback.syncType == "word":
                return unison_fallback
            if unison_fallback.syncType == "line" and best_line is None:
                best_line = unison_fallback
            elif best_plain is None:
                best_plain = unison_fallback

        # If LRC.red or Unison already gave us line-synced lyrics, stop here without calling LRCLib.
        if best_line is not None:
            return best_line

        # Step 4: LRCLib Fallback
        step4, step4_err = await self._fetch_lrclib(track_uri, title, artist, duration_sec)
        had_network_error = had_network_error or step4_err
        if step4 is not None:
            if step4.syncType in ("word", "line"):
                return step4
            if best_plain is None:
                best_plain = step4

        if best_plain is not None:
            return best_plain

        return LyricsResult(
            trackUri=track_uri,
            status="error" if had_network_error else "not_found",
            updatedAt=int(time.time() * 1000),
        )

    async def _fetch_lrc_red_search(
        self,
        track_uri: str | None,
        title: str,
        artist: str,
        duration_sec: float | None,
    ) -> tuple[LyricsResult | None, str | None, bool]:
        clean_song = clean_track_title(title)
        primary = get_primary_artist(artist)
        if not clean_song or not primary:
            return None, None, False

        base_query_track = _ALL_PARENS_RE.sub("", clean_song).strip() or clean_song
        try:
            res = await self._client.get(
                LRC_RED_SEARCH_URL,
                params={"track": base_query_track, "artist": primary},
                headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
            )
        except Exception as exc:
            logger.debug("[LRC.red Search] Network error for %r: %s", title, exc)
            return None, None, True

        if res.status_code != 200:
            logger.debug("[LRC.red Search] HTTP %d for %r", res.status_code, title)
            return None, None, res.status_code >= 500 or res.status_code == 429

        try:
            payload = res.json()
        except Exception:
            return None, None, False

        results = payload.get("results") if isinstance(payload, dict) else None
        if not isinstance(results, list) or not results:
            return None, None, False

        valid = [
            r
            for r in results
            if isinstance(r, dict)
            and (
                match_artist_strict(artist, str(r.get("artist_name") or ""))
                or match_artist_strict(primary, str(r.get("artist_name") or ""))
            )
            and match_title_strict(clean_song, str(r.get("track_name") or ""))
        ]
        if not valid:
            return None, None, False

        # Prefer word-synced within ±7s, then word-synced, then line-synced within ±7s, then first valid.
        def _rank(item: dict[str, Any]) -> tuple[int, int]:
            is_word = 1 if item.get("timing_type") == "word" else 0
            dur_ok = 1 if _duration_matches(item.get("duration"), duration_sec) else 0
            return (is_word, dur_ok)

        best = max(valid, key=_rank)
        isrc = str(best.get("isrc") or best.get("id") or "").strip().upper() or None
        raw_lyrics_url = best.get("lyricsUrl")
        lyrics_url = _validate_lrc_red_url(
            str(raw_lyrics_url) if raw_lyrics_url else (f"{LRC_RED_BASE}/s/{isrc}.ttml" if isrc else None)
        )
        if not lyrics_url:
            return None, isrc, False

        try:
            ttml_res = await self._client.get(
                lyrics_url,
                headers={"User-Agent": USER_AGENT, "Accept": "application/xml, text/plain, */*"},
            )
        except Exception as exc:
            logger.debug("[LRC.red Search] TTML fetch error (%s): %s", lyrics_url, exc)
            return None, isrc, True

        if ttml_res.status_code != 200:
            return None, isrc, ttml_res.status_code >= 500 or ttml_res.status_code == 429

        ttml = ttml_res.text.strip()
        if not ttml or "<p" not in ttml.lower():
            return None, isrc, False

        fmt, sync_type = detect_format_and_sync(ttml, str(best.get("timing_type") or ""))
        logger.debug(
            "[LRC.red Search] Hit for %r by %r (sync=%s, isrc=%s)",
            title,
            artist,
            sync_type,
            isrc,
        )
        return (
            LyricsResult(
                trackUri=track_uri,
                status="ready",
                data=ttml,
                format=fmt,
                syncType=sync_type,
                sourceLabel="LRC.red",
                sourceUrl=LRC_RED_BASE,
                isrc=isrc,
                updatedAt=int(time.time() * 1000),
            ),
            isrc,
            False,
        )

    def _put_binilink_isrc(self, spotify_id: str, isrc: str | None) -> None:
        self._binilink_isrcs[spotify_id] = isrc
        self._binilink_isrcs.move_to_end(spotify_id)
        while len(self._binilink_isrcs) > self._max_cache_entries * 2:
            self._binilink_isrcs.popitem(last=False)

    async def _fetch_binilink_isrc(
        self,
        track_uri: str | None,
    ) -> tuple[str | None, bool]:
        """Resolve a Spotify track ID directly to a verified ISRC via BiniLink."""
        spotify_id = extract_spotify_track_id(track_uri)
        if not spotify_id or len(spotify_id) != 22:
            return None, False

        if spotify_id in self._binilink_isrcs:
            self._binilink_isrcs.move_to_end(spotify_id)
            return self._binilink_isrcs[spotify_id], False

        url = f"{self._binilink_base_url}/api/v1/resolve/spotify/{spotify_id}"
        headers: dict[str, str] = {
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        }
        if self._binilink_token:
            headers["Authorization"] = f"Bearer {self._binilink_token}"

        res: httpx.Response | None = None
        for attempt_idx in range(2):
            try:
                res = await self._client.get(url, headers=headers)
            except Exception as exc:
                logger.debug("[BiniLink] Network error for %s: %s", spotify_id, exc)
                return None, True

            if res.status_code == 503 and attempt_idx == 0:
                retry_after = BINILINK_RETRY_DEFAULT_SEC
                raw_retry = res.headers.get("retry-after")
                if raw_retry:
                    try:
                        retry_after = float(raw_retry)
                    except ValueError:
                        retry_after = BINILINK_RETRY_DEFAULT_SEC
                retry_after = max(0.1, min(BINILINK_RETRY_MAX_SEC, retry_after))
                logger.debug(
                    "[BiniLink] 503 for %s; retrying in %.2fs",
                    spotify_id,
                    retry_after,
                )
                await asyncio.sleep(retry_after)
                continue
            break

        if res is None:
            return None, True

        if res.status_code in (400, 404, 422):
            self._put_binilink_isrc(spotify_id, None)
            return None, False

        if res.status_code != 200:
            return None, res.status_code >= 500 or res.status_code == 429

        try:
            payload = res.json()
        except Exception:
            return None, False

        raw_isrc = str((payload or {}).get("isrc") or "").strip().upper()
        if raw_isrc and _ISRC_RE.match(raw_isrc):
            self._put_binilink_isrc(spotify_id, raw_isrc)
            logger.debug("[BiniLink] Resolved %s -> ISRC %s", spotify_id, raw_isrc)
            return raw_isrc, False

        self._put_binilink_isrc(spotify_id, None)
        return None, False

    async def _fetch_lrc_red_by_isrc(
        self,
        track_uri: str | None,
        isrc: str,
    ) -> tuple[LyricsResult | None, bool]:
        if not isrc:
            return None, False
        url = f"{LRC_RED_BASE}/s/{isrc}.ttml"
        try:
            res = await self._client.get(
                url,
                headers={"User-Agent": USER_AGENT, "Accept": "application/xml, text/plain, */*"},
            )
        except Exception as exc:
            logger.debug("[LRC.red ISRC] Network error for %s: %s", isrc, exc)
            return None, True

        if res.status_code != 200:
            return None, res.status_code >= 500 or res.status_code == 429

        ttml = res.text.strip()
        if not ttml or "<p" not in ttml.lower():
            return None, False

        fmt, sync_type = detect_format_and_sync(ttml)
        logger.debug("[LRC.red ISRC] Hit for ISRC=%s (sync=%s)", isrc, sync_type)
        return (
            LyricsResult(
                trackUri=track_uri,
                status="ready",
                data=ttml,
                format=fmt,
                syncType=sync_type,
                sourceLabel="LRC.red",
                sourceUrl=LRC_RED_BASE,
                isrc=isrc,
                updatedAt=int(time.time() * 1000),
            ),
            False,
        )

    def _put_unison_etag(self, etag_key: str, etag: str, result: LyricsResult) -> None:
        self._unison_etags[etag_key] = (etag, result)
        self._unison_etags.move_to_end(etag_key)
        while len(self._unison_etags) > self._max_cache_entries:
            self._unison_etags.popitem(last=False)

    async def _fetch_unison(
        self,
        track_uri: str | None,
        title: str,
        artist: str,
        duration_sec: float | None,
        *,
        isrc: str | None = None,
        include_spotify: bool = True,
        include_meta: bool = True,
    ) -> tuple[LyricsResult | None, bool]:
        """Query Unison (?isrc= -> ?spotify= -> ?song=&artist=&duration=) with ETag caching."""
        clean_song = clean_track_title(title)
        primary = get_primary_artist(artist)
        spotify_id = extract_spotify_track_id(track_uri)

        attempts: list[tuple[str, dict[str, str]]] = []
        if isrc:
            attempts.append(("isrc", {"isrc": isrc.strip().upper()}))
        if include_spotify and spotify_id:
            attempts.append(("spotify", {"spotify": spotify_id}))
        if include_meta and clean_song and primary:
            meta_params: dict[str, str] = {"song": clean_song, "artist": primary}
            if duration_sec and duration_sec > 0:
                meta_params["duration"] = str(round(duration_sec))
            attempts.append(("meta", meta_params))

        had_network_error = False
        best_line: LyricsResult | None = None
        best_plain: LyricsResult | None = None

        for mode, params in attempts:
            etag_key = f"{mode}:" + "&".join(f"{k}={v}" for k, v in sorted(params.items()))
            cached_pair = self._unison_etags.get(etag_key)
            headers: dict[str, str] = {
                "User-Agent": USER_AGENT,
                "Accept": "application/json",
            }
            if cached_pair is not None:
                headers["If-None-Match"] = cached_pair[0]

            res: httpx.Response | None = None
            for attempt_idx in range(2):
                try:
                    res = await self._client.get(
                        UNISON_LYRICS_URL,
                        params=params,
                        headers=headers,
                    )
                except Exception as exc:
                    logger.debug("[Unison:%s] Network error for %r: %s", mode, title, exc)
                    had_network_error = True
                    res = None
                    break

                # Honor one short retry on BiniLink 503 LOOKUP_PENDING for Spotify ID lookups.
                if res.status_code == 503 and mode == "spotify" and attempt_idx == 0:
                    retry_after = UNISON_RETRY_DEFAULT_SEC
                    raw_retry = res.headers.get("retry-after")
                    if raw_retry:
                        try:
                            retry_after = float(raw_retry)
                        except ValueError:
                            retry_after = UNISON_RETRY_DEFAULT_SEC
                    retry_after = max(0.1, min(UNISON_RETRY_MAX_SEC, retry_after))
                    logger.debug(
                        "[Unison:spotify] 503 LOOKUP_PENDING for %s; retrying in %.2fs",
                        spotify_id,
                        retry_after,
                    )
                    await asyncio.sleep(retry_after)
                    continue
                break

            if res is None:
                continue

            if res.status_code == 304 and cached_pair is not None:
                self._unison_etags.move_to_end(etag_key)
                prev = cached_pair[1]
                reused = LyricsResult(
                    trackUri=track_uri,
                    status=prev.status,
                    data=prev.data,
                    format=prev.format,
                    syncType=prev.syncType,
                    sourceLabel=prev.sourceLabel,
                    sourceUrl=prev.sourceUrl,
                    submitterName=prev.submitterName,
                    submitterUrl=prev.submitterUrl,
                    isrc=prev.isrc,
                    updatedAt=int(time.time() * 1000),
                )
                if reused.syncType == "word":
                    return reused, False
                if reused.syncType == "line" and best_line is None:
                    best_line = reused
                elif best_plain is None:
                    best_plain = reused
                continue

            if res.status_code in (400, 404):
                continue
            if res.status_code != 200:
                if res.status_code >= 500 or res.status_code == 429:
                    had_network_error = True
                continue

            try:
                payload = res.json()
            except Exception:
                continue
            if not isinstance(payload, dict) or not payload.get("success"):
                continue

            data = payload.get("data")
            if not isinstance(data, dict):
                continue

            lyrics_text = str(data.get("lyrics") or "").strip()
            if not lyrics_text:
                continue

            if mode == "meta":
                cand_artist = str(data.get("artist") or "")
                cand_song = str(data.get("song") or "")
                if cand_artist and not (
                    match_artist_strict(artist, cand_artist)
                    or match_artist_strict(primary, cand_artist)
                ):
                    continue
                if cand_song and not match_title_strict(clean_song, cand_song):
                    continue

            fmt, sync_type = _map_unison_sync_type(
                str(data.get("syncType") or ""),
                lyrics_text,
            )

            video_id = str(data.get("videoId") or "").strip()
            source_url = (
                _validate_unison_url(f"{UNISON_BASE}/song/{video_id}")
                if video_id
                else UNISON_BASE
            ) or UNISON_BASE

            submitter_name: str | None = None
            submitter_url: str | None = None
            raw_submitter = data.get("submitter")
            if isinstance(raw_submitter, dict):
                display_name = str(raw_submitter.get("displayName") or "").strip()
                key_id = str(raw_submitter.get("keyId") or "").strip()
                if display_name:
                    submitter_name = display_name
                    if key_id:
                        submitter_url = _validate_unison_url(
                            f"{UNISON_BASE}/curator/{key_id}"
                        )

            result_isrc = str(data.get("isrc") or isrc or "").strip().upper() or None
            result = LyricsResult(
                trackUri=track_uri,
                status="ready",
                data=lyrics_text,
                format=fmt,
                syncType=sync_type,
                sourceLabel="Unison",
                sourceUrl=source_url,
                submitterName=submitter_name,
                submitterUrl=submitter_url,
                isrc=result_isrc,
                updatedAt=int(time.time() * 1000),
            )

            etag = res.headers.get("etag")
            if etag:
                self._put_unison_etag(etag_key, etag.strip(), result)

            logger.debug(
                "[Unison:%s] Hit for %r by %r (sync=%s, matchedBy=%s)",
                mode,
                title,
                artist,
                sync_type,
                data.get("matchedBy"),
            )
            if sync_type == "word":
                return result, False
            if sync_type == "line" and best_line is None:
                best_line = result
            elif best_plain is None:
                best_plain = result

        return (best_line or best_plain), had_network_error

    async def _fetch_lrclib(
        self,
        track_uri: str | None,
        title: str,
        artist: str,
        duration_sec: float | None,
    ) -> tuple[LyricsResult | None, bool]:
        clean_song = clean_track_title(title)
        if not clean_song or not artist:
            return None, False

        had_network_error = False
        best_plain: LyricsResult | None = None

        for artist_query in get_artist_variations(artist):
            params: dict[str, str] = {
                "track_name": clean_song,
                "artist_name": artist_query,
            }
            if duration_sec and duration_sec > 0:
                params["duration"] = str(round(duration_sec))

            try:
                res = await self._client.get(
                    LRCLIB_GET_URL,
                    params=params,
                    headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                )
            except Exception as exc:
                logger.debug("[LRCLib] Network error for %r: %s", clean_song, exc)
                had_network_error = True
                continue

            if res.status_code == 404:
                continue
            if res.status_code != 200:
                if res.status_code >= 500 or res.status_code == 429:
                    had_network_error = True
                continue

            try:
                payload = res.json()
            except Exception:
                continue
            if not isinstance(payload, dict):
                continue

            cand_artist = str(payload.get("artistName") or "")
            cand_track = str(payload.get("trackName") or "")
            if cand_artist and not match_artist_strict(artist, cand_artist):
                continue
            if cand_track and not match_title_strict(clean_song, cand_track):
                continue

            synced = payload.get("syncedLyrics")
            if isinstance(synced, str) and synced.strip():
                fmt, sync_type = detect_format_and_sync(synced)
                return (
                    LyricsResult(
                        trackUri=track_uri,
                        status="ready",
                        data=synced.strip(),
                        format=fmt,
                        syncType=sync_type,
                        sourceLabel="LRCLib",
                        sourceUrl="https://lrclib.net",
                        updatedAt=int(time.time() * 1000),
                    ),
                    False,
                )

            plain = payload.get("plainLyrics")
            if isinstance(plain, str) and plain.strip() and best_plain is None:
                best_plain = LyricsResult(
                    trackUri=track_uri,
                    status="ready",
                    data=plain.strip(),
                    format="plain",
                    syncType="none",
                    sourceLabel="LRCLib",
                    sourceUrl="https://lrclib.net",
                    updatedAt=int(time.time() * 1000),
                )

        return best_plain, had_network_error
