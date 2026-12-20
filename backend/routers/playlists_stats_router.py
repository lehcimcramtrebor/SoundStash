from fastapi import APIRouter
from typing import Optional
from fastapi import HTTPException
from backend.library_indexer import library_indexer
from backend.video_indexer import video_indexer
from backend.playlist_manager import playlist_manager
from backend.playback_stats import playback_stats
from backend.local_mix import get_mix_profiles_public, recommend_local_mix
from backend.schemas import AddPlaylistItemsRequest, CreatePlaylistRequest, LocalMixNextRequest, RecordPlayRequest, ReorderPlaylistRequest, SmartPlaylistGenerateRequest, UpdatePlaylistCoverRequest, UpdatePlaylistRequest

router = APIRouter()


@router.get("/api/playlists")
async def list_playlists_endpoint():
    """Retourne la liste résumée de toutes les playlists utilisateur et l'état de la collection système."""
    all_albums = library_indexer.get_all_albums() if hasattr(library_indexer, "get_all_albums") else getattr(library_indexer, "albums", [])
    playlists = playlist_manager.list_playlists(library_albums=all_albums)
    has_system = len(all_albums) > 0
    return {
        "playlists": playlists,
        "has_system_playlist": has_system,
        "total_count": len(playlists) + (1 if has_system else 0)
    }


@router.get("/api/playlists/preset-covers")
async def get_preset_covers_endpoint():
    """Retourne la liste des pochettes thématiques vectorielles disponibles."""
    return {"covers": playlist_manager.get_preset_covers()}


@router.get("/api/playlists/{playlist_id}")
async def get_playlist_endpoint(playlist_id: str):
    """Retourne une playlist complète avec ses pistes mixtes (audio + vidéo)."""
    all_albums = library_indexer.get_all_albums() if hasattr(library_indexer, "get_all_albums") else getattr(library_indexer, "albums", [])
    pl = playlist_manager.get_playlist(playlist_id, library_albums=all_albums, video_indexer=video_indexer)
    if not pl:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return pl


@router.post("/api/playlists")
async def create_playlist_endpoint(req: CreatePlaylistRequest):
    """Crée une nouvelle playlist utilisateur."""
    pl = playlist_manager.create_playlist(
        req.name,
        req.description or "",
        req.items,
        cover_url=req.cover_url,
        is_smart=req.is_smart or False,
        smart_type=req.smart_type,
        smart_criteria=req.smart_criteria
    )
    return {"success": True, "playlist": pl, **pl}


@router.post("/api/playlists/smart-generate")
async def smart_generate_playlist_endpoint(req: SmartPlaylistGenerateRequest):
    """Génère automatiquement une playlist intelligente (top écoutes, multi-genres, aléatoire, etc.)."""
    albums = library_indexer.get_all_albums() if hasattr(library_indexer, "get_all_albums") else getattr(library_indexer, "albums", [])
    pl = playlist_manager.generate_smart_playlist(
        req.name,
        req.smart_type,
        req.criteria or {},
        albums,
        video_indexer,
        cover_url=req.cover_url
    )
    return {"success": True, "playlist": pl, **pl}


@router.put("/api/playlists/{playlist_id}/cover")
async def update_playlist_cover_endpoint(playlist_id: str, req: UpdatePlaylistCoverRequest):
    """Met à jour la pochette d'une playlist existante."""
    pl = playlist_manager.update_cover(playlist_id, req.cover_url)
    if not pl:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return {"success": True, "playlist": pl, **pl}


@router.put("/api/playlists/{playlist_id}")
async def update_playlist_endpoint(playlist_id: str, req: UpdatePlaylistRequest):
    """Met à jour le nom, description ou pistes d'une playlist."""
    pl = playlist_manager.update_playlist(playlist_id, req.name, req.description, req.items, cover_url=req.cover_url)
    if not pl:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return {"success": True, "playlist": pl, **pl}


