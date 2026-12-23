package core

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/BoredKevin/openjam/internal/atomicfile"
)

// Options configures a new RoomState instance.
type Options struct {
	RoomName     string
	HostPin      string
	BansPath     string
	SettingsPath string
}

// DefaultConfigDir returns ~/.openjam.
func DefaultConfigDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ".openjam"
	}
	return filepath.Join(home, ".openjam")
}

// RoomState is the thread-safe authoritative state of an OpenJam room.
type RoomState struct {
	mu sync.RWMutex

	roomName          string
	roomCode          string
	brokerRevokeToken string
	hostPin           string
	signingSecret     []byte
	bansPath          string
	settingsPath      string

	activeDeviceID   string
	activeDeviceName string
	devices          []Device
	nowPlaying       NowPlaying
	lyrics           LyricsState
	permissions      Permissions
	members          map[string]*Member
	queue            []QueueItem
	queueRevision    int
	autoplayPreview  []AutoplayTrack
	bans             map[string]BanRecord
	pinFailures      map[string][]float64
	handoff          *HandoffSession
}

// NewRoomState initializes a RoomState, loading persisted settings and bans if present.
func NewRoomState(opts Options) *RoomState {
	dir := DefaultConfigDir()
	bansPath := opts.BansPath
	if bansPath == "" {
		bansPath = filepath.Join(dir, "bans.json")
	}
	settingsPath := opts.SettingsPath
	if settingsPath == "" {
		settingsPath = filepath.Join(dir, "settings.json")
	}
	pin := strings.TrimSpace(opts.HostPin)
	if pin == "" {
		pin = strings.TrimSpace(os.Getenv("OPENJAM_HOST_PIN"))
	}
	if pin == "" {
		pin = generatePin()
	}

	secret := make([]byte, 32)
	_, _ = rand.Read(secret)

	s := &RoomState{
		roomName:      "OpenJam Room",
		hostPin:       pin,
		signingSecret: secret,
		bansPath:      bansPath,
		settingsPath:  settingsPath,
		nowPlaying:    DefaultNowPlaying(),
		lyrics:        DefaultLyricsState(),
		permissions:   DefaultPermissions(),
		members:       make(map[string]*Member),
		queue:         []QueueItem{},
		autoplayPreview: []AutoplayTrack{},
		bans:          make(map[string]BanRecord),
		pinFailures:   make(map[string][]float64),
	}

	s.loadSettingsLocked()
	s.loadBansLocked()

	if trimmed := strings.TrimSpace(opts.RoomName); trimmed != "" {
		s.roomName = trimmed
		_ = s.saveSettingsLocked()
	}
	return s
}

func generatePin() string {
	n, err := rand.Int(rand.Reader, big.NewInt(10000))
	if err != nil {
		return "1234"
	}
	return fmt.Sprintf("%04d", n.Int64())
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func nowSec() float64 {
	return float64(time.Now().UnixNano()) / 1e9
}

// HostPin returns the current 4-digit host verification PIN.
func (s *RoomState) HostPin() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.hostPin
}

// RoomCode returns the active 6-digit room code (empty in local mode).
func (s *RoomState) RoomCode() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.roomCode
}

// SetRoomRegistration records the active room code and broker revoke token.
func (s *RoomState) SetRoomRegistration(code, revokeToken string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roomCode = code
	s.brokerRevokeToken = revokeToken
}

// RoomName returns the configured room display name.
func (s *RoomState) RoomName() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.roomName
}

// SignToken returns an HMAC-SHA256 bearer token bound to memberID.
func (s *RoomState) SignToken(memberID string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.signTokenLocked(memberID)
}

func (s *RoomState) signTokenLocked(memberID string) string {
	mac := hmac.New(sha256.New, s.signingSecret)
	mac.Write([]byte(memberID))
	return memberID + "." + hex.EncodeToString(mac.Sum(nil))
}

