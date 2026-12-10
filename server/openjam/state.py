"""In-memory room state, permissions, queue, and vote-to-skip logic for OpenJam."""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
from dataclasses import dataclass, field
from typing import Any, Literal

Role = Literal["host", "cohost", "guest"]
SkipMode = Literal["vote", "none", "anyone"]
QueueStatus = Literal["pending_approval", "queued", "dispatched"]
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


def _generate_pin() -> str:
    env_pin = os.environ.get("OPENJAM_HOST_PIN", "").strip()
    if env_pin:
        return env_pin
    return f"{secrets.randbelow(10000):04d}"


@dataclass
class Permissions:
    allowGuestQueue: bool = True
    requireApproval: bool = False
    allowGuestSkip: SkipMode = "vote"
    voteSkipRatio: float = 0.5
    allowGuestReorder: bool = False
    allowGuestVolume: bool = False
    blockExplicit: bool = False
    maxQueuedPerGuest: int = 5

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowGuestQueue": self.allowGuestQueue,
            "requireApproval": self.requireApproval,
            "allowGuestSkip": self.allowGuestSkip,
            "voteSkipRatio": self.voteSkipRatio,
            "allowGuestReorder": self.allowGuestReorder,
            "allowGuestVolume": self.allowGuestVolume,
            "blockExplicit": self.blockExplicit,
            "maxQueuedPerGuest": self.maxQueuedPerGuest,
        }


@dataclass
class Member:
    memberId: str
    displayName: str
    avatarColor: str
    role: Role = "guest"
    isBanned: bool = False
    lastSeenAt: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "memberId": self.memberId,
            "displayName": self.displayName,
            "avatarColor": self.avatarColor,
            "role": self.role,
            "isBanned": self.isBanned,
            "lastSeenAt": self.lastSeenAt,
        }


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
        }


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

    def touch(self) -> None:
        self.updatedAt = int(time.time() * 1000)

    def to_dict(self) -> dict[str, Any]:
        return {
            "trackUri": self.trackUri,
            "title": self.title,
            "artist": self.artist,
            "albumArtUrl": self.albumArtUrl,
            "durationMs": self.durationMs,
            "positionMs": self.positionMs,
            "isPlaying": self.isPlaying,
            "volumePercent": self.volumePercent,
            "skipVotes": list(self.skipVotes),
            "updatedAt": self.updatedAt,
        }


PIN_MAX_ATTEMPTS = 5
PIN_LOCKOUT_SEC = 300


