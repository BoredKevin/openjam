package lyrics

import (
	"container/list"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	DefaultCacheSize  = 100
	DurationGuardSec  = 7.0
	OpenJamUserAgent  = "OpenJam/2.0.0 (+https://github.com/BoredKevin/openjam)"
)

var (
	parensCleanupRe = regexp.MustCompile(`\s*[\(\[].*?(feat\.?|ft\.?|remaster(?:ed)?|live|version|edit|mono|stereo|explicit|deluxe).*?[\)\]]`)
	nonAlnumRe      = regexp.MustCompile(`[^a-z0-9]+`)
)

// Result holds normalized lyrics resolved from the waterfall.
type Result struct {
	TrackURI    string `json:"trackUri"`
	Status      string `json:"status"`
	Data        string `json:"data"`
	Format      string `json:"format"`
	SyncType    string `json:"syncType"`
	SourceLabel string `json:"sourceLabel"`
	SourceURL   string `json:"sourceUrl"`
	ISRC        string `json:"isrc"`
	UpdatedAt   int64  `json:"updatedAt"`
}

// Config allows overriding endpoints and HTTP client for tests.
type Config struct {
	Client       *http.Client
	LRCRedBase   string
	DeezerBase   string
	LRCLibBase   string
	CacheSize    int
	UserAgent    string
}

type lruEntry struct {
	key string
	val Result
}

// Service resolves synced lyrics using singleflight coalescing and a bounded LRU cache.
// Waterfall: LRC.red search -> Deezer ISRC bridge (±7s guard) -> LRC.red by ISRC -> lrclib.net.
type Service struct {
	client     *http.Client
	lrcRedBase string
	deezerBase string
	lrclibBase string
	userAgent  string

	sf singleflight.Group

	mu    sync.Mutex
	max   int
	order *list.List
	items map[string]*list.Element
}

func NewService(cfg Config) *Service {
	client := cfg.Client
	if client == nil {
		client = &http.Client{Timeout: 8 * time.Second}
	}
	lrcRed := strings.TrimRight(cfg.LRCRedBase, "/")
	if lrcRed == "" {
		lrcRed = "https://lrc.red"
	}
	deezer := strings.TrimRight(cfg.DeezerBase, "/")
	if deezer == "" {
		deezer = "https://api.deezer.com"
	}
	lrclib := strings.TrimRight(cfg.LRCLibBase, "/")
	if lrclib == "" {
		lrclib = "https://lrclib.net"
	}
	ua := cfg.UserAgent
	if ua == "" {
		ua = OpenJamUserAgent
	}
	max := cfg.CacheSize
	if max <= 0 {
		max = DefaultCacheSize
	}
	return &Service{
		client:     client,
		lrcRedBase: lrcRed,
		deezerBase: deezer,
		lrclibBase: lrclib,
		userAgent:  ua,
		max:        max,
		order:      list.New(),
		items:      make(map[string]*list.Element, max),
	}
}

func cacheKey(trackURI, title, artist string) string {
	if trackURI != "" {
		return trackURI
	}
	return normalizeSimple(title) + "|" + normalizeSimple(artist)
}

func (s *Service) GetCached(trackURI, title, artist string) (Result, bool) {
	key := cacheKey(trackURI, title, artist)
	s.mu.Lock()
	defer s.mu.Unlock()
	if el, ok := s.items[key]; ok {
		s.order.MoveToFront(el)
		return el.Value.(lruEntry).val, true
	}
	return Result{}, false
}

func (s *Service) putCache(key string, res Result) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if el, ok := s.items[key]; ok {
		el.Value = lruEntry{key: key, val: res}
		s.order.MoveToFront(el)
		return
	}
	el := s.order.PushFront(lruEntry{key: key, val: res})
	s.items[key] = el
	for s.order.Len() > s.max {
		oldest := s.order.Back()
		if oldest == nil {
			break
		}
		s.order.Remove(oldest)
		delete(s.items, oldest.Value.(lruEntry).key)
	}
}

