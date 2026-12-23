package core

import "crypto/subtle"

// HandoffBundle captures full room state for seamless cross-machine host takeover.
type HandoffBundle struct {
	RoomName          string            `json:"roomName"`
	RoomCode          string            `json:"roomCode"`
	BrokerRevokeToken string            `json:"brokerRevokeToken"`
	HostPin           string            `json:"hostPin"`
	SigningSecret     []byte            `json:"signingSecret"`
	NowPlaying        NowPlaying        `json:"nowPlaying"`
	Lyrics            LyricsState       `json:"lyrics"`
	Permissions       Permissions       `json:"permissions"`
	Members           map[string]Member `json:"members"`
	Queue             []QueueItem       `json:"queue"`
	QueueRevision     int               `json:"queueRevision"`
	AutoplayPreview   []AutoplayTrack   `json:"autoplayPreview"`
}

// InitHandoff creates a one-time handoff session expiring in ttlSec.
func (s *RoomState) InitHandoff(actorID string, ttlSec float64) HandoffSession {
	if ttlSec <= 0 {
		ttlSec = DefaultHandoffTTLSec
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := nowSec()
	sess := HandoffSession{
		Token:     randomHex(16),
		CreatedAt: now,
		ExpiresAt: now + ttlSec,
		CreatedBy: actorID,
	}
	s.handoff = &sess
	return sess
}

// VerifyHandoffToken checks a presented handoff token in constant time.
func (s *RoomState) VerifyHandoffToken(token string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.handoff == nil || s.handoff.IsExpired(nowSec()) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(token), []byte(s.handoff.Token)) == 1
}

// ExportHandoffBundle serializes room state if token is valid.
func (s *RoomState) ExportHandoffBundle(token string) (HandoffBundle, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.handoff == nil || s.handoff.IsExpired(nowSec()) {
		return HandoffBundle{}, false
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(s.handoff.Token)) != 1 {
		return HandoffBundle{}, false
	}
	members := make(map[string]Member, len(s.members))
	for id, m := range s.members {
		members[id] = *m
	}
	queue := make([]QueueItem, len(s.queue))
	for i, q := range s.queue {
		queue[i] = q.Clone()
	}
	preview := make([]AutoplayTrack, len(s.autoplayPreview))
	copy(preview, s.autoplayPreview)
	secret := make([]byte, len(s.signingSecret))
	copy(secret, s.signingSecret)
	return HandoffBundle{
		RoomName:          s.roomName,
		RoomCode:          s.roomCode,
		BrokerRevokeToken: s.brokerRevokeToken,
		HostPin:           s.hostPin,
		SigningSecret:     secret,
		NowPlaying:        s.nowPlaying.Projected(0),
		Lyrics:            s.lyrics,
		Permissions:       s.permissions,
		Members:           members,
		Queue:             queue,
		QueueRevision:     s.queueRevision,
		AutoplayPreview:   preview,
	}, true
}

// CompleteHandoff consumes the one-time handoff token.
func (s *RoomState) CompleteHandoff(token string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.handoff == nil || s.handoff.IsExpired(nowSec()) {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(s.handoff.Token)) != 1 {
		return false
	}
	s.handoff = nil
	return true
}

// RoomStateFromHandoffBundle reconstructs a live RoomState preserving tokens, code, and queue.
func RoomStateFromHandoffBundle(b HandoffBundle, opts Options) *RoomState {
	s := NewRoomState(Options{
		HostPin:      b.HostPin,
		BansPath:     opts.BansPath,
		SettingsPath: opts.SettingsPath,
	})
	s.mu.Lock()
	defer s.mu.Unlock()
	if b.RoomName != "" {
		s.roomName = b.RoomName
	}
	s.roomCode = b.RoomCode
	s.brokerRevokeToken = b.BrokerRevokeToken
	if len(b.SigningSecret) > 0 {
		s.signingSecret = make([]byte, len(b.SigningSecret))
		copy(s.signingSecret, b.SigningSecret)
	}
	s.nowPlaying = b.NowPlaying
	s.lyrics = b.Lyrics
	s.permissions = b.Permissions
	s.members = make(map[string]*Member, len(b.Members))
	for id, m := range b.Members {
		cp := m
		s.members[id] = &cp
	}
	s.queue = make([]QueueItem, len(b.Queue))
	for i, q := range b.Queue {
		s.queue[i] = q.Clone()
	}
	s.queueRevision = b.QueueRevision
	s.autoplayPreview = make([]AutoplayTrack, len(b.AutoplayPreview))
	copy(s.autoplayPreview, b.AutoplayPreview)
	return s
}
