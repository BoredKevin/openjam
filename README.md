# OpenJam

Host a shared Spotify listening room from your own machine with a 6-digit room code. Guests join from any browser at **`https://jam.bkev.in`**

## How It Works

- **`server/`**: Local Python FastAPI + `SpotAPI` + `cloudflared` Quick Tunnel CLI. All Spotify authentication and room state stay on the Host's machine.
- **`broker/`**: Lightweight Cloudflare Worker + KV mapping ephemeral 6-digit codes (`482 915`) to `*.trycloudflare.com` tunnel URLs with live `/api/health` verification, 2-hour TTL, and IP rate limiting.
- **`web/`**: `jam.bkev.in` frontend that resolves the 6-digit code and talks directly to the Host's tunnel over HTTPS + WebSocket/SSE.

## Host Quick Start (Pre-Built Binary)

The easiest way to host a room on Windows is using the standalone single-file binary (includes Python, dependencies, and `cloudflared` bundled in).

1. **Download** the latest `openjam-windows-amd64.exe` from [GitHub Releases](https://github.com/BoredKevin/openjam/releases/latest).
2. **Run it directly** in PowerShell or Command Prompt:

```powershell
.\openjam-windows-amd64.exe start
```

3. On first run (if `SPOTIFY_COOKIE` is not set and no saved session exists), OpenJam will open a browser window for you to sign in to Spotify once (your session is stored securely in your OS keyring).
4. Share the printed **6-digit Room Code**, **Join URL** (`https://jam.bkev.in/#c=482915`), or terminal **QR code** with guests. Use the printed **4-digit Host PIN** to unlock Host Controls in the web UI.

Press **Ctrl+C** to close the room, revoke the 6-digit code immediately, and shut down the tunnel.

### Or Run From Source (macOS / Linux / Developers)

**Prerequisites:** Python 3.11+, `cloudflared` on `PATH`, and a Spotify account.

```bash
cd server
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
openjam start
```

### CLI Options & Environment Variables

| Option / Env Var | Default | Description |
|---|---|---|
| `--port` | `8000` | Local FastAPI port |
| `--no-tunnel` | `false` | Run locally without `cloudflared` or broker registration |
| `--no-spotify` | `false` | Skip Spotify Connect auth (local testing) |
| `--broker` | `https://jam.bkev.in` | Custom broker URL |
| `--name` | `OpenJam Room` | Room display name |
| `--debug` | `false` | Verbose debug logging and tracebacks |
| `SPOTIFY_COOKIE` | — | Optional Spotify cookie string to skip interactive login |
| `OPENJAM_HOST_PIN` | Random 4-digit PIN | Fixed Host PIN for the session |
| `OPENJAM_CORS_ORIGINS` | — | Comma-separated extra CORS origins |

## Joining as a Guest

1. Open **`https://jam.bkev.in`** and enter the **6-digit Room Code** (or scan the Host's QR code / click `https://jam.bkev.in/#c=<code>`).
2. Enter a display name to join (clicking a new invite link automatically switches rooms).
3. Search for tracks, add them to the queue, and vote to skip (subject to the Host's room permissions).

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
