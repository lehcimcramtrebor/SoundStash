"""
Serveur backend bac à sable 100 % isolé pour le banc E2E multi-remotes SoundStash v8.1.0.
- Ports éphémères (`--pc-port`, `--lan-port`)
- Répertoires temporaires (`--sandbox-root`) : zéro accès à la vraie bibliothèque / SQLite / temp_downloads
- Mocks légers uniquement sur les appels réseau YouTube / yt-dlp
- Vrais fichiers audio `.m4a` + jaquettes JPEG générés localement via `bin/ffmpeg.exe`
"""

import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))


def _resolve_ffmpeg() -> str:
    bundled = PROJECT_ROOT / "bin" / "ffmpeg.exe"
    if bundled.exists():
        return str(bundled)
    return "ffmpeg"


def _make_cover_jpg(dest: Path, color: str = "0x1e293b") -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = _resolve_ffmpeg()
    subprocess.run(
        [
            ffmpeg, "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", f"color=c={color}:s=300x300",
            "-frames:v", "1", str(dest),
        ],
        check=True,
        capture_output=True,
    )


def _make_audio_webm(dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = _resolve_ffmpeg()
    subprocess.run(
        [
            ffmpeg, "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
            "-c:a", "libopus", "-b:a", "96k",
            str(dest),
        ],
        check=True,
        capture_output=True,
    )


def _make_audio_m4a(
    dest: Path,
    title: str,
    artist: str,
    album: str,
    track_num: int,
    year: str = "2023",
    genre: str = "Synthwave",
) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = _resolve_ffmpeg()
    subprocess.run(
        [
            ffmpeg, "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8",
            "-c:a", "aac", "-b:a", "128k",
            "-metadata", f"title={title}",
            "-metadata", f"artist={artist}",
            "-metadata", f"album_artist={artist}",
            "-metadata", f"album={album}",
            "-metadata", f"date={year}",
            "-metadata", f"genre={genre}",
            "-metadata", f"track={track_num}",
            str(dest),
        ],
        check=True,
        capture_output=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pc-port", type=int, required=True)
    parser.add_argument("--lan-port", type=int, required=True)
    parser.add_argument("--sandbox-root", type=str, required=True)
    args = parser.parse_args()

    sandbox_root = Path(args.sandbox_root).resolve()
    config_dir = sandbox_root / "config"
    temp_dir = sandbox_root / "temp_downloads"
    library_dir = sandbox_root / "library"
    video_dir = sandbox_root / "videos"
    assets_dir = sandbox_root / "mock_assets"

    for d in (config_dir, temp_dir, library_dir, video_dir, assets_dir):
        d.mkdir(parents=True, exist_ok=True)

    # 1. Pré-écrire config.json AVANT tout import backend.* (isolation totale)
    os.environ["SOUNDSTASH_CONFIG_DIR"] = str(config_dir)
    os.environ["SOUNDSTASH_TEMP_DIR"] = str(temp_dir)

    cfg_payload = {
        "library_dir": str(library_dir),
        "video_library_dir": str(video_dir),
        "video_export_dir": str(video_dir),
        "temp_download_dir": str(temp_dir),
        "first_run_completed": True,
        "show_startup_guide": False,
        "remote_enabled": False,
        "remote_port": args.lan_port,
        "remote_instance_name": "SoundStash E2E",
        "cooldown_album": 0,
        "cooldown_single": 0,
        "default_format": "m4a",
        "default_quality": "128K",
    }
    (config_dir / "config.json").write_text(json.dumps(cfg_payload, indent=2), encoding="utf-8")

    # 2. Générer de vrais fichiers audio & jaquettes hors-ligne via ffmpeg
    sample_cover = assets_dir / "online_cover.jpg"
    _make_cover_jpg(sample_cover, color="0xbe123c")
    sample_cover_bytes = sample_cover.read_bytes()
    sample_online_webm = assets_dir / "online_sample.webm"
    _make_audio_webm(sample_online_webm)

    # Album local dans library_dir (pour Scénario 6 : téléchargement local classique)
    local_alb_dir = library_dir / "Local Artist" / "Local Album"
    _make_audio_m4a(
        local_alb_dir / "01 Local Dawn.m4a",
        title="Local Dawn",
        artist="Local Artist",
        album="Local Album",
        track_num=1,
        year="2022",
        genre="Ambient",
    )
    _make_audio_m4a(
        local_alb_dir / "02 Local Dusk.m4a",
        title="Local Dusk",
        artist="Local Artist",
        album="Local Album",
        track_num=2,
        year="2022",
        genre="Ambient",
    )
    _make_cover_jpg(local_alb_dir / "cover.jpg", color="0x0f766e")

    # Album dans temp_downloads (Sas) pour Scénario 5 (Owner Sas -> Edit -> Integrate)
    sas_alb_dir = temp_dir / "Sas Band - Sas Record"
    _make_audio_m4a(
        sas_alb_dir / "01 Sas Intro.m4a",
        title="Sas Intro",
        artist="Sas Band",
        album="Sas Record",
        track_num=1,
        year="2021",
        genre="Rock",
    )
    _make_audio_m4a(
        sas_alb_dir / "02 Sas Finale.m4a",
        title="Sas Finale",
        artist="Sas Band",
        album="Sas Record",
        track_num=2,
        year="2021",
        genre="Rock",
    )
    _make_cover_jpg(sas_alb_dir / "cover.jpg", color="0x4338ca")

    # Pré-générer 2 pistes modèles pour le mock DownloadManager (rapide & reproductible)
    mock_dl_t1 = assets_dir / "01 Night Pulse.m4a"
    mock_dl_t2 = assets_dir / "02 Solar Drift.m4a"
    _make_audio_m4a(
        mock_dl_t1,
        title="Night Pulse",
        artist="Neon Echo",
        album="Synthetic Waves",
        track_num=1,
        year="2024",
        genre="Synthwave",
    )
    _make_audio_m4a(
        mock_dl_t2,
        title="Solar Drift",
        artist="Neon Echo",
        album="Synthetic Waves",
        track_num=2,
        year="2024",
        genre="Synthwave",
    )

    # Radio locale dans le stockage portable du bac à sable (Scénario 6)
    portable_dir = library_dir / ".soundstash"
    portable_dir.mkdir(parents=True, exist_ok=True)
    radios_payload = {
        "version": "8.1.0",
        "favorites": [
            {
                "id": "radio-test-fm",
                "stationuuid": "radio-test-fm",
                "name": "Test FM E2E",
                "url": f"http://127.0.0.1:{args.pc_port}/api/audio/stream-local?path={urllib.parse.quote(str(local_alb_dir / '01 Local Dawn.m4a'))}",
                "url_resolved": f"http://127.0.0.1:{args.pc_port}/api/audio/stream-local?path={urllib.parse.quote(str(local_alb_dir / '01 Local Dawn.m4a'))}",
                "country": "France",
                "tags": "synthwave,electronic",
                "favicon": "",
                "is_custom": True,
            }
        ],
        "custom": [
            {
                "id": "radio-test-fm",
                "stationuuid": "radio-test-fm",
                "name": "Test FM E2E",
                "url": f"http://127.0.0.1:{args.pc_port}/api/audio/stream-local?path={urllib.parse.quote(str(local_alb_dir / '01 Local Dawn.m4a'))}",
                "url_resolved": f"http://127.0.0.1:{args.pc_port}/api/audio/stream-local?path={urllib.parse.quote(str(local_alb_dir / '01 Local Dawn.m4a'))}",
                "country": "France",
                "tags": "synthwave,electronic",
                "favicon": "",
                "is_custom": True,
            }
        ],
    }
    (portable_dir / "radios.json").write_text(json.dumps(radios_payload, indent=2), encoding="utf-8")

    # 3. Importer le vrai backend SoundStash dans cet environnement isolé
    import uvicorn
    from backend import config as cfg_mod
    from backend import ytm_client as ytm_mod
    from backend.app import app as pc_app
    from backend.downloader import download_manager
    from backend.library_indexer import library_indexer
    from backend.remote_control import remote_control_service
    from backend.routers import search_download_router as sd_router
    from backend.routers import streaming_covers_router as sc_router
    from backend.tagger import uniformize_album

    # S'assurer que la bibliothèque locale est indexée dans SQLite isolé
    library_indexer.scan(force=True)

    # Compteur d'instrumentation pour prouver que export_album() n'exécute aucune 2e passe uniformize_album
    from backend.tagger_pkg import export as export_pkg_mod
    _orig_export_uniformize = export_pkg_mod.uniformize_album
    _export_uniformize_counter_file = sandbox_root / "export_uniformize_calls.txt"
    _export_uniformize_counter_file.write_text("0", encoding="utf-8")

    def _tracked_export_uniformize(*u_args: Any, **u_kwargs: Any) -> Any:
        cur = int(_export_uniformize_counter_file.read_text(encoding="utf-8").strip() or "0")
        _export_uniformize_counter_file.write_text(str(cur + 1), encoding="utf-8")
        return _orig_export_uniformize(*u_args, **u_kwargs)

    export_pkg_mod.uniformize_album = _tracked_export_uniformize

    # 4. Mocks légers uniquement sur la couche réseau YouTube / yt-dlp
    MOCK_ONLINE_ITEMS = [
        {
            "id": "MPREb_e2e_alb_01",
            "browse_id": "MPREb_e2e_alb_01",
            "type": "album",
            "title": "Synthetic Waves",
            "artist": "Neon Echo",
            "album": "Synthetic Waves",
            "year": "2024",
            "track_count": 2,
            "thumbnail": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "url": "https://music.youtube.com/browse/MPREb_e2e_alb_01",
            "is_video": False,
        },
        {
            "id": "e2eTrk00001",
            "video_id": "e2eTrk00001",
            "type": "song",
            "title": "Night Pulse",
            "artist": "Neon Echo",
            "album": "Synthetic Waves",
            "duration": "3:42",
            "duration_sec": 222,
            "thumbnail": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "url": "https://music.youtube.com/watch?v=e2eTrk00001",
            "is_video": False,
        },
        {
            "id": "e2eTrk00002",
            "video_id": "e2eTrk00002",
            "type": "song",
            "title": "Solar Drift",
            "artist": "Neon Echo",
            "album": "Synthetic Waves",
            "duration": "4:05",
            "duration_sec": 245,
            "thumbnail": "https://i.ytimg.com/vi/e2eTrk00002/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eTrk00002/hqdefault.jpg",
            "url": "https://music.youtube.com/watch?v=e2eTrk00002",
            "is_video": False,
        },
        {
            "id": "e2eVid00001",
            "video_id": "e2eVid00001",
            "type": "video",
            "title": "Night Pulse (Official Video)",
            "artist": "Neon Echo",
            "album": "",
            "duration": "3:50",
            "duration_sec": 230,
            "thumbnail": "https://i.ytimg.com/vi/e2eVid00001/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eVid00001/hqdefault.jpg",
            "url": "https://www.youtube.com/watch?v=e2eVid00001",
            "is_video": True,
        },
        {
            "id": "UCDMj9wk7mIpw-s2QZIxyoSw",
            "type": "artist",
            "title": "Neon Echo Official Channel",
            "artist": "Neon Echo",
            "thumbnail": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "url": "https://www.youtube.com/channel/UCDMj9wk7mIpw-s2QZIxyoSw",
            "is_video": False,
        },
        {
            "id": "PLfakePlaylist12345",
            "type": "playlist",
            "title": "Neon Echo Best Of Playlist",
            "artist": "Various Artists",
            "thumbnail": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "url": "https://music.youtube.com/playlist?list=PLfakePlaylist12345",
            "is_video": False,
        },
    ]

    async def _mock_search_online_catalog(
        query: str,
        filter_type: str = "all",
        continuation: Optional[str] = None,
        **_kwargs: Any,
    ) -> Dict[str, Any]:
        ft = str(filter_type or "all").strip().lower()
        if ft == "albums":
            items = [dict(x) for x in MOCK_ONLINE_ITEMS if x["type"] == "album"]
        elif ft in ("songs", "tracks"):
            items = [dict(x) for x in MOCK_ONLINE_ITEMS if x["type"] == "song"]
        elif ft == "videos":
            items = [dict(x) for x in MOCK_ONLINE_ITEMS if x["type"] == "video"]
        else:
            items = [dict(x) for x in MOCK_ONLINE_ITEMS]
        return {"results": items, "continuation": None, "source": "mock_e2e"}

    async def _mock_preview_online_album(url: str, enrich_owned: bool = False) -> Dict[str, Any]:
        return {
            "id": "MPREb_e2e_alb_01",
            "browse_id": "MPREb_e2e_alb_01",
            "title": "Synthetic Waves",
            "artist": "Neon Echo",
            "year": "2024",
            "thumbnail": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "cover_url": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
            "url": url or "https://music.youtube.com/browse/MPREb_e2e_alb_01",
            "tracks": [
                {
                    "video_id": "e2eTrk00001",
                    "title": "Night Pulse",
                    "artist": "Neon Echo",
                    "album": "Synthetic Waves",
                    "duration": "3:42",
                    "duration_sec": 222,
                    "cover_url": "https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg",
                    "available": True,
                },
                {
                    "video_id": "e2eTrk00002",
                    "title": "Solar Drift",
                    "artist": "Neon Echo",
                    "album": "Synthetic Waves",
                    "duration": "4:05",
                    "duration_sec": 245,
                    "cover_url": "https://i.ytimg.com/vi/e2eTrk00002/hqdefault.jpg",
                    "available": True,
                },
            ],
        }

    sd_router.search_online_catalog = _mock_search_online_catalog
    sd_router.preview_online_album = _mock_preview_online_album

    # Mock du client HTTP utilisé par le proxy de jaquettes /api/remote/cover
    class _FakeResp:
        def __init__(self, status_code: int, content: bytes, content_type: str = "image/jpeg"):
            self.status_code = status_code
            self.content = content
            self.headers = {"content-type": content_type}

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

    class _FakeYtmHttpClient:
        is_closed = False

        async def get(self, url: str, **_kwargs: Any) -> _FakeResp:
            if "ytimg.com" in url or "googleusercontent.com" in url or "ggpht.com" in url:
                return _FakeResp(200, sample_cover_bytes, "image/jpeg")
            return _FakeResp(404, b"", "text/plain")

        async def aclose(self) -> None:
            self.is_closed = True

    _fake_ytm_client = _FakeYtmHttpClient()
    ytm_mod.get_ytm_http_client = lambda: _fake_ytm_client

    # Pré-remplir le cache /api/stream avec un vrai flux WebM/Opus décodable nativement par Electron
    from fastapi.responses import FileResponse as _E2EFileResponse

    @pc_app.get("/_e2e/sample.webm")
    async def _e2e_sample_webm():
        return _E2EFileResponse(path=str(sample_online_webm), media_type="audio/webm")

    local_stream_url = f"http://127.0.0.1:{args.pc_port}/_e2e/sample.webm"
    future_exp = time.time() + 7200.0
    for vid in ("e2eTrk00001", "e2eTrk00002", "e2eVid00001"):
        sc_router._audio_stream_url_cache[vid] = {
            "url": local_stream_url,
            "headers": {},
            "expires_at": future_exp,
            "ext": "webm",
            "acodec": "opus",
        }

    async def _mock_resolve_stream(video_id: str, force_refresh: bool = False) -> Dict[str, Any]:
        return {"url": local_stream_url, "headers": {}, "expires_at": time.time() + 7200.0, "ext": "webm", "acodec": "opus"}

    sc_router.resolve_audio_stream_url = _mock_resolve_stream

    # Mock léger de DownloadManager._execute_download (copie de vrais fichiers .m4a + uniformize_album réel)
    async def _mock_execute_download(task: Dict[str, Any]) -> Dict[str, Any]:
        raw_target = task.get("target_parent_dir")
        base_parent = Path(raw_target).resolve() if raw_target else Path(cfg_mod.config.temp_download_dir).resolve()
        artist = task.get("custom_artist") or "Neon Echo"
        album = task.get("custom_album") or task.get("title") or "Synthetic Waves"
        alb_dir = base_parent / f"{artist} - {album}"
        alb_dir.mkdir(parents=True, exist_ok=True)

        await download_manager._emit_task_progress(task, {
            "stage": "downloading",
            "percent": 25.0,
            "item_current": 1,
            "item_total": 2,
        })
        await asyncio.sleep(0.08)
        shutil.copy2(mock_dl_t1, alb_dir / "01 Night Pulse.m4a")
        shutil.copy2(mock_dl_t2, alb_dir / "02 Solar Drift.m4a")
        shutil.copy2(sample_cover, alb_dir / "cover.jpg")

        await download_manager._emit_task_progress(task, {
            "stage": "tagging",
            "percent": 75.0,
            "item_current": 2,
            "item_total": 2,
        })
        await asyncio.to_thread(
            uniformize_album,
            str(alb_dir),
            custom_album=album,
            custom_artist=artist,
            custom_year=task.get("custom_year") or "2024",
            custom_genre="Synthwave",
            manual_edit=True,
        )
        res = {
            "success": True,
            "output_dir": str(alb_dir),
            "album": album,
            "cancelled": False,
            "task_id": task.get("id"),
        }
        task["status"] = "completed"
        await download_manager._emit_task_done(task, res)
        return res

    download_manager._execute_download = _mock_execute_download

    # 5. Configurer et démarrer RemoteControlService au startup du backend PC
    owner_pin = "24681357"

    @pc_app.on_event("startup")
    async def _e2e_bootstrap_remote() -> None:
        remote_control_service._decline_cooldown = 1.0
        remote_control_service.set_owner_pin(owner_pin)
        remote_control_service.update_jukebox_settings(
            guest_jukebox_only=True,
            guest_max_queue=5,
            apply_to_existing=True,
        )
        st = remote_control_service.start(port=args.lan_port)
        bootstrap = {
            "pcPort": args.pc_port,
            "lanPort": args.lan_port,
            "guestPin": remote_control_service.get_pin(),
            "ownerPin": owner_pin,
            "lanRunning": bool(st.get("running")),
            "sandboxRoot": str(sandbox_root),
            "configDir": str(config_dir),
            "libraryDir": str(library_dir),
            "tempDir": str(temp_dir),
            "guestExportsDir": str(cfg_mod.TEMP_GUEST_EXPORTS_DIR),
            "sqlitePath": str(config_dir / "soundstash.db"),
        }
        (sandbox_root / "bootstrap.json").write_text(json.dumps(bootstrap, indent=2), encoding="utf-8")

    uvicorn.run(pc_app, host="127.0.0.1", port=args.pc_port, log_level="warning")


if __name__ == "__main__":
    main()
