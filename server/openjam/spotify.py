"""Async SpotAPI wrapper for search, Connect playback control, JIT queue feeding, and state polling."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import sys
import time
from collections.abc import Awaitable, Callable
from typing import Any

from spotapi import AsyncClient, Player, Public, SavedSession, browser_login
from spotapi.catalogue import Catalogue
from spotapi.models.playback import PlaybackTrack

from .config import load_saved_sp_dc, save_sp_dc
from .state import QueueItem, RoomState

logger = logging.getLogger("openjam.spotify")

MAX_AUTOPLAY_PREVIEW_ITEMS = 10
MAX_TRACK_META_CACHE = 500
JIT_DISPATCH_WINDOW_MS = 15_000
STALE_LOCK_RECOVERY_SEC = 45.0
FALLBACK_REFRESH_INTERVAL_SEC = 30.0
MAX_REFRESH_BACKOFF_SEC = 120.0
DRIFT_BROADCAST_THRESHOLD_MS = 350
MIN_HTTP_REFRESH_GAP_SEC = 0.5
POST_ACTION_RESYNC_DELAYS_SEC = (0.7, 2.2)
TRACK_CHANGE_RESYNC_DELAYS_SEC = (1.0, 2.8)
PREV_DOUBLE_CLICK_WINDOW_SEC = 4.0


def _extract_attr(obj: Any, *keys: str, default: Any = None) -> Any:
    for key in keys:
        if obj is None:
            return default
        if isinstance(obj, dict):
            obj = obj.get(key)
        else:
            obj = getattr(obj, key, None)
    return default if obj is None else obj


def _normalize_image_url(url: str | None) -> str:
    if not url:
        return ""
    text = str(url)
    if text.startswith("spotify:image:"):
        return f"https://i.scdn.co/image/{text.split(':')[-1]}"
    return text


def _is_playable_uri(uri: str | None) -> bool:
    if not uri:
        return False
    return uri.startswith("spotify:track:") or uri.startswith("spotify:episode:")


def _extract_artist_names(obj: Any) -> str:
    names: list[str] = []
    for group_key in ("first_artist", "other_artists", "artists"):
        items = _extract_attr(obj, group_key, "items", default=None) or []
        for item in items:
            name = _extract_attr(item, "profile", "name") or _extract_attr(item, "name")
            if name and str(name) not in names:
                names.append(str(name))
    return ", ".join(names)


def _extract_cover_art_url(obj: Any) -> str:
    sources = (
        _extract_attr(obj, "album_of_track", "cover_art", "sources", default=None)
        or _extract_attr(obj, "cover_art", "sources", default=None)
        or _extract_attr(obj, "images", default=None)
        or []
    )
    if not sources:
        return ""
    best = max(sources, key=lambda s: int(_extract_attr(s, "width", default=0) or 0))
    return _normalize_image_url(_extract_attr(best, "url", default=""))


def normalize_track(track: Any) -> dict[str, Any]:
    """Normalize a SpotAPI Track/TrackDetails object/dict into OpenJam's track schema."""
    track_uri = _extract_attr(track, "uri", default="") or ""
    title = _extract_attr(track, "name", default="Unknown Track") or "Unknown Track"
    artist = _extract_artist_names(track) or "Unknown Artist"
    album_art_url = _extract_cover_art_url(track)

    duration_ms = int(
        _extract_attr(track, "duration", "total_milliseconds", default=0)
        or _extract_attr(track, "duration_ms", default=0)
        or 0
    )

    rating_label = str(
        _extract_attr(track, "content_rating", "label", default="") or ""
    ).upper()
    is_explicit = rating_label == "EXPLICIT"

    return {
        "trackUri": track_uri,
        "title": title,
        "artist": artist,
        "albumArtUrl": album_art_url,
        "durationMs": duration_ms,
        "isExplicit": is_explicit,
    }


async def _launch_playwright_channel_login(
    saved: SavedSession | None,
    *,
    channel: str,
    timeout: float = 180.0,
) -> AsyncClient:
    """Open Spotify login using a system-installed browser channel via Playwright."""
    from playwright.async_api import async_playwright

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=False, channel=channel)
        try:
            context = await browser.new_context()
            page = await context.new_page()
            await page.goto(
                "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F"
            )
            deadline = time.monotonic() + timeout
            cookie: str | None = None
            while time.monotonic() < deadline:
                if page.is_closed():
                    raise RuntimeError("Spotify login window was closed")
                cookies = await context.cookies("https://open.spotify.com")
                cookie = next(
                    (
                        item["value"]
                        for item in cookies
                        if item.get("name") == "sp_dc" and item.get("value")
                    ),
                    None,
                )
                if isinstance(cookie, str) and cookie:
                    break
                await asyncio.sleep(0.25)
            else:
                raise TimeoutError("Timed out waiting for Spotify login")
        finally:
            await browser.close()

    client = await AsyncClient.from_cookies(f"sp_dc={cookie}")
    try:
        save_sp_dc(cookie)
    except Exception as exc:
        logger.warning("Could not persist Spotify session to ~/.openjam/session.json: %s", exc)
    if saved is not None:
        try:
            await asyncio.to_thread(saved.save, cookie)
        except Exception as exc:
            logger.debug("Could not persist Spotify session to keyring: %s", exc)
    return client


