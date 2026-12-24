package spotify

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/BoredKevin/openjam/internal/atomicfile"
	"github.com/BoredKevin/openjam/internal/core"
	spogopkg "github.com/steipete/spogo/pkg/spotify"
)

const (
	JITDispatchWindowMs = 15000
	DriftThresholdMs    = 350
	DefaultPollInterval = 30 * time.Second
)

// Callbacks notifies the HTTP/WS server when Spotify state mutates room state.
type Callbacks struct {
	OnNowPlaying func(core.NowPlaying)
	OnQueue      func(core.QueuePayload)
	OnDevice     func(activeID, activeName string)
	OnPrefetch   func(core.QueueItem)
}

// Service coordinates Spotify Connect playback, persistent Dealer WS pushes,
// 350ms drift sync, and the JIT 1-track lookahead queue feeder.
type Service struct {
	state   *core.RoomState
	backend Backend
	cb      Callbacks
	logger  *slog.Logger

	dealerURL string
	refreshCh chan struct{}

	mu        sync.Mutex
	connected bool
	loopCtx   context.Context
	cancel    context.CancelFunc
	wg        sync.WaitGroup
}

func NewService(state *core.RoomState, backend Backend, cb Callbacks, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		state:     state,
		backend:   backend,
		cb:        cb,
		logger:    logger,
		dealerURL: DefaultDealerURL,
		refreshCh: make(chan struct{}, 1),
	}
}

// SetDealerURL overrides wss://dealer.spotify.com/ for tests.
func (s *Service) SetDealerURL(url string) {
	s.mu.Lock()
	s.dealerURL = url
	s.mu.Unlock()
}

// IsConnected reports whether a Spotify backend session is active.
func (s *Service) IsConnected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connected
}

// ResolveDeviceID returns sp_t if provided, or loads/creates a persistent UUID in configDir.
func ResolveDeviceID(configDir, spT string) string {
	if trimmed := strings.TrimSpace(spT); trimmed != "" {
		return trimmed
	}
	path := filepath.Join(configDir, "device_id")
	if raw, err := os.ReadFile(path); err == nil {
		if id := strings.TrimSpace(string(raw)); len(id) >= 16 {
			return id
		}
	}
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	id := hex.EncodeToString(b)
	_ = atomicfile.Write(path, []byte(id+"\n"))
	return id
}

// Start connects to Spotify (if backend != nil) and launches Dealer WS + sync loops.
func (s *Service) Start(ctx context.Context, spDC, spT string) error {
	if s.backend == nil {
		return nil
	}
	spT = ResolveDeviceID(core.DefaultConfigDir(), spT)
	if err := s.backend.Connect(ctx, spDC, spT); err != nil {
		return err
	}
	loopCtx, cancel := context.WithCancel(ctx)
	s.mu.Lock()
	s.connected = true
	s.loopCtx = loopCtx
	s.cancel = cancel
	dealerURL := s.dealerURL
	s.mu.Unlock()

	s.wg.Add(2)
	go func() {
		defer s.wg.Done()
		DealerLoop(loopCtx, dealerURL, s.backend.AccessToken, func(ev DealerEvent) {
			if strings.Contains(ev.URI, "connect-state") {
				nowMs := time.Now().UnixMilli()
				if rawSnap, ok := spogopkg.ParseOpenJamClusterUpdate(ev.Raw, nowMs); ok {
					var snap ClusterSnapshot
					if sb, ok := s.backend.(*SpogoBackend); ok {
						snap = sb.convertSnapshot(rawSnap)
					} else {
						snap = convertOpenJamSnapshot(rawSnap)
					}
					s.ApplyClusterSnapshot(snap, nowMs)
					_, _ = s.MaybeDispatchNext(loopCtx, false, nowMs)
					return
				}
				s.RequestRefresh()
			}
		}, s.logger)
	}()
	go func() {
		defer s.wg.Done()
		s.syncLoop(loopCtx)
	}()

	s.RequestRefresh()
	return nil
}

// Stop shuts down background loops and closes the backend.
func (s *Service) Stop() {
	s.mu.Lock()
	cancel := s.cancel
	s.cancel = nil
	s.loopCtx = nil
	s.connected = false
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.wg.Wait()
	if s.backend != nil {
		_ = s.backend.Close()
	}
}

// RequestRefresh wakes the sync loop without blocking.
func (s *Service) RequestRefresh() {
	select {
	case s.refreshCh <- struct{}{}:
	default:
	}
}

