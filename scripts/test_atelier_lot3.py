"""
Tests unitaires dédiés — Lot 3 Atelier SoundStash (Recherche Instantanée, Pertinence & SmartMatcher)
Exécutés intégralement en mémoire / tempfile.TemporaryDirectory (0 pollution des données utilisateur) :
  1. POST /api/search/enrich-counts + concurrence bornée + éviction LRU à 2 000 entrées de
     _TRACK_COUNT_CACHE + recherche search_ytm_innertube() non bloquante.
  2. Scoring anti-karaoké / reprises / sped up / nightcore / AI cover (-80.0 non masqué par le
     cumul multi-variantes, actif aussi en pagination search_ytm_continuation) + bonus authenticité
     (MPREb_/OLAK & MUSIC_VIDEO_TYPE_ATV > MUSIC_VIDEO_TYPE_UGC).
  3. Homonymes équitables : deux artistes homonymes UC_A / UC_B sont entrelacés équitablement sans
     monopole 40/40, et les résultats organiques sont préservés.
  4. SmartMatcher.match_item() détecte un Single rangé dans 'Artiste / Singles & Rips' ET un Clip
     présent dans video_indexer (zéro faux négatif).
"""

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend import ytm_client
from backend.library_indexer import IndexedAlbum, IndexedTrack, LibraryIndexer, SmartMatcher, normalize_text
from backend.routers.search_download_router import enrich_search_counts_endpoint
from backend.schemas import SearchEnrichCountItem, SearchEnrichCountsRequest
from backend.video_indexer import video_indexer


