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

// SpogoBackend implements Backend by delegating to upstream spogo's ConnectClient
// and CookieTokenProvider via the thin pkg/spotify export package.
type SpogoBackend struct {
	configDir string

	mu     sync.RWMutex
	client *spogopkg.ConnectClient
	tokens spogopkg.CookieTokenProvider
}

// NewSpogoBackend creates a Spotify Connect backend backed by spogo.
func NewSpogoBackend(configDir string) *SpogoBackend {
	return &SpogoBackend{configDir: configDir}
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

func (b *SpogoBackend) Search(ctx context.Context, query string, limit int) ([]TrackResult, error) {
	c, err := b.getClient()
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 10
	}
	res, err := c.Search(ctx, "track", query, limit, 0)
	if err != nil {
		return nil, err
	}
	out := make([]TrackResult, 0, len(res.Items))
	for _, it := range res.Items {
		out = append(out, TrackResult{
			TrackURI:   it.URI,
			Title:      it.Name,
			Artist:     strings.Join(it.Artists, ", "),
			DurationMs: it.DurationMS,
			IsExplicit: it.Explicit,
		})
	}
	return out, nil
}

func (b *SpogoBackend) ClusterState(ctx context.Context) (ClusterSnapshot, error) {
	c, err := b.getClient()
	if err != nil {
		return ClusterSnapshot{}, err
	}
	status, err := c.Playback(ctx)
	if err != nil {
		return ClusterSnapshot{}, err
	}

	snap := ClusterSnapshot{
		ActiveDeviceID:   status.Device.ID,
		ActiveDeviceName: status.Device.Name,
		VolumePercent:    status.Device.Volume,
		PositionMs:       status.ProgressMS,
		IsPlaying:        status.IsPlaying,
		TimestampMs:      time.Now().UnixMilli(),
	}
	if status.Item != nil {
		snap.TrackURI = status.Item.URI
		snap.Title = status.Item.Name
		snap.Artist = strings.Join(status.Item.Artists, ", ")
		snap.DurationMs = status.Item.DurationMS
	}

	if devs, err := c.Devices(ctx); err == nil {
		snap.Devices = make([]core.Device, 0, len(devs))
		for _, d := range devs {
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

	if q, err := c.Queue(ctx); err == nil && len(q.Queue) > 0 {
		snap.AutoplayPreview = make([]core.AutoplayTrack, 0, len(q.Queue))
		for _, it := range q.Queue {
			snap.AutoplayPreview = append(snap.AutoplayPreview, core.AutoplayTrack{
				TrackURI:   it.URI,
				Title:      it.Name,
				Artist:     strings.Join(it.Artists, ", "),
				DurationMs: it.DurationMS,
			})
		}
	}

	return snap, nil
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
