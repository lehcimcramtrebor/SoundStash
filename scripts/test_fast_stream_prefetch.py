# -*- coding: utf-8 -*-
"""
Tests unitaires dédiés à l'optimisation du flux audio en ligne (/api/stream & /api/stream/prefetch) :
- Single-flight : 2 appels concurrents sur le même video_id ne lancent yt-dlp qu'une seule fois.
- Pool httpx.AsyncClient partagé + transmission des http_headers extraits + maintien du support Range.
- Options anti-403 (--no-playlist, player_client=web_music,web, cookies cohérents si présents).
- Renouvellement unique sur 403 depuis cache avant repli pipe yt-dlp.
- Bornage LRU du cache (256 entrées max) et validation stricte de video_id sur POST /api/stream/prefetch.
"""

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend import app as app_module
from backend.routers import streaming_covers_router as scr


class _FakeProcess:
    def __init__(self, stdout_bytes: bytes, stderr_bytes: bytes = b"", returncode: int = 0, delay: float = 0.0):
        self._stdout_bytes = stdout_bytes
        self._stderr_bytes = stderr_bytes
        self.returncode = returncode
        self._delay = delay

    async def communicate(self):
        if self._delay > 0:
            await asyncio.sleep(self._delay)
        return self._stdout_bytes, self._stderr_bytes


class _FakeAsyncResponse:
    def __init__(self, status_code: int = 206, headers: dict | None = None, chunks: list[bytes] | None = None):
        self.status_code = status_code
        self.headers = headers or {
            "content-type": "audio/webm",
            "content-range": "bytes 0-15/100",
            "content-length": "16",
        }
        self._chunks = chunks if chunks is not None else [b"01234567", b"89abcdef"]
        self.closed = False

    async def aiter_bytes(self, chunk_size: int = 32768):
        for c in self._chunks:
            yield c

    async def aclose(self):
        self.closed = True


class _FakeSharedHttpClient:
    def __init__(self, responses: list[_FakeAsyncResponse]):
        self._responses = list(responses)
        self.requests: list[tuple[str, str, dict]] = []
        self.is_closed = False
        self.aclose_calls = 0

    def build_request(self, method: str, url: str, headers: dict | None = None):
        return (method, url, dict(headers or {}))

    async def send(self, req, stream: bool = True):
        method, url, headers = req
        self.requests.append((method, url, headers))
        if not self._responses:
            return _FakeAsyncResponse()
        return self._responses.pop(0)

    async def aclose(self):
        self.aclose_calls += 1
        self.is_closed = True


