"""
Tests unitaires isolés pour backend/app_updater.py et backend/tool_updater.py.
100 % mockés dans tempfile.TemporaryDirectory : zéro appel réseau réel, zéro pollution disque.
"""

import asyncio
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import app_updater, tool_updater


class _FakeStreamResponse:
    def __init__(self, status_code=200, headers=None, chunks=None, text="", error_on_iter=None):
        self.status_code = status_code
        self.headers = headers or {}
        self._chunks = chunks if chunks is not None else []
        self.text = text
        self._error_on_iter = error_on_iter

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def aiter_bytes(self, chunk_size=65536):
        for chunk in self._chunks:
            yield chunk
        if self._error_on_iter is not None:
            raise self._error_on_iter


class _FakeAsyncClient:
    def __init__(self, response=None, stream_response=None, exc=None):
        self._response = response
        self._stream_response = stream_response
        self._exc = exc

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def get(self, url, headers=None):
        if self._exc is not None:
            raise self._exc
        return self._response

    def stream(self, method, url, headers=None):
        if self._exc is not None:
            raise self._exc
        return self._stream_response


class TestAppUpdater(unittest.TestCase):
    def setUp(self):
        app_updater._update_progress = {
            "status": "idle",
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "percent": 0.0,
            "percentage": 0.0,
            "installer_path": "",
            "version": "",
            "error": "",
        }
        app_updater._update_download_task = None

    def test_parse_semver_two_digits_and_prefixes(self):
        self.assertEqual(app_updater.parse_semver("v7.10.0"), (7, 10, 0))
        self.assertEqual(app_updater.parse_semver("v.7.5.0"), (7, 5, 0))
        self.assertGreater(
            app_updater.parse_semver("v7.10.0"),
            app_updater.parse_semver("7.5.0"),
        )
        self.assertEqual(app_updater.parse_semver("3.2-beta1"), (3, 2, 0))
        self.assertEqual(app_updater.parse_semver("3.2.1-beta.2+build9"), (3, 2, 1))
        self.assertEqual(app_updater.parse_semver("v7.5"), (7, 5, 0))
        self.assertEqual(app_updater.parse_semver(""), (0, 0, 0))
        self.assertEqual(app_updater.parse_semver(None), (0, 0, 0))

    def test_check_update_offline_and_timeout(self):
        with patch.object(
            app_updater.httpx,
            "AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(exc=httpx.ConnectTimeout("timed out")),
        ):
            res = asyncio.run(app_updater.check_app_update("7.5.0"))
        self.assertEqual(res["status"], "error")
        self.assertTrue(res.get("timeout"))
        self.assertFalse(res["update_available"])

        with patch.object(
            app_updater.httpx,
            "AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(exc=httpx.ConnectError("offline")),
        ):
            res = asyncio.run(app_updater.check_app_update("7.5.0"))
        self.assertEqual(res["status"], "error")
        self.assertTrue(res.get("offline"))
        self.assertFalse(res["update_available"])

    def test_check_update_rate_limit_403_and_429(self):
        resp_403 = httpx.Response(
            403,
            headers={"X-RateLimit-Remaining": "0", "Retry-After": "60"},
            json={"message": "API rate limit exceeded"},
        )
        with patch.object(
            app_updater.httpx,
            "AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(response=resp_403),
        ):
            res = asyncio.run(app_updater.check_app_update("7.5.0"))
        self.assertEqual(res["status"], "error")
        self.assertTrue(res.get("rate_limited"))
        self.assertIn("60s", res["error"])
        self.assertFalse(res["update_available"])

        resp_429 = httpx.Response(429, text="Too Many Requests")
        with patch.object(
            app_updater.httpx,
            "AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(response=resp_429),
        ):
            res = asyncio.run(app_updater.check_app_update("7.5.0"))
        self.assertEqual(res["status"], "error")
        self.assertTrue(res.get("rate_limited"))

    def test_check_update_semver_detects_7_10_over_7_5_and_digest(self):
        sha = "a" * 64
        resp_ok = httpx.Response(
            200,
            json={
                "tag_name": "v7.10.0",
                "name": "SoundStash 7.10.0",
                "assets": [
                    {
                        "name": "SoundStash-Setup-7.10.0.exe",
                        "browser_download_url": "https://example.invalid/setup.exe",
                        "size": 12345,
                        "digest": f"sha256:{sha}",
                    }
                ],
            },
        )
        with patch.object(
            app_updater.httpx,
            "AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(response=resp_ok),
        ):
            res = asyncio.run(app_updater.check_app_update("7.5.0"))
        self.assertEqual(res["status"], "success")
        self.assertTrue(res["update_available"])
        self.assertEqual(res["latest_version"], "7.10.0")
        self.assertEqual(res["asset_sha256"], sha)

    def test_failed_download_does_not_corrupt_existing_binary_and_cleans_part(self):
        with tempfile.TemporaryDirectory() as td:
            updates_dir = Path(td)
            existing = updates_dir / "SoundStash-Setup-7.10.0.exe"
            original_bytes = b"VALID_EXISTING_BINARY_DATA"
            existing.write_bytes(original_bytes)

            # 1) Stream interrupted mid-download
            async def run_interrupted():
                stream_resp = _FakeStreamResponse(
                    status_code=200,
                    headers={"content-length": "100"},
                    chunks=[b"PARTIAL"],
                    error_on_iter=httpx.ReadTimeout("stalled"),
                )
                with patch.object(app_updater, "get_updates_dir", return_value=updates_dir), patch.object(
                    app_updater.httpx,
                    "AsyncClient",
                    side_effect=lambda **kw: _FakeAsyncClient(stream_response=stream_resp),
                ):
                    start = await app_updater.start_download_update(
                        "https://github.com/test/SoundStash/releases/download/v8.1.1/setup.exe",
                        "SoundStash-Setup-7.10.0.exe",
                        "7.10.0",
                    )
                    self.assertEqual(start["status"], "started")
                    await app_updater._update_download_task

            asyncio.run(run_interrupted())
            self.assertEqual(app_updater.get_download_progress()["status"], "error")
            self.assertEqual(existing.read_bytes(), original_bytes)
            self.assertFalse(existing.with_name(f"{existing.name}.part").exists())

            # 2) Wrong SHA-256 must also preserve existing binary
            async def run_bad_hash():
                stream_resp = _FakeStreamResponse(
                    status_code=200,
                    headers={"content-length": "4"},
                    chunks=[b"NOPE"],
                )
                with patch.object(app_updater, "get_updates_dir", return_value=updates_dir), patch.object(
                    app_updater.httpx,
                    "AsyncClient",
                    side_effect=lambda **kw: _FakeAsyncClient(stream_response=stream_resp),
                ):
                    await app_updater.start_download_update(
                        "https://github.com/test/SoundStash/releases/download/v8.1.1/setup.exe",
                        "SoundStash-Setup-7.10.0.exe",
                        "7.10.0",
                        expected_sha256="0" * 64,
                    )
                    await app_updater._update_download_task

            asyncio.run(run_bad_hash())
            self.assertEqual(app_updater.get_download_progress()["status"], "error")
            self.assertEqual(existing.read_bytes(), original_bytes)
            self.assertFalse(existing.with_name(f"{existing.name}.part").exists())

            # 3) Valid download with matching SHA-256 atomically replaces binary
            new_bytes = b"NEW_VERIFIED_BINARY_PAYLOAD"
            good_sha = hashlib.sha256(new_bytes).hexdigest()

            async def run_good():
                stream_resp = _FakeStreamResponse(
                    status_code=200,
                    headers={"content-length": str(len(new_bytes))},
                    chunks=[new_bytes[:10], new_bytes[10:]],
                )
                with patch.object(app_updater, "get_updates_dir", return_value=updates_dir), patch.object(
                    app_updater.httpx,
                    "AsyncClient",
                    side_effect=lambda **kw: _FakeAsyncClient(stream_response=stream_resp),
                ):
                    await app_updater.start_download_update(
                        "https://github.com/test/SoundStash/releases/download/v8.1.1/setup.exe",
                        "SoundStash-Setup-7.10.0.exe",
                        "7.10.0",
                        expected_sha256=f"sha256:{good_sha}",
                    )
                    await app_updater._update_download_task

            asyncio.run(run_good())
            self.assertEqual(app_updater.get_download_progress()["status"], "completed")
            self.assertEqual(existing.read_bytes(), new_bytes)
            self.assertFalse(existing.with_name(f"{existing.name}.part").exists())

    def test_start_download_update_rejects_disallowed_urls(self):
        async def run_checks():
            res_host = await app_updater.start_download_update(
                "https://example.invalid/setup.exe",
                "SoundStash-Setup-8.1.1.exe",
                "8.1.1",
            )
            res_http = await app_updater.start_download_update(
                "http://github.com/test/setup.exe",
                "SoundStash-Setup-8.1.1.exe",
                "8.1.1",
            )
            return res_host, res_http

        res_host, res_http = asyncio.run(run_checks())
        self.assertEqual(res_host["status"], "error")
        self.assertEqual(res_http["status"], "error")


