package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/BoredKevin/openjam/internal/app"
	"github.com/BoredKevin/openjam/internal/core"
	"github.com/BoredKevin/openjam/internal/tunnel"
	qrcode "github.com/skip2/go-qrcode"
)

func formatRoomCode(code string) string {
	if len(code) == 6 {
		return code[:3] + " " + code[3:]
	}
	return code
}

func runCLI(args []string) int {
	switch args[0] {
	case "start":
		return runStart(args[1:])
	case "takeover":
		return runTakeover(args[1:])
	case "auth":
		return runAuth(args[1:])
	case "version", "--version", "-v":
		fmt.Println("openjam 2.0.0-alpha")
		return 0
	case "help", "--help", "-h":
		printUsage()
		return 0
	default:
		fmt.Fprintf(os.Stderr, "Unknown command: %s\n", args[0])
		printUsage()
		return 1
	}
}

func printUsage() {
	fmt.Println("OpenJam — Collaborative Spotify Connect jam room host")
	fmt.Println()
	fmt.Println("Usage:")
	fmt.Println("  openjam                  Launch minimal tray-first GUI (falls back to CLI if headless)")
	fmt.Println("  openjam start [flags]    Start host server in CLI mode")
	fmt.Println("  openjam takeover [flags] Take over an active room using a handoff token")
	fmt.Println("  openjam auth <import|paste|status>")
}

func runStart(args []string) int {
	fs := flag.NewFlagSet("start", flag.ContinueOnError)
	host := fs.String("host", "127.0.0.1", "Bind host")
	port := fs.Int("port", 8000, "Local port")
	name := fs.String("name", "", "Room display name")
	broker := fs.String("broker", tunnel.DefaultBrokerURL, "Broker base URL")
	spDC := fs.String("sp-dc", "", "Spotify sp_dc cookie")
	noTunnel := fs.Bool("no-tunnel", false, "Run locally without cloudflared")
	noSpotify := fs.Bool("no-spotify", false, "Skip Spotify Connect auth")
	debug := fs.Bool("debug", false, "Enable debug logging")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	rt := app.NewRuntime(app.Options{
		Host:      *host,
		Port:      *port,
		RoomName:  *name,
		BrokerURL: *broker,
		NoTunnel:  *noTunnel,
		NoSpotify: *noSpotify,
		SpDC:      firstNonEmpty(*spDC, os.Getenv("OPENJAM_SP_DC"), os.Getenv("SPOTIFY_COOKIE")),
		Debug:     *debug,
	}, nil)

	boundPort, err := rt.StartServer()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start server: %v\n", err)
		return 1
	}
	defer rt.Stop()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if rt.Spotify != nil {
		go func() {
			if err := rt.Spotify.Start(ctx, rt.Opts.SpDC, rt.Opts.SpT); err != nil {
				rt.Logger.Info("spotify not connected yet (run `openjam auth import` or `openjam auth paste`)", "err", err)
			}
		}()
	}

	if *noTunnel {
		fmt.Println("\n=== OpenJam Host Ready (Local Mode) ===")
		fmt.Printf("Local URL : http://%s:%d\n", *host, boundPort)
		fmt.Printf("Host PIN  : %s\n", rt.State.HostPin())
		fmt.Println("Press Ctrl+C to close the room.")
	} else {
		fmt.Println("Starting Cloudflare Quick Tunnel...")
		reg, err := rt.Tunnel.Start(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Tunnel failed: %v\n", err)
			return 1
		}
		rt.State.SetRoomRegistration(reg.Code, reg.RevokeToken)
		joinURL := fmt.Sprintf("https://jam.bkev.in/#c=%s", reg.Code)
		fmt.Println("\n=== OpenJam Host Ready ===")
		fmt.Printf("Room Code : %s\n", formatRoomCode(reg.Code))
		fmt.Printf("Host PIN  : %s\n", rt.State.HostPin())
		fmt.Printf("Join URL  : %s\n", joinURL)
		if qr, err := qrcode.New(joinURL, qrcode.Low); err == nil {
			fmt.Println("\nScan to join:")
			fmt.Println(qr.ToSmallString(false))
		}
		fmt.Println("Press Ctrl+C to close the room and revoke the code.")
	}

	<-ctx.Done()
	fmt.Println("\nClosing room and revoking code...")
	return 0
}

