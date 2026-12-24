package spotify

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/BoredKevin/openjam/internal/core"
	spogopkg "github.com/steipete/spogo/pkg/spotify"
)

const maxMetaCacheEntries = 500

// SpogoBackend implements Backend by delegating to upstream spogo's ConnectClient
// and CookieTokenProvider via the thin pkg/spotify export package.
type SpogoBackend struct {
	configDir string

	mu     sync.RWMutex
	client *spogopkg.ConnectClient
	tokens spogopkg.CookieTokenProvider

	metaMu    sync.RWMutex
	metaCache map[string]TrackResult
}

// NewSpogoBackend creates a Spotify Connect backend backed by spogo.
func NewSpogoBackend(configDir string) *SpogoBackend {
	return &SpogoBackend{
		configDir: configDir,
		metaCache: make(map[string]TrackResult),
	}
}

func (b *SpogoBackend) Connect(ctx context.Context, spDC, spT string) error {
	var src spogopkg.CookieSource
	if strings.TrimSpace(spDC) != "" {
		src = spogopkg.StaticCookieSource{
			SpDC: strings.TrimSpace(spDC),
			SpT:  strings.TrimSpace(spT),
		}
	} else {
		src = spogopkg.FileCookieSource{
			Path: filepath.Join(b.configDir, "cookies.json"),
		}
	}

	client, err := spogopkg.NewConnectClient(spogopkg.ConnectOptions{
		Source:    src,
		Timeout:   15 * time.Second,
		CachePath: filepath.Join(b.configDir, "spogo-connect-cache.json"),
	})
	if err != nil {
		return err
	}
	tokens := spogopkg.CookieTokenProvider{
		Source:  src,
		Timeout: 15 * time.Second,
	}
	// Verify cookie validity upfront so auth errors surface immediately.
	if _, err := tokens.Token(ctx); err != nil {
		return err
	}

	b.mu.Lock()
	b.client = client
	b.tokens = tokens
	b.mu.Unlock()
	return nil
}

func (b *SpogoBackend) Close() error {
	b.mu.Lock()
	b.client = nil
	b.mu.Unlock()
	return nil
}

func (b *SpogoBackend) getClient() (*spogopkg.ConnectClient, error) {
	b.mu.RLock()
	c := b.client
	b.mu.RUnlock()
	if c == nil {
		return nil, errors.New("spotify backend not connected")
	}
	return c, nil
}

func (b *SpogoBackend) cacheTrackMeta(t TrackResult) {
	if t.TrackURI == "" {
		return
	}
	b.metaMu.Lock()
	defer b.metaMu.Unlock()
	if existing, ok := b.metaCache[t.TrackURI]; ok {
		if t.Title == "" {
			t.Title = existing.Title
		}
		if t.Artist == "" {
			t.Artist = existing.Artist
		}
		if t.AlbumArtURL == "" {
			t.AlbumArtURL = existing.AlbumArtURL
		}
		if t.DurationMs <= 0 {
			t.DurationMs = existing.DurationMs
		}
	} else if len(b.metaCache) >= maxMetaCacheEntries {
		// Evict an arbitrary entry to keep memory bounded.
		for k := range b.metaCache {
			delete(b.metaCache, k)
			break
		}
	}
	b.metaCache[t.TrackURI] = t
}

func (b *SpogoBackend) lookupTrackMeta(uri string) (TrackResult, bool) {
	b.metaMu.RLock()
	defer b.metaMu.RUnlock()
	t, ok := b.metaCache[uri]
	return t, ok
}

func (b *SpogoBackend) Search(ctx context.Context, query string, limit int) ([]TrackResult, error) {
	c, err := b.getClient()
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 10
	}
	tracks, err := c.OpenJamSearchTracks(ctx, query, limit)
	if err != nil {
		return nil, err
	}
	out := make([]TrackResult, 0, len(tracks))
	for _, it := range tracks {
		tr := TrackResult{
			TrackURI:    it.URI,
			Title:       it.Title,
			Artist:      it.Artist,
			AlbumArtURL: spogopkg.NormalizeSpotifyImageURL(it.ImageURL),
			DurationMs:  it.DurationMS,
			IsExplicit:  it.Explicit,
		}
		b.cacheTrackMeta(tr)
		out = append(out, tr)
	}
	return out, nil
}

func (b *SpogoBackend) ClusterState(ctx context.Context) (ClusterSnapshot, error) {
	c, err := b.getClient()
	if err != nil {
		return ClusterSnapshot{}, err
	}
	raw, err := c.OpenJamClusterSnapshot(ctx)
	if err != nil {
		return ClusterSnapshot{}, err
	}
	return b.convertSnapshot(raw), nil
}

