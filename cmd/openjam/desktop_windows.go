//go:build windows

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/BoredKevin/openjam/gui"
	"github.com/BoredKevin/openjam/internal/app"
	"github.com/BoredKevin/openjam/internal/core"
	"github.com/BoredKevin/openjam/internal/tunnel"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type desktopState struct {
	mu           sync.Mutex
	tunnelStatus string // "connecting", "connected", "error"
	tunnelMsg    string
	tunnelErr    string
	cancelTunnel context.CancelFunc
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

	ds := &desktopState{
		tunnelStatus: "connecting",
		tunnelMsg:    "Starting Cloudflare Quick Tunnel...",
	}

	startTunnel := func() {
		ds.mu.Lock()
		if ds.cancelTunnel != nil {
			ds.cancelTunnel()
		}
		ctx, cancel := context.WithCancel(context.Background())
		ds.cancelTunnel = cancel
		ds.tunnelStatus = "connecting"
		ds.tunnelMsg = "Connecting Cloudflare Quick Tunnel..."
		ds.tunnelErr = ""
		ds.mu.Unlock()

		go func() {
			reg, err := rt.Tunnel.Start(ctx)
			ds.mu.Lock()
			defer ds.mu.Unlock()
			if err != nil {
				ds.tunnelStatus = "error"
				ds.tunnelErr = err.Error()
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
		wailsApp.Window.NewWithOptions(application.WebviewWindowOptions{
			Name:             "spotify-login",
			Title:            "Sign in to Spotify — OpenJam",
			Width:            520,
			Height:           720,
			URL:              "https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F",
			BackgroundColour: application.NewRGB(17, 18, 20),
		})
	}

	mux := buildDesktopMux(rt, ds, startTunnel, func(url string) {
		if wailsApp != nil {
			_ = wailsApp.Browser.OpenURL(url)
		}
	}, openLoginWebview)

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
			Width:            380,
			Height:           540,
			MinWidth:         340,
			MinHeight:        420,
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

	// Open the minimal window immediately and start the tunnel in the background
	// so the UI is visible right away and never exits on transient tunnel errors.
	showOrCreateWindow()
	startTunnel()
	if rt.Spotify != nil {
		go func() {
			if err := rt.Spotify.Start(context.Background(), rt.Opts.SpDC, rt.Opts.SpT); err != nil {
				rt.Logger.Info("spotify not connected yet", "err", err)
			}
		}()
	}

	if err := wailsApp.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "Wails error: %v\n", err)
		return 1
	}
	return 0
}

// buildDesktopMux serves gui/index.html and loopback-only /_desktop/* control routes
// that are never exposed through the public cloudflared tunnel.
func buildDesktopMux(rt *app.Runtime, ds *desktopState, retryTunnel func(), openURL func(string), openLoginWebview func()) http.Handler {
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
		ds.mu.Lock()
		tStatus, tMsg, tErr := ds.tunnelStatus, ds.tunnelMsg, ds.tunnelErr
		ds.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"roomCode":         rt.State.RoomCode(),
			"hostPin":          rt.State.HostPin(),
			"tunnelStatus":     tStatus,
			"tunnelMessage":    tMsg,
			"tunnelError":      tErr,
			"spotifyConnected": rt.Spotify != nil && rt.Spotify.IsConnected(),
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
		if rt.Spotify != nil {
			_ = rt.Spotify.PlaybackAction(r.Context(), body.Action, body.Value)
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

	mux.HandleFunc("POST /_desktop/auth/import", func(w http.ResponseWriter, r *http.Request) {
		n, err := app.ImportBrowserCookies(r.Context(), "", "")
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
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": n})
	})

	return mux
}
