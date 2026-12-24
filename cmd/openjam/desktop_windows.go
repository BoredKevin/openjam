//go:build windows

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/BoredKevin/openjam/gui"
	"github.com/BoredKevin/openjam/internal/app"
	"github.com/BoredKevin/openjam/internal/core"
	"github.com/BoredKevin/openjam/internal/tunnel"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

type desktopState struct {
	mu             sync.Mutex
	tunnelStatus   string // "prewarming", "propagating", "waiting_for_spotify", "registering", "connected", "error"
	tunnelMsg      string
	tunnelErr      string
	spotifyChecked bool
	spotifyErr     string
	registering    bool
	cancelTunnel   context.CancelFunc
}

func runDesktopOrCLI() int {
	rt := app.NewRuntime(app.Options{
		Host:      "127.0.0.1",
		Port:      8000,
		BrokerURL: tunnel.DefaultBrokerURL,
		SpDC:      firstNonEmpty(os.Getenv("OPENJAM_SP_DC"), os.Getenv("SPOTIFY_COOKIE")),
	}, nil)

	if _, err := rt.StartServer(); err != nil {
		// Fall back to an ephemeral local port if 8000 is already occupied.
		rt.Opts.Port = 0
		if _, err2 := rt.StartServer(); err2 != nil {
			fmt.Fprintf(os.Stderr, "Failed to start local server: %v\n", err2)
			return 1
		}
	}
	defer rt.Stop()

	webviewDataDir := filepath.Join(core.DefaultConfigDir(), "webview2")
	_ = os.MkdirAll(webviewDataDir, 0o700)

	ds := &desktopState{
		tunnelStatus: "prewarming",
		tunnelMsg:    "Pre-warming Cloudflare Quick Tunnel...",
	}

	// Register the room code on jam.bkev.in using the pre-warmed (and 1.1.1.1-verified) tunnel.
	// Only invoked once Spotify is connected (or when the user manually clicks Retry).
	startTunnel := func() {
		ds.mu.Lock()
		if ds.registering {
			ds.mu.Unlock()
			return
		}
		if ds.cancelTunnel != nil {
			ds.cancelTunnel()
		}
		ctx, cancel := context.WithCancel(context.Background())
		ds.cancelTunnel = cancel
		ds.registering = true
		ds.tunnelStatus = "registering"
		ds.tunnelMsg = "Registering room code on jam.bkev.in..."
		ds.tunnelErr = ""
		ds.mu.Unlock()

		go func() {
			reg, err := rt.Tunnel.Start(ctx)
			ds.mu.Lock()
			defer ds.mu.Unlock()
			ds.registering = false
			if err != nil {
				ds.tunnelStatus = "error"
				ds.tunnelErr = err.Error()
				ds.tunnelMsg = "Tunnel error (local still active)"
				rt.Logger.Error("tunnel startup failed", "err", err)
				return
			}
			rt.State.SetRoomRegistration(reg.Code, reg.RevokeToken)
			ds.tunnelStatus = "connected"
			ds.tunnelMsg = "Online"
			ds.tunnelErr = ""
			rt.Logger.Info("room online", "code", reg.Code, "tunnelUrl", reg.TunnelURL)
		}()
	}

	ensureTunnelRegistered := func() {
		if rt.State.RoomCode() != "" {
			return
		}
		if rt.Spotify != nil && !rt.Spotify.IsConnected() {
			return
		}
		startTunnel()
	}

	captureWebViewSession := func() (int, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		n, err := app.ImportWebView2Cookies(ctx, webviewDataDir)
		if err != nil {
			return 0, err
		}
		if rt.Spotify != nil {
			rt.Spotify.Stop()
			if err := rt.Spotify.Start(context.Background(), "", ""); err != nil {
				ds.mu.Lock()
				ds.spotifyChecked = true
				ds.spotifyErr = err.Error()
				ds.mu.Unlock()
				return n, err
			}
		}
		ds.mu.Lock()
		ds.spotifyChecked = true
		ds.spotifyErr = ""
		ds.mu.Unlock()
		ensureTunnelRegistered()
		return n, nil
	}

	var wailsApp *application.App
	openLoginWebview := func() {
		if wailsApp == nil {
			return
		}
		if win, ok := wailsApp.Window.GetByName("spotify-login"); ok {
			win.Show()
			win.Focus()
			return
		}
		win := wailsApp.Window.NewWithOptions(application.WebviewWindowOptions{
			Name:             "spotify-login",
			Title:            "Sign in to Spotify — Close window when done",
			Width:            520,
			Height:           720,
			URL:              "https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F",
			BackgroundColour: application.NewRGB(17, 18, 20),
		})
		win.OnWindowEvent(events.Common.WindowClosing, func(_ *application.WindowEvent) {
			go func() {
				// Give WebView2 a brief moment to flush its SQLite Cookies WAL.
				time.Sleep(450 * time.Millisecond)
				if n, err := captureWebViewSession(); err == nil {
					rt.Logger.Info("captured Spotify session from WebView2", "cookies", n)
				} else {
					rt.Logger.Info("no Spotify cookies captured on login window close", "err", err)
				}
			}()
		})
	}

	mux := buildDesktopMux(rt, ds, startTunnel, ensureTunnelRegistered, func(url string) {
		if wailsApp != nil {
			_ = wailsApp.Browser.OpenURL(url)
		}
	}, openLoginWebview, captureWebViewSession)

	wailsApp = application.New(application.Options{
		Name:        "OpenJam",
		Description: "Collaborative Spotify Connect jam room host",
		Icon:        gui.TrayIcon,
		Assets: application.AssetOptions{
			Handler:        mux,
			DisableLogging: true,
		},
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
			WebviewUserDataPath:           webviewDataDir,
		},
	})

	showOrCreateWindow := func() {
		if win, ok := wailsApp.Window.GetByName("main"); ok {
			win.Show()
			win.Focus()
			return
		}
		wailsApp.Window.NewWithOptions(application.WebviewWindowOptions{
			Name:             "main",
			Title:            "OpenJam Host",
			Width:            400,
			Height:           580,
			MinWidth:         350,
			MinHeight:        440,
			URL:              "/",
			BackgroundColour: application.NewRGB(17, 18, 20),
		})
	}

	tray := wailsApp.SystemTray.New()
	tray.SetIcon(gui.TrayIcon)
	tray.SetTooltip("OpenJam Host")
	tray.OnClick(showOrCreateWindow)

	menu := application.NewMenu()
	menu.Add("Open OpenJam").OnClick(func(_ *application.Context) { showOrCreateWindow() })
	menu.Add("Open jam.bkev.in").OnClick(func(_ *application.Context) {
		code := rt.State.RoomCode()
		u := "https://jam.bkev.in"
		if code != "" {
			u = fmt.Sprintf("https://jam.bkev.in/#c=%s", code)
		}
		_ = wailsApp.Browser.OpenURL(u)
	})
	menu.AddSeparator()
	menu.Add("Quit OpenJam").OnClick(func(_ *application.Context) {
		wailsApp.Quit()
	})
	tray.SetMenu(menu)

	// Open the minimal window immediately and pre-warm cloudflared + 1.1.1.1 propagation
	// silently in the background. Broker registration waits until Spotify is connected.
	showOrCreateWindow()
	rt.Tunnel.Prewarm(context.Background())

	if rt.Spotify != nil {
		go func() {
			err := rt.Spotify.Start(context.Background(), rt.Opts.SpDC, rt.Opts.SpT)
			ds.mu.Lock()
			ds.spotifyChecked = true
			if err != nil {
				ds.spotifyErr = err.Error()
			} else {
				ds.spotifyErr = ""
			}
			ds.mu.Unlock()
			if err != nil {
				rt.Logger.Info("spotify not connected yet", "err", err)
				return
			}
			ensureTunnelRegistered()
		}()
	} else {
		ds.mu.Lock()
		ds.spotifyChecked = true
		ds.mu.Unlock()
		startTunnel()
	}

	if err := wailsApp.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "Wails error: %v\n", err)
		return 1
	}
	return 0
}

