from typing import Dict, List, Literal, Optional, Union
from pydantic import BaseModel, Field

# Modèles Pydantic pour requêtes
class DownloadRequest(BaseModel):
    url: str
    title: Optional[str] = None
    format: str = "m4a"
    quality: str = "128K"
    video_quality: Optional[str] = None
    auto_retag: bool = True
    naming_pattern: str = "{track:02d} {title}"
    clean_titles: bool = True
    is_playlist: Optional[bool] = None
    custom_album: Optional[str] = None
    custom_artist: Optional[str] = None
    custom_year: Optional[str] = None
    origin_album: Optional[str] = None
    thumbnail_url: Optional[str] = None
    is_external: Optional[bool] = None

class LocalImportRequest(BaseModel):
    paths: List[str]
    target_folder_name: Optional[str] = None

class ExportCustomRequest(BaseModel):
    source_path: str
    target_dir: str
    delete_source: bool = True

class RetagRequest(BaseModel):
    album_dir: str
    custom_album: Optional[str] = None
    custom_artist: Optional[str] = None
    custom_year: Optional[str] = None
    custom_genre: Optional[str] = None
    rename_files: bool = True
    naming_pattern: str = "{track:02d} {title}"
    clean_titles: bool = True
    custom_tracks: Optional[List[dict]] = None
    is_playlist: Optional[bool] = None
    custom_album_type: Optional[str] = None
    clear_type_override: bool = False
    multi_disc: Optional[bool] = None

class SetAlbumTypeRequest(BaseModel):
    album_dir: str
    album_type: str

class TrashItemRequest(BaseModel):
    path: str
    type: Optional[str] = None
    permanent: bool = False
    already_trashed: bool = False

class CollectionDeleteRequest(BaseModel):
    path: Optional[str] = None
    type: str = "album"
    artist_name: Optional[str] = None
    permanent: bool = False
    already_trashed: bool = False

class CollectionRenameArtistRequest(BaseModel):
    old_artist: str
    new_artist: str

class CollectionUpdateAlbumRequest(BaseModel):
    album_dir: str
    title: str
    artist: str
    year: Optional[str] = None
    genre: Optional[str] = None
    album_type: Optional[str] = None
    tracks: Optional[List[dict]] = None
    allow_merge: bool = False
    multi_disc: Optional[bool] = None

class CollectionReorderTracksRequest(BaseModel):
    album_dir: str
    ordered_filepaths: List[str]

class CollectionUpdateTrackRequest(BaseModel):
    track_path: str
    title: str
    artist: Optional[str] = None
    album_artist: Optional[str] = None
    album: Optional[str] = None
    track_number: Optional[int] = None
    year: Optional[str] = None
    genre: Optional[str] = None

class CollectionRenameGenreRequest(BaseModel):
    old_genre: str
    new_genre: str

class ExportRequest(BaseModel):
    album_dir: str
    target_base_dir: Optional[str] = None
    delete_temp: bool = True
    custom_album: Optional[str] = None
    custom_artist: Optional[str] = None
    custom_year: Optional[str] = None
    custom_genre: Optional[str] = None
    custom_tracks: Optional[List[dict]] = None
    is_playlist: Optional[bool] = None
    is_concert: Optional[bool] = None
    is_spectacle: Optional[bool] = None
    conflict_policy: Optional[str] = None
    conflict_strategy: Optional[Literal["merge", "replace_disc", "replace_album"]] = None
    replace_target: Optional[dict] = None
    custom_album_type: Optional[str] = None
    skip_uniformize: bool = False

class ExportAllRequest(BaseModel):
    target_base_dir: Optional[str] = None
    delete_temp: bool = True
    conflict_policy: Optional[str] = None

class ResolveExportDestinationRequest(BaseModel):
    album_dir: str
    conflict_policy: Optional[str] = None

class ActionPathRequest(BaseModel):
    path: str

