"""FastAPI application, CORS, authorized SSE/WS broadcaster, Queue CRUD, and Host Transfer routes."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any, Literal

from fastapi import (
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import __version__
from .authz import AuthzAction, authorize
from .lyrics import LyricsService
from .spotify import SpotifyService
from .state import LyricsState, Member, QueueItem, RoomState, SkipMode

logger = logging.getLogger("openjam.app")


class SSEBroadcaster:
    """Manages active WebSocket and SSE subscribers with per-member AuthZ-aware broadcasts."""

    def __init__(self) -> None:
        self._subscribers: dict[asyncio.Queue[str], str | None] = {}
        self._ws_subscribers: dict[WebSocket, str | None] = {}

    def subscribe(self, member_id: str | None = None) -> asyncio.Queue[str]:
        q: asyncio.Queue[str] = asyncio.Queue(maxsize=100)
        self._subscribers[q] = member_id
        return q

    def unsubscribe(self, q: asyncio.Queue[str]) -> None:
        self._subscribers.pop(q, None)

    def subscribe_ws(self, ws: WebSocket, member_id: str | None = None) -> None:
        self._ws_subscribers[ws] = member_id

    def unsubscribe_ws(self, ws: WebSocket) -> None:
        self._ws_subscribers.pop(ws, None)

    def active_member_ids(self) -> set[str]:
        ids: set[str] = set()
        for mid in self._subscribers.values():
            if mid:
                ids.add(mid)
        for mid in self._ws_subscribers.values():
            if mid:
                ids.add(mid)
        return ids

    def has_active_connection(self, member_id: str) -> bool:
        return member_id in self.active_member_ids()

    async def send_to_member(self, member_id: str, event: str, data: Any) -> None:
        encoded = json.dumps(data)
        sse_payload = f"event: {event}\ndata: {encoded}\n\n"
        for q, mid in list(self._subscribers.items()):
            if mid == member_id:
                try:
                    q.put_nowait(sse_payload)
                except asyncio.QueueFull:
                    self._subscribers.pop(q, None)

        ws_payload = json.dumps({"event": event, "data": data})
        for ws, mid in list(self._ws_subscribers.items()):
            if mid == member_id:
                try:
                    await ws.send_text(ws_payload)
                except Exception:
                    self._ws_subscribers.pop(ws, None)

    async def disconnect_member(
        self, member_id: str, *, code: int = 4403, reason: str = "Removed"
    ) -> None:
        for ws, mid in list(self._ws_subscribers.items()):
            if mid == member_id:
                self._ws_subscribers.pop(ws, None)
                try:
                    await ws.close(code=code, reason=reason)
                except Exception:
                    pass
        for q, mid in list(self._subscribers.items()):
            if mid == member_id:
                self._subscribers.pop(q, None)

    async def broadcast_to_privileged(
        self, room_state: RoomState, event: str, data: Any
    ) -> None:
        encoded = json.dumps(data)
        sse_payload = f"event: {event}\ndata: {encoded}\n\n"
        for q, mid in list(self._subscribers.items()):
            member = room_state.members.get(mid) if mid else None
            if member and room_state.is_privileged(member):
                try:
                    q.put_nowait(sse_payload)
                except asyncio.QueueFull:
                    self._subscribers.pop(q, None)

        ws_payload = json.dumps({"event": event, "data": data})
        for ws, mid in list(self._ws_subscribers.items()):
            member = room_state.members.get(mid) if mid else None
            if member and room_state.is_privileged(member):
                try:
                    await ws.send_text(ws_payload)
                except Exception:
                    self._ws_subscribers.pop(ws, None)

    async def broadcast(self, event: str, data: Any) -> None:
        encoded = json.dumps(data)
        payload = f"event: {event}\ndata: {encoded}\n\n"
        stale: list[asyncio.Queue[str]] = []
        for q in list(self._subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                stale.append(q)
        for q in stale:
            self._subscribers.pop(q, None)

        if self._ws_subscribers:
            ws_payload = json.dumps({"event": event, "data": data})
            stale_ws: list[WebSocket] = []
            for ws in list(self._ws_subscribers):
                try:
                    await ws.send_text(ws_payload)
                except Exception:
                    stale_ws.append(ws)
            for ws in stale_ws:
                self._ws_subscribers.pop(ws, None)

    async def broadcast_per_member(
        self,
        event: str,
        payload_factory: Callable[[str | None], Any],
    ) -> None:
        stale: list[asyncio.Queue[str]] = []
        for q, member_id in list(self._subscribers.items()):
            data = payload_factory(member_id)
            payload = f"event: {event}\ndata: {json.dumps(data)}\n\n"
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                stale.append(q)
        for q in stale:
            self._subscribers.pop(q, None)

        if self._ws_subscribers:
            stale_ws: list[WebSocket] = []
            for ws, member_id in list(self._ws_subscribers.items()):
                data = payload_factory(member_id)
                ws_payload = json.dumps({"event": event, "data": data})
                try:
                    await ws.send_text(ws_payload)
                except Exception:
                    stale_ws.append(ws)
            for ws in stale_ws:
                self._ws_subscribers.pop(ws, None)


class JoinRequest(BaseModel):
    displayName: str = Field(min_length=1, max_length=40)
    deviceId: str | None = Field(default=None, max_length=128)


class MemberModerationRequest(BaseModel):
    reason: str | None = Field(default=None, max_length=200)
    banIp: bool = False


class HostVerifyRequest(BaseModel):
    pin: str = Field(min_length=4, max_length=16)
    memberId: str | None = None


class HostTransferRequest(BaseModel):
    targetMemberId: str = Field(min_length=1)
    demoteSelfTo: Literal["cohost", "guest"] = "cohost"
    rotatePin: bool = False


class HandoffCompleteRequest(BaseModel):
    newTunnelUrl: str = Field(min_length=1)


class QueueAddRequest(BaseModel):
    trackUri: str = Field(min_length=1)
    title: str = Field(min_length=1)
    artist: str = Field(min_length=1)
    albumArtUrl: str = ""
    durationMs: int = Field(ge=0, default=0)
    isExplicit: bool = False


class QueueReorderRequest(BaseModel):
    orderedIds: list[str]
    expectedRevision: int | None = None


class QueueUpdateRequest(BaseModel):
    action: Literal["move", "play_next", "approve", "reject"]
    targetIndex: int | None = Field(default=None, ge=0)


class PlaybackActionRequest(BaseModel):
    positionMs: int | None = None
    volumePercent: int | None = None


class PermissionsPatchRequest(BaseModel):
    allowGuestQueue: bool | None = None
    requireApproval: bool | None = None
    allowGuestSkip: SkipMode | None = None
    voteSkipRatio: float | None = Field(default=None, ge=0.1, le=1.0)
    allowGuestReorder: bool | None = None
    allowGuestDeleteOwn: bool | None = None
    allowGuestVolume: bool | None = None
    blockExplicit: bool | None = None
    allowDuplicateTracks: bool | None = None
    maxQueuedPerGuest: int | None = Field(default=None, ge=1, le=50)
    globalLyricsOffsetMs: int | None = Field(default=None, ge=-5000, le=5000)


def _cors_origins() -> list[str]:
    defaults = [
        "https://jam.bkev.in",
        "http://localhost:3000",
        "http://localhost:5173",
    ]
    extra = os.environ.get("OPENJAM_CORS_ORIGINS", "")
    for origin in extra.split(","):
        cleaned = origin.strip().rstrip("/")
        if cleaned and cleaned not in defaults:
            defaults.append(cleaned)
    return defaults


def _client_ip(request: Request) -> str:
    cf_ip = request.headers.get("CF-Connecting-IP")
    if cf_ip:
        return cf_ip.strip()
    xff = request.headers.get("X-Forwarded-For")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "127.0.0.1"


def create_app(
    state: RoomState | None = None,
    spotify: SpotifyService | None = None,
    lyrics: LyricsService | None = None,
    on_handoff_complete: Callable[[str], Awaitable[None]] | None = None,
) -> FastAPI:
    """Create and configure the OpenJam FastAPI application."""
    room_state = state or RoomState()
    broadcaster = SSEBroadcaster()
    lyrics_svc = lyrics or LyricsService()
    lyrics_tasks: set[asyncio.Task[None]] = set()
    last_lyrics_sig: tuple[str | None, str, str] | None = None

    async def _broadcast_queue() -> None:
        await broadcaster.broadcast_per_member(
            "queue_updated",
            lambda mid: room_state.queue_payload(room_state.members.get(mid) if mid else None),
        )

    async def _sync_lyrics_for_now_playing(now_playing: dict[str, Any]) -> None:
        nonlocal last_lyrics_sig
        track_uri = now_playing.get("trackUri")
        title = str(now_playing.get("title") or "").strip()
        artist = str(now_playing.get("artist") or "").strip()
        duration_ms = int(now_playing.get("durationMs") or 0)

        if not track_uri:
            sig: tuple[str | None, str, str] = (None, "", "")
            if last_lyrics_sig == sig and room_state.lyrics.status == "idle":
                return
            last_lyrics_sig = sig
            room_state.lyrics = LyricsState()
            await broadcaster.broadcast("lyrics_updated", room_state.lyrics.to_dict())
            return

        if not title or not artist:
            # Wait for SpotAPI Catalogue metadata before querying lyrics providers.
            if room_state.lyrics.trackUri != track_uri:
                room_state.lyrics = LyricsState(trackUri=track_uri, status="loading")
                await broadcaster.broadcast("lyrics_updated", room_state.lyrics.to_dict())
            return

        sig = (track_uri, title, artist)
        if last_lyrics_sig == sig and room_state.lyrics.trackUri == track_uri:
            return
        last_lyrics_sig = sig

        cached = lyrics_svc.get_cached(track_uri, title, artist)
        if cached is not None:
            room_state.lyrics = LyricsState.from_dict(cached.to_dict())
            await broadcaster.broadcast("lyrics_updated", room_state.lyrics.to_dict())
            return

        room_state.lyrics = LyricsState(trackUri=track_uri, status="loading")
        await broadcaster.broadcast("lyrics_updated", room_state.lyrics.to_dict())

        async def _resolve_and_broadcast() -> None:
            try:
                result = await lyrics_svc.resolve(
                    track_uri=track_uri,
                    title=title,
                    artist=artist,
                    duration_ms=duration_ms,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Host lyrics resolution failed for %s: %s", track_uri, exc)
                if room_state.nowPlaying.trackUri != track_uri:
                    return
                room_state.lyrics = LyricsState(trackUri=track_uri, status="error")
                await broadcaster.broadcast("lyrics_updated", room_state.lyrics.to_dict())
                return

            # Guard against track skips that happened while the lookup was in flight.
            if room_state.nowPlaying.trackUri != track_uri:
                return
            room_state.lyrics = LyricsState.from_dict(result.to_dict())
            await broadcaster.broadcast("lyrics_updated", room_state.lyrics.to_dict())

        task = asyncio.create_task(_resolve_and_broadcast())
        lyrics_tasks.add(task)
        task.add_done_callback(lyrics_tasks.discard)

    def _on_track_prefetch(item: QueueItem) -> None:
        lyrics_svc.prefetch(
            track_uri=item.trackUri,
            title=item.title,
            artist=item.artist,
            duration_ms=item.durationMs,
        )

    async def _on_now_playing_change(now_playing: dict[str, Any]) -> None:
        await broadcaster.broadcast("now_playing", now_playing)
        await _sync_lyrics_for_now_playing(now_playing)

    async def _on_queue_change() -> None:
        await _broadcast_queue()

    async def _on_device_change(device: dict[str, Any]) -> None:
        await broadcaster.broadcast("device_updated", device)

    spotify_svc = spotify or SpotifyService(
        room_state,
        on_now_playing_change=_on_now_playing_change,
        on_queue_change=_on_queue_change,
        on_device_change=_on_device_change,
        on_track_prefetch=_on_track_prefetch,
    )
    if spotify is not None:
        if spotify_svc.on_now_playing_change is None:
            spotify_svc.on_now_playing_change = _on_now_playing_change
        if spotify_svc.on_queue_change is None:
            spotify_svc.on_queue_change = _on_queue_change
        if spotify_svc.on_device_change is None:
            spotify_svc.on_device_change = _on_device_change
        if spotify_svc.on_track_prefetch is None:
            spotify_svc.on_track_prefetch = _on_track_prefetch

    app = FastAPI(title="OpenJam Host API", version=__version__)
    app.state.room_state = room_state
    app.state.broadcaster = broadcaster
    app.state.spotify = spotify_svc
    app.state.lyrics = lyrics_svc

    presence_sweep_task: asyncio.Task[None] | None = None

    async def _presence_sweep_loop() -> None:
        while True:
            try:
                await asyncio.sleep(30.0)
                pruned, members_changed, votes_changed = room_state.prune_stale_members(
                    broadcaster.active_member_ids()
                )
                if pruned or members_changed:
                    await broadcaster.broadcast(
                        "members_updated", room_state.snapshot()["members"]
                    )
                if votes_changed:
                    await broadcaster.broadcast(
                        "now_playing", room_state.nowPlaying.to_dict()
                    )
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("Presence sweep error: %s", exc)

    @app.on_event("startup")
    async def _start_presence_sweep() -> None:
        nonlocal presence_sweep_task
        if presence_sweep_task is None or presence_sweep_task.done():
            presence_sweep_task = asyncio.create_task(_presence_sweep_loop())

    @app.on_event("shutdown")
    async def _shutdown_lyrics() -> None:
        nonlocal presence_sweep_task
        if presence_sweep_task is not None:
            presence_sweep_task.cancel()
            presence_sweep_task = None
        for task in list(lyrics_tasks):
            task.cancel()
        lyrics_tasks.clear()
        await lyrics_svc.close()

    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins(),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def _resolve_token_member(token: str | None) -> Member:
        if not token:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required",
            )
        member = room_state.verify_token(token)
        if member is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or expired session token",
            )
        return member

    def _extract_member(
        authorization: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> Member:
        raw: str | None = None
        if authorization and authorization.lower().startswith("bearer "):
            raw = authorization[7:].strip()
        elif x_session_token:
            raw = x_session_token.strip()
        elif token:
            raw = token.strip()
        return _resolve_token_member(raw)

    def _enforce(
        actor: Member,
        action: AuthzAction,
        *,
        item: QueueItem | None = None,
        target_member: Member | None = None,
        track_uri: str | None = None,
        is_explicit: bool = False,
        playback_action: str | None = None,
    ) -> None:
        decision = authorize(
            room_state,
            actor,
            action,
            item=item,
            target_member=target_member,
            track_uri=track_uri,
            is_explicit=is_explicit,
            playback_action=playback_action,
        )
        if not decision.allowed:
            raise HTTPException(
                status_code=decision.status_code,
                detail=decision.reason or "Forbidden",
            )

    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"app": "openjam", "version": __version__}

    @app.get("/api/snapshot")
    async def get_snapshot(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(member, "queue:read")
        return room_state.snapshot(member)

    @app.get("/api/sync")
    async def get_sync(
        refresh: bool = Query(default=False),
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "queue:read")
        if refresh and spotify_svc.player is not None:
            # Non-blocking so RTT measurement stays fast and symmetric; any updated
            # Spotify Connect position broadcasts via WS/SSE and feeds the next sync call.
            spotify_svc.request_http_refresh(min_gap_sec=1.5)
        now_ms = int(time.time() * 1000)
        return {
            "serverTimeMs": now_ms,
            "nowPlaying": room_state.nowPlaying.to_dict(now_ms=now_ms),
        }

    @app.get("/api/lyrics")
    async def get_lyrics(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(member, "queue:read")
        return room_state.lyrics.to_dict()

    @app.websocket("/api/ws")
    async def websocket_events(ws: WebSocket, token: str | None = Query(default=None)) -> None:
        member = room_state.verify_token(token.strip()) if token else None
        if member is None:
            await ws.close(code=4401, reason="Authentication required")
            return
        await ws.accept()
        broadcaster.subscribe_ws(ws, member.memberId)
        if room_state.mark_member_connected(member.memberId):
            await broadcaster.broadcast("members_updated", room_state.snapshot()["members"])
        try:
            await ws.send_text(
                json.dumps({"event": "snapshot", "data": room_state.snapshot(member)})
            )
            while True:
                try:
                    await asyncio.wait_for(ws.receive_text(), timeout=25.0)
                    member.lastSeenAt = time.time()
                except TimeoutError:
                    await ws.send_text(json.dumps({"event": "ping", "data": None}))
        except (WebSocketDisconnect, Exception):
            pass
        finally:
            broadcaster.unsubscribe_ws(ws)
            if not broadcaster.has_active_connection(member.memberId):
                if room_state.mark_member_disconnected(member.memberId):
                    await broadcaster.broadcast(
                        "members_updated", room_state.snapshot()["members"]
                    )

    @app.get("/api/events")
    async def events(
        request: Request,
        member: Member = Depends(_extract_member),
    ) -> StreamingResponse:
        q = broadcaster.subscribe(member.memberId)
        if room_state.mark_member_connected(member.memberId):
            await broadcaster.broadcast("members_updated", room_state.snapshot()["members"])

        async def event_stream() -> AsyncGenerator[str, None]:
            try:
                # Pad initial frame so reverse proxies flush the SSE stream immediately.
                yield f": {' ' * 2048}\n\n"
                initial = f"event: snapshot\ndata: {json.dumps(room_state.snapshot(member))}\n\n"
                yield initial
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        msg = await asyncio.wait_for(q.get(), timeout=20.0)
                        yield msg
                    except TimeoutError:
                        member.lastSeenAt = time.time()
                        yield ": keepalive\n\n"
            finally:
                broadcaster.unsubscribe(q)
                if not broadcaster.has_active_connection(member.memberId):
                    if room_state.mark_member_disconnected(member.memberId):
                        await broadcaster.broadcast(
                            "members_updated", room_state.snapshot()["members"]
                        )

        return StreamingResponse(
            event_stream(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Content-Encoding": "identity",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/api/join")
    async def join_room(body: JoinRequest, request: Request) -> Any:
        client_ip = _client_ip(request)
        active_ban = room_state.find_active_ban(
            device_id=body.deviceId, client_ip=client_ip
        )
        if active_ban is not None:
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={
                    "detail": "You are permanently banned from this room",
                    "code": "PERMABANNED",
                    "reason": active_ban.reason,
                },
            )
        member, token = room_state.join_guest(
            body.displayName,
            device_id=body.deviceId,
            client_ip=client_ip,
        )
        await broadcaster.broadcast("members_updated", room_state.snapshot()["members"])
        return {
            "memberId": member.memberId,
            "role": member.role,
            "avatarColor": member.avatarColor,
            "token": token,
        }

    @app.post("/api/host/verify")
    async def verify_host(body: HostVerifyRequest, request: Request) -> dict[str, Any]:
        ip = _client_ip(request)
        retry_after = room_state.check_pin_lockout(ip)
        if retry_after > 0:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many failed Host PIN attempts; try again later",
                headers={"Retry-After": str(retry_after)},
            )

        result = room_state.verify_host_pin(body.pin, member_id=body.memberId)
        if result is None:
            locked_sec = room_state.record_pin_failure(ip)
            if locked_sec > 0:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Too many failed Host PIN attempts; locked out for 5 minutes",
                    headers={"Retry-After": str(locked_sec)},
                )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Invalid Host PIN",
            )
        room_state.clear_pin_failures(ip)
        member, token = result
        await broadcaster.broadcast("members_updated", room_state.snapshot()["members"])
        await _broadcast_queue()
        return {
            "memberId": member.memberId,
            "role": member.role,
            "token": token,
        }

    @app.post("/api/host/transfer")
    async def transfer_host(
        body: HostTransferRequest,
        actor: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        target = room_state.members.get(body.targetMemberId)
        _enforce(actor, "host:transfer", target_member=target)

        transferred = room_state.transfer_host(
            actor,
            body.targetMemberId,
            demote_self_to=body.demoteSelfTo,
            rotate_pin=body.rotatePin,
        )
        if transferred is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Target member not found",
            )
        new_host, previous_host, active_pin = transferred
        members_snapshot = room_state.snapshot()["members"]
        await broadcaster.broadcast("members_updated", members_snapshot)
        await broadcaster.broadcast(
            "host_transferred",
            {
                "newHostId": new_host.memberId,
                "newHostName": new_host.displayName,
                "previousHostId": previous_host.memberId,
                "previousHostRole": previous_host.role,
            },
        )
        await _broadcast_queue()
        return {
            "ok": True,
            "newHostId": new_host.memberId,
            "previousHostRole": previous_host.role,
            "pinRotated": body.rotatePin,
            "hostPin": active_pin if body.rotatePin else None,
            "members": members_snapshot,
        }

    @app.post("/api/host/handoff/init")
    async def init_host_handoff(actor: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(actor, "host:handoff")
        session = room_state.init_handoff(actor)
        code_arg = room_state.roomCode or "<ROOM_CODE>"
        return {
            "handoffToken": session.token,
            "expiresAt": session.expiresAt,
            "roomCode": room_state.roomCode,
            "cliCommand": f"openjam takeover --code {code_arg} --handoff {session.token}",
        }

    @app.get("/api/host/handoff/export")
    async def export_host_handoff(
        x_handoff_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        if not x_handoff_token:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing X-Handoff-Token header",
            )
        bundle = room_state.export_handoff_bundle(x_handoff_token)
        if bundle is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Invalid or expired handoff token",
            )
        return bundle

    @app.post("/api/host/handoff/complete")
    async def complete_host_handoff(
        body: HandoffCompleteRequest,
        x_handoff_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        if not x_handoff_token:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing X-Handoff-Token header",
            )
        ok = room_state.complete_handoff(x_handoff_token, body.newTunnelUrl.strip())
        if not ok:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Invalid or expired handoff token",
            )
        await broadcaster.broadcast(
            "host_migrated",
            {
                "tunnelUrl": body.newTunnelUrl.strip(),
                "roomCode": room_state.roomCode,
            },
        )
        if on_handoff_complete is not None:
            asyncio.create_task(on_handoff_complete(body.newTunnelUrl.strip()))
        return {"ok": True}

    @app.get("/api/search")
    async def search_tracks(
        q: str = Query(min_length=1, max_length=200),
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "queue:read")
        tracks = await spotify_svc.search(q, limit=15)
        return {"tracks": tracks}

    @app.get("/api/queue")
    async def get_queue(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(member, "queue:read")
        return room_state.queue_payload(member)

    @app.post("/api/queue")
    async def add_queue_item(
        body: QueueAddRequest,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(
            member,
            "queue:create",
            track_uri=body.trackUri,
            is_explicit=body.isExplicit,
        )

        item = room_state.add_to_queue(
            member,
            track_uri=body.trackUri,
            title=body.title,
            artist=body.artist,
            album_art_url=body.albumArtUrl,
            duration_ms=body.durationMs,
            is_explicit=body.isExplicit,
        )

        # Only dispatch immediately if Spotify is connected AND we are idle or in the JIT window.
        dispatched = None
        if item.status == "queued" and spotify_svc.player is not None:
            dispatched = await spotify_svc.maybe_dispatch_next(force=False)

        if dispatched is None:
            await _broadcast_queue()
        return {
            "item": item.to_dict(),
            "revision": room_state.queueRevision,
            "queue": room_state.queue_payload(member),
        }

    @app.patch("/api/queue/reorder")
    async def reorder_queue(
        body: QueueReorderRequest,
        member: Member = Depends(_extract_member),
    ) -> Any:
        _enforce(member, "queue:reorder")
        ok, err = room_state.reorder_queue(
            body.orderedIds,
            expected_revision=body.expectedRevision,
            actor_id=member.memberId,
        )
        if not ok:
            if err == "revision_conflict":
                return JSONResponse(
                    status_code=status.HTTP_409_CONFLICT,
                    content={
                        "detail": "Queue changed concurrently; please retry",
                        "code": "revision_conflict",
                        **room_state.queue_payload(member),
                    },
                )
            if err == "locked_item_cannot_move":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Cannot reorder a track already queued on the speaker",
                )
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="orderedIds must match current unlocked queue items exactly",
            )
        await _broadcast_queue()
        return room_state.queue_payload(member)

    @app.patch("/api/queue/{item_id}")
    async def update_queue_item(
        item_id: str,
        body: QueueUpdateRequest,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        item = room_state.get_queue_item(item_id)
        if item is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Queue item not found")

        if body.action == "approve":
            _enforce(member, "queue:approve", item=item)
            room_state.approve_queue_item(item_id, member.memberId)
            dispatched = None
            if spotify_svc.player is not None:
                dispatched = await spotify_svc.maybe_dispatch_next(force=False)
            if dispatched is None:
                await _broadcast_queue()
            return {
                "item": item.to_dict(),
                "revision": room_state.queueRevision,
                "queue": room_state.queue_payload(member),
            }

        if body.action == "reject":
            _enforce(member, "queue:reject", item=item)
            room_state.remove_queue_item(item_id)
            await _broadcast_queue()
            return {
                "ok": True,
                "revision": room_state.queueRevision,
                "queue": room_state.queue_payload(member),
            }

        if body.action == "play_next":
            _enforce(member, "queue:play_next", item=item)
            moved = room_state.play_next_queue_item(item_id, actor_id=member.memberId)
            if moved is None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Track cannot be moved to Play Next",
                )
            await _broadcast_queue()
            return {
                "item": moved.to_dict(),
                "revision": room_state.queueRevision,
                "queue": room_state.queue_payload(member),
            }

        if body.action == "move":
            if body.targetIndex is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="targetIndex is required for move",
                )
            _enforce(member, "queue:move", item=item)
            moved = room_state.move_queue_item(
                item_id, body.targetIndex, actor_id=member.memberId
            )
            if moved is None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Track cannot be moved",
                )
            await _broadcast_queue()
            return {
                "item": moved.to_dict(),
                "revision": room_state.queueRevision,
                "queue": room_state.queue_payload(member),
            }

        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unsupported action")

    @app.post("/api/queue/{item_id}/approve")
    async def approve_queue_item(
        item_id: str,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        item = room_state.get_queue_item(item_id)
        if item is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Queue item not found")
        _enforce(member, "queue:approve", item=item)
        room_state.approve_queue_item(item_id, member.memberId)
        dispatched = None
        if spotify_svc.player is not None:
            dispatched = await spotify_svc.maybe_dispatch_next(force=False)
        if dispatched is None:
            await _broadcast_queue()
        return {
            "item": item.to_dict(),
            "revision": room_state.queueRevision,
            "queue": room_state.queue_payload(member),
        }

    @app.delete("/api/queue/{item_id}")
    async def delete_queue_item(
        item_id: str,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        item = room_state.get_queue_item(item_id)
        if item is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Queue item not found")
        _enforce(member, "queue:delete", item=item)
        removed = room_state.remove_queue_item(item_id)
        dispatched = None
        if removed is not None and removed.status == "locked" and spotify_svc.player is not None:
            try:
                await spotify_svc.remove_from_queue(removed.trackUri, uid=removed.connectUid)
            except Exception as exc:
                logger.warning(
                    "Best-effort Spotify removal failed for locked track %s: %s",
                    removed.trackUri,
                    exc,
                )
            dispatched = await spotify_svc.maybe_dispatch_next(force=False)
        if dispatched is None:
            await _broadcast_queue()
        return {
            "ok": True,
            "revision": room_state.queueRevision,
            "queue": room_state.queue_payload(member),
        }

    @app.delete("/api/queue")
    async def clear_queue(
        includePending: bool = Query(default=False),
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "queue:clear")
        removed = room_state.clear_queue(include_pending=includePending)
        await _broadcast_queue()
        return {
            "ok": True,
            "removed": removed,
            "revision": room_state.queueRevision,
            "queue": room_state.queue_payload(member),
        }

    @app.post("/api/playback/vote-skip")
    async def vote_skip(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(member, "playback:vote_skip")
        should_skip, votes, required = room_state.register_skip_vote(member)
        if should_skip:
            room_state.nowPlaying.skipVotes.clear()
            if spotify_svc.player is not None:
                await spotify_svc.playback_action("next")
        now_ms = int(time.time() * 1000)
        room_state.nowPlaying.advance_to(now_ms)
        await broadcaster.broadcast("now_playing", room_state.nowPlaying.to_dict(now_ms=now_ms))
        return {"skipped": should_skip, "votes": votes, "required": required}

    @app.post("/api/playback/{action}")
    async def playback_control(
        action: Literal["play", "pause", "next", "prev", "seek", "volume"],
        body: PlaybackActionRequest | None = None,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "playback:control", playback_action=action)

        value: int | None = None
        if body is not None:
            value = body.positionMs if action == "seek" else body.volumePercent

        if spotify_svc.player is not None:
            try:
                await spotify_svc.playback_action(action, value=value)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            except Exception as exc:
                logger.warning("Spotify playback action '%s' failed: %s", action, exc)
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail="Spotify Connect rejected that playback command",
                ) from exc
        else:
            room_state.nowPlaying.advance_to()
            if action == "play":
                room_state.nowPlaying.isPlaying = True
            elif action == "pause":
                room_state.nowPlaying.isPlaying = False
            elif action == "seek" and value is not None:
                room_state.nowPlaying.positionMs = max(0, int(value))
                room_state.nowPlaying.updatedAt = int(time.time() * 1000)
            elif action == "volume" and value is not None:
                room_state.nowPlaying.volumePercent = max(0, min(100, int(value)))

        now_ms = int(time.time() * 1000)
        room_state.nowPlaying.advance_to(now_ms)
        payload = room_state.nowPlaying.to_dict(now_ms=now_ms)
        await broadcaster.broadcast("now_playing", payload)
        return {"ok": True, "serverTimeMs": now_ms, "nowPlaying": payload}

    @app.get("/api/devices")
    async def get_devices(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(member, "queue:read")
        return {
            "activeDeviceId": room_state.activeDeviceId,
            "activeDeviceName": room_state.activeDeviceName,
            "devices": spotify_svc.list_devices(),
        }

    @app.post("/api/devices/{device_id}")
    async def select_device(
        device_id: str,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "device:select")
        if spotify_svc.player is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Spotify Connect player is not connected",
            )
        try:
            await spotify_svc.select_device(device_id)
        except Exception as exc:
            logger.warning("Spotify select_device '%s' failed: %s", device_id, exc)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Could not switch to that Spotify speaker",
            ) from exc
        device_payload = {
            "activeDeviceId": room_state.activeDeviceId,
            "activeDeviceName": room_state.activeDeviceName,
        }
        await broadcaster.broadcast("device_updated", device_payload)
        return device_payload

    @app.patch("/api/permissions")
    async def patch_permissions(
        body: PermissionsPatchRequest,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "permissions:update")
        updates = body.model_dump(exclude_none=True)
        for key, val in updates.items():
            setattr(room_state.permissions, key, val)
        if any(k != "globalLyricsOffsetMs" for k in updates):
            room_state.save_settings()
        perms = room_state.permissions.to_dict()
        await broadcaster.broadcast("permissions_updated", perms)
        return {"permissions": perms}

    @app.post("/api/members/{member_id}/{action}")
    async def manage_member(
        member_id: str,
        action: Literal["promote", "demote", "kick", "ban", "mute", "unmute"],
        body: MemberModerationRequest | None = None,
        actor: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        target = room_state.members.get(member_id)
        action_map: dict[str, AuthzAction] = {
            "promote": "member:promote",
            "demote": "member:demote",
            "kick": "member:kick",
            "ban": "member:ban",
            "mute": "member:mute",
            "unmute": "member:unmute",
        }
        _enforce(actor, action_map[action], target_member=target)
        assert target is not None

        reason = (body.reason or "").strip()[:200] if body else ""
        ban_ip = bool(body.banIp) if body else False
        votes_changed = False
        ban_record = None

        if action == "promote":
            target.role = "cohost"
        elif action == "demote":
            target.role = "guest"
        elif action == "kick":
            _, votes_changed = room_state.kick_member(member_id)
            await broadcaster.send_to_member(
                member_id,
                "member_removed",
                {
                    "action": "kick",
                    "reason": reason,
                    "roomName": room_state.roomName,
                },
            )
            await broadcaster.disconnect_member(member_id, code=4403, reason="Kicked")
        elif action == "ban":
            ban_record, votes_changed = room_state.permaban_member(
                member_id,
                reason=reason,
                banned_by=actor.displayName,
                ban_ip=ban_ip,
            )
            await broadcaster.send_to_member(
                member_id,
                "member_removed",
                {
                    "action": "ban",
                    "reason": reason,
                    "roomName": room_state.roomName,
                },
            )
            await broadcaster.disconnect_member(member_id, code=4403, reason="Permabanned")
        elif action == "mute":
            target.isMuted = True
        elif action == "unmute":
            target.isMuted = False

        members_snapshot = room_state.snapshot()["members"]
        await broadcaster.broadcast("members_updated", members_snapshot)
        if votes_changed:
            await broadcaster.broadcast("now_playing", room_state.nowPlaying.to_dict())
        if action == "ban":
            await broadcaster.broadcast_to_privileged(
                room_state, "bans_updated", room_state.bans_list()
            )
        if action in ("promote", "demote"):
            await _broadcast_queue()

        resp: dict[str, Any] = {"ok": True, "members": members_snapshot}
        if ban_record is not None:
            resp["ban"] = ban_record.to_dict()
            resp["bans"] = room_state.bans_list()
        return resp

    @app.get("/api/bans")
    async def list_bans(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        _enforce(member, "bans:read")
        return {"bans": room_state.bans_list()}

    @app.delete("/api/bans/{ban_id}")
    async def delete_ban(
        ban_id: str,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        _enforce(member, "member:unban")
        removed = room_state.delete_ban(ban_id)
        if not removed:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Ban record not found"
            )
        bans = room_state.bans_list()
        await broadcaster.broadcast_to_privileged(room_state, "bans_updated", bans)
        return {"ok": True, "bans": bans}

    return app
