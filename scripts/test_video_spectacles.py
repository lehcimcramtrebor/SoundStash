"""Targeted backend tests for the 'spectacle' video category.

Strictly uses tempfile.TemporaryDirectory() and mocks (zero access to real
video_library_dir, video_export_dir, or external drives).
"""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.app import app
from backend.config import config
from backend.video_categories import (
    classify_video_category,
    video_album_tag_for_category,
    video_subfolder_for_category,
)
from backend.video_indexer import VideoIndexer, video_indexer
from backend.video_sync import heal_loose_videos, tag_video_file


class TestVideoSpectacles(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="ss_vid_spec_"))
        self._orig_vid_lib = config.video_library_dir
        self._orig_vid_exp = config.video_export_dir

    def tearDown(self) -> None:
        config.video_library_dir = self._orig_vid_lib
        config.video_export_dir = self._orig_vid_exp
        video_indexer.invalidate_cache()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _touch_video(self, rel_path: str, content: bytes = b"0" * 1024) -> Path:
        p = self._tmp / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)
        return p

    def test_scan_catalog_classification_counts_and_physical_priority(self) -> None:
        # 1. File in <Artiste>/Spectacles/ -> spectacle
        self._touch_video("Gad Elmaleh/Spectacles/L'autre c'est moi.mp4")
        # 2. File named 'Mon spectacle.mp4' inside <Artiste>/Concerts/ -> MUST stay concert
        self._touch_video("Mylene Farmer/Concerts/Mon spectacle.mp4")
        # 3. Long file (>= 25 min) without spectacle keyword -> concert
        long_path = self._touch_video("Pink Floyd/Pulse Full.mp4")
        # 4. Short clip -> clip
        clip_path = self._touch_video("Daft Punk/Around The World.mp4")
        # 5. Root file with manual .type = spectacle -> spectacle
        root_spec = self._touch_video("Inconnu - Soiree.mp4")
        root_spec.with_suffix(".type").write_text("spectacle", encoding="utf-8")

        def _fake_probe(fp: Path) -> dict:
            dur = 2400.0 if fp.resolve() == long_path.resolve() else 210.0
            return {
                "width": 1920,
                "height": 1080,
                "resolution": "1080p",
                "duration": dur,
                "duration_str": "40:00" if dur >= 1500 else "3:30",
            }

        idx = VideoIndexer()
        with patch.object(idx, "get_video_dir", return_value=self._tmp), patch(
            "backend.video_indexer.probe_video_metadata", side_effect=_fake_probe
        ):
            catalog = idx.scan_catalog(force_refresh=True)

        self.assertEqual(catalog["clips_count"], 1)
        self.assertEqual(catalog["concerts_count"], 2)
        self.assertEqual(catalog["spectacles_count"], 2)
        self.assertEqual(catalog["total_count"], 5)

        by_name = {v["filename"]: v for v in catalog["videos"]}

        spec_item = by_name["L'autre c'est moi.mp4"]
        self.assertEqual(spec_item["video_type"], "spectacle")
        self.assertTrue(spec_item["is_spectacle"])
        self.assertFalse(spec_item["is_concert"])

        # Physical folder Concerts/ beats 'spectacle' keyword in filename
        conc_item = by_name["Mon spectacle.mp4"]
        self.assertEqual(conc_item["video_type"], "concert")
        self.assertTrue(conc_item["is_concert"])
        self.assertFalse(conc_item["is_spectacle"])

        # Long video >= 25 min without spectacle keyword -> concert
        long_item = by_name["Pulse Full.mp4"]
        self.assertEqual(long_item["video_type"], "concert")
        self.assertTrue(long_item["is_concert"])
        self.assertFalse(long_item["is_spectacle"])

        # Manual .type = spectacle override on root file -> spectacle
        man_item = by_name["Soiree.mp4"] if "Soiree.mp4" in by_name else by_name["Inconnu - Soiree.mp4"]
        self.assertEqual(man_item["video_type"], "spectacle")
        self.assertTrue(man_item["is_spectacle"])
        self.assertFalse(man_item["is_concert"])

        # Standard clip
        clip_item = by_name[clip_path.name]
        self.assertEqual(clip_item["video_type"], "clip")
        self.assertFalse(clip_item["is_concert"])
        self.assertFalse(clip_item["is_spectacle"])

    def test_heal_loose_videos_routes_spectacle_and_long_concert(self) -> None:
        self._touch_video("Humour - One man show.mp4")
        long_loose = self._touch_video("Rock Band - Session Integrale.mp4")

        def _fake_probe(fp: Path) -> dict:
            dur = 900.0 if fp.name == long_loose.name else 300.0
            return {"duration": dur, "width": 1920, "height": 1080, "resolution": "1080p", "duration_str": "15:00"}

        tagged_calls: list[tuple[Path, str, str, str]] = []

        def _fake_tag(vp: Path, artist: str, title: str, category: str = "clip") -> None:
            tagged_calls.append((vp, artist, title, category))

        with patch("backend.video_sync.probe_video_metadata", side_effect=_fake_probe), patch(
            "backend.video_sync.tag_video_file", side_effect=_fake_tag
        ):
            moved = heal_loose_videos(self._tmp)

        self.assertEqual(moved, 2)
        self.assertTrue((self._tmp / "Humour" / "Spectacles" / "One man show.mp4").is_file())
        self.assertTrue((self._tmp / "Rock Band" / "Concerts" / "Session Integrale.mp4").is_file())

        cats_by_artist = {art: cat for (_, art, _, cat) in tagged_calls}
        self.assertEqual(cats_by_artist["Humour"], "spectacle")
        self.assertEqual(cats_by_artist["Rock Band"], "concert")

    def test_tag_video_file_writes_category_specific_album(self) -> None:
        dummy_mp4 = self._touch_video("Humoriste/Spectacles/Show.mp4")
        captured_cmds: list[list[str]] = []

        def _fake_run(cmd: list[str], **kwargs) -> object:
            captured_cmds.append(cmd)
            return type("Res", (), {"returncode": 0})()

        with patch("backend.video_sync.Path.exists", return_value=True), patch(
            "backend.video_sync.subprocess.run", side_effect=_fake_run
        ):
            tag_video_file(dummy_mp4, "Humoriste", "Show", category="spectacle")
            tag_video_file(dummy_mp4, "Band", "Live", category="concert")
            tag_video_file(dummy_mp4, "Singer", "Clip", category="clip")

        self.assertEqual(len(captured_cmds), 3)
        self.assertIn('set album "Spectacles"', captured_cmds[0])
        self.assertNotIn('set album "Clips Vidéos"', captured_cmds[0])
        self.assertIn('set album "Concerts"', captured_cmds[1])
        self.assertNotIn('set album "Clips Vidéos"', captured_cmds[1])
        self.assertIn('set album "Clips Vidéos"', captured_cmds[2])

        self.assertEqual(video_album_tag_for_category("spectacle"), "Spectacles")
        self.assertEqual(video_subfolder_for_category("spectacle"), "Spectacles")
        self.assertEqual(
            classify_video_category(text="Gala stand-up 2026", mode="index"),
            "spectacle",
        )

    def test_extract_audio_blocked_for_spectacle_and_concert(self) -> None:
        spec_file = self._touch_video("Humoriste/Spectacles/Mon Gala.mp4")
        conc_file = self._touch_video("Rock/Concerts/Live Wembley.mp4")

        config.video_library_dir = str(self._tmp)
        config.video_export_dir = str(self._tmp)
        video_indexer.invalidate_cache()

        client = TestClient(app)
        resp_spec = client.post(
            "/api/videos/extract-audio",
            json={"path": str(spec_file), "artist": "Humoriste", "title": "Mon Gala"},
        )
        self.assertEqual(resp_spec.status_code, 400)
        self.assertIn("spectacle", resp_spec.json()["detail"].lower())

        resp_conc = client.post(
            "/api/videos/extract-audio",
            json={"path": str(conc_file), "artist": "Rock", "title": "Live Wembley"},
        )
        self.assertEqual(resp_conc.status_code, 400)
        self.assertIn("concert", resp_conc.json()["detail"].lower())

    def test_uniformize_preserves_type_when_untouched_and_clears_on_explicit_auto(self) -> None:
        from backend.tagger_pkg.uniformize import uniformize_album

        vid_file = self._touch_video("Elvis/Concerts/Elvis Live.mp4", b"video_a")
        vid_file.with_suffix(".type").write_text("concert", encoding="utf-8")

        config.video_library_dir = str(self._tmp)
        config.video_export_dir = str(self._tmp)

        with patch("backend.tagger_pkg.uniformize.subprocess.run") as mock_sub:
            mock_sub.return_value = type("Res", (), {"returncode": 0, "stdout": "", "stderr": ""})()

            # 1. Edit title/artist without touching Type -> .type='concert' MUST be preserved
            res_keep = uniformize_album(
                album_dir=vid_file,
                custom_artist="Elvis",
                custom_album="Vidéos",
                custom_tracks=[{"filename": vid_file.name, "title": "Elvis Live", "artist": "Elvis", "track_number": ""}],
                custom_album_type=None,
                clear_type_override=False,
                manual_edit=True,
            )
            self.assertTrue(res_keep["success"])
            kept_path = Path(res_keep["album_dir"])
            self.assertEqual(kept_path.parent.name, "Concerts")
            self.assertTrue(kept_path.with_suffix(".type").is_file())
            self.assertEqual(kept_path.with_suffix(".type").read_text(encoding="utf-8").strip(), "concert")

            # 2. Explicit Type: Auto on a root clip with stale .type='clip' -> removes .type and reclassifies
            stale_file = self._touch_video("Elvis/Elvis in Concert.mp4", b"video_b")
            stale_file.with_suffix(".type").write_text("clip", encoding="utf-8")
            res_auto = uniformize_album(
                album_dir=stale_file,
                custom_artist="Elvis",
                custom_album="Vidéos",
                custom_tracks=[{"filename": stale_file.name, "title": "Elvis in Concert", "artist": "Elvis", "track_number": ""}],
                custom_album_type="auto",
                clear_type_override=True,
                manual_edit=True,
            )
            self.assertTrue(res_auto["success"])
            moved_path = Path(res_auto["album_dir"])
            self.assertEqual(moved_path.parent.name, "Concerts")
            self.assertFalse(moved_path.with_suffix(".type").exists())

    def test_uniformize_moves_clip_to_spectacle_with_companions_and_album_tag(self) -> None:
        from backend.tagger_pkg.uniformize import uniformize_album

        src_vid = self._touch_video("Humoriste/Mon Show.mp4", b"show_bytes")
        src_jpg = self._touch_video("Humoriste/Mon Show.jpg", b"jpg_bytes")

        config.video_library_dir = str(self._tmp)
        config.video_export_dir = str(self._tmp)

        with patch("backend.tagger_pkg.uniformize.subprocess.run") as mock_sub:
            mock_sub.return_value = type("Res", (), {"returncode": 0, "stdout": "", "stderr": ""})()
            res = uniformize_album(
                album_dir=src_vid,
                custom_artist="Humoriste",
                custom_album="Vidéos",
                custom_tracks=[{"filename": src_vid.name, "title": "Mon Show", "artist": "Humoriste", "track_number": ""}],
                custom_album_type="spectacle",
                clear_type_override=False,
                manual_edit=True,
            )

        self.assertTrue(res["success"])
        dst_vid = Path(res["album_dir"])
        self.assertEqual(dst_vid.parent.name, "Spectacles")
        self.assertTrue(dst_vid.is_file())
        self.assertTrue(dst_vid.with_suffix(".jpg").is_file())
        self.assertEqual(dst_vid.with_suffix(".type").read_text(encoding="utf-8").strip(), "spectacle")
        self.assertFalse(src_jpg.exists())
        self.assertEqual(res["tracks"][0]["album"], "Spectacles")

    def test_uniformize_refuses_collision_without_overwriting(self) -> None:
        from backend.tagger_pkg.uniformize import uniformize_album

        existing_target = self._touch_video("Elvis/Concerts/SameTitle.mp4", b"ORIGINAL_CONCERT")
        src_clip = self._touch_video("Elvis/SameTitle.mp4", b"NEW_CLIP")

        config.video_library_dir = str(self._tmp)
        config.video_export_dir = str(self._tmp)

        with patch("backend.tagger_pkg.uniformize.subprocess.run") as mock_sub:
            mock_sub.return_value = type("Res", (), {"returncode": 0, "stdout": "", "stderr": ""})()
            res = uniformize_album(
                album_dir=src_clip,
                custom_artist="Elvis",
                custom_album="Vidéos",
                custom_tracks=[{"filename": src_clip.name, "title": "SameTitle", "artist": "Elvis", "track_number": ""}],
                custom_album_type="concert",
                clear_type_override=False,
                manual_edit=True,
            )

        self.assertFalse(res["success"])
        self.assertEqual(res.get("error_code"), "FILE_COLLISION")
        self.assertTrue(existing_target.is_file())
        self.assertEqual(existing_target.read_bytes(), b"ORIGINAL_CONCERT")
        self.assertTrue(src_clip.is_file())
        self.assertEqual(src_clip.read_bytes(), b"NEW_CLIP")


if __name__ == "__main__":
    unittest.main()