class ExtractAudioRequest(BaseModel):
    path: str
    artist: Optional[str] = None
    title: Optional[str] = None

class UpdateConfigRequest(BaseModel):
    export_dir: Optional[str] = None
    video_export_dir: Optional[str] = None
    video_library_dir: Optional[str] = None
    library_dir: Optional[str] = None
    default_video_quality: Optional[str] = None
    auto_sync_videos: Optional[bool] = None
    smart_export: Optional[bool] = None
    smart_export_conflict_policy: Optional[str] = None
    naming_pattern: Optional[str] = None
    delete_temp_after_export: Optional[bool] = None
    cooldown_album: Optional[int] = None
    cooldown_single: Optional[int] = None
    minimize_to_tray: Optional[bool] = None
    minimize_to_tray_on_close: Optional[bool] = None
    minimize_to_tray_on_minimize: Optional[bool] = None
    has_seen_tray_notice: Optional[bool] = None
    auto_update_yt_dlp: Optional[bool] = None
    auto_check_app_updates: Optional[bool] = None
    cookies_file: Optional[str] = None
    max_audio_quality_when_signed: Optional[bool] = None
    start_in_fullscreen: Optional[bool] = None
    audio_fader_enabled: Optional[bool] = None
    audio_fader_duration: Optional[float] = None
    audio_lufs_enabled: Optional[bool] = None
    audio_lufs_target: Optional[float] = None
    audio_gapless_enabled: Optional[bool] = None
    remote_enabled: Optional[bool] = None
    remote_port: Optional[int] = None
    remote_guest_jukebox_only: Optional[bool] = None
    remote_guest_max_queue: Optional[int] = None
    language: Optional[str] = None
    show_startup_guide: Optional[bool] = None
    radio_country_codes: Optional[List[str]] = None
    local_mix_default_profile: Optional[str] = None
    local_mix_prefetch_threshold: Optional[int] = None
    local_mix_same_decade_only: Optional[bool] = None
    local_mix_allow_same_album: Optional[bool] = None
    lyrics_enabled: Optional[bool] = None
    lyrics_ambient_enabled: Optional[bool] = None
    lyrics_online_enabled: Optional[bool] = None
    lyrics_font_size: Optional[str] = None

class CookiesUploadRequest(BaseModel):
    content: Optional[str] = None
    file_path: Optional[str] = None

class CookieRefreshResultRequest(BaseModel):
    refreshed: bool
    reason: Optional[str] = ""


class LoudnessScanRequest(BaseModel):
    force: bool = False
    target_lufs: Optional[float] = None


class LyricsOffsetRequest(BaseModel):
    track_key: Optional[str] = None
    path: Optional[str] = None
    offset_ms: int = 0


class LyricsSettingsUpdateRequest(BaseModel):
    lyrics_enabled: Optional[bool] = None
    lyrics_ambient_enabled: Optional[bool] = None
    lyrics_online_enabled: Optional[bool] = None
    lyrics_font_size: Optional[str] = None


class RemoteToggleRequest(BaseModel):
    enabled: bool
    port: Optional[int] = None


class RemoteFirewallConfigureRequest(BaseModel):
    action: str  # "allow" | "remove"
    port: Optional[int] = None


class RemoteOwnerPinRequest(BaseModel):
    pin: str


class RemoteJukeboxSettingsRequest(BaseModel):
    guest_jukebox_only: Optional[bool] = None
    guest_max_queue: Optional[int] = None
    apply_to_existing: bool = False


class RemoteInstanceNameRequest(BaseModel):
    instance_name: str


class RemoteGuestPermissionsRequest(BaseModel):
    volume: Optional[bool] = None
    playback: Optional[bool] = None
    skip_seek: Optional[bool] = None
    direct_play: Optional[bool] = None
    radios: Optional[bool] = None
    ambient: Optional[bool] = None
    queue: Optional[bool] = None
    download: Optional[bool] = None
    online: Optional[bool] = None

    class Config:
        extra = "forbid"