func runTakeover(args []string) int {
	fs := flag.NewFlagSet("takeover", flag.ContinueOnError)
	code := fs.String("code", "", "6-digit room code")
	handoff := fs.String("handoff", "", "One-time handoff token")
	fromURL := fs.String("from-url", "", "Optional current host URL")
	host := fs.String("host", "127.0.0.1", "Bind host")
	port := fs.Int("port", 8000, "Local port")
	broker := fs.String("broker", tunnel.DefaultBrokerURL, "Broker base URL")
	noTunnel := fs.Bool("no-tunnel", false, "Run locally without cloudflared")
	noSpotify := fs.Bool("no-spotify", false, "Skip Spotify Connect auth")
	debug := fs.Bool("debug", false, "Enable debug logging")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	if *code == "" || *handoff == "" {
		fmt.Fprintln(os.Stderr, "Error: --code and --handoff are required")
		return 1
	}

	client := &http.Client{Timeout: 10 * time.Second}
	sourceURL := strings.TrimRight(*fromURL, "/")
	if sourceURL == "" {
		resp, err := client.Get(strings.TrimRight(*broker, "/") + "/api/resolve/" + *code)
		if err != nil || resp.StatusCode >= 400 {
			fmt.Fprintf(os.Stderr, "Could not resolve room %s\n", *code)
			return 1
		}
		var resolved struct {
			TunnelURL string `json:"tunnelUrl"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&resolved)
		_ = resp.Body.Close()
		sourceURL = strings.TrimRight(resolved.TunnelURL, "/")
	}

	req, _ := http.NewRequest(http.MethodGet, sourceURL+"/api/host/handoff/export", nil)
	req.Header.Set("X-Handoff-Token", *handoff)
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode >= 400 {
		fmt.Fprintf(os.Stderr, "Failed to export handoff bundle: %v\n", err)
		return 1
	}
	var bundle core.HandoffBundle
	err = json.NewDecoder(resp.Body).Decode(&bundle)
	_ = resp.Body.Close()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Invalid handoff bundle: %v\n", err)
		return 1
	}

	state := core.RoomStateFromHandoffBundle(bundle, core.Options{})
	rt := app.NewRuntime(app.Options{
		Host:      *host,
		Port:      *port,
		BrokerURL: *broker,
		NoTunnel:  *noTunnel,
		NoSpotify: *noSpotify,
		Debug:     *debug,
	}, state)

	boundPort, err := rt.StartServer()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start server: %v\n", err)
		return 1
	}
	defer rt.Stop()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	newTunnelURL := fmt.Sprintf("http://127.0.0.1:%d", boundPort)
	if !*noTunnel {
		reg, err := rt.Tunnel.StartTakeover(ctx, *code, bundle.BrokerRevokeToken)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Takeover tunnel failed: %v\n", err)
			return 1
		}
		rt.State.SetRoomRegistration(reg.Code, reg.RevokeToken)
		newTunnelURL = reg.TunnelURL
	}

	body, _ := json.Marshal(map[string]string{"newTunnelUrl": newTunnelURL})
	cReq, _ := http.NewRequest(http.MethodPost, sourceURL+"/api/host/handoff/complete", bytes.NewReader(body))
	cReq.Header.Set("Content-Type", "application/json")
	cReq.Header.Set("X-Handoff-Token", *handoff)
	if cResp, err := client.Do(cReq); err == nil {
		_ = cResp.Body.Close()
	}

	fmt.Println("\n=== OpenJam Host Takeover Complete ===")
	fmt.Printf("Room Code : %s\n", formatRoomCode(*code))
	fmt.Printf("Host PIN  : %s\n", rt.State.HostPin())
	fmt.Printf("Join URL  : https://jam.bkev.in/#c=%s\n", *code)
	<-ctx.Done()
	return 0
}

func runAuth(args []string) int {
	if len(args) == 0 || args[0] == "status" {
		cookiePath := filepath.Join(core.DefaultConfigDir(), "cookies.json")
		if _, err := os.Stat(cookiePath); err == nil {
			fmt.Println("Spotify cookies: saved at", cookiePath)
		} else {
			fmt.Println("Spotify cookies: not configured (run `openjam auth paste`)")
		}
		return 0
	}
	if args[0] == "import" {
		fs := flag.NewFlagSet("auth import", flag.ContinueOnError)
		browser := fs.String("browser", "", "Browser name (chrome, edge, brave, firefox, safari)")
		profile := fs.String("profile", "", "Browser profile name")
		if err := fs.Parse(args[1:]); err != nil {
			return 1
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		n, err := app.ImportBrowserCookies(ctx, *browser, *profile)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Failed to import browser cookies: %v\n", err)
			fmt.Fprintln(os.Stderr, "Tip: Sign into open.spotify.com in Chrome/Edge/Firefox first, or run `openjam auth paste`.")
			return 1
		}
		fmt.Printf("Imported %d Spotify cookie(s) to %s\n", n, filepath.Join(core.DefaultConfigDir(), "cookies.json"))
		return 0
	}
	if args[0] == "paste" {
		sc := bufio.NewScanner(os.Stdin)
		fmt.Print("Paste sp_dc value: ")
		sc.Scan()
		spDC := strings.TrimSpace(sc.Text())
		if spDC == "" {
			fmt.Fprintln(os.Stderr, "sp_dc cannot be empty")
			return 1
		}
		fmt.Print("Paste sp_t value (optional, press Enter to skip): ")
		sc.Scan()
		spT := strings.TrimSpace(sc.Text())
		if err := app.SaveSpDC(spDC, spT); err != nil {
			fmt.Fprintf(os.Stderr, "Failed to save cookies: %v\n", err)
			return 1
		}
		fmt.Println("Saved Spotify cookies.")
		return 0
	}
	fmt.Fprintf(os.Stderr, "Unknown auth subcommand: %s\n", args[0])
	return 1
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