func computeTunnelDisplay(rt *app.Runtime, ds *desktopState) (status, msg, errStr string) {
	ds.mu.Lock()
	s, m, e, registering := ds.tunnelStatus, ds.tunnelMsg, ds.tunnelErr, ds.registering
	ds.mu.Unlock()

	if rt.State.RoomCode() != "" || s == "connected" {
		return "connected", "Online", ""
	}
	if s == "error" && e != "" {
		return "error", "Tunnel error (local still active)", e
	}
	if registering {
		return "registering", "Registering room code on jam.bkev.in...", ""
	}

	phase, phaseErr := rt.Tunnel.Phase()
	spConnected := rt.Spotify == nil || rt.Spotify.IsConnected()
	switch phase {
	case tunnel.PhasePrewarming:
		return "prewarming", "Starting Cloudflare Quick Tunnel...", ""
	case tunnel.PhasePropagating:
		return "propagating", "Verifying Cloudflare edge via 1.1.1.1...", ""
	case tunnel.PhaseReady:
		if !spConnected {
			return "waiting_for_spotify", "Tunnel ready — connect Spotify to go live", ""
		}
		return "registering", "Tunnel ready — registering room...", ""
	case tunnel.PhaseRegistering:
		return "registering", "Registering room code on jam.bkev.in...", ""
	case tunnel.PhaseConnected:
		return "connected", "Online", ""
	case tunnel.PhaseError:
		if phaseErr == "" {
			phaseErr = e
		}
		return "error", "Tunnel error (local still active)", phaseErr
	default:
		if !spConnected {
			return "waiting_for_spotify", "Connect Spotify to start room", ""
		}
		return s, m, e
	}
}

