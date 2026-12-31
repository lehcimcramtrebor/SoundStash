"""Targeted mocked tests for CD cover preview resolution and GET /api/cd/cover-preview.

Strictly uses mocked HTTP responses and Pillow-generated in-memory JPEGs
(zero real network calls, zero optical drive or media library access).
"""

from __future__ import annotations

import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.app import app
from backend.cd_ripper_pkg.metadata_mb import clear_cd_cover_preview_cache


def _make_jpeg_bytes(color: tuple[int, int, int], size: tuple[int, int] = (200, 200)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", size, color=color)
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


class _FakeAsyncClient:
    def __init__(self, routes: dict[str, tuple[int, bytes]], calls: list[str]) -> None:
        self._routes = routes
        self._calls = calls

    async def get(self, url: str, headers: dict | None = None) -> httpx.Response:
        self._calls.append(url)
        status, body = self._routes.get(url, (404, b""))
        return httpx.Response(status_code=status, content=body, request=httpx.Request("GET", url))

    async def aclose(self) -> None:
        return None


class TestCdCoverPreview(unittest.TestCase):
    def setUp(self) -> None:
        clear_cd_cover_preview_cache()
        self._client = TestClient(app)
        self._img_rel = _make_jpeg_bytes((200, 20, 20))
        self._img_rg = _make_jpeg_bytes((20, 180, 20))
        self._img_fb = _make_jpeg_bytes((20, 40, 210))
        self._img_rel_v2 = _make_jpeg_bytes((220, 200, 10))

    def tearDown(self) -> None:
        clear_cd_cover_preview_cache()

    def test_release_hit_skips_release_group_and_fallback(self) -> None:
        calls: list[str] = []
        rel_url = "https://coverartarchive.org/release/rel-1/front-500"
        routes = {rel_url: (200, self._img_rel)}

        with patch(
            "backend.cd_ripper_pkg.metadata_mb.httpx.AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(routes, calls),
        ), patch("backend.cover_restorer.fetch_official_album_cover") as mock_fb:
            resp = self._client.get(
                "/api/cd/cover-preview",
                params={"release_mbid": "rel-1", "release_group_mbid": "rg-1", "artist": "Art", "album": "Alb"},
            )

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers["content-type"], "image/jpeg")
        self.assertEqual(calls, [rel_url])
        mock_fb.assert_not_called()

    def test_release_404_falls_back_to_release_group(self) -> None:
        calls: list[str] = []
        rel_url = "https://coverartarchive.org/release/rel-2/front-500"
        rg_url = "https://coverartarchive.org/release-group/rg-2/front-500"
        routes = {rel_url: (404, b""), rg_url: (200, self._img_rg)}

        with patch(
            "backend.cd_ripper_pkg.metadata_mb.httpx.AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(routes, calls),
        ), patch("backend.cover_restorer.fetch_official_album_cover") as mock_fb:
            resp = self._client.get(
                "/api/cd/cover-preview",
                params={"release_mbid": "rel-2", "release_group_mbid": "rg-2", "artist": "Art", "album": "Alb"},
            )

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(calls, [rel_url, rg_url])
        mock_fb.assert_not_called()

    def test_both_caa_404_falls_back_to_official_cover_fetcher(self) -> None:
        calls: list[str] = []
        rel_url = "https://coverartarchive.org/release/rel-3/front-500"
        rg_url = "https://coverartarchive.org/release-group/rg-3/front-500"
        fb_url = "https://example.invalid/itunes-cover.jpg"
        routes = {fb_url: (200, self._img_fb)}

        with patch(
            "backend.cd_ripper_pkg.metadata_mb.httpx.AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(routes, calls),
        ), patch("backend.cover_restorer.fetch_official_album_cover", return_value=fb_url) as mock_fb:
            resp = self._client.get(
                "/api/cd/cover-preview",
                params={"release_mbid": "rel-3", "release_group_mbid": "rg-3", "artist": "Daft Punk", "album": "Discovery"},
            )

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(calls, [rel_url, rg_url, fb_url])
        mock_fb.assert_called_once_with("Daft Punk", "Discovery")

    def test_all_fail_returns_404_without_negative_caching(self) -> None:
        calls: list[str] = []
        rel_url = "https://coverartarchive.org/release/rel-4/front-500"
        routes: dict[str, tuple[int, bytes]] = {rel_url: (404, b"")}

        with patch(
            "backend.cd_ripper_pkg.metadata_mb.httpx.AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(routes, calls),
        ), patch("backend.cover_restorer.fetch_official_album_cover", return_value=None):
            resp1 = self._client.get("/api/cd/cover-preview", params={"release_mbid": "rel-4"})
            self.assertEqual(resp1.status_code, 404)

            # Now source recovers -> 2nd call MUST retry and succeed (no negative cache!)
            routes[rel_url] = (200, self._img_rel)
            resp2 = self._client.get("/api/cd/cover-preview", params={"release_mbid": "rel-4"})
            self.assertEqual(resp2.status_code, 200)
            self.assertEqual(len(calls), 2)

    def test_refresh_1_bypasses_positive_ram_cache_and_empty_params_400(self) -> None:
        # Empty params -> 400
        resp_empty = self._client.get("/api/cd/cover-preview")
        self.assertEqual(resp_empty.status_code, 400)

        calls: list[str] = []
        rel_url = "https://coverartarchive.org/release/rel-5/front-500"
        routes = {rel_url: (200, self._img_rel)}

        with patch(
            "backend.cd_ripper_pkg.metadata_mb.httpx.AsyncClient",
            side_effect=lambda **kw: _FakeAsyncClient(routes, calls),
        ):
            r1 = self._client.get("/api/cd/cover-preview", params={"release_mbid": "rel-5"})
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(len(calls), 1)

            # Cached hit -> no new HTTP call
            r2 = self._client.get("/api/cd/cover-preview", params={"release_mbid": "rel-5"})
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(len(calls), 1)

            # refresh=1 -> bypasses positive cache and fetches updated bytes
            routes[rel_url] = (200, self._img_rel_v2)
            r3 = self._client.get("/api/cd/cover-preview", params={"release_mbid": "rel-5", "refresh": "1"})
            self.assertEqual(r3.status_code, 200)
            self.assertEqual(len(calls), 2)
            self.assertEqual(r3.headers.get("cache-control"), "no-store")
            self.assertNotEqual(r1.content, r3.content)


if __name__ == "__main__":
    unittest.main()
