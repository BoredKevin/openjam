package core

import (
	"math"
	"time"
)

const (
	// SpotifyQueueActor is the synthetic addedBy value for tracks detected from Spotify Connect.
	SpotifyQueueActor = "__spotify__"

	PinMaxAttempts         = 5
	PinLockoutSec          = 300.0
	DefaultHandoffTTLSec   = 300.0
	StaleGuestGraceSec     = 120.0
	StaleLockTimeoutSec    = 45.0
	GlobalLyricsOffsetMin  = -5000
	GlobalLyricsOffsetMax  = 5000
	MaxQueueTitleDisplay   = 200
)

type Role string

const (
	RoleHost   Role = "host"
	RoleCohost Role = "cohost"
	RoleGuest  Role = "guest"
)

type SkipMode string

const (
	SkipModeVote   SkipMode = "vote"
	SkipModeNone   SkipMode = "none"
	SkipModeAnyone SkipMode = "anyone"
)

type QueueStatus string

const (
	QueueStatusPending QueueStatus = "pending_approval"
	QueueStatusQueued  QueueStatus = "queued"
	QueueStatusLocked  QueueStatus = "locked"
)

type QueueSource string

const (
	QueueSourceOpenJam QueueSource = "openjam"
	QueueSourceConnect QueueSource = "connect"
)

var AvatarColors = []string{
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
}

func ClampLyricsOffset(ms int) int {
	if ms < GlobalLyricsOffsetMin {
		return GlobalLyricsOffsetMin
	}
	if ms > GlobalLyricsOffsetMax {
		return GlobalLyricsOffsetMax
	}
	return ms
}

func NormalizeQueueStatus(raw string) QueueStatus {
	switch raw {
	case string(QueueStatusPending):
		return QueueStatusPending
	case string(QueueStatusLocked), "dispatched":
		return QueueStatusLocked
	default:
		return QueueStatusQueued
	}
}

// Permissions configures room-wide access policies.
// GlobalLyricsOffsetMs is session-only and omitted from persisted settings.json.
type Permissions struct {
	AllowGuestQueue      bool     `json:"allowGuestQueue"`
	RequireApproval      bool     `json:"requireApproval"`
	AllowGuestSkip       SkipMode `json:"allowGuestSkip"`
	VoteSkipRatio        float64  `json:"voteSkipRatio"`
	AllowGuestReorder    bool     `json:"allowGuestReorder"`
	AllowGuestDeleteOwn  bool     `json:"allowGuestDeleteOwn"`
	AllowGuestVolume     bool     `json:"allowGuestVolume"`
	BlockExplicit        bool     `json:"blockExplicit"`
	AllowDuplicateTracks bool     `json:"allowDuplicateTracks"`
	MaxQueuedPerGuest    int      `json:"maxQueuedPerGuest"`
	GlobalLyricsOffsetMs int      `json:"globalLyricsOffsetMs"`
}

func DefaultPermissions() Permissions {
	return Permissions{
		AllowGuestQueue:      true,
		RequireApproval:      false,
		AllowGuestSkip:       SkipModeVote,
		VoteSkipRatio:        0.5,
		AllowGuestReorder:    false,
		AllowGuestDeleteOwn:  true,
		AllowGuestVolume:     false,
		BlockExplicit:        false,
		AllowDuplicateTracks: false,
		MaxQueuedPerGuest:    5,
		GlobalLyricsOffsetMs: 0,
	}
}

// Persisted returns a copy safe to write to ~/.openjam/settings.json.
func (p Permissions) Persisted() map[string]any {
	return map[string]any{
		"allowGuestQueue":      p.AllowGuestQueue,
		"requireApproval":      p.RequireApproval,
		"allowGuestSkip":       p.AllowGuestSkip,
		"voteSkipRatio":        p.VoteSkipRatio,
		"allowGuestReorder":    p.AllowGuestReorder,
		"allowGuestDeleteOwn":  p.AllowGuestDeleteOwn,
		"allowGuestVolume":     p.AllowGuestVolume,
		"blockExplicit":        p.BlockExplicit,
		"allowDuplicateTracks": p.AllowDuplicateTracks,
		"maxQueuedPerGuest":    p.MaxQueuedPerGuest,
	}
}

