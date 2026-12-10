"""FastAPI application, CORS, SSE event broadcaster, and OpenJam API routes."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections.abc import AsyncGenerator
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
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from . import __version__
from .spotify import SpotifyService
from .state import Member, RoomState, SkipMode

logger = logging.getLogger("openjam.app")


class SSEBroadcaster:
    """Manages active WebSocket and SSE subscribers and broadcasts JSON events."""

    def __init__(self) -> None:
        self._subscribers: set[asyncio.Queue[str]] = set()
        self._ws_subscribers: set[WebSocket] = set()

    def subscribe(self) -> asyncio.Queue[str]:
        q: asyncio.Queue[str] = asyncio.Queue(maxsize=100)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[str]) -> None:
        self._subscribers.discard(q)

    def subscribe_ws(self, ws: WebSocket) -> None:
        self._ws_subscribers.add(ws)

    def unsubscribe_ws(self, ws: WebSocket) -> None:
        self._ws_subscribers.discard(ws)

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
            self._subscribers.discard(q)

        if self._ws_subscribers:
            ws_payload = json.dumps({"event": event, "data": data})
            stale_ws: list[WebSocket] = []
            for ws in list(self._ws_subscribers):
                try:
                    await ws.send_text(ws_payload)
                except Exception:
                    stale_ws.append(ws)
            for ws in stale_ws:
                self._ws_subscribers.discard(ws)


class JoinRequest(BaseModel):
    displayName: str = Field(min_length=1, max_length=40)


class HostVerifyRequest(BaseModel):
    pin: str = Field(min_length=4, max_length=16)
    memberId: str | None = None


class QueueAddRequest(BaseModel):
    trackUri: str = Field(min_length=1)
    title: str = Field(min_length=1)
    artist: str = Field(min_length=1)
    albumArtUrl: str = ""
    durationMs: int = Field(ge=0, default=0)
    isExplicit: bool = False


class QueueReorderRequest(BaseModel):
    orderedIds: list[str]


class PlaybackActionRequest(BaseModel):
    positionMs: int | None = None
    volumePercent: int | None = None


class PermissionsPatchRequest(BaseModel):
    allowGuestQueue: bool | None = None
    requireApproval: bool | None = None
    allowGuestSkip: SkipMode | None = None
    voteSkipRatio: float | None = Field(default=None, ge=0.1, le=1.0)
    allowGuestReorder: bool | None = None
    allowGuestVolume: bool | None = None
    blockExplicit: bool | None = None
    maxQueuedPerGuest: int | None = Field(default=None, ge=1, le=50)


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
) -> FastAPI:
    """Create and configure the OpenJam FastAPI application."""
    room_state = state or RoomState()
    broadcaster = SSEBroadcaster()

    async def _on_now_playing_change(now_playing: dict[str, Any]) -> None:
        await broadcaster.broadcast("now_playing", now_playing)

    async def _on_queue_change(queue: list[dict[str, Any]]) -> None:
        await broadcaster.broadcast("queue_updated", queue)

    async def _on_device_change(device: dict[str, Any]) -> None:
        await broadcaster.broadcast("device_updated", device)

    spotify_svc = spotify or SpotifyService(
        room_state,
        on_now_playing_change=_on_now_playing_change,
        on_queue_change=_on_queue_change,
        on_device_change=_on_device_change,
    )
    if spotify is not None:
        if spotify_svc.on_now_playing_change is None:
            spotify_svc.on_now_playing_change = _on_now_playing_change
        if spotify_svc.on_queue_change is None:
            spotify_svc.on_queue_change = _on_queue_change
        if spotify_svc.on_device_change is None:
            spotify_svc.on_device_change = _on_device_change

    app = FastAPI(title="OpenJam Host API", version=__version__)
    app.state.room_state = room_state
    app.state.broadcaster = broadcaster
    app.state.spotify = spotify_svc

    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins(),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def _extract_member(
        authorization: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
    ) -> Member:
        token: str | None = None
        if authorization and authorization.lower().startswith("bearer "):
            token = authorization[7:].strip()
        elif x_session_token:
            token = x_session_token.strip()

        if token:
            member = room_state.verify_token(token)
            if member is None:
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Invalid or expired session token",
                )
            return member

        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )

    def _require_privileged(member: Member = Depends(_extract_member)) -> Member:
        if not room_state.is_privileged(member):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Host or co-host privileges required",
            )
        return member

    async def _dispatch_if_connected(track_uri: str) -> bool:
        if spotify_svc.player is None:
            return False
        try:
            await spotify_svc.add_to_queue(track_uri)
            return True
        except Exception as exc:
            logger.warning("Failed to dispatch track %s to Spotify: %s", track_uri, exc)
            return False

    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"app": "openjam", "version": __version__}

    @app.get("/api/snapshot")
    async def get_snapshot() -> dict[str, Any]:
        return room_state.snapshot()

    @app.websocket("/api/ws")
    async def websocket_events(ws: WebSocket) -> None:
        await ws.accept()
        broadcaster.subscribe_ws(ws)
        try:
            await ws.send_text(
                json.dumps({"event": "snapshot", "data": room_state.snapshot()})
            )
            while True:
                try:
                    await asyncio.wait_for(ws.receive_text(), timeout=25.0)
                except TimeoutError:
                    await ws.send_text(json.dumps({"event": "ping", "data": None}))
        except (WebSocketDisconnect, Exception):
            pass
        finally:
            broadcaster.unsubscribe_ws(ws)

    @app.get("/api/events")
    async def events(request: Request) -> StreamingResponse:
        q = broadcaster.subscribe()

        async def event_stream() -> AsyncGenerator[str, None]:
            try:
                # Pad initial frame so reverse proxies flush the SSE stream immediately.
                yield f": {' ' * 2048}\n\n"
                initial = f"event: snapshot\ndata: {json.dumps(room_state.snapshot())}\n\n"
                yield initial
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        msg = await asyncio.wait_for(q.get(), timeout=20.0)
                        yield msg
                    except TimeoutError:
                        yield ": keepalive\n\n"
            finally:
                broadcaster.unsubscribe(q)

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
    async def join_room(body: JoinRequest) -> dict[str, Any]:
        member, token = room_state.join_guest(body.displayName)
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
        return {
            "memberId": member.memberId,
            "role": member.role,
            "token": token,
        }

    @app.get("/api/search")
    async def search_tracks(q: str = Query(min_length=1, max_length=200)) -> dict[str, Any]:
        tracks = await spotify_svc.search(q, limit=15)
        return {"tracks": tracks}

    @app.post("/api/queue")
    async def add_queue_item(
        body: QueueAddRequest,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        err = room_state.can_enqueue(member, body.isExplicit)
        if err is not None:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=err)

        item = room_state.add_to_queue(
            member,
            track_uri=body.trackUri,
            title=body.title,
            artist=body.artist,
            album_art_url=body.albumArtUrl,
            duration_ms=body.durationMs,
            is_explicit=body.isExplicit,
        )
        if item.status == "queued":
            if await _dispatch_if_connected(item.trackUri):
                item.status = "dispatched"
                item.dispatchedAt = time.time()

        await broadcaster.broadcast("queue_updated", [i.to_dict() for i in room_state.queue])
        return {"item": item.to_dict()}

    @app.post("/api/queue/{item_id}/approve")
    async def approve_queue_item(
        item_id: str,
        _member: Member = Depends(_require_privileged),
    ) -> dict[str, Any]:
        item = room_state.get_queue_item(item_id)
        if item is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Queue item not found")
        item.status = "queued"
        if await _dispatch_if_connected(item.trackUri):
            item.status = "dispatched"
            item.dispatchedAt = time.time()
        await broadcaster.broadcast("queue_updated", [i.to_dict() for i in room_state.queue])
        return {"item": item.to_dict()}

    @app.delete("/api/queue/{item_id}")
    async def delete_queue_item(
        item_id: str,
        member: Member = Depends(_extract_member),
    ) -> dict[str, bool]:
        item = room_state.get_queue_item(item_id)
        if item is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Queue item not found")
        if not room_state.is_privileged(member) and item.addedBy != member.memberId:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You can only remove tracks you added",
            )
        room_state.remove_queue_item(item_id)
        if item.status == "dispatched" and spotify_svc.player is not None:
            try:
                await spotify_svc.remove_from_queue(item.trackUri, uid=item.connectUid)
            except Exception as exc:
                logger.warning("Failed to remove track %s from Spotify queue: %s", item.trackUri, exc)
        await broadcaster.broadcast("queue_updated", [i.to_dict() for i in room_state.queue])
        return {"ok": True}

    @app.patch("/api/queue/reorder")
    async def reorder_queue(
        body: QueueReorderRequest,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        if not room_state.is_privileged(member) and not room_state.permissions.allowGuestReorder:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Guest queue reordering is disabled",
            )
        if not room_state.reorder_queue(body.orderedIds):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="orderedIds must match current queue items exactly",
            )
        if spotify_svc.player is not None:
            dispatched = [i for i in room_state.queue if i.status == "dispatched"]
            if dispatched:
                try:
                    await spotify_svc.set_queue(dispatched)
                except Exception as exc:
                    logger.warning("Failed to sync reordered queue to Spotify Connect: %s", exc)
        await broadcaster.broadcast("queue_updated", [i.to_dict() for i in room_state.queue])
        return {"queue": [i.to_dict() for i in room_state.queue]}

    @app.post("/api/playback/vote-skip")
    async def vote_skip(member: Member = Depends(_extract_member)) -> dict[str, Any]:
        if not room_state.is_privileged(member) and room_state.permissions.allowGuestSkip == "none":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Guest skip voting is disabled",
            )
        should_skip, votes, required = room_state.register_skip_vote(member)
        if should_skip:
            room_state.nowPlaying.skipVotes.clear()
            if spotify_svc.player is not None:
                await spotify_svc.playback_action("next")
        room_state.nowPlaying.touch()
        await broadcaster.broadcast("now_playing", room_state.nowPlaying.to_dict())
        return {"skipped": should_skip, "votes": votes, "required": required}

    @app.post("/api/playback/{action}")
    async def playback_control(
        action: Literal["play", "pause", "next", "prev", "seek", "volume"],
        body: PlaybackActionRequest | None = None,
        member: Member = Depends(_extract_member),
    ) -> dict[str, Any]:
        if not room_state.is_privileged(member):
            allowed = (
                (action == "volume" and room_state.permissions.allowGuestVolume)
                or (action == "next" and room_state.permissions.allowGuestSkip == "anyone")
            )
            if not allowed:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Playback control requires host or co-host privileges",
                )

        value: int | None = None
        if body is not None:
            value = body.positionMs if action == "seek" else body.volumePercent

        if spotify_svc.player is not None:
            try:
                await spotify_svc.playback_action(action, value=value)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        else:
            if action == "play":
                room_state.nowPlaying.isPlaying = True
            elif action == "pause":
                room_state.nowPlaying.isPlaying = False
            elif action == "seek" and value is not None:
                room_state.nowPlaying.positionMs = max(0, int(value))
            elif action == "volume" and value is not None:
                room_state.nowPlaying.volumePercent = max(0, min(100, int(value)))

        room_state.nowPlaying.touch()
        await broadcaster.broadcast("now_playing", room_state.nowPlaying.to_dict())
        return {"ok": True, "nowPlaying": room_state.nowPlaying.to_dict()}

    @app.get("/api/devices")
    async def get_devices() -> dict[str, Any]:
        return {
            "activeDeviceId": room_state.activeDeviceId,
            "activeDeviceName": room_state.activeDeviceName,
            "devices": spotify_svc.list_devices(),
        }

    @app.post("/api/devices/{device_id}")
    async def select_device(
        device_id: str,
        _member: Member = Depends(_require_privileged),
    ) -> dict[str, Any]:
        if spotify_svc.player is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Spotify Connect player is not connected",
            )
        await spotify_svc.select_device(device_id)
        device_payload = {
            "activeDeviceId": room_state.activeDeviceId,
            "activeDeviceName": room_state.activeDeviceName,
        }
        await broadcaster.broadcast("device_updated", device_payload)
        return device_payload

    @app.patch("/api/permissions")
    async def patch_permissions(
        body: PermissionsPatchRequest,
        _member: Member = Depends(_require_privileged),
    ) -> dict[str, Any]:
        updates = body.model_dump(exclude_none=True)
        for key, val in updates.items():
            setattr(room_state.permissions, key, val)
        perms = room_state.permissions.to_dict()
        await broadcaster.broadcast("permissions_updated", perms)
        return {"permissions": perms}

    @app.post("/api/members/{member_id}/{action}")
    async def manage_member(
        member_id: str,
        action: Literal["promote", "demote", "kick", "ban"],
        actor: Member = Depends(_require_privileged),
    ) -> dict[str, Any]:
        target = room_state.members.get(member_id)
        if target is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Member not found")
        if target.role == "host":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Cannot modify the room host",
            )
        if action in ("promote", "demote"):
            if actor.role != "host":
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Only the host can promote or demote members",
                )
            target.role = "cohost" if action == "promote" else "guest"
        elif action == "kick":
            room_state.members.pop(member_id, None)
        elif action == "ban":
            target.isBanned = True

        members_snapshot = room_state.snapshot()["members"]
        await broadcaster.broadcast("members_updated", members_snapshot)
        return {"ok": True, "members": members_snapshot}

    return app
