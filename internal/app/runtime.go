package app

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/BoredKevin/openjam/internal/atomicfile"
	"github.com/BoredKevin/openjam/internal/cookies"
	"github.com/BoredKevin/openjam/internal/core"
	"github.com/BoredKevin/openjam/internal/logbuf"
	"github.com/BoredKevin/openjam/internal/lyrics"
	"github.com/BoredKevin/openjam/internal/server"
	"github.com/BoredKevin/openjam/internal/spotify"
	"github.com/BoredKevin/openjam/internal/tunnel"
)

// Options configures a Host Runtime.
type Options struct {
	Host      string
	Port      int
	RoomName  string
	BrokerURL string
	NoTunnel  bool
	NoSpotify bool
	SpDC      string
	SpT       string
	Debug     bool
	Backend   spotify.Backend
	State     *core.RoomState
}

// Runtime wires together all OpenJam host subsystems for both CLI and GUI modes.
type Runtime struct {
	Opts    Options
	State   *core.RoomState
	Lyrics  *lyrics.Service
	Spotify *spotify.Service
	Server  *server.Server
	Tunnel  *tunnel.Manager
	Logs    *logbuf.Buffer
	Logger  *slog.Logger

	mu            sync.Mutex
	httpServer    *http.Server
	listener      net.Listener
	boundPort     int
	handedOff     bool
	lastLyricsURI string
}

func NewRuntime(opts Options, state *core.RoomState) *Runtime {
	if opts.Host == "" {
		opts.Host = "127.0.0.1"
	}
	if opts.Port < 0 {
		opts.Port = 8000
	}
	if opts.BrokerURL == "" {
		opts.BrokerURL = tunnel.DefaultBrokerURL
	}
	if state == nil {
		state = core.NewRoomState(core.Options{RoomName: opts.RoomName})
	}

	buf := logbuf.NewBuffer(300)
	level := slog.LevelInfo
	if opts.Debug {
		level = slog.LevelDebug
	}
	logger := slog.New(logbuf.NewHandler(buf, os.Stderr, level))

	lyricSvc := lyrics.NewService(lyrics.Config{})
	rt := &Runtime{
		Opts:   opts,
		State:  state,
		Lyrics: lyricSvc,
		Logs:   buf,
		Logger: logger,
	}

	srv := server.New(server.Config{
		State:  state,
		Lyrics: lyricSvc,
		OnHandoffComplete: func(newTunnelURL string) {
			rt.mu.Lock()
			rt.handedOff = true
			rt.mu.Unlock()
			rt.Logger.Info("room handed off to new host", "tunnelUrl", newTunnelURL)
		},
	})
	rt.Server = srv

	if !opts.NoSpotify {
		if opts.Backend == nil {
			opts.Backend = spotify.NewSpogoBackend(core.DefaultConfigDir())
		}
		spSvc := spotify.NewService(state, opts.Backend, spotify.Callbacks{
			OnNowPlaying: func(np core.NowPlaying) {
				srv.Hub().Broadcast("now_playing", np)

				trackURI := ""
				if np.TrackURI != nil {
					trackURI = *np.TrackURI
				}

				rt.mu.Lock()
				if trackURI == rt.lastLyricsURI {
					rt.mu.Unlock()
					return
				}
				rt.lastLyricsURI = trackURI
				rt.mu.Unlock()

				if trackURI == "" {
					return
				}
				title, artist := "", ""
				if np.Title != nil {
					title = *np.Title
				}
				if np.Artist != nil {
					artist = *np.Artist
				}
				go func(uri, t, a string, dur int) {
					res := lyricSvc.Resolve(context.Background(), uri, t, a, dur)
					// Skip stale broadcast if track changed while resolving.
					rt.mu.Lock()
					currentURI := rt.lastLyricsURI
					rt.mu.Unlock()
					if currentURI != uri {
						return
					}
					ls := core.LyricsState{
						TrackURI:  &uri,
						Status:    res.Status,
						UpdatedAt: res.UpdatedAt,
						SyncType:  res.SyncType,
					}
					if res.Data != "" {
						ls.Data = &res.Data
					}
					if res.Format != "" {
						ls.Format = &res.Format
					}
					if res.SourceLabel != "" {
						ls.SourceLabel = &res.SourceLabel
					}
					if res.SourceURL != "" {
						ls.SourceURL = &res.SourceURL
					}
					if res.ISRC != "" {
						ls.ISRC = &res.ISRC
					}
					state.SetLyrics(ls)
					srv.Hub().Broadcast("lyrics_updated", ls)
				}(trackURI, title, artist, np.DurationMs)
			},
			OnQueue: func(q core.QueuePayload) {
				srv.Hub().Broadcast("queue_updated", q)
			},
			OnDevice: func(activeID, activeName string) {
				srv.Hub().Broadcast("device_updated", map[string]any{
					"activeDeviceId":   activeID,
					"activeDeviceName": activeName,
				})
			},
			OnPrefetch: func(item core.QueueItem) {
				go func() {
					_ = lyricSvc.Resolve(context.Background(), item.TrackURI, item.Title, item.Artist, item.DurationMs)
				}()
			},
		}, logger)
		rt.Spotify = spSvc
		srv.SetSpotify(spSvc)
	}

	rt.Tunnel = tunnel.NewManager(opts.Port, opts.BrokerURL, core.DefaultConfigDir(), logger)
	return rt
}

