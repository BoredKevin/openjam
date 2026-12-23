package lyrics

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
)

func TestWaterfallFallbackAndISRCGuard(t *testing.T) {
	var lrcHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/search":
			lrcHits.Add(1)
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case "/search":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"title": "Bad Dur", "duration": 999, "isrc": "BADISRC"},
					{"title": "Good Dur", "duration": 182, "isrc": "GOODISRC"},
				},
			})
		case "/api/isrc/GOODISRC":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"duration":     181,
				"syncedLyrics": "[00:01.00]Hello world",
				"url":          "https://lrc.red/1",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	svc := NewService(Config{
		LRCRedBase: srv.URL,
		DeezerBase: srv.URL,
		LRCLibBase: srv.URL,
		CacheSize:  2,
	})

	// Singleflight coalescing across concurrent requests for the same track.
	var wg sync.WaitGroup
	results := make([]Result, 4)
	for i := range 4 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = svc.Resolve(context.Background(), "spotify:track:1", "Song (Remastered)", "Artist", 180000)
		}(i)
	}
	wg.Wait()

	for _, r := range results {
		if r.Status != "ready" || r.ISRC != "GOODISRC" || r.Format != "lrc" || r.SyncType != "line" {
			t.Fatalf("unexpected resolved result: %+v", r)
		}
	}
	if hits := lrcHits.Load(); hits != 1 {
		t.Fatalf("expected singleflight to coalesce to 1 upstream call, got %d", hits)
	}

	// Second call hits cache without upstream request.
	cached := svc.Resolve(context.Background(), "spotify:track:1", "Song", "Artist", 180000)
	if cached.ISRC != "GOODISRC" || lrcHits.Load() != 1 {
		t.Fatalf("expected cached hit, got hits=%d res=%+v", lrcHits.Load(), cached)
	}
}

func TestLRCLibFallbackAndLRUEviction(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/get":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"duration":     200,
				"syncedLyrics": "[00:05.00]Fallback line",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	svc := NewService(Config{
		LRCRedBase: srv.URL,
		DeezerBase: srv.URL,
		LRCLibBase: srv.URL,
		CacheSize:  2,
	})
	res := svc.Resolve(context.Background(), "spotify:track:a", "A", "Artist", 200000)
	if res.SourceLabel != "LRCLIB" || res.Status != "ready" {
		t.Fatalf("expected LRCLIB fallback, got %+v", res)
	}
	_ = svc.Resolve(context.Background(), "spotify:track:b", "B", "Artist", 200000)
	_ = svc.Resolve(context.Background(), "spotify:track:c", "C", "Artist", 200000)
	if _, ok := svc.GetCached("spotify:track:a", "A", "Artist"); ok {
		t.Fatal("expected oldest entry 'a' to be evicted by LRU")
	}
}