// Resolve returns cached lyrics or executes the singleflight waterfall.
func (s *Service) Resolve(ctx context.Context, trackURI, title, artist string, durationMs int) Result {
	key := cacheKey(trackURI, title, artist)
	if cached, ok := s.GetCached(trackURI, title, artist); ok {
		return cached
	}
	val, _, _ := s.sf.Do(key, func() (any, error) {
		res := s.resolveWaterfall(ctx, trackURI, title, artist, float64(durationMs)/1000.0)
		s.putCache(key, res)
		return res, nil
	})
	return val.(Result)
}

func (s *Service) resolveWaterfall(ctx context.Context, trackURI, title, artist string, durationSec float64) Result {
	cleanTitle := cleanTrackTitle(title)
	if cleanTitle == "" {
		cleanTitle = strings.TrimSpace(title)
	}
	if res, ok := s.fetchLRCRedSearch(ctx, trackURI, cleanTitle, artist, durationSec); ok {
		return res
	}
	if isrc := s.fetchDeezerISRC(ctx, cleanTitle, artist, durationSec); isrc != "" {
		if res, ok := s.fetchLRCRedByISRC(ctx, trackURI, isrc, durationSec); ok {
			return res
		}
	}
	if res, ok := s.fetchLRCLib(ctx, trackURI, cleanTitle, artist, durationSec); ok {
		return res
	}
	return Result{
		TrackURI:  trackURI,
		Status:    "not_found",
		SyncType:  "none",
		UpdatedAt: time.Now().UnixMilli(),
	}
}

func (s *Service) doJSON(ctx context.Context, endpoint string, out any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("User-Agent", s.userAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusOK && out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return resp.StatusCode, err
		}
	}
	return resp.StatusCode, nil
}

func (s *Service) fetchLRCRedSearch(ctx context.Context, trackURI, title, artist string, durationSec float64) (Result, bool) {
	q := url.Values{}
	q.Set("title", title)
	q.Set("artist", artist)
	var items []struct {
		Title        string  `json:"title"`
		Artist       string  `json:"artist"`
		Duration     float64 `json:"duration"`
		ISRC         string  `json:"isrc"`
		SyncedLyrics string  `json:"syncedLyrics"`
		PlainLyrics  string  `json:"plainLyrics"`
		Format       string  `json:"format"`
		URL          string  `json:"url"`
	}
	status, err := s.doJSON(ctx, s.lrcRedBase+"/api/search?"+q.Encode(), &items)
	if err != nil || status != http.StatusOK {
		return Result{}, false
	}
	for _, it := range items {
		if !durationMatches(it.Duration, durationSec) {
			continue
		}
		if it.SyncedLyrics != "" {
			format, syncType := detectFormatAndSync(it.SyncedLyrics, it.Format)
			return Result{
				TrackURI:    trackURI,
				Status:      "ready",
				Data:        it.SyncedLyrics,
				Format:      format,
				SyncType:    syncType,
				SourceLabel: "LRC.red",
				SourceURL:   it.URL,
				ISRC:        it.ISRC,
				UpdatedAt:   time.Now().UnixMilli(),
			}, true
		}
		if it.PlainLyrics != "" {
			return Result{
				TrackURI:    trackURI,
				Status:      "ready",
				Data:        it.PlainLyrics,
				Format:      "plain",
				SyncType:    "none",
				SourceLabel: "LRC.red",
				SourceURL:   it.URL,
				ISRC:        it.ISRC,
				UpdatedAt:   time.Now().UnixMilli(),
			}, true
		}
	}
	return Result{}, false
}

func (s *Service) fetchDeezerISRC(ctx context.Context, title, artist string, durationSec float64) string {
	q := url.Values{}
	q.Set("q", title+" "+artist)
	var payload struct {
		Data []struct {
			Title    string  `json:"title"`
			Duration float64 `json:"duration"`
			ISRC     string  `json:"isrc"`
		} `json:"data"`
	}
	status, err := s.doJSON(ctx, s.deezerBase+"/search?"+q.Encode(), &payload)
	if err != nil || status != http.StatusOK {
		return ""
	}
	for _, item := range payload.Data {
		if item.ISRC != "" && durationMatches(item.Duration, durationSec) {
			return item.ISRC
		}
	}
	return ""
}

