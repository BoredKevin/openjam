"""CLI entrypoint for `openjam start`."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import io
import logging
import re
import signal
import sys

import httpx
import qrcode
import uvicorn

from . import __version__
from .app import create_app
from .state import RoomState
from .tunnel import TunnelManager

DEFAULT_BROKER_URL = "https://jam.bkev.in"
GITHUB_LATEST_RELEASE_URL = "https://api.github.com/repos/BoredKevin/openjam/releases/latest"
SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)")
logger = logging.getLogger("openjam.cli")


def parse_semver(version_str: str) -> tuple[int, int, int] | None:
    match = SEMVER_RE.match(version_str.strip())
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


async def check_for_update(
    *,
    current_version: str = __version__,
    release_url: str = GITHUB_LATEST_RELEASE_URL,
) -> str | None:
    """Return latest version tag if a newer semver release exists, else None."""
    current = parse_semver(current_version)
    if current is None:
        return None
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            resp = await client.get(
                release_url,
                headers={"Accept": "application/vnd.github+json"},
            )
            if resp.status_code != 200:
                return None
            tag = str(resp.json().get("tag_name", "")).strip()
            latest = parse_semver(tag)
            if latest is not None and latest > current:
                return tag if tag.startswith("v") else f"v{tag}"
    except Exception:
        return None
    return None


def format_room_code(code: str) -> str:
    if len(code) == 6:
        return f"{code[:3]} {code[3:]}"
    return code


def render_ascii_qr(url: str) -> str:
    qr = qrcode.QRCode(border=1)
    qr.add_data(url)
    qr.make(fit=True)
    buf = io.StringIO()
    qr.print_ascii(out=buf, invert=True)
    return buf.getvalue()


async def _wait_for_local_server(port: int, timeout_sec: float = 10.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout_sec
    while asyncio.get_running_loop().time() < deadline:
        try:
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.close()
            await writer.wait_closed()
            return
        except OSError:
            await asyncio.sleep(0.1)
    raise RuntimeError(f"Local FastAPI server failed to bind on 127.0.0.1:{port}")


async def _run_start(
    *,
    port: int,
    no_tunnel: bool,
    no_spotify: bool,
    broker_url: str,
    room_name: str,
) -> int:
    state = RoomState(room_name=room_name)
    app = create_app(state=state)
    spotify = app.state.spotify

    latest_tag = await check_for_update()
    if latest_tag is not None:
        msg = f"A newer version of OpenJam ({latest_tag}) is available (current: v{__version__}). Please update."
        logger.warning(msg)
        print(f"WARNING: {msg}")

    if not no_spotify:
        connected = await spotify.connect(interactive=True)
        if not connected:
            print("Warning: Spotify Connect not active; search still works via Public API.")

    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
    )
    server = uvicorn.Server(config)
    # Handle signals ourselves so tunnel revocation completes before exit.
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop_event.set)

    server_task = asyncio.create_task(server.serve())
    tunnel_mgr: TunnelManager | None = None

    try:
        await _wait_for_local_server(port)

        if no_tunnel:
            print("\n=== OpenJam Host Ready (Local Mode) ===")
            print(f"Local URL : http://127.0.0.1:{port}")
            print(f"Host PIN  : {state.hostPin}")
            print("=======================================\n")
        else:
            tunnel_mgr = TunnelManager(port=port, broker_url=broker_url)
            reg = await tunnel_mgr.start()
            state.roomCode = reg.code
            join_url = f"https://jam.bkev.in/#c={reg.code}"
            print("\n=== OpenJam Host Ready ===")
            print(f"Room Code : {format_room_code(reg.code)}")
            print(f"Host PIN  : {state.hostPin}")
            print(f"Join URL  : {join_url}")
            print(f"Tunnel    : {reg.tunnel_url}")
            print("\nScan to join:")
            print(render_ascii_qr(join_url))
            print("Press Ctrl+C to close the room and revoke the code.\n")

        stop_wait = asyncio.create_task(stop_event.wait())
        done, _ = await asyncio.wait(
            {server_task, stop_wait},
            return_when=asyncio.FIRST_COMPLETED,
        )
        stop_wait.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await stop_wait

        if server_task in done and server_task.exception():
            raise server_task.exception()  # type: ignore[misc]
    finally:
        if tunnel_mgr is not None:
            print("\nClosing room and revoking code...")
            await tunnel_mgr.stop()
        await spotify.close()
        server.should_exit = True
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.wait_for(server_task, timeout=5.0)

    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="openjam", description="OpenJam Host CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    start_p = sub.add_parser("start", help="Start the OpenJam Host server and tunnel")
    start_p.add_argument("--port", type=int, default=8000, help="Local port (default: 8000)")
    start_p.add_argument(
        "--no-tunnel",
        action="store_true",
        help="Run locally without cloudflared or broker registration",
    )
    start_p.add_argument(
        "--no-spotify",
        action="store_true",
        help="Skip Spotify Connect auth (useful for local testing)",
    )
    start_p.add_argument(
        "--broker",
        default=DEFAULT_BROKER_URL,
        help=f"Broker base URL (default: {DEFAULT_BROKER_URL})",
    )
    start_p.add_argument(
        "--name",
        default="OpenJam Room",
        help="Room display name",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "start":
        try:
            return asyncio.run(
                _run_start(
                    port=args.port,
                    no_tunnel=args.no_tunnel,
                    no_spotify=args.no_spotify,
                    broker_url=args.broker,
                    room_name=args.name,
                )
            )
        except KeyboardInterrupt:
            return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
