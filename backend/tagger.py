"""Façade de compatibilité : ré-exporte tous les symboles historiques de `backend/tagger.py`.

Le code a été réparti dans le package `backend/tagger_pkg/` (voir docs/ARCHITECTURE_BACKEND.md).
Les appelants continuent d'utiliser `from backend.tagger import ...` sans changement.
"""
from backend.tagger_pkg.common import (
    logger,
    AUDIO_EXTENSIONS,
)
from backend.tagger_pkg.fs_utils import (
    safe_rmtree,
    _rename_dir_case_safe,
    sanitize_path,
    open_in_explorer,
)
from backend.tagger_pkg.text_utils import (
    escape_lucene_phrase,
    escape_lucene_query,
    is_empty_or_na,
    is_generic_or_empty_genre,
    is_playlist_url,
    classify_album_type,
    NOISE_PATTERNS,
    clean_artist_name,
    extract_artist_and_title,
    clean_track_title,
    clean_title,
    parse_track_filename,
    sanitize_folder_name,
    _FEAT_PATTERN,
    _COMPILATION_KEYWORDS,
    _SOUNDTRACK_NOISE_PATTERN,
    extract_core_album_title,
    strip_feat_from_artist,
    extract_4digit_year,
    format_title_with_origin,
)
from backend.tagger_pkg.musicbrainz import (
    _MB_TRACK_ARTISTS_CACHE,
    _MB_TRACKS_CACHE,
    _MB_HEADERS,
    fetch_musicbrainz_track_artists_sync,
    fetch_musicbrainz_release_tracks_sync,
    detect_original_release_year,
)
from backend.tagger_pkg.audio_metadata import (
    get_audio_info_fast,
    get_audio_duration_fast,
    KID3_FIELD_MAP,
    _finalize_track_metadata,
    get_track_metadata,
    parse_kid3_batch_stdout,
    get_album_tracks_metadata_batch,
    _kid3_escape,
)
from backend.tagger_pkg.covers import (
    COVER_EMBED_EXTENSIONS,
    COVER_STATE_FILENAME,
    embed_cover_with_kid3,
    embed_cover_with_kid3_detailed,
    extract_embedded_cover,
    consolidate_album_cover,
    normalize_cover_artwork,
    sync_album_cover_to_tracks,
)
from backend.tagger_pkg.album_info import (
    extract_track_num,
    check_track_gaps,
    invalidate_album_cache,
    get_album_info,
    save_editor_draft,
    clear_editor_draft,
)
from backend.tagger_pkg.substitutes import (
    get_missing_tracks_details,
    save_pending_substitutes,
    clear_pending_substitutes,
    integrate_substitute_track,
)
from backend.tagger_pkg.tag_writer import (
    apply_tags_to_album,
    apply_genre_to_album,
)
from backend.tagger_pkg.uniformize import (
    uniformize_album,
)
from backend.tagger_pkg.export import (
    export_album,
    export_all_temp_albums,
    delete_temp_album,
)


def __getattr__(name):
    """Accès dynamique aux états globaux rebindables (toujours la valeur vivante du module propriétaire)."""
    if name == "_ALBUM_INFO_CACHE":
        from backend.tagger_pkg import album_info as _m
        return _m._ALBUM_INFO_CACHE
    if name == "_LAST_MB_REQUEST_TIME":
        from backend.tagger_pkg import musicbrainz as _m
        return _m._LAST_MB_REQUEST_TIME
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