async def _browser_login_with_fallback(saved: SavedSession | None) -> AsyncClient:
    """Try SpotAPI's Playwright Chromium login, falling back to system Edge/Chrome."""
    try:
        return await browser_login(saved=saved)
    except Exception as first_exc:
        last_exc: Exception = first_exc
        for channel in ("msedge", "chrome"):
            try:
                logger.info("Trying Spotify login with system %s browser...", channel)
                return await _launch_playwright_channel_login(saved, channel=channel)
            except Exception as chan_exc:
                last_exc = chan_exc
        raise last_exc


def _normalize_sp_dc(raw: str | None) -> str:
    """Extract a clean sp_dc cookie value from raw token, sp_dc=..., or Cookie header."""
    if not raw:
        return ""
    text = raw.strip().strip('"').strip("'")
    if not text:
        return ""
    if "sp_dc=" in text:
        for part in text.split(";"):
            part = part.strip()
            if part.startswith("sp_dc="):
                return part.split("=", 1)[1].strip().strip('"').strip("'")
    return text.split(";", 1)[0].strip()


def _normalize_volume_percent(raw: Any, default: int = 100) -> int:
    """Normalize Spotify Connect volume (either 0..100 or 16-bit 0..65535) to 0..100."""
    if raw is None:
        return default
    try:
        val = int(round(float(raw)))
    except (TypeError, ValueError):
        return default
    if val <= 0:
        return 0
    if val > 100:
        val = int(round((val / 65535.0) * 100.0))
    return max(0, min(100, val))


