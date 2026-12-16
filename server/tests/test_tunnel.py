"""Tests for TunnelManager lifecycle (register, takeover transfer, heartbeat, revoke)."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from openjam.tunnel import TunnelManager, TunnelRegistration


async def _make_fake_proc(tunnel_url: str) -> MagicMock:
    fake_proc = MagicMock()
    fake_proc.returncode = None
    fake_proc.terminate = MagicMock()
    fake_proc.wait = AsyncMock(return_value=0)

    async def _make_reader(lines: list[bytes]) -> asyncio.StreamReader:
        reader = asyncio.StreamReader()
        for line in lines:
            if line:
                reader.feed_data(line)
        reader.feed_eof()
        return reader

    fake_proc.stderr = await _make_reader(
        [
            f"2026-12-07T12:00:00Z INF |  {tunnel_url}      |\n".encode(),
            b"",
        ]
    )
    fake_proc.stdout = await _make_reader([b""])
    return fake_proc


@pytest.mark.asyncio
async def test_tunnel_manager_register_and_revoke() -> None:
    mgr = TunnelManager(port=8000, broker_url="https://jam.bkev.in")
    fake_proc = await _make_fake_proc("https://gentle-breeze-1234.trycloudflare.com")

    mock_client = AsyncMock()
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=False)

    health_resp = MagicMock(status_code=200)
    health_resp.json.return_value = {"app": "openjam", "version": "1.0.0"}

    reg_resp = MagicMock(status_code=201, text="{}")
    reg_resp.json.return_value = {
        "code": "482915",
        "revokeToken": "secret-revoke-token",
        "expiresInSec": 7200,
    }

    del_resp = MagicMock(status_code=200, text="{}")

    mock_client.get = AsyncMock(return_value=health_resp)
    mock_client.post = AsyncMock(return_value=reg_resp)
    mock_client.delete = AsyncMock(return_value=del_resp)

    with (
        patch("asyncio.create_subprocess_exec", AsyncMock(return_value=fake_proc)),
        patch("httpx.AsyncClient", return_value=mock_client),
    ):
        reg = await mgr.start(timeout_sec=5.0)
        assert isinstance(reg, TunnelRegistration)
        assert reg.tunnel_url == "https://gentle-breeze-1234.trycloudflare.com"
        assert reg.code == "482915"
        assert reg.revoke_token == "secret-revoke-token"

        mock_client.post.assert_awaited_once_with(
            "https://jam.bkev.in/api/register",
            json={"tunnelUrl": "https://gentle-breeze-1234.trycloudflare.com"},
        )

        await mgr.stop()
        mock_client.delete.assert_awaited_once_with(
            "https://jam.bkev.in/api/register/482915",
            headers={"Authorization": "Bearer secret-revoke-token"},
        )
        fake_proc.terminate.assert_called_once()


@pytest.mark.asyncio
async def test_tunnel_manager_takeover_and_stop_without_revoke() -> None:
    mgr = TunnelManager(port=8001, broker_url="https://jam.bkev.in")
    fake_proc = await _make_fake_proc("https://new-host-5678.trycloudflare.com")

    mock_client = AsyncMock()
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=False)

    health_resp = MagicMock(status_code=200)
    health_resp.json.return_value = {"app": "openjam", "version": "1.0.0"}

    transfer_resp = MagicMock(status_code=200, text="{}")
    transfer_resp.json.return_value = {
        "ok": True,
        "code": "482915",
        "tunnelUrl": "https://new-host-5678.trycloudflare.com",
        "revokeToken": "rotated-revoke-token",
        "expiresInSec": 7200,
    }

    mock_client.get = AsyncMock(return_value=health_resp)
    mock_client.post = AsyncMock(return_value=transfer_resp)
    mock_client.delete = AsyncMock()

    with (
        patch("asyncio.create_subprocess_exec", AsyncMock(return_value=fake_proc)),
        patch("httpx.AsyncClient", return_value=mock_client),
    ):
        reg = await mgr.start_takeover("482915", "old-revoke-token", timeout_sec=5.0)
        assert reg.code == "482915"
        assert reg.tunnel_url == "https://new-host-5678.trycloudflare.com"
        assert reg.revoke_token == "rotated-revoke-token"

        mock_client.post.assert_awaited_once_with(
            "https://jam.bkev.in/api/transfer/482915",
            headers={"Authorization": "Bearer old-revoke-token"},
            json={"tunnelUrl": "https://new-host-5678.trycloudflare.com"},
        )

        # Stopping with revoke=False must NOT delete the room code on the broker
        await mgr.stop(revoke=False)
        mock_client.delete.assert_not_awaited()
        fake_proc.terminate.assert_called_once()