class RemoteRequestResolveRequest(BaseModel):
    decision: str  # "accept" | "queue" | "decline"


class RemoteGuestKickRequest(BaseModel):
    remove_queued: bool = True


class RemoteQueueRemoveRequest(BaseModel):
    request_id: str


class RemoteActivityNotificationsRequest(BaseModel):
    enabled: bool

class MatchSearchItem(BaseModel):
    title: str
    artist: Optional[str] = ""
    type: Optional[str] = "album"
    id: Optional[str] = None
    url: Optional[str] = None
    subtype: Optional[str] = None
    track_count: Optional[Union[int, str]] = None

class MatchSearchRequest(BaseModel):
    items: List[MatchSearchItem]

class SearchEnrichCountItem(BaseModel):
    id: str
    url: Optional[str] = None
    type: Optional[str] = "album"
    subtype_explicit: Optional[bool] = False

class SearchEnrichCountsRequest(BaseModel):
    items: List[SearchEnrichCountItem]

class StreamPrefetchRequest(BaseModel):
    video_id: str

class HarmonizeRequest(BaseModel):
    fixes: List[dict]

class BrowseFolderRequest(BaseModel):
    initial_dir: Optional[str] = None

class LibraryScanRequest(BaseModel):
    library_dir: Optional[str] = None

class RestoreCoversRequest(BaseModel):
    album_dir: Optional[str] = None
    library_dir: Optional[str] = None

class SubstituteItem(BaseModel):
    track_number: int
    video_id: str
    title: str
    artist: str
    duration: Optional[str] = None

class SavePendingSubstitutesRequest(BaseModel):
    album_dir: str
    substitutes: dict

class SaveEditorDraftRequest(BaseModel):
    album_dir: str
    draft: dict

class ClearEditorDraftRequest(BaseModel):
    album_dir: str

class DownloadAppUpdateRequest(BaseModel):
    download_url: str
    asset_name: Optional[str] = None
    version: Optional[str] = "latest"

class OpenBrowserRequest(BaseModel):
    url: Optional[str] = None

class InstallAppUpdateRequest(BaseModel):
    installer_path: Optional[str] = None

class ReconstituteRequest(BaseModel):
    album_dir: str
    substitutes: List[SubstituteItem]
    custom_album: Optional[str] = None
    custom_artist: Optional[str] = None
    custom_year: Optional[str] = None
    custom_genre: Optional[str] = None

class CheckMigrationRequest(BaseModel):
    type: str  # "music" or "video"
    new_path: str

class ExecuteMigrationRequest(BaseModel):
    type: str  # "music" or "video"
    source_path: str
    target_path: str

class CreatePlaylistRequest(BaseModel):
    name: str
    description: Optional[str] = ""
    items: Optional[List[dict]] = None
    cover_url: Optional[str] = None
    is_smart: Optional[bool] = False
    smart_type: Optional[str] = None
    smart_criteria: Optional[dict] = None

class SmartPlaylistGenerateRequest(BaseModel):
    name: str
    smart_type: str
    criteria: Optional[dict] = None
    cover_url: Optional[str] = None

class UpdatePlaylistCoverRequest(BaseModel):
    cover_url: str

class RecordPlayRequest(BaseModel):
    path: str
    title: Optional[str] = ""
    artist: Optional[str] = ""
    album: Optional[str] = ""
    genre: Optional[str] = ""
    duration: Optional[float] = 0.0
    type: Optional[str] = "audio"