class SpotifyService:
    """Manages SpotAPI authentication, track search, Connect commands, JIT feeder, and polling."""

    def __init__(
        self,
        state: RoomState,
        on_now_playing_change: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_queue_change: Callable[[], Awaitable[None]] | None = None,
        on_device_change: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_track_prefetch: Callable[[QueueItem], None] | None = None,
    ) -> None:
        self.state = state
        self.on_now_playing_change = on_now_playing_change
        self.on_queue_change = on_queue_change
        self.on_device_change = on_device_change
        self.on_track_prefetch = on_track_prefetch
        self.client: AsyncClient | None = None
        self.player: Player | None = None
        self._player_task: asyncio.Task[None] | None = None
        self._poll_task: asyncio.Task[None] | None = None
        self._track_meta_cache: dict[str, dict[str, Any]] = {}
        self._refresh_event = asyncio.Event()
        self._state_lock = asyncio.Lock()
        self._last_pstate_ref: Any = None
        self._last_pstate_sampled_ms: int = 0
        self._resync_task: asyncio.Task[None] | None = None
        self._force_http_refresh: bool = False
        self._last_refresh_at: float = 0.0
        self._refresh_backoff: float = FALLBACK_REFRESH_INTERVAL_SEC
        self._rate_limited_until: float = 0.0
        self._last_prev_click_at: float = 0.0

    async def _open_with_sp_dc(self, saved: SavedSession, cookie: str) -> AsyncClient:
        """Authenticate using sp_dc and persist it to ~/.openjam/session.json (plus keyring when available)."""
        try:
            save_sp_dc(cookie)
        except Exception as file_exc:
            logger.warning("Could not persist sp_dc to ~/.openjam/session.json: %s", file_exc)
        try:
            await asyncio.to_thread(saved.save, cookie)
            return await saved.open()
        except Exception as keyring_exc:
            logger.debug(
                "System keyring unavailable (%s); using ~/.openjam/session.json sp_dc session.",
                keyring_exc,
            )
            return await AsyncClient.from_cookies(f"sp_dc={cookie}")

    async def connect(self, *, interactive: bool = True, sp_dc: str | None = None) -> bool:
        """Authenticate with SpotAPI and start the Connect player + polling loop."""
        saved = SavedSession()
        cookie = (
            _normalize_sp_dc(sp_dc)
            or _normalize_sp_dc(os.environ.get("OPENJAM_SP_DC"))
            or _normalize_sp_dc(os.environ.get("SPOTIFY_COOKIE"))
            or _normalize_sp_dc(load_saved_sp_dc())
        )

        if cookie:
            try:
                self.client = await self._open_with_sp_dc(saved, cookie)
            except Exception as exc:
                logger.warning("Spotify authentication failed: %s", exc, exc_info=logger.isEnabledFor(logging.DEBUG))
                return False
        else:
            saved_for_login: SavedSession | None = saved
            has_saved = False
            try:
                info = await asyncio.to_thread(saved.info)
                has_saved = bool(
                    getattr(info, "present", False)
                    or getattr(info, "exists", False)
                    or getattr(info, "valid", False)
                )
            except Exception as exc:
                logger.warning("Saved session keyring unavailable (%s); skipping session lookup", exc)
                saved_for_login = None

            if has_saved:
                try:
                    self.client = await saved.open()
                except Exception as exc:
                    if not interactive:
                        logger.warning("Spotify authentication failed: %s", exc, exc_info=logger.isEnabledFor(logging.DEBUG))
                        return False
                    logger.info("Saved session open failed (%s); launching browser login...", exc)
            elif not interactive:
                logger.warning("No Spotify credentials available; running in offline mode")
                return False
            else:
                logger.info("No saved Spotify session found; launching browser login...")

            if self.client is None and interactive:
                try:
                    self.client = await _browser_login_with_fallback(saved_for_login)
                except Exception as login_exc:
                    logger.warning("Spotify browser login unavailable: %s", login_exc, exc_info=logger.isEnabledFor(logging.DEBUG))
                    if sys.stdin.isatty():
                        try:
                            pasted = input(
                                "Paste your Spotify sp_dc cookie (or press Enter to skip): "
                            ).strip()
                        except EOFError:
                            pasted = ""
                        cleaned_paste = _normalize_sp_dc(pasted)
                        if cleaned_paste:
                            try:
                                self.client = await self._open_with_sp_dc(saved, cleaned_paste)
                            except Exception as paste_exc:
                                logger.warning("Failed to open pasted sp_dc session: %s", paste_exc)
                                return False
                        else:
                            return False
                    else:
                        return False

        logger.info("Spotify authenticated; starting Spotify Connect...")
        try:
            self.player = Player(self.client)
            logger.debug("SpotAPI Player instantiated: %r", self.player)
            self.player.add_listener(self._on_player_state_update, "state_update")
            logger.debug("Registered state_update listener on SpotAPI Player")
            self._player_task = asyncio.create_task(self.player.start(reconnect=True))
            ready_task = asyncio.create_task(self.player.wait_until_ready())
            done, _ = await asyncio.wait(
                {self._player_task, ready_task},
                timeout=15.0,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                ready_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await ready_task
                raise TimeoutError("Timed out waiting for Spotify Connect")
            if self._player_task in done:
                ready_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await ready_task
                exc = self._player_task.exception()
                raise exc if exc is not None else RuntimeError("Spotify Connect exited early")
            await ready_task
            self._sync_devices_from_player()
            devices = getattr(self.player, "devices", None) or []
            logger.info("Spotify Connect ready (%d device(s) found).", len(devices))
        except Exception as exc:
            logger.warning("SpotAPI Connect player startup failed: %s", exc, exc_info=logger.isEnabledFor(logging.DEBUG))
            await self.close()
            return False

        self._poll_task = asyncio.create_task(self._state_loop())
        return True

    async def close(self) -> None:
        if self._resync_task is not None:
            self._resync_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._resync_task
            self._resync_task = None

        if self._poll_task is not None:
            self._poll_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._poll_task
            self._poll_task = None

        if self.player is not None:
            with contextlib.suppress(Exception):
                await self.player.close()
            self.player = None

        if self._player_task is not None:
            self._player_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._player_task
            self._player_task = None

        if self.client is not None:
            with contextlib.suppress(Exception):
                await self.client.close()
            self.client = None

    def _cache_track_meta(self, meta: dict[str, Any]) -> None:
        uri = str(meta.get("trackUri") or "")
        if not uri:
            return
        if uri not in self._track_meta_cache and len(self._track_meta_cache) >= MAX_TRACK_META_CACHE:
            oldest = next(iter(self._track_meta_cache))
            self._track_meta_cache.pop(oldest, None)
        self._track_meta_cache[uri] = {
            "trackUri": uri,
            "title": str(meta.get("title") or ""),
            "artist": str(meta.get("artist") or ""),
            "albumArtUrl": _normalize_image_url(meta.get("albumArtUrl")),
            "durationMs": int(meta.get("durationMs") or 0),
            "isExplicit": bool(meta.get("isExplicit", False)),
        }

    def _seed_meta_cache_from_queue(self) -> None:
        for item in self.state.queue:
            if item.trackUri and item.title and item.artist:
                if item.trackUri not in self._track_meta_cache:
                    self._cache_track_meta(
                        {
                            "trackUri": item.trackUri,
                            "title": item.title,
                            "artist": item.artist,
                            "albumArtUrl": item.albumArtUrl,
                            "durationMs": item.durationMs,
                            "isExplicit": item.isExplicit,
                        }
                    )

    async def _resolve_track_metadata(
        self,
        uris: list[str],
        *,
        active_track_uri: str | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Resolve display metadata for sparse Spotify Connect URIs using cache + Catalogue."""
        self._seed_meta_cache_from_queue()
        missing: list[str] = []
        seen: set[str] = set()
        for uri in uris:
            if not _is_playable_uri(uri) or uri in seen:
                continue
            seen.add(uri)
            cached = self._track_meta_cache.get(uri)
            if not cached or not cached.get("title") or not cached.get("artist"):
                missing.append(uri)

        if missing and self.client is not None:
            try:
                async with Catalogue(self.client) as catalogue:
                    batch = await asyncio.wait_for(catalogue.fetch_many(missing), timeout=8.0)
                for entry in batch:
                    if entry.ok and entry.result is not None:
                        meta = normalize_track(entry.result)
                        if not meta.get("trackUri"):
                            meta["trackUri"] = entry.value
                        self._cache_track_meta(meta)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Catalogue metadata lookup failed for %d URI(s): %s", len(missing), exc)

        if (
            active_track_uri
            and active_track_uri.startswith("spotify:track:")
            and self.player is not None
        ):
            cached = self._track_meta_cache.get(active_track_uri)
            if not cached or not cached.get("title"):
                try:
                    details = await asyncio.wait_for(
                        self.player.current_track_details(), timeout=5.0
                    )
                    if details is not None:
                        meta = normalize_track(details)
                        if not meta.get("trackUri"):
                            meta["trackUri"] = active_track_uri
                        self._cache_track_meta(meta)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.debug("current_track_details fallback failed: %s", exc)

        return self._track_meta_cache

    async def search(self, query: str, limit: int = 15) -> list[dict[str, Any]]:
        """Search Spotify tracks via SpotAPI Public.search."""
        cleaned = query.strip()
        if not cleaned:
            return []
        results = await Public.search(cleaned, types=("track",), limit=limit)
        tracks = getattr(results, "tracks", None) or []
        normalized = [normalize_track(t) for t in tracks[:limit]]
        for item in normalized:
            self._cache_track_meta(item)
        return normalized

    def _sync_devices_from_player(self) -> bool:
        if self.player is None:
            return False
        devices = getattr(self.player, "devices", None) or []
        for dev in devices:
            if getattr(dev, "is_active", False):
                new_id = getattr(dev, "id", None)
                new_name = getattr(dev, "name", None)
                changed = (
                    new_id != self.state.activeDeviceId
                    or new_name != self.state.activeDeviceName
                )
                self.state.activeDeviceId = new_id
                self.state.activeDeviceName = new_name
                vol = getattr(dev, "volume", None)
                if vol is not None:
                    self.state.nowPlaying.volumePercent = _normalize_volume_percent(vol)
                return changed
        return False

    def list_devices(self) -> list[dict[str, Any]]:
        if self.player is None:
            return []
        devices = getattr(self.player, "devices", None) or []
        return [
            {
                "id": getattr(d, "id", ""),
                "name": getattr(d, "name", "Unknown Device"),
                "type": getattr(d, "type", "unknown"),
                "volume": _normalize_volume_percent(getattr(d, "volume", None), default=100),
                "isActive": bool(getattr(d, "is_active", False)),
                "isControllable": bool(getattr(d, "is_controllable", True)),
            }
            for d in devices
        ]

    async def select_device(self, device_id: str) -> None:
        if self.player is None:
            raise RuntimeError("Spotify Connect player is not connected")
        await self.player.transfer(device_id, play=True)
        for d in self.list_devices():
            if d["id"] == device_id:
                self.state.activeDeviceId = d["id"]
                self.state.activeDeviceName = d["name"]
                break

    async def add_to_queue(self, track_uri: str) -> None:
        if self.player is None:
            raise RuntimeError("Spotify Connect player is not connected")
        await self.player.add_to_queue(track_uri)
        self.request_refresh()

    async def remove_from_queue(self, track_uri: str, *, uid: str | None = None) -> None:
        if self.player is None:
            raise RuntimeError("Spotify Connect player is not connected")
        if uid:
            await self.player.remove_from_queue(PlaybackTrack(uri=track_uri, uid=uid))
        else:
            await self.player.remove_from_queue(track_uri)
        self.request_refresh()

    def _should_dispatch_jit(self, *, now_ms: int | None = None) -> bool:
        """Return True if nowPlaying is idle or within the JIT lookahead window."""
        np = self.state.nowPlaying
        if not np.trackUri:
            return True
        if np.durationMs <= 0:
            return False
        current_ms = int(time.time() * 1000) if now_ms is None else now_ms
        elapsed = max(0, current_ms - np.updatedAt) if np.isPlaying else 0
        effective_pos = np.positionMs + elapsed
        remaining = np.durationMs - effective_pos
        return remaining <= JIT_DISPATCH_WINDOW_MS

    async def maybe_dispatch_next(
        self,
        *,
        force: bool = False,
        now_ms: int | None = None,
    ) -> QueueItem | None:
        """Dispatch at most one upcoming track to Spotify Connect just in time."""
        if self.player is None:
            return None
        candidate = self.state.next_dispatchable_item()
        if candidate is None:
            return None
        if not force and not self._should_dispatch_jit(now_ms=now_ms):
            return None

        is_idle = not self.state.nowPlaying.trackUri
        played_directly = False
        try:
            if is_idle:
                play_fn = getattr(self.player, "play", None)
                if callable(play_fn):
                    try:
                        await play_fn(candidate.trackUri)
                        played_directly = True
                    except Exception as play_exc:
                        logger.debug("Direct play on idle failed (%s); falling back to add_to_queue", play_exc)
            if not played_directly:
                await self.player.add_to_queue(candidate.trackUri)
        except Exception as exc:
            logger.warning("JIT dispatch failed for %s: %s", candidate.trackUri, exc, exc_info=logger.isEnabledFor(logging.DEBUG))
            return None

        dispatched_at = (now_ms / 1000.0) if now_ms is not None else None
        locked = self.state.mark_item_locked(candidate.id, now=dispatched_at)
        if locked is not None:
            if self.on_track_prefetch is not None:
                self.on_track_prefetch(locked)
            if self.on_queue_change is not None:
                await self.on_queue_change()
        return locked

    async def resume_from_handoff(
        self,
        track_uri: str | None,
        position_ms: int,
        is_playing: bool,
    ) -> bool:
        """Attempt to resume room playback on the new host's Spotify Connect device."""
        if self.player is None or not track_uri:
            return False
        try:
            play_fn = getattr(self.player, "play", None)
            if callable(play_fn):
                await play_fn(track_uri)
            else:
                await self.player.add_to_queue(track_uri)
                await self.player.next()
            if position_ms > 1000:
                with contextlib.suppress(Exception):
                    await self.player.seek(int(position_ms))
            if not is_playing:
                with contextlib.suppress(Exception):
                    await self.player.pause()
            self.request_refresh()
            return True
        except Exception as exc:
            logger.warning("Could not auto-resume handoff playback (%s): %s", track_uri, exc)
            return False

    def request_refresh(self) -> None:
        self._refresh_event.set()

    def request_http_refresh(self, *, min_gap_sec: float = MIN_HTTP_REFRESH_GAP_SEC) -> bool:
        """Request a non-blocking HTTP player.refresh() if not rate-limited or throttled."""
        if self.player is None:
            return False
        now_mono = time.monotonic()
        if now_mono < self._rate_limited_until:
            return False
        if (now_mono - self._last_refresh_at) < min_gap_sec:
            return False
        self._force_http_refresh = True
        self._refresh_event.set()
        return True

    def schedule_post_action_resync(
        self,
        delays: tuple[float, ...] = POST_ACTION_RESYNC_DELAYS_SEC,
    ) -> None:
        """Schedule staged HTTP refreshes after playback transitions so true speaker position settles."""
        if self.player is None or not delays:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._resync_task is not None and not self._resync_task.done():
            self._resync_task.cancel()

        async def _runner() -> None:
            prev_delay = 0.0
            for target_delay in delays:
                sleep_sec = max(0.0, target_delay - prev_delay)
                prev_delay = target_delay
                if sleep_sec > 0:
                    await asyncio.sleep(sleep_sec)
                self.request_http_refresh(min_gap_sec=MIN_HTTP_REFRESH_GAP_SEC)

        self._resync_task = loop.create_task(_runner())

    async def _on_player_state_update(self, _previous: Any, _state: Any) -> None:
        self.request_refresh()

    async def playback_action(self, action: str, value: int | None = None) -> None:
        if self.player is None:
            raise RuntimeError("Spotify Connect player is not connected")
        if action == "play":
            await self.player.resume()
            self.state.nowPlaying.advance_to()
            self.state.nowPlaying.isPlaying = True
            self.schedule_post_action_resync()
        elif action == "pause":
            await self.player.pause()
            self.state.nowPlaying.advance_to()
            self.state.nowPlaying.isPlaying = False
            self.schedule_post_action_resync((0.7,))
        elif action == "next":
            self._last_prev_click_at = 0.0
            # Ensure OpenJam's next track is dispatched JIT before skipping.
            await self.maybe_dispatch_next(force=True)
            await self.player.next()
            self.schedule_post_action_resync((0.6, 1.8, 3.5))
        elif action == "prev":
            now_mono = time.monotonic()
            has_active_track = bool(self.state.nowPlaying.trackUri)
            is_second_prev_click = (
                self._last_prev_click_at > 0.0
                and (now_mono - self._last_prev_click_at) <= PREV_DOUBLE_CLICK_WINDOW_SEC
            )

            # First click while a track is playing replays the current track from 0:00.
            # Clicking Previous a second time (within the window, or when idle) rewinds the rolling history.
            if has_active_track and not is_second_prev_click:
                await self.player.seek(0)
                self.state.nowPlaying.positionMs = 0
                self.state.nowPlaying.updatedAt = int(time.time() * 1000)
                self._last_prev_click_at = now_mono
                self.schedule_post_action_resync()
            else:
                prev_item = self.state.peek_previous_requested()
                if prev_item is not None:
                    locked = self.state.locked_item()
                    if locked is not None:
                        with contextlib.suppress(Exception):
                            await self.remove_from_queue(locked.trackUri, uid=locked.connectUid)

                    played_directly = False
                    if not has_active_track:
                        play_fn = getattr(self.player, "play", None)
                        if callable(play_fn):
                            try:
                                await play_fn(prev_item.trackUri)
                                played_directly = True
                            except Exception as play_exc:
                                logger.debug(
                                    "Direct play on idle rewind failed (%s); falling back to add_to_queue + next",
                                    play_exc,
                                )
                    if not played_directly:
                        await self.player.add_to_queue(prev_item.trackUri)
                        await self.player.next()

                    rewound = self.state.rewind_to_previous_requested()
                    self._last_prev_click_at = now_mono
                    if rewound is not None:
                        if self.on_track_prefetch is not None:
                            self.on_track_prefetch(rewound)
                        if self.on_queue_change is not None:
                            await self.on_queue_change()
                else:
                    await self.player.previous()
                    self._last_prev_click_at = now_mono
                self.schedule_post_action_resync((0.6, 1.8, 3.5))
        elif action == "seek":
            if value is None:
                raise ValueError("positionMs is required for seek")
            target_ms = max(0, int(value))
            await self.player.seek(target_ms)
            self.state.nowPlaying.positionMs = target_ms
            self.state.nowPlaying.updatedAt = int(time.time() * 1000)
            self.schedule_post_action_resync()
        elif action == "volume":
            if value is None:
                raise ValueError("volumePercent is required for volume")
            clamped = max(0, min(100, int(value)))
            try:
                await self.player.volume(clamped)
            except Exception as exc:
                msg = str(exc)
                if "400" in msg or "403" in msg or "404" in msg:
                    raise ValueError(
                        "Active speaker does not support remote volume control"
                    ) from exc
                raise
            self.state.nowPlaying.advance_to()
            self.state.nowPlaying.volumePercent = clamped
        else:
            raise ValueError(f"Unsupported playback action: {action}")

    async def _process_player_state(self, pstate: Any, *, now_ms: int | None = None) -> None:
        """Compare polled player state against expected interpolated state and run JIT feeder."""
        sampled_at_ms = int(time.time() * 1000) if now_ms is None else now_ms
        raw_ts = getattr(pstate, "timestamp", None)
        if raw_ts is None:
            raw_ts = getattr(pstate, "position_as_of", None)
        pos_anchor_ms = sampled_at_ms
        if isinstance(raw_ts, (int, float)) and raw_ts > 1_000_000_000_000:
            ts_int = int(raw_ts)
            if abs(sampled_at_ms - ts_int) <= 60_000:
                pos_anchor_ms = ts_int
        elif pstate is self._last_pstate_ref and self._last_pstate_sampled_ms > 0:
            pos_anchor_ms = self._last_pstate_sampled_ms
        if pstate is not self._last_pstate_ref:
            self._last_pstate_ref = pstate
            self._last_pstate_sampled_ms = pos_anchor_ms

        track = getattr(pstate, "track", None)
        raw_uri = getattr(track, "uri", None) if track else None
        track_uri = str(raw_uri) if raw_uri else None
        title = (getattr(track, "name", None) or "") if track else None
        artist = (getattr(track, "artist", None) or "") if track else None
        image_url = _normalize_image_url(getattr(track, "image_url", None)) if track else None
        duration_ms = int(
            getattr(pstate, "duration_ms", 0)
            or (getattr(track, "duration_ms", 0) if track else 0)
            or 0
        )
        raw_pos = getattr(pstate, "position_ms", None)
        if raw_pos is None:
            raw_pos = getattr(pstate, "position", 0)
        position_ms = int(raw_pos or 0)
        is_playing = bool(getattr(pstate, "is_playing", False))

        has_next_tracks = hasattr(pstate, "next_tracks")
        visible_next: list[Any] = []
        if has_next_tracks:
            raw_next = getattr(pstate, "next_tracks", None) or ()
            playable_next = [t for t in raw_next if _is_playable_uri(getattr(t, "uri", None))]
            visible_next = playable_next[:MAX_AUTOPLAY_PREVIEW_ITEMS]

        uris_to_resolve: list[str] = []
        if track_uri and (not title or not artist or not image_url or not duration_ms):
            uris_to_resolve.append(track_uri)
        for item in visible_next:
            item_uri = str(getattr(item, "uri", "") or "")
            if not item_uri:
                continue
            if (
                not getattr(item, "name", "")
                or not getattr(item, "artist", "")
                or not getattr(item, "image_url", None)
                or not getattr(item, "duration_ms", 0)
            ):
                uris_to_resolve.append(item_uri)

        # Resolve slow Catalogue metadata outside _state_lock so polling never stalls state updates.
        meta_cache = await self._resolve_track_metadata(
            uris_to_resolve,
            active_track_uri=track_uri,
        )

        async with self._state_lock:

            if track_uri:
                cached_np = meta_cache.get(track_uri)
                if cached_np:
                    if not title:
                        title = cached_np.get("title") or title
                    if not artist:
                        artist = cached_np.get("artist") or artist
                    if not image_url:
                        image_url = cached_np.get("albumArtUrl") or image_url
                    if not duration_ms:
                        duration_ms = int(cached_np.get("durationMs") or 0)

            np = self.state.nowPlaying
            current_ms = int(time.time() * 1000) if now_ms is None else now_ms
            # Compensate for Spotify dealer transit time and Catalogue metadata lookup latency
            # so positionMs reflects actual live playback at current_ms.
            if is_playing and now_ms is None:
                drift_ms = max(0, current_ms - pos_anchor_ms)
                position_ms = position_ms + drift_ms
                if duration_ms > 0:
                    position_ms = min(duration_ms, position_ms)
            elapsed_ms = max(0, current_ms - np.updatedAt) if np.isPlaying else 0
            expected_pos = np.positionMs + elapsed_ms

            track_changed = np.trackUri != track_uri
            changed = (
                track_changed
                or np.title != title
                or np.artist != artist
                or np.albumArtUrl != image_url
                or np.isPlaying != is_playing
                or np.durationMs != duration_ms
                or abs(expected_pos - position_ms) >= DRIFT_BROADCAST_THRESHOLD_MS
            )

            queue_changed = False
            if track_changed:
                np.skipVotes.clear()
                queue_changed = self.state.mark_track_started(
                    track_uri,
                    title=title,
                    artist=artist,
                    album_art_url=image_url,
                    duration_ms=duration_ms,
                )
            else:
                self.state.sync_current_track_metadata(
                    track_uri,
                    title=title,
                    artist=artist,
                    album_art_url=image_url,
                    duration_ms=duration_ms,
                )

            np.trackUri = track_uri
            np.title = title
            np.artist = artist
            np.albumArtUrl = image_url
            np.durationMs = duration_ms
            np.positionMs = position_ms
            np.isPlaying = is_playing
            np.updatedAt = current_ms

            # Capture Spotify's read-only upcoming context tracks without mutating RoomState.queue.
            if has_next_tracks:
                preview_entries: list[dict[str, Any]] = []
                locked = self.state.locked_item()
                for item in visible_next:
                    item_uri = str(getattr(item, "uri", "") or "")
                    item_uid = getattr(item, "uid", None)
                    if locked and locked.trackUri == item_uri and item_uid and not locked.connectUid:
                        locked.connectUid = str(item_uid)
                    cached_item = meta_cache.get(item_uri, {})
                    preview_entries.append(
                        {
                            "trackUri": item_uri,
                            "provider": getattr(item, "provider", None),
                            "title": getattr(item, "name", "") or cached_item.get("title") or "",
                            "artist": getattr(item, "artist", "") or cached_item.get("artist") or "",
                            "albumArtUrl": (
                                _normalize_image_url(getattr(item, "image_url", None))
                                or cached_item.get("albumArtUrl")
                                or ""
                            ),
                            "durationMs": int(
                                getattr(item, "duration_ms", 0) or cached_item.get("durationMs") or 0
                            ),
                        }
                    )
                if self.state.sync_autoplay_preview(preview_entries):
                    queue_changed = True

            # Recover any stale locked item that never appeared in Spotify's queue or playback.
            if has_next_tracks:
                upcoming_uris = {str(getattr(i, "uri", "") or "") for i in visible_next}
                recovered = self.state.unlock_stale_locked_item(
                    now=current_ms / 1000.0,
                    max_age_sec=STALE_LOCK_RECOVERY_SEC,
                    active_track_uri=track_uri,
                    upcoming_uris=upcoming_uris,
                )
                if recovered is not None:
                    queue_changed = True

            # JIT feeder: dispatch the single next OpenJam track when approaching end of current track.
            dispatched = await self.maybe_dispatch_next(force=False, now_ms=current_ms)
            if dispatched is not None:
                queue_changed = False  # maybe_dispatch_next already emitted on_queue_change

            device_changed = self._sync_devices_from_player()

            if queue_changed and self.on_queue_change is not None:
                await self.on_queue_change()

            if device_changed and self.on_device_change is not None:
                await self.on_device_change(
                    {
                        "activeDeviceId": self.state.activeDeviceId,
                        "activeDeviceName": self.state.activeDeviceName,
                    }
                )

            if track_changed and is_playing and now_ms is None:
                self.schedule_post_action_resync(TRACK_CHANGE_RESYNC_DELAYS_SEC)

            if changed and self.on_now_playing_change is not None:
                await self.on_now_playing_change(np.to_dict(now_ms=current_ms))

    async def _state_loop(self) -> None:
        """Process dealer-pushed state immediately and run low-frequency fallback refresh + 2s JIT ticks."""
        while True:
            woken_by_event = self._refresh_event.is_set()
            self._refresh_event.clear()
            forced_refresh = self._force_http_refresh
            self._force_http_refresh = False
            if self.player is not None:
                pstate = getattr(self.player, "state", None)
                now_mono = time.monotonic()
                can_forced = (
                    forced_refresh
                    and now_mono >= self._rate_limited_until
                    and (now_mono - self._last_refresh_at) >= MIN_HTTP_REFRESH_GAP_SEC
                )
                needs_http_refresh = (
                    pstate is None
                    or can_forced
                    or (not woken_by_event and (now_mono - self._last_refresh_at) >= self._refresh_backoff)
                )
                if needs_http_refresh:
                    self._last_refresh_at = now_mono
                    try:
                        refreshed = await self.player.refresh()
                        if refreshed is not None:
                            pstate = refreshed
                        self._refresh_backoff = FALLBACK_REFRESH_INTERVAL_SEC
                        self._rate_limited_until = 0.0
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        if "429" in str(exc):
                            self._refresh_backoff = min(MAX_REFRESH_BACKOFF_SEC, self._refresh_backoff * 2)
                            self._rate_limited_until = now_mono + self._refresh_backoff
                            logger.debug(
                                "Spotify Connect refresh rate-limited (429); backing off %.0fs and using dealer state",
                                self._refresh_backoff,
                            )
                        else:
                            logger.warning(
                                "Player refresh failed (%s); using cached state",
                                exc,
                                exc_info=logger.isEnabledFor(logging.DEBUG),
                            )
                if pstate is not None:
                    try:
                        if woken_by_event or needs_http_refresh or pstate is not self._last_pstate_ref:
                            await self._process_player_state(pstate)
                        else:
                            # Idle 2s tick with unchanged cached pstate: only run JIT feeder
                            # without overwriting np.positionMs from a frozen snapshot.
                            async with self._state_lock:
                                await self.maybe_dispatch_next(force=False)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        logger.warning(
                            "Player state processing error: %s",
                            exc,
                            exc_info=logger.isEnabledFor(logging.DEBUG),
                        )
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._refresh_event.wait(), timeout=2.0)
