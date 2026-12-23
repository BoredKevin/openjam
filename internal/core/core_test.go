package core

import (
	"path/filepath"
	"testing"
	"time"
)

func newTestState(t *testing.T) *RoomState {
	t.Helper()
	dir := t.TempDir()
	return NewRoomState(Options{
		RoomName:     "Test Jam",
		HostPin:      "4321",
		BansPath:     filepath.Join(dir, "bans.json"),
		SettingsPath: filepath.Join(dir, "settings.json"),
	})
}

func TestLockedTrackImmutability(t *testing.T) {
	s := newTestState(t)
	host, _, ok := s.VerifyHostPin("4321", "")
	if !ok {
		t.Fatal("expected valid host pin")
	}
	guest, _ := s.JoinGuest("Alice", "dev-1", "1.1.1.1")
	cohost, _ := s.JoinGuest("Bob", "dev-2", "2.2.2.2")
	cohost, _ = s.SetMemberRole(cohost.MemberID, RoleCohost)

	locked := s.AddToQueue(QueueItem{TrackURI: "spotify:track:1", Title: "One", AddedBy: guest.MemberID})
	locked, ok = s.MarkItemLocked(locked.ID, 100)
	if !ok || locked.Status != QueueStatusLocked {
		t.Fatalf("expected locked item, got %+v", locked)
	}
	queued := s.AddToQueue(QueueItem{TrackURI: "spotify:track:2", Title: "Two", AddedBy: guest.MemberID})

	// No role can delete a locked track.
	for _, actor := range []Member{host, cohost, guest} {
		dec := s.Authorize(actor, ActionQueueDelete, AuthzOptions{Item: &locked})
		if dec.Allowed || dec.StatusCode != 409 {
			t.Fatalf("role %s delete locked: expected 409 denied, got %+v", actor.Role, dec)
		}
	}

	// RemoveQueueItem also refuses locked items.
	if _, ok := s.RemoveQueueItem(locked.ID); ok {
		t.Fatal("RemoveQueueItem must not delete locked track")
	}

	// ClearQueue preserves locked head item while removing unlocked queued items.
	removed := s.ClearQueue(true)
	if removed != 1 {
		t.Fatalf("expected 1 item cleared, got %d", removed)
	}
	if _, ok := s.GetQueueItem(locked.ID); !ok {
		t.Fatal("locked item should still be present after ClearQueue")
	}
	if _, ok := s.GetQueueItem(queued.ID); ok {
		t.Fatal("queued item should have been removed by ClearQueue")
	}
}

func TestAuthzPoliciesTable(t *testing.T) {
	s := newTestState(t)
	host, _, _ := s.VerifyHostPin("4321", "")
	cohost, _ := s.JoinGuest("Co", "d-co", "1.1.1.2")
	cohost, _ = s.SetMemberRole(cohost.MemberID, RoleCohost)
	guest, _ := s.JoinGuest("Gu", "d-gu", "1.1.1.3")
	muted, _ := s.JoinGuest("Mu", "d-mu", "1.1.1.4")
	muted, _ = s.SetMemberMuted(muted.MemberID, true)
	banned := guest
	banned.IsBanned = true

	s.UpdatePermissions(func(p *Permissions) {
		p.BlockExplicit = true
		p.MaxQueuedPerGuest = 1
		p.AllowGuestReorder = false
		p.AllowGuestVolume = false
		p.AllowGuestSkip = SkipModeVote
	})

	existing := s.AddToQueue(QueueItem{TrackURI: "spotify:track:dup", Title: "Dup", AddedBy: guest.MemberID})
	pending := s.AddToQueue(QueueItem{TrackURI: "spotify:track:pend", Title: "Pend", AddedBy: cohost.MemberID, Status: QueueStatusPending})

	tests := []struct {
		name   string
		actor  Member
		action Action
		opts   AuthzOptions
		allow  bool
		status int
	}{
		{"banned denied 401", banned, ActionQueueRead, AuthzOptions{}, false, 401},
		{"muted guest cannot queue", muted, ActionQueueCreate, AuthzOptions{TrackURI: "spotify:track:x"}, false, 403},
		{"explicit blocked for guest", guest, ActionQueueCreate, AuthzOptions{TrackURI: "spotify:track:e", IsExplicit: true}, false, 403},
		{"guest max queue reached", guest, ActionQueueCreate, AuthzOptions{TrackURI: "spotify:track:y"}, false, 403},
		{"duplicate blocked for host", host, ActionQueueCreate, AuthzOptions{TrackURI: "spotify:track:dup"}, false, 409},
		{"guest cannot reorder", guest, ActionQueueReorder, AuthzOptions{Item: &existing}, false, 403},
		{"cohost can reorder", cohost, ActionQueueReorder, AuthzOptions{Item: &existing}, true, 0},
		{"guest cannot play next", guest, ActionQueuePlayNext, AuthzOptions{Item: &existing}, false, 403},
		{"cohost can approve pending", cohost, ActionQueueApprove, AuthzOptions{Item: &pending}, true, 0},
		{"cohost cannot approve queued", cohost, ActionQueueApprove, AuthzOptions{Item: &existing}, false, 409},
		{"guest can delete own unlocked", guest, ActionQueueDelete, AuthzOptions{Item: &existing}, true, 0},
		{"cohost cannot promote", cohost, ActionMemberPromote, AuthzOptions{TargetMember: &guest}, false, 403},
		{"host can promote", host, ActionMemberPromote, AuthzOptions{TargetMember: &guest}, true, 0},
		{"cohost cannot kick host", cohost, ActionMemberKick, AuthzOptions{TargetMember: &host}, false, 403},
		{"cohost cannot kick cohost", cohost, ActionMemberKick, AuthzOptions{TargetMember: &cohost}, false, 403},
		{"host cannot transfer to self", host, ActionHostTransfer, AuthzOptions{TargetMember: &host}, false, 400},
		{"host can handoff", host, ActionHostHandoff, AuthzOptions{}, true, 0},
		{"cohost cannot handoff", cohost, ActionHostHandoff, AuthzOptions{}, false, 403},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			dec := s.Authorize(tc.actor, tc.action, tc.opts)
			if dec.Allowed != tc.allow {
				t.Fatalf("got allowed=%v (%s), want %v", dec.Allowed, dec.Reason, tc.allow)
			}
			if !tc.allow && tc.status != 0 && dec.StatusCode != tc.status {
				t.Fatalf("got status=%d, want %d", dec.StatusCode, tc.status)
			}
		})
	}
}