// Member represents a room participant. DeviceID and ClientIP are never serialized publicly.
type Member struct {
	MemberID       string  `json:"memberId"`
	DisplayName    string  `json:"displayName"`
	AvatarColor    string  `json:"avatarColor"`
	Role           Role    `json:"role"`
	IsBanned       bool    `json:"isBanned"`
	IsMuted        bool    `json:"isMuted"`
	IsOnline       bool    `json:"isOnline"`
	LastSeenAt     float64 `json:"lastSeenAt"`
	DisconnectedAt *float64 `json:"-"`
	DeviceID       string   `json:"-"`
	ClientIP       string   `json:"-"`
}

// QueueItem represents a track inside the OpenJam-authoritative queue.
type QueueItem struct {
	ID           string      `json:"id"`
	TrackURI     string      `json:"trackUri"`
	Title        string      `json:"title"`
	Artist       string      `json:"artist"`
	AlbumArtURL  string      `json:"albumArtUrl"`
	DurationMs   int         `json:"durationMs"`
	IsExplicit   bool        `json:"isExplicit"`
	AddedBy      string      `json:"addedBy"`
	Status       QueueStatus `json:"status"`
	SkipVotes    []string    `json:"skipVotes"`
	Source       QueueSource `json:"source"`
	Provider     *string     `json:"provider"`
	ConnectUID   string      `json:"-"`
	AddedAt      float64     `json:"addedAt"`
	ApprovedBy   *string     `json:"approvedBy"`
	UpdatedBy    *string     `json:"updatedBy"`
	DispatchedAt *float64    `json:"-"`
}

func (q QueueItem) Clone() QueueItem {
	cp := q
	if q.SkipVotes != nil {
		cp.SkipVotes = make([]string, len(q.SkipVotes))
		copy(cp.SkipVotes, q.SkipVotes)
	} else {
		cp.SkipVotes = []string{}
	}
	return cp
}

// AutoplayTrack is a read-only preview item coming from Spotify's context/autoplay queue.
type AutoplayTrack struct {
	TrackURI    string  `json:"trackUri"`
	Title       string  `json:"title"`
	Artist      string  `json:"artist"`
	AlbumArtURL string  `json:"albumArtUrl"`
	DurationMs  int     `json:"durationMs"`
	Provider    *string `json:"provider"`
}

// NowPlaying tracks authoritative playback state and projects position to server time.
type NowPlaying struct {
	TrackURI      *string  `json:"trackUri"`
	Title         *string  `json:"title"`
	Artist        *string  `json:"artist"`
	AlbumArtURL   *string  `json:"albumArtUrl"`
	DurationMs    int      `json:"durationMs"`
	PositionMs    int      `json:"positionMs"`
	IsPlaying     bool     `json:"isPlaying"`
	VolumePercent int      `json:"volumePercent"`
	SkipVotes     []string `json:"skipVotes"`
	UpdatedAt     int64    `json:"updatedAt"`
	ServerTimeMs  int64    `json:"serverTimeMs,omitempty"`
}

func DefaultNowPlaying() NowPlaying {
	return NowPlaying{
		VolumePercent: 100,
		SkipVotes:     []string{},
		UpdatedAt:     time.Now().UnixMilli(),
	}
}

// LivePositionMS projects positionMs forward while playing, clamped to [0, durationMs].
func (np NowPlaying) LivePositionMS(nowMs int64) int {
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	pos := max(0, np.PositionMs)
	if np.IsPlaying && np.UpdatedAt > 0 {
		elapsed := max(int64(0), nowMs-np.UpdatedAt)
		pos += int(elapsed)
	}
	if np.DurationMs > 0 {
		pos = min(pos, np.DurationMs)
	}
	return pos
}

// AdvanceTo updates PositionMs and UpdatedAt in place to nowMs.
func (np *NowPlaying) AdvanceTo(nowMs int64) {
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	np.PositionMs = np.LivePositionMS(nowMs)
	np.UpdatedAt = nowMs
}