func (s *Service) fetchLRCRedByISRC(ctx context.Context, trackURI, isrc string, durationSec float64) (Result, bool) {
	var item struct {
		Duration     float64 `json:"duration"`
		SyncedLyrics string  `json:"syncedLyrics"`
		PlainLyrics  string  `json:"plainLyrics"`
		Format       string  `json:"format"`
		URL          string  `json:"url"`
	}
	status, err := s.doJSON(ctx, s.lrcRedBase+"/api/isrc/"+url.PathEscape(isrc), &item)
	if err != nil || status != http.StatusOK || !durationMatches(item.Duration, durationSec) {
		return Result{}, false
	}
	data := item.SyncedLyrics
	format := "plain"
	syncType := "none"
	if data != "" {
		format, syncType = detectFormatAndSync(data, item.Format)
	} else if item.PlainLyrics != "" {
		data = item.PlainLyrics
	} else {
		return Result{}, false
	}
	return Result{
		TrackURI:    trackURI,
		Status:      "ready",
		Data:        data,
		Format:      format,
		SyncType:    syncType,
		SourceLabel: "LRC.red",
		SourceURL:   item.URL,
		ISRC:        isrc,
		UpdatedAt:   time.Now().UnixMilli(),
	}, true
}

func (s *Service) fetchLRCLib(ctx context.Context, trackURI, title, artist string, durationSec float64) (Result, bool) {
	q := url.Values{}
	q.Set("track_name", title)
	q.Set("artist_name", artist)
	var item struct {
		Duration     float64 `json:"duration"`
		SyncedLyrics string  `json:"syncedLyrics"`
		PlainLyrics  string  `json:"plainLyrics"`
	}
	status, err := s.doJSON(ctx, s.lrclibBase+"/api/get?"+q.Encode(), &item)
	if err != nil || status != http.StatusOK || !durationMatches(item.Duration, durationSec) {
		return Result{}, false
	}
	if item.SyncedLyrics != "" {
		format, syncType := detectFormatAndSync(item.SyncedLyrics, "")
		return Result{
			TrackURI:    trackURI,
			Status:      "ready",
			Data:        item.SyncedLyrics,
			Format:      format,
			SyncType:    syncType,
			SourceLabel: "LRCLIB",
			SourceURL:   s.lrclibBase,
			UpdatedAt:   time.Now().UnixMilli(),
		}, true
	}
	if item.PlainLyrics != "" {
		return Result{
			TrackURI:    trackURI,
			Status:      "ready",
			Data:        item.PlainLyrics,
			Format:      "plain",
			SyncType:    "none",
			SourceLabel: "LRCLIB",
			SourceURL:   s.lrclibBase,
			UpdatedAt:   time.Now().UnixMilli(),
		}, true
	}
	return Result{}, false
}

func cleanTrackTitle(title string) string {
	return strings.TrimSpace(parensCleanupRe.ReplaceAllString(title, ""))
}

func normalizeSimple(s string) string {
	return strings.Trim(nonAlnumRe.ReplaceAllString(strings.ToLower(s), " "), " ")
}

func durationMatches(candidateSec, targetSec float64) bool {
	if targetSec <= 0 || candidateSec <= 0 {
		return true
	}
	return math.Abs(candidateSec-targetSec) <= DurationGuardSec
}

func detectFormatAndSync(data, hint string) (format, syncType string) {
	lower := strings.ToLower(strings.TrimSpace(data))
	hint = strings.ToLower(strings.TrimSpace(hint))
	if hint == "ttml" || strings.Contains(lower, "<tt") {
		if strings.Contains(lower, "<span begin=") {
			return "ttml", "word"
		}
		return "ttml", "line"
	}
	if strings.Contains(data, "[") && strings.Contains(data, "]") && strings.Contains(data, ":") {
		if strings.Contains(data, "<") && strings.Contains(data, ">") {
			return "lrc", "word"
		}
		return "lrc", "line"
	}
	return "plain", "none"
}
