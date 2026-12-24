"""cloudflared Quick Tunnel subprocess and OpenJam broker registration/transfer/heartbeat."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import re
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path

import httpx

logger = logging.getLogger("openjam.tunnel")

TRYCLOUDFLARE_URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
HEARTBEAT_INTERVAL_SEC = 3600  # 60 minutes
BROKER_RETRY_DELAYS_SEC = (1.5, 2.0, 2.5, 3.0, 3.0)


@dataclass
class TunnelRegistration:
    tunnel_url: str
    code: str
    revoke_token: str
    expires_in_sec: int


def _cloudflared_bin() -> str:
    """Locate bundled cloudflared binary inside PyInstaller _MEIPASS or PATH."""
    name = "cloudflared.exe" if os.name == "nt" else "cloudflared"
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bundled = Path(meipass) / name
        if bundled.exists():
            return str(bundled)
    return shutil.which(name) or name


def _is_retryable_broker_error(resp: httpx.Response) -> bool:
    """Return True when the broker failed because the quick tunnel route is still propagating."""
    if resp.status_code in (502, 503, 504):
        return True
    if resp.status_code == 422 and "health check" in resp.text.lower():
        return True
    return False


class TunnelManager:
    """Manages the cloudflared subprocess and broker code lifecycle."""

    def __init__(self, port: int, broker_url: str) -> None:
        self.port = port
        self.broker_url = broker_url.rstrip("/")
        self.process: asyncio.subprocess.Process | None = None
        self.registration: TunnelRegistration | None = None
        self._heartbeat_task: asyncio.Task[None] | None = None
        self._drain_tasks: list[asyncio.Task[None]] = []

    async def _spawn_tunnel(self, timeout_sec: float = 30.0) -> str:
        """Spawn cloudflared and wait until the trycloudflare URL is reachable."""
        local_url = f"http://127.0.0.1:{self.port}"
        self.process = await asyncio.create_subprocess_exec(
            _cloudflared_bin(),
            "tunnel",
            "--url",
            local_url,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        loop = asyncio.get_running_loop()
        url_future: asyncio.Future[str] = loop.create_future()
        conn_future: asyncio.Future[bool] = loop.create_future()

        async def _read_stream(stream: asyncio.StreamReader | None, *, is_stderr: bool) -> None:
            if stream is None:
                return
            try:
                while True:
                    line = await stream.readline()
                    if not line:
                        break
                    text = line.decode("utf-8", errors="replace").strip()
                    if text:
                        logger.debug("[cloudflared] %s", text)
                    match = TRYCLOUDFLARE_URL_RE.search(text)
                    if match and not url_future.done():
                        url_future.set_result(match.group(0))
                    if "Registered tunnel connection" in text and not conn_future.done():
                        conn_future.set_result(True)
            finally:
                if is_stderr and not conn_future.done():
                    conn_future.set_result(False)

        self._drain_tasks = [
            asyncio.create_task(_read_stream(self.process.stderr, is_stderr=True)),
            asyncio.create_task(_read_stream(self.process.stdout, is_stderr=False)),
        ]

        try:
            tunnel_url = await asyncio.wait_for(url_future, timeout=timeout_sec)
        except TimeoutError as exc:
            await self.stop(revoke=False)
            raise RuntimeError(
                f"Timed out after {timeout_sec:.0f}s waiting for cloudflared tunnel URL"
            ) from exc

        logger.info("Tunnel URL acquired: %s (waiting for edge connection)...", tunnel_url)
        edge_connected = False
        try:
            edge_connected = await asyncio.wait_for(conn_future, timeout=min(10.0, timeout_sec))
        except TimeoutError:
            edge_connected = False

        if edge_connected:
            # Skip local DNS probing (Windows/ISP DNS often negatively caches new trycloudflare hosts);
            # let Cloudflare's edge broker verify /api/health directly after a brief propagation settle.
            await asyncio.sleep(2.0)
        else:
            await self._wait_for_tunnel_ready(tunnel_url, timeout_sec=6.0)
        return tunnel_url

    async def start(self, timeout_sec: float = 30.0) -> TunnelRegistration:
        """Spawn cloudflared, wait for the trycloudflare URL, and register with the broker."""
        tunnel_url = await self._spawn_tunnel(timeout_sec=timeout_sec)
        logger.info("Registering room with broker %s...", self.broker_url)
        reg = await self._register_with_broker(tunnel_url)
        self.registration = reg
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())
        return reg

    async def start_takeover(
        self,
        code: str,
        old_revoke_token: str,
        timeout_sec: float = 30.0,
    ) -> TunnelRegistration:
        """Spawn cloudflared and atomically transfer an existing room code to this tunnel."""
        tunnel_url = await self._spawn_tunnel(timeout_sec=timeout_sec)
        logger.info("Transferring room %s to %s via broker %s...", code, tunnel_url, self.broker_url)
        reg = await self._transfer_with_broker(code, old_revoke_token, tunnel_url)
        self.registration = reg
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())
        return reg

    async def _wait_for_tunnel_ready(self, tunnel_url: str, timeout_sec: float = 6.0) -> None:
        """Fallback probe when cloudflared did not emit a Registered tunnel connection line."""
        deadline = asyncio.get_running_loop().time() + timeout_sec
        health_url = f"{tunnel_url}/api/health"
        async with httpx.AsyncClient(timeout=2.5) as client:
            while asyncio.get_running_loop().time() < deadline:
                try:
                    resp = await client.get(health_url)
                    if resp.status_code == 200 and resp.json().get("app") == "openjam":
                        return
                except Exception:
                    pass
                await asyncio.sleep(1.5)
        logger.debug("Local health probe timed out after %.0fs; deferring verification to broker", timeout_sec)

    async def _register_with_broker(self, tunnel_url: str) -> TunnelRegistration:
        endpoint = f"{self.broker_url}/api/register"
        max_attempts = len(BROKER_RETRY_DELAYS_SEC) + 1
        async with httpx.AsyncClient(timeout=10.0) as client:
            last_resp: httpx.Response | None = None
            last_exc: Exception | None = None
            for attempt in range(max_attempts):
                try:
                    resp = await client.post(endpoint, json={"tunnelUrl": tunnel_url})
                except httpx.RequestError as exc:
                    last_exc = exc
                    if attempt < len(BROKER_RETRY_DELAYS_SEC):
                        delay = BROKER_RETRY_DELAYS_SEC[attempt]
                        logger.info(
                            "Broker request error (%s); retrying (%d/%d) in %.1fs...",
                            exc,
                            attempt + 1,
                            max_attempts,
                            delay,
                        )
                        await asyncio.sleep(delay)
                        continue
                    break

                if resp.status_code < 400:
                    data = resp.json()
                    return TunnelRegistration(
                        tunnel_url=tunnel_url,
                        code=str(data["code"]),
                        revoke_token=str(data["revokeToken"]),
                        expires_in_sec=int(data.get("expiresInSec", 7200)),
                    )
                last_resp = resp
                if _is_retryable_broker_error(resp) and attempt < len(BROKER_RETRY_DELAYS_SEC):
                    delay = BROKER_RETRY_DELAYS_SEC[attempt]
                    logger.info(
                        "Tunnel still propagating on Cloudflare edge (HTTP %d, attempt %d/%d); retrying in %.1fs...",
                        resp.status_code,
                        attempt + 1,
                        max_attempts,
                        delay,
                    )
                    await asyncio.sleep(delay)
                    continue
                break
            await self.stop(revoke=False)
            if last_resp is not None:
                raise RuntimeError(
                    f"Broker registration failed ({last_resp.status_code}): {last_resp.text}"
                )
            raise RuntimeError(f"Broker registration failed: {last_exc}")

    async def _transfer_with_broker(
        self,
        code: str,
        old_revoke_token: str,
        tunnel_url: str,
    ) -> TunnelRegistration:
        endpoint = f"{self.broker_url}/api/transfer/{code}"
        headers = {"Authorization": f"Bearer {old_revoke_token}"}
        max_attempts = len(BROKER_RETRY_DELAYS_SEC) + 1
        async with httpx.AsyncClient(timeout=10.0) as client:
            last_resp: httpx.Response | None = None
            last_exc: Exception | None = None
            for attempt in range(max_attempts):
                try:
                    resp = await client.post(
                        endpoint,
                        headers=headers,
                        json={"tunnelUrl": tunnel_url},
                    )
                except httpx.RequestError as exc:
                    last_exc = exc
                    if attempt < len(BROKER_RETRY_DELAYS_SEC):
                        delay = BROKER_RETRY_DELAYS_SEC[attempt]
                        logger.info(
                            "Broker transfer request error (%s); retrying (%d/%d) in %.1fs...",
                            exc,
                            attempt + 1,
                            max_attempts,
                            delay,
                        )
                        await asyncio.sleep(delay)
                        continue
                    break

                if resp.status_code < 400:
                    data = resp.json()
                    return TunnelRegistration(
                        tunnel_url=tunnel_url,
                        code=str(data.get("code", code)),
                        revoke_token=str(data["revokeToken"]),
                        expires_in_sec=int(data.get("expiresInSec", 7200)),
                    )
                last_resp = resp
                if _is_retryable_broker_error(resp) and attempt < len(BROKER_RETRY_DELAYS_SEC):
                    delay = BROKER_RETRY_DELAYS_SEC[attempt]
                    logger.info(
                        "Tunnel still propagating on Cloudflare edge (HTTP %d, attempt %d/%d); retrying in %.1fs...",
                        resp.status_code,
                        attempt + 1,
                        max_attempts,
                        delay,
                    )
                    await asyncio.sleep(delay)
                    continue
                break
            await self.stop(revoke=False)
            if last_resp is not None:
                raise RuntimeError(
                    f"Broker room transfer failed ({last_resp.status_code}): {last_resp.text}"
                )
            raise RuntimeError(f"Broker room transfer failed: {last_exc}")

    async def _heartbeat_loop(self) -> None:
        while self.registration is not None:
            await asyncio.sleep(HEARTBEAT_INTERVAL_SEC)
            if self.registration is None:
                break
            endpoint = f"{self.broker_url}/api/heartbeat/{self.registration.code}"
            headers = {"Authorization": f"Bearer {self.registration.revoke_token}"}
            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    resp = await client.post(endpoint, headers=headers)
                    if resp.status_code >= 400:
                        logger.warning(
                            "Broker heartbeat returned %s: %s", resp.status_code, resp.text
                        )
            except Exception as exc:
                logger.warning("Broker heartbeat error: %s", exc)

    async def stop(self, *, revoke: bool = True) -> None:
        """Terminate cloudflared cleanly, optionally revoking the broker code."""
        if self._heartbeat_task is not None:
            self._heartbeat_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._heartbeat_task
            self._heartbeat_task = None

        if self.registration is not None:
            reg = self.registration
            self.registration = None
            if revoke:
                endpoint = f"{self.broker_url}/api/register/{reg.code}"
                headers = {"Authorization": f"Bearer {reg.revoke_token}"}
                try:
                    async with httpx.AsyncClient(timeout=5.0) as client:
                        await client.delete(endpoint, headers=headers)
                except Exception as exc:
                    logger.warning("Failed to revoke broker code %s: %s", reg.code, exc)

        if self.process is not None and self.process.returncode is None:
            self.process.terminate()
            try:
                await asyncio.wait_for(self.process.wait(), timeout=5.0)
            except TimeoutError:
                self.process.kill()
                await self.process.wait()
        self.process = None

        for task in self._drain_tasks:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._drain_tasks.clear()