class TestFastStreamPrefetch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="soundstash_stream_test_")
        self.preview_dir = Path(self._tmpdir.name) / "previews"
        self.preview_dir.mkdir(parents=True, exist_ok=True)
        self.cookies_file = Path(self._tmpdir.name) / "cookies.txt"
        self.cookies_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")

        scr._audio_stream_url_cache.clear()
        scr._inflight_stream_resolutions.clear()
        scr._queued_prefetch_ids.clear()
        scr._prefetch_bg_tasks.clear()
        scr._prefetch_semaphore = None
        scr._prefetch_semaphore_loop = None
        scr._SHARED_STREAM_CLIENT = None
        scr._SHARED_STREAM_CLIENT_LOOP = None

    def tearDown(self):
        scr._audio_stream_url_cache.clear()
        scr._inflight_stream_resolutions.clear()
        scr._queued_prefetch_ids.clear()
        scr._prefetch_bg_tasks.clear()
        scr._SHARED_STREAM_CLIENT = None
        scr._SHARED_STREAM_CLIENT_LOOP = None
        self._tmpdir.cleanup()

    async def test_01_single_flight_deduplicates_concurrent_ytdlp_calls(self):
        vid = "dQw4w9WgXcQ"
        ytdlp_calls: list[list[str]] = []

        async def fake_exec(*cmd, **kwargs):
            ytdlp_calls.append(list(cmd))
            payload = {
                "url": "https://rr1---sn-test.googlevideo.com/videoplayback?id=1",
                "http_headers": {
                    "User-Agent": "TestYTM-UA/1.0",
                    "Referer": "https://music.youtube.com/",
                },
            }
            return _FakeProcess(json.dumps(payload).encode("utf-8"), delay=0.12)

        with (
            mock.patch.object(scr, "PREVIEW_CACHE_DIR", self.preview_dir),
            mock.patch.object(scr, "get_effective_cookies_file", return_value=self.cookies_file),
            mock.patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec),
        ):
            r1, r2 = await asyncio.gather(
                scr.resolve_audio_stream_url(vid),
                scr.resolve_audio_stream_url(vid),
            )

        self.assertEqual(len(ytdlp_calls), 1, f"Single-flight cassé : {len(ytdlp_calls)} appels yt-dlp")
        cmd = ytdlp_calls[0]
        self.assertIn("--no-playlist", cmd)
        self.assertIn("--extractor-args", cmd)
        self.assertIn("youtube:player_client=web_music,web", cmd)
        self.assertIn("-j", cmd)
        self.assertIn("--cookies", cmd)
        self.assertIn(str(self.cookies_file), cmd)
        self.assertEqual(r1["url"], r2["url"])
        self.assertEqual(r1["headers"]["User-Agent"], "TestYTM-UA/1.0")
        self.assertEqual(r1["headers"]["Referer"], "https://music.youtube.com/")
        self.assertIn(vid, scr._audio_stream_url_cache)

    async def test_02_stream_endpoint_reuses_client_forwards_headers_and_range(self):
        vid = "abcDEF12345"
        ytdlp_calls: list[list[str]] = []
        fake_resp_1 = _FakeAsyncResponse(
            status_code=206,
            headers={"content-type": "audio/webm", "content-range": "bytes 100-115/500", "content-length": "16"},
            chunks=[b"abcdefghijklmnop"],
        )
        fake_resp_2 = _FakeAsyncResponse(
            status_code=206,
            headers={"content-type": "audio/webm", "content-range": "bytes 0-15/500", "content-length": "16"},
            chunks=[b"0123456789ABCDEF"],
        )
        fake_client = _FakeSharedHttpClient([fake_resp_1, fake_resp_2])

        async def fake_exec(*cmd, **kwargs):
            ytdlp_calls.append(list(cmd))
            payload = {
                "url": "https://rr2---sn-test.googlevideo.com/videoplayback?id=2",
                "ext": "webm",
                "acodec": "opus",
                "vcodec": "none",
                "http_headers": {
                    "User-Agent": "ExtractedAgent/2.0",
                    "Origin": "https://music.youtube.com",
                    "Host": "should-be-stripped.example",
                    "Range": "bytes=999-",
                },
            }
            return _FakeProcess(json.dumps(payload).encode("utf-8"), delay=0.05)

        class _FakeReq:
            def __init__(self, headers: dict):
                self.headers = headers

        with (
            mock.patch.object(scr, "PREVIEW_CACHE_DIR", self.preview_dir),
            mock.patch.object(scr, "get_effective_cookies_file", return_value=self.cookies_file),
            mock.patch.object(scr, "get_stream_http_client", return_value=fake_client),
            mock.patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec),
        ):
            # Lance prefetch et /api/stream en parallèle : 1 seul yt-dlp attendu
            prefetch_task = asyncio.create_task(
                scr.prefetch_stream_track_endpoint(scr.StreamPrefetchRequest(video_id=vid))
            )
            stream_resp_1 = await scr.stream_track_endpoint(
                _FakeReq({"range": "bytes=100-115"}), id=vid
            )
            await prefetch_task

            body_1 = b"".join([chunk async for chunk in stream_resp_1.body_iterator])
            self.assertEqual(body_1, b"abcdefghijklmnop")
            self.assertEqual(stream_resp_1.status_code, 206)
            self.assertEqual(stream_resp_1.headers.get("accept-ranges"), "bytes")
            self.assertEqual(stream_resp_1.headers.get("content-range"), "bytes 100-115/500")

            # 2e appel sans header Range -> doit utiliser cache + client partagé + Range: bytes=0-
            stream_resp_2 = await scr.stream_track_endpoint(_FakeReq({}), id=vid)
            body_2 = b"".join([chunk async for chunk in stream_resp_2.body_iterator])
            self.assertEqual(body_2, b"0123456789ABCDEF")

            # Attente des tâches de fond prefetch
            if scr._prefetch_bg_tasks:
                await asyncio.gather(*list(scr._prefetch_bg_tasks), return_exceptions=True)

        self.assertEqual(len(ytdlp_calls), 1, f"Attendu 1 seul appel yt-dlp (prefetch + stream), reçu {len(ytdlp_calls)}")
        self.assertEqual(fake_client.aclose_calls, 0, "Le client HTTP partagé ne doit jamais être fermé après une requête")
        self.assertTrue(fake_resp_1.closed and fake_resp_2.closed, "Les réponses streamées doivent être fermées")
        self.assertEqual(len(fake_client.requests), 2)

        _, _, req_h1 = fake_client.requests[0]
        self.assertEqual(req_h1["User-Agent"], "ExtractedAgent/2.0")
        self.assertEqual(req_h1["Origin"], "https://music.youtube.com")
        self.assertNotIn("Host", req_h1)
        self.assertEqual(req_h1["Range"], "bytes=100-115")

        _, _, req_h2 = fake_client.requests[1]
        self.assertEqual(req_h2["Range"], "bytes=0-")

    async def test_03_stale_cache_403_refreshes_once_without_pipe_fallback(self):
        vid = "fresh403Fix"
        scr._cache_set_stream_entry(
            vid,
            "https://stale.googlevideo.com/expired",
            {"User-Agent": "StaleUA/1.0"},
        )
        fake_client = _FakeSharedHttpClient([
            _FakeAsyncResponse(status_code=403, chunks=[]),
            _FakeAsyncResponse(status_code=206, chunks=[b"fresh-audio-data"]),
        ])
        ytdlp_calls: list[list[str]] = []

        async def fake_exec(*cmd, **kwargs):
            ytdlp_calls.append(list(cmd))
            payload = {
                "url": "https://fresh.googlevideo.com/ok",
                "http_headers": {"User-Agent": "FreshUA/2.0"},
            }
            return _FakeProcess(json.dumps(payload).encode("utf-8"))

        class _FakeReq:
            headers = {"range": "bytes=0-"}

        with (
            mock.patch.object(scr, "PREVIEW_CACHE_DIR", self.preview_dir),
            mock.patch.object(scr, "get_effective_cookies_file", return_value=None),
            mock.patch.object(scr, "get_stream_http_client", return_value=fake_client),
            mock.patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec),
        ):
            resp = await scr.stream_track_endpoint(_FakeReq(), id=vid)
            body = b"".join([chunk async for chunk in resp.body_iterator])

        self.assertEqual(body, b"fresh-audio-data")
        self.assertEqual(len(ytdlp_calls), 1)
        self.assertIn("-j", ytdlp_calls[0])
        self.assertNotIn("-o", ytdlp_calls[0])
        self.assertEqual(fake_client.requests[1][2]["User-Agent"], "FreshUA/2.0")

    def test_04_bounded_lru_cache_and_prefetch_endpoint_validation(self):
        for i in range(270):
            vid = f"id_{i:08d}"
            scr._cache_set_stream_entry(vid, f"https://example.com/{i}", {"User-Agent": "LRU"})
            if i == 10:
                scr._cache_get_stream_entry("id_00000000")

        self.assertEqual(len(scr._audio_stream_url_cache), scr._STREAM_URL_CACHE_MAX_SIZE)
        # id_00000001 est la plus ancienne non relue -> évincée
        self.assertNotIn("id_00000001", scr._audio_stream_url_cache)
        # id_00000269 récente -> conservée
        self.assertIn("id_00000269", scr._audio_stream_url_cache)

        # Validation stricte sur POST /api/stream/prefetch
        with (
            mock.patch.object(scr, "PREVIEW_CACHE_DIR", self.preview_dir),
            mock.patch.object(scr, "_fetch_audio_stream_url_via_ytdlp", return_value={"url": "https://ok.example/a", "headers": {"User-Agent": "T"}}),
        ):
            # Test via TestClient FastAPI sur le routeur complet
            from fastapi import FastAPI
            test_app = FastAPI()
            test_app.include_router(scr.router)
            client = TestClient(test_app)

            for bad_id in ("short", "../etc/pass", "bad id 1234", "toolongid_12345"):
                r_bad = client.post("/api/stream/prefetch", json={"video_id": bad_id})
                self.assertEqual(r_bad.status_code, 400, f"ID invalide non rejeté: {bad_id} -> {r_bad.status_code}")

            r_queued = client.post("/api/stream/prefetch", json={"video_id": "ValidID_123"})
            self.assertEqual(r_queued.status_code, 202)
            self.assertEqual(r_queued.json()["status"], "queued")

            # Si déjà présent en cache -> 202 cached
            scr._cache_set_stream_entry("CachedID123", "https://example.com/cached", {"User-Agent": "T"})
            r_cached = client.post("/api/stream/prefetch", json={"video_id": "CachedID123"})
            self.assertEqual(r_cached.status_code, 202)
            self.assertEqual(r_cached.json()["status"], "cached")

    async def test_05_shared_client_pool_identity_and_clean_close(self):
        c1 = scr.get_stream_http_client()
        c2 = scr.get_stream_http_client()
        self.assertIs(c1, c2)
        await scr.close_stream_http_client()
        self.assertTrue(c1.is_closed)
        c3 = scr.get_stream_http_client()
        self.assertIsNot(c1, c3)
        await scr.close_stream_http_client()

    def test_06_needs_electron_audio_transcode(self):
        self.assertTrue(
            scr._needs_electron_audio_transcode("audio/mp4", {"ext": "m4a", "acodec": "mp4a.40.2"})
        )
        self.assertFalse(
            scr._needs_electron_audio_transcode("audio/webm", {"ext": "webm", "acodec": "opus", "vcodec": "none"})
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
