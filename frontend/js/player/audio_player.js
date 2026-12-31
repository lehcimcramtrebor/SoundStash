// =========================================================
// SoundStash - Module Player / AudioPlayer (Noyau)
// État central, identité active (Phase 210), transport, volume, cycle de vie
// Extensions modulaires : audio_fader_and_eq.js, audio_output_devices.js,
//   player_session_and_queue.js, player_navigation_and_data.js,
//   player_views_grids.js, player_view_all.js, player_unified_search.js,
//   player_videos_hub.js, player_now_playing_and_sources.js
// =========================================================

// =========================================================
// MOTEUR AUDIO UNIFIÉ (Lecteur Sanctuarisé & Mini-Dock Flottant)
// =========================================================

const AudioPlayer = {
    audio: null,
    currentAlbum: null,       // { title, artist, year, genre, cover_url, path, is_collection }
    playlist: [],             // Array of { title, artist, path, stream_url, duration, format, track_number }
    currentIndex: -1,
    isPlaying: false,
    isShuffle: false,
    repeatMode: "all",        // "none" | "all" | "one"
    isSeeking: false,
    _seekGuardUntilMs: 0,
    _seekGuardTargetSec: null,
    volume: 0.85,
    isMuted: false,
    isRadioPlaying: false,
    currentRadio: null,

    // État du navigateur de collection
    librarySource: "library", // "library" | "temp"
    currentView: "albums",    // "albums" | "all" | "artists" | "genres" | "now-playing"
    previousView: "albums",
    previousModeWasWorkshop: false,
    libraryAlbums: [],
    allCatalog: null,
    isLoadingCatalog: false,
    isCatalogReady: false,
    allSearchQuery: "",
    searchFilter: "",
    sortMode: "artist-asc",
    sortModeAlbums: "artist-asc",
    sortModeArtists: "name-asc",
    sortModeGenres: "albums-desc",
    sortModeAllCatalog: "artist-asc",
    sortModeAllSearch: "relevance",
    selectedArtistFilter: null,
    selectedGenreFilter: null,
    selectedTypeFilters: new Set(["album", "single", "rip", "playlist"]),
    libraryConfigured: true,
    isLoadingLibrary: false,
    hasLoadedOnce: false,
    activeAlbumPath: null,
    activePlaylist: [],
    isExtractingCovers: false,
    albumInfoCache: new Map(), // albumPath -> cached info JSON (0ms instant playback)

    // Hub Vidéo & Clips musicaux
    videosCatalog: [],
    isLoadingVideos: false,
    videosSearchFilter: "",
    videosSortMode: "recent",

    // Recherche globale unifiée (Option A)
    preSearchView: "albums",
    unifiedSearchQuery: "",
    activeUnifiedSearchChip: "all",
    unifiedSearchResults: null,
    _unifiedSearchDebounceTimer: null,

    // File d'attente prioritaire & Reprise de lecture
    userQueue: [],            // Array of { title, artist, album, year, filepath, stream_url, duration, format, track_number, cover_url, album_path }
    playbackContext: null,    // { album: {...}, playlist: [...], currentIndex: number }
    currentTrackIsFromQueue: false,
    currentQueueTrack: null,
    endOfAlbumBehavior: "stop", // "stop" | "repeat" | "random"
    isQueueDrawerOpen: false,
    queueDrawerOpenedByEdge: false,

    _normTrackPath(p) {
        if (!p) return "";
        return String(p).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
    },

    getEffectiveCurrentTrack() {
        if (this.currentTrackIsFromQueue && this.currentQueueTrack) {
            return this.currentQueueTrack;
        }
        return (this.activePlaylist && this.activePlaylist[this.currentIndex])
            || (this.playlist && this.playlist[this.currentIndex])
            || null;
    },

    getEffectiveActiveAlbumPath() {
        if (this.currentTrackIsFromQueue && this.currentQueueTrack) {
            if (this.currentQueueTrack.album_path) {
                return this.currentQueueTrack.album_path;
            }
            const rawFp = this.currentQueueTrack.filepath || this.currentQueueTrack.path || "";
            if (rawFp) {
                const norm = String(rawFp).replace(/\\/g, "/");
                const lastSlash = norm.lastIndexOf("/");
                if (lastSlash > 0) return rawFp.slice(0, lastSlash);
            }
            return "";
        }
        if (this.activeAlbumPath && (this.activeAlbumPath.startsWith("system:") || this.activeAlbumPath.startsWith("playlist:"))) {
            const eff = this.getEffectiveCurrentTrack();
            return (eff && eff.album_path) ? eff.album_path : this.activeAlbumPath;
        }
        return this.activeAlbumPath || (this.currentAlbum && this.currentAlbum.path) || "";
    },

    isAlbumCurrentlyActive(albumPath) {
        const normAlb = this._normTrackPath(albumPath);
        if (!normAlb) return false;
        const normActiveAlb = this._normTrackPath(this.getEffectiveActiveAlbumPath());
        if (normActiveAlb && normAlb === normActiveAlb) return true;
        const curTrack = this.getEffectiveCurrentTrack();
        const normCurFp = this._normTrackPath(curTrack && (curTrack.filepath || curTrack.path || curTrack.rel_path));
        if (normCurFp && normCurFp.startsWith(normAlb + "/")) return true;
        return false;
    },

    isTrackCurrentlyPlaying({ trackPath = "", albumPath = "", trackIndex = -1, title = "", streamUrl = "", inPlaylistView = false } = {}) {
        const cur = this.getEffectiveCurrentTrack();
        if (!cur) return false;
        const normTrk = this._normTrackPath(trackPath);
        const normCur = this._normTrackPath(cur.filepath || cur.path || cur.rel_path);

        if (this.currentTrackIsFromQueue && this.currentQueueTrack) {
            if (normTrk && normCur) return normTrk === normCur;
            if (streamUrl && cur.stream_url) return streamUrl === cur.stream_url;
            return Boolean(
                albumPath && cur.album_path &&
                this._normTrackPath(albumPath) === this._normTrackPath(cur.album_path) &&
                title && cur.title &&
                title.trim().toLowerCase() === cur.title.trim().toLowerCase()
            );
        }

        if (inPlaylistView) return trackIndex === this.currentIndex;
        if (normTrk && normCur) return normTrk === normCur;
        return Boolean(
            albumPath && this.activeAlbumPath &&
            this._normTrackPath(albumPath) === this._normTrackPath(this.activeAlbumPath) &&
            trackIndex === this.currentIndex
        );
    },

    getActiveTrackScrollKey() {
        if (this.currentTrackIsFromQueue && this.currentQueueTrack) {
            const q = this.currentQueueTrack;
            const norm = this._normTrackPath(q.filepath || q.path || q.rel_path);
            return "queue:" + (norm || q.stream_url || q.title || "");
        }
        return "ctx:" + this._normTrackPath(this.activeAlbumPath) + ":" + String(this.currentIndex);
    },

    formatTrackBadge(trk) {
        if (!trk) return "M4A";
        const fmt = (trk.format || (trk.filepath ? trk.filepath.split('.').pop() : "M4A")).toUpperCase();
        const br = trk.bitrate || trk.bitrate_kbps;
        if (br && typeof br === "number" && br > 0) {
            return `${fmt} • ${br}k`;
        }
        return fmt;
    },

    // Égaliseur Audio Haute Fidélité (10 Bandes & Web Audio API)
    eqAudioCtx: null,
    eqSourceNode: null,
    eqFilters: [],
    eqInitialized: false,
    eqEnabled: true,
    eqCurrentPreset: "flat",
    eqCustomGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    isEqualizerModalOpen: false,
    analyser: null,
    analyserDataArray: null,
    analyserFreqArray: null,

    // Correction Physiologique (Loudness Progressif ISO 226)
    loudnessAmount: 0,
    loudnessPreGainNode: null,
    loudnessBassFilter: null,
    loudnessTrebleFilter: null,
    loudnessLimiterNode: null,

    // Sélection de la sortie son Windows
    audioOutputDeviceId: "default",
    availableAudioOutputDevices: [],
    isAudioOutputFlyoutOpen: false,
    currentAudioOutputTriggerBtn: null,

    // Mémorisation & Reprise transparente de session musicale (v5.0.4)
    _hasPlayedInCurrentRun: false,
    _lastSessionSaveMs: 0,
    _pendingResumeSeekTime: 0,
    _pendingResumeDuration: 0,
    _isRestoringSavedSession: false,
    _showResumeNotificationOnLoad: false,
    _pendingAllCollectionHydration: false,
    _restoredTargetTrackPath: "",
    _restoredTargetTrackId: "",

    init() {
        window.AudioPlayer = this;
        this.audio = document.getElementById("global-audio-engine");
        if (!this.audio) {
            this.audio = new Audio();
            this.audio.id = "global-audio-engine";
            document.body.appendChild(this.audio);
        }
        this.audio.crossOrigin = "anonymous";

        // Restauration de l'état mémorisé
        try {
            const savedVol = localStorage.getItem("ytm_player_volume");
            if (savedVol !== null) this.volume = parseFloat(savedVol);
            const savedSrc = localStorage.getItem("ytm_player_source");
            if (savedSrc) this.librarySource = savedSrc;
            const savedSort = localStorage.getItem("ytm_player_sort") || localStorage.getItem("ytm_player_sort_albums");
            if (savedSort) { this.sortMode = savedSort; this.sortModeAlbums = savedSort; }
            const savedSortArt = localStorage.getItem("ytm_player_sort_artists");
            if (savedSortArt) this.sortModeArtists = savedSortArt;
            const savedSortGen = localStorage.getItem("ytm_player_sort_genres");
            if (savedSortGen) this.sortModeGenres = savedSortGen;
            const savedSortAllCat = localStorage.getItem("ytm_player_sort_all_catalog");
            if (savedSortAllCat) this.sortModeAllCatalog = savedSortAllCat;
            const savedSortAllSearch = localStorage.getItem("ytm_player_sort_all_search");
            if (savedSortAllSearch) this.sortModeAllSearch = savedSortAllSearch;
            const savedEnd = localStorage.getItem("ytm_player_end_behavior");
            if (savedEnd) this.endOfAlbumBehavior = savedEnd;
            const savedRepeat = localStorage.getItem("ytm_player_repeat_mode");
            if (savedRepeat && ["none", "all", "one"].includes(savedRepeat)) {
                this.repeatMode = savedRepeat;
            }

            // Restauration de l'égaliseur audio
            const savedEqEnabled = localStorage.getItem("ytm_eq_enabled");
            if (savedEqEnabled !== null) this.eqEnabled = savedEqEnabled === "true";
            const savedEqPreset = localStorage.getItem("ytm_eq_preset");
            if (savedEqPreset && EQ_PRESETS[savedEqPreset]) this.eqCurrentPreset = savedEqPreset;
            const savedCustom = localStorage.getItem("ytm_eq_custom_gains");
            if (savedCustom) {
                const parsed = JSON.parse(savedCustom);
                if (Array.isArray(parsed) && parsed.length === 10) {
                    this.eqCustomGains = parsed.map(v => typeof v === 'number' ? v : 0);
                }
            }

            // Restauration de la correction physiologique (Loudness)
            const savedLoudness = localStorage.getItem("ytm_loudness");
            if (savedLoudness !== null) {
                const val = parseInt(savedLoudness, 10);
                if (!isNaN(val) && val >= 0 && val <= 100) {
                    this.loudnessAmount = val;
                }
            }
        } catch (e) {}
        this.audio.volume = this.volume;

        window.AudioPlayer = this;
        this.bindEvents();
        this.initAudioOutputDevices();
        this.updateSortSelectForView(this.currentView);
        this.updateAllSortSelect(false);
        this.updateVolumeUI();
        this.updateRepeatUI();
        this.updateQueueBadges();
        this.updateEqualizerUI();
        if (window.UserPlaylists) window.UserPlaylists.updateBadge();
        if (window.LocalMixManager) window.LocalMixManager.init();
        this.restoreSavedPlaybackSession();
        this.onTabActivated();
    },

    _bindAudioElementEvents(a) {
        if (!a || a._soundstashEventsBound) return;
        a._soundstashEventsBound = true;

        a.addEventListener("play", () => {
            if (a !== this.audio) return;
            this._radioReconnectAttempts = 0;
            this.setupAudioContext();
            this.isPlaying = true;
            this._hasPlayedInCurrentRun = true;
            this.updatePlayStateUI();
            this.savePlaybackSession(true);
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState("playing");
            }
        });

        a.addEventListener("playing", () => {
            if (a !== this.audio) return;
            clearOnlinePlayBtnLoading();
            this.isPlaying = true;
            if (typeof this._prefetchNextOnlineTrack === "function") {
                this._prefetchNextOnlineTrack();
            }
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState("playing");
            }
        });

        a.addEventListener("canplay", () => {
            if (a !== this.audio) return;
            clearOnlinePlayBtnLoading();
        });

        a.addEventListener("pause", () => {
            if (a !== this.audio) return;
            this.isPlaying = false;
            this.updatePlayStateUI();
            this.savePlaybackSession(Boolean(this._hasPlayedInCurrentRun));
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState("paused");
            }
        });

        a.addEventListener("ended", () => {
            if (a !== this.audio) return;
            if (this.isRadioPlaying) {
                console.log("[AudioPlayer] Flux radio terminé côté serveur, reprise automatique en direct...");
                if (this.isPlaying) {
                    setTimeout(() => {
                        if (this.isRadioPlaying && this.isPlaying) {
                            this.audio.src = `/api/radio/stream?offset=0&_t=${Date.now()}`;
                            this.audio.load();
                            this.audio.play().catch(e => console.warn("[AudioPlayer] Reprise radio post-ended:", e));
                        }
                    }, 800);
                }
                return;
            }
            if (!this.currentTrackPlayLogged) {
                this.recordCurrentTrackPlay();
            }
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState("paused");
            }
            this.handleTrackEnded();
        });

        a.addEventListener("timeupdate", () => {
            if (a !== this.audio) return;
            if (!this.currentTrackPlayLogged && this.audio && !this.audio.paused && (this.audio.currentTime >= 10 || (this.audio.duration > 0 && this.audio.currentTime / this.audio.duration >= 0.5))) {
                this.recordCurrentTrackPlay();
            }
            if (!this.audio.paused) {
                const nowMs = Date.now();
                if (nowMs - (this._lastSessionSaveMs || 0) >= 2000) {
                    this._lastSessionSaveMs = nowMs;
                    this.savePlaybackSession(true);
                }
                if (window.AudioGapless && typeof window.AudioGapless.maybePreloadNext === "function") {
                    window.AudioGapless.maybePreloadNext(this);
                }
            }
            if (this.isSeeking) return;
            if (this._seekGuardUntilMs) {
                const nowGuard = Date.now();
                if (this._seekGuardTargetSec !== null && Math.abs((this.audio.currentTime || 0) - this._seekGuardTargetSec) <= 1.2) {
                    this._seekGuardUntilMs = 0;
                    this._seekGuardTargetSec = null;
                } else if (nowGuard < this._seekGuardUntilMs) {
                    return;
                } else {
                    this._seekGuardUntilMs = 0;
                    this._seekGuardTargetSec = null;
                }
            }
            if (window.LyricsViewer && typeof window.LyricsViewer.syncTime === "function" && this.audio) {
                window.LyricsViewer.syncTime(this.audio.currentTime);
            }
            if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
                window.MiniPlayerBridge.pushState(false);
            }
            if (window.RemoteBridge && typeof window.RemoteBridge.pushState === "function") {
                window.RemoteBridge.pushState(false);
            }
            this.updateProgressUI();
        });

        a.addEventListener("loadedmetadata", () => {
            if (a !== this.audio) return;
            const wasRestoring = this._isRestoringSavedSession;
            this._isRestoringSavedSession = false;

            if (this._pendingResumeSeekTime && this._pendingResumeSeekTime > 0) {
                const targetTime = this._pendingResumeSeekTime;
                this._pendingResumeSeekTime = 0;
                try {
                    const maxTime = (a.duration && !isNaN(a.duration) && a.duration > 1) ? Math.max(0, a.duration - 0.5) : targetTime;
                    a.currentTime = Math.min(targetTime, maxTime);
                } catch (e) {}
            }
            this._pendingResumeDuration = 0;
            this.updateDurationUI();
            this.updateProgressUI();

            if (wasRestoring && this._showResumeNotificationOnLoad) {
                this._showResumeNotificationOnLoad = false;
                try {
                    const raw = localStorage.getItem("soundstash_saved_playback_session");
                    if (raw) {
                        const parsed = JSON.parse(raw);
                        if (parsed) {
                            parsed.notifiedOnRestore = true;
                            localStorage.setItem("soundstash_saved_playback_session", JSON.stringify(parsed));
                        }
                    }
                } catch (_) {}

                const curTrk = this.currentTrack || (this.playlist && this.playlist[this.currentIndex]);
                if (curTrk && typeof showToast === "function") {
                    const posSec = a.currentTime || 0;
                    const posStr = posSec > 0 ? ` (${this.formatTime(posSec)})` : "";
                    setTimeout(() => {
                        showToast(
                            `Reprise prête : « ${curTrk.title} »${posStr} — Appuyez sur Espace ou cliquez sur ▶ pour reprendre votre écoute`,
                            "info",
                            6000
                        );
                    }, 550);
                }
            }
        });

        a.addEventListener("durationchange", () => {
            if (a !== this.audio) return;
            this._pendingResumeDuration = 0;
            this.updateDurationUI();
            this.updateProgressUI();
            if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
                window.MiniPlayerBridge.pushState(false);
            }
        });

        a.addEventListener("error", (e) => {
            if (a !== this.audio) return;
            clearOnlinePlayBtnLoading();
            if (!a.getAttribute("src") || !a.src || a.src === window.location.href || a.src.endsWith("/") || a.src === "") {
                return;
            }
            if (this._isRestoringSavedSession) {
                console.warn("[PlaybackResume] Fichier audio de la session précédente introuvable, réinitialisation silencieuse.");
                this.clearSavedPlaybackSession();
                this.stopAndHide();
                return;
            }
            if (window.currentModalVideoItem || window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active")) {
                return;
            }
            const errCode = a.error ? a.error.code : "inconnu";
            const errMsg = a.error ? a.error.message : "";
            console.warn(`Erreur lecture audio (Code: ${errCode}, Msg: ${errMsg}, Src: ${a.src}):`, e);
            if (this.isRadioPlaying) {
                this._radioReconnectAttempts = (this._radioReconnectAttempts || 0) + 1;
                if (this._radioReconnectAttempts <= 5) {
                    console.log(`[AudioPlayer] Reprise automatique du flux radio (${this._radioReconnectAttempts}/5)...`);
                    setTimeout(() => {
                        if (this.isRadioPlaying && this.isPlaying) {
                            if (window.RadioManager && this.currentRadio && this._radioReconnectAttempts >= 2) {
                                window.RadioManager.playStation(this.currentRadio);
                            } else {
                                this.audio.src = `/api/radio/stream?offset=0&_t=${Date.now()}`;
                                this.audio.load();
                                this.audio.play().catch(err => console.warn("[AudioPlayer] Reprise échouée:", err));
                            }
                        }
                    }, 1200);
                    return;
                }
                showToast("Flux radio momentanément indisponible ou interrompu.", "warning");
            } else {
                const userErrMsg = "Impossible de lire ce flux audio (format ou réseau non supporté).";
                showToast(userErrMsg, "warning");
                if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.reportPlaybackError === "function") {
                    const effTrk = typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : this.currentTrack;
                    window.RemoteBridge.reportPlaybackError(effTrk, userErrMsg);
                }
            }
            this.isPlaying = false;
            this.updatePlayStateUI();
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState("paused");
            }
        });
    },

    bindEvents() {
        this._bindAudioElementEvents(this.audio);

        window.addEventListener("beforeunload", () => {
            this.savePlaybackSession(Boolean(this._hasPlayedInCurrentRun));
        });
        window.addEventListener("pagehide", () => {
            this.savePlaybackSession(Boolean(this._hasPlayedInCurrentRun));
        });

        // 1. Contrôles Mini-Player Flottant (Persistant global)
        const miniPlayBtn = document.getElementById("mini-player-play-btn");
        const miniPrevBtn = document.getElementById("mini-player-prev-btn");
        const miniNextBtn = document.getElementById("mini-player-next-btn");
        const miniSeekBar = document.getElementById("mini-player-seek-bar");
        const miniVolSlider = document.getElementById("mini-player-volume-slider");
        const miniVolBtn = document.getElementById("mini-player-volume-btn");
        const miniCloseBtn = document.getElementById("mini-player-close-btn");
        const miniOpenTab = document.getElementById("mini-player-open-tab");
        const miniVideoToggleBtn = document.getElementById("mini-player-video-toggle-btn");

        if (miniPlayBtn) {
            miniPlayBtn.addEventListener("click", () => {
                const vPlayer = document.getElementById("video-modal-player");
                if (window.isVideoPlayingInBackground && vPlayer) {
                    const targetVol = (vPlayer.dataset.normalVolume ? parseFloat(vPlayer.dataset.normalVolume) : (vPlayer.volume || 1));
                    if (vPlayer.paused) {
                        AudioFader.fadeIn(vPlayer, targetVol, 500);
                        vPlayer.play().catch(e => console.warn(e));
                    } else {
                        if (AudioFader.enabled) {
                            AudioFader.fadeOut(vPlayer, 400).then((completed) => {
                                if (completed === false) return;
                                vPlayer.pause();
                                vPlayer.volume = targetVol;
                            });
                        } else {
                            vPlayer.pause();
                        }
                    }
                    return;
                }
                this.togglePlayPause();
            });
        }
        if (miniPrevBtn) {
            miniPrevBtn.addEventListener("click", () => {
                if (this.isRadioPlaying && window.RadioManager) {
                    window.RadioManager.seekRelative(-15);
                    return;
                }
                this.playPrev();
            });
        }
        if (miniNextBtn) {
            miniNextBtn.addEventListener("click", () => {
                if (this.isRadioPlaying && window.RadioManager) {
                    window.RadioManager.seekRelative(+15);
                    return;
                }
                this.playNext();
            });
        }

        const miniShuffleBtn = document.getElementById("mini-player-shuffle-btn");
        const miniRepeatBtn = document.getElementById("mini-player-repeat-btn");

        if (miniShuffleBtn) {
            miniShuffleBtn.addEventListener("click", () => this.toggleShuffle());
        }
        if (miniRepeatBtn) {
            miniRepeatBtn.addEventListener("click", () => this.cycleRepeat());
        }
        if (miniSeekBar) {
            const startMiniSeek = () => { this.isSeeking = true; };
            const cancelMiniSeek = () => { this.isSeeking = false; };
            miniSeekBar.addEventListener("pointerdown", startMiniSeek);
            miniSeekBar.addEventListener("mousedown", startMiniSeek);
            miniSeekBar.addEventListener("touchstart", startMiniSeek, { passive: true });
            miniSeekBar.addEventListener("pointercancel", cancelMiniSeek);
            miniSeekBar.addEventListener("input", () => {
                this.isSeeking = true;
                if (this.isRadioPlaying) {
                    const offset = parseFloat(miniSeekBar.value);
                    const tc = document.getElementById("mini-player-time-current");
                    if (tc) {
                        const s = Math.floor(Math.abs(offset));
                        const mins = Math.floor(s / 60);
                        const secs = s % 60;
                        tc.textContent = (offset >= -2) ? "0:00" : `-${mins}:${secs < 10 ? "0" : ""}${secs}`;
                    }
                    return;
                }
                const vPlayer = document.getElementById("video-modal-player");
                if (window.isVideoPlayingInBackground && vPlayer && vPlayer.duration) {
                    const cur = (parseFloat(miniSeekBar.value) / 100) * vPlayer.duration;
                    const tc = document.getElementById("mini-player-time-current");
                    if (tc) tc.textContent = this.formatTime(cur);
                    return;
                }
                const curAudio = this.audio;
                const dur = (curAudio && Number.isFinite(curAudio.duration) && curAudio.duration > 0)
                    ? curAudio.duration
                    : (this._pendingResumeDuration || 0);
                if (dur > 0) {
                    const cur = (parseFloat(miniSeekBar.value) / 100) * dur;
                    const tc = document.getElementById("mini-player-time-current");
                    if (tc) tc.textContent = this.formatTime(cur);
                }
            });
            miniSeekBar.addEventListener("change", () => {
                this.isSeeking = false;
                if (this.isRadioPlaying) {
                    if (window.RadioManager) window.RadioManager.seekOffset(parseFloat(miniSeekBar.value));
                    return;
                }
                const vPlayer = document.getElementById("video-modal-player");
                if (window.isVideoPlayingInBackground && vPlayer && vPlayer.duration) {
                    vPlayer.currentTime = (parseFloat(miniSeekBar.value) / 100) * vPlayer.duration;
                    return;
                }
                const curAudio = this.audio;
                const dur = (curAudio && Number.isFinite(curAudio.duration) && curAudio.duration > 0)
                    ? curAudio.duration
                    : (this._pendingResumeDuration || 0);
                if (curAudio && dur > 0) {
                    const targetSec = Math.max(0, Math.min(dur, (parseFloat(miniSeekBar.value) / 100) * dur));
                    this._seekGuardUntilMs = Date.now() + 800;
                    this._seekGuardTargetSec = targetSec;
                    try {
                        curAudio.currentTime = targetSec;
                    } catch (e) {}
                    const tc = document.getElementById("mini-player-time-current");
                    if (tc) tc.textContent = this.formatTime(targetSec);
                    this._pendingResumeSeekTime = 0;
                    this._hasPlayedInCurrentRun = true;
                    if (window.LyricsViewer && typeof window.LyricsViewer.syncTime === "function") {
                        window.LyricsViewer.syncTime(targetSec, true);
                    }
                    if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
                        window.RemoteBridge.pushState(true);
                    }
                    this.savePlaybackSession(true);
                }
            });
        }

        if (miniVolSlider) {
            miniVolSlider.value = this.volume;
            miniVolSlider.addEventListener("input", () => {
                const val = parseFloat(miniVolSlider.value);
                const vPlayer = document.getElementById("video-modal-player");
                if (window.isVideoPlayingInBackground && vPlayer) {
                    vPlayer.volume = val;
                }
                this.setVolume(val);
            });
        }
        if (miniVolBtn) {
            miniVolBtn.addEventListener("click", () => {
                const vPlayer = document.getElementById("video-modal-player");
                if (window.isVideoPlayingInBackground && vPlayer) {
                    vPlayer.muted = !vPlayer.muted;
                    const vOn = document.getElementById("mini-icon-vol-on");
                    const vOff = document.getElementById("mini-icon-vol-off");
                    if (vOn) vOn.style.display = vPlayer.muted ? "none" : "block";
                    if (vOff) vOff.style.display = vPlayer.muted ? "block" : "none";
                    return;
                }
                this.toggleMute();
            });
        }
        if (miniCloseBtn) {
            miniCloseBtn.addEventListener("click", () => {
                if (window.isVideoPlayingInBackground) {
                    if (window.closeVideoModal) window.closeVideoModal(true);
                    return;
                }
                this.stopAndHide();
            });
        }
        const handleOpenFullPlayer = () => {
            window.goToNowPlaying();
        };
        if (miniOpenTab) miniOpenTab.addEventListener("click", handleOpenFullPlayer);
        if (miniVideoToggleBtn) {
            miniVideoToggleBtn.addEventListener("click", () => {
                if (typeof window.toggleVideoDisplay === "function") {
                    window.toggleVideoDisplay();
                }
            });
        }



        // 3. Sélecteur de Source (Collection vs Dossier Temporaire)
        const srcColBtn = document.getElementById("player-source-col-btn");
        const srcTempBtn = document.getElementById("player-source-temp-btn");
        const srcRefreshBtn = document.getElementById("player-btn-refresh-library");
        if (srcColBtn) srcColBtn.addEventListener("click", () => this.setSource("library"));
        if (srcTempBtn) srcTempBtn.addEventListener("click", () => this.setSource("temp"));
        if (srcRefreshBtn) srcRefreshBtn.addEventListener("click", () => this.refreshLibrary());
        // Suivi continu et indépendant de la position de scroll de l'onglet actif avec protection anti-dépassement
        const _scrollTarget = (typeof window.getAppScrollContainer === "function") ? window.getAppScrollContainer() : window;
        _scrollTarget.addEventListener("scroll", () => {
            if (this._isRestoringScroll) return;
            this.cancelPendingScrolls();
            const maxAllowed = this.getMaxAllowedScroll();
            const currentY = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
            if (currentY > maxAllowed + 1) {
                if (typeof window.setAppScrollY === "function") window.setAppScrollY(maxAllowed, "instant");
                else window.scrollTo({ top: maxAllowed, left: 0, behavior: "instant" });
                const cv = this.currentView;
                if (cv && cv !== "now-playing") {
                    if (!this.savedScrollPositions) this.savedScrollPositions = {};
                    if (cv === "albums" && this.isAlbumDetailOpen) {
                        this.savedScrollPositions["album_detail"] = maxAllowed;
                    } else if (cv === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                        this.savedScrollPositions["playlist_detail"] = maxAllowed;
                    } else {
                        this.savedScrollPositions[cv] = maxAllowed;
                    }
                }
                return;
            }
            const cv = this.currentView;
            if (cv && cv !== "now-playing") {
                if (!this.savedScrollPositions) this.savedScrollPositions = {};
                if (cv === "albums" && this.isAlbumDetailOpen) {
                    this.savedScrollPositions["album_detail"] = currentY;
                } else if (cv === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                    this.savedScrollPositions["playlist_detail"] = currentY;
                } else {
                    this.savedScrollPositions[cv] = currentY;
                }
            }
        }, { passive: true });

        // 4. Sous-Onglets de Vue (Albums, Artistes, Genres, Clips, Concerts, Playlists, Radios, En cours d'écoute)
        document.querySelectorAll(".player-subtab-btn").forEach(btn => {
            btn.addEventListener("click", () => {
                try { btn.blur(); } catch (_) {}
                const v = btn.getAttribute("data-pview");
                if (v === "all" && !this.isCatalogReady) {
                    if (typeof showToast === "function") {
                        showToast("Préparation du catalogue en cours, disponible dans un instant...", "info");
                    }
                    return;
                }
                if (v === "albums" && this.currentView === "albums" && this.isAlbumDetailOpen) {
                    this.closeAlbumDetail(true);
                    return;
                }
                if (v === "playlists" && this.currentView === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                    window.UserPlaylists.closeDetail();
                    return;
                }
                if (v === "now-playing") {
                    if (this.isRadioPlaying && this.currentRadio) {
                        this.setView("now-playing");
                    } else if (typeof window.goToNowPlaying === "function") {
                        window.goToNowPlaying();
                    } else {
                        this.setView("now-playing");
                    }
                    return;
                }
                if (v) this.setView(v);
            });
        });

        // Bouton de retour contextuel unifié et permanent (Détail Album ou Playlist)
        const contextBackBtn = document.getElementById("player-context-back-btn");
        if (contextBackBtn) {
            contextBackBtn.addEventListener("click", () => {
                if (this.currentView === "albums" && this.isAlbumDetailOpen) {
                    this.closeAlbumDetail(true);
                } else if (this.currentView === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                    window.UserPlaylists.closeDetail();
                }
            });
        }

        // Bouton de retour depuis la vue "En cours d'écoute"
        const npBackBtn = document.getElementById("player-now-playing-back-btn");
        if (npBackBtn) {
            npBackBtn.addEventListener("click", () => {
                this.returnToPreviousView();
            });
        }

        // Bouton de retour depuis la vue Détail Album intégrée
        const albDetailBackBtn = document.getElementById("player-album-detail-back-btn");
        if (albDetailBackBtn) {
            albDetailBackBtn.addEventListener("click", () => {
                this.closeAlbumDetail(true);
            });
        }

        // Surveillance dynamique de la hauteur du cadre de commandes pour caler les éléments sticky
        const controlsCard = document.getElementById("player-controls-card");
        if (controlsCard && window.ResizeObserver) {
            try {
                const ro = new ResizeObserver(() => {
                    syncPlayerControlsHeight();
                });
                ro.observe(controlsCard);
            } catch (_) {}
        }
        syncPlayerControlsHeight();
        window.addEventListener("resize", () => {
            this.updateScrollBounds();
            if (typeof syncPlayerControlsHeight === "function") syncPlayerControlsHeight();
        });

        // 5. Barre d'outils (Recherche Unifiée Globale, Tri & Filtres)
        const searchInput = document.getElementById("player-search-input");
        const searchClearBtn = document.getElementById("player-search-clear-btn");
        const sortSelect = document.getElementById("player-sort-select");
        const clearFilterBtn = document.getElementById("player-clear-filter-btn");

        if (searchInput) {
            searchInput.addEventListener("input", () => {
                const q = searchInput.value;
                if (searchClearBtn) searchClearBtn.style.display = q ? "block" : "none";
                clearTimeout(this._unifiedSearchDebounceTimer);
                this._unifiedSearchDebounceTimer = setTimeout(() => {
                    this.setGlobalSearch(q, searchInput);
                }, 120);
            });

            // Raccourcis clavier : Échap vide et ferme la recherche
            searchInput.addEventListener("keydown", (e) => {
                if (e.key === "Escape") {
                    e.preventDefault();
                    this.clearGlobalSearch();
                }
            });
        }

        if (searchClearBtn) {
            searchClearBtn.addEventListener("click", () => {
                this.clearGlobalSearch();
            });
        }

        const unifiedSearchContainer = document.getElementById("unified-search-view");
        if (unifiedSearchContainer) {
            this.bindUnifiedSearchEvents(unifiedSearchContainer);
        }

        // Raccourci global clavier : "/" ou Ctrl+F pour focaliser la recherche
        document.addEventListener("keydown", (e) => {
            const isInput = e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable);
            if (!isInput && (e.key === "/" || ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")))) {
                const sInp = document.getElementById("player-search-input");
                if (sInp && sInp.offsetParent !== null) {
                    e.preventDefault();
                    sInp.focus();
                    sInp.select();
                }
            } else if (e.key === "Escape" && this.currentView === "search") {
                this.clearUnifiedSearch(true);
            }
        });
        if (sortSelect) {
            sortSelect.addEventListener("change", () => {
                const val = sortSelect.value;
                if (this.currentView === "all") {
                    const isSearch = Boolean(this.allSearchQuery && this.allSearchQuery.trim());
                    if (isSearch) {
                        this.sortModeAllSearch = val;
                        try { localStorage.setItem("ytm_player_sort_all_search", val); } catch (e) {}
                    } else {
                        this.sortModeAllCatalog = val;
                        try { localStorage.setItem("ytm_player_sort_all_catalog", val); } catch (e) {}
                    }
                    this.renderAllView(true);
                } else if (this.currentView === "artists") {
                    this.sortModeArtists = val;
                    try { localStorage.setItem("ytm_player_sort_artists", val); } catch (e) {}
                    this.renderCurrentView();
                } else if (this.currentView === "genres") {
                    this.sortModeGenres = val;
                    try { localStorage.setItem("ytm_player_sort_genres", val); } catch (e) {}
                    this.renderCurrentView();
                } else {
                    this.sortModeAlbums = val;
                    this.sortMode = val;
                    try {
                        localStorage.setItem("ytm_player_sort_albums", val);
                        localStorage.setItem("ytm_player_sort", val);
                    } catch (e) {}
                    this.renderCurrentView();
                }
            });
        }
        if (clearFilterBtn) {
            clearFilterBtn.addEventListener("click", () => {
                this.selectedArtistFilter = null;
                this.selectedGenreFilter = null;
                this.renderCurrentView();
            });
        }

        const filterBackBtn = document.getElementById("player-filter-back-btn");
        if (filterBackBtn) {
            filterBackBtn.addEventListener("click", () => {
                this.returnFromFilterToOrigin();
            });
        }

        const filterPlayAllBtn = document.getElementById("player-filter-play-all-btn");
        if (filterPlayAllBtn) {
            filterPlayAllBtn.addEventListener("click", () => {
                this.playFilteredCollection({ shuffle: false });
            });
        }

        const filterShuffleBtn = document.getElementById("player-filter-shuffle-btn");
        if (filterShuffleBtn) {
            filterShuffleBtn.addEventListener("click", () => {
                this.playFilteredCollection({ shuffle: true });
            });
        }

        const backToLibBtn = document.getElementById("player-btn-back-to-library");
        if (backToLibBtn) {
            backToLibBtn.addEventListener("click", () => this.setView("albums"));
        }

        const addAlbumToPlaylistBtn = document.getElementById("player-btn-add-album-to-playlist");
        if (addAlbumToPlaylistBtn) {
            addAlbumToPlaylistBtn.addEventListener("click", () => {
                const disp = (typeof this.getNowPlayingDisplayData === "function") ? this.getNowPlayingDisplayData() : { album: this.currentAlbum, tracks: this.playlist };
                const alb = disp.album;
                const trks = disp.tracks || [];
                if (!alb || !alb.path) {
                    showToast("Aucun album chargé à ajouter.", "warning");
                    return;
                }
                openAddToPlaylistModal({
                    type: "album",
                    title: alb.title,
                    artist: alb.artist,
                    path: alb.path,
                    tracks_count: trks.length,
                    cover_url: alb.cover_url
                });
            });
        }

        // Boutons de Téléchargement Direct depuis le Lecteur (Pour écoutes en ligne / temporaires)
        const downloadOnlineBtn = document.getElementById("player-btn-download-online");
        if (downloadOnlineBtn) {
            downloadOnlineBtn.addEventListener("click", () => {
                this.downloadCurrentOnlineItem(downloadOnlineBtn);
            });
        }

        const downloadHeaderBtn = document.getElementById("player-btn-download-album");
        if (downloadHeaderBtn) {
            downloadHeaderBtn.addEventListener("click", () => {
                this.downloadCurrentOnlineItem(downloadHeaderBtn);
            });
        }

        const miniDownloadBtn = document.getElementById("mini-player-download-btn");
        if (miniDownloadBtn) {
            miniDownloadBtn.addEventListener("click", () => {
                this.downloadCurrentOnlineItem(miniDownloadBtn);
            });
        }

        const miniAddPlaylistBtn = document.getElementById("mini-player-add-playlist-btn");
        if (miniAddPlaylistBtn) {
            miniAddPlaylistBtn.addEventListener("click", () => {
                const trk = this.currentTrack || (this.playlist && this.playlist[this.currentIndex]);
                if (!trk) {
                    showToast("Aucun titre en cours de lecture.", "warning");
                    return;
                }
                if (typeof openAddToPlaylistModal === "function") {
                    openAddToPlaylistModal({
                        type: trk.type === "video" ? "video" : "audio",
                        title: trk.title || "Piste",
                        artist: trk.artist || this.currentAlbum?.artist || "Artiste",
                        duration: trk.duration_seconds || trk.duration || 0,
                        path: trk.path || trk.filepath || "",
                        album_title: this.currentAlbum?.title,
                        cover_url: trk.cover_url || this.currentAlbum?.cover_url
                    });
                }
            });
        }

        // 5-ter. Recherche dynamique, tri et synchronisation dans la vue « Clips »
        const vidSearch = document.getElementById("player-videos-search-input");
        const vidSort = document.getElementById("player-videos-sort-select");
        const vidSyncBtn = document.getElementById("player-videos-sync-btn");

        if (vidSearch) {
            vidSearch.addEventListener("input", () => {
                this.videosSearchFilter = vidSearch.value;
                this.renderVideosGrid();
            });
        }
        if (vidSort) {
            vidSort.addEventListener("change", () => {
                this.videosSortMode = vidSort.value;
                this.renderVideosGrid();
            });
        }
        if (vidSyncBtn) {
            vidSyncBtn.addEventListener("click", () => this.syncAndReloadVideos());
        }

        // 5-quater. Recherche dynamique, tri et synchronisation dans la vue « Concerts »
        const concSearch = document.getElementById("player-concerts-search-input");
        const concSort = document.getElementById("player-concerts-sort-select");
        const concSyncBtn = document.getElementById("player-concerts-sync-btn");

        if (concSearch) {
            concSearch.addEventListener("input", () => {
                this.concertsSearchFilter = concSearch.value;
                this.renderConcertsGrid();
            });
        }
        if (concSort) {
            concSort.addEventListener("change", () => {
                this.concertsSortMode = concSort.value;
                this.renderConcertsGrid();
            });
        }
        if (concSyncBtn) {
            concSyncBtn.addEventListener("click", () => this.syncAndReloadVideos());
        }

        // 5-quinquies. Recherche dynamique, tri et synchronisation dans la vue « Spectacles »
        const specSearch = document.getElementById("player-spectacles-search-input");
        const specSort = document.getElementById("player-spectacles-sort-select");
        const specSyncBtn = document.getElementById("player-spectacles-sync-btn");

        if (specSearch) {
            specSearch.addEventListener("input", () => {
                this.spectaclesSearchFilter = specSearch.value;
                this.renderSpectaclesGrid();
            });
        }
        if (specSort) {
            specSort.addEventListener("change", () => {
                this.spectaclesSortMode = specSort.value;
                this.renderSpectaclesGrid();
            });
        }
        if (specSyncBtn) {
            specSyncBtn.addEventListener("click", () => this.syncAndReloadVideos());
        }

        // 6. Contrôles Onglet Player (Grand Écran / Vue Focus)
        const playerPlayBtn = document.getElementById("player-btn-play-pause");
        const playerPrevBtn = document.getElementById("player-btn-prev");
        const playerNextBtn = document.getElementById("player-btn-next");
        const playerShuffleBtn = document.getElementById("player-btn-shuffle");
        const playerRepeatBtn = document.getElementById("player-btn-repeat");
        const playerSeekSlider = document.getElementById("player-seek-slider");
        const playerVolSlider = document.getElementById("player-volume-slider");
        const playerMuteBtn = document.getElementById("player-btn-mute");

        if (playerPlayBtn) playerPlayBtn.addEventListener("click", () => this.togglePlayPause());
        if (playerPrevBtn) playerPrevBtn.addEventListener("click", () => this.playPrev());
        if (playerNextBtn) playerNextBtn.addEventListener("click", () => this.playNext());
        if (playerShuffleBtn) playerShuffleBtn.addEventListener("click", () => this.toggleShuffle());
        if (playerRepeatBtn) playerRepeatBtn.addEventListener("click", () => this.cycleRepeat());

        const playerCoverWatchBtn = document.getElementById("player-cover-watch-btn");
        if (playerCoverWatchBtn) {
            playerCoverWatchBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (window.isVideoPlayingInBackground && window.reopenVideoModal) {
                    window.reopenVideoModal();
                    return;
                }
                this.playTrackAtIndex(this.currentIndex >= 0 ? this.currentIndex : 0);
            });
        }
        const playerCoverBox = document.getElementById("player-cover-box");
        if (playerCoverBox) {
            playerCoverBox.addEventListener("click", (e) => {
                if (e.target.closest("button")) return;
                const cur = (this.playlist && this.currentIndex >= 0) ? this.playlist[this.currentIndex] : (this.playlist ? this.playlist[0] : null);
                if (cur && (cur.is_video || cur.type === "video" || (this.currentAlbum && this.currentAlbum.is_video))) {
                    if (window.isVideoPlayingInBackground && window.reopenVideoModal) {
                        window.reopenVideoModal();
                        return;
                    }
                    this.playTrackAtIndex(this.currentIndex >= 0 ? this.currentIndex : 0);
                }
            });
        }

        const btnNpPlayAll = document.getElementById("player-now-playing-btn-play-all");
        if (btnNpPlayAll) {
            btnNpPlayAll.addEventListener("click", () => {
                if (typeof this.playDisplayedNowPlayingTrack === "function") {
                    this.playDisplayedNowPlayingTrack(0);
                } else if (this.playlist && this.playlist.length > 0) {
                    this.playTrackAtIndex(0);
                }
            });
        }
        const btnNpNextAll = document.getElementById("player-now-playing-btn-next-all");
        if (btnNpNextAll) {
            btnNpNextAll.addEventListener("click", () => {
                const alb = this.nowPlayingDisplayAlbum || this.currentAlbum;
                if (alb && alb.path) {
                    this.enqueueAlbum(alb.path, true);
                }
            });
        }
        const btnNpQueueAll = document.getElementById("player-now-playing-btn-queue-all");
        if (btnNpQueueAll) {
            btnNpQueueAll.addEventListener("click", () => {
                const alb = this.nowPlayingDisplayAlbum || this.currentAlbum;
                if (alb && alb.path) {
                    this.enqueueAlbum(alb.path, false);
                }
            });
        }

        if (playerSeekSlider) {
            playerSeekSlider.addEventListener("pointerdown", () => { this.isSeeking = true; });
            playerSeekSlider.addEventListener("mousedown", () => { this.isSeeking = true; });
            playerSeekSlider.addEventListener("touchstart", () => { this.isSeeking = true; }, { passive: true });
            playerSeekSlider.addEventListener("pointercancel", () => { this.isSeeking = false; });
            playerSeekSlider.addEventListener("input", () => {
                this.isSeeking = true;
                if (this.isRadioPlaying) {
                    const offset = parseFloat(playerSeekSlider.value);
                    const tc = document.getElementById("player-time-current");
                    if (tc) {
                        const s = Math.floor(Math.abs(offset));
                        const mins = Math.floor(s / 60);
                        const secs = s % 60;
                        tc.textContent = (offset >= -2) ? "0:00" : `-${mins}:${secs < 10 ? "0" : ""}${secs}`;
                    }
                    return;
                }
                const curAudio = this.audio;
                const dur = (curAudio && Number.isFinite(curAudio.duration) && curAudio.duration > 0)
                    ? curAudio.duration
                    : (this._pendingResumeDuration || 0);
                if (dur > 0) {
                    const cur = (parseFloat(playerSeekSlider.value) / 100) * dur;
                    const tc = document.getElementById("player-time-current");
                    if (tc) tc.textContent = this.formatTime(cur);
                }
            });
            playerSeekSlider.addEventListener("change", () => {
                this.isSeeking = false;
                if (this.isRadioPlaying) {
                    if (window.RadioManager) window.RadioManager.seekOffset(parseFloat(playerSeekSlider.value));
                    return;
                }
                const curAudio = this.audio;
                const dur = (curAudio && Number.isFinite(curAudio.duration) && curAudio.duration > 0)
                    ? curAudio.duration
                    : (this._pendingResumeDuration || 0);
                if (curAudio && dur > 0) {
                    const targetSec = Math.max(0, Math.min(dur, (parseFloat(playerSeekSlider.value) / 100) * dur));
                    this._seekGuardUntilMs = Date.now() + 800;
                    this._seekGuardTargetSec = targetSec;
                    try {
                        curAudio.currentTime = targetSec;
                    } catch (e) {}
                    const tc = document.getElementById("player-time-current");
                    if (tc) tc.textContent = this.formatTime(targetSec);
                    this._pendingResumeSeekTime = 0;
                    this._hasPlayedInCurrentRun = true;
                    if (window.LyricsViewer && typeof window.LyricsViewer.syncTime === "function") {
                        window.LyricsViewer.syncTime(targetSec, true);
                    }
                    if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
                        window.RemoteBridge.pushState(true);
                    }
                    this.savePlaybackSession(true);
                }
            });
        }

        if (playerVolSlider) {
            playerVolSlider.value = this.volume;
            playerVolSlider.addEventListener("input", () => {
                this.setVolume(parseFloat(playerVolSlider.value));
            });
        }
        if (playerMuteBtn) playerMuteBtn.addEventListener("click", () => this.toggleMute());

        // 5. Intégration MediaSession API (Contrôles Windows 10/11 & Touches Clavier / Casque)
        if ('mediaSession' in navigator) {
            navigator.mediaSession.setActionHandler('play', () => this.play());
            navigator.mediaSession.setActionHandler('pause', () => this.pause());
            navigator.mediaSession.setActionHandler('previoustrack', () => {
                if (this.isRadioPlaying && window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                    window.RadioManager.seekRelative(-15);
                } else {
                    this.playPrev();
                }
            });
            navigator.mediaSession.setActionHandler('nexttrack', () => {
                if (this.isRadioPlaying && window.RadioManager && typeof window.RadioManager.jumpToLive === "function") {
                    window.RadioManager.jumpToLive();
                } else {
                    this.playNext();
                }
            });
            try {
                navigator.mediaSession.setActionHandler('seekbackward', (details) => {
                    const offset = -(details.seekOffset || 15);
                    if (this.isRadioPlaying && window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                        window.RadioManager.seekRelative(offset);
                    } else if (this.audio) {
                        this.audio.currentTime = Math.max(0, this.audio.currentTime + offset);
                    }
                });
                navigator.mediaSession.setActionHandler('seekforward', (details) => {
                    const offset = (details.seekOffset || 15);
                    if (this.isRadioPlaying && window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                        window.RadioManager.seekRelative(offset);
                    } else if (this.audio) {
                        const maxDur = Number.isFinite(this.audio.duration) ? this.audio.duration : Infinity;
                        this.audio.currentTime = Math.min(maxDur, this.audio.currentTime + offset);
                    }
                });
                navigator.mediaSession.setActionHandler('seekto', (details) => {
                    if (details.seekTime !== undefined && this.audio && Number.isFinite(this.audio.duration)) {
                        this.audio.currentTime = details.seekTime;
                    }
                });
            } catch (e) {}
        }

        // 6. Écouteur des contrôles système Electron (Boutons miniature barre des tâches & Tray)
        if (window.electronAPI && window.electronAPI.onMediaAction) {
            window.electronAPI.onMediaAction((action) => {
                if (this.eqAudioCtx && this.eqAudioCtx.state === "suspended") {
                    this.eqAudioCtx.resume().catch(() => {});
                }
                if (action === 'play-pause') {
                    this.togglePlayPause();
                } else if (action === 'radio-rewind') {
                    if (window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                        window.RadioManager.seekRelative(-15);
                    }
                } else if (action === 'radio-live') {
                    if (window.RadioManager && typeof window.RadioManager.jumpToLive === "function") {
                        window.RadioManager.jumpToLive();
                    }
                } else if (action === 'next') {
                    if (this.isRadioPlaying) {
                        if (window.RadioManager && typeof window.RadioManager.jumpToLive === "function") {
                            window.RadioManager.jumpToLive();
                        }
                    } else {
                        this.playNext();
                    }
                } else if (action === 'prev') {
                    if (this.isRadioPlaying) {
                        if (window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                            window.RadioManager.seekRelative(-15);
                        }
                    } else {
                        this.playPrev();
                    }
                }
            });
        }

        // 7. Contrôles de la File d'Attente (Queue Drawer)
        const btnBarQueue = document.getElementById("mini-player-queue-btn");
        const btnMainQueue = document.getElementById("player-btn-view-queue");
        const btnEdgeQueue = document.getElementById("queue-edge-handle");
        const btnCloseQueue = document.getElementById("queue-drawer-close-btn");
        const backdropQueue = document.getElementById("player-queue-drawer-backdrop");
        const btnClearQueue = document.getElementById("queue-clear-btn");
        const selectEndBehavior = document.getElementById("queue-end-behavior-select");

        if (btnBarQueue) btnBarQueue.addEventListener("click", () => {
            if (typeof isWorkshopDrawerOpen !== "undefined" && isWorkshopDrawerOpen && typeof closeWorkshopDrawer === "function") {
                closeWorkshopDrawer();
            }
            this.toggleQueueDrawer();
        });
        if (btnMainQueue) btnMainQueue.addEventListener("click", () => this.toggleQueueDrawer());
        if (btnEdgeQueue) {
            btnEdgeQueue.addEventListener("click", () => {
                const blockedByOverlay =
                    document.body.classList.contains("settings-modal-open") ||
                    document.body.classList.contains("workshop-drawer-open") ||
                    document.body.classList.contains("video-playback-active") ||
                    Boolean(document.querySelector(".modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active"));
                if (blockedByOverlay) return;
                this.toggleQueueDrawer();
            });
        }
        if (btnCloseQueue) btnCloseQueue.addEventListener("click", () => this.closeQueueDrawer());
        if (backdropQueue) backdropQueue.addEventListener("click", () => this.closeQueueDrawer());
        if (btnClearQueue) btnClearQueue.addEventListener("click", () => this.clearQueue());

        if (selectEndBehavior) {
            selectEndBehavior.value = this.endOfAlbumBehavior;
            selectEndBehavior.addEventListener("change", () => {
                this.endOfAlbumBehavior = selectEndBehavior.value;
                try {
                    localStorage.setItem("ytm_player_end_behavior", this.endOfAlbumBehavior);
                } catch (e) {}
                const label = selectEndBehavior.options[selectEndBehavior.selectedIndex] ? selectEndBehavior.options[selectEndBehavior.selectedIndex].text : selectEndBehavior.value;
                showToast(`Action en fin d'album : ${label}`, "info");
            });
        }

        // 8. Contrôles de l'Égaliseur Audio (10 Bandes & Presets)
        const btnBarEq = document.getElementById("mini-player-eq-btn");
        const btnFocusEq = document.getElementById("player-now-playing-eq-btn");
        const btnCloseEq = document.getElementById("eq-modal-close-btn");
        const btnDoneEq = document.getElementById("eq-btn-done");
        const backdropEq = document.getElementById("player-equalizer-modal");
        const togglePowerEq = document.getElementById("eq-power-toggle");
        const btnResetFlatEq = document.getElementById("eq-btn-reset-flat");
        const presetsListEq = document.getElementById("eq-presets-list");

        if (btnBarEq) btnBarEq.addEventListener("click", () => this.toggleEqualizerModal());
        if (btnFocusEq) btnFocusEq.addEventListener("click", () => this.openEqualizerModal());
        if (btnCloseEq) btnCloseEq.addEventListener("click", () => this.closeEqualizerModal());
        if (btnDoneEq) btnDoneEq.addEventListener("click", () => this.closeEqualizerModal());
        if (backdropEq) {
            backdropEq.addEventListener("click", (e) => {
                if (e.target === backdropEq) this.closeEqualizerModal();
            });
        }
        if (togglePowerEq) {
            togglePowerEq.addEventListener("change", () => this.toggleEqualizerPower());
        }
        if (btnResetFlatEq) {
            btnResetFlatEq.addEventListener("click", () => this.resetEqualizerCustom());
        }
        if (presetsListEq) {
            presetsListEq.addEventListener("click", (e) => {
                const btn = e.target.closest(".eq-preset-btn");
                if (btn) {
                    const preset = btn.getAttribute("data-preset");
                    if (preset) this.setEqualizerPreset(preset);
                }
            });
        }

        // Branchement des 10 faders de fréquences
        for (let i = 0; i < 10; i++) {
            const slider = document.getElementById(`eq-slider-${i}`);
            if (slider) {
                slider.addEventListener("input", () => {
                    this.onFaderInput(i, slider.value);
                });
            }
        }

        // Branchement du curseur de correction physiologique (Loudness)
        const loudnessSlider = document.getElementById("eq-loudness-slider");
        const loudnessResetBtn = document.getElementById("eq-loudness-btn-reset");
        if (loudnessSlider) {
            loudnessSlider.addEventListener("input", () => {
                this.setLoudness(loudnessSlider.value, false);
            });
        }
        if (loudnessResetBtn) {
            loudnessResetBtn.addEventListener("click", () => {
                this.setLoudness(0, true);
            });
        }

        // Configuration de la densité d'affichage de la vue Artistes (3 ou 4 colonnes)
        this.setupArtistsDensity();

        // Démarrage systématique sur l'onglet Albums et état de préparation du catalogue Tout
        this.savedScrollPositions = {
            "albums": 0, "all": 0, "artists": 0, "genres": 0,
            "videos": 0, "concerts": 0, "playlists": 0, "search": 0
        };
        this._visitedTabs = new Set(["albums"]);
        this.currentView = "albums";
        this.setView("albums");
        this.setAllCatalogPreparingState(true);

        // Déclencher le préchargement en arrière-plan dès le boot de l'application
        setTimeout(() => {
            if (!this.isCatalogReady && !this.isLoadingCatalog) {
                this.prefetchAllCatalog();
            }
        }, 200);
    },

    setupArtistsDensity() {
        const btn4 = document.getElementById("btn-density-4");
        const btn3 = document.getElementById("btn-density-3");
        let savedCols = "4";
        try {
            savedCols = localStorage.getItem("ytm_artists_cols") || "4";
        } catch (_) {}

        const applyDensity = (cols) => {
            const grid = document.getElementById("player-artists-grid");
            const genresGrid = document.getElementById("player-genres-grid");
            if (grid) {
                if (cols === "3") {
                    grid.classList.add("cols-3");
                } else {
                    grid.classList.remove("cols-3");
                }
            }
            if (genresGrid) {
                if (cols === "3") {
                    genresGrid.classList.add("cols-3");
                } else {
                    genresGrid.classList.remove("cols-3");
                }
            }
            if (btn4) btn4.classList.toggle("active", cols === "4");
            if (btn3) btn3.classList.toggle("active", cols === "3");
            try {
                localStorage.setItem("ytm_artists_cols", cols);
            } catch (_) {}
        };

        applyDensity(savedCols);

        if (btn4) {
            btn4.addEventListener("click", () => applyDensity("4"));
        }
        if (btn3) {
            btn3.addEventListener("click", () => applyDensity("3"));
        }
        this.updateFloatingBarVisibility();
    },

    onTabActivated() {
        if (!this.hasLoadedOnce) {
            this.currentView = "albums";
            this.setView("albums");
            this.loadLibraryData();
        } else {
            this.renderCurrentView();
        }
        this.updateMiniDockVisibility();
    },

    setSource(source) {
        if (window.isPartyLockActive && source === "temp") {
            if (typeof showToast === "function") {
                showToast("Accès restreint : Seule 'Ma Collection' est accessible en Mode Soirée.", "info");
            }
            return;
        }
        if (source === "library" && !this.libraryConfigured) {
            showToast("Veuillez d'abord configurer votre dossier de collection musicale dans les Paramètres.", "warning");
            return;
        }
        if (this.librarySource === source && this.hasLoadedOnce) return;
        this.librarySource = source;
        this.allCatalog = null;
        this.isCatalogReady = false;
        this.setAllCatalogPreparingState(true);
        try {
            localStorage.setItem("ytm_player_source", source);
        } catch (e) {}
        this.selectedArtistFilter = null;
        this.selectedGenreFilter = null;
        this.setView("albums");
        this.updateSourceButtonsUI();
        this.loadLibraryData();
    },

    updateSourceButtonsUI() {
        const colBtn = document.getElementById("player-source-col-btn");
        const tempBtn = document.getElementById("player-source-temp-btn");
        if (colBtn) colBtn.classList.toggle("active", this.librarySource === "library");
        if (tempBtn) tempBtn.classList.toggle("active", this.librarySource === "temp");
    },


    clearAllFilters() {
        this.selectedArtistFilter = null;
        this.selectedGenreFilter = null;
        this.selectedTypeFilters = new Set(["album", "single", "rip", "playlist"]);
        this.searchFilter = "";
        this.allSearchQuery = "";
        const inp = document.getElementById("player-search-input");
        if (inp) inp.value = "";
        const clr = document.getElementById("player-search-clear-btn");
        if (clr) clr.style.display = "none";
        this.renderCurrentView();
    },

    play() {
        if (!this.audio) return;
        if (this.isRadioPlaying && this.currentRadio) {
            if (this._isRestoringSavedSession || !this._hasPlayedInCurrentRun || !this.audio.src) {
                this._isRestoringSavedSession = false;
                this._hasPlayedInCurrentRun = true;
                if (window.RadioManager && typeof window.RadioManager.playStation === "function") {
                    window.RadioManager.playStation(this.currentRadio, { forceReload: true });
                    return;
                }
            }
            const offset = (window.RadioManager && typeof window.RadioManager.state.currentOffset === "number")
                ? window.RadioManager.state.currentOffset
                : 0;
            const targetUrl = `/api/radio/stream?offset=${encodeURIComponent(offset)}&_t=${Date.now()}`;
            this.audio.src = targetUrl;
            this.audio.load();
            this.audio.volume = this.isMuted ? 0 : (typeof this.volume === "number" ? this.volume : 1);
            this.isPlaying = true;
            this._hasPlayedInCurrentRun = true;
            if (window.RadioManager) window.RadioManager.startStatusPolling();
            this.audio.play().catch(e => console.warn(e));
            this.updatePlayStateUI();
            this.syncSystemMediaState();
            return;
        }
        if (!this.audio.src) {
            if (this.playlist.length > 0 && this.currentIndex >= 0) {
                const resumeSec = this._pendingResumeSeekTime || 0;
                this._pendingResumeSeekTime = 0;
                this.playTrackAtIndex(this.currentIndex, resumeSec);
            }
            return;
        }
        if (this.audio.paused) {
            if (window.closeVideoModal && (window.isVideoPlayingInBackground || (document.getElementById("video-modal-player") && !document.getElementById("video-modal-player").paused))) {
                window.closeVideoModal(true);
            }
            if (this._pendingResumeSeekTime && this._pendingResumeSeekTime > 0 && this.audio.readyState >= 1) {
                const targetTime = this._pendingResumeSeekTime;
                this._pendingResumeSeekTime = 0;
                try {
                    this.audio.currentTime = targetTime;
                } catch (e) {}
            }
            this._hasPlayedInCurrentRun = true;
            AudioFader.fadeIn(this.audio, this.isMuted ? 0 : this.volume, 500);
            this.audio.play().catch(e => console.warn(e));
        }
    },

    async pause() {
        if (window.AudioGapless) window.AudioGapless.cancel("pause");
        if (this.audio && !this.audio.paused) {
            if (AudioFader.enabled) {
                const completed = await AudioFader.fadeOut(this.audio, 400);
                if (completed === false) return;
            }
            this.audio.pause();
            this.audio.volume = this.isMuted ? 0 : this.volume;
        }
    },

    togglePlayPause() {
        const curTrk = (this.playlist && this.currentIndex >= 0) ? this.playlist[this.currentIndex] : null;
        const isVideo = curTrk && (curTrk.type === "video" || curTrk.is_video || (curTrk.filepath && /\.(mp4|mkv|webm)$/i.test(curTrk.filepath)) || (curTrk.path && /\.(mp4|mkv|webm)$/i.test(curTrk.path)));
        if (isVideo) {
            const vPlayer = document.getElementById("video-modal-player");
            const isModalActive = document.getElementById("video-modal-backdrop")?.classList.contains("active");
            if (vPlayer && (isModalActive || window.isVideoPlayingInBackground)) {
                if (vPlayer.paused) {
                    vPlayer.play().catch(e => console.warn(e));
                    this.isPlaying = true;
                } else {
                    vPlayer.pause();
                    this.isPlaying = false;
                }
                this.updatePlayStateUI();
                return;
            }
            this.playTrackAtIndex(this.currentIndex);
            return;
        }

        // CAS RADIO WEB : Contrôle prioritaire Play/Pause du flux radio
        if (this.isRadioPlaying && this.currentRadio) {
            if (this._isRestoringSavedSession || !this._hasPlayedInCurrentRun || !this.audio.src) {
                this._isRestoringSavedSession = false;
                this._hasPlayedInCurrentRun = true;
                if (window.RadioManager && typeof window.RadioManager.playStation === "function") {
                    window.RadioManager.playStation(this.currentRadio, { forceReload: true });
                    return;
                }
            }
            if (!this.isPlaying || this.audio.paused) {
                this.play();
            } else {
                this.pause();
            }
            return;
        }

        if (!this.audio.src) {
            if (this.playlist.length > 0 && this.currentIndex >= 0) {
                this.playTrackAtIndex(this.currentIndex);
            } else if ((this.libraryAlbums && this.libraryAlbums.length > 0) || (this.allCatalog && this.allCatalog.albums && this.allCatalog.albums.length > 0)) {
                this.playEntireCollection({ shuffle: false });
            }
            return;
        }
        if (this.audio.paused) {
            this.play();
        } else {
            this.pause();
        }
    },

    playNext() {
        if (this.isRadioPlaying && window.RadioManager) {
            window.RadioManager.jumpToLive();
            return;
        }
        // Niveau 1 : File prioritaire manuelle (Morceaux ajoutés via « Lire ensuite » ou « En file »)
        const originList = (this.playbackContext && Array.isArray(this.playbackContext.playlist) && this.playbackContext.playlist.length > 0)
            ? this.playbackContext.playlist
            : ((this.activePlaylist && this.activePlaylist.length > 0) ? this.activePlaylist : this.playlist);
        const originIdx = (this.playbackContext && typeof this.playbackContext.currentIndex === "number")
            ? this.playbackContext.currentIndex
            : this.currentIndex;
        const hasMoreOriginTracks = Boolean(!this._localMixSingleSeed && !this.isShuffle && originList && originIdx >= 0 && originIdx + 1 < originList.length);
        if (this.userQueue && this.userQueue.length > 0 && (!this.userQueue[0].autoMix || !hasMoreOriginTracks)) {
            // Mémoriser l'album d'origine pour y revenir ensuite exactement où l'on s'est arrêté
            if (!this.playbackContext && this.currentAlbum && this.playlist && this.currentIndex >= 0) {
                this.playbackContext = {
                    album: this.currentAlbum,
                    playlist: this.playlist.slice(),
                    currentIndex: this.currentIndex
                };
            }
            const nextTrack = this.userQueue.shift();
            this.updateQueueBadges();
            this.playQueueTrack(nextTrack);
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
            if (window.LocalMixManager) window.LocalMixManager.onPlaybackAdvanced();
            return;
        }

        // Niveau 2 : Retour ou continuation dans le contexte de l'album d'origine
        if (this.currentTrackIsFromQueue) {
            this.currentTrackIsFromQueue = false;
            this.currentQueueTrack = null;
            if (this.playbackContext && this.playbackContext.album) {
                this.currentAlbum = this.playbackContext.album;
                this.playlist = this.playbackContext.playlist;
                const nextIdx = this.playbackContext.currentIndex + 1;
                if (nextIdx < this.playlist.length) {
                    this.playbackContext.currentIndex = nextIdx;
                    this.renderPlayerTab();
                    this.playTrackAtIndex(nextIdx);
                    if (this.isQueueDrawerOpen) this.renderQueueDrawer();
                    return;
                } else {
                    this.handleEndOfAlbum();
                    if (this.isQueueDrawerOpen) this.renderQueueDrawer();
                    return;
                }
            }
        }

        // Lecture séquentielle ou aléatoire
        const list = (this.activePlaylist && this.activePlaylist.length > 0) ? this.activePlaylist : this.playlist;
        if (!list || list.length === 0) return;

        if (this.isShuffle) {
            // Si la répétition d'album est active (repeatMode === 'all') et qu'on lit un album individuel hors collection
            const isSingleAlbumRestricted = (this.repeatMode === "all" && this.currentAlbum && this.currentAlbum.path && !this.currentAlbum.path.startsWith("playlist:") && this.currentAlbum.path !== "system:all-collection" && this.playlist && this.playlist.length > 0);
            if (isSingleAlbumRestricted) {
                // Aléatoire confiné aux pistes de l'album en cours
                let nextIdx = Math.floor(Math.random() * list.length);
                if (list.length > 1 && nextIdx === this.currentIndex) {
                    nextIdx = (nextIdx + 1) % list.length;
                }
                if (this.playbackContext) this.playbackContext.currentIndex = nextIdx;
                this.playTrackAtIndex(nextIdx);
                if (this.isQueueDrawerOpen) this.renderQueueDrawer();
                return;
            }

            // Aléatoire standard (sur la liste active / toute la collection)
            let nextIdx = Math.floor(Math.random() * list.length);
            if (list.length > 1 && nextIdx === this.currentIndex) {
                nextIdx = (nextIdx + 1) % list.length;
            }
            if (this.playbackContext) this.playbackContext.currentIndex = nextIdx;
            this.playTrackAtIndex(nextIdx);
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState();
            }
            return;
        }

        // Lecture séquentielle stricte : piste suivante dans la liste
        let nextIdx = this.currentIndex + 1;
        if (nextIdx < list.length) {
            if (this.playbackContext) this.playbackContext.currentIndex = nextIdx;
            this.playTrackAtIndex(nextIdx);
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
        } else {
            this.handleEndOfAlbum();
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
        }
    },

    playPrev() {
        if (window.AudioGapless) window.AudioGapless.cancel("prev");
        if (this.isRadioPlaying && window.RadioManager) {
            window.RadioManager.seekRelative(-15);
            return;
        }
        const vPlayer = document.getElementById("video-modal-player");
        if (vPlayer && (window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active"))) {
            if (vPlayer.currentTime > 3) {
                vPlayer.currentTime = 0;
                return;
            }
        } else if (this.audio && this.audio.currentTime > 3) {
            this.audio.currentTime = 0;
            return;
        }
        if (this.currentTrackIsFromQueue) {
            if (this.audio) this.audio.currentTime = 0;
            return;
        }
        const list = (this.activePlaylist && this.activePlaylist.length > 0) ? this.activePlaylist : this.playlist;
        if (!list || list.length === 0) return;
        let prevIdx = this.currentIndex - 1;
        if (prevIdx < 0) {
            prevIdx = (this.repeatMode === "all" || this.endOfAlbumBehavior === "repeat") ? list.length - 1 : 0;
        }
        if (this.playbackContext) this.playbackContext.currentIndex = prevIdx;
        this.playTrackAtIndex(prevIdx);
        if (this.isQueueDrawerOpen) this.renderQueueDrawer();
    },

    handleTrackEnded() {
        if (this.repeatMode === "one") {
            if (window.AudioGapless) window.AudioGapless.cancel("repeat_one");
            this.audio.currentTime = 0;
            AudioFader.fadeIn(this.audio, this.isMuted ? 0 : this.volume, 500);
            this.audio.play().catch(e => console.warn(e));
            return;
        }
        if (window.AudioGapless && window.AudioGapless.tryConsumeTransition(this)) {
            return;
        }
        this.playNext();
    },

    handleEndOfAlbum() {
        if (window.AudioGapless) window.AudioGapless.cancel("end_of_album");
        if (window.SleepTimer && window.SleepTimer.onAlbumEnded()) {
            return;
        }

        if (this.repeatMode === "all" || this.endOfAlbumBehavior === "repeat") {
            const list = (this.activePlaylist && this.activePlaylist.length > 0) ? this.activePlaylist : this.playlist;
            if (this.currentAlbum && this.currentAlbum.path === "system:all-collection" && list && list.length > 0) {
                if (this.playbackContext) this.playbackContext.currentIndex = 0;
                this.playTrackAtIndex(0);
                showToast("Répétition de la collection", "info");
                return;
            }
            if (this.playbackContext) this.playbackContext.currentIndex = 0;
            this.playTrackAtIndex(0);
            showToast("Répétition de l'album", "info");
            return;
        }

        if (this.endOfAlbumBehavior === "random") {
            if (this.libraryAlbums && this.libraryAlbums.length > 0) {
                const currentPath = this.currentAlbum ? this.currentAlbum.path : "";
                let candidates = this.libraryAlbums.filter(a => a.path !== currentPath);
                if (candidates.length === 0) candidates = this.libraryAlbums.slice();
                const randomAlb = candidates[Math.floor(Math.random() * candidates.length)];
                showToast(`Enchaînement : Lecture de « ${randomAlb.title} » (${randomAlb.artist})`, "info");
                this.loadAlbum(randomAlb.path, { autoPlay: true, isCollection: (this.librarySource === "library"), switchView: false, _bypassMixConfirm: true });
                return;
            }
        }

        // Enchaînement séquentiel continu dans l'onglet Tout (Catalogue Intégral)
        const isFromAll = (this.currentView === "all" || (this.playbackOrigin && this.playbackOrigin.view === "all") || (this.playbackOrigin && this.playbackOrigin.type === "all"));
        if (isFromAll && !this.isShuffle && this.currentAlbum && this.currentAlbum.path) {
            const catalogAlbums = (this._currentCatalogAlbums && this._currentCatalogAlbums.length > 0)
                ? this._currentCatalogAlbums
                : ((this.allCatalog && Array.isArray(this.allCatalog.albums)) ? this.allCatalog.albums : null);
            if (catalogAlbums && catalogAlbums.length > 0) {
                const curNorm = (this.currentAlbum.path || "").replace(/\\/g, "/").toLowerCase();
                const curIdx = catalogAlbums.findIndex(a => (a.path || "").replace(/\\/g, "/").toLowerCase() === curNorm);
                if (curIdx >= 0 && curIdx + 1 < catalogAlbums.length) {
                    const nextAlb = catalogAlbums[curIdx + 1];
                    showToast(`▶ Album suivant : « ${nextAlb.title || "Album"} » (${nextAlb.artist || "Artiste"})`, "info", 3000);
                    this.loadAlbum(nextAlb.path, { autoPlay: true, startTrackIndex: 0, isCollection: (this.librarySource === "library"), switchView: false, _bypassMixConfirm: true });
                    return;
                }
            }
        }

        // Par défaut : arrêt propre
        if (window.closeVideoModal) {
            window.closeVideoModal(true);
        }
        if (this.audio && !this.audio.paused && AudioFader.enabled) {
            AudioFader.fadeOut(this.audio, 400).then((completed) => {
                if (completed === false) return;
                this.audio.pause();
                this.isPlaying = false;
                this.updatePlayStateUI();
            });
        } else {
            this.audio.pause();
            this.isPlaying = false;
            this.updatePlayStateUI();
        }
        showToast("Fin de l'album.", "info");
    },

    _isLocalMixControlsLocked() {
        return Boolean(
            window.LocalMixManager &&
            typeof window.LocalMixManager.isControlsLocked === "function" &&
            window.LocalMixManager.isControlsLocked()
        );
    },

    updateShuffleUI() {
        const mixLocked = this._isLocalMixControlsLocked();
        const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
        const lockedTitle = tk ? tk("localMix.control.shuffleLocked") : "Lecture aléatoire gérée par le Mix local";
        const normalTitle = `Lecture aléatoire (${this.isShuffle ? "Activée" : "Désactivée"})`;
        const titleText = mixLocked ? lockedTitle : normalTitle;

        const updateBtn = (btnId) => {
            const btn = document.getElementById(btnId);
            if (!btn) return;
            btn.disabled = mixLocked;
            btn.setAttribute("aria-disabled", String(mixLocked));
            btn.classList.toggle("is-disabled-by-mix", mixLocked);
            btn.classList.toggle("active", !mixLocked && Boolean(this.isShuffle));
            btn.title = titleText;
            btn.setAttribute("aria-label", titleText);
        };

        updateBtn("player-btn-shuffle");
        updateBtn("mini-player-shuffle-btn");
        updateBtn("ambient-shuffle-btn");
    },

    async toggleShuffle() {
        if (this._isLocalMixControlsLocked()) {
            return;
        }
        this.isShuffle = !this.isShuffle;
        this.updateShuffleUI();
        this.savePlaybackSession(Boolean(this._hasPlayedInCurrentRun));

        if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
            this.renderQueueDrawer();
        }

        showToast(this.isShuffle ? "Lecture aléatoire activée" : "Lecture séquentielle activée", "info");
    },

    async cycleRepeat() {
        const mixLocked = this._isLocalMixControlsLocked();
        if (mixLocked) {
            this.repeatMode = (this.repeatMode === "one") ? "none" : "one";
        } else if (this.repeatMode === "all") {
            this.repeatMode = "one";
        } else if (this.repeatMode === "one") {
            this.repeatMode = "none";
        } else {
            this.repeatMode = "all";
        }
        try {
            localStorage.setItem("ytm_player_repeat_mode", this.repeatMode);
        } catch (e) {}
        this.updateRepeatUI();
        if (window.LocalMixManager) window.LocalMixManager.syncUI();
        this.savePlaybackSession(Boolean(this._hasPlayedInCurrentRun));

        const isFromAll = (this.currentView === "all" || (this.playbackOrigin && this.playbackOrigin.view === "all") || (this.currentAlbum && (this.currentAlbum.path === "system:all-collection" || this.currentAlbum.path === "system:search-results")));

        const msg = this.repeatMode === "all"
            ? (isFromAll ? "Répéter toute la collection" : "Répéter tout l'album")
            : (this.repeatMode === "one" ? "Répéter la piste actuelle" : "Répétition désactivée");
        showToast(msg, "info");
    },

    updateRepeatUI() {
        const mixLocked = this._isLocalMixControlsLocked();
        const isOne = this.repeatMode === "one";
        const isActive = this.repeatMode !== "none";
        const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
        const isFromAll = (this.currentView === "all" || (this.playbackOrigin && this.playbackOrigin.view === "all") || (this.currentAlbum && (this.currentAlbum.path === "system:all-collection" || this.currentAlbum.path === "system:search-results")));
        const label = this.repeatMode === "all" ? (isFromAll ? "Toute la collection" : "Tout l'album") : (this.repeatMode === "one" ? "Répéter la piste" : "Désactivée");
        const titleText = mixLocked
            ? (isOne
                ? (tk ? tk("localMix.control.repeatOneActiveTitle") : "Répéter la piste actuelle (Mix local en pause sur ce titre)")
                : (tk ? tk("localMix.control.repeatLimitedTitle") : "Répétition limitée à la piste actuelle pendant le Mix local"))
            : `Mode répétition (${label})`;

        // Repeat All (two looping arrows)
        const pathAll = "M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z";
        // Repeat One (two looping arrows with numeral '1' centered in the loop)
        const pathOne = "M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z";
        const currentPath = isOne ? pathOne : pathAll;

        const updateBtn = (btnId, size) => {
            const btn = document.getElementById(btnId);
            if (!btn) return;
            btn.classList.toggle("active", isActive);
            btn.title = titleText;
            btn.setAttribute("aria-label", titleText);
            btn.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor"><path d="${currentPath}"/></svg>`;
        };

        updateBtn("mini-player-repeat-btn", 16);
        updateBtn("ambient-repeat-btn", 18);
        updateBtn("player-btn-repeat", 18);
    },

    setVolume(val) {
        this.volume = Math.max(0, Math.min(1, val));
        this.isMuted = this.volume === 0;
        this.audio.muted = this.isMuted;
        this.audio.dataset.normalVolume = this.volume.toString();
        const activeFade = AudioFader.activeFades.get(this.audio);
        if (activeFade) {
            activeFade.targetVolume = this.volume;
        } else {
            this.audio.volume = this.volume;
        }
        try {
            localStorage.setItem("ytm_player_volume", this.volume.toString());
        } catch (e) {}
        this.updateVolumeUI();
    },

    toggleMute() {
        this.isMuted = !this.isMuted;
        this.audio.muted = this.isMuted;
        this.updateVolumeUI();
    },

    updateVolumeUI() {
        const miniVolSlider = document.getElementById("mini-player-volume-slider");
        const playerVolSlider = document.getElementById("player-volume-slider");
        const playerPercent = document.getElementById("player-volume-percent");
        const miniVolOn = document.getElementById("mini-icon-vol-on");
        const miniVolOff = document.getElementById("mini-icon-vol-off");
        const playerVolOn = document.getElementById("player-icon-vol-on");
        const playerVolOff = document.getElementById("player-icon-vol-off");

        const ambientVolSlider = document.getElementById("ambient-volume-slider");
        const ambientVolOn = document.getElementById("ambient-icon-vol-on");
        const ambientVolOff = document.getElementById("ambient-icon-vol-off");

        const displayVol = this.isMuted ? 0 : this.volume;
        if (miniVolSlider) miniVolSlider.value = displayVol;
        if (playerVolSlider) playerVolSlider.value = displayVol;
        if (playerPercent) playerPercent.textContent = `${Math.round(displayVol * 100)}%`;

        if (ambientVolSlider) ambientVolSlider.value = displayVol;

        const isSilent = displayVol === 0 || this.isMuted;
        if (miniVolOn) miniVolOn.style.display = isSilent ? "none" : "block";
        if (miniVolOff) miniVolOff.style.display = isSilent ? "block" : "none";
        if (playerVolOn) playerVolOn.style.display = isSilent ? "none" : "block";
        if (playerVolOff) playerVolOff.style.display = isSilent ? "block" : "none";

        if (ambientVolOn) ambientVolOn.style.display = isSilent ? "none" : "block";
        if (ambientVolOff) ambientVolOff.style.display = isSilent ? "block" : "none";
    },

    updatePlayStateUI() {
        const miniPlayIcon = document.getElementById("mini-player-icon-play");
        const miniPauseIcon = document.getElementById("mini-player-icon-pause");
        const playerPlayIcon = document.getElementById("player-icon-play");
        const playerPauseIcon = document.getElementById("player-icon-pause");
        const tabEq = document.getElementById("player-tab-eq");
        const headerPlayerSwitch = document.getElementById("player-mode-switch-group");
        const headerPlayerEq = document.getElementById("header-player-eq");
        const headerPlayerBtn = document.getElementById("btn-header-goto-player");
        const nowPlayingSubtab = document.getElementById("player-subtab-now-playing");
        const nowPlayingIcon = document.getElementById("player-subtab-now-playing-icon");

        const vPlayer = document.getElementById("video-modal-player");
        const isVideoPlaying = Boolean(
            (vPlayer && !vPlayer.paused) || 
            (window.isVideoPlayingInBackground && vPlayer && !vPlayer.paused)
        );
        const isPlaybackActive = Boolean(this.isPlaying || isVideoPlaying);

        if (miniPlayIcon) miniPlayIcon.style.display = this.isPlaying ? "none" : "block";
        if (miniPauseIcon) miniPauseIcon.style.display = this.isPlaying ? "block" : "none";
        if (playerPlayIcon) playerPlayIcon.style.display = this.isPlaying ? "none" : "block";
        if (playerPauseIcon) playerPauseIcon.style.display = this.isPlaying ? "block" : "none";

        if (tabEq) tabEq.style.display = isPlaybackActive ? "inline-flex" : "none";
        if (nowPlayingSubtab) nowPlayingSubtab.classList.toggle("is-playing", isPlaybackActive);
        if (nowPlayingIcon) {
            if (typeof window.getUiIconSvg === "function") {
                nowPlayingIcon.innerHTML = window.getUiIconSvg(isVideoPlaying ? "clips" : "nowPlaying", 15);
            } else {
                nowPlayingIcon.innerHTML = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg(isVideoPlaying ? "clips" : "nowPlaying", 14) : "";
            }
        }
        if (headerPlayerEq) headerPlayerEq.style.display = this.isPlaying ? "inline-flex" : "none";
        if (headerPlayerBtn) headerPlayerBtn.classList.toggle("is-playing", this.isPlaying);
        if (headerPlayerSwitch) headerPlayerSwitch.classList.toggle("is-playing", this.isPlaying);
        if (typeof updateHeaderNowPlayingButton === "function") updateHeaderNowPlayingButton();

        // Mettre à jour les barres d'égaliseur de la piste active dans la tracklist si cet album est affiché
        const dispData = (typeof this.getNowPlayingDisplayData === "function") ? this.getNowPlayingDisplayData() : { album: this.currentAlbum, tracks: this.playlist };
        const dispAlbum = dispData.album;
        const dispTracks = dispData.tracks || [];
        document.querySelectorAll("#player-tracklist-container .player-track-item").forEach((el, idx) => {
            const trkObj = dispTracks[idx];
            const isCur = this.isTrackCurrentlyPlaying({
                trackPath: el.getAttribute("data-track-path") || (trkObj ? (trkObj.filepath || trkObj.path || "") : ""),
                albumPath: (dispAlbum && dispAlbum.path) || "",
                trackIndex: idx,
                title: (trkObj && trkObj.title) || "",
                streamUrl: (trkObj && trkObj.stream_url) || ""
            });
            el.classList.toggle("active", isCur);
            const eq = el.querySelector(".player-equalizer-bars");
            if (eq) eq.style.display = (isCur && this.isPlaying) ? "inline-flex" : "none";
        });

        // Mettre à jour la vue « Tout » si active (ciblage ciblé O(1) au lieu de balayer 4500 éléments)
        if (this.currentView === "all") {
            this.updateActiveTrackInAllContainer();
        }

        // Mettre à jour la vue de détail album si active dans l'onglet albums
        if (this.isAlbumDetailOpen && this.detailAlbumPath) {
            const detailBlock = document.querySelector("#player-album-detail-block .player-all-album-block");
            if (detailBlock) {
                const detailAlbPath = detailBlock.getAttribute("data-alb-path") || this.detailAlbumPath || "";
                const isBlockActive = this.isAlbumCurrentlyActive(detailAlbPath);
                detailBlock.classList.toggle("is-active-album", isBlockActive);
                detailBlock.querySelectorAll(".player-track-item").forEach(el => {
                    const trkIdx = parseInt(el.getAttribute("data-trk-idx"), 10);
                    const tTitleEl = el.querySelector(".player-track-item-title");
                    const isCur = this.isTrackCurrentlyPlaying({
                        trackPath: el.getAttribute("data-track-path") || "",
                        albumPath: detailAlbPath,
                        trackIndex: trkIdx,
                        title: tTitleEl ? tTitleEl.textContent : ""
                    });
                    el.classList.toggle("active", isCur);
                    const eq = el.querySelector(".player-equalizer-bars");
                    if (eq) eq.style.display = (isCur && this.isPlaying) ? "inline-flex" : "none";
                });
            }
        }

        // Mettre à jour la vue de détail playlist si active dans l'onglet playlists
        const plDetailBody = document.getElementById("playlist-tracks-body");
        if (plDetailBody && (this.isUserPlaylistActive || (this.currentAlbum && (this.currentAlbum.is_playlist || this.currentAlbum.is_collection)))) {
            plDetailBody.querySelectorAll("tr[data-trk-idx]").forEach(row => {
                const trkIdx = parseInt(row.getAttribute("data-trk-idx"), 10);
                const isCur = this.isTrackCurrentlyPlaying({
                    trackPath: row.getAttribute("data-track-path") || "",
                    trackIndex: trkIdx,
                    inPlaylistView: true
                });
                row.classList.toggle("active-track-row", isCur);
                const numCell = row.cells[0];
                if (numCell) {
                    if (isCur && this.isPlaying) {
                        numCell.innerHTML = '<span class="player-equalizer-bars" style="display:inline-flex; vertical-align:middle;"><span class="player-equalizer-bar"></span><span class="player-equalizer-bar"></span><span class="player-equalizer-bar"></span></span>';
                    } else {
                        numCell.textContent = String(trkIdx + 1);
                    }
                }
            });
        }

        // Synchronisation de la pochette dynamique dans le volet sticky de la playlist
        if (window.UserPlaylists && typeof window.UserPlaylists.syncHeroCoverFromPlayer === "function") {
            window.UserPlaylists.syncHeroCoverFromPlayer();
        }
        if (window.LocalMixManager && window.LocalMixManager._initialized) {
            window.LocalMixManager.syncUI();
        }

        // ── Auto-scroll intelligent vers la piste active quelle que soit la vue active ──────
        // (Appelé impérativement APRÈS la mise à jour des classes .active sur le DOM pour cibler instantanément le bon élément)
        if (this.currentView === "now-playing" || (this.currentView === "albums" && this.isAlbumDetailOpen) || this.currentView === "playlists" || this.currentView === "all") {
            const trackChanged = (this._lastScrolledTrackKey !== this.getActiveTrackScrollKey());
            this.scrollToActiveTrack(trackChanged);
        }

        const queueEq = document.querySelector("#queue-current-card .player-equalizer-bars");
        if (queueEq) queueEq.style.display = this.isPlaying ? "inline-flex" : "none";

        // 7. Mode Ambiance : synchroniser les boutons d'accès rapide et les contrôles ambiance
        const btnHeaderAmbient = document.getElementById("btn-ambient-mode");
        const btnMiniAmbient = document.getElementById("mini-player-ambient-btn");
        const btnFocusAmbient = document.getElementById("player-now-playing-ambient-btn");
        const ambientPlayIcon = document.getElementById("ambient-icon-play");
        const ambientPauseIcon = document.getElementById("ambient-icon-pause");

        // RÈGLE STRICTE : Accessible si lecture réelle en cours (Album ou Radio Web, PAS pour les previews)
        const canShowAmbient = Boolean(this.isPlaying && (this.currentAlbum || (this.isRadioPlaying && this.currentRadio)));
        if (btnHeaderAmbient) btnHeaderAmbient.style.display = canShowAmbient ? "inline-flex" : "none";
        if (btnMiniAmbient) btnMiniAmbient.style.display = canShowAmbient ? "inline-flex" : "none";
        if (btnFocusAmbient) btnFocusAmbient.style.display = canShowAmbient ? "inline-flex" : "none";

        if (ambientPlayIcon) ambientPlayIcon.style.display = this.isPlaying ? "none" : "block";
        if (ambientPauseIcon) ambientPauseIcon.style.display = this.isPlaying ? "block" : "none";

        if (!this.currentAlbum && !(this.isRadioPlaying && this.currentRadio) && window.AmbientVisualizer && window.AmbientVisualizer.isActive) {
            window.AmbientVisualizer.exit();
        }

        this.syncSystemMediaState();
        if (typeof window.updateVideoToggleButtons === "function") {
            window.updateVideoToggleButtons();
        }
        if (typeof window.updateScreenWakeLock === "function") {
            window.updateScreenWakeLock();
        }
    },

    syncSystemMediaState() {
        let title = "";
        let artist = "";
        let album = "";
        let cover = "";
        const isRadio = Boolean(this.isRadioPlaying && this.currentRadio);

        if (isRadio) {
            const rad = this.currentRadio;
            const np = window.RadioManager?.state?.nowPlaying;
            if (np && (np.title || np.raw)) {
                title = np.title || np.raw;
                artist = np.artist || (rad.sub_label ? `${rad.name} (${rad.sub_label})` : rad.name) || "Radio Web";
            } else {
                title = rad.name || "Radio Web";
                artist = rad.sub_label
                    ? (rad.sub_label_type === 'location' ? `${rad.sub_label} • ${rad.country || "Direct"}` : `${rad.sub_label}`)
                    : (rad.country || rad.tags || "Direct Radio");
            }
            album = "Contrôle du direct • Radio Web";
            cover = rad.favicon || "";
            if ((!cover || cover.includes("radio_placeholder") || cover.includes("wikimedia.org") || cover.includes("wikipedia.org")) && window.RadioManager?.getProceduralStationCover) {
                cover = window.RadioManager.getProceduralStationCover(rad.name, rad.tags, rad.country);
            }
        } else {
            const cur = this.getEffectiveCurrentTrack();
            title = cur ? (cur.title || "Titre inconnu") : "";
            artist = (cur && cur.artist) || (this.currentAlbum && this.currentAlbum.artist) || "";
            album = (cur && cur.album) || (this.currentAlbum && this.currentAlbum.title) || "";
            cover = (cur && cur.cover_url) || (this.currentAlbum && this.currentAlbum.cover_url) || "";
        }

        if (cover && !cover.startsWith("http") && !cover.startsWith("data:")) {
            cover = window.location.origin + cover;
        }

        // 1. API standard Windows MediaSession (SMTC & Clavier)
        if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = this.isPlaying ? "playing" : "paused";
            if (title) {
                const artwork = cover ? [{ src: cover, sizes: '512x512', type: 'image/jpeg' }] : [];
                try {
                    navigator.mediaSession.metadata = new MediaMetadata({
                        title: title,
                        artist: artist,
                        album: album,
                        artwork: artwork
                    });
                } catch (e) {}
            }
        }

        // 2. Synchronisation Electron (Boutons miniatures barre des tâches, System Tray & Mini-lecteur)
        if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
            window.MiniPlayerBridge.pushState(true);
        } else if (window.electronAPI && window.electronAPI.updatePlaybackState) {
            window.electronAPI.updatePlaybackState({
                isPlaying: this.isPlaying,
                isRadio: isRadio,
                title: title,
                artist: artist,
                album: album
            });
        }
        if (window.RemoteBridge && typeof window.RemoteBridge.pushState === "function") {
            window.RemoteBridge.pushState(true);
        }
    },

    updateProgressUI() {
        if (this.isRadioPlaying && window.RadioManager) {
            window.RadioManager.updateTimeshiftTimeline();
            return;
        }
        const rawCur = (this._pendingResumeSeekTime > 0 && (!this.audio.currentTime || this.audio.currentTime < 0.5))
            ? this._pendingResumeSeekTime
            : (this.audio.currentTime || 0);
        const dur = (this.audio.duration && Number.isFinite(this.audio.duration) && this.audio.duration > 0)
            ? this.audio.duration
            : (this._pendingResumeDuration || 0);
        if (dur > 0 && this._lastDisplayedDuration !== dur) {
            this.updateDurationUI();
        }
        const cur = (dur > 0) ? Math.min(rawCur, dur) : rawCur;
        const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;

        const miniSeekBar = document.getElementById("mini-player-seek-bar");
        const miniTimeCur = document.getElementById("mini-player-time-current");
        const playerSeekBar = document.getElementById("player-seek-slider");
        const playerTimeCur = document.getElementById("player-time-current");
        const ambientSeekBar = document.getElementById("ambient-seek-bar");
        const ambientTimeCur = document.getElementById("ambient-time-current");

        if (!this.isRadioPlaying) {
            if (miniSeekBar && miniSeekBar.min !== "0") {
                miniSeekBar.min = "0";
                miniSeekBar.max = "100";
                miniSeekBar.step = "0.1";
            }
            if (playerSeekBar && playerSeekBar.min !== "0") {
                playerSeekBar.min = "0";
                playerSeekBar.max = "100";
                playerSeekBar.step = "0.1";
            }
            if (ambientSeekBar && ambientSeekBar.min !== "0") {
                ambientSeekBar.min = "0";
                ambientSeekBar.max = "100";
                ambientSeekBar.step = "0.1";
            }
        }

        const sliderLocked = Boolean(this.isSeeking || (this._seekGuardUntilMs && Date.now() < this._seekGuardUntilMs));
        if (miniSeekBar && !sliderLocked) miniSeekBar.value = pct;
        if (miniTimeCur && !sliderLocked) miniTimeCur.textContent = this.formatTime(cur);
        if (playerSeekBar && !sliderLocked) playerSeekBar.value = pct;
        if (playerTimeCur && !sliderLocked) playerTimeCur.textContent = this.formatTime(cur);
        if (ambientSeekBar && !sliderLocked) ambientSeekBar.value = pct;
        if (ambientTimeCur && !sliderLocked) ambientTimeCur.textContent = this.formatTime(cur);
        if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && typeof window.AmbientVisualizer.updateUpNextBanner === "function") {
            window.AmbientVisualizer.updateUpNextBanner(cur, dur);
        }
    },

    seekRelative(seconds) {
        if (this.isRadioPlaying && window.RadioManager) {
            window.RadioManager.seekRelative(seconds);
            return;
        }
        if (!this.audio || !this.audio.duration || isNaN(this.audio.duration)) return;
        const cur = this.audio.currentTime || 0;
        const target = Math.max(0, Math.min(this.audio.duration, cur + seconds));
        this.audio.currentTime = target;
        this._pendingResumeSeekTime = 0;
        this._hasPlayedInCurrentRun = true;
        this._seekGuardUntilMs = 0;
        this._seekGuardTargetSec = null;
        this.updateProgressUI();
        if (window.LyricsViewer && typeof window.LyricsViewer.syncTime === "function") {
            window.LyricsViewer.syncTime(target, true);
        }
        if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
            window.RemoteBridge.pushState(true);
        }
        this.savePlaybackSession(true);
    },

    updateDurationUI() {
        if (this.isRadioPlaying && window.RadioManager) {
            window.RadioManager.updateTimeshiftTimeline();
            return;
        }
        const dur = (this.audio.duration && Number.isFinite(this.audio.duration) && this.audio.duration > 0)
            ? this.audio.duration
            : (this._pendingResumeDuration || 0);
        this._lastDisplayedDuration = dur;
        const miniTimeTot = document.getElementById("mini-player-time-total");
        const playerTimeTot = document.getElementById("player-time-total");
        const ambientTimeTot = document.getElementById("ambient-time-total");
        if (miniTimeTot) miniTimeTot.textContent = this.formatTime(dur);
        if (playerTimeTot) playerTimeTot.textContent = this.formatTime(dur);
        if (ambientTimeTot) ambientTimeTot.textContent = this.formatTime(dur);
    },

    formatTime(sec) {
        if (sec === Infinity || sec === Number.POSITIVE_INFINITY) {
            return (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk("ambient.live") : "LIVE";
        }
        if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "0:00";
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}:${s < 10 ? '0' : ''}${s}`;
    },

    async loadAlbum(albumPath, optsOrAutoPlayIndex = 0, isCollection = false, switchView = true) {
        if (!albumPath) return;
        const willAutoPlay = (typeof optsOrAutoPlayIndex === "object" && optsOrAutoPlayIndex !== null)
            ? Boolean(optsOrAutoPlayIndex.autoPlay)
            : (typeof optsOrAutoPlayIndex === "boolean" ? optsOrAutoPlayIndex : (typeof optsOrAutoPlayIndex === "number"));
        const bypassMixConfirm = Boolean(typeof optsOrAutoPlayIndex === "object" && optsOrAutoPlayIndex !== null && optsOrAutoPlayIndex._bypassMixConfirm);
        if (willAutoPlay && !bypassMixConfirm && window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.loadAlbum(albumPath, optsOrAutoPlayIndex, isCollection, switchView));
            return;
        }
        if (this.isRadioPlaying) {
            this.isRadioPlaying = false;
            this.currentRadio = null;
            fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
            if (window.RadioManager) window.RadioManager.stopStatusPolling();
        }

        this.isUserPlaylistActive = false;
        let autoPlay = false;
        let startTrackIndex = 0;
        let isCol = (this.librarySource === "library");
        let switchV = true;
        let shuffle = false;

        if (typeof optsOrAutoPlayIndex === "object" && optsOrAutoPlayIndex !== null) {
            autoPlay = optsOrAutoPlayIndex.autoPlay ?? false;
            startTrackIndex = optsOrAutoPlayIndex.startTrackIndex ?? 0;
            if (optsOrAutoPlayIndex.isCollection !== undefined) isCol = !!optsOrAutoPlayIndex.isCollection;
            if (optsOrAutoPlayIndex.switchView !== undefined) switchV = !!optsOrAutoPlayIndex.switchView;
            if (optsOrAutoPlayIndex.shuffle !== undefined) shuffle = !!optsOrAutoPlayIndex.shuffle;
        } else if (typeof optsOrAutoPlayIndex === "boolean") {
            autoPlay = optsOrAutoPlayIndex;
            isCol = !!isCollection;
            switchV = (switchView !== false);
        } else if (typeof optsOrAutoPlayIndex === "number") {
            autoPlay = true;
            startTrackIndex = optsOrAutoPlayIndex;
            isCol = !!isCollection;
            switchV = (switchView !== false);
        }

        if (switchV) {
            if (this.currentView && this.currentView !== "now-playing") {
                if (!this.savedScrollPositions) this.savedScrollPositions = {};
                if (this.currentView === "albums" && this.isAlbumDetailOpen) {
                    this.savedScrollPositions["album_detail"] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                } else if (this.currentView === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                    this.savedScrollPositions["playlist_detail"] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                } else {
                    this.savedScrollPositions[this.currentView] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                }
            }
            this.resetPlayerScrollRobust();
        }

        // 1. Chercher dans le cache mémoire AudioPlayer ou synthétiser depuis allCatalog
        let info = this.albumInfoCache ? this.albumInfoCache.get(albumPath) : null;
        if (!info && this.allCatalog && Array.isArray(this.allCatalog.albums)) {
            const foundAlb = this.allCatalog.albums.find(a => a.path === albumPath);
            if (foundAlb && Array.isArray(foundAlb.tracks) && foundAlb.tracks.length > 0) {
                info = {
                    album_name: foundAlb.title,
                    album_artist: foundAlb.artist,
                    year: foundAlb.year || "",
                    genre: foundAlb.genre || "",
                    tracks: foundAlb.tracks.map(t => ({
                        title: t.title,
                        artist: t.artist || foundAlb.artist,
                        track_number: t.track_number,
                        disc_number: t.disc_number || 1,
                        disc_total: t.disc_total || 1,
                        duration: t.duration,
                        bitrate: t.bitrate || t.bitrate_kbps,
                        format: t.format,
                        filepath: t.filepath,
                        filename: t.filename
                    }))
                };
                if (!this.albumInfoCache) this.albumInfoCache = new Map();
                this.albumInfoCache.set(albumPath, info);
            }
        }

        const applyAlbumData = (albumInfo) => {
            const coverUrl = `/api/audio/cover?path=${encodeURIComponent(albumPath)}&t=${Date.now()}`;
            const folderName = albumPath.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "Album";

            const isAlbumVideo = Boolean(
                albumInfo.is_video ||
                (albumInfo.tracks || []).some(t => t.is_video || t.type === "video" || /\.(mp4|mkv|webm)$/i.test(t.filepath || t.path || "")) ||
                (albumPath && (albumPath.toLowerCase().includes("[vidéo]") || albumPath.toLowerCase().includes("[video]") || albumPath.toLowerCase().includes("[concert]")))
            );
            const isAlbumConcert = Boolean(
                albumInfo.is_concert ||
                (albumPath && albumPath.toLowerCase().includes("[concert]")) ||
                (isAlbumVideo && (albumPath && (albumPath.toLowerCase().includes("concert") || albumPath.toLowerCase().includes("live") || albumPath.toLowerCase().includes("tour") || albumPath.toLowerCase().includes("bercy"))))
            );

            this.currentAlbum = {
                title: albumInfo.album_name || folderName,
                artist: albumInfo.album_artist || "Artiste inconnu",
                year: albumInfo.year || "",
                genre: albumInfo.genre || "",
                cover_url: coverUrl,
                path: albumPath,
                is_collection: isCol,
                is_video: isAlbumVideo,
                is_concert: isAlbumConcert,
                warning: albumInfo.warning || null,
                editor_draft: albumInfo.editor_draft || null
            };

            const rawTracks = (albumInfo.tracks || []).slice().sort((a, b) => {
                const da = parseInt(a.disc_number, 10) || 1;
                const db = parseInt(b.disc_number, 10) || 1;
                if (da !== db) return da - db;
                const na = parseInt(a.track_number, 10) || 0;
                const nb = parseInt(b.track_number, 10) || 0;
                if (na !== nb) return na - nb;
                return String(a.filename || a.title || "").localeCompare(String(b.filename || b.title || ""));
            });

            this.playlist = rawTracks.map(t => {
                const fp = t.filepath || t.path || "";
                const ext = fp.substring(fp.lastIndexOf(".")).toUpperCase().replace(".", "");
                const isVid = Boolean(t.is_video || t.type === "video" || ext === "MP4" || ext === "MKV" || ext === "WEBM");
                const isConc = Boolean(t.is_concert || isAlbumConcert || (isVid && (fp.toLowerCase().includes("[concert]") || fp.toLowerCase().includes("concert") || fp.toLowerCase().includes("live") || fp.toLowerCase().includes("tour"))));
                return {
                    title: t.title || t.filename || "Piste",
                    artist: t.artist || albumInfo.album_artist || "Artiste inconnu",
                    track_number: t.track_number || "",
                    duration: t.duration || "--:--",
                    filepath: fp,
                    path: fp,
                    format: ext || "M4A",
                    type: isVid ? "video" : "audio",
                    is_video: isVid,
                    is_concert: isConc,
                    stream_url: `/api/audio/stream-local?path=${encodeURIComponent(fp)}`
                };
            });

            this.renderPlayerTab();
            this.showPlayerBar();
            if (switchV) {
                this.resetPlayerScrollRobust();
            }

            if (switchV) {
                if ((isWorkshopDrawerOpen || !isPlayerModeActive) && typeof enterPlayerMode === "function") {
                    this.previousModeWasWorkshop = true;
                    enterPlayerMode();
                } else if (isWorkshopDrawerOpen) {
                    this.previousModeWasWorkshop = true;
                    closeWorkshopDrawer();
                }
                this.setView("now-playing");
                this.resetPlayerScrollRobust();
            } else {
                this.updateMiniDockVisibility();
            }

            if (autoPlay && isWorkshopDrawerOpen) {
                this.previousModeWasWorkshop = true;
                closeWorkshopDrawer();
            }

            if (shuffle && this.playlist.length > 0) {
                this.isShuffle = true;
                this.updateShuffleUI();
                startTrackIndex = Math.floor(Math.random() * this.playlist.length);
            }

            if (autoPlay) {
                const startIdx = Math.max(0, Math.min(startTrackIndex, this.playlist.length - 1));
                this.currentTrackIsFromQueue = false;
                this.currentQueueTrack = null;
                this.playbackContext = {
                    album: this.currentAlbum,
                    playlist: this.playlist.slice(),
                    currentIndex: startIdx
                };
                this.playTrackAtIndex(startIdx);
                if (!bypassMixConfirm && typeof this.switchToNowPlayingIfNotInAllView === "function") {
                    this.switchToNowPlayingIfNotInAllView();
                }
                this.scrollToActiveTrack(true);
                if (shuffle) {
                    showToast(`Lecture aléatoire : ${this.currentAlbum.title}`, "info");
                }
            } else {
                // Navigation non-disruptive : Si un son joue déjà, ne pas interrompre l'actuel
                if (this.isPlaying && this.audio && this.audio.src) {
                    this.updateDisplayedAlbumUI();
                } else {
                    // Si aucun son ne joue, préparer la première piste sans lancer
                    const startIdx = Math.max(0, Math.min(startTrackIndex, this.playlist.length - 1));
                    if (this.playlist.length > 0 && startIdx < this.playlist.length) {
                        this.currentIndex = startIdx;
                        this.currentTrackIsFromQueue = false;
                        this.currentQueueTrack = null;
                        this.playbackContext = {
                            album: this.currentAlbum,
                            playlist: this.playlist.slice(),
                            currentIndex: startIdx
                        };
                        this.activeAlbumPath = this.currentAlbum.path;
                        this.activePlaylist = this.playlist.slice();
                        const trk = this.playlist[startIdx];
                        const isVideo = trk.type === "video" || trk.is_video || (trk.filepath && /\.(mp4|mkv|webm)$/i.test(trk.filepath));
                        if (!isVideo) {
                            this.audio.src = trk.stream_url;
                            this.audio.load();
                        } else {
                            if (this.audio) { this.audio.pause(); this.audio.src = ""; }
                        }
                        this.updateCurrentTrackUI(trk);
                        this.isPlaying = false;
                        this.updatePlayStateUI();
                    }
                }
            }
        };

        // Si disponible en mémoire, affichage et lecture instantanés (0 ms !)
        if (info) {
            applyAlbumData(info);
            // Revalidation discrète en tâche de fond pour rafraîchir brouillons ou avertissements
            fetch(`/api/album/info?path=${encodeURIComponent(albumPath)}`)
                .then(r => r.ok ? r.json() : null)
                .then(freshInfo => {
                    if (freshInfo && this.albumInfoCache) {
                        this.albumInfoCache.set(albumPath, freshInfo);
                        if (this.currentAlbum && this.currentAlbum.path === albumPath) {
                            if (freshInfo.warning !== undefined) this.currentAlbum.warning = freshInfo.warning;
                            if (freshInfo.editor_draft !== undefined) this.currentAlbum.editor_draft = freshInfo.editor_draft;
                        }
                    }
                })
                .catch(() => {});
            return;
        }

        // Sinon, chargement via backend avec batching optimisé (~180 ms)
        try {
            const res = await fetch(`/api/album/info?path=${encodeURIComponent(albumPath)}`);
            if (!res.ok) throw new Error("Album non trouvé");
            const freshInfo = await res.json();
            if (!this.albumInfoCache) this.albumInfoCache = new Map();
            this.albumInfoCache.set(albumPath, freshInfo);
            applyAlbumData(freshInfo);
        } catch (err) {
            console.error("Erreur chargement album audio:", err);
            showToast("Impossible de charger l'album pour la lecture : " + err.message, "danger");
        }
    },

    playTrackAtIndex(index, seekTime = 0) {
        if (window.AudioGapless) window.AudioGapless.cancel("manual_track_change");
        if (!this.playlist || index < 0 || index >= this.playlist.length) return;
        if (this.isRadioPlaying) {
            this.isRadioPlaying = false;
            this.currentRadio = null;
            fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
            if (window.RadioManager) window.RadioManager.stopStatusPolling();
        }
        this._isRestoringSavedSession = false;
        this._showResumeNotificationOnLoad = false;
        this._pendingResumeSeekTime = 0;
        this._pendingResumeDuration = 0;
        this._hasPlayedInCurrentRun = true;
        this.currentIndex = index;
        if (!this._startingSingleSeedMix) this._localMixSingleSeed = false;
        this.currentTrackIsFromQueue = false;
        this.currentQueueTrack = null;
        this.currentTrackPlayLogged = false;
        if (this.playbackContext) {
            this.playbackContext.currentIndex = index;
        } else if (this.currentAlbum) {
            this.playbackContext = {
                album: this.currentAlbum,
                playlist: this.playlist.slice(),
                currentIndex: index
            };
        }
        // Trace de la section de lancement (v3.3.2) : un nouveau contexte = un nouveau lancement
        if (!this.playbackOrigin || this._playbackOriginCtxRef !== this.playbackContext) {
            this.recordPlaybackOrigin();
        }
        this.activeAlbumPath = this.currentAlbum ? this.currentAlbum.path : null;
        this.activePlaylist = this.playlist.slice();
        const trk = this.playlist[index];
        this.currentTrack = trk;

        const isVideo = Boolean(
            trk.type === "video" ||
            trk.is_video ||
            (trk.filepath && /\.(mp4|mkv|webm)$/i.test(trk.filepath)) ||
            (trk.path && /\.(mp4|mkv|webm)$/i.test(trk.path))
        );

        if (isVideo) {
            // Lecture Vidéo / Concert au sein de la playlist ou de l'album (enchaînement normal, ne pas capturer comme audio à restaurer)
            window._savedAudioStateBeforeVideo = null;
            this.isPlaying = true;
            if (this.audio) {
                this.audio.pause();
            }
            this.updateCurrentTrackUI(trk);
            if (typeof this.refreshNowPlayingIfVisible === "function") this.refreshNowPlayingIfVisible();
            this.updatePlayStateUI();
            let vidPath = trk.filepath || trk.path || trk.rel_path || "";
            if (!vidPath && (trk.thumbnail_url || trk.cover_url)) {
                const targetUrl = trk.thumbnail_url || trk.cover_url || "";
                if (targetUrl.includes("path=")) {
                    try {
                        const m = targetUrl.match(/[?&]path=([^&]+)/);
                        if (m && m[1]) vidPath = decodeURIComponent(m[1]);
                    } catch (e) {}
                }
            }
            const isConc = Boolean(
                trk.is_concert ||
                (this.currentAlbum && this.currentAlbum.is_concert) ||
                (trk.duration_seconds && trk.duration_seconds >= 1200) ||
                (vidPath && (vidPath.toLowerCase().includes('[concert]') || vidPath.toLowerCase().includes('/concerts/') || vidPath.toLowerCase().includes('\\concerts\\'))) ||
                (trk.title && (trk.title.toLowerCase().includes(' en concert') || trk.title.toLowerCase().includes('full concert') || trk.title.toLowerCase().includes('live at') || trk.title.toLowerCase().includes('arena tour')))
            );
            openLocalVideoModal({
                title: trk.title,
                artist: trk.artist,
                path: vidPath,
                rel_path: trk.rel_path || vidPath,
                is_concert: isConc,
                thumbnail: trk.thumbnail_url || trk.cover_url || (this.currentAlbum ? this.currentAlbum.cover_url : ""),
                isPlaylistTrack: true
            });
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState();
            }
            return;
        }

        // Lecture Audio classique : stopper et fermer impérativement toute vidéo (en premier plan ou en arrière-plan)
        if (window.closeVideoModal && (window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active") || (document.getElementById("video-modal-player") && !document.getElementById("video-modal-player").paused))) {
            window.closeVideoModal(true);
        }

        const startPlayback = () => {
            const trkPath = trk.filepath || trk.path || "";
            let streamUrl = trk.stream_url || (trkPath ? `/api/audio/stream-local?path=${encodeURIComponent(trkPath)}` : (trk.videoId || trk.id ? `/api/stream?id=${encodeURIComponent(trk.videoId || trk.id)}` : ""));
            if (streamUrl && streamUrl.includes("/api/stream?id=")) {
                streamUrl = streamUrl.replace(/&_t=\d+/, "") + `&_t=${Date.now()}`;
            } else {
                clearOnlinePlayBtnLoading();
            }
            if (typeof this.applyLufsForTrack === "function") {
                this.applyLufsForTrack(trk);
            }
            if (window.LyricsViewer && typeof window.LyricsViewer.loadForTrack === "function") {
                window.LyricsViewer.loadForTrack(trk);
            }
            this.audio.src = streamUrl;
            this.audio.load();
            if (seekTime > 0) {
                this.audio.addEventListener("loadedmetadata", () => {
                    try { this.audio.currentTime = seekTime; } catch (e) {}
                }, { once: true });
            }
            AudioFader.fadeIn(this.audio, this.isMuted ? 0 : this.volume, 500);
            this.audio.play().catch(e => console.warn("Lecture différée:", e));
        };

        if (this.isPlaying && this.audio && !this.audio.paused && AudioFader.enabled) {
            AudioFader.fadeOut(this.audio, 280).then((completed) => {
                if (completed !== false) startPlayback();
            });
        } else {
            startPlayback();
        }

        if (typeof this.syncNowPlayingAlbumForTrack === "function") {
            this.syncNowPlayingAlbumForTrack(trk);
        } else {
            this.updateCurrentTrackUI(trk);
            this.updatePlayStateUI();
        }
        if (typeof this.refreshNowPlayingIfVisible === "function") {
            this.refreshNowPlayingIfVisible();
        }
        if (typeof this.syncSystemMediaState === "function") {
            this.syncSystemMediaState();
        }
        if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
            window.RemoteBridge.pushState(true);
        }
        this.savePlaybackSession(true);
        if (window.LocalMixManager) window.LocalMixManager.onTrackStarted(trk);
        if (this.isQueueDrawerOpen) this.renderQueueDrawer();
        if (typeof window.syncPreviewPlayingState === "function") {
            window.syncPreviewPlayingState();
        }
    },

    recordCurrentTrackPlay() {
        if (this.currentTrackPlayLogged) return;
        this.currentTrackPlayLogged = true;
        const trk = this.getEffectiveCurrentTrack();
        if (!trk) return;

        fetch("/api/stats/track-played", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                path: trk.filepath || trk.path || "",
                title: trk.title || "",
                artist: trk.artist || "",
                album: trk.album || this.currentAlbum?.title || trk.album_title || "",
                genre: trk.genre || this.currentAlbum?.genre || "",
                duration: trk.duration_seconds || (this.audio ? this.audio.duration : 0) || 0,
                type: trk.type || "audio"
            })
        }).then(r => r.json()).then(data => {
            if (data && data.entry) {
                console.log(`[PlaybackStats] Écoute validée : "${data.entry.title}" (${data.entry.artist}) -> ${data.entry.play_count} écoute(s)`);
            }
        }).catch(() => {});
    },

    playRadioStream(station, opts = {}) {
        if (!station) return;
        if (window.AudioGapless) window.AudioGapless.cancel("radio");
        if (typeof this.applyLufsForTrack === "function") this.applyLufsForTrack(null);
        if (window.LyricsViewer && typeof window.LyricsViewer.reset === "function") window.LyricsViewer.reset();
        this.isRadioPlaying = true;
        this.currentRadio = station;
        this.currentAlbum = null;
        this.nowPlayingDisplayAlbum = null;
        this.nowPlayingDisplayTracks = null;
        this.playlist = [];
        this.currentIndex = -1;
        this.isPlaying = true;
        this._isRestoringSavedSession = false;
        this._hasPlayedInCurrentRun = true;
        this.playbackOrigin = { type: "radios", view: "radios" };
        this.playbackContext = {
            type: "radio",
            station: station,
            title: station.name || "Radio Web",
            artist: station.sub_label || station.country || "Radio",
            album: null,
            playlist: [],
            currentIndex: -1
        };
        this.currentQueueTrack = null;
        this.currentTrackIsFromQueue = false;

        if (window.closeVideoModal && (window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active"))) {
            window.closeVideoModal(true);
        }

        let logo = station.favicon;
        if (!logo || logo.includes("radio_placeholder") || logo.includes("upload.wikimedia.org")) {
            if (window.RadioManager && typeof window.RadioManager.getProceduralStationCover === "function") {
                logo = window.RadioManager.getProceduralStationCover(station.name, station.tags, station.country);
            } else {
                logo = "/static/assets/radio_placeholder.svg";
            }
        }
        const stationName = station.name || "Radio Web";
        const metaSubtitle = station.sub_label
            ? (station.sub_label_type === 'location' ? `${station.sub_label} • ${station.country || "Direct"}` : `${station.sub_label} • ${station.tags || "Direct"}`)
            : (station.tags || station.country || "Flux en direct");

        const miniThumb = document.getElementById("mini-player-thumb");
        const miniTitle = document.getElementById("mini-player-title");
        const miniArtist = document.getElementById("mini-player-artist");
        if (miniThumb) {
            miniThumb.src = logo;
            miniThumb.onerror = () => {
                miniThumb.onerror = null;
                if (window.RadioManager && typeof window.RadioManager.getProceduralStationCover === "function") {
                    miniThumb.src = window.RadioManager.getProceduralStationCover(station.name, station.tags, station.country);
                }
            };
        }
        if (miniTitle) miniTitle.textContent = stationName;
        if (miniArtist) miniArtist.textContent = metaSubtitle;

        const pCover = document.getElementById("player-cover-img");
        const pFmt = document.getElementById("player-format-badge");
        const pTitle = document.getElementById("player-track-title");
        const pArtist = document.getElementById("player-track-artist");
        const pAlbum = document.getElementById("player-track-album");
        if (pCover) {
            pCover.src = logo;
            pCover.onerror = () => {
                pCover.onerror = null;
                if (window.RadioManager && typeof window.RadioManager.getProceduralStationCover === "function") {
                    pCover.src = window.RadioManager.getProceduralStationCover(station.name, station.tags, station.country);
                }
            };
        }
        if (pFmt) pFmt.textContent = station.codec ? (station.codec + (station.bitrate ? " " + station.bitrate + "k" : "")) : "RADIO";
        if (pTitle) pTitle.textContent = stationName;
        if (pArtist) pArtist.textContent = metaSubtitle;
        if (pAlbum) pAlbum.textContent = "Contrôle du direct • Timeshift 30 min";

        const startRadioAudio = () => {
            const streamUrl = `/api/radio/stream?offset=0&_t=${Date.now()}`;
            this.audio.src = streamUrl;
            this.audio.load();
            this.audio.volume = this.isMuted ? 0 : (typeof this.volume === "number" ? this.volume : 1);
            const playPromise = this.audio.play();
            if (playPromise !== undefined) {
                playPromise.catch(e => console.warn("[AudioPlayer] Lecture radio différée/bloquée:", e));
            }
        };

        if (this.audio && !this.audio.paused && AudioFader.enabled) {
            AudioFader.fadeOut(this.audio, 280).then((completed) => {
                if (completed !== false) startRadioAudio();
            });
        } else {
            startRadioAudio();
        }

        this.showPlayerBar();
        this.updatePlayStateUI();
        this.updateMiniDockVisibility();
        this.syncSystemMediaState();
        if (window.LocalMixManager) window.LocalMixManager.syncUI();
        if (this.isQueueDrawerOpen) this.renderQueueDrawer();
        if (window.RadioManager) window.RadioManager.updateTimeshiftTimeline();
        if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) {
            window.AmbientVisualizer.syncState();
        }
        // Atterrissage immédiat sur la page dédiée Grand Écran Radio
        if (typeof closeWorkshopDrawer === "function" && typeof isWorkshopDrawerOpen !== "undefined" && isWorkshopDrawerOpen) {
            closeWorkshopDrawer();
        }
        const inAmbient = Boolean(window.AmbientVisualizer && window.AmbientVisualizer.isActive);
        if (!inAmbient && (!opts || !opts.keepAmbient)) {
            if (typeof enterPlayerMode === "function" && typeof isPlayerModeActive !== "undefined" && !isPlayerModeActive) {
                enterPlayerMode();
            }
            this.setView("now-playing");
        }
        this.renderPlayerTab();
        if (inAmbient && window.AmbientVisualizer && typeof window.AmbientVisualizer.syncState === "function") {
            window.AmbientVisualizer.syncState();
        }
    },

};

if (typeof window.goToNowPlaying !== "function") {
    window.goToNowPlaying = function() {
        if (window.AudioPlayer) {
            window.AudioPlayer.navigateToCurrentlyPlaying();
        }
    };
}

function setupAudioPlayer() {
    if (typeof window.goToNowPlaying !== "function") {
        window.goToNowPlaying = function() {
            if (window.AudioPlayer) {
                window.AudioPlayer.navigateToCurrentlyPlaying();
            }
        };
    }
    AudioPlayer.init();
}

// =========================================================
// Pré-résolution asynchrone (prefetch) des flux audio en ligne
// =========================================================
const _ONLINE_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const _ONLINE_PREFETCH_TTL_MS = 30 * 60 * 1000;
const _ONLINE_PREFETCH_MAX_ENTRIES = 256;
const _prefetchedStreamCache = new Map();
let _pendingOnlinePlayBtn = null;
let _pendingOnlinePlayTimer = null;

function _extractOnlineVideoId(trk) {
    if (!trk || typeof trk !== "object") return "";
    const direct = String(trk.video_id || trk.videoId || trk.id || "").trim();
    if (_ONLINE_VIDEO_ID_RE.test(direct) && (trk.is_online || (trk.stream_url && trk.stream_url.includes("/api/stream")))) {
        return direct;
    }
    const streamUrl = String(trk.stream_url || "");
    if (streamUrl.includes("/api/stream")) {
        const m = streamUrl.match(/[?&]id=([a-zA-Z0-9_-]{11})(?:&|$)/);
        if (m && m[1]) return m[1];
    }
    return "";
}

function getActiveOnlineVideoId() {
    const ap = window.AudioPlayer;
    if (!ap || ap.isRadioPlaying) return "";
    const trk = ap.currentTrack || (Array.isArray(ap.playlist) && ap.currentIndex >= 0 ? ap.playlist[ap.currentIndex] : null);
    return _extractOnlineVideoId(trk);
}

window.getActiveOnlineVideoId = getActiveOnlineVideoId;

function prefetchOnlineTrack(videoId) {
    const id = String(videoId || "").trim();
    if (!_ONLINE_VIDEO_ID_RE.test(id)) return Promise.resolve(false);
    const now = Date.now();
    const lastTs = _prefetchedStreamCache.get(id);
    if (typeof lastTs === "number" && (now - lastTs) < _ONLINE_PREFETCH_TTL_MS) {
        return Promise.resolve(true);
    }
    _prefetchedStreamCache.set(id, now);
    if (_prefetchedStreamCache.size > _ONLINE_PREFETCH_MAX_ENTRIES) {
        const oldestKey = _prefetchedStreamCache.keys().next().value;
        if (oldestKey !== undefined) _prefetchedStreamCache.delete(oldestKey);
    }
    return fetch("/api/stream/prefetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ video_id: id })
    })
        .then((res) => {
            if (!res || !res.ok) {
                _prefetchedStreamCache.delete(id);
                return false;
            }
            return true;
        })
        .catch(() => {
            _prefetchedStreamCache.delete(id);
            return false;
        });
}

function bindOnlinePrefetchHover(el, videoId, delayMs = 150) {
    if (!el || !videoId) return;
    const id = String(videoId).trim();
    if (!_ONLINE_VIDEO_ID_RE.test(id)) return;
    if (el.dataset.prefetchBound === id) return;
    el.dataset.prefetchBound = id;
    let hoverTimer = null;
    const schedule = () => {
        if (hoverTimer !== null) clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
            hoverTimer = null;
            prefetchOnlineTrack(id);
        }, delayMs);
    };
    const cancel = () => {
        if (hoverTimer !== null) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
    };
    el.addEventListener("mouseenter", schedule);
    el.addEventListener("focus", schedule);
    el.addEventListener("mouseleave", cancel);
    el.addEventListener("blur", cancel);
}

function clearOnlinePlayBtnLoading() {
    if (_pendingOnlinePlayTimer !== null) {
        clearTimeout(_pendingOnlinePlayTimer);
        _pendingOnlinePlayTimer = null;
    }
    if (_pendingOnlinePlayBtn) {
        _pendingOnlinePlayBtn.classList.remove("is-loading-stream");
        _pendingOnlinePlayBtn.removeAttribute("aria-busy");
        _pendingOnlinePlayBtn = null;
    }
}

function setOnlinePlayBtnLoading(btnEl) {
    clearOnlinePlayBtnLoading();
    if (!btnEl) return;
    _pendingOnlinePlayBtn = btnEl;
    btnEl.classList.add("is-loading-stream");
    btnEl.setAttribute("aria-busy", "true");
    _pendingOnlinePlayTimer = setTimeout(() => {
        clearOnlinePlayBtnLoading();
    }, 30000);
}

function _resetOnlinePrefetchCache() {
    _prefetchedStreamCache.clear();
    clearOnlinePlayBtnLoading();
}

AudioPlayer._prefetchNextOnlineTrack = function () {
    if (this.isRadioPlaying) return;
    const curTrk = this.currentTrack || (this.playlist && this.playlist[this.currentIndex]);
    const curId = _extractOnlineVideoId(curTrk);
    if (!curId) return;

    let nextTrk = null;
    if (Array.isArray(this.userQueue) && this.userQueue.length > 0) {
        nextTrk = this.userQueue[0];
    } else if (Array.isArray(this.playlist) && this.playlist.length > 1) {
        const nextIdx = this.currentIndex + 1;
        if (nextIdx >= 0 && nextIdx < this.playlist.length) {
            nextTrk = this.playlist[nextIdx];
        } else if (this.repeatMode === "all") {
            nextTrk = this.playlist[0];
        }
    }
    const nextId = _extractOnlineVideoId(nextTrk);
    if (nextId && nextId !== curId) {
        prefetchOnlineTrack(nextId);
    }
};

function playTrack(title, artist, thumb, videoId, albumName = "", albumUrl = "", itemObj = null, options = {}) {
    AudioPlayer.playOnlineTrack(title, artist, thumb, videoId, albumName, albumUrl, itemObj, options);
}

async function playOnlineAlbumFromItem(item, btnEl = null, startIndex = 0, options = {}) {
    const keepWorkshopOpen = Boolean(options && options.keepWorkshopOpen);
    let origHtml = "";
    if (btnEl) {
        origHtml = btnEl.innerHTML;
        btnEl.disabled = true;
        btnEl.innerHTML = `<span class="spinner" style="display: inline-block; width: 13px; height: 13px; border-width: 2px;"></span>`;
    }
    showToast(`Chargement de l'album "${item.title}"...`, "info");
    try {
        const res = await fetch(`/api/album/preview?url=${encodeURIComponent(item.url)}`);
        const data = await res.json();
        if (btnEl && origHtml) {
            btnEl.disabled = false;
            btnEl.innerHTML = origHtml;
        }
        if (!data.success || !data.tracks || data.tracks.length === 0) {
            showToast("Impossible de récupérer la liste des pistes de cet album.", "warning");
            return;
        }
        const availableTracks = data.tracks.filter(t => t.is_available && t.video_id);
        if (availableTracks.length === 0) {
            showToast("Aucune piste disponible à l'écoute pour cet album.", "warning");
            return;
        }

        if (btnEl) setOnlinePlayBtnLoading(btnEl);

        AudioPlayer.playOnlineAlbum(
            {
                title: data.title || item.title,
                artist: data.artist || item.artist,
                year: data.year || item.year || "",
                thumbnail: item.thumbnail || data.thumbnail,
                url: item.url,
                subtype: data.subtype || item.subtype || "album",
                is_playlist: isPlaylistUrlOrItem(item, item.url),
                status: item.status || null,
                online_item: item
            },
            availableTracks,
            startIndex,
            options
        );

        if (!keepWorkshopOpen && typeof enterPlayerMode === "function") {
            enterPlayerMode();
        }
    } catch (err) {
        console.error("Erreur chargement album en ligne:", err);
        if (btnEl && origHtml) {
            btnEl.disabled = false;
            btnEl.innerHTML = origHtml;
        }
        showToast("Erreur lors de la récupération de l'album.", "danger");
    }
}

// Exports globaux du noyau
window.AudioPlayer = AudioPlayer;
window.setupAudioPlayer = setupAudioPlayer;
window.playTrack = playTrack;
window.prefetchOnlineTrack = prefetchOnlineTrack;
window.bindOnlinePrefetchHover = bindOnlinePrefetchHover;
window.setOnlinePlayBtnLoading = setOnlinePlayBtnLoading;
window.clearOnlinePlayBtnLoading = clearOnlinePlayBtnLoading;
window._resetOnlinePrefetchCache = _resetOnlinePrefetchCache;
window.playOnlineAlbumFromItem = playOnlineAlbumFromItem;