class _FakeHttpResponse:
    def __init__(self, payload: dict, status_code: int = 200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload


class TestAtelierLot3Backend(unittest.TestCase):
    def setUp(self):
        self._orig_cache = ytm_client._TRACK_COUNT_CACHE.copy()
        ytm_client._TRACK_COUNT_CACHE.clear()

    def tearDown(self):
        ytm_client._TRACK_COUNT_CACHE.clear()
        ytm_client._TRACK_COUNT_CACHE.update(self._orig_cache)
        asyncio.run(ytm_client.close_ytm_http_client())

    # ------------------------------------------------------------------
    # 1. POST /api/search/enrich-counts + LRU cap 2000 + recherche non bloquante
    # ------------------------------------------------------------------
    def test_01_enrich_counts_endpoint_and_lru_cache_cap(self):
        # 1A. Vérifier le bornage LRU à 2 000 entrées sur _TRACK_COUNT_CACHE
        cap = ytm_client.TRACK_COUNT_CACHE_MAX_SIZE
        self.assertEqual(cap, 2000)
        for i in range(cap + 50):
            ytm_client._cache_set_track_meta(f"MPREb_item_{i}", {"track_count": f"{(i % 12) + 1} titres", "subtype": "album", "year": "2020"})

        self.assertEqual(len(ytm_client._TRACK_COUNT_CACHE), cap)
        # Les 50 plus anciennes ont été évincées, les plus récentes sont présentes
        self.assertIsNone(ytm_client._cache_get_track_meta("MPREb_item_0"))
        self.assertIsNone(ytm_client._cache_get_track_meta("MPREb_item_49"))
        self.assertIsNotNone(ytm_client._cache_get_track_meta("MPREb_item_50"))
        self.assertIsNotNone(ytm_client._cache_get_track_meta(f"MPREb_item_{cap + 49}"))

        # Accès LRU : déplacer MPREb_item_50 en fin de file puis insérer 1 nouvelle entrée -> 51 évincée, 50 conservée
        _ = ytm_client._cache_get_track_meta("MPREb_item_50")
        ytm_client._cache_set_track_meta("MPREb_brand_new", {"track_count": "10 titres", "subtype": "album", "year": "2025"})
        self.assertEqual(len(ytm_client._TRACK_COUNT_CACHE), cap)
        self.assertIsNotNone(ytm_client._cache_get_track_meta("MPREb_item_50"))
        self.assertIsNone(ytm_client._cache_get_track_meta("MPREb_item_51"))

        # 1B. Endpoint POST /api/search/enrich-counts borné à 20 items max + concurrence <= 6
        ytm_client._TRACK_COUNT_CACHE.clear()
        in_flight = 0
        max_in_flight = 0
        called_browse_ids = []

        class _FakeClient:
            is_closed = False

            async def post(self, url, json=None, headers=None, timeout=None):
                nonlocal in_flight, max_in_flight
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
                try:
                    bid = (json or {}).get("browseId", "")
                    called_browse_ids.append(bid)
                    await asyncio.sleep(0.01)
                    return _FakeHttpResponse({
                        "header": {
                            "musicResponsiveHeaderRenderer": {
                                "subtitle": {"runs": [{"text": "Album"}, {"text": " • "}, {"text": "2023"}]},
                                "secondSubtitle": {"runs": [{"text": "11 titres • 42 min"}]}
                            }
                        }
                    })
                finally:
                    in_flight -= 1

            async def aclose(self):
                pass

        req_items = [
            SearchEnrichCountItem(id=f"MPREb_batch_{i}", url=f"https://music.youtube.com/browse/MPREb_batch_{i}", type="album")
            for i in range(25)  # 25 envoyés -> doit être borné à 20 !
        ]
        with mock.patch.object(ytm_client, "get_ytm_http_client", return_value=_FakeClient()):
            res = asyncio.run(enrich_search_counts_endpoint(SearchEnrichCountsRequest(items=req_items)))

        self.assertEqual(len(called_browse_ids), 20)
        self.assertLessEqual(max_in_flight, 6)
        self.assertEqual(len(res["counts"]), 20)
        self.assertEqual(res["counts"]["MPREb_batch_0"]["track_count"], "11 titres")
        self.assertEqual(res["counts"]["MPREb_batch_0"]["year"], "2023")
        self.assertIn("MPREb_batch_0", ytm_client._TRACK_COUNT_CACHE)

        # 1C. search_ytm_innertube() ne doit JAMAIS appeler _enrich_track_counts de manière bloquante
        fake_results = {
            "results": [
                {
                    "id": "MPREb_batch_0",  # déjà en cache -> enrichi en 0 ms
                    "title": "Discovery",
                    "artist": "Daft Punk",
                    "type": "album",
                    "subtype": "album",
                    "url": "https://music.youtube.com/browse/MPREb_batch_0",
                    "track_count": None,
                    "browse_id": "MPREb_batch_0"
                },
                {
                    "id": "MPREb_uncached_99",  # pas en cache -> reste None (enrichi async côté frontend)
                    "title": "Homework",
                    "artist": "Daft Punk",
                    "type": "album",
                    "subtype": "album",
                    "url": "https://music.youtube.com/browse/MPREb_uncached_99",
                    "track_count": None,
                    "browse_id": "MPREb_uncached_99"
                }
            ],
            "continuation": None
        }
        with mock.patch.object(ytm_client, "_single_search_ytm_innertube", new=mock.AsyncMock(return_value=fake_results)), \
             mock.patch.object(ytm_client, "_enrich_track_counts", new=mock.AsyncMock(side_effect=AssertionError("Blocking enrich called!"))):
            s_res = asyncio.run(ytm_client.search_ytm_innertube("Daft Punk Discovery", filter_type="album"))

        by_id = {it["id"]: it for it in s_res["results"]}
        self.assertEqual(by_id["MPREb_batch_0"]["track_count"], "11 titres")
        self.assertIsNone(by_id["MPREb_uncached_99"]["track_count"])

    # ------------------------------------------------------------------
    # 2. Scoring anti-karaoké / reprises (multi-variantes + pagination) & authenticité
    # ------------------------------------------------------------------
    def test_02_anti_karaoke_scoring_continuation_and_authenticity_bonus(self):
        # 2A. Même si un titre pollué (Karaoke / Reprise / Sped Up / AI Cover) apparaît dans 3 variantes
        # en position #0, sa pénalité -80.0 ne doit JAMAIS être masquée par le cumul multi-variantes
        polluted_items = [
            {"id": "vid_kar", "title": "Bohemian Rhapsody (Karaoke Version)", "artist": "Backing Track Studio", "type": "track", "url": "https://music.youtube.com/watch?v=vid_kar", "music_video_type": "MUSIC_VIDEO_TYPE_UGC"},
            {"id": "vid_ai", "title": "Bohemian Rhapsody (AI Cover)", "artist": "Sped Up Nightcore", "type": "track", "url": "https://music.youtube.com/watch?v=vid_ai", "music_video_type": "MUSIC_VIDEO_TYPE_UGC"},
            {"id": "vid_rep", "title": "Bohemian Rhapsody (Reprise / Cover Version)", "artist": "Covered By Acoustic", "type": "track", "url": "https://music.youtube.com/watch?v=vid_rep", "music_video_type": "MUSIC_VIDEO_TYPE_UGC"},
            {"id": "vid_real", "title": "Bohemian Rhapsody", "artist": "Queen", "type": "track", "url": "https://music.youtube.com/watch?v=vid_real", "music_video_type": "MUSIC_VIDEO_TYPE_ATV"},
        ]

        # Query avec '&' pour déclencher 3 variantes parallèles
        async def fake_single(q, f):
            return {"results": [dict(x) for x in polluted_items], "continuation": "tok1"}

        with mock.patch.object(ytm_client, "_single_search_ytm_innertube", side_effect=fake_single):
            res = asyncio.run(ytm_client.search_ytm_innertube("Queen & Bohemian Rhapsody", filter_type="track", multi_variant=True))

        ids = [it["id"] for it in res["results"]]
        self.assertEqual(ids[0], "vid_real", f"Le titre officiel doit dominer les pollutions: {ids}")

        # 2B. Bonus d'authenticité : ATV > UGC à pertinence égale, et MPREb_/OLAK > playlist générique
        q_norm = ytm_client._normalize_for_search_ranking("Muse Time Is Running Out")
        q_tokens = set(q_norm.split())
        atv_item = {"id": "a1", "title": "Time Is Running Out", "artist": "Muse", "type": "track", "music_video_type": "MUSIC_VIDEO_TYPE_ATV"}
        ugc_item = {"id": "u1", "title": "Time Is Running Out", "artist": "Muse", "type": "track", "music_video_type": "MUSIC_VIDEO_TYPE_UGC"}
        s_atv = ytm_client._score_search_item(atv_item, q_norm, q_norm.replace(" ", ""), q_tokens, False, pos=2)
        s_ugc = ytm_client._score_search_item(ugc_item, q_norm, q_norm.replace(" ", ""), q_tokens, False, pos=2)
        self.assertGreater(s_atv, s_ugc)

        # 2C. Pagination search_ytm_continuation applique aussi le filtre/scoring anti-tribute
        cont_payload = {
            "continuationContents": {
                "musicShelfContinuation": {
                    "contents": [
                        {
                            "musicResponsiveListItemRenderer": {
                                "flexColumns": [
                                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "One More Time (Sped Up Playback)", "navigationEndpoint": {"watchEndpoint": {"videoId": "vidSpedUp01"}}}]}}},
                                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Titre"}, {"text": " • "}, {"text": "Nightcore Reprise"}]}}}
                                ]
                            }
                        },
                        {
                            "musicResponsiveListItemRenderer": {
                                "flexColumns": [
                                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "One More Time", "navigationEndpoint": {"watchEndpoint": {"videoId": "vidLegit001", "watchEndpointMusicSupportedConfigs": {"watchEndpointMusicConfig": {"musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}}}}}]}}},
                                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Titre"}, {"text": " • "}, {"text": "Daft Punk"}]}}}
                                ]
                            }
                        }
                    ],
                    "continuations": []
                }
            }
        }

        class _FakeContClient:
            is_closed = False
            async def post(self, *args, **kwargs):
                return _FakeHttpResponse(cont_payload)
            async def aclose(self):
                pass

        with mock.patch.object(ytm_client, "get_ytm_http_client", return_value=_FakeContClient()):
            cont_res = asyncio.run(ytm_client.search_ytm_continuation("tok_next", filter_type="track", query="Daft Punk One More Time"))

        cont_ids = [it["id"] for it in cont_res["results"]]
        self.assertEqual(cont_ids[0], "vidLegit001", f"Continuation doit rétrograder le Sped Up/Playback: {cont_ids}")

    # ------------------------------------------------------------------
    # 3. Homonymes équitables : aucun profil ne doit écraser son homonyme (40/40)
    # ------------------------------------------------------------------
    def test_03_fair_homonyms_no_monopoly(self):
        artist_probe = {
            "results": [
                {"id": "UC_HOMONYM_A", "title": "Phoenix", "artist": "Phoenix", "type": "artist", "url": "https://music.youtube.com/channel/UC_HOMONYM_A"},
                {"id": "UC_HOMONYM_B", "title": "Phoenix", "artist": "Phoenix", "type": "artist", "url": "https://music.youtube.com/channel/UC_HOMONYM_B"},
            ],
            "continuation": None
        }
        organic_albums = {
            "results": [
                {
                    "id": f"MPREb_org_{i}",
                    "title": f"Organic Hit {i}",
                    "artist": "Phoenix",
                    "artist_browse_id": "UC_HOMONYM_C",
                    "type": "album",
                    "subtype": "album",
                    "url": f"https://music.youtube.com/browse/MPREb_org_{i}",
                    "browse_id": f"MPREb_org_{i}"
                }
                for i in range(10)
            ],
            "continuation": None
        }

        disco_a = {
            "results": [
                {"id": f"MPREb_A_{i}", "title": f"French Indie Album {i}", "artist": "Phoenix", "type": "album", "subtype": "album", "url": f"https://music.youtube.com/browse/MPREb_A_{i}"}
                for i in range(25)
            ]
        }
        disco_b = {
            "results": [
                {"id": f"MPREb_B_{i}", "title": f"Romanian Rock Album {i}", "artist": "Phoenix", "type": "album", "subtype": "album", "url": f"https://music.youtube.com/browse/MPREb_B_{i}"}
                for i in range(20)
            ]
        }

        async def fake_single(q, f):
            return artist_probe if f == "artist" else organic_albums

        async def fake_disco(bid, name="", enrich=True):
            return disco_a if bid == "UC_HOMONYM_A" else disco_b

        with mock.patch.object(ytm_client, "_single_search_ytm_innertube", side_effect=fake_single), \
             mock.patch.object(ytm_client, "browse_artist_discography", side_effect=fake_disco):
            res = asyncio.run(ytm_client.search_ytm_innertube("Phoenix", filter_type="album", multi_variant=False))

        items = res["results"]
        ids = [it["id"] for it in items]
        count_a = sum(1 for x in ids if x.startswith("MPREb_A_"))
        count_b = sum(1 for x in ids if x.startswith("MPREb_B_"))
        count_org = sum(1 for x in ids if x.startswith("MPREb_org_"))

        # Les deux homonymes sont représentés équitablement (12 chacun sur 24 injectés) ET les organiques sont conservés !
        self.assertEqual(count_a, 12, f"Homonyme A doit avoir une part plafonnée équitable, obtenu {count_a}")
        self.assertEqual(count_b, 12, f"Homonyme B ne doit pas être écrasé, obtenu {count_b}")
        self.assertGreaterEqual(count_org, 8, f"Les résultats organiques ne doivent pas être évincés: {count_org}")
        # Entrelacement dès le haut de la liste (top 4 contient A et B)
        top4 = ids[:4]
        self.assertTrue(any(x.startswith("MPREb_A_") for x in top4))
        self.assertTrue(any(x.startswith("MPREb_B_") for x in top4))

    # ------------------------------------------------------------------
    # 4. SmartMatcher.match_item() : Single dans Singles & Rips + Clip dans video_indexer
    # ------------------------------------------------------------------
    def test_04_smart_matcher_single_fallback_and_video_indexer(self):
        with tempfile.TemporaryDirectory(prefix="soundstash_lot3_matcher_") as tmpdir:
            base = Path(tmpdir)
            indexer = LibraryIndexer()
            indexer.cache_file = base / ".library_cache.json"

            # Un single rangé sous 'M83 / Singles & Rips / 01 Midnight City.m4a'
            single_dir = base / "M83" / "Singles & Rips"
            single_dir.mkdir(parents=True, exist_ok=True)
            single_file = single_dir / "01 Midnight City.m4a"
            single_file.write_bytes(b"FAKE_M4A")

            alb = IndexedAlbum(
                path=str(single_dir),
                folder_name="Singles & Rips",
                artist="M83",
                album="Singles & Rips",
                year="2011",
                genre="Electronic",
                track_count=1,
                cover_file=None,
                mtime=1.0,
                norm_artist=normalize_text("M83"),
                norm_album=normalize_text("Singles & Rips"),
                source="library",
                tracks=[
                    IndexedTrack(
                        title="Midnight City",
                        norm_title=normalize_text("Midnight City"),
                        artist="M83",
                        norm_artist=normalize_text("M83"),
                        album="Singles & Rips",
                        filepath=str(single_file),
                        duration_sec=243,
                        duration_str="4:03"
                    )
                ]
            )
            indexer.albums = [alb]
            indexer._rebuild_index()
            matcher = SmartMatcher(indexer)

            # 4A. Recherche d'un Single (type="album", subtype="single") -> repli match_track dans Singles & Rips
            single_match = matcher.match_item(
                title="Midnight City",
                artist="M83",
                item_type="album",
                subtype="single",
                track_count="1 titre"
            )
            self.assertEqual(single_match["status"], "owned_library", f"Single dans Singles & Rips non détecté: {single_match}")
            self.assertEqual(single_match["matched_album"], "Singles & Rips")

            # 4B. Recherche d'un Clip vidéo (type="video") -> croisement video_indexer
            fake_videos = [
                {
                    "id": "v1",
                    "title": "Around The World",
                    "artist": "Daft Punk",
                    "filepath": str(base / "Videos" / "Daft Punk" / "Around The World.mp4"),
                    "filename": "Around The World.mp4",
                    "is_concert": False,
                    "video_type": "clip"
                }
            ]
            with mock.patch.object(video_indexer, "get_all_videos", return_value=fake_videos):
                vid_match = matcher.match_item(
                    title="Daft Punk - Around The World (Official Video)",
                    artist="Daft Punk",
                    item_type="video"
                )
            self.assertEqual(vid_match["status"], "owned_library", f"Clip vidéo local non détecté: {vid_match}")
            self.assertEqual(vid_match["label"], "Dans ma vidéothèque")
            self.assertEqual(vid_match["local_path"], fake_videos[0]["filepath"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