@router.delete("/api/playlists/{playlist_id}")
async def delete_playlist_endpoint(playlist_id: str):
    """Supprime une playlist utilisateur."""
    ok = playlist_manager.delete_playlist(playlist_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Playlist introuvable ou échec de suppression.")
    return {"success": True, "message": "Playlist supprimée avec succès."}


@router.post("/api/playlists/{playlist_id}/items")
async def add_playlist_items_endpoint(playlist_id: str, req: AddPlaylistItemsRequest):
    """Ajoute des pistes audio ou clips vidéo à une playlist avec filtrage anti-doublon."""
    res = playlist_manager.add_items(playlist_id, req.items)
    if not res.get("success"):
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return res


@router.delete("/api/playlists/{playlist_id}/items/{item_id}")
async def remove_playlist_item_endpoint(playlist_id: str, item_id: str):
    """Retire une piste ou un clip vidéo d'une playlist."""
    pl = playlist_manager.remove_item(playlist_id, item_id)
    if not pl:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return {"success": True, "playlist": pl, **pl}


@router.put("/api/playlists/{playlist_id}/reorder")
async def reorder_playlist_items_endpoint(playlist_id: str, req: ReorderPlaylistRequest):
    """Réordonne les éléments d'une playlist."""
    pl = playlist_manager.reorder_items(playlist_id, req.item_ids)
    if not pl:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return {"success": True, "playlist": pl, **pl}


@router.post("/api/playlists/{playlist_id}/refresh")
async def refresh_smart_playlist_endpoint(playlist_id: str):
    """Actualise le contenu d'une Smart Playlist avec les écoutes et statistiques les plus récentes."""
    all_albums = library_indexer.get_all_albums() if hasattr(library_indexer, "get_all_albums") else getattr(library_indexer, "albums", [])
    pl = playlist_manager.refresh_smart_playlist(playlist_id, all_albums, video_indexer=video_indexer)
    if not pl:
        raise HTTPException(status_code=404, detail="Playlist introuvable.")
    return {"success": True, "playlist": pl, **pl}


@router.post("/api/stats/track-played")
async def record_track_played_endpoint(req: RecordPlayRequest):
    """Enregistre une écoute de piste pour alimenter les statistiques et smart playlists."""
    entry = playback_stats.record_play(
        req.path,
        title=req.title or "",
        artist=req.artist or "",
        album=req.album or "",
        genre=req.genre or "",
        duration=req.duration or 0.0,
        media_type=req.type or "audio"
    )
    return {"success": True, "entry": entry}


@router.get("/api/stats/top-tracks")
async def get_top_tracks_endpoint(limit: int = 50, genre: Optional[str] = None):
    """Retourne les pistes les plus écoutées."""
    return {"tracks": playback_stats.get_top_played(limit=limit, genre=genre)}


@router.get("/api/stats/summary")
async def get_stats_summary_endpoint():
    """Retourne un résumé global des écoutes."""
    return playback_stats.get_stats_summary()


@router.get("/api/mix/profiles")
async def get_local_mix_profiles_endpoint():
    """Retourne les 3 profils disponibles du Mode Mix local (100 % hors-ligne)."""
    return {"profiles": get_mix_profiles_public()}


@router.post("/api/mix/next")
async def get_local_mix_next_endpoint(req: LocalMixNextRequest):
    """Calcule un lot de pistes audio locales recommandées à partir d'une graine."""
    return recommend_local_mix(
        seed_track=req.seed_track,
        seed_path=req.seed_path or "",
        profile=req.profile or "balanced",
        count=max(1, min(25, int(req.count or 5))),
        exclude_ids=req.exclude_ids,
        recent_artists=req.recent_artists,
        allow_same_album=bool(req.allow_same_album),
        same_decade_only=bool(req.same_decade_only),
        artist_window=max(0, min(15, int(req.artist_window if req.artist_window is not None else 5))),
        rng_seed=req.rng_seed,
    )
