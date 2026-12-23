package spotify

import (
	"context"

	"github.com/BoredKevin/openjam/internal/core"
)

// TrackResult matches OpenJam's GET /api/search response items.
type TrackResult struct {
	TrackURI    string `json:"trackUri"`
	Title       string `json:"title"`
	Artist      string `json:"artist"`
	AlbumArtURL string `json:"albumArtUrl"`
	DurationMs  int    `json:"durationMs"`
	IsExplicit  bool   `json:"isExplicit"`
}

// ClusterSnapshot carries raw Spotify Connect state needed for 350ms drift sync
// and autoplayPreview extraction.
type ClusterSnapshot struct {
	ActiveDeviceID   string
	ActiveDeviceName string
	VolumePercent    int
	TrackURI         string
	Title            string
	Artist           string
	AlbumArtURL      string
	DurationMs       int
	PositionMs       int
	IsPlaying        bool
	TimestampMs      int64
	Devices          []core.Device
	AutoplayPreview  []core.AutoplayTrack
}

// Backend abstracts Spotify Connect operations for clean testing and spogo integration.
type Backend interface {
	Connect(ctx context.Context, spDC, spT string) error
	Close() error
	Search(ctx context.Context, query string, limit int) ([]TrackResult, error)
	ClusterState(ctx context.Context) (ClusterSnapshot, error)
	Play(ctx context.Context, uri string) error
	Pause(ctx context.Context) error
	Resume(ctx context.Context) error
	Next(ctx context.Context) error
	Previous(ctx context.Context) error
	Seek(ctx context.Context, positionMs int) error
	Volume(ctx context.Context, percent int) error
	Transfer(ctx context.Context, deviceID string) error
	QueueAdd(ctx context.Context, uri string) error
	AccessToken(ctx context.Context) (string, error)
}
