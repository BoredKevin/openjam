"""Tests for TunnelManager lifecycle (register, takeover transfer, heartbeat, revoke)."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from openjam.tunnel import TunnelManager, TunnelRegistration


async def _make_fake_proc(tunnel_url: str, *, include_connected: bool = False) -> MagicMock:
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

    stderr_lines = [f"2026-12-07T12:00:00Z INF |  {tunnel_url}      |\n".encode()]
    if include_connected:
        stderr_lines.append(
            b"2026-12-07T12:00:01Z INF Registered tunnel connection connIndex=0\n"
        )
    stderr_lines.append(b"")

    fake_proc.stderr = await _make_reader(stderr_lines)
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
        patch("openjam.tunnel.ensure_cloudflared", AsyncMock(return_value="/tmp/cloudflared")),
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
async def test_tunnel_manager_retries_on_422_health_check() -> None:
    mgr = TunnelManager(port=8000, broker_url="https://jam.bkev.in")
    fake_proc = await _make_fake_proc(
        "https://propagating-tunnel-9999.trycloudflare.com",
        include_connected=True,
    )

    mock_client = AsyncMock()
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=False)

    fail_422 = MagicMock(
        status_code=422,
        text='{"error":"Tunnel health check failed (expected HTTP 200 with { app: \'openjam\' })"}',
    )
    ok_resp = MagicMock(status_code=201, text="{}")
    ok_resp.json.return_value = {
        "code": "123456",
        "revokeToken": "retry-token",
        "expiresInSec": 7200,
    }

    mock_client.post = AsyncMock(side_effect=[fail_422, fail_422, ok_resp])

    with (
        patch("openjam.tunnel.ensure_cloudflared", AsyncMock(return_value="/tmp/cloudflared")),
        patch("asyncio.create_subprocess_exec", AsyncMock(return_value=fake_proc)),
        patch("httpx.AsyncClient", return_value=mock_client),
        patch("openjam.tunnel.BROKER_RETRY_DELAYS_SEC", (0.01, 0.01, 0.01)),
        patch("asyncio.sleep", AsyncMock()),
    ):
        reg = await mgr.start(timeout_sec=5.0)
        assert reg.code == "123456"
        assert mock_client.post.await_count == 3
        await mgr.stop(revoke=False)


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
        patch("openjam.tunnel.ensure_cloudflared", AsyncMock(return_value="/tmp/cloudflared")),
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


def test_cloudflared_download_url_matrix() -> None:
    from openjam.tunnel import cloudflared_download_url

    url, is_tgz = cloudflared_download_url("Windows", "AMD64")
    assert url.endswith("cloudflared-windows-amd64.exe") and not is_tgz

    url, is_tgz = cloudflared_download_url("Darwin", "arm64")
    assert url.endswith("cloudflared-darwin-arm64.tgz") and is_tgz

    url, is_tgz = cloudflared_download_url("Darwin", "x86_64")
    assert url.endswith("cloudflared-darwin-amd64.tgz") and is_tgz

    url, is_tgz = cloudflared_download_url("Linux", "x86_64")
    assert url.endswith("cloudflared-linux-amd64") and not is_tgz

    url, is_tgz = cloudflared_download_url("Linux", "aarch64")
    assert url.endswith("cloudflared-linux-arm64") and not is_tgz


def test_persistent_openjam_config_and_session(tmp_path) -> None:
    from openjam.config import clear_saved_sp_dc, load_cli_config, load_saved_sp_dc, save_cli_config, save_sp_dc

    assert load_saved_sp_dc(tmp_path) == ""
    save_sp_dc("AQTestToken123", tmp_path)
    assert load_saved_sp_dc(tmp_path) == "AQTestToken123"
    clear_saved_sp_dc(tmp_path)
    assert load_saved_sp_dc(tmp_path) == ""

    save_cli_config({"port": 9000, "host": "0.0.0.0"}, tmp_path)
    cfg = load_cli_config(tmp_path)
    assert cfg["port"] == 9000
    assert cfg["host"] == "0.0.0.0"
