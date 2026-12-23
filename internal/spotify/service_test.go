package spotify

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/BoredKevin/openjam/internal/core"
	"github.com/coder/websocket"
)

type fakeBackend struct {
	mu      sync.Mutex
	queued  []string
	played  []string
	seekPos int
	paused  bool
	cluster ClusterSnapshot
}

func (f *fakeBackend) Connect(context.Context, string, string) error { return nil }
func (f *fakeBackend) Close() error                                  { return nil }
func (f *fakeBackend) Search(context.Context, string, int) ([]TrackResult, error) {
	return []TrackResult{{TrackURI: "spotify:track:s1", Title: "Song 1"}}, nil
}
func (f *fakeBackend) ClusterState(context.Context) (ClusterSnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cluster, nil
}
func (f *fakeBackend) Play(_ context.Context, uri string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.played = append(f.played, uri)
	return nil
}
func (f *fakeBackend) Pause(context.Context) error {
	f.mu.Lock()
	f.paused = true
	f.mu.Unlock()
	return nil
}
func (f *fakeBackend) Resume(context.Context) error   { return nil }
func (f *fakeBackend) Next(context.Context) error     { return nil }
func (f *fakeBackend) Previous(context.Context) error { return nil }
func (f *fakeBackend) Seek(_ context.Context, pos int) error {
	f.mu.Lock()
	f.seekPos = pos
	f.mu.Unlock()
	return nil
}
func (f *fakeBackend) Volume(context.Context, int) error         { return nil }
func (f *fakeBackend) Transfer(context.Context, string) error    { return nil }
func (f *fakeBackend) AccessToken(context.Context) (string, error) { return "tok", nil }
func (f *fakeBackend) QueueAdd(_ context.Context, uri string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queued = append(f.queued, uri)
	return nil
}

func TestResolveDeviceIDFallback(t *testing.T) {
	dir := t.TempDir()
	if got := ResolveDeviceID(dir, "explicit-sp-t"); got != "explicit-sp-t" {
		t.Fatalf("expected explicit sp_t, got %q", got)
	}
	id1 := ResolveDeviceID(dir, "")
	id2 := ResolveDeviceID(dir, "")
	if len(id1) < 16 || id1 != id2 {
		t.Fatalf("expected stable persisted fallback device ID, got %q vs %q", id1, id2)
	}
}

func TestJITDispatchDriftAndHandoff(t *testing.T) {
	state := core.NewRoomState(core.Options{
		HostPin:      "1111",
		BansPath:     t.TempDir() + "/bans.json",
		SettingsPath: t.TempDir() + "/settings.json",
	})
	fb := &fakeBackend{}
	var npBroadcasts int
	svc := NewService(state, fb, Callbacks{
		OnNowPlaying: func(core.NowPlaying) { npBroadcasts++ },
	}, nil)

	nowMs := int64(1_000_000)
	// Playing with >15s remaining -> should NOT dispatch.
	state.AddToQueue(core.QueueItem{TrackURI: "spotify:track:next", Title: "Next", AddedBy: "u1"})
	svc.ApplyClusterSnapshot(ClusterSnapshot{
		TrackURI:   "spotify:track:curr",
		Title:      "Curr",
		DurationMs: 180000,
		PositionMs: 10000,
		IsPlaying:  true,
	}, nowMs)
	if npBroadcasts != 1 {
		t.Fatalf("expected 1 broadcast on track change, got %d", npBroadcasts)
	}
	// Small drift (<350ms) should NOT broadcast.
	svc.ApplyClusterSnapshot(ClusterSnapshot{
		TrackURI:   "spotify:track:curr",
		Title:      "Curr",
		DurationMs: 180000,
		PositionMs: 10100,
		IsPlaying:  true,
	}, nowMs+100)
	if npBroadcasts != 1 {
		t.Fatalf("expected drift below 350ms to be ignored, got %d", npBroadcasts)
	}
	if item, err := svc.MaybeDispatchNext(context.Background(), false, nowMs); err != nil || item != nil {
		t.Fatalf("expected no JIT dispatch with >15s left, got %+v err=%v", item, err)
	}

	// Within 15s of ending -> dispatches exactly 1 item and locks it.
	svc.ApplyClusterSnapshot(ClusterSnapshot{
		TrackURI:   "spotify:track:curr",
		Title:      "Curr",
		DurationMs: 180000,
		PositionMs: 170000,
		IsPlaying:  true,
	}, nowMs+5000)
	item, err := svc.MaybeDispatchNext(context.Background(), false, nowMs+5000)
	if err != nil || item == nil || item.Status != core.QueueStatusLocked {
		t.Fatalf("expected locked JIT dispatch, got %+v err=%v", item, err)
	}
	if len(fb.queued) != 1 || fb.queued[0] != "spotify:track:next" {
		t.Fatalf("unexpected queued tracks: %+v", fb.queued)
	}

	// Handoff resume replays track, seeks, and pauses if needed.
	if err := svc.ResumeFromHandoff(context.Background(), "spotify:track:curr", 42000, false); err != nil {
		t.Fatalf("ResumeFromHandoff failed: %v", err)
	}
	if fb.seekPos != 42000 || !fb.paused {
		t.Fatalf("expected seek=42000 and paused=true, got seek=%d paused=%v", fb.seekPos, fb.paused)
	}
}

func TestDealerLoopReceivesClusterPush(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.CloseNow() }()
		_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"uri":"hm://connect-state/v1/cluster","headers":{"Spotify-Connection-Id":"cid-1"}}`))
		time.Sleep(100 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	got := make(chan DealerEvent, 1)
	go DealerLoop(ctx, wsURL, func(context.Context) (string, error) {
		return "tok", nil
	}, func(ev DealerEvent) {
		select {
		case got <- ev:
			cancel()
		default:
		}
	}, nil)

	select {
	case ev := <-got:
		if ev.ConnectionID != "cid-1" || !strings.Contains(ev.URI, "connect-state") {
			t.Fatalf("unexpected dealer event: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for dealer cluster push")
	}
}