class RoomState:
    """Thread/async-safe in-memory state for a single OpenJam room."""

    def __init__(self, room_name: str = "OpenJam Room") -> None:
        self.roomName: str = room_name
        self.roomCode: str | None = None
        self.hostPin: str = _generate_pin()
        self._tokenSecret: bytes = secrets.token_bytes(32)
        self.activeDeviceId: str | None = None
        self.activeDeviceName: str | None = None
        self.nowPlaying: NowPlaying = NowPlaying()
        self.permissions: Permissions = Permissions()
        self.members: dict[str, Member] = {}
        self.queue: list[QueueItem] = []
        self._pinFailures: dict[str, tuple[int, float]] = {}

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

    def join_guest(self, display_name: str) -> tuple[Member, str]:
        member_id = secrets.token_urlsafe(9)
        color = AVATAR_COLORS[secrets.randbelow(len(AVATAR_COLORS))]
        member = Member(
            memberId=member_id,
            displayName=display_name.strip()[:40] or "Guest",
            avatarColor=color,
            role="guest",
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

    def mark_track_started(self, track_uri: str | None) -> bool:
        """Pop the first matching dispatched item when playback moves to track_uri."""
        if not track_uri:
            return False
        for idx, item in enumerate(self.queue):
            if item.status == "dispatched" and item.trackUri == track_uri:
                self.queue.pop(idx)
                return True
        return False

    def verify_host_pin(self, pin: str, member_id: str | None = None) -> tuple[Member, str] | None:
        if not hmac.compare_digest(pin.strip(), self.hostPin):
            return None
        if member_id and member_id in self.members:
            member = self.members[member_id]
            if member.isBanned:
                return None
            member.role = "host"
            member.lastSeenAt = time.time()
        else:
            new_id = secrets.token_urlsafe(9)
            member = Member(
                memberId=new_id,
                displayName="Host",
                avatarColor="#007AFF",
                role="host",
            )
            self.members[new_id] = member
        return member, self.sign_token(member.memberId)

    def is_privileged(self, member: Member) -> bool:
        return member.role in ("host", "cohost")

    def active_member_count(self) -> int:
        return sum(1 for m in self.members.values() if not m.isBanned)

    def guest_queued_count(self, member_id: str) -> int:
        return sum(
            1
            for item in self.queue
            if item.addedBy == member_id and item.status in ("pending_approval", "queued")
        )

    def can_enqueue(self, member: Member, is_explicit: bool) -> str | None:
        """Return an error reason if member cannot enqueue, or None if allowed."""
        if member.isBanned:
            return "You are banned from this room"
        if not self.is_privileged(member):
            if not self.permissions.allowGuestQueue:
                return "Guest queueing is disabled"
            if self.permissions.blockExplicit and is_explicit:
                return "Explicit tracks are blocked in this room"
            if self.guest_queued_count(member.memberId) >= self.permissions.maxQueuedPerGuest:
                return f"Queue limit reached (max {self.permissions.maxQueuedPerGuest} tracks per guest)"
        return None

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
        )
        self.queue.append(item)
        return item

    def get_queue_item(self, item_id: str) -> QueueItem | None:
        for item in self.queue:
            if item.id == item_id:
                return item
        return None

    def remove_queue_item(self, item_id: str) -> bool:
        for idx, item in enumerate(self.queue):
            if item.id == item_id:
                self.queue.pop(idx)
                return True
        return False

    def reorder_queue(self, ordered_ids: list[str]) -> bool:
        by_id = {item.id: item for item in self.queue}
        if set(ordered_ids) != set(by_id.keys()) or len(ordered_ids) != len(self.queue):
            return False
        self.queue = [by_id[item_id] for item_id in ordered_ids]
        return True

    def sync_connect_queue(
        self,
        connect_entries: list[dict[str, Any]],
        *,
        now: float | None = None,
    ) -> bool:
        """Reconcile RoomState.queue with Spotify Connect's live next_tracks."""
        current_time = time.time() if now is None else now
        previous_serialized = [item.to_dict() for item in self.queue]

        pending_items = [item for item in self.queue if item.status == "pending_approval"]
        queued_items = [item for item in self.queue if item.status == "queued"]
        dispatched_pool = [item for item in self.queue if item.status == "dispatched"]
        used_indices: set[int] = set()

        def _claim_match(uid: str | None, track_uri: str) -> QueueItem | None:
            if uid:
                for idx, candidate in enumerate(dispatched_pool):
                    if idx not in used_indices and candidate.connectUid == uid:
                        used_indices.add(idx)
                        return candidate
            for idx, candidate in enumerate(dispatched_pool):
                if idx not in used_indices and candidate.trackUri == track_uri:
                    used_indices.add(idx)
                    return candidate
            return None

        reconciled: list[QueueItem] = []
        seen_ids: set[str] = set()

        for idx, entry in enumerate(connect_entries):
            track_uri = str(entry.get("trackUri") or "")
            if not track_uri:
                continue
            uid = entry.get("uid")
            uid_str = str(uid) if uid else None
            provider = entry.get("provider")
            provider_str = str(provider) if provider else None

            matched = _claim_match(uid_str, track_uri)
            if matched is not None:
                matched.connectUid = uid_str
                matched.provider = provider_str
                if not matched.title and entry.get("title"):
                    matched.title = str(entry["title"])
                if not matched.artist and entry.get("artist"):
                    matched.artist = str(entry["artist"])
                if not matched.albumArtUrl and entry.get("albumArtUrl"):
                    matched.albumArtUrl = str(entry["albumArtUrl"])
                if not matched.durationMs and entry.get("durationMs"):
                    matched.durationMs = int(entry["durationMs"])
                if not matched.isExplicit and entry.get("isExplicit"):
                    matched.isExplicit = bool(entry["isExplicit"])
                seen_ids.add(matched.id)
                reconciled.append(matched)
                continue

            base_id = f"connect:{uid_str}" if uid_str else f"connect:{idx}:{track_uri}"
            item_id = base_id if base_id not in seen_ids else f"{base_id}:{idx}"
            seen_ids.add(item_id)
            reconciled.append(
                QueueItem(
                    id=item_id,
                    trackUri=track_uri,
                    title=str(entry.get("title") or ""),
                    artist=str(entry.get("artist") or ""),
                    albumArtUrl=str(entry.get("albumArtUrl") or ""),
                    durationMs=int(entry.get("durationMs") or 0),
                    isExplicit=bool(entry.get("isExplicit", False)),
                    addedBy=SPOTIFY_QUEUE_ACTOR,
                    status="dispatched",
                    source="connect",
                    provider=provider_str,
                    connectUid=uid_str,
                )
            )

        # Keep recently dispatched OpenJam tracks briefly until Connect echoes them.
        for idx, candidate in enumerate(dispatched_pool):
            if idx in used_indices or candidate.source != "openjam":
                continue
            if candidate.trackUri == self.nowPlaying.trackUri:
                continue
            if candidate.dispatchedAt is not None and (current_time - candidate.dispatchedAt) < 6.0:
                reconciled.append(candidate)

        self.queue = reconciled + queued_items + pending_items
        return [item.to_dict() for item in self.queue] != previous_serialized

    def register_skip_vote(self, member: Member) -> tuple[bool, int, int]:
        """Register a skip vote for the currently playing track.

        Returns (should_skip, current_votes, required_votes).
        """
        votes = self.nowPlaying.skipVotes
        if member.memberId not in votes:
            votes.append(member.memberId)

        if self.permissions.allowGuestSkip == "anyone" or self.is_privileged(member):
            return True, len(votes), 1

        active = max(1, self.active_member_count())
        required = max(1, int((active * self.permissions.voteSkipRatio) + 0.9999))
        return len(votes) >= required, len(votes), required

    def snapshot(self) -> dict[str, Any]:
        return {
            "roomName": self.roomName,
            "roomCode": self.roomCode,
            "activeDeviceId": self.activeDeviceId,
            "activeDeviceName": self.activeDeviceName,
            "nowPlaying": self.nowPlaying.to_dict(),
            "permissions": self.permissions.to_dict(),
            "members": {mid: m.to_dict() for mid, m in self.members.items() if not m.isBanned},
            "queue": [item.to_dict() for item in self.queue],
        }
