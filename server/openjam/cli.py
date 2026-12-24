"""CLI entrypoint for `openjam start` and `openjam takeover`."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import io
import logging
import os
import signal
import sys

import httpx
import qrcode
import uvicorn

from .app import create_app
from .config import load_cli_config
from .state import RoomState
from .tunnel import TunnelManager

logger = logging.getLogger("openjam.cli")
DEFAULT_BROKER_URL = "https://jam.bkev.in"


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


async def _wait_for_local_server(port: int, host: str = "127.0.0.1", timeout_sec: float = 10.0) -> None:
    probe_host = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
    deadline = asyncio.get_running_loop().time() + timeout_sec
    while asyncio.get_running_loop().time() < deadline:
        try:
            reader, writer = await asyncio.open_connection(probe_host, port)
            writer.close()
            await writer.wait_closed()
            return
        except OSError:
            await asyncio.sleep(0.1)
    raise RuntimeError(f"Local FastAPI server failed to bind on 127.0.0.1:{port}")


async def _run_host_lifecycle(
    *,
    state: RoomState,
    host: str = "127.0.0.1",
    port: int,
    no_tunnel: bool,
    no_spotify: bool,
    broker_url: str,
    sp_dc: str | None = None,
    debug: bool = False,
    takeover_code: str | None = None,
    takeover_old_tunnel: str | None = None,
    takeover_handoff_token: str | None = None,
) -> int:
    stop_event = asyncio.Event()
    handed_off = False

    async def _on_handoff_complete(new_tunnel_url: str) -> None:
        nonlocal handed_off
        handed_off = True
        logger.info("Room handed off to %s; shutting down gracefully...", new_tunnel_url)
        await asyncio.sleep(1.5)
        stop_event.set()

    app = create_app(state=state, on_handoff_complete=_on_handoff_complete)
    spotify = app.state.spotify

    if not no_spotify:
        connected = await spotify.connect(interactive=True, sp_dc=sp_dc)
        if not connected:
            print("Warning: Spotify Connect not active; search still works via Public API.")

    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level="debug" if debug else "warning",
    )
    server = uvicorn.Server(config)
    # Handle signals ourselves so tunnel revocation completes before exit.
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop_event.set)

    server_task = asyncio.create_task(server.serve())
    tunnel_mgr: TunnelManager | None = None

    try:
        logger.info("Starting local OpenJam server on %s:%d...", host, port)
        await _wait_for_local_server(port, host=host)

        if takeover_code and takeover_old_tunnel and takeover_handoff_token:
            if no_tunnel:
                new_tunnel_url = f"http://127.0.0.1:{port}"
            else:
                if not state.brokerRevokeToken:
                    raise RuntimeError("Handoff bundle is missing broker revoke token")
                logger.info("Starting Cloudflare Quick Tunnel for takeover...")
                tunnel_mgr = TunnelManager(port=port, broker_url=broker_url)
                reg = await tunnel_mgr.start_takeover(takeover_code, state.brokerRevokeToken)
                state.roomCode = reg.code
                state.brokerRevokeToken = reg.revoke_token
                new_tunnel_url = reg.tunnel_url

            if not no_spotify and state.nowPlaying.trackUri:
                await spotify.resume_from_handoff(
                    state.nowPlaying.trackUri,
                    state.nowPlaying.positionMs,
                    state.nowPlaying.isPlaying,
                )

            async with httpx.AsyncClient(timeout=10.0) as client:
                await client.post(
                    f"{takeover_old_tunnel.rstrip('/')}/api/host/handoff/complete",
                    headers={"X-Handoff-Token": takeover_handoff_token},
                    json={"newTunnelUrl": new_tunnel_url},
                )

            join_url = f"https://jam.bkev.in/#c={state.roomCode or takeover_code}"
            print("\n=== OpenJam Host Takeover Complete ===")
            print(f"Room Code : {format_room_code(state.roomCode or takeover_code)}")
            print(f"Host PIN  : {state.hostPin}")
            print(f"Join URL  : {join_url}")
            print(f"Tunnel    : {new_tunnel_url}")
            print(f"Members   : {state.active_member_count()} | Queued: {len(state.queue)}")
            print("Press Ctrl+C to close the room and revoke the code.\n", flush=True)
        elif no_tunnel:
            print("\n=== OpenJam Host Ready (Local Mode) ===")
            print(f"Local URL : http://{host}:{port}")
            print(f"Host PIN  : {state.hostPin}")
            print("=======================================\n", flush=True)
        else:
            logger.info("Starting Cloudflare Quick Tunnel...")
            tunnel_mgr = TunnelManager(port=port, broker_url=broker_url)
            reg = await tunnel_mgr.start()
            state.roomCode = reg.code
            state.brokerRevokeToken = reg.revoke_token
            join_url = f"https://jam.bkev.in/#c={reg.code}"
            print("\n=== OpenJam Host Ready ===")
            print(f"Room Code : {format_room_code(reg.code)}")
            print(f"Host PIN  : {state.hostPin}")
            print(f"Join URL  : {join_url}")
            print(f"Tunnel    : {reg.tunnel_url}")
            print("\nScan to join:")
            print(render_ascii_qr(join_url))
            print("Press Ctrl+C to close the room and revoke the code.\n", flush=True)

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
            if handed_off:
                print("\nRoom handed off cleanly. Closing old tunnel without revoking code...")
                await tunnel_mgr.stop(revoke=False)
            else:
                print("\nClosing room and revoking code...")
                await tunnel_mgr.stop(revoke=True)
        await spotify.close()
        server.should_exit = True
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.wait_for(server_task, timeout=5.0)

    return 0


async def _run_start(
    *,
    host: str = "127.0.0.1",
    port: int,
    no_tunnel: bool,
    no_spotify: bool,
    broker_url: str,
    room_name: str | None,
    sp_dc: str | None = None,
    debug: bool = False,
) -> int:
    state = RoomState(room_name=room_name)
    return await _run_host_lifecycle(
        state=state,
        host=host,
        port=port,
        no_tunnel=no_tunnel,
        no_spotify=no_spotify,
        broker_url=broker_url,
        sp_dc=sp_dc,
        debug=debug,
    )


async def _run_takeover(
    *,
    code: str,
    handoff_token: str,
    old_tunnel_url: str | None,
    host: str = "127.0.0.1",
    port: int,
    no_tunnel: bool,
    no_spotify: bool,
    broker_url: str,
    sp_dc: str | None = None,
    debug: bool = False,
) -> int:
    cleaned_code = "".join(ch for ch in code if ch.isdigit())
    broker = broker_url.rstrip("/")

    async with httpx.AsyncClient(timeout=10.0) as client:
        source_tunnel = old_tunnel_url.rstrip("/") if old_tunnel_url else None
        if not source_tunnel:
            resolve_resp = await client.get(f"{broker}/api/resolve/{cleaned_code}")
            if resolve_resp.status_code >= 400:
                raise RuntimeError(
                    f"Could not resolve room {cleaned_code} ({resolve_resp.status_code}): {resolve_resp.text}"
                )
            source_tunnel = str(resolve_resp.json()["tunnelUrl"]).rstrip("/")

        export_resp = await client.get(
            f"{source_tunnel}/api/host/handoff/export",
            headers={"X-Handoff-Token": handoff_token.strip()},
        )
        if export_resp.status_code >= 400:
            raise RuntimeError(
                f"Failed to fetch handoff bundle ({export_resp.status_code}): {export_resp.text}"
            )
        bundle = export_resp.json()

    state = RoomState.from_handoff_bundle(bundle)
    if cleaned_code and not state.roomCode:
        state.roomCode = cleaned_code

    return await _run_host_lifecycle(
        state=state,
        host=host,
        port=port,
        no_tunnel=no_tunnel,
        no_spotify=no_spotify,
        broker_url=broker,
        sp_dc=sp_dc,
        debug=debug,
        takeover_code=cleaned_code or state.roomCode,
        takeover_old_tunnel=source_tunnel,
        takeover_handoff_token=handoff_token.strip(),
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="openjam", description="OpenJam Host CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    saved_cfg = load_cli_config()
    default_host = str(saved_cfg.get("host") or "127.0.0.1")
    default_port = int(saved_cfg.get("port") or 8000)
    default_broker = str(saved_cfg.get("brokerUrl") or DEFAULT_BROKER_URL)

    start_p = sub.add_parser("start", help="Start the OpenJam Host server and tunnel")
    start_p.add_argument("--host", default=default_host, help="Bind host (default: 127.0.0.1; use 0.0.0.0 behind a proxy)")
    start_p.add_argument("--port", type=int, default=default_port, help="Local port (default: 8000)")
    start_p.add_argument(
        "--sp-dc",
        dest="sp_dc",
        default=None,
        help="Spotify sp_dc cookie value (skips browser login; also reads OPENJAM_SP_DC / SPOTIFY_COOKIE)",
    )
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
        default=default_broker,
        help=f"Broker base URL (default: {DEFAULT_BROKER_URL})",
    )
    start_p.add_argument(
        "--name",
        default=None,
        help="Room display name (persisted as default in ~/.openjam/settings.json)",
    )
    start_p.add_argument(
        "--debug",
        action="store_true",
        help="Enable verbose debug logging and full tracebacks (or set OPENJAM_DEBUG=1)",
    )

    takeover_p = sub.add_parser(
        "takeover",
        help="Seamlessly take over hosting an active OpenJam room using a handoff token",
    )
    takeover_p.add_argument("--code", required=True, help="6-digit room code")
    takeover_p.add_argument("--handoff", required=True, help="One-time handoff token from current host")
    takeover_p.add_argument(
        "--from-url",
        default=None,
        help="Optional current host URL (skips broker resolve, useful for local testing)",
    )
    takeover_p.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    takeover_p.add_argument("--port", type=int, default=8000, help="Local port (default: 8000)")
    takeover_p.add_argument(
        "--sp-dc",
        dest="sp_dc",
        default=None,
        help="Spotify sp_dc cookie value (skips browser login; also reads OPENJAM_SP_DC / SPOTIFY_COOKIE)",
    )
    takeover_p.add_argument(
        "--no-tunnel",
        action="store_true",
        help="Run takeover locally without cloudflared",
    )
    takeover_p.add_argument(
        "--no-spotify",
        action="store_true",
        help="Skip Spotify Connect auth",
    )
    takeover_p.add_argument(
        "--broker",
        default=DEFAULT_BROKER_URL,
        help=f"Broker base URL (default: {DEFAULT_BROKER_URL})",
    )
    takeover_p.add_argument(
        "--debug",
        action="store_true",
        help="Enable verbose debug logging and full tracebacks (or set OPENJAM_DEBUG=1)",
    )
    return parser


def _configure_logging(debug: bool) -> None:
    if debug:
        logging.basicConfig(
            level=logging.DEBUG,
            format="%(asctime)s %(levelname)s %(name)s:%(lineno)d: %(message)s",
            force=True,
        )
        logging.getLogger().setLevel(logging.DEBUG)
        logging.getLogger("httpcore").setLevel(logging.WARNING)
        logging.getLogger("httpx").setLevel(logging.INFO)
        logger.debug("Debug mode enabled — verbose logging and tracebacks active.")
    else:
        logging.basicConfig(
            level=logging.INFO,
            format="%(levelname)s %(name)s: %(message)s",
            force=True,
        )


def _is_debug_enabled(flag: bool) -> bool:
    env = os.environ.get("OPENJAM_DEBUG", "").strip().lower()
    return flag or env in ("1", "true", "yes", "on")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    debug = _is_debug_enabled(bool(getattr(args, "debug", False)))
    _configure_logging(debug)

    if args.command == "start":
        try:
            return asyncio.run(
                _run_start(
                    host=args.host,
                    port=args.port,
                    no_tunnel=args.no_tunnel,
                    no_spotify=args.no_spotify,
                    broker_url=args.broker,
                    room_name=args.name,
                    sp_dc=args.sp_dc,
                    debug=debug,
                )
            )
        except KeyboardInterrupt:
            return 0
    if args.command == "takeover":
        try:
            return asyncio.run(
                _run_takeover(
                    code=args.code,
                    handoff_token=args.handoff,
                    old_tunnel_url=args.from_url,
                    host=args.host,
                    port=args.port,
                    no_tunnel=args.no_tunnel,
                    no_spotify=args.no_spotify,
                    broker_url=args.broker,
                    sp_dc=args.sp_dc,
                    debug=debug,
                )
            )
        except KeyboardInterrupt:
            return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