// scheduleResync triggers staggered fallback refreshes after user playback actions,
// matching the original Python client's post-action resync cadence (0.7s, 2.2s).
func (s *Service) scheduleResync(delays ...time.Duration) {
	s.mu.Lock()
	ctx := s.loopCtx
	s.mu.Unlock()
	if ctx == nil {
		s.RequestRefresh()
		return
	}
	for _, d := range delays {
		delay := d
		go func() {
			timer := time.NewTimer(delay)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				s.RequestRefresh()
			}
		}()
	}
}

func (s *Service) syncLoop(ctx context.Context) {
	ticker := time.NewTicker(DefaultPollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.refreshCh:
			s.PollOnce(ctx)
		case <-ticker.C:
			s.PollOnce(ctx)
		}
	}
}

// PollOnce fetches cluster state, applies 350ms drift compensation, recovers stale locks,
// and dispatches at most one track via the JIT lookahead feeder.
func (s *Service) PollOnce(ctx context.Context) {
	if s.backend == nil {
		return
	}
	snap, err := s.backend.ClusterState(ctx)
	if err != nil {
		s.logger.Debug("cluster state poll failed", "err", err)
		return
	}
	nowMs := time.Now().UnixMilli()
	s.ApplyClusterSnapshot(snap, nowMs)
	_, _ = s.MaybeDispatchNext(ctx, false, nowMs)
}

// ApplyClusterSnapshot updates RoomState from Spotify cluster state using a 350ms drift guard.
func (s *Service) ApplyClusterSnapshot(snap ClusterSnapshot, nowMs int64) {
	if len(snap.Devices) > 0 || snap.ActiveDeviceID != "" {
		_, prevID, _ := s.state.Devices()
		s.state.SetDevices(snap.Devices, snap.ActiveDeviceID, snap.ActiveDeviceName)
		if prevID != snap.ActiveDeviceID && s.cb.OnDevice != nil {
			s.cb.OnDevice(snap.ActiveDeviceID, snap.ActiveDeviceName)
		}
	}

	if snap.TrackURI != "" {
		if s.state.MarkTrackStarted(snap.TrackURI) && s.cb.OnQueue != nil {
			s.cb.OnQueue(s.state.QueuePayload(nil))
		}
	}

	if s.state.SyncAutoplayPreview(snap.AutoplayPreview) && s.cb.OnQueue != nil {
		s.cb.OnQueue(s.state.QueuePayload(nil))
	}

	prev := s.state.NowPlayingAt(nowMs)
	prevURI := ""
	if prev.TrackURI != nil {
		prevURI = *prev.TrackURI
	}
	prevArt := ""
	if prev.AlbumArtURL != nil {
		prevArt = *prev.AlbumArtURL
	}
	if snap.TrackURI != "" && snap.TrackURI == prevURI && snap.AlbumArtURL == "" && prevArt != "" {
		snap.AlbumArtURL = prevArt
	}

	projectedPos := prev.LivePositionMS(nowMs)
	drift := math.Abs(float64(snap.PositionMs - projectedPos))
	artChanged := snap.TrackURI != "" && snap.AlbumArtURL != "" && snap.AlbumArtURL != prevArt
	changed := prevURI != snap.TrackURI ||
		prev.IsPlaying != snap.IsPlaying ||
		prev.VolumePercent != snap.VolumePercent ||
		artChanged ||
		drift >= DriftThresholdMs

	if !changed {
		return
	}

	updated := s.state.UpdateNowPlaying(func(np *core.NowPlaying) {
		if prevURI != snap.TrackURI {
			np.SkipVotes = []string{}
		}
		if snap.TrackURI == "" {
			np.TrackURI = nil
			np.Title = nil
			np.Artist = nil
			np.AlbumArtURL = nil
			np.DurationMs = 0
		} else {
			uri, title, artist := snap.TrackURI, snap.Title, snap.Artist
			np.TrackURI = &uri
			np.Title = &title
			np.Artist = &artist
			if snap.AlbumArtURL != "" {
				art := snap.AlbumArtURL
				np.AlbumArtURL = &art
			} else {
				np.AlbumArtURL = nil
			}
			np.DurationMs = snap.DurationMs
		}
		np.PositionMs = max(0, snap.PositionMs)
		np.IsPlaying = snap.IsPlaying
		if snap.VolumePercent >= 0 {
			np.VolumePercent = min(100, snap.VolumePercent)
		}
		np.UpdatedAt = nowMs
	})
	if s.cb.OnNowPlaying != nil {
		s.cb.OnNowPlaying(updated)
	}
}