// VerifyToken validates a member token and returns a copy of the active, non-banned member.
func (s *RoomState) VerifyToken(token string) (Member, bool) {
	memberID, sig, ok := strings.Cut(token, ".")
	if !ok || memberID == "" || sig == "" {
		return Member{}, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	mac := hmac.New(sha256.New, s.signingSecret)
	mac.Write([]byte(memberID))
	expected := hex.EncodeToString(mac.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(sig), []byte(expected)) != 1 {
		return Member{}, false
	}
	m, exists := s.members[memberID]
	if !exists || m.IsBanned {
		return Member{}, false
	}
	return *m, true
}

func (s *RoomState) loadSettingsLocked() {
	data, err := os.ReadFile(s.settingsPath)
	if err != nil {
		return
	}
	var payload struct {
		RoomName    string          `json:"roomName"`
		Permissions json.RawMessage `json:"permissions"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return
	}
	if name := strings.TrimSpace(payload.RoomName); name != "" {
		s.roomName = name
	}
	if len(payload.Permissions) > 0 {
		var perms Permissions
		perms = DefaultPermissions()
		if err := json.Unmarshal(payload.Permissions, &perms); err == nil {
			perms.GlobalLyricsOffsetMs = 0 // session-only
			s.permissions = perms
		}
	}
}

func (s *RoomState) saveSettingsLocked() error {
	payload := map[string]any{
		"roomName":    s.roomName,
		"permissions": s.permissions.Persisted(),
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	return atomicfile.Write(s.settingsPath, append(data, '\n'))
}

func (s *RoomState) loadBansLocked() {
	data, err := os.ReadFile(s.bansPath)
	if err != nil {
		return
	}
	var raw map[string]BanRecord
	if err := json.Unmarshal(data, &raw); err == nil {
		s.bans = raw
	}
}

func (s *RoomState) saveBansLocked() error {
	data, err := json.MarshalIndent(s.bans, "", "  ")
	if err != nil {
		return err
	}
	return atomicfile.Write(s.bansPath, append(data, '\n'))
}

// FindActiveBan returns a matching ban by deviceID or clientIP.
func (s *RoomState) FindActiveBan(deviceID, clientIP string) (BanRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, b := range s.bans {
		if deviceID != "" && b.DeviceID != "" && b.DeviceID == deviceID {
			return b, true
		}
		if b.BanIP && clientIP != "" && b.ClientIP != "" && b.ClientIP == clientIP {
			return b, true
		}
	}
	return BanRecord{}, false
}

// JoinGuest creates a new guest member and signed token.
func (s *RoomState) JoinGuest(displayName, deviceID, clientIP string) (Member, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	name := strings.TrimSpace(displayName)
	if name == "" {
		name = "Guest"
	}
	if len(name) > 48 {
		name = name[:48]
	}
	id := "m-" + randomHex(6)
	color := AvatarColors[len(s.members)%len(AvatarColors)]
	m := &Member{
		MemberID:    id,
		DisplayName: name,
		AvatarColor: color,
		Role:        RoleGuest,
		IsOnline:    true,
		LastSeenAt:  nowSec(),
		DeviceID:    deviceID,
		ClientIP:    clientIP,
	}
	s.members[id] = m
	return *m, s.signTokenLocked(id)
}

// CheckPinLockout returns remaining lockout seconds for clientIP (0 if allowed).
func (s *RoomState) CheckPinLockout(clientIP string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := nowSec()
	attempts := pruneAttempts(s.pinFailures[clientIP], now)
	s.pinFailures[clientIP] = attempts
	if len(attempts) < PinMaxAttempts {
		return 0
	}
	oldest := attempts[0]
	remaining := int(math.Ceil(PinLockoutSec - (now - oldest)))
	if remaining < 0 {
		return 0
	}
	return remaining
}

// RecordPinFailure logs a failed PIN attempt and returns remaining lockout seconds.
func (s *RoomState) RecordPinFailure(clientIP string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := nowSec()
	attempts := append(pruneAttempts(s.pinFailures[clientIP], now), now)
	s.pinFailures[clientIP] = attempts
	if len(attempts) >= PinMaxAttempts {
		return int(math.Ceil(PinLockoutSec - (now - attempts[0])))
	}
	return 0
}

// ClearPinFailures removes failed PIN attempts for clientIP.
func (s *RoomState) ClearPinFailures(clientIP string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.pinFailures, clientIP)
}

func pruneAttempts(attempts []float64, now float64) []float64 {
	var out []float64
	for _, ts := range attempts {
		if now-ts < PinLockoutSec {
			out = append(out, ts)
		}
	}
	return out
}

// VerifyHostPin validates pin (constant-time) and promotes memberID (or creates a host member).
func (s *RoomState) VerifyHostPin(pin, memberID string) (Member, string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(pin)), []byte(s.hostPin)) != 1 {
		return Member{}, "", false
	}
	s.demoteExistingHostsLocked(memberID)
	var m *Member
	if memberID != "" {
		m = s.members[memberID]
	}
	if m == nil {
		id := "host-" + randomHex(4)
		m = &Member{
			MemberID:    id,
			DisplayName: "Host",
			AvatarColor: "#007AFF",
			Role:        RoleHost,
			IsOnline:    true,
			LastSeenAt:  nowSec(),
		}
		s.members[id] = m
	} else {
		m.Role = RoleHost
		m.IsBanned = false
		m.IsMuted = false
		m.IsOnline = true
		m.LastSeenAt = nowSec()
	}
	return *m, s.signTokenLocked(m.MemberID), true
}

func (s *RoomState) demoteExistingHostsLocked(exceptID string) {
	for id, m := range s.members {
		if id != exceptID && m.Role == RoleHost {
			m.Role = RoleCohost
		}
	}
}

// TransferHost atomically moves host ownership from actorID to targetID.
func (s *RoomState) TransferHost(actorID, targetID string) (Member, Member, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	actor, okA := s.members[actorID]
	target, okT := s.members[targetID]
	if !okA || !okT || target.IsBanned || actorID == targetID {
		return Member{}, Member{}, false
	}
	actor.Role = RoleCohost
	s.demoteExistingHostsLocked(targetID)
	target.Role = RoleHost
	return *actor, *target, true
}

// GetMember returns a copy of the member with memberID.
func (s *RoomState) GetMember(memberID string) (Member, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	m, ok := s.members[memberID]
	if !ok {
		return Member{}, false
	}
	return *m, true
}

// SetMemberRole updates a member's role.
func (s *RoomState) SetMemberRole(memberID string, role Role) (Member, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[memberID]
	if !ok {
		return Member{}, false
	}
	m.Role = role
	return *m, true
}

// SetMemberMuted toggles mute status for a member.
func (s *RoomState) SetMemberMuted(memberID string, muted bool) (Member, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[memberID]
	if !ok {
		return Member{}, false
	}
	m.IsMuted = muted
	return *m, true
}

// KickMember marks a member removed and deletes them from active members.
func (s *RoomState) KickMember(memberID string) (Member, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[memberID]
	if !ok {
		return Member{}, false
	}
	cp := *m
	delete(s.members, memberID)
	return cp, true
}

// PermabanMember bans a member, persists the ban record, and removes them from members.
func (s *RoomState) PermabanMember(memberID, actorID, reason string, banIP bool) (BanRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[memberID]
	if !ok {
		return BanRecord{}, false
	}
	m.IsBanned = true
	rec := BanRecord{
		BanID:       "ban-" + randomHex(6),
		DisplayName: m.DisplayName,
		Reason:      strings.TrimSpace(reason),
		BannedBy:    actorID,
		BannedAt:    nowSec(),
		BanIP:       banIP,
		DeviceID:    m.DeviceID,
		ClientIP:    m.ClientIP,
	}
	s.bans[rec.BanID] = rec
	delete(s.members, memberID)
	_ = s.saveBansLocked()
	return rec, true
}

// DeleteBan removes a persisted ban record.
func (s *RoomState) DeleteBan(banID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.bans[banID]; !ok {
		return false
	}
	delete(s.bans, banID)
	_ = s.saveBansLocked()
	return true
}

// BansList returns public ban records without device/IP identifiers.
func (s *RoomState) BansList() []BanRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]BanRecord, 0, len(s.bans))
	for _, b := range s.bans {
		out = append(out, b.PublicCopy())
	}
	return out
}

// MarkMemberConnected marks a member online.
func (s *RoomState) MarkMemberConnected(memberID string, now float64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[memberID]
	if !ok {
		return false
	}
	changed := !m.IsOnline || m.DisconnectedAt != nil
	m.IsOnline = true
	m.DisconnectedAt = nil
	m.LastSeenAt = now
	return changed
}

// MarkMemberDisconnected marks a member offline and records disconnect time.
func (s *RoomState) MarkMemberDisconnected(memberID string, now float64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[memberID]
	if !ok {
		return false
	}
	changed := m.IsOnline || m.DisconnectedAt == nil
	m.IsOnline = false
	ts := now
	m.DisconnectedAt = &ts
	return changed
}

// PruneStaleMembers removes disconnected guests whose grace period has expired.
func (s *RoomState) PruneStaleMembers(now float64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for id, m := range s.members {
		if m.Role != RoleGuest || m.IsOnline || m.DisconnectedAt == nil {
			continue
		}
		if now-*m.DisconnectedAt >= StaleGuestGraceSec {
			delete(s.members, id)
			changed = true
		}
	}
	return changed
}

// ActiveMemberCount counts currently connected, non-banned members.
func (s *RoomState) ActiveMemberCount() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	count := 0
	for _, m := range s.members {
		if !m.IsBanned && m.IsOnline {
			count++
		}
	}
	return count
}

// Permissions returns a copy of current room permissions.
func (s *RoomState) Permissions() Permissions {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.permissions
}

// UpdatePermissions updates permissions via mutator and persists non-session fields.
func (s *RoomState) UpdatePermissions(fn func(p *Permissions)) Permissions {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(&s.permissions)
	s.permissions.GlobalLyricsOffsetMs = ClampLyricsOffset(s.permissions.GlobalLyricsOffsetMs)
	_ = s.saveSettingsLocked()
	return s.permissions
}

// SetRoomName updates and persists the room display name.
func (s *RoomState) SetRoomName(name string) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roomName = trimmed
	_ = s.saveSettingsLocked()
}

// NowPlaying returns a live-projected copy of NowPlaying.
func (s *RoomState) NowPlaying() NowPlaying {
	return s.NowPlayingAt(time.Now().UnixMilli())
}

// NowPlayingAt returns a live-projected copy of NowPlaying at nowMs.
func (s *RoomState) NowPlayingAt(nowMs int64) NowPlaying {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.nowPlaying.Projected(nowMs)
}

// UpdateNowPlaying mutates NowPlaying under lock and returns a projected copy.
func (s *RoomState) UpdateNowPlaying(fn func(np *NowPlaying)) NowPlaying {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(&s.nowPlaying)
	return s.nowPlaying.Projected(time.Now().UnixMilli())
}

// Lyrics returns the current lyrics state.
func (s *RoomState) Lyrics() LyricsState {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.lyrics
}

// SetLyrics replaces the active lyrics state.
func (s *RoomState) SetLyrics(l LyricsState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lyrics = l
}

// SetDevices replaces the cached Spotify Connect device list.
func (s *RoomState) SetDevices(devices []Device, activeID, activeName string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.devices = devices
	s.activeDeviceID = activeID
	s.activeDeviceName = activeName
}

// Devices returns cached devices and active device metadata.
func (s *RoomState) Devices() ([]Device, string, string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Device, len(s.devices))
	copy(out, s.devices)
	return out, s.activeDeviceID, s.activeDeviceName
}

// RegisterSkipVote records actor's vote to skip the current track.
// Returns (shouldSkip, currentVotes, requiredVotes).
func (s *RoomState) RegisterSkipVote(actor Member) (bool, int, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for _, v := range s.nowPlaying.SkipVotes {
		if v == actor.MemberID {
			found = true
			break
		}
	}
	if !found {
		s.nowPlaying.SkipVotes = append(s.nowPlaying.SkipVotes, actor.MemberID)
	}
	active := 0
	for _, m := range s.members {
		if !m.IsBanned && m.IsOnline {
			active++
		}
	}
	if active < 1 {
		active = 1
	}
	ratio := s.permissions.VoteSkipRatio
	if ratio <= 0 {
		ratio = 0.5
	}
	required := max(1, int(math.Ceil(float64(active)*ratio)))
	votes := len(s.nowPlaying.SkipVotes)
	return votes >= required, votes, required
}

// Snapshot builds a complete RoomSnapshot tailored to member (nil for host/admin view).
func (s *RoomState) Snapshot(member *Member) RoomSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	nowMs := time.Now().UnixMilli()
	membersCopy := make(map[string]Member, len(s.members))
	var hostID string
	for id, m := range s.members {
		membersCopy[id] = *m
		if m.Role == RoleHost {
			hostID = id
		}
	}
	qPayload := s.queuePayloadLocked(member)
	return RoomSnapshot{
		ServerTimeMs:     nowMs,
		RoomName:         s.roomName,
		RoomCode:         strPtr(s.roomCode),
		HostMemberID:     strPtr(hostID),
		ActiveDeviceID:   strPtr(s.activeDeviceID),
		ActiveDeviceName: strPtr(s.activeDeviceName),
		NowPlaying:       s.nowPlaying.Projected(nowMs),
		Lyrics:           s.lyrics,
		Permissions:      s.permissions,
		Members:          membersCopy,
		Queue:            qPayload.Items,
		QueueRevision:    qPayload.Revision,
		LockedItemID:     qPayload.LockedItemID,
		AutoplayPreview:  qPayload.AutoplayPreview,
	}
}
