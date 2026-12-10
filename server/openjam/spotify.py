"""Async SpotAPI wrapper for search, Connect playback control, and live state polling."""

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

from .state import RoomState

logger = logging.getLogger("openjam.spotify")


def _extract_attr(obj: Any, *keys: str, default: Any = None) -> Any:
    for key in keys:
        if obj is None:
            return default
        if isinstance(obj, dict):
            obj = obj.get(key)
        else:
            obj = getattr(obj, key, None)
    return default if obj is None else obj


def normalize_track(track: Any) -> dict[str, Any]:
    """Normalize a SpotAPI Track object/dict into OpenJam's track schema."""
    track_uri = _extract_attr(track, "uri", default="") or ""
    title = _extract_attr(track, "name", default="Unknown Track") or "Unknown Track"

    # Extract artist names from Track.artists.items
    artists_items = _extract_attr(track, "artists", "items", default=None) or []
    artist_names: list[str] = []
    for item in artists_items:
        name = _extract_attr(item, "profile", "name") or _extract_attr(item, "name")
        if name:
            artist_names.append(str(name))
    artist = ", ".join(artist_names) if artist_names else "Unknown Artist"

    # Extract album art URL from album_of_track.cover_art.sources
    sources = _extract_attr(track, "album_of_track", "cover_art", "sources", default=None) or []
    album_art_url = ""
    if sources:
        # Prefer largest or first available cover art URL
        best = max(
            sources,
            key=lambda s: int(_extract_attr(s, "width", default=0) or 0),
        )
        album_art_url = str(_extract_attr(best, "url", default="") or "")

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
    if saved is not None:
        try:
            await asyncio.to_thread(saved.save, cookie)
        except Exception as exc:
            logger.warning("Could not persist Spotify session to keyring: %s", exc)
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


class SpotifyService:
    """Manages SpotAPI authentication, track search, Connect commands, and state polling."""

    def __init__(
        self,
        state: RoomState,
        on_now_playing_change: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_queue_change: Callable[[list[dict[str, Any]]], Awaitable[None]] | None = None,
        on_device_change: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> None:
        self.state = state
        self.on_now_playing_change = on_now_playing_change
        self.on_queue_change = on_queue_change
        self.on_device_change = on_device_change
        self.client: AsyncClient | None = None
        self.player: Player | None = None
        self._player_task: asyncio.Task[None] | None = None
        self._poll_task: asyncio.Task[None] | None = None

    async def connect(self, *, interactive: bool = True) -> bool:
        """Authenticate with SpotAPI and start the Connect player + polling loop."""
        saved = SavedSession()
        cookie = os.environ.get("SPOTIFY_COOKIE", "").strip()

        if cookie:
            try:
                await asyncio.to_thread(saved.save, cookie)
                self.client = await saved.open()
            except Exception as exc:
                logger.warning("Spotify authentication failed: %s", exc)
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
                        logger.warning("Spotify authentication failed: %s", exc)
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
                    logger.warning("Spotify browser login unavailable: %s", login_exc)
                    if sys.stdin.isatty():
                        try:
                            pasted = input(
                                "Paste your Spotify sp_dc cookie (or press Enter to skip): "
                            ).strip()
                        except EOFError:
                            pasted = ""
                        if pasted:
                            try:
                                await asyncio.to_thread(saved.save, pasted)
                                self.client = await saved.open()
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
            logger.warning("SpotAPI Connect player startup failed: %s", exc)
            await self.close()
            return False

        self._poll_task = asyncio.create_task(self._state_loop())
        return True

    async def close(self) -> None:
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

    async def search(self, query: str, limit: int = 15) -> list[dict[str, Any]]:
        """Search Spotify tracks via SpotAPI Public.search."""
        cleaned = query.strip()
        if not cleaned:
            return []
        results = await Public.search(cleaned, types=("track",), limit=limit)
        tracks = getattr(results, "tracks", None) or []
        return [normalize_track(t) for t in tracks[:limit]]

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
                    self.state.nowPlaying.volumePercent = int(vol)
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
                "volume": int(getattr(d, "volume", 100) or 100),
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

    async def remove_from_queue(self, track_uri: str) -> None:
        if self.player is None:
            raise RuntimeError("Spotify Connect player is not connected")
        await self.player.remove_from_queue(track_uri)

    async def playback_action(self, action: str, value: int | None = None) -> None:
        if self.player is None:
            raise RuntimeError("Spotify Connect player is not connected")
        if action == "play":
            await self.player.resume()
        elif action == "pause":
            await self.player.pause()
        elif action == "next":
            await self.player.next()
        elif action == "prev":
            await self.player.previous()
        elif action == "seek":
            if value is None:
                raise ValueError("positionMs is required for seek")
            await self.player.seek(int(value))
        elif action == "volume":
            if value is None:
                raise ValueError("volumePercent is required for volume")
            clamped = max(0, min(100, int(value)))
            await self.player.volume(clamped)
            self.state.nowPlaying.volumePercent = clamped
            self.state.nowPlaying.touch()
        else:
            raise ValueError(f"Unsupported playback action: {action}")

    async def _process_player_state(self, pstate: Any, *, now_ms: int | None = None) -> None:
        """Compare polled player state against expected interpolated state and broadcast diffs."""
        track = getattr(pstate, "track", None)
        track_uri = getattr(track, "uri", None) if track else None
        title = getattr(track, "name", None) if track else None
        artist = getattr(track, "artist", None) if track else None
        image_url = getattr(track, "image_url", None) if track else None
        if isinstance(image_url, str) and image_url.startswith("spotify:image:"):
            image_url = f"https://i.scdn.co/image/{image_url.split(':')[-1]}"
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

        np = self.state.nowPlaying
        current_ms = int(time.time() * 1000) if now_ms is None else now_ms
        elapsed_ms = max(0, current_ms - np.updatedAt) if np.isPlaying else 0
        expected_pos = np.positionMs + elapsed_ms

        track_changed = np.trackUri != track_uri
        changed = (
            track_changed
            or np.isPlaying != is_playing
            or np.durationMs != duration_ms
            or abs(expected_pos - position_ms) >= 2000
        )

        queue_changed = False
        if track_changed:
            np.skipVotes.clear()
            queue_changed = self.state.mark_track_started(track_uri)

        np.trackUri = track_uri
        np.title = title
        np.artist = artist
        np.albumArtUrl = image_url
        np.durationMs = duration_ms
        np.positionMs = position_ms
        np.isPlaying = is_playing
        np.updatedAt = current_ms

        device_changed = self._sync_devices_from_player()

        if queue_changed and self.on_queue_change is not None:
            await self.on_queue_change([i.to_dict() for i in self.state.queue])

        if device_changed and self.on_device_change is not None:
            await self.on_device_change(
                {
                    "activeDeviceId": self.state.activeDeviceId,
                    "activeDeviceName": self.state.activeDeviceName,
                }
            )

        if changed and self.on_now_playing_change is not None:
            await self.on_now_playing_change(np.to_dict())

    async def _state_loop(self) -> None:
        """Poll SpotAPI Connect player state every 2 seconds and broadcast diffs."""
        while True:
            if self.player is not None:
                pstate = None
                try:
                    pstate = await self.player.refresh()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.warning("Player refresh failed (%s); using cached state", exc)
                if pstate is None:
                    pstate = getattr(self.player, "state", None)
                if pstate is not None:
                    try:
                        await self._process_player_state(pstate)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        logger.warning("Player state processing error: %s", exc)
            await asyncio.sleep(2.0)