// ShouldDispatchJIT returns true when playback is idle or within JITDispatchWindowMs of ending.
func (s *Service) ShouldDispatchJIT(nowMs int64) bool {
	np := s.state.NowPlayingAt(nowMs)
	if np.TrackURI == nil || *np.TrackURI == "" {
		return true
	}
	if np.DurationMs <= 0 {
		return false
	}
	remaining := np.DurationMs - np.LivePositionMS(nowMs)
	return remaining <= JITDispatchWindowMs
}

// MaybeDispatchNext unlocks stale locked items (>45s) and dispatches at most 1 track to Spotify.
func (s *Service) MaybeDispatchNext(ctx context.Context, force bool, nowMs int64) (*core.QueueItem, error) {
	if s.backend == nil {
		return nil, nil
	}
	nowSec := float64(nowMs) / 1000.0
	if _, unlocked := s.state.UnlockStaleLockedItem(nowSec); unlocked && s.cb.OnQueue != nil {
		s.cb.OnQueue(s.state.QueuePayload(nil))
	}

	candidate, ok := s.state.NextDispatchableItem()
	if !ok {
		return nil, nil
	}
	if !force && !s.ShouldDispatchJIT(nowMs) {
		return nil, nil
	}

	np := s.state.NowPlaying()
	isIdle := np.TrackURI == nil || *np.TrackURI == ""
	var err error
	if isIdle {
		if playErr := s.backend.Play(ctx, candidate.TrackURI); playErr == nil {
			err = nil
		} else {
			err = s.backend.QueueAdd(ctx, candidate.TrackURI)
		}
	} else {
		err = s.backend.QueueAdd(ctx, candidate.TrackURI)
	}
	if err != nil {
		s.logger.Warn("JIT dispatch failed", "track", candidate.TrackURI, "err", err)
		return nil, err
	}

	locked, ok := s.state.MarkItemLocked(candidate.ID, nowSec)
	if !ok {
		return nil, nil
	}
	if s.cb.OnPrefetch != nil {
		s.cb.OnPrefetch(locked)
	}
	if s.cb.OnQueue != nil {
		s.cb.OnQueue(s.state.QueuePayload(nil))
	}
	return &locked, nil
}

// ResumeFromHandoff resumes the previous host's track, position, and play/pause state.
func (s *Service) ResumeFromHandoff(ctx context.Context, trackURI string, positionMs int, isPlaying bool) error {
	if s.backend == nil || trackURI == "" {
		return nil
	}
	if err := s.backend.Play(ctx, trackURI); err != nil {
		return err
	}
	if positionMs > 1000 {
		_ = s.backend.Seek(ctx, positionMs)
	}
	if !isPlaying {
		_ = s.backend.Pause(ctx)
	}
	s.scheduleResync(700*time.Millisecond, 2200*time.Millisecond)
	return nil
}

// Search proxies track search to the Spotify backend.
func (s *Service) Search(ctx context.Context, query string, limit int) ([]TrackResult, error) {
	if s.backend == nil {
		return []TrackResult{}, nil
	}
	if limit <= 0 || limit > 30 {
		limit = 15
	}
	return s.backend.Search(ctx, query, limit)
}

// PlaybackAction executes play/pause/next/prev/seek/volume on Spotify Connect.
func (s *Service) PlaybackAction(ctx context.Context, action string, value *int) error {
	if s.backend == nil {
		return nil
	}
	var err error
	switch action {
	case "play":
		err = s.backend.Resume(ctx)
	case "pause":
		err = s.backend.Pause(ctx)
	case "next":
		err = s.backend.Next(ctx)
	case "prev":
		err = s.backend.Previous(ctx)
	case "seek":
		if value != nil {
			err = s.backend.Seek(ctx, max(0, *value))
		}
	case "volume":
		if value != nil {
			err = s.backend.Volume(ctx, max(0, min(100, *value)))
		}
	}
	if err == nil {
		s.scheduleResync(700*time.Millisecond, 2200*time.Millisecond)
	}
	return err
}

// SelectDevice transfers Spotify Connect playback to deviceID.
func (s *Service) SelectDevice(ctx context.Context, deviceID string) error {
	if s.backend == nil {
		return nil
	}
	if err := s.backend.Transfer(ctx, deviceID); err != nil {
		return err
	}
	s.scheduleResync(700*time.Millisecond, 2200*time.Millisecond)
	return nil
}
