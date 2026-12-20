"""Centralized role- and policy-based authorization (AuthZ) for OpenJam."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from .state import Member, QueueItem, RoomState

AuthzAction = Literal[
    "queue:read",
    "queue:create",
    "queue:reorder",
    "queue:move",
    "queue:play_next",
    "queue:approve",
    "queue:reject",
    "queue:delete",
    "queue:clear",
    "playback:control",
    "playback:vote_skip",
    "permissions:update",
    "device:select",
    "member:promote",
    "member:demote",
    "member:kick",
    "member:ban",
    "member:unban",
    "bans:read",
    "member:mute",
    "member:unmute",
    "host:transfer",
    "host:handoff",
]


@dataclass(frozen=True)
class AuthzDecision:
    allowed: bool
    reason: str | None = None
    status_code: int = 403


def _allow() -> AuthzDecision:
    return AuthzDecision(allowed=True)


def _deny(reason: str, status_code: int = 403) -> AuthzDecision:
    return AuthzDecision(allowed=False, reason=reason, status_code=status_code)


def authorize(
    state: RoomState,
    actor: Member,
    action: AuthzAction,
    *,
    item: QueueItem | None = None,
    target_member: Member | None = None,
    track_uri: str | None = None,
    is_explicit: bool = False,
    playback_action: str | None = None,
) -> AuthzDecision:
    """Evaluate whether actor is authorized to perform action in state."""
    if actor.isBanned:
        return _deny("You are banned from this room", status_code=401)

    privileged = state.is_privileged(actor)
    is_host = actor.role == "host"
    perms = state.permissions

    if action == "queue:read":
        return _allow()

    if action == "queue:create":
        if actor.isMuted and not privileged:
            return _deny("You are muted from adding tracks to the queue")
        if not privileged:
            if not perms.allowGuestQueue:
                return _deny("Guest queueing is disabled")
            if perms.blockExplicit and is_explicit:
                return _deny("Explicit tracks are blocked in this room")
            if state.guest_queued_count(actor.memberId) >= perms.maxQueuedPerGuest:
                return _deny(
                    f"Queue limit reached (max {perms.maxQueuedPerGuest} tracks per guest)"
                )
        if track_uri and not perms.allowDuplicateTracks and state.has_duplicate_track(track_uri):
            return _deny("This track is already in the queue or playing", status_code=409)
        return _allow()

    if action in ("queue:reorder", "queue:move"):
        if item is not None and item.status != "queued":
            return _deny("Only unlocked queued tracks can be moved", status_code=409)
        if privileged or perms.allowGuestReorder:
            return _allow()
        return _deny("Guest queue reordering is disabled")

    if action == "queue:play_next":
        if not privileged:
            return _deny("Host or co-host privileges required")
        if item is not None and item.status != "queued":
            return _deny("Only unlocked queued tracks can be moved to Play Next", status_code=409)
        return _allow()

    if action in ("queue:approve", "queue:reject"):
        if not privileged:
            return _deny("Host or co-host privileges required")
        if item is not None and item.status != "pending_approval":
            return _deny("Track is not pending approval", status_code=409)
        return _allow()

    if action == "queue:delete":
        if item is None:
            return _deny("Queue item not found", status_code=404)
        if privileged:
            return _allow()
        if item.status == "locked":
            return _deny("Track is already queued on the speaker and cannot be removed by guests")
        if not perms.allowGuestDeleteOwn:
            return _deny("Guests are not allowed to remove queued tracks")
        if item.addedBy != actor.memberId:
            return _deny("You can only remove tracks you added")
        return _allow()

    if action == "queue:clear":
        if privileged:
            return _allow()
        return _deny("Host or co-host privileges required")

    if action == "playback:vote_skip":
        if not privileged and perms.allowGuestSkip == "none":
            return _deny("Guest skip voting is disabled")
        return _allow()

    if action == "playback:control":
        if privileged:
            return _allow()
        if playback_action == "volume" and perms.allowGuestVolume:
            return _allow()
        if playback_action == "next" and perms.allowGuestSkip == "anyone":
            return _allow()
        return _deny("Playback control requires host or co-host privileges")

    if action in ("permissions:update", "device:select", "bans:read", "member:unban"):
        if privileged:
            return _allow()
        return _deny("Host or co-host privileges required")

    if action in ("member:promote", "member:demote"):
        if not is_host:
            return _deny("Only the host can promote or demote members")
        if target_member is None:
            return _deny("Member not found", status_code=404)
        if target_member.role == "host":
            return _deny("Cannot modify the room host")
        return _allow()

    if action in ("member:kick", "member:ban", "member:mute", "member:unmute"):
        if not privileged:
            return _deny("Host or co-host privileges required")
        if target_member is None:
            return _deny("Member not found", status_code=404)
        if target_member.role == "host":
            return _deny("Cannot modify the room host")
        if actor.role == "cohost" and target_member.role == "cohost":
            return _deny("Co-hosts cannot moderate other co-hosts")
        return _allow()

    if action == "host:transfer":
        if not is_host:
            return _deny("Only the current host can transfer host ownership")
        if target_member is None or target_member.isBanned:
            return _deny("Target member not found", status_code=404)
        if target_member.memberId == actor.memberId:
            return _deny("You are already the host", status_code=400)
        return _allow()

    if action == "host:handoff":
        if not is_host:
            return _deny("Only the current host can initiate a server handoff")
        return _allow()

    return _deny(f"Unsupported action: {action}")