func (b *SpogoBackend) convertSnapshot(raw spogopkg.OpenJamSnapshot) ClusterSnapshot {
	snap := convertOpenJamSnapshot(raw)
	if snap.TrackURI != "" {
		if cached, ok := b.lookupTrackMeta(snap.TrackURI); ok {
			if snap.Title == "" {
				snap.Title = cached.Title
			}
			if snap.Artist == "" {
				snap.Artist = cached.Artist
			}
			if snap.AlbumArtURL == "" {
				snap.AlbumArtURL = cached.AlbumArtURL
			}
			if snap.DurationMs <= 0 {
				snap.DurationMs = cached.DurationMs
			}
		}
		b.cacheTrackMeta(TrackResult{
			TrackURI:    snap.TrackURI,
			Title:       snap.Title,
			Artist:      snap.Artist,
			AlbumArtURL: snap.AlbumArtURL,
			DurationMs:  snap.DurationMs,
		})
	}
	for i := range snap.AutoplayPreview {
		ap := &snap.AutoplayPreview[i]
		if cached, ok := b.lookupTrackMeta(ap.TrackURI); ok {
			if ap.Title == "" {
				ap.Title = cached.Title
			}
			if ap.Artist == "" {
				ap.Artist = cached.Artist
			}
			if ap.AlbumArtURL == "" {
				ap.AlbumArtURL = cached.AlbumArtURL
			}
			if ap.DurationMs <= 0 {
				ap.DurationMs = cached.DurationMs
			}
		} else if ap.Title != "" || ap.AlbumArtURL != "" {
			b.cacheTrackMeta(TrackResult{
				TrackURI:    ap.TrackURI,
				Title:       ap.Title,
				Artist:      ap.Artist,
				AlbumArtURL: ap.AlbumArtURL,
				DurationMs:  ap.DurationMs,
			})
		}
	}
	return snap
}

func convertOpenJamSnapshot(raw spogopkg.OpenJamSnapshot) ClusterSnapshot {
	ts := raw.TimestampMS
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}
	snap := ClusterSnapshot{
		ActiveDeviceID:   raw.ActiveDeviceID,
		ActiveDeviceName: raw.ActiveDeviceName,
		VolumePercent:    raw.VolumePercent,
		PositionMs:       raw.PositionMS,
		IsPlaying:        raw.IsPlaying,
		TimestampMs:      ts,
	}
	if raw.Track != nil {
		snap.TrackURI = raw.Track.URI
		snap.Title = raw.Track.Title
		snap.Artist = raw.Track.Artist
		snap.AlbumArtURL = spogopkg.NormalizeSpotifyImageURL(raw.Track.ImageURL)
		snap.DurationMs = raw.Track.DurationMS
	}
	if len(raw.Devices) > 0 {
		snap.Devices = make([]core.Device, 0, len(raw.Devices))
		for _, d := range raw.Devices {
			snap.Devices = append(snap.Devices, core.Device{
				ID:             d.ID,
				Name:           d.Name,
				Type:           d.Type,
				Volume:         d.Volume,
				IsActive:       d.Active,
				IsControllable: !d.Restricted,
			})
		}
	}
	if len(raw.NextTracks) > 0 {
		snap.AutoplayPreview = make([]core.AutoplayTrack, 0, len(raw.NextTracks))
		for _, it := range raw.NextTracks {
			snap.AutoplayPreview = append(snap.AutoplayPreview, core.AutoplayTrack{
				TrackURI:    it.URI,
				Title:       it.Title,
				Artist:      it.Artist,
				AlbumArtURL: spogopkg.NormalizeSpotifyImageURL(it.ImageURL),
				DurationMs:  it.DurationMS,
			})
		}
	}
	return snap
}

func (b *SpogoBackend) Play(ctx context.Context, uri string) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Play(ctx, uri)
}

func (b *SpogoBackend) Pause(ctx context.Context) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Pause(ctx)
}

func (b *SpogoBackend) Resume(ctx context.Context) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Play(ctx, "")
}

func (b *SpogoBackend) Next(ctx context.Context) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Next(ctx)
}

func (b *SpogoBackend) Previous(ctx context.Context) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Previous(ctx)
}

func (b *SpogoBackend) Seek(ctx context.Context, positionMs int) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Seek(ctx, positionMs)
}

func (b *SpogoBackend) Volume(ctx context.Context, percent int) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Volume(ctx, percent)
}

func (b *SpogoBackend) Transfer(ctx context.Context, deviceID string) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.Transfer(ctx, deviceID)
}

func (b *SpogoBackend) QueueAdd(ctx context.Context, uri string) error {
	c, err := b.getClient()
	if err != nil {
		return err
	}
	return c.QueueAdd(ctx, uri)
}

func (b *SpogoBackend) AccessToken(ctx context.Context) (string, error) {
	b.mu.RLock()
	tp := b.tokens
	b.mu.RUnlock()
	if tp.Source == nil {
		return "", errors.New("spotify backend not connected")
	}
	tok, err := tp.Token(ctx)
	if err != nil {
		return "", err
	}
	return tok.AccessToken, nil
}