// Projected returns a copy with PositionMs and ServerTimeMs projected to nowMs.
func (np NowPlaying) Projected(nowMs int64) NowPlaying {
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	cp := np
	cp.PositionMs = np.LivePositionMS(nowMs)
	cp.ServerTimeMs = nowMs
	if np.SkipVotes != nil {
		cp.SkipVotes = make([]string, len(np.SkipVotes))
		copy(cp.SkipVotes, np.SkipVotes)
	} else {
		cp.SkipVotes = []string{}
	}
	return cp
}

// LyricsState holds resolved lyrics metadata and payload for the active track.
type LyricsState struct {
	TrackURI      *string `json:"trackUri"`
	Status        string  `json:"status"`
	Data          *string `json:"data"`
	Format        *string `json:"format"`
	SyncType      string  `json:"syncType"`
	SourceLabel   *string `json:"sourceLabel"`
	SourceURL     *string `json:"sourceUrl"`
	SubmitterName *string `json:"submitterName,omitempty"`
	SubmitterURL  *string `json:"submitterUrl,omitempty"`
	ISRC          *string `json:"isrc"`
	UpdatedAt     int64   `json:"updatedAt"`
}

func DefaultLyricsState() LyricsState {
	return LyricsState{
		Status:   "idle",
		SyncType: "none",
	}
}

// BanRecord represents a persisted permanent ban entry in ~/.openjam/bans.json.
type BanRecord struct {
	BanID       string  `json:"banId"`
	DisplayName string  `json:"displayName"`
	Reason      string  `json:"reason"`
	BannedBy    string  `json:"bannedBy"`
	BannedAt    float64 `json:"bannedAt"`
	BanIP       bool    `json:"banIp"`
	DeviceID    string  `json:"deviceId,omitempty"`
	ClientIP    string  `json:"clientIp,omitempty"`
}

// PublicCopy strips sensitive identifiers before returning bans to clients.
func (b BanRecord) PublicCopy() BanRecord {
	b.DeviceID = ""
	b.ClientIP = ""
	return b
}

// Device represents a Spotify Connect output device.
type Device struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Type           string `json:"type"`
	Volume         int    `json:"volume"`
	IsActive       bool   `json:"isActive"`
	IsControllable bool   `json:"isControllable"`
}

// HandoffSession tracks a single-use cross-machine host transfer token.
type HandoffSession struct {
	Token     string
	CreatedAt float64
	ExpiresAt float64
	CreatedBy string
}

func (h *HandoffSession) IsExpired(now float64) bool {
	if h == nil {
		return true
	}
	return now >= h.ExpiresAt
}

// QueuePayload matches the full queue snapshot returned by CRUD endpoints and broadcasts.
type QueuePayload struct {
	Revision        int             `json:"revision"`
	Items           []QueueItem     `json:"items"`
	LockedItemID    *string         `json:"lockedItemId"`
	AutoplayPreview []AutoplayTrack `json:"autoplayPreview"`
}

// RoomSnapshot matches GET /api/snapshot and WebSocket init payloads.
type RoomSnapshot struct {
	ServerTimeMs     int64             `json:"serverTimeMs"`
	RoomName         string            `json:"roomName"`
	RoomCode         *string           `json:"roomCode"`
	HostMemberID     *string           `json:"hostMemberId"`
	ActiveDeviceID   *string           `json:"activeDeviceId"`
	ActiveDeviceName *string           `json:"activeDeviceName"`
	NowPlaying       NowPlaying        `json:"nowPlaying"`
	Lyrics           LyricsState       `json:"lyrics"`
	Permissions      Permissions       `json:"permissions"`
	Members          map[string]Member `json:"members"`
	Queue            []QueueItem       `json:"queue"`
	QueueRevision    int               `json:"queueRevision"`
	LockedItemID     *string           `json:"lockedItemId"`
	AutoplayPreview  []AutoplayTrack   `json:"autoplayPreview"`
}

func roundInt(f float64) int {
	return int(math.Round(f))
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	cp := s
	return &cp
}