// buildDesktopMux serves gui/index.html and loopback-only /_desktop/* control routes
// that are never exposed through the public cloudflared tunnel.
func buildDesktopMux(
	rt *app.Runtime,
	ds *desktopState,
	retryTunnel func(),
	ensureTunnelRegistered func(),
	openURL func(string),
	openLoginWebview func(),
	captureWebViewSession func() (int, error),
) http.Handler {
	mux := http.NewServeMux()

	writeJSON := func(w http.ResponseWriter, status int, v any) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" && r.URL.Path != "/index.html" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(gui.IndexHTML)
	})

	mux.HandleFunc("GET /_desktop/status", func(w http.ResponseWriter, _ *http.Request) {
		tStatus, tMsg, tErr := computeTunnelDisplay(rt, ds)
		ds.mu.Lock()
		spChecked, spErr := ds.spotifyChecked, ds.spotifyErr
		ds.mu.Unlock()
		spConnected := rt.Spotify != nil && rt.Spotify.IsConnected()

		writeJSON(w, http.StatusOK, map[string]any{
			"roomCode":         rt.State.RoomCode(),
			"hostPin":          rt.State.HostPin(),
			"tunnelStatus":     tStatus,
			"tunnelMessage":    tMsg,
			"tunnelError":      tErr,
			"spotifyConnected": spConnected,
			"spotifyChecked":   spChecked,
			"spotifyError":     spErr,
			"needsSpotifyAuth": spChecked && !spConnected,
			"snapshot":         rt.State.Snapshot(nil),
		})
	})

	mux.HandleFunc("GET /_desktop/logs", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"entries": rt.Logs.Entries(),
		})
	})

	mux.HandleFunc("POST /_desktop/retry-tunnel", func(w http.ResponseWriter, _ *http.Request) {
		retryTunnel()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /_desktop/open-web", func(w http.ResponseWriter, _ *http.Request) {
		code := rt.State.RoomCode()
		u := "https://jam.bkev.in"
		if code != "" {
			u = fmt.Sprintf("https://jam.bkev.in/#c=%s", code)
		}
		openURL(u)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /_desktop/playback", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action string `json:"action"`
			Value  *int   `json:"value"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		if body.Action == "previous" {
			body.Action = "prev"
		}
		if rt.Spotify != nil {
			if err := rt.Spotify.PlaybackAction(r.Context(), body.Action, body.Value); err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("PATCH /_desktop/permissions", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			AllowGuestQueue  *bool `json:"allowGuestQueue"`
			RequireApproval  *bool `json:"requireApproval"`
			BlockExplicit    *bool `json:"blockExplicit"`
			AllowGuestVolume *bool `json:"allowGuestVolume"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		perms := rt.State.UpdatePermissions(func(p *core.Permissions) {
			if body.AllowGuestQueue != nil {
				p.AllowGuestQueue = *body.AllowGuestQueue
			}
			if body.RequireApproval != nil {
				p.RequireApproval = *body.RequireApproval
			}
			if body.BlockExplicit != nil {
				p.BlockExplicit = *body.BlockExplicit
			}
			if body.AllowGuestVolume != nil {
				p.AllowGuestVolume = *body.AllowGuestVolume
			}
		})
		rt.Server.Hub().Broadcast("permissions_updated", perms)
		writeJSON(w, http.StatusOK, perms)
	})

	mux.HandleFunc("POST /_desktop/members/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		var body struct {
			Action string `json:"action"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch body.Action {
		case "mute":
			rt.State.SetMemberMuted(id, true)
		case "unmute":
			rt.State.SetMemberMuted(id, false)
		case "kick":
			rt.State.KickMember(id)
			rt.Server.Hub().DisconnectMember(id, 4401, "Kicked by host")
		case "ban":
			rt.State.PermabanMember(id, "host-gui", "", false)
			rt.Server.Hub().DisconnectMember(id, 4401, "Banned by host")
		case "promote":
			rt.State.SetMemberRole(id, core.RoleCohost)
		case "demote":
			rt.State.SetMemberRole(id, core.RoleGuest)
		}
		rt.Server.Hub().Broadcast("members_updated", rt.State.Snapshot(nil).Members)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /_desktop/auth/paste", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			SpDC string `json:"spDc"`
			SpT  string `json:"spT"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.SpDC) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "sp_dc is required"})
			return
		}
		spDC, spT := strings.TrimSpace(body.SpDC), strings.TrimSpace(body.SpT)
		if err := app.SaveSpDC(spDC, spT); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		if rt.Spotify != nil {
			rt.Spotify.Stop()
			if err := rt.Spotify.Start(context.Background(), spDC, spT); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Saved, but Spotify auth failed: " + err.Error()})
				return
			}
		}
		ds.mu.Lock()
		ds.spotifyChecked = true
		ds.spotifyErr = ""
		ds.mu.Unlock()
		ensureTunnelRegistered()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /_desktop/device", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			DeviceID string `json:"deviceId"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deviceId is required"})
			return
		}
		if rt.Spotify != nil {
			if err := rt.Spotify.SelectDevice(r.Context(), strings.TrimSpace(body.DeviceID)); err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /_desktop/auth/login-webview", func(w http.ResponseWriter, _ *http.Request) {
		if openLoginWebview != nil {
			openLoginWebview()
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /_desktop/auth/capture-webview", func(w http.ResponseWriter, _ *http.Request) {
		n, err := captureWebViewSession()
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": n})
	})

	mux.HandleFunc("POST /_desktop/auth/import", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Browser string `json:"browser"`
			Profile string `json:"profile"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		n, err := app.ImportBrowserCookies(r.Context(), strings.TrimSpace(body.Browser), strings.TrimSpace(body.Profile))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		if rt.Spotify != nil {
			rt.Spotify.Stop()
			if err := rt.Spotify.Start(context.Background(), "", ""); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("Imported %d cookie(s), but auth failed: %v", n, err)})
				return
			}
		}
		ds.mu.Lock()
		ds.spotifyChecked = true
		ds.spotifyErr = ""
		ds.mu.Unlock()
		ensureTunnelRegistered()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": n})
	})

	return mux
}