func TestQueueReorderConflictAndStaleLock(t *testing.T) {
	s := newTestState(t)
	a := s.AddToQueue(QueueItem{TrackURI: "spotify:track:a", AddedBy: "u1"})
	b := s.AddToQueue(QueueItem{TrackURI: "spotify:track:b", AddedBy: "u1"})

	wrong := 999
	if _, ok, conflict := s.ReorderQueue([]string{b.ID, a.ID}, &wrong, "u1"); ok || !conflict {
		t.Fatalf("expected revision conflict, got ok=%v conflict=%v", ok, conflict)
	}

	rev := s.QueuePayload(nil).Revision
	if newRev, ok, conflict := s.ReorderQueue([]string{b.ID, a.ID}, &rev, "u1"); !ok || conflict || newRev != rev+1 {
		t.Fatalf("unexpected reorder result: rev=%d ok=%v conflict=%v", newRev, ok, conflict)
	}

	// Lock head item and ensure stale-lock recovery unlocks after StaleLockTimeoutSec.
	s.MarkItemLocked(b.ID, 100)
	if _, ok := s.UnlockStaleLockedItem(120); ok {
		t.Fatal("should not unlock before timeout")
	}
	unlocked, ok := s.UnlockStaleLockedItem(100 + StaleLockTimeoutSec + 1)
	if !ok || unlocked.Status != QueueStatusQueued {
		t.Fatalf("expected stale lock recovery, got %+v ok=%v", unlocked, ok)
	}
}

func TestPinLockoutBansAndHandoff(t *testing.T) {
	s := newTestState(t)
	for i := 0; i < PinMaxAttempts; i++ {
		s.RecordPinFailure("9.9.9.9")
	}
	if rem := s.CheckPinLockout("9.9.9.9"); rem <= 0 {
		t.Fatal("expected IP lockout after max PIN failures")
	}
	s.ClearPinFailures("9.9.9.9")
	if rem := s.CheckPinLockout("9.9.9.9"); rem != 0 {
		t.Fatal("expected lockout cleared")
	}

	guest, token := s.JoinGuest("Eve", "dev-eve", "5.5.5.5")
	if _, ok := s.VerifyToken(token); !ok {
		t.Fatal("expected valid guest token")
	}

	ban, ok := s.PermabanMember(guest.MemberID, "host", "spam", true)
	if !ok {
		t.Fatal("expected ban to succeed")
	}
	if _, ok := s.VerifyToken(token); ok {
		t.Fatal("banned member token must fail verification")
	}
	if _, found := s.FindActiveBan("dev-eve", ""); !found {
		t.Fatal("expected active ban match by device ID")
	}
	if !s.DeleteBan(ban.BanID) {
		t.Fatal("expected DeleteBan to succeed")
	}

	// Handoff preserves room code, tokens, and queue across instances.
	host, hostToken, _ := s.VerifyHostPin("4321", "")
	s.SetRoomRegistration("482915", "revoke-abc")
	s.AddToQueue(QueueItem{TrackURI: "spotify:track:h", AddedBy: host.MemberID})
	sess := s.InitHandoff(host.MemberID, 60)
	bundle, ok := s.ExportHandoffBundle(sess.Token)
	if !ok {
		t.Fatal("expected handoff bundle export")
	}

	dir := t.TempDir()
	s2 := RoomStateFromHandoffBundle(bundle, Options{
		BansPath:     filepath.Join(dir, "bans.json"),
		SettingsPath: filepath.Join(dir, "settings.json"),
	})
	if s2.RoomCode() != "482915" {
		t.Fatalf("expected room code 482915, got %q", s2.RoomCode())
	}
	if _, ok := s2.VerifyToken(hostToken); !ok {
		t.Fatal("expected host token to stay valid on new host")
	}
	if !s.CompleteHandoff(sess.Token) {
		t.Fatal("expected handoff token completion")
	}
	if s.VerifyHandoffToken(sess.Token) {
		t.Fatal("handoff token must be single-use")
	}
}

func TestNowPlayingProjection(t *testing.T) {
	now := time.Now().UnixMilli()
	np := NowPlaying{
		DurationMs: 180000,
		PositionMs: 10000,
		IsPlaying:  true,
		UpdatedAt:  now - 2500,
	}
	got := np.LivePositionMS(now)
	if got != 12500 {
		t.Fatalf("expected projected position 12500, got %d", got)
	}
	np.PositionMs = 179000
	if clamped := np.LivePositionMS(now); clamped != 180000 {
		t.Fatalf("expected clamped position 180000, got %d", clamped)
	}
}