// StartServer binds the local HTTP/WS listener and begins serving requests.
func (r *Runtime) StartServer() (int, error) {
	addr := fmt.Sprintf("%s:%d", r.Opts.Host, r.Opts.Port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	httpSrv := &http.Server{
		Handler:           r.Server,
		ReadHeaderTimeout: 10 * time.Second,
	}
	r.mu.Lock()
	r.listener = ln
	r.httpServer = httpSrv
	r.boundPort = port
	r.mu.Unlock()

	r.Tunnel = tunnel.NewManager(port, r.Opts.BrokerURL, core.DefaultConfigDir(), r.Logger)
	go func() {
		if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
			r.Logger.Error("HTTP server stopped unexpectedly", "err", err)
		}
	}()
	return port, nil
}

// BoundPort returns the active listening TCP port.
func (r *Runtime) BoundPort() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.boundPort
}

// SaveSpDC persists sp_dc/sp_t cookies atomically under ~/.openjam/cookies.json.
func SaveSpDC(spDC, spT string) error {
	path := filepath.Join(core.DefaultConfigDir(), "cookies.json")
	content := fmt.Sprintf(`[{"name":"sp_dc","value":%q,"domain":".spotify.com"},{"name":"sp_t","value":%q,"domain":".spotify.com"}]`+"\n", spDC, spT)
	return atomicfile.Write(path, []byte(content))
}

// Stop gracefully tears down tunnel, Spotify, and HTTP server.
func (r *Runtime) Stop() {
	r.mu.Lock()
	handedOff := r.handedOff
	httpSrv := r.httpServer
	r.mu.Unlock()

	if r.Tunnel != nil {
		_ = r.Tunnel.Stop(!handedOff)
	}
	if r.Spotify != nil {
		r.Spotify.Stop()
	}
	if httpSrv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = httpSrv.Shutdown(ctx)
		cancel()
	}
}

// ImportBrowserCookies extracts Spotify cookies from installed desktop browsers via sweetcookie
// and saves them atomically to ~/.openjam/cookies.json.
func ImportBrowserCookies(ctx context.Context, browser, profile string) (int, error) {
	src := cookies.BrowserSource{
		Browser: browser,
		Profile: profile,
		Domain:  "open.spotify.com",
	}
	list, err := src.Cookies(ctx)
	if err != nil {
		return 0, err
	}
	if len(list) == 0 {
		return 0, cookies.ErrNoCookies
	}
	path := filepath.Join(core.DefaultConfigDir(), "cookies.json")
	if err := cookies.Write(path, list); err != nil {
		return 0, err
	}
	return len(list), nil
}

// ImportWebView2Cookies extracts Spotify cookies directly from a Wails WebView2
// user data directory (which uses Microsoft Edge's Chromium SQLite + DPAPI store)
// and saves them atomically to ~/.openjam/cookies.json.
func ImportWebView2Cookies(ctx context.Context, userDataDir string) (int, error) {
	if userDataDir == "" {
		return 0, cookies.ErrNoCookies
	}
	candidates := []string{
		filepath.Join(userDataDir, "EBWebView", "Default", "Network", "Cookies"),
		filepath.Join(userDataDir, "EBWebView", "Default"),
		filepath.Join(userDataDir, "Default", "Network", "Cookies"),
		filepath.Join(userDataDir, "Default"),
	}
	var lastErr error
	for _, cand := range candidates {
		if _, err := os.Stat(cand); err != nil {
			continue
		}
		n, err := ImportBrowserCookies(ctx, "edge", cand)
		if err == nil && n > 0 {
			return n, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return 0, lastErr
	}
	return 0, cookies.ErrNoCookies
}