class UpdatePlaylistRequest(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    items: Optional[List[dict]] = None
    cover_url: Optional[str] = None

class AddPlaylistItemsRequest(BaseModel):
    items: List[dict]

class ReorderPlaylistRequest(BaseModel):
    item_ids: List[str]

class BatchGenreRequest(BaseModel):
    albums: List[str]
    genre: str

class BatchTagsRequest(BaseModel):
    albums: List[str]
    artist: Optional[str] = None
    genre: Optional[str] = None
    year: Optional[str] = None

class DetectYearRequest(BaseModel):
    album: str
    artist: Optional[str] = None

class ApplyCoverRequest(BaseModel):
    album_path: str
    cover_url: Optional[str] = None
    cover_base64: Optional[str] = None
    embed_in_tags: bool = True

class MusicBrainzLookupRequest(BaseModel):
    album: str
    artist: str
    expected_track_count: Optional[int] = None

class MusicBrainzReleaseDetailRequest(BaseModel):
    release_id: str
    album_fallback: Optional[str] = ""
    artist_fallback: Optional[str] = ""

class AddCustomRadioRequest(BaseModel):
    name: str
    url: str
    tags: str = ""
    favicon: str = ""
    country: str = "Personnalisé"

class ToggleFavoriteRadioRequest(BaseModel):
    station: dict

class PlayRadioRequest(BaseModel):
    station: dict

class SetRadioCountriesRequest(BaseModel):
    codes: List[str]

class ExportEstimateRequest(BaseModel):
    items: List[dict] = []
    export_all_library: bool = False
    destination_dir: str = ""
    audio_mode: str = "convert"  # copy | convert
    audio_format: str = "mp3"  # mp3, aac, ogg, flac, opus
    audio_bitrate: str = "320k"
    video_mode: str = "extract_audio"  # copy | extract_audio
    car_safe: bool = True
    playlist_export_modes: Dict[str, Literal["artist_album", "playlist_folder"]] = Field(default_factory=dict)

class ExportStartRequest(BaseModel):
    export_name: str = "Export SoundStash"
    destination_dir: str = ""
    profile: str = "autoradio"  # autoradio | original | custom
    audio_mode: str = "convert"  # copy | convert
    audio_format: str = "mp3"  # mp3, aac, ogg, flac, opus
    audio_bitrate: str = "320k"
    video_mode: str = "extract_audio"  # copy | extract_audio
    folder_structure: str = "flat"  # artist_album_track | artist_album_combined | flat
    copy_cover_art: bool = True
    generate_playlist: bool = True
    car_safe: bool = True
    incremental: bool = True
    normalize_volume: bool = False
    items: List[dict] = []
    export_all_library: bool = False
    playlist_export_modes: Dict[str, Literal["artist_album", "playlist_folder"]] = Field(default_factory=dict)

class ConfirmActionRequest(BaseModel):
    confirm: bool


class ExportOpenFolderRequest(BaseModel):
    folder_path: str


class UsbProfileUpsertRequest(BaseModel):
    id: Optional[str] = None
    name: str
    config: dict = {}


class UsbProfileDiffRequest(BaseModel):
    target_path: Optional[str] = None
    delete_orphans: Optional[bool] = None


class UsbProfileSyncRequest(BaseModel):
    target_path: Optional[str] = None
    delete_orphans: Optional[bool] = None

class LocalMixNextRequest(BaseModel):
    seed_track: Optional[dict] = None
    seed_path: Optional[str] = ""
    profile: str = "balanced"
    count: int = 5
    exclude_ids: List[str] = []
    recent_artists: List[str] = []
    allow_same_album: bool = False
    same_decade_only: bool = False
    artist_window: int = 5
    rng_seed: Optional[int] = None


class DoctorScanRequest(BaseModel):
    low_bitrate_kbps: int = 128
    deep_check: bool = False


class DoctorActionRequest(BaseModel):
    paths: List[str] = []
    mode: str = "quarantine"  # "quarantine" | "delete"


class BackupExportRequest(BaseModel):
    include_loudness_cache: bool = False
    output_path: Optional[str] = None


class CdEjectRequest(BaseModel):
    drive_letter: str


class CdTrackMetaInput(BaseModel):
    number: int
    title: str
    artist: Optional[str] = None


CdRipConflictStrategy = Literal["merge", "replace_disc", "replace_album"]


class CdRipCheckLibraryRequest(BaseModel):
    artist: str = ""
    album: str = ""
    disc_number: Optional[int] = None


class CdRipSasStrategyRequest(BaseModel):
    album_dir: str
    conflict_strategy: CdRipConflictStrategy = "merge"
    replace_target: Optional[dict] = None


class CdRipStartRequest(BaseModel):
    drive_letter: str
    audio_format: str = "aac_256"
    rip_mode: Literal["standard", "paranoid"] = "standard"
    album: Optional[str] = None
    artist: Optional[str] = None
    year: Optional[str] = None
    genre: Optional[str] = None
    disc_number: int = 1
    total_discs: int = 1
    release_mbid: Optional[str] = None
    release_group_mbid: Optional[str] = None
    cover_url: Optional[str] = None
    tracks: Optional[List[CdTrackMetaInput]] = None
    selected_tracks: Optional[List[int]] = None
    eject_when_done: bool = False
    read_speed: Optional[int] = None
    conflict_strategy: CdRipConflictStrategy = "merge"
    replace_target: Optional[dict] = None


CdRipDecisionAction = Literal[
    "retry_paranoid",
    "retry_track",
    "eject_for_clean",
    "resume_after_clean",
    "force_mask",
    "skip_track",
    "abort_keep_done",
    "stop_and_delete",
]


class CdRipDecisionRequest(BaseModel):
    drive_letter: Optional[str] = None
    prompt_id: Optional[str] = None
    action: CdRipDecisionAction
    use_paranoid: bool = False


class CdRipErrorPrompt(BaseModel):
    prompt_id: str
    step: Literal["choose_action", "awaiting_reinsert"]
    track_number: int
    track_title: str
    track_percent: float = 0.0
    reason: Literal["scratched_sectors", "read_timeouts", "drive_stalled", "unrecoverable_track"]
    message: str
    reinsert_error: Optional[str] = None
    decision_error: Optional[str] = None
    eject_status: Optional[Literal["ejected", "failed"]] = None
    current_mode: Literal["standard", "paranoid"] = "standard"
    current_speed: Optional[int] = None
    track_unreadable_sectors: int = 0
    track_repaired_sectors: int = 0
    completed_tracks_count: int = 0
    available_actions: List[CdRipDecisionAction] = Field(default_factory=list)
    attempted_actions: List[str] = Field(default_factory=list)
    unrecoverable: bool = False


class CdDrivePresenceResponse(BaseModel):
    drive: str
    has_disc: bool
    busy: bool


CdRipOutcome = Literal[
    "perfect",
    "corrected",
    "degraded",
    "aborted_kept",
    "aborted_deleted",
]


class CdRipReportSummary(BaseModel):
    status: str = "perfect"
    sectors_clean: int = 0
    sectors_corrected: int = 0
    sectors_unreadable: int = 0
    audio_format: Optional[str] = None
    rip_mode: Optional[str] = None
    tracks_count: int = 0
    perfect_count: int = 0
    warning_tracks: List[dict] = Field(default_factory=list)
    skipped_tracks: List[dict] = Field(default_factory=list)
    unrecoverable_tracks: List[dict] = Field(default_factory=list)
    paranoid_recovered_tracks: List[dict] = Field(default_factory=list)
    kept_partial_album: bool = False
    rip_id: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None
    year: Optional[str] = None
    disc_number: Optional[int] = None
    disc_total: Optional[int] = None
    drive_letter: Optional[str] = None
    finished_at: Optional[str] = None
    tracks_done: Optional[int] = None
    tracks_total: Optional[int] = None
    outcome: Optional[CdRipOutcome] = None
    output_album_dir: Optional[str] = None
    sas_folder_name: Optional[str] = None
    sas_available: Optional[bool] = None
    error: Optional[str] = None


class CdRipSessionHistoryResponse(BaseModel):
    entries: List[CdRipReportSummary] = Field(default_factory=list)
    count: int = 0




