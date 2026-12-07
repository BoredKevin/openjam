# OpenJam

## Architecture
- `server/`: Python 3.11+ FastAPI + `Aran404/SpotAPI` (`spotapi[connect,browser]`) + `cloudflared` Quick Tunnel CLI.
- `broker/`: Lightweight Cloudflare Worker + KV mapping ephemeral 6-digit numeric codes (`482 915`) to `*.trycloudflare.com` URLs with live `/api/health` handshake verification, 2-hour TTL, and IP rate limiting.
- `web/`: Static Apple Liquid Glass frontend deployed to `jam.bkev.in` (Tailwind CSS, Framer Motion, Plus Jakarta Sans, unified `en` + `id` i18n) talking directly to the Host's tunnel over HTTPS + SSE.

## Hard Rules
1. Zero user accounts, zero databases, zero browser extensions. All Spotify auth (`SpotAPI`) and room state stay on the Host's machine; `broker/` only stores temporary 6-digit code → tunnel URL pointers.
2. Broker must strictly allowlist `^https://[a-z0-9-]+\.trycloudflare\.com$`, verify `GET /api/health` before issuing a code, and enforce rate limits on register and resolve endpoints.
3. Enforce all room permissions (`host`, `cohost`, `guest`, approval mode, explicit filter, per-guest limits, vote-to-skip) inside FastAPI.
4. Follow Apple Liquid Glass design (frosted translucent cards, 1px specular borders, dynamic album-art ambient glow, Plus Jakarta Sans). Never expose raw Spotify URIs, tunnel URLs, or internal IDs in the UI. Route 100% of strings through the typed `en`/`id` i18n dictionary.

## Execution
Build Phase 1 (`broker/` + `server/`) first and pass Verification Gate 1 before starting Phase 2 (`web/`).
