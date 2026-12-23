# OpenJam (Go Rewrite) — Agent Implementation Guide

## Architecture
- `cmd/openjam`: Single all-in-one Go 1.26+ binary combining CLI (`start`, `takeover`, `auth`) and an ultra-minimal **Wails v3 (`WAILS_PUREGO=1`)** tray-first desktop GUI. Replaces Python `server/` completely.
- `gui/`: Ultra-minimal Wails v3 companion UI (low RAM, zero heavy animations/blur). Full guest/host UI lives on `web/` (`jam.bkev.in`).
- `broker/`: Existing Cloudflare Worker + KV room-code broker (`jam.bkev.in/api/*`) — keep unchanged.
- `web/`: Existing Apple Liquid Glass web app on Cloudflare Pages — keep unchanged.

## Hard Rules
1. **Clean, minimal, safe, self-documenting Go**: Use Go stdlib (`net/http`, `flag`, `log/slog`, `sync`) wherever possible. Keep dependencies minimal (`coder/websocket`, `sweetcookie`, `golang.org/x/sync/singleflight`, `wails/v3`). No bloated frameworks, no dead abstractions, no Python/PyInstaller/Playwright.
2. **Single binary (CLI + GUI)**:
   - Double-clicking `openjam.exe` on Windows (`-H=windowsgui`) opens the minimal GUI with no console window; passing CLI args attaches to parent console via `AttachConsole(ATTACH_PARENT_PROCESS)` and skips Wails/WebView initialization entirely.
   - Closing the GUI window **destroys the WebView** (keeping only the Go runtime + System Tray alive at ~15–25 MB RAM); clicking the tray icon recreates the window on demand.
3. **Minimal GUI scope**:
   - Main view: Room Code + Copy + "Open on `jam.bkev.in`", status indicator, **Now Playing (title + artist only)**, **Playback Controls** (Prev/Play-Pause/Next/Volume/Device), and a **Collapsible Queue**.
   - Settings view: **Room Settings**, **Member Settings** (roles/mute/kick/ban/unban), **Spotify Auth**, and **Logs**. Never expose raw Spotify URIs, internal IDs, or tunnel URLs.
4. **Spotify engine (`internal/spotify`)**:
   - Minimal adaptation of `openclaw/spogo` (Connect session, TOTP, Pathfinder search/hydration, Connect commands).
   - Extend only with: persistent `wss://dealer.spotify.com/` push loop (30s pings), `sp_dc`-only device UUID fallback, `autoplayPreview`, 350ms drift sync, JIT 1-track lookahead feeder (~15s window, >45s stale-lock unlock), and `ResumeFromHandoff`.
   - **No `RemoveFromQueue`**: Once a track is `locked`, it cannot be deleted or cleared by any role (`409 Conflict` on delete; preserved on clear).
   - Auth order: GUI = Wails WebView login (`open.spotify.com` cookie capture) → `sweetcookie` → manual paste; CLI = `sweetcookie` → manual paste.
5. **Tunnel (`internal/tunnel`)**: `cloudflared` only — never bundled in the binary. Auto-download on demand to `~/.openjam/bin/cloudflared(.exe)` and pre-warm in the background on startup to hide DNS propagation delay.
6. **Wire & storage parity**: Maintain 100% JSON compatibility with `web/src/types/openjam.ts` and `~/.openjam/{settings.json,bans.json}` using atomic file writes (`0600`).
7. **Testing**: Every package requires thorough table-driven unit tests passing `go test -race ./...`, plus a full in-process E2E suite in `e2e/` (mock broker + mock Spotify Dealer/Connect + real HTTP/WS clients covering join, authz, JIT queue & locked immutability, lyrics, sync, moderation `4401`, and `takeover`).
