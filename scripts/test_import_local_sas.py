"""Tests cibles pour l'import local strictement route vers le Sas temporaire.

Verifie (avec TemporaryDirectory uniquement, zero acces media reel) :
1. Dossier audio complet -> copie dans temp_downloads/_external/<dossier>, visible dans GET /api/albums,
   0 fichier ecrit dans library_dir, source intacte.
2. 1 fichier audio isole -> enveloppe dans 1 sous-dossier, visible dans temp_albums.
3. 3 fichiers audio isoles ensemble -> regroupes dans 1 seul sous-dossier, visibles dans temp_albums.
4. 2 fichiers video isoles -> chacun dans son propre sous-dossier, visibles dans temp_albums.
5. Collision de nom dans _external/ -> suffixe _2 sans ecraser l'existant.
6. heal_imports_folder et synchronize_collection jamais appeles (0 appel).
"""

from __future__ import annotations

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


class TestImportLocalToSas(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory(prefix="ss_import_sas_")
        self._root = Path(self._tmp_ctx.name)
        self._temp_dir = self._root / "temp_downloads"
        self._lib_dir = self._root / "library"
        self._src_dir = self._root / "sources"
        self._temp_dir.mkdir(parents=True, exist_ok=True)
        self._lib_dir.mkdir(parents=True, exist_ok=True)
        self._src_dir.mkdir(parents=True, exist_ok=True)

        self._orig_temp = config.temp_download_dir
        self._orig_lib = config.library_dir
        config.temp_download_dir = str(self._temp_dir)
        config.library_dir = str(self._lib_dir)
        self._client = TestClient(app)

    def tearDown(self) -> None:
        config.temp_download_dir = self._orig_temp
        config.library_dir = self._orig_lib
        self._tmp_ctx.cleanup()

    def test_import_local_routes_strictly_to_temp_external_sas(self) -> None:
        with (
            patch("backend.routers.workshop_albums_router.heal_imports_folder") as mock_heal,
            patch("backend.routers.workshop_albums_router.synchronize_collection") as mock_sync,
            patch("backend.routers.workshop_albums_router.dispatch_temp_updated") as mock_ws_temp,
        ):
            # 1. Dossier audio complet
            alb_src = self._src_dir / "Daft Punk - Discovery"
            alb_src.mkdir()
            (alb_src / "01 One More Time.mp3").write_bytes(b"ID3fake1")
            (alb_src / "02 Aerodynamic.mp3").write_bytes(b"ID3fake2")

            r1 = self._client.post("/api/library/import-local", json={"paths": [str(alb_src)]})
            self.assertEqual(r1.status_code, 200)
            d1 = r1.json()
            self.assertTrue(d1["success"])
            self.assertEqual(d1["destination"], "temp_sas")
            self.assertEqual(d1["imported_count"], 1)
            self.assertTrue((self._temp_dir / "_external" / "Daft Punk - Discovery" / "01 One More Time.mp3").is_file())
            self.assertTrue((alb_src / "01 One More Time.mp3").is_file())  # Source intacte
            self.assertEqual(list(self._lib_dir.rglob("*")), [])  # 0 fichier dans library_dir

            # 2. Collision de nom de dossier -> suffixe _2 sans ecraser
            (self._temp_dir / "_external" / "Daft Punk - Discovery" / "marker.txt").write_text("keep", encoding="utf-8")
            r1_dup = self._client.post("/api/library/import-local", json={"paths": [str(alb_src)]})
            self.assertEqual(r1_dup.status_code, 200)
            self.assertTrue((self._temp_dir / "_external" / "Daft Punk - Discovery" / "marker.txt").is_file())
            self.assertTrue((self._temp_dir / "_external" / "Daft Punk - Discovery_2" / "01 One More Time.mp3").is_file())

            # 3. 1 fichier audio isole -> enveloppe dans 1 sous-dossier
            solo_audio = self._src_dir / "Solo Track.flac"
            solo_audio.write_bytes(b"fLaCfake")
            r2 = self._client.post("/api/library/import-local", json={"paths": [str(solo_audio)]})
            self.assertEqual(r2.status_code, 200)
            self.assertTrue(r2.json()["success"])
            self.assertTrue((self._temp_dir / "_external" / "Solo Track" / "Solo Track.flac").is_file())
            self.assertTrue(solo_audio.is_file())

            # 4. 3 fichiers audio isoles ensemble -> regroupes dans 1 seul sous-dossier Import_Audio_*
            batch_files = []
            for i in range(1, 4):
                f = self._src_dir / f"Loose_{i}.mp3"
                f.write_bytes(b"ID3loose")
                batch_files.append(str(f))
            r3 = self._client.post("/api/library/import-local", json={"paths": batch_files})
            self.assertEqual(r3.status_code, 200)
            d3 = r3.json()
            self.assertTrue(d3["success"])
            self.assertEqual(d3["imported_count"], 3)
            self.assertEqual(len(d3["created_folders"]), 1)
            batch_dir = Path(d3["created_folders"][0])
            self.assertTrue(batch_dir.name.startswith("Import_Audio_"))
            self.assertEqual(len(list(batch_dir.glob("*.mp3"))), 3)

            # 5. 2 fichiers video isoles -> chacun dans son propre sous-dossier
            vid1 = self._src_dir / "Clip Alpha.mp4"
            vid2 = self._src_dir / "Spectacle Beta.mkv"
            vid1.write_bytes(b"mp4fake")
            vid2.write_bytes(b"mkvfake")
            r4 = self._client.post("/api/library/import-local", json={"paths": [str(vid1), str(vid2)]})
            self.assertEqual(r4.status_code, 200)
            d4 = r4.json()
            self.assertTrue(d4["success"])
            self.assertEqual(d4["imported_count"], 2)
            self.assertEqual(len(d4["created_folders"]), 2)
            self.assertTrue((self._temp_dir / "_external" / "Clip Alpha" / "Clip Alpha.mp4").is_file())
            self.assertTrue((self._temp_dir / "_external" / "Spectacle Beta" / "Spectacle Beta.mkv").is_file())

            # Verification visibilite dans GET /api/albums (temp_albums)
            albums_resp = self._client.get("/api/albums")
            self.assertEqual(albums_resp.status_code, 200)
            temp_albums = albums_resp.json()["temp_albums"]
            names = {a["name"] for a in temp_albums}
            self.assertIn("Daft Punk - Discovery", names)
            self.assertIn("Daft Punk - Discovery_2", names)
            self.assertIn("Solo Track", names)
            self.assertIn(batch_dir.name, names)
            self.assertIn("Clip Alpha", names)
            self.assertIn("Spectacle Beta", names)

            # 6. Aucun appel a heal_imports_folder / synchronize_collection, 0 ecriture en library_dir
            self.assertEqual(mock_heal.call_count, 0)
            self.assertEqual(mock_sync.call_count, 0)
            self.assertGreaterEqual(mock_ws_temp.call_count, 5)
            self.assertEqual(list(self._lib_dir.rglob("*")), [])


if __name__ == "__main__":
    unittest.main()
