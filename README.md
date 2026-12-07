# OpenJam

Host a shared Spotify listening room from your own machine with a 6-digit room code—**zero user accounts, zero databases, and zero browser extensions**.

## How It Works

- **`server/`**: Local Python FastAPI + `SpotAPI` + `cloudflared` Quick Tunnel CLI. All Spotify authentication and room state stay on the Host's machine.
- **`broker/`**: Lightweight Cloudflare Worker + KV mapping ephemeral 6-digit codes (`482 915`) to `*.trycloudflare.com` tunnel URLs with live `/api/health` verification, 2-hour TTL, and IP rate limiting.
- **`web/`**: Static Apple Liquid Glass frontend (`jam.bkev.in`) that resolves the 6-digit code and talks directly to the Host's tunnel over HTTPS + SSE.

---

## Host Quick Start

### Prerequisites

- **Python 3.11+**
- **`cloudflared`** installed and available on `PATH`
- A **Spotify** account

### Install

```bash
cd server
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
```

### Start a Room

```bash
openjam start
```

On first run (if `SPOTIFY_COOKIE` is not set and no saved session exists), `SpotAPI` will open a browser window for you to sign in to Spotify once.

When ready, the CLI prints:
- **Room Code** (e.g. `482 915`)
- **Host PIN** (4-digit PIN used to unlock Host controls in the web UI)
- **Join URL** (`https://jam.bkev.in/#c=482915`) and a terminal **QR code**

Press **Ctrl+C** to close the room, revoke the 6-digit code immediately, and shut down `cloudflared`.

### CLI Options & Environment Variables

| Option / Env Var | Default | Description |
|---|---|---|
| `--port` | `8000` | Local FastAPI port |
| `--no-tunnel` | `false` | Run locally without `cloudflared` or broker registration |
| `--no-spotify` | `false` | Skip Spotify Connect auth (local testing) |
| `--broker` | `https://jam.bkev.in` | Custom broker URL |
| `--name` | `OpenJam Room` | Room display name |
| `SPOTIFY_COOKIE` | — | Optional Spotify cookie string to skip interactive login |
| `OPENJAM_HOST_PIN` | Random 4-digit PIN | Fixed Host PIN for the session |
| `OPENJAM_CORS_ORIGINS` | — | Comma-separated extra CORS origins |

---

## Joining as a Guest

1. Open **`https://jam.bkev.in`** and enter the **6-digit Room Code** (or scan the Host's QR code / open `https://jam.bkev.in/#c=<code>`).
2. Enter a display name to join.
3. Search for tracks, add them to the queue, and vote to skip (subject to the Host's room permissions).

---

## Deploying the Broker (`broker/`)

```bash
cd broker
npm install
npx wrangler kv namespace create ROOMS_KV
```

Copy the returned KV namespace `id` into `broker/wrangler.toml`, then deploy:

```bash
npx wrangler deploy
```
