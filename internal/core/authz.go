package core

import "fmt"

// Action enumerates every policy-gated operation in OpenJam.
type Action string

const (
	ActionQueueRead         Action = "queue:read"
	ActionQueueCreate       Action = "queue:create"
	ActionQueueReorder      Action = "queue:reorder"
	ActionQueueMove         Action = "queue:move"
	ActionQueuePlayNext     Action = "queue:play_next"
	ActionQueueApprove      Action = "queue:approve"
	ActionQueueReject       Action = "queue:reject"
	ActionQueueDelete       Action = "queue:delete"
	ActionQueueClear        Action = "queue:clear"
	ActionPlaybackControl   Action = "playback:control"
	ActionPlaybackVoteSkip  Action = "playback:vote_skip"
	ActionPermissionsUpdate Action = "permissions:update"
	ActionDeviceSelect      Action = "device:select"
	ActionMemberPromote     Action = "member:promote"
	ActionMemberDemote      Action = "member:demote"
	ActionMemberKick        Action = "member:kick"
	ActionMemberBan         Action = "member:ban"
	ActionMemberUnban       Action = "member:unban"
	ActionBansRead          Action = "bans:read"
	ActionMemberMute        Action = "member:mute"
	ActionMemberUnmute      Action = "member:unmute"
	ActionHostTransfer      Action = "host:transfer"
	ActionHostHandoff       Action = "host:handoff"
)

// AuthzOptions carries context for evaluating a policy decision.
type AuthzOptions struct {
	Item           *QueueItem
	TargetMember   *Member
	TrackURI       string
	IsExplicit     bool
	PlaybackAction string
}

// Decision is the outcome of Authorize.
type Decision struct {
	Allowed    bool
	Reason     string
	StatusCode int
}

func allow() Decision { return Decision{Allowed: true} }

func deny(reason string, status int) Decision {
	if status == 0 {
		status = 403
	}
	return Decision{Allowed: false, Reason: reason, StatusCode: status}
}

// Authorize evaluates whether actor may perform action on state.
// Caller must hold state.mu (at least RLock).
func (s *RoomState) authorizeLocked(actor Member, action Action, opts AuthzOptions) Decision {
	if actor.IsBanned {
		return deny("You are banned from this room", 401)
	}

	privileged := isPrivileged(actor)
	isHost := actor.Role == RoleHost
	perms := s.permissions

	switch action {
	case ActionQueueRead:
		return allow()

	case ActionQueueCreate:
		if actor.IsMuted && !privileged {
			return deny("You are muted from adding tracks to the queue", 403)
		}
		if !privileged {
			if !perms.AllowGuestQueue {
				return deny("Guest queueing is disabled", 403)
			}
			if perms.BlockExplicit && opts.IsExplicit {
				return deny("Explicit tracks are blocked in this room", 403)
			}
			if s.guestQueuedCountLocked(actor.MemberID) >= perms.MaxQueuedPerGuest {
				return deny(fmt.Sprintf("Queue limit reached (max %d tracks per guest)", perms.MaxQueuedPerGuest), 403)
			}
		}
		if opts.TrackURI != "" && !perms.AllowDuplicateTracks && s.hasDuplicateTrackLocked(opts.TrackURI) {
			return deny("This track is already in the queue or playing", 409)
		}
		return allow()

	case ActionQueueReorder, ActionQueueMove:
		if opts.Item != nil && opts.Item.Status != QueueStatusQueued {
			return deny("Only unlocked queued tracks can be moved", 409)
		}
		if privileged || perms.AllowGuestReorder {
			return allow()
		}
		return deny("Guest queue reordering is disabled", 403)

	case ActionQueuePlayNext:
		if !privileged {
			return deny("Host or co-host privileges required", 403)
		}
		if opts.Item != nil && opts.Item.Status != QueueStatusQueued {
			return deny("Only unlocked queued tracks can be moved to Play Next", 409)
		}
		return allow()

	case ActionQueueApprove, ActionQueueReject:
		if !privileged {
			return deny("Host or co-host privileges required", 403)
		}
		if opts.Item != nil && opts.Item.Status != QueueStatusPending {
			return deny("Track is not pending approval", 409)
		}
		return allow()

	case ActionQueueDelete:
		if opts.Item == nil {
			return deny("Queue item not found", 404)
		}
		// Locked tracks are strictly immutable for every role once dispatched to Spotify.
		if opts.Item.Status == QueueStatusLocked {
			return deny("Track is already queued on the speaker and cannot be removed", 409)
		}
		if privileged {
			return allow()
		}
		if !perms.AllowGuestDeleteOwn {
			return deny("Guests are not allowed to remove queued tracks", 403)
		}
		if opts.Item.AddedBy != actor.MemberID {
			return deny("You can only remove tracks you added", 403)
		}
		return allow()

	case ActionQueueClear:
		if privileged {
			return allow()
		}
		return deny("Host or co-host privileges required", 403)

	case ActionPlaybackVoteSkip:
		if !privileged && perms.AllowGuestSkip == SkipModeNone {
			return deny("Guest skip voting is disabled", 403)
		}
		return allow()

	case ActionPlaybackControl:
		if privileged {
			return allow()
		}
		if opts.PlaybackAction == "volume" && perms.AllowGuestVolume {
			return allow()
		}
		if opts.PlaybackAction == "next" && perms.AllowGuestSkip == SkipModeAnyone {
			return allow()
		}
		return deny("Playback control requires host or co-host privileges", 403)

	case ActionPermissionsUpdate, ActionDeviceSelect, ActionBansRead, ActionMemberUnban:
		if privileged {
			return allow()
		}
		return deny("Host or co-host privileges required", 403)

	case ActionMemberPromote, ActionMemberDemote:
		if !isHost {
			return deny("Only the host can promote or demote members", 403)
		}
		if opts.TargetMember == nil {
			return deny("Member not found", 404)
		}
		if opts.TargetMember.Role == RoleHost {
			return deny("Cannot modify the room host", 403)
		}
		return allow()

	case ActionMemberKick, ActionMemberBan, ActionMemberMute, ActionMemberUnmute:
		if !privileged {
			return deny("Host or co-host privileges required", 403)
		}
		if opts.TargetMember == nil {
			return deny("Member not found", 404)
		}
		if opts.TargetMember.Role == RoleHost {
			return deny("Cannot modify the room host", 403)
		}
		if actor.Role == RoleCohost && opts.TargetMember.Role == RoleCohost {
			return deny("Co-hosts cannot moderate other co-hosts", 403)
		}
		return allow()

	case ActionHostTransfer:
		if !isHost {
			return deny("Only the current host can transfer host ownership", 403)
		}
		if opts.TargetMember == nil || opts.TargetMember.IsBanned {
			return deny("Target member not found", 404)
		}
		if opts.TargetMember.MemberID == actor.MemberID {
			return deny("You are already the host", 400)
		}
		return allow()

	case ActionHostHandoff:
		if !isHost {
			return deny("Only the current host can initiate a server handoff", 403)
		}
		return allow()

	default:
		return deny(fmt.Sprintf("Unsupported action: %s", action), 403)
	}
}

// Authorize acquires a read lock and evaluates actor's permission for action.
func (s *RoomState) Authorize(actor Member, action Action, opts AuthzOptions) Decision {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.authorizeLocked(actor, action, opts)
}

func isPrivileged(m Member) bool {
	return m.Role == RoleHost || m.Role == RoleCohost
}