class TestToolUpdater(unittest.TestCase):
    def test_parse_version_tuple(self):
        self.assertEqual(tool_updater._parse_version_tuple("2026.12.18.232715"), (2026, 12, 18, 232715))
        self.assertEqual(tool_updater._parse_version_tuple("nightly@2026.12.18"), (2026, 12, 18))
        self.assertEqual(tool_updater._parse_version_tuple("v7.10.0"), (7, 10, 0))
        self.assertGreater(
            tool_updater._parse_version_tuple("v7.10.0"),
            tool_updater._parse_version_tuple("v7.5.0"),
        )
        self.assertEqual(tool_updater._parse_version_tuple("Inconnue"), ())
        self.assertEqual(tool_updater._parse_version_tuple(None), ())

    def test_save_update_state_atomic(self):
        with tempfile.TemporaryDirectory() as td:
            state_file = Path(td) / "yt_dlp_update_state.json"
            with patch.object(tool_updater, "YT_DLP_UPDATE_STATE_FILE", state_file):
                tool_updater.save_update_state({"last_check_timestamp": 42, "last_version": "2026.12.18"})
                self.assertEqual(json.loads(state_file.read_text(encoding="utf-8"))["last_version"], "2026.12.18")
                self.assertFalse(state_file.with_name(f"{state_file.name}.tmp").exists())

    def test_update_yt_dlp_restores_corrupted_binary_and_preserves_state_on_failure(self):
        with tempfile.TemporaryDirectory() as td:
            bin_file = Path(td) / "yt-dlp.exe"
            state_file = Path(td) / "yt_dlp_update_state.json"
            original = b"GOOD_YTDLP_BINARY"
            bin_file.write_bytes(original)
            state_file.write_text(
                json.dumps({"last_check_timestamp": 100, "last_check_status": "OK", "last_version": "2026.12.18"}),
                encoding="utf-8",
            )

            def fake_run(cmd, **kw):
                if "-U" in cmd:
                    # Simule une mise à jour qui corrompt le binaire puis échoue
                    bin_file.write_bytes(b"")
                    return SimpleNamespace(returncode=1, stdout="", stderr="ERROR: HTTP Error 403: rate limit exceeded")
                return SimpleNamespace(returncode=0, stdout="2026.12.18\n", stderr="")

            with patch.object(tool_updater, "YT_DLP_PATH", str(bin_file)), patch.object(
                tool_updater, "YT_DLP_UPDATE_STATE_FILE", state_file
            ), patch.object(tool_updater.subprocess, "run", side_effect=fake_run):
                res = asyncio.run(tool_updater.update_yt_dlp(force=True))

            self.assertFalse(res["success"])
            self.assertTrue(res.get("rate_limited"))
            self.assertEqual(bin_file.read_bytes(), original)
            self.assertFalse(bin_file.with_name(f"{bin_file.name}.ss_bak").exists())
            saved = json.loads(state_file.read_text(encoding="utf-8"))
            self.assertEqual(saved["last_version"], "2026.12.18")
            self.assertEqual(saved["last_check_timestamp"], 100)

    def test_update_yt_dlp_timeout_does_not_lock_cooldown(self):
        with tempfile.TemporaryDirectory() as td:
            bin_file = Path(td) / "yt-dlp.exe"
            state_file = Path(td) / "yt_dlp_update_state.json"
            bin_file.write_bytes(b"GOOD_YTDLP_BINARY")
            state_file.write_text(
                json.dumps({"last_check_timestamp": 50, "last_check_status": "OK", "last_version": "2026.12.18"}),
                encoding="utf-8",
            )

            def fake_run(cmd, **kw):
                if "-U" in cmd:
                    raise subprocess.TimeoutExpired(cmd=cmd, timeout=90)
                return SimpleNamespace(returncode=0, stdout="2026.12.18\n", stderr="")

            with patch.object(tool_updater, "YT_DLP_PATH", str(bin_file)), patch.object(
                tool_updater, "YT_DLP_UPDATE_STATE_FILE", state_file
            ), patch.object(tool_updater.subprocess, "run", side_effect=fake_run):
                res = asyncio.run(tool_updater.update_yt_dlp(force=True))

            self.assertFalse(res["success"])
            self.assertTrue(res.get("timeout"))
            self.assertFalse(bin_file.with_name(f"{bin_file.name}.ss_bak").exists())
            saved = json.loads(state_file.read_text(encoding="utf-8"))
            self.assertEqual(saved["last_check_timestamp"], 50)


if __name__ == "__main__":
    unittest.main(verbosity=2)
