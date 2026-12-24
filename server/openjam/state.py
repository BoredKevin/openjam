"""In-memory authoritative room state, queue, permissions, and handoff state for OpenJam."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

Role = Literal["host", "cohost", "guest"]
SkipMode = Literal["vote", "none", "anyone"]
QueueStatus = Literal["pending_approval", "queued", "locked"]
QueueSource = Literal["openjam", "connect"]
SPOTIFY_QUEUE_ACTOR = "__spotify__"

AVATAR_COLORS = (
    "#FF3B30",
    "#FF9500",
    "#FFCC00",
    "#34C759",
    "#00C7BE",
    "#32ADE6",
    "#007AFF",
    "#5856D6",
    "#AF52DE",
    "#FF2D55",
)

PIN_MAX_ATTEMPTS = 5
PIN_LOCKOUT_SEC = 300
DEFAULT_HANDOFF_TTL_SEC = 300
STALE_GUEST_GRACE_SEC = 120.0
from .config import get_config_dir

DEFAULT_BANS_PATH = get_config_dir() / "bans.json"
DEFAULT_SETTINGS_PATH = get_config_dir() / "settings.json"
GLOBAL_LYRICS_OFFSET_MIN_MS = -5000
GLOBAL_LYRICS_OFFSET_MAX_MS = 5000
MAX_REQUEST_HISTORY = 100


def _generate_pin() -> str:
    env_pin = os.environ.get("OPENJAM_HOST_PIN", "").strip()
    if env_pin:
        return env_pin
    return f"{secrets.randbelow(10000):04d}"


def _normalize_status(raw: str | None) -> QueueStatus:
    if raw == "pending_approval":
        return "pending_approval"
    if raw in ("locked", "dispatched"):
        return "locked"
    return "queued"


def _clamp_global_lyrics_offset(raw: Any) -> int:
    try:
        val = int(round(float(raw)))
    except (TypeError, ValueError):
        return 0
    return max(GLOBAL_LYRICS_OFFSET_MIN_MS, min(GLOBAL_LYRICS_OFFSET_MAX_MS, val))


@dataclass
class Permissions:
    allowGuestQueue: bool = True
    requireApproval: bool = False
    allowGuestSkip: SkipMode = "vote"
    voteSkipRatio: float = 0.5
    allowGuestReorder: bool = False
    allowGuestDeleteOwn: bool = True
    allowGuestVolume: bool = False
    blockExplicit: bool = False
    allowDuplicateTracks: bool = False
    maxQueuedPerGuest: int = 5
    globalLyricsOffsetMs: int = 0

    def to_persisted_dict(self) -> dict[str, Any]:
        """Room permissions persisted to ~/.openjam/settings.json (excludes session-only global delay)."""
        return {
            "allowGuestQueue": self.allowGuestQueue,
            "requireApproval": self.requireApproval,
            "allowGuestSkip": self.allowGuestSkip,
            "voteSkipRatio": self.voteSkipRatio,
            "allowGuestReorder": self.allowGuestReorder,
            "allowGuestDeleteOwn": self.allowGuestDeleteOwn,
            "allowGuestVolume": self.allowGuestVolume,
            "blockExplicit": self.blockExplicit,
            "allowDuplicateTracks": self.allowDuplicateTracks,
            "maxQueuedPerGuest": self.maxQueuedPerGuest,
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            **self.to_persisted_dict(),
            "globalLyricsOffsetMs": _clamp_global_lyrics_offset(self.globalLyricsOffsetMs),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Permissions:
        return cls(
            allowGuestQueue=bool(data.get("allowGuestQueue", True)),
            requireApproval=bool(data.get("requireApproval", False)),
            allowGuestSkip=data.get("allowGuestSkip", "vote"),
            voteSkipRatio=float(data.get("voteSkipRatio", 0.5)),
            allowGuestReorder=bool(data.get("allowGuestReorder", False)),
            allowGuestDeleteOwn=bool(data.get("allowGuestDeleteOwn", True)),
            allowGuestVolume=bool(data.get("allowGuestVolume", False)),
            blockExplicit=bool(data.get("blockExplicit", False)),
            allowDuplicateTracks=bool(data.get("allowDuplicateTracks", False)),
            maxQueuedPerGuest=int(data.get("maxQueuedPerGuest", 5)),
            globalLyricsOffsetMs=_clamp_global_lyrics_offset(data.get("globalLyricsOffsetMs", 0)),
        )


@dataclass
class Member:
    memberId: str
    displayName: str
    avatarColor: str
    role: Role = "guest"
    isBanned: bool = False
    isMuted: bool = False
    isOnline: bool = True
    lastSeenAt: float = field(default_factory=time.time)
    disconnectedAt: float | None = None
    deviceId: str | None = None
    clientIp: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "memberId": self.memberId,
            "displayName": self.displayName,
            "avatarColor": self.avatarColor,
            "role": self.role,
            "isBanned": self.isBanned,
            "isMuted": self.isMuted,
            "isOnline": self.isOnline,
            "lastSeenAt": self.lastSeenAt,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Member:
        return cls(
            memberId=str(data["memberId"]),
            displayName=str(data.get("displayName") or "Guest"),
            avatarColor=str(data.get("avatarColor") or "#007AFF"),
            role=data.get("role", "guest"),
            isBanned=bool(data.get("isBanned", False)),
            isMuted=bool(data.get("isMuted", False)),
            isOnline=bool(data.get("isOnline", True)),
            lastSeenAt=float(data.get("lastSeenAt", time.time())),
            disconnectedAt=(
                float(data["disconnectedAt"])
                if data.get("disconnectedAt") is not None
                else None
            ),
            deviceId=(str(data["deviceId"]) if data.get("deviceId") else None),
            clientIp=(str(data["clientIp"]) if data.get("clientIp") else None),
        )


@dataclass
class QueueItem:
    id: str
    trackUri: str
    title: str
    artist: str
    albumArtUrl: str
    durationMs: int
    isExplicit: bool
    addedBy: str
    status: QueueStatus = "queued"
    skipVotes: list[str] = field(default_factory=list)
    source: QueueSource = "openjam"
    provider: str | None = None
    connectUid: str | None = None
    addedAt: float = field(default_factory=time.time)
    approvedBy: str | None = None
    updatedBy: str | None = None
    dispatchedAt: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "trackUri": self.trackUri,
            "title": self.title,
            "artist": self.artist,
            "albumArtUrl": self.albumArtUrl,
            "durationMs": self.durationMs,
            "isExplicit": self.isExplicit,
            "addedBy": self.addedBy,
            "status": self.status,
            "skipVotes": list(self.skipVotes),
            "source": self.source,
            "provider": self.provider,
            "addedAt": self.addedAt,
            "approvedBy": self.approvedBy,
            "updatedBy": self.updatedBy,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> QueueItem:
        return cls(
            id=str(data["id"]),
            trackUri=str(data["trackUri"]),
            title=str(data.get("title") or ""),
            artist=str(data.get("artist") or ""),
            albumArtUrl=str(data.get("albumArtUrl") or ""),
            durationMs=int(data.get("durationMs") or 0),
            isExplicit=bool(data.get("isExplicit", False)),
            addedBy=str(data.get("addedBy") or ""),
            status=_normalize_status(data.get("status")),
            skipVotes=list(data.get("skipVotes") or []),
            source=data.get("source", "openjam"),
            provider=data.get("provider"),
            connectUid=data.get("connectUid"),
            addedAt=float(data.get("addedAt", time.time())),
            approvedBy=data.get("approvedBy"),
            updatedBy=data.get("updatedBy"),
            dispatchedAt=data.get("dispatchedAt"),
        )


@dataclass
class NowPlaying:
    trackUri: str | None = None
    title: str | None = None
    artist: str | None = None
    albumArtUrl: str | None = None
    durationMs: int = 0
    positionMs: int = 0
    isPlaying: bool = False
    volumePercent: int = 100
    skipVotes: list[str] = field(default_factory=list)
    updatedAt: int = field(default_factory=lambda: int(time.time() * 1000))

    def live_position_ms(self, now_ms: int | None = None) -> int:
        current_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
        pos = max(0, int(self.positionMs))
        if self.isPlaying and self.updatedAt > 0:
            elapsed = max(0, current_ms - self.updatedAt)
            pos += elapsed
        if self.durationMs > 0:
            pos = min(self.durationMs, pos)
        return pos

    def advance_to(self, now_ms: int | None = None) -> None:
        current_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
        self.positionMs = self.live_position_ms(current_ms)
        self.updatedAt = current_ms

    def touch(self, now_ms: int | None = None) -> None:
        self.advance_to(now_ms)

    def to_dict(self, *, now_ms: int | None = None, project: bool = True) -> dict[str, Any]:
        if project:
            current_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
            pos = self.live_position_ms(current_ms)
            updated_at = current_ms
        else:
            current_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
            pos = max(0, int(self.positionMs))
            updated_at = self.updatedAt
        return {
            "trackUri": self.trackUri,
            "title": self.title,
            "artist": self.artist,
            "albumArtUrl": self.albumArtUrl,
            "durationMs": self.durationMs,
            "positionMs": pos,
            "isPlaying": self.isPlaying,
            "volumePercent": self.volumePercent,
            "skipVotes": list(self.skipVotes),
            "updatedAt": updated_at,
            "serverTimeMs": current_ms,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NowPlaying:
        return cls(
            trackUri=data.get("trackUri"),
            title=data.get("title"),
            artist=data.get("artist"),
            albumArtUrl=data.get("albumArtUrl"),
            durationMs=int(data.get("durationMs") or 0),
            positionMs=int(data.get("positionMs") or 0),
            isPlaying=bool(data.get("isPlaying", False)),
            volumePercent=int(data.get("volumePercent", 100)),
            skipVotes=list(data.get("skipVotes") or []),
            updatedAt=int(data.get("updatedAt") or int(time.time() * 1000)),
        )


@dataclass
class LyricsState:
    trackUri: str | None = None
    status: Literal["idle", "loading", "ready", "not_found", "error"] = "idle"
    data: str | None = None
    format: Literal["ttml", "lrc", "plain"] | None = None
    syncType: Literal["word", "line", "none"] = "none"
    sourceLabel: str | None = None
    sourceUrl: str | None = None
    submitterName: str | None = None
    submitterUrl: str | None = None
    isrc: str | None = None
    updatedAt: int = field(default_factory=lambda: int(time.time() * 1000))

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
            "updatedAt": self.updatedAt,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> LyricsState:
        return cls(
            trackUri=data.get("trackUri"),
            status=data.get("status", "idle"),
            data=data.get("data"),
            format=data.get("format"),
            syncType=data.get("syncType", "none"),
            sourceLabel=data.get("sourceLabel"),
            sourceUrl=data.get("sourceUrl"),
            submitterName=data.get("submitterName"),
            submitterUrl=data.get("submitterUrl"),
            isrc=data.get("isrc"),
            updatedAt=int(data.get("updatedAt") or int(time.time() * 1000)),
        )


@dataclass
class BanRecord:
    banId: str
    displayName: str
    reason: str = ""
    bannedBy: str = "Host"
    bannedAt: float = field(default_factory=time.time)
    memberId: str | None = None
    deviceId: str | None = None
    clientIp: str | None = None
    banIp: bool = False

    def to_dict(self) -> dict[str, Any]:
        """Public host-facing view (omits raw IP/device identifiers)."""
        return {
            "banId": self.banId,
            "displayName": self.displayName,
            "reason": self.reason,
            "bannedBy": self.bannedBy,
            "bannedAt": self.bannedAt,
            "banIp": self.banIp,
        }

    def to_storage_dict(self) -> dict[str, Any]:
        """Full record persisted to ~/.openjam/bans.json and handoff bundles."""
        return {
            "banId": self.banId,
            "displayName": self.displayName,
            "reason": self.reason,
            "bannedBy": self.bannedBy,
            "bannedAt": self.bannedAt,
            "memberId": self.memberId,
            "deviceId": self.deviceId,
            "clientIp": self.clientIp,
            "banIp": self.banIp,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> BanRecord:
        return cls(
            banId=str(data.get("banId") or secrets.token_urlsafe(8)),
            displayName=str(data.get("displayName") or "Guest"),
            reason=str(data.get("reason") or "")[:200],
            bannedBy=str(data.get("bannedBy") or "Host"),
            bannedAt=float(data.get("bannedAt") or time.time()),
            memberId=str(data["memberId"]) if data.get("memberId") else None,
            deviceId=str(data["deviceId"]) if data.get("deviceId") else None,
            clientIp=str(data["clientIp"]) if data.get("clientIp") else None,
            banIp=bool(data.get("banIp", False)),
        )


@dataclass
class HandoffSession:
    token: str
    createdBy: str
    createdAt: float
    expiresAt: float
    exported: bool = False
    completed: bool = False
    newTunnelUrl: str | None = None

    def is_expired(self, now: float | None = None) -> bool:
        current = time.time() if now is None else now
        return current >= self.expiresAt


class RoomState:
    """In-memory authoritative state for a single OpenJam room."""

    def __init__(
        self,
        room_name: str | None = None,
        *,
        bans_path: str | Path | None = None,
        settings_path: str | Path | None = None,
    ) -> None:
        self.roomName: str = "OpenJam Room"
        self.roomCode: str | None = None
        self.hostPin: str = _generate_pin()
        self._tokenSecret: bytes = secrets.token_bytes(32)
        self.brokerRevokeToken: str | None = None
        self.activeDeviceId: str | None = None
        self.activeDeviceName: str | None = None
        self.nowPlaying: NowPlaying = NowPlaying()
        self.lyrics: LyricsState = LyricsState()
        self.permissions: Permissions = Permissions()
        self.members: dict[str, Member] = {}
        self.queue: list[QueueItem] = []
        self.queueRevision: int = 0
        self.requestHistory: list[QueueItem] = []
        self.currentRequestedItem: QueueItem | None = None
        self.autoplayPreview: list[dict[str, Any]] = []
        self.handoff: HandoffSession | None = None
        self._pinFailures: dict[str, tuple[int, float]] = {}
        env_bans = os.environ.get("OPENJAM_BANS_PATH")
        if bans_path is not None:
            self._bansPath: Path | None = Path(bans_path) if str(bans_path) else None
        elif env_bans is not None:
            self._bansPath = Path(env_bans) if env_bans.strip() else None
        else:
            self._bansPath = DEFAULT_BANS_PATH
        env_settings = os.environ.get("OPENJAM_SETTINGS_PATH")
        if settings_path is not None:
            self._settingsPath: Path | None = Path(settings_path) if str(settings_path) else None
        elif env_settings is not None:
            self._settingsPath = Path(env_settings) if env_settings.strip() else None
        else:
            self._settingsPath = DEFAULT_SETTINGS_PATH
        self.bans: dict[str, BanRecord] = {}
        self._load_bans()
        self._load_settings()
        if room_name is not None and room_name.strip():
            cleaned_name = room_name.strip()
            if cleaned_name != self.roomName:
                self.roomName = cleaned_name
                self.save_settings()

    def _bump_queue_revision(self) -> int:
        self.queueRevision += 1
        return self.queueRevision

    def sign_token(self, member_id: str) -> str:
        payload = member_id.encode("utf-8")
        sig = hmac.new(self._tokenSecret, payload, hashlib.sha256).hexdigest()
        return f"{member_id}.{sig}"

    def verify_token(self, token: str) -> Member | None:
        if "." not in token:
            return None
        member_id, presented_sig = token.rsplit(".", 1)
        expected_sig = hmac.new(
            self._tokenSecret, member_id.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(presented_sig, expected_sig):
            return None
        member = self.members.get(member_id)
        if member and not member.isBanned:
            member.lastSeenAt = time.time()
            return member
        return None

    def _load_bans(self) -> None:
        if self._bansPath is None or not self._bansPath.exists():
            return
        try:
            raw = json.loads(self._bansPath.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                for entry in raw:
                    if isinstance(entry, dict):
                        rec = BanRecord.from_dict(entry)
                        self.bans[rec.banId] = rec
        except Exception:
            pass

    def _save_bans(self) -> None:
        if self._bansPath is None:
            return
        try:
            self._bansPath.parent.mkdir(parents=True, exist_ok=True)
            payload = [b.to_storage_dict() for b in self.bans.values()]
            tmp = self._bansPath.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            tmp.replace(self._bansPath)
        except Exception:
            pass

    def _load_settings(self) -> None:
        if self._settingsPath is None or not self._settingsPath.exists():
            return
        try:
            raw = json.loads(self._settingsPath.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                return
            saved_name = raw.get("roomName")
            if isinstance(saved_name, str) and saved_name.strip():
                self.roomName = saved_name.strip()
            saved_perms = raw.get("permissions")
            if isinstance(saved_perms, dict):
                loaded = Permissions.from_dict(saved_perms)
                # Global lyrics delay is strictly session-only and always resets to 0 on startup.
                loaded.globalLyricsOffsetMs = 0
                self.permissions = loaded
        except Exception:
            pass

    def save_settings(self) -> None:
        if self._settingsPath is None:
            return
        try:
            self._settingsPath.parent.mkdir(parents=True, exist_ok=True)
            payload = {
                "roomName": self.roomName,
                "permissions": self.permissions.to_persisted_dict(),
            }
            tmp = self._settingsPath.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            tmp.replace(self._settingsPath)
        except Exception:
            pass

    def find_active_ban(
        self,
        *,
        device_id: str | None = None,
        client_ip: str | None = None,
    ) -> BanRecord | None:
        clean_dev = (device_id or "").strip()
        clean_ip = (client_ip or "").strip()
        for ban in self.bans.values():
            if clean_dev and ban.deviceId and hmac.compare_digest(clean_dev, ban.deviceId):
                return ban
            if ban.banIp and clean_ip and ban.clientIp and hmac.compare_digest(clean_ip, ban.clientIp):
                return ban
        return None

    def kick_member(self, member_id: str) -> tuple[Member | None, bool]:
        member = self.members.pop(member_id, None)
        votes_changed = False
        if member_id in self.nowPlaying.skipVotes:
            self.nowPlaying.skipVotes = [v for v in self.nowPlaying.skipVotes if v != member_id]
            votes_changed = True
        return member, votes_changed

    def permaban_member(
        self,
        member_id: str,
        *,
        reason: str = "",
        banned_by: str = "Host",
        ban_ip: bool = False,
    ) -> tuple[BanRecord | None, bool]:
        target = self.members.pop(member_id, None)
        if target is None:
            return None, False
        votes_changed = False
        if member_id in self.nowPlaying.skipVotes:
            self.nowPlaying.skipVotes = [v for v in self.nowPlaying.skipVotes if v != member_id]
            votes_changed = True
        should_ban_ip = bool(ban_ip and target.clientIp)
        rec = BanRecord(
            banId=secrets.token_urlsafe(8),
            displayName=target.displayName,
            reason=reason.strip()[:200],
            bannedBy=banned_by.strip()[:40] or "Host",
            memberId=target.memberId,
            deviceId=target.deviceId,
            clientIp=target.clientIp if should_ban_ip else None,
            banIp=should_ban_ip,
        )
        self.bans[rec.banId] = rec
        self._save_bans()
        return rec, votes_changed

    def delete_ban(self, ban_id: str) -> bool:
        removed = self.bans.pop(ban_id, None)
        if removed is None:
            return False
        self._save_bans()
        return True

    def bans_list(self) -> list[dict[str, Any]]:
        ordered = sorted(self.bans.values(), key=lambda b: b.bannedAt, reverse=True)
        return [b.to_dict() for b in ordered]

    def join_guest(
        self,
        display_name: str,
        *,
        device_id: str | None = None,
        client_ip: str | None = None,
    ) -> tuple[Member, str]:
        member_id = secrets.token_urlsafe(9)
        color = AVATAR_COLORS[secrets.randbelow(len(AVATAR_COLORS))]
        member = Member(
            memberId=member_id,
            displayName=display_name.strip()[:40] or "Guest",
            avatarColor=color,
            role="guest",
            deviceId=(device_id or "").strip()[:128] or None,
            clientIp=(client_ip or "").strip()[:64] or None,
        )
        self.members[member_id] = member
        return member, self.sign_token(member_id)

    def check_pin_lockout(self, client_ip: str) -> int:
        """Return remaining lockout seconds for client_ip, or 0 if not locked out."""
        entry = self._pinFailures.get(client_ip)
        if entry is None:
            return 0
        count, window_start = entry
        elapsed = time.time() - window_start
        if elapsed >= PIN_LOCKOUT_SEC:
            self._pinFailures.pop(client_ip, None)
            return 0
        if count >= PIN_MAX_ATTEMPTS:
            return max(1, int(PIN_LOCKOUT_SEC - elapsed))
        return 0

    def record_pin_failure(self, client_ip: str) -> int:
        """Record a failed PIN guess; returns remaining lockout seconds if now locked."""
        now = time.time()
        entry = self._pinFailures.get(client_ip)
        if entry is None or (now - entry[1]) >= PIN_LOCKOUT_SEC:
            self._pinFailures[client_ip] = (1, now)
            return 0
        count = entry[0] + 1
        self._pinFailures[client_ip] = (count, entry[1] if count < PIN_MAX_ATTEMPTS else now)
        if count >= PIN_MAX_ATTEMPTS:
            return PIN_LOCKOUT_SEC
        return 0

    def clear_pin_failures(self, client_ip: str) -> None:
        self._pinFailures.pop(client_ip, None)

    def current_host(self) -> Member | None:
        for member in self.members.values():
            if member.role == "host" and not member.isBanned:
                return member
        return None

    def _demote_existing_hosts(
        self,
        *,
        exclude_member_id: str | None = None,
        demote_to: Literal["cohost", "guest"] = "cohost",
    ) -> list[Member]:
        demoted: list[Member] = []
        for member in self.members.values():
            if member.role == "host" and member.memberId != exclude_member_id:
                member.role = demote_to
                demoted.append(member)
        return demoted

    def verify_host_pin(self, pin: str, member_id: str | None = None) -> tuple[Member, str] | None:
        if not hmac.compare_digest(pin.strip(), self.hostPin):
            return None
        if member_id and member_id in self.members:
            member = self.members[member_id]
            if member.isBanned:
                return None
            self._demote_existing_hosts(exclude_member_id=member.memberId, demote_to="cohost")
            member.role = "host"
            member.isMuted = False
            member.lastSeenAt = time.time()
        else:
            self._demote_existing_hosts(demote_to="cohost")
            new_id = secrets.token_urlsafe(9)
            member = Member(
                memberId=new_id,
                displayName="Host",
                avatarColor="#007AFF",
                role="host",
            )
            self.members[new_id] = member
        return member, self.sign_token(member.memberId)

    def transfer_host(
        self,
        actor: Member,
        target_member_id: str,
        *,
        demote_self_to: Literal["cohost", "guest"] = "cohost",
        rotate_pin: bool = False,
    ) -> tuple[Member, Member, str] | None:
        target = self.members.get(target_member_id)
        if target is None or target.isBanned or target.memberId == actor.memberId:
            return None
        self._demote_existing_hosts(exclude_member_id=target.memberId, demote_to=demote_self_to)
        actor.role = demote_self_to
        target.role = "host"
        target.isMuted = False
        target.lastSeenAt = time.time()
        if rotate_pin:
            self.hostPin = f"{secrets.randbelow(10000):04d}"
        return target, actor, self.hostPin

    def is_privileged(self, member: Member) -> bool:
        return member.role in ("host", "cohost")

    def active_member_count(self) -> int:
        online = sum(1 for m in self.members.values() if not m.isBanned and m.isOnline)
        if online > 0:
            return online
        return sum(1 for m in self.members.values() if not m.isBanned)

    def mark_member_connected(self, member_id: str, now: float | None = None) -> bool:
        member = self.members.get(member_id)
        if member is None or member.isBanned:
            return False
        ts = now if now is not None else time.time()
        changed = not member.isOnline
        member.isOnline = True
        member.disconnectedAt = None
        member.lastSeenAt = ts
        return changed

    def mark_member_disconnected(self, member_id: str, now: float | None = None) -> bool:
        member = self.members.get(member_id)
        if member is None or member.isBanned:
            return False
        ts = now if now is not None else time.time()
        changed = member.isOnline
        member.isOnline = False
        if member.disconnectedAt is None:
            member.disconnectedAt = ts
        member.lastSeenAt = ts
        return changed

    def prune_stale_members(
        self,
        active_member_ids: set[str],
        *,
        grace_sec: float = STALE_GUEST_GRACE_SEC,
        now: float | None = None,
    ) -> tuple[list[str], bool, bool]:
        """Reconcile presence against live WS/SSE connections and prune AFK guests.

        Returns (pruned_member_ids, members_changed, skip_votes_changed).
        Queued tracks submitted by pruned guests are preserved.
        """
        ts = now if now is not None else time.time()
        pruned: list[str] = []
        members_changed = False
        votes_changed = False

        for member_id, member in list(self.members.items()):
            if member.isBanned:
                continue
            if member_id in active_member_ids:
                if not member.isOnline or member.disconnectedAt is not None:
                    member.isOnline = True
                    member.disconnectedAt = None
                    members_changed = True
                member.lastSeenAt = ts
                continue

            # No live WS/SSE connection for this member.
            if member.disconnectedAt is None:
                if ts - member.lastSeenAt >= grace_sec:
                    member.disconnectedAt = member.lastSeenAt
                    if member.isOnline:
                        member.isOnline = False
                        members_changed = True
                else:
                    continue
            elif member.isOnline:
                member.isOnline = False
                members_changed = True

            if member.role == "guest" and (ts - member.disconnectedAt) >= grace_sec:
                self.members.pop(member_id, None)
                pruned.append(member_id)
                members_changed = True
                if member_id in self.nowPlaying.skipVotes:
                    self.nowPlaying.skipVotes = [
                        v for v in self.nowPlaying.skipVotes if v != member_id
                    ]
                    votes_changed = True

        return pruned, members_changed, votes_changed

    def guest_queued_count(self, member_id: str) -> int:
        """Count all active tracks (pending, queued, and JIT-locked) owned by member_id."""
        return sum(
            1
            for item in self.queue
            if item.addedBy == member_id
            and item.status in ("pending_approval", "queued", "locked")
        )

    def has_duplicate_track(self, track_uri: str) -> bool:
        if self.nowPlaying.trackUri and self.nowPlaying.trackUri == track_uri:
            return True
        return any(item.trackUri == track_uri for item in self.queue)

    def locked_item(self) -> QueueItem | None:
        for item in self.queue:
            if item.status == "locked":
                return item
        return None

    def next_dispatchable_item(self) -> QueueItem | None:
        if self.locked_item() is not None:
            return None
        for item in self.queue:
            if item.status == "queued":
                return item
        return None

    def _normalize_queue_order(self) -> None:
        """Maintain invariant: [locked...] + [queued...] + [pending_approval...]."""
        locked = [i for i in self.queue if i.status == "locked"]
        queued = [i for i in self.queue if i.status == "queued"]
        pending = [i for i in self.queue if i.status == "pending_approval"]
        self.queue = locked + queued + pending

    def add_to_queue(
        self,
        member: Member,
        *,
        track_uri: str,
        title: str,
        artist: str,
        album_art_url: str,
        duration_ms: int,
        is_explicit: bool,
    ) -> QueueItem:
        status: QueueStatus = (
            "pending_approval"
            if (not self.is_privileged(member) and self.permissions.requireApproval)
            else "queued"
        )
        item = QueueItem(
            id=secrets.token_urlsafe(8),
            trackUri=track_uri,
            title=title,
            artist=artist,
            albumArtUrl=album_art_url,
            durationMs=duration_ms,
            isExplicit=is_explicit,
            addedBy=member.memberId,
            status=status,
            approvedBy=member.memberId if status == "queued" and self.is_privileged(member) else None,
        )
        self.queue.append(item)
        self._normalize_queue_order()
        self._bump_queue_revision()
        return item

    def get_queue_item(self, item_id: str) -> QueueItem | None:
        for item in self.queue:
            if item.id == item_id:
                return item
        return None

    def approve_queue_item(self, item_id: str, actor_id: str) -> QueueItem | None:
        item = self.get_queue_item(item_id)
        if item is None:
            return None
        if item.status == "pending_approval":
            item.status = "queued"
            item.approvedBy = actor_id
            item.updatedBy = actor_id
            self._normalize_queue_order()
            self._bump_queue_revision()
        return item

    def mark_item_locked(self, item_id: str, *, now: float | None = None) -> QueueItem | None:
        item = self.get_queue_item(item_id)
        if item is None or item.status != "queued":
            return None
        item.status = "locked"
        item.dispatchedAt = time.time() if now is None else now
        self._normalize_queue_order()
        self._bump_queue_revision()
        return item

    def unlock_stale_locked_item(
        self,
        *,
        now: float | None = None,
        max_age_sec: float = 45.0,
        active_track_uri: str | None = None,
        upcoming_uris: set[str] | None = None,
    ) -> QueueItem | None:
        """Recover a locked item if it was never picked up by Spotify within max_age_sec."""
        locked = self.locked_item()
        if locked is None or locked.dispatchedAt is None:
            return None
        current = time.time() if now is None else now
        if (current - locked.dispatchedAt) < max_age_sec:
            return None
        if active_track_uri and locked.trackUri == active_track_uri:
            return None
        if upcoming_uris and locked.trackUri in upcoming_uris:
            return None
        locked.status = "queued"
        locked.dispatchedAt = None
        locked.connectUid = None
        self._normalize_queue_order()
        self._bump_queue_revision()
        return locked

    def remove_queue_item(self, item_id: str) -> QueueItem | None:
        for idx, item in enumerate(self.queue):
            if item.id == item_id:
                removed = self.queue.pop(idx)
                self._bump_queue_revision()
                return removed
        return None

    def clear_queue(self, *, include_pending: bool = False) -> int:
        kept: list[QueueItem] = []
        removed = 0
        for item in self.queue:
            if item.status == "locked":
                kept.append(item)
            elif item.status == "pending_approval" and not include_pending:
                kept.append(item)
            else:
                removed += 1
        if removed > 0:
            self.queue = kept
            self._bump_queue_revision()
        return removed

    def move_queue_item(
        self,
        item_id: str,
        target_index: int,
        *,
        actor_id: str | None = None,
    ) -> QueueItem | None:
        """Move a queued item to target_index within the unlocked queued segment."""
        locked = [i for i in self.queue if i.status == "locked"]
        queued = [i for i in self.queue if i.status == "queued"]
        pending = [i for i in self.queue if i.status == "pending_approval"]

        src_idx = next((idx for idx, i in enumerate(queued) if i.id == item_id), None)
        if src_idx is None:
            return None

        item = queued.pop(src_idx)
        clamped = max(0, min(len(queued), target_index))
        queued.insert(clamped, item)
        item.updatedBy = actor_id
        self.queue = locked + queued + pending
        self._bump_queue_revision()
        return item

    def play_next_queue_item(self, item_id: str, *, actor_id: str | None = None) -> QueueItem | None:
        return self.move_queue_item(item_id, 0, actor_id=actor_id)

    def reorder_queue(
        self,
        ordered_ids: list[str],
        *,
        expected_revision: int | None = None,
        actor_id: str | None = None,
    ) -> tuple[bool, str | None]:
        """Reorder unlocked queued items with optional optimistic revision checking."""
        if expected_revision is not None and expected_revision != self.queueRevision:
            return False, "revision_conflict"

        locked = [i for i in self.queue if i.status == "locked"]
        queued = [i for i in self.queue if i.status == "queued"]
        pending = [i for i in self.queue if i.status == "pending_approval"]

        locked_ids = [i.id for i in locked]
        queued_by_id = {i.id: i for i in queued}
        pending_ids = {i.id for i in pending}

        # Filter out pending IDs if the client included them, and ensure locked items stay pinned first.
        non_pending = [item_id for item_id in ordered_ids if item_id not in pending_ids]

        if locked_ids:
            if non_pending[: len(locked_ids)] == locked_ids:
                candidate_queued_ids = non_pending[len(locked_ids) :]
            elif all(lid not in non_pending for lid in locked_ids):
                candidate_queued_ids = non_pending
            else:
                return False, "locked_item_cannot_move"
        else:
            candidate_queued_ids = non_pending

        if len(candidate_queued_ids) != len(queued) or set(candidate_queued_ids) != set(
            queued_by_id.keys()
        ):
            return False, "id_mismatch"

        reordered_queued = [queued_by_id[item_id] for item_id in candidate_queued_ids]
        if actor_id:
            for old_item, new_item in zip(queued, reordered_queued):
                if old_item.id != new_item.id:
                    new_item.updatedBy = actor_id

        self.queue = locked + reordered_queued + pending
        self._bump_queue_revision()
        return True, None

    def _clone_as_queued(self, item: QueueItem) -> QueueItem:
        return QueueItem(
            id=item.id,
            trackUri=item.trackUri,
            title=item.title,
            artist=item.artist,
            albumArtUrl=item.albumArtUrl,
            durationMs=item.durationMs,
            isExplicit=item.isExplicit,
            addedBy=item.addedBy,
            status="queued",
            skipVotes=[],
            source=item.source,
            provider=item.provider,
            connectUid=None,
            addedAt=item.addedAt,
            approvedBy=item.approvedBy,
            updatedBy=item.updatedBy,
            dispatchedAt=None,
        )

    def _push_request_history(self, item: QueueItem) -> None:
        """Record a played OpenJam request in chronological history (newest last)."""
        self.requestHistory.append(self._clone_as_queued(item))
        if len(self.requestHistory) > MAX_REQUEST_HISTORY:
            self.requestHistory = self.requestHistory[-MAX_REQUEST_HISTORY:]

    def peek_previous_requested(self) -> QueueItem | None:
        """Return the most recently played requested track without mutating history."""
        return self.requestHistory[-1] if self.requestHistory else None

    def rewind_to_previous_requested(self) -> QueueItem | None:
        """Pop the last requested track to play next and re-queue the current requested track."""
        if not self.requestHistory:
            return None

        prev_item = self.requestHistory.pop()

        # Unlock any JIT-locked item back to queued so it stays behind the re-queued current track.
        for item in self.queue:
            if item.status == "locked":
                item.status = "queued"
                item.dispatchedAt = None
                item.connectUid = None

        if self.currentRequestedItem is not None:
            requeued_current = self._clone_as_queued(self.currentRequestedItem)
            queued = [i for i in self.queue if i.status == "queued"]
            pending = [i for i in self.queue if i.status == "pending_approval"]
            self.queue = [requeued_current] + queued + pending
        else:
            self._normalize_queue_order()

        self.currentRequestedItem = prev_item
        self._bump_queue_revision()
        return prev_item

    def sync_current_track_metadata(
        self,
        track_uri: str | None,
        *,
        title: str | None = None,
        artist: str | None = None,
        album_art_url: str | None = None,
        duration_ms: int = 0,
    ) -> None:
        """Keep the active rolling-history entry enriched with resolved Spotify metadata."""
        cur = self.currentRequestedItem
        if cur is None or not track_uri or cur.trackUri != track_uri:
            return
        if title and not cur.title:
            cur.title = title
        if artist and not cur.artist:
            cur.artist = artist
        if album_art_url and not cur.albumArtUrl:
            cur.albumArtUrl = album_art_url
        if duration_ms > 0 and cur.durationMs <= 0:
            cur.durationMs = int(duration_ms)

    def mark_track_started(
        self,
        track_uri: str | None,
        *,
        title: str | None = None,
        artist: str | None = None,
        album_art_url: str | None = None,
        duration_ms: int = 0,
    ) -> bool:
        """Pop the locked/head queued item on track change and record ALL played tracks in rolling history."""
        if not track_uri:
            if self.currentRequestedItem is not None:
                self._push_request_history(self.currentRequestedItem)
                self.currentRequestedItem = None
            return False

        for idx, item in enumerate(self.queue):
            if item.status == "locked" and item.trackUri == track_uri:
                started = self.queue.pop(idx)
                if self.currentRequestedItem is not None and self.currentRequestedItem.id != started.id:
                    self._push_request_history(self.currentRequestedItem)
                self.currentRequestedItem = started
                self.sync_current_track_metadata(
                    track_uri,
                    title=title,
                    artist=artist,
                    album_art_url=album_art_url,
                    duration_ms=duration_ms,
                )
                self._bump_queue_revision()
                return True

        # Also pop head queued item if host manually skipped straight into it.
        for idx, item in enumerate(self.queue):
            if item.status == "queued":
                if item.trackUri == track_uri:
                    started = self.queue.pop(idx)
                    if self.currentRequestedItem is not None and self.currentRequestedItem.id != started.id:
                        self._push_request_history(self.currentRequestedItem)
                    self.currentRequestedItem = started
                    self.sync_current_track_metadata(
                        track_uri,
                        title=title,
                        artist=artist,
                        album_art_url=album_art_url,
                        duration_ms=duration_ms,
                    )
                    self._bump_queue_revision()
                    return True
                break

        # Non-queue track started (e.g. Spotify Radio / autoplay / external playback, or a rewound track):
        # If this is already the active rewound item, just refresh metadata without duplicating history.
        if self.currentRequestedItem is not None and self.currentRequestedItem.trackUri == track_uri:
            self.sync_current_track_metadata(
                track_uri,
                title=title,
                artist=artist,
                album_art_url=album_art_url,
                duration_ms=duration_ms,
            )
            return False

        if self.currentRequestedItem is not None:
            self._push_request_history(self.currentRequestedItem)

        self.currentRequestedItem = QueueItem(
            id=secrets.token_urlsafe(8),
            trackUri=track_uri,
            title=str(title or ""),
            artist=str(artist or ""),
            albumArtUrl=str(album_art_url or ""),
            durationMs=int(duration_ms or 0),
            isExplicit=False,
            addedBy=SPOTIFY_QUEUE_ACTOR,
            status="queued",
            source="connect",
            provider="context",
        )
        return False

    def sync_autoplay_preview(self, entries: list[dict[str, Any]]) -> bool:
        """Store Spotify's read-only upcoming context tracks without mutating RoomState.queue."""
        normalized: list[dict[str, Any]] = []
        locked = self.locked_item()
        for entry in entries[:10]:
            uri = str(entry.get("trackUri") or "")
            if not uri:
                continue
            # Don't duplicate the currently JIT-locked OpenJam track in the autoplay preview.
            if locked and locked.trackUri == uri:
                continue
            normalized.append(
                {
                    "trackUri": uri,
                    "title": str(entry.get("title") or ""),
                    "artist": str(entry.get("artist") or ""),
                    "albumArtUrl": str(entry.get("albumArtUrl") or ""),
                    "durationMs": int(entry.get("durationMs") or 0),
                    "provider": entry.get("provider"),
                }
            )
        if normalized == self.autoplayPreview:
            return False
        self.autoplayPreview = normalized
        return True

    def register_skip_vote(self, member: Member) -> tuple[bool, int, int]:
        """Register a skip vote for the currently playing track."""
        votes = self.nowPlaying.skipVotes
        if member.memberId not in votes:
            votes.append(member.memberId)

        if self.permissions.allowGuestSkip == "anyone" or self.is_privileged(member):
            return True, len(votes), 1

        active = max(1, self.active_member_count())
        required = max(1, int((active * self.permissions.voteSkipRatio) + 0.9999))
        return len(votes) >= required, len(votes), required

    def visible_queue_for(self, member: Member | None) -> list[dict[str, Any]]:
        """Return queue items visible to member (pending items visible to privileged or requester)."""
        result: list[dict[str, Any]] = []
        privileged = member is not None and self.is_privileged(member)
        for item in self.queue:
            if item.status == "pending_approval":
                if member is None or privileged or item.addedBy == member.memberId:
                    result.append(item.to_dict())
            else:
                result.append(item.to_dict())
        return result

    def queue_payload(self, member: Member | None = None) -> dict[str, Any]:
        locked = self.locked_item()
        return {
            "revision": self.queueRevision,
            "items": self.visible_queue_for(member),
            "lockedItemId": locked.id if locked else None,
            "autoplayPreview": list(self.autoplayPreview),
        }

    def init_handoff(
        self,
        actor: Member,
        *,
        ttl_sec: int = DEFAULT_HANDOFF_TTL_SEC,
        now: float | None = None,
    ) -> HandoffSession:
        current = time.time() if now is None else now
        session = HandoffSession(
            token=secrets.token_urlsafe(24),
            createdBy=actor.memberId,
            createdAt=current,
            expiresAt=current + max(30, ttl_sec),
        )
        self.handoff = session
        return session

    def verify_handoff_token(self, token: str, *, now: float | None = None) -> bool:
        if self.handoff is None or not token:
            return False
        if self.handoff.completed or self.handoff.is_expired(now=now):
            return False
        return hmac.compare_digest(token.strip(), self.handoff.token)

    def export_handoff_bundle(
        self,
        handoff_token: str,
        *,
        now: float | None = None,
    ) -> dict[str, Any] | None:
        if not self.verify_handoff_token(handoff_token, now=now):
            return None
        assert self.handoff is not None
        self.handoff.exported = True
        return {
            "version": 1,
            "roomName": self.roomName,
            "roomCode": self.roomCode,
            "hostPin": self.hostPin,
            "tokenSecretHex": self._tokenSecret.hex(),
            "brokerRevokeToken": self.brokerRevokeToken,
            "permissions": self.permissions.to_dict(),
            "members": [
                {**m.to_dict(), "deviceId": m.deviceId, "clientIp": m.clientIp}
                for m in self.members.values()
            ],
            "bans": [b.to_storage_dict() for b in self.bans.values()],
            "queue": [i.to_dict() for i in self.queue],
            "queueRevision": self.queueRevision,
            "requestHistory": [i.to_dict() for i in self.requestHistory],
            "currentRequestedItem": (
                self.currentRequestedItem.to_dict() if self.currentRequestedItem is not None else None
            ),
            "nowPlaying": self.nowPlaying.to_dict(),
            "autoplayPreview": list(self.autoplayPreview),
        }

    def complete_handoff(
        self,
        handoff_token: str,
        new_tunnel_url: str,
        *,
        now: float | None = None,
    ) -> bool:
        if not self.verify_handoff_token(handoff_token, now=now):
            return False
        assert self.handoff is not None
        self.handoff.completed = True
        self.handoff.newTunnelUrl = new_tunnel_url
        return True

    @classmethod
    def from_handoff_bundle(
        cls,
        bundle: dict[str, Any],
        *,
        bans_path: str | Path | None = None,
        settings_path: str | Path | None = None,
    ) -> RoomState:
        state = cls(room_name=None, bans_path=bans_path, settings_path=settings_path)
        if bundle.get("roomName"):
            state.roomName = str(bundle["roomName"])
        state.roomCode = bundle.get("roomCode")
        if bundle.get("hostPin"):
            state.hostPin = str(bundle["hostPin"])
        secret_hex = bundle.get("tokenSecretHex")
        if isinstance(secret_hex, str) and secret_hex:
            state._tokenSecret = bytes.fromhex(secret_hex)
        state.brokerRevokeToken = bundle.get("brokerRevokeToken")
        if isinstance(bundle.get("permissions"), dict):
            state.permissions = Permissions.from_dict(bundle["permissions"])
        state.members = {}
        for raw_member in bundle.get("members") or []:
            if isinstance(raw_member, dict) and raw_member.get("memberId"):
                member = Member.from_dict(raw_member)
                state.members[member.memberId] = member
        state.queue = []
        for raw_item in bundle.get("queue") or []:
            if isinstance(raw_item, dict) and raw_item.get("id") and raw_item.get("trackUri"):
                item = QueueItem.from_dict(raw_item)
                # Reset previously locked items to queued so the new host's JIT feeder dispatches cleanly.
                if item.status == "locked":
                    item.status = "queued"
                    item.dispatchedAt = None
                state.queue.append(item)
        state._normalize_queue_order()
        state.queueRevision = int(bundle.get("queueRevision") or 0)
        state.requestHistory = [
            QueueItem.from_dict(raw_hist)
            for raw_hist in (bundle.get("requestHistory") or [])
            if isinstance(raw_hist, dict) and raw_hist.get("id") and raw_hist.get("trackUri")
        ][-MAX_REQUEST_HISTORY:]
        raw_cur = bundle.get("currentRequestedItem")
        if isinstance(raw_cur, dict) and raw_cur.get("id") and raw_cur.get("trackUri"):
            state.currentRequestedItem = QueueItem.from_dict(raw_cur)
        if isinstance(bundle.get("nowPlaying"), dict):
            state.nowPlaying = NowPlaying.from_dict(bundle["nowPlaying"])
        state.autoplayPreview = list(bundle.get("autoplayPreview") or [])
        for raw_ban in bundle.get("bans") or []:
            if isinstance(raw_ban, dict):
                rec = BanRecord.from_dict(raw_ban)
                state.bans[rec.banId] = rec
        return state

    def snapshot(self, member: Member | None = None) -> dict[str, Any]:
        host = self.current_host()
        locked = self.locked_item()
        now_ms = int(time.time() * 1000)
        return {
            "serverTimeMs": now_ms,
            "roomName": self.roomName,
            "roomCode": self.roomCode,
            "hostMemberId": host.memberId if host else None,
            "activeDeviceId": self.activeDeviceId,
            "activeDeviceName": self.activeDeviceName,
            "nowPlaying": self.nowPlaying.to_dict(now_ms=now_ms),
            "lyrics": self.lyrics.to_dict(),
            "permissions": self.permissions.to_dict(),
            "members": {mid: m.to_dict() for mid, m in self.members.items() if not m.isBanned},
            "queue": self.visible_queue_for(member),
            "queueRevision": self.queueRevision,
            "lockedItemId": locked.id if locked else None,
            "autoplayPreview": list(self.autoplayPreview),
        }
