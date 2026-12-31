// =========================================================
// SoundStash - Player / Smart Playback Resume & File Prioritaire (userQueue)
// Sauvegarde/restauration session & tiroir de file d'attente (Phase 210)
// =========================================================

Object.assign(window.AudioPlayer, {
    _serializeTrackForSession(t) {
        if (!t) return null;
        return {
            id: t.id || "",
            type: t.type || "audio",
            title: t.title || "",
            artist: t.artist || "",
            album: t.album || "",
            album_path: t.album_path || "",
            year: t.year || "",
            genre: t.genre || "",
            duration: t.duration || "--:--",
            duration_seconds: t.duration_seconds || 0,
            path: t.path || "",
            filepath: t.filepath || "",
            rel_path: t.rel_path || "",
            stream_url: t.stream_url || "",
            cover_url: t.cover_url || "",
            thumbnail_url: t.thumbnail_url || "",
            track_number: t.track_number || 1,
            format: t.format || "M4A",
            bitrate: t.bitrate || t.bitrate_kbps || 0,
            is_video: Boolean(t.is_video),
            is_concert: Boolean(t.is_concert),
            autoMix: Boolean(t.autoMix),
            autoMixReason: t.autoMixReason || null
        };
    },

    savePlaybackSession(markAsNewSave = true) {
        try {
            if (this.isRadioPlaying && this.currentRadio) {
                let notifiedOnRestore = false;
                if (!markAsNewSave) {
                    try {
                        const prevRaw = localStorage.getItem("soundstash_saved_playback_session");
                        if (prevRaw) {
                            const prev = JSON.parse(prevRaw);
                            if (prev && prev.notifiedOnRestore === true) {
                                notifiedOnRestore = true;
                            }
                        }
                    } catch (_) {}
                }
                const sessionPayload = {
                    version: 1,
                    savedAt: Date.now(),
                    notifiedOnRestore: notifiedOnRestore,
                    isRadio: true,
                    currentRadio: this.currentRadio,
                    isUserPlaylistActive: false,
                    isShuffle: this.isShuffle,
                    repeatMode: this.repeatMode,
                    volume: this.volume,
                    isMuted: this.isMuted,
                    currentView: this.currentView || "radios"
                };
                localStorage.setItem("soundstash_saved_playback_session", JSON.stringify(sessionPayload));
                return;
            }
            if (!this.currentAlbum || !this.playlist || this.playlist.length === 0 || this.currentIndex < 0) {
                return;
            }
            const albPath = String(this.currentAlbum.path || "");
            if (this.currentAlbum.is_online || albPath.startsWith("online:")) {
                return;
            }
            const curTrk = this.playlist[this.currentIndex] || this.currentTrack;
            if (!curTrk || curTrk.is_online) {
                return;
            }

            let curTime = 0;
            if (this.audio && this.audio.currentTime > 0) {
                curTime = this.audio.currentTime;
            } else if (this._pendingResumeSeekTime > 0) {
                curTime = this._pendingResumeSeekTime;
            }

            let dur = 0;
            if (this.audio && this.audio.duration && !isNaN(this.audio.duration) && this.audio.duration > 0) {
                dur = this.audio.duration;
            } else if (curTrk.duration_seconds > 0) {
                dur = curTrk.duration_seconds;
            } else if (this._pendingResumeDuration > 0) {
                dur = this._pendingResumeDuration;
            }

            let notifiedOnRestore = false;
            if (!markAsNewSave) {
                try {
                    const prevRaw = localStorage.getItem("soundstash_saved_playback_session");
                    if (prevRaw) {
                        const prev = JSON.parse(prevRaw);
                        if (prev && prev.notifiedOnRestore === true) {
                            notifiedOnRestore = true;
                        }
                    }
                } catch (_) {}
            }

            const isAllCollection = (albPath === "system:all-collection");
            let savedPlaylist = [];
            let savedIndex = this.currentIndex;

            if (this.playlist.length <= 400) {
                savedPlaylist = this.playlist.map(t => this._serializeTrackForSession(t));
            } else {
                const halfWin = 100;
                const startWin = Math.max(0, this.currentIndex - halfWin);
                const endWin = Math.min(this.playlist.length, startWin + 200);
                savedPlaylist = this.playlist.slice(startWin, endWin).map(t => this._serializeTrackForSession(t));
                savedIndex = this.currentIndex - startWin;
            }

            const sessionPayload = {
                version: 1,
                savedAt: Date.now(),
                notifiedOnRestore: notifiedOnRestore,
                currentAlbum: {
                    title: this.currentAlbum.title || "",
                    artist: this.currentAlbum.artist || "",
                    year: this.currentAlbum.year || "",
                    genre: this.currentAlbum.genre || "",
                    cover_url: this.currentAlbum.cover_url || "/static/placeholder-cover.svg",
                    path: albPath,
                    is_collection: Boolean(this.currentAlbum.is_collection),
                    is_playlist: Boolean(this.currentAlbum.is_playlist),
                    is_video: Boolean(this.currentAlbum.is_video),
                    is_concert: Boolean(this.currentAlbum.is_concert)
                },
                currentTrack: this._serializeTrackForSession(curTrk),
                targetTrackPath: curTrk.filepath || curTrk.path || "",
                targetTrackId: curTrk.id || "",
                playlist: savedPlaylist,
                currentIndex: savedIndex,
                isAllCollection: isAllCollection,
                fullPlaylistLength: this.playlist.length,
                currentTime: Math.round(curTime * 100) / 100,
                duration: Math.round(dur * 100) / 100,
                isShuffle: Boolean(this.isShuffle),
                repeatMode: this.repeatMode || "all",
                isUserPlaylistActive: Boolean(this.isUserPlaylistActive),
                librarySource: this.librarySource || "library",
                playbackOrigin: this.playbackOrigin || null,
                userQueue: (this.userQueue || []).slice(0, 50).map(t => this._serializeTrackForSession(t))
            };

            localStorage.setItem("soundstash_saved_playback_session", JSON.stringify(sessionPayload));
        } catch (err) {
            console.warn("[PlaybackResume] Impossible de sauvegarder la session:", err);
        }
    },

    clearSavedPlaybackSession() {
        this._pendingResumeSeekTime = 0;
        this._pendingResumeDuration = 0;
        this._isRestoringSavedSession = false;
        this._showResumeNotificationOnLoad = false;
        this._pendingAllCollectionHydration = false;
        try {
            localStorage.removeItem("soundstash_saved_playback_session");
        } catch (_) {}
    },

    restoreSavedPlaybackSession() {
        try {
            const raw = localStorage.getItem("soundstash_saved_playback_session");
            if (!raw) return false;
            const saved = JSON.parse(raw);
            if (!saved) return false;

            if (saved.isRadio && saved.currentRadio) {
                this.isRadioPlaying = true;
                this.currentRadio = saved.currentRadio;
                this.currentAlbum = null;
                this.playlist = [];
                this.activePlaylist = [];
                this.currentIndex = -1;
                this.isPlaying = false;
                this._isRestoringSavedSession = true;
                this._showResumeNotificationOnLoad = !saved.notifiedOnRestore;
                this.playbackOrigin = { type: "radios", view: "radios" };

                const rad = saved.currentRadio;
                let logo = rad.favicon;
                if (!logo || logo.includes("radio_placeholder") || logo.includes("upload.wikimedia.org")) {
                    if (window.RadioManager && typeof window.RadioManager.getProceduralStationCover === "function") {
                        logo = window.RadioManager.getProceduralStationCover(rad.name, rad.tags, rad.country);
                    } else {
                        logo = "/static/assets/radio_placeholder.svg";
                    }
                }
                const stationName = rad.name || "Radio Web";
                const metaSubtitle = rad.sub_label
                    ? (rad.sub_label_type === 'location' ? `${rad.sub_label} • ${rad.country || "Direct"}` : `${rad.sub_label}`)
                    : (rad.tags || rad.country || "Flux en direct");

                const miniThumb = document.getElementById("mini-player-thumb");
                const miniTitle = document.getElementById("mini-player-title");
                const miniArtist = document.getElementById("mini-player-artist");
                if (miniThumb) miniThumb.src = logo;
                if (miniTitle) miniTitle.textContent = stationName;
                if (miniArtist) miniArtist.textContent = metaSubtitle;

                const pCover = document.getElementById("player-cover-img");
                const pFmt = document.getElementById("player-format-badge");
                const pTitle = document.getElementById("player-track-title");
                const pArtist = document.getElementById("player-track-artist");
                const pAlbum = document.getElementById("player-track-album");
                if (pCover) pCover.src = logo;
                if (pFmt) pFmt.textContent = rad.codec ? (rad.codec + (rad.bitrate ? " " + rad.bitrate + "k" : "")) : "RADIO";
                if (pTitle) pTitle.textContent = stationName;
                if (pArtist) pArtist.textContent = metaSubtitle;
                if (pAlbum) pAlbum.textContent = "Contrôle du direct • Timeshift 30 min";

                if (window.RadioManager) {
                    window.RadioManager.state.currentStation = rad;
                    window.RadioManager.state.isPlaying = false;
                }

                this.showPlayerBar();
                this.updatePlayStateUI();
                this.updateMiniDockVisibility();
                this.syncSystemMediaState();
                this.renderPlayerTab();

                setTimeout(() => {
                    if (this._showResumeNotificationOnLoad && !this._hasPlayedInCurrentRun) {
                        this._showResumeNotificationOnLoad = false;
                        if (typeof showToast === "function") {
                            showToast(`Session précédente : « ${stationName} » prête. Appuyez sur ▶ ou Espace pour écouter.`, "info", 5000);
                        }
                    }
                }, 1200);

                return true;
            }

            if (!saved.currentAlbum || !Array.isArray(saved.playlist) || saved.playlist.length === 0) {
                return false;
            }

            const idx = Math.max(0, Math.min(saved.currentIndex || 0, saved.playlist.length - 1));
            const trk = saved.playlist[idx] || saved.currentTrack;
            if (!trk) return false;

            const isVideo = Boolean(
                trk.type === "video" ||
                trk.is_video ||
                (trk.filepath && /\.(mp4|mkv|webm)$/i.test(trk.filepath)) ||
                (trk.path && /\.(mp4|mkv|webm)$/i.test(trk.path))
            );
            if (isVideo) return false;

            const trkPath = trk.filepath || trk.path || "";
            const streamUrl = trk.stream_url || (trkPath ? `/api/audio/stream-local?path=${encodeURIComponent(trkPath)}` : "");
            if (!streamUrl) return false;

            this.currentAlbum = saved.currentAlbum;
            this.playlist = saved.playlist.slice();
            this.activePlaylist = saved.playlist.slice();
            this.currentIndex = idx;
            this.currentTrack = trk;
            this.activeAlbumPath = saved.currentAlbum.path || null;
            this.isUserPlaylistActive = Boolean(saved.isUserPlaylistActive);
            this.playbackOrigin = saved.playbackOrigin || null;
            this.playbackContext = {
                album: this.currentAlbum,
                playlist: this.playlist.slice(),
                currentIndex: idx
            };

            if (typeof saved.isShuffle === "boolean") {
                this.isShuffle = saved.isShuffle;
                this.updateShuffleUI();
            }
            if (saved.repeatMode && ["none", "all", "one"].includes(saved.repeatMode)) {
                this.repeatMode = saved.repeatMode;
                this.updateRepeatUI();
            }
            if (Array.isArray(saved.userQueue) && saved.userQueue.length > 0) {
                this.userQueue = saved.userQueue;
                this.updateQueueBadges();
            }

            if (saved.isAllCollection || (this.currentAlbum.path === "system:all-collection" && saved.fullPlaylistLength > this.playlist.length)) {
                this._pendingAllCollectionHydration = true;
                this._restoredTargetTrackPath = saved.targetTrackPath || trkPath;
                this._restoredTargetTrackId = saved.targetTrackId || trk.id || "";
            }

            const savedTime = (typeof saved.currentTime === "number" && saved.currentTime > 0) ? saved.currentTime : 0;
            const savedDur = (typeof saved.duration === "number" && saved.duration > 0) ? saved.duration : (trk.duration_seconds || 0);

            this._pendingResumeSeekTime = savedTime;
            this._pendingResumeDuration = savedDur;
            this._isRestoringSavedSession = true;
            this._showResumeNotificationOnLoad = (saved.notifiedOnRestore !== true);
            this.isPlaying = false;

            this.audio.preload = "metadata";
            this.audio.src = streamUrl;
            this.audio.load();

            if (typeof this.syncNowPlayingAlbumForTrack === "function") {
                this.syncNowPlayingAlbumForTrack(trk);
            } else {
                this.updateCurrentTrackUI(trk);
                this.renderPlayerTab();
                this.updatePlayStateUI();
            }
            this.updateDurationUI();
            this.updateProgressUI();
            return true;
        } catch (err) {
            console.warn("[PlaybackResume] Erreur lors de la restauration de la session:", err);
            return false;
        }
    },

    hydrateRestoredAllCollection() {
        if (!this._pendingAllCollectionHydration) return;
        if (!this.currentAlbum || this.currentAlbum.path !== "system:all-collection") {
            this._pendingAllCollectionHydration = false;
            return;
        }
        if (!this.allCatalog || !Array.isArray(this.allCatalog.albums) || this.allCatalog.albums.length === 0) {
            return;
        }
        this._pendingAllCollectionHydration = false;

        const tracks = [];
        for (const alb of this.allCatalog.albums) {
            const cover = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`;
            const albTitle = alb.title || "";
            const albArtist = alb.artist || "";
            const albPath = alb.path || "";
            for (let idx = 0; idx < (alb.tracks || []).length; idx++) {
                const t = alb.tracks[idx];
                const fp = t.filepath || t.path || "";
                tracks.push({
                    id: `collection-${albPath}-${idx}`,
                    type: "audio",
                    title: t.title || `Piste ${idx + 1}`,
                    artist: t.artist || albArtist,
                    album: t.album || albTitle,
                    album_path: albPath,
                    duration: t.duration || "--:--",
                    duration_seconds: t.duration_seconds || 0,
                    path: fp,
                    filepath: fp,
                    rel_path: fp,
                    stream_url: t.stream_url || `/api/audio/stream-local?path=${encodeURIComponent(fp)}`,
                    cover_url: cover,
                    thumbnail_url: cover,
                    track_number: t.track_number || (idx + 1),
                    format: t.format || "M4A"
                });
            }
        }
        if (tracks.length === 0) return;

        const targetPath = (this._restoredTargetTrackPath || "").replace(/\\/g, "/").toLowerCase();
        const targetId = this._restoredTargetTrackId || "";
        let foundIdx = -1;
        if (targetPath) {
            foundIdx = tracks.findIndex(t => String(t.filepath || t.path || "").replace(/\\/g, "/").toLowerCase() === targetPath);
        }
        if (foundIdx === -1 && targetId) {
            foundIdx = tracks.findIndex(t => t.id === targetId);
        }
        if (foundIdx === -1 && this.currentTrack && this.currentTrack.title) {
            foundIdx = tracks.findIndex(t => t.title === this.currentTrack.title && t.artist === this.currentTrack.artist);
        }
        if (foundIdx === -1) foundIdx = 0;

        this.playlist = tracks;
        this.activePlaylist = tracks.slice();
        this.currentIndex = foundIdx;
        this.currentTrack = tracks[foundIdx];
        if (this.playbackContext) {
            this.playbackContext.playlist = tracks.slice();
            this.playbackContext.currentIndex = foundIdx;
        }
        if (this.currentAlbum) {
            this.currentAlbum.artist = `${this.allCatalog.albums.length} albums • ${tracks.length} pistes`;
        }
        this.renderPlayerTab();
    },

    playQueueTrack(track) {
        if (!track) return;
        // Stopper proprement toute Radio Web active avant de démarrer une piste de file / Jukebox
        if (this.isRadioPlaying) {
            this.isRadioPlaying = false;
            this.currentRadio = null;
            fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
            if (window.RadioManager && typeof window.RadioManager.stopStatusPolling === "function") {
                window.RadioManager.stopStatusPolling();
            }
        }
        // Mémoriser le contexte d'origine pour un retour propre si piste manuelle (hors Mix continu)
        if (track.autoMix) {
            this._localMixSingleSeed = true;
        } else if (!this.playbackContext && !this._localMixSingleSeed && this.currentAlbum && Array.isArray(this.playlist) && this.playlist.length > 0 && this.currentIndex >= 0) {
            this.playbackContext = {
                album: this.currentAlbum,
                playlist: this.playlist.slice(),
                currentIndex: this.currentIndex
            };
        }
        this.currentTrackIsFromQueue = true;
        this.currentQueueTrack = track;
        this.currentTrack = track;
        this.currentTrackPlayLogged = false;
        this.isPlaying = true;

        const isVideo = Boolean(
            track.type === "video" ||
            track.is_video ||
            (track.filepath && /\.(mp4|mkv|webm)$/i.test(track.filepath)) ||
            (track.rel_path && /\.(mp4|mkv|webm)$/i.test(track.rel_path))
        );

        if (isVideo) {
            window._savedAudioStateBeforeVideo = null;
            this.isPlaying = true;
            if (this.audio) {
                this.audio.pause();
            }
            this.updateCurrentTrackUI(track);
            this.updatePlayStateUI();
            let vidPath = track.filepath || track.path || track.rel_path || "";
            const isConc = Boolean(track.is_concert || (vidPath && (vidPath.toLowerCase().includes('[concert]') || vidPath.toLowerCase().includes('/concerts/') || vidPath.toLowerCase().includes('\\concerts\\'))));
            if (typeof openLocalVideoModal === "function") {
                openLocalVideoModal({
                    title: track.title,
                    artist: track.artist,
                    path: vidPath,
                    rel_path: track.rel_path || vidPath,
                    is_concert: isConc,
                    thumbnail: track.cover_url || (vidPath ? `/api/videos/thumbnail?path=${encodeURIComponent(vidPath)}` : ""),
                    isPlaylistTrack: true
                });
            }
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
            this.syncSystemMediaState();
            return;
        }

        // Lecture Audio classique : fermer toute vidéo active
        if (window.closeVideoModal && (window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active") || (document.getElementById("video-modal-player") && !document.getElementById("video-modal-player").paused))) {
            window.closeVideoModal(true);
        }

        const startPlayback = () => {
            if (window.AudioGapless) window.AudioGapless.cancel("queue_track");
            if (typeof this.applyLufsForTrack === "function") {
                this.applyLufsForTrack(track);
            }
            if (window.LyricsViewer && typeof window.LyricsViewer.loadForTrack === "function") {
                window.LyricsViewer.loadForTrack(track);
            }
            let streamUrl = track.stream_url || "";
            if (!streamUrl && track.is_online && track.video_id) {
                streamUrl = `/api/stream?id=${encodeURIComponent(track.video_id)}`;
            }
            if (!streamUrl && (track.filepath || track.path)) {
                streamUrl = `/api/audio/stream-local?path=${encodeURIComponent(track.filepath || track.path)}`;
            }
            if (streamUrl.includes("/api/stream?id=") && !streamUrl.includes("&_t=")) {
                streamUrl += `&_t=${Date.now()}`;
            }
            this.audio.src = streamUrl;
            this.audio.load();
            AudioFader.fadeIn(this.audio, this.isMuted ? 0 : this.volume, 500);
            this.audio.play().catch(e => console.warn("Lecture queue:", e));
        };

        if (this.isPlaying && this.audio && !this.audio.paused && AudioFader.enabled) {
            AudioFader.fadeOut(this.audio, 280).then((completed) => {
                if (completed !== false) startPlayback();
            });
        } else {
            startPlayback();
        }

        if (typeof this.syncNowPlayingAlbumForTrack === "function") {
            this.syncNowPlayingAlbumForTrack(track);
        } else {
            this.updateCurrentTrackUI(track);
            this.updatePlayStateUI();
        }
        if (typeof this.refreshNowPlayingIfVisible === "function") {
            this.refreshNowPlayingIfVisible();
        }
        this.showPlayerBar();
        this.updateMiniDockVisibility();
        if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
            this.renderQueueDrawer();
        }
        if (typeof this.updateActiveTrackInAllContainer === "function") {
            this.updateActiveTrackInAllContainer();
        }
        this.syncSystemMediaState();
        if (window.LocalMixManager) window.LocalMixManager.onTrackStarted(track);
        if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && typeof window.AmbientVisualizer.syncState === "function") {
            window.AmbientVisualizer.syncState();
        }
    },

    enqueueVideo(videoItem, playNext = false) {
        if (!videoItem) return;
        const vidPath = videoItem.filepath || videoItem.path || videoItem.rel_path || "";
        const relPath = videoItem.rel_path || vidPath;
        const isConc = Boolean(
            videoItem.is_concert ||
            videoItem.video_type === "concert" ||
            (videoItem.duration_seconds && videoItem.duration_seconds >= 1200) ||
            (vidPath && (vidPath.toLowerCase().includes('[concert]') || vidPath.toLowerCase().includes('/concerts/') || vidPath.toLowerCase().includes('\\concerts\\'))) ||
            (videoItem.title && (videoItem.title.toLowerCase().includes(' en concert') || videoItem.title.toLowerCase().includes('full concert') || videoItem.title.toLowerCase().includes('live at') || videoItem.title.toLowerCase().includes('arena tour')))
        );
        const thumbUrl = videoItem.thumbnail || videoItem.thumbnail_url || `/api/videos/thumbnail?path=${encodeURIComponent(relPath || vidPath)}`;
        const durStr = videoItem.duration_str || (videoItem.duration_seconds ? formatTime(videoItem.duration_seconds) : (videoItem.duration || "--:--"));

        const queueItem = {
            title: videoItem.title || "Clip Vidéo",
            artist: videoItem.artist || "Artiste inconnu",
            album: isConc ? "Concert Vidéo" : "Clip Vidéo",
            year: videoItem.year || "",
            filepath: vidPath,
            rel_path: relPath,
            duration: durStr,
            duration_seconds: videoItem.duration_seconds || 0,
            format: "MP4",
            track_number: "",
            cover_url: thumbUrl,
            album_path: "",
            stream_url: `/api/videos/stream?path=${encodeURIComponent(relPath || vidPath)}`,
            type: "video",
            is_video: true,
            is_concert: isConc
        };

        const isAudioPlaying = this.isPlaying && this.audio && !this.audio.paused;
        const isVideoPlaying = (window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active") || (document.getElementById("video-modal-player") && !document.getElementById("video-modal-player").paused));

        if (!isAudioPlaying && !isVideoPlaying) {
            this.userQueue.push(queueItem);
            this.updateQueueBadges();
            this.playNext();
            showToast(`▶ Lecture de « ${queueItem.title} »`, "info");
            return;
        }

        if (playNext) {
            this.userQueue.unshift(queueItem);
            showToast(`Clip « ${queueItem.title} » sera lu ensuite`, "info");
        } else {
            this.userQueue.push(queueItem);
            showToast(`Clip « ${queueItem.title} » ajouté à la file d'attente`, "info");
        }

        this.updateQueueBadges();
        if (this.isQueueDrawerOpen) this.renderQueueDrawer();
    },

    enqueueTrack(track, album = null, playNext = false) {
        if (!track) return;
        const alb = album || this.currentAlbum || {};
        const fp = track.filepath || track.path || "";
        const isVideo = Boolean(
            track.type === "video" ||
            track.is_video ||
            (fp && /\.(mp4|mkv|webm)$/i.test(fp)) ||
            (track.rel_path && /\.(mp4|mkv|webm)$/i.test(track.rel_path))
        );
        if (isVideo) {
            return this.enqueueVideo({
                title: track.title,
                artist: track.artist || alb.artist,
                path: fp,
                filepath: fp,
                rel_path: track.rel_path || "",
                duration: track.duration,
                duration_seconds: track.duration_seconds,
                is_concert: Boolean(track.is_concert),
                thumbnail: track.cover_url || track.thumbnail_url
            }, playNext);
        }

        const queueItem = {
            title: track.title || "Piste",
            artist: track.artist || alb.artist || "Artiste inconnu",
            album: alb.title || "Album",
            year: alb.year || "",
            genre: track.genre || alb.genre || "",
            filepath: fp,
            duration: track.duration || "--:--",
            format: track.format || "M4A",
            track_number: track.track_number || "",
            cover_url: alb.cover_url || (alb.path ? `/api/audio/cover?path=${encodeURIComponent(alb.path)}` : "/static/placeholder-cover.svg"),
            album_path: alb.path || "",
            stream_url: track.stream_url || `/api/audio/stream-local?path=${encodeURIComponent(fp)}`,
            autoMix: false
        };

        if (!this.isPlaying && !this.audio.src) {
            this.userQueue.push(queueItem);
            this.updateQueueBadges();
            this.playNext();
            showToast(`▶ Lecture de « ${queueItem.title} »`, "info");
            return;
        }

        if (playNext) {
            this.userQueue.unshift(queueItem);
            showToast(`« ${queueItem.title} » sera lu ensuite`, "info");
        } else {
            const firstAutoIdx = this.userQueue.findIndex(it => Boolean(it && it.autoMix));
            if (firstAutoIdx >= 0) {
                this.userQueue.splice(firstAutoIdx, 0, queueItem);
            } else {
                this.userQueue.push(queueItem);
            }
            showToast(`« ${queueItem.title} » ajouté à la file d'attente`, "info");
        }

        this.updateQueueBadges();
        if (this.isQueueDrawerOpen) this.renderQueueDrawer();
        if (window.LocalMixManager) window.LocalMixManager.onQueueMutated();
    },

    async enqueueAlbum(albumPath, playNext = false) {
        if (!albumPath) return;
        try {
            const res = await fetch(`/api/album/info?path=${encodeURIComponent(albumPath)}`);
            if (!res.ok) throw new Error("Album introuvable");
            const info = await res.json();
            const folderName = albumPath.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "Album";
            const albMatch = this.libraryAlbums ? this.libraryAlbums.find(a => a.path === albumPath) : null;
            const coverUrl = (albMatch && albMatch.cover_url) || (info && info.cover_url) || `/api/audio/cover?path=${encodeURIComponent(albumPath)}${albMatch && albMatch.mtime ? `&v=${Math.floor(albMatch.mtime)}` : ''}`;
            const rawTracks = (info.tracks || []).slice().sort((a, b) => (parseInt(a.track_number, 10) || 0) - (parseInt(b.track_number, 10) || 0));

            if (rawTracks.length === 0) {
                showToast("Aucune piste trouvée dans cet album.", "warning");
                return;
            }

            const items = rawTracks.map(t => {
                const fp = t.filepath || t.path || "";
                const ext = fp.substring(fp.lastIndexOf(".")).toUpperCase().replace(".", "");
                return {
                    title: t.title || t.filename || "Piste",
                    artist: t.artist || info.album_artist || "Artiste inconnu",
                    album: info.album_name || folderName,
                    year: info.year || "",
                    filepath: fp,
                    duration: t.duration || "--:--",
                    format: ext || "M4A",
                    track_number: t.track_number || "",
                    cover_url: coverUrl,
                    album_path: albumPath,
                    stream_url: `/api/audio/stream-local?path=${encodeURIComponent(fp)}`
                };
            });

            if (!this.isPlaying && !this.audio.src) {
                this.loadAlbum(albumPath, { autoPlay: true, isCollection: (this.librarySource === "library"), switchView: false });
                showToast(`▶ Lecture de l'album « ${info.album_name || folderName} »`, "info");
                return;
            }

            if (playNext) {
                this.userQueue.unshift(...items);
                showToast(`Album « ${info.album_name || folderName} » (${items.length} titres) sera lu ensuite`, "info");
            } else {
                this.userQueue.push(...items);
                showToast(`Album « ${info.album_name || folderName} » (${items.length} titres) ajouté à la file`, "info");
            }

            this.updateQueueBadges();
            if (this.isQueueDrawerOpen) this.renderQueueDrawer();
        } catch (err) {
            console.error("Erreur enqueueAlbum:", err);
            showToast("Impossible d'ajouter l'album à la file : " + err.message, "danger");
        }
    },

    removeFromQueue(index) {
        if (index >= 0 && index < this.userQueue.length) {
            const removed = this.userQueue.splice(index, 1)[0];
            this.updateQueueBadges();
            this.renderQueueDrawer();
            if (window.LocalMixManager) window.LocalMixManager.onQueueMutated(removed);
            if (window.RemoteBridge && typeof window.RemoteBridge.pushState === "function") {
                window.RemoteBridge.pushState(true);
            }
            if (removed) showToast(`Morceau retiré de la file`, "info");
        }
    },

    moveQueueItem(fromIndex, toIndex) {
        if (fromIndex < 0 || fromIndex >= this.userQueue.length || toIndex < 0 || toIndex >= this.userQueue.length) return;
        const item = this.userQueue.splice(fromIndex, 1)[0];
        if (item && item.autoMix) {
            item.autoMix = false;
            delete item.autoMixReason;
            delete item.reason;
        }
        this.userQueue.splice(toIndex, 0, item);
        this.renderQueueDrawer();
        if (window.LocalMixManager) window.LocalMixManager.syncUI();
    },

    clearQueue() {
        if (window.LocalMixManager && typeof window.LocalMixManager.isControlsLocked === "function" && window.LocalMixManager.isControlsLocked()) {
            return;
        }
        if (!this.userQueue || this.userQueue.length === 0) return;
        this.userQueue = [];
        this.updateQueueBadges();
        this.renderQueueDrawer();
        if (window.LocalMixManager) window.LocalMixManager.onQueueMutated();
        showToast("File d'attente vidée", "info");
    },

    updateQueueBadges() {
        const count = this.userQueue ? this.userQueue.length : 0;
        const countStr = count > 99 ? "99+" : String(count);

        const barBadge = document.getElementById("bar-queue-badge");
        const mainBadge = document.getElementById("main-queue-badge");
        const drawerTotal = document.getElementById("queue-drawer-total-count");
        const clearBtn = document.getElementById("queue-clear-btn");

        if (barBadge) {
            barBadge.textContent = countStr;
            barBadge.style.display = count > 0 ? "inline-flex" : "none";
        }
        if (mainBadge) {
            mainBadge.textContent = countStr;
            mainBadge.style.display = count > 0 ? "inline-flex" : "none";
        }
        if (drawerTotal) {
            drawerTotal.textContent = `${count} titre${count > 1 ? "s" : ""}`;
        }
        if (clearBtn) {
            const mixLocked = Boolean(
                window.LocalMixManager &&
                typeof window.LocalMixManager.isControlsLocked === "function" &&
                window.LocalMixManager.isControlsLocked()
            );
            clearBtn.disabled = (count === 0) || mixLocked;
            clearBtn.setAttribute("aria-disabled", String(clearBtn.disabled));
            clearBtn.classList.toggle("is-disabled-by-mix", mixLocked);
            const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
            const lockedTitle = tk ? tk("localMix.control.clearQueueLocked") : "Coupez le Mix local pour vider la file";
            const defaultTitle = clearBtn.dataset.defaultTitle || clearBtn.getAttribute("title") || "Vider toute la file d'attente";
            if (!clearBtn.dataset.defaultTitle) clearBtn.dataset.defaultTitle = defaultTitle;
            clearBtn.title = mixLocked ? lockedTitle : clearBtn.dataset.defaultTitle;
            clearBtn.setAttribute("aria-label", clearBtn.title);
        }
    },

    openQueueDrawer(opts = {}) {
        if (window.RemoteDrawer && typeof window.RemoteDrawer.isOpen === "function" && window.RemoteDrawer.isOpen()) {
            window.RemoteDrawer.close();
        }
        if (this._queueCloseHideTimer) {
            clearTimeout(this._queueCloseHideTimer);
            this._queueCloseHideTimer = null;
        }
        if (this._queueOpenRafId) {
            cancelAnimationFrame(this._queueOpenRafId);
            this._queueOpenRafId = null;
        }
        this.isQueueDrawerOpen = true;
        this.queueDrawerOpenedByEdge = Boolean(opts && opts.openedByEdge === true);
        if (window.FullscreenEdgeDrawers && typeof window.FullscreenEdgeDrawers.onDrawerOpened === "function") {
            window.FullscreenEdgeDrawers.onDrawerOpened("right", this.queueDrawerOpenedByEdge);
        }
        document.body.classList.add("queue-drawer-open");
        const edgeHandle = document.getElementById("queue-edge-handle");
        if (edgeHandle) edgeHandle.setAttribute("aria-expanded", "true");
        const drawer = document.getElementById("player-queue-drawer");
        const backdrop = document.getElementById("player-queue-drawer-backdrop");
        // Construire le contenu AVANT d'engager la transition GPU pour éviter les frames sautées
        this.renderQueueDrawer();
        if (backdrop) {
            backdrop.style.display = "block";
        }
        if (drawer) {
            drawer.style.display = "flex";
            // Commit synchrone de la position fermée (translate3d(100%, 0, 0)) avant de lancer la transition GPU
            void drawer.offsetWidth;
        }
        this._queueOpenRafId = requestAnimationFrame(() => {
            this._queueOpenRafId = null;
            if (!this.isQueueDrawerOpen) return;
            if (backdrop) backdrop.classList.add("active");
            if (drawer) drawer.classList.add("open");
        });
    },

    closeQueueDrawer() {
        if (this._queueOpenRafId) {
            cancelAnimationFrame(this._queueOpenRafId);
            this._queueOpenRafId = null;
        }
        if (this._queueCloseHideTimer) {
            clearTimeout(this._queueCloseHideTimer);
            this._queueCloseHideTimer = null;
        }
        this.isQueueDrawerOpen = false;
        this.queueDrawerOpenedByEdge = false;
        if (window.FullscreenEdgeDrawers && typeof window.FullscreenEdgeDrawers.onDrawerClosed === "function") {
            window.FullscreenEdgeDrawers.onDrawerClosed("right");
        }
        document.body.classList.remove("queue-drawer-open");
        const edgeHandle = document.getElementById("queue-edge-handle");
        if (edgeHandle) edgeHandle.setAttribute("aria-expanded", "false");
        const drawer = document.getElementById("player-queue-drawer");
        const backdrop = document.getElementById("player-queue-drawer-backdrop");
        if (backdrop) backdrop.classList.remove("active");
        if (drawer) drawer.classList.remove("open");
        this._queueCloseHideTimer = setTimeout(() => {
            this._queueCloseHideTimer = null;
            if (this.isQueueDrawerOpen) return;
            if (backdrop) backdrop.style.display = "none";
            if (drawer) drawer.style.display = "none";
        }, 360);
    },

    toggleQueueDrawer() {
        if (this.isQueueDrawerOpen) {
            this.closeQueueDrawer();
        } else {
            this.openQueueDrawer({ openedByEdge: false });
        }
    },

    renderQueueDrawer() {
        const drawer = document.getElementById("player-queue-drawer");
        if (!drawer || !this.isQueueDrawerOpen) return;

        // 1. En-tête : Badge et bouton vider
        const totalCount = document.getElementById("queue-drawer-total-count");
        const clearBtn = document.getElementById("queue-clear-btn");
        const count = this.userQueue ? this.userQueue.length : 0;
        if (totalCount) totalCount.textContent = `${count} titre${count > 1 ? "s" : ""}`;
        if (clearBtn) clearBtn.disabled = (count === 0);

        // 2. Section "En cours de lecture"
        const curCard = document.getElementById("queue-current-card");
        if (curCard) {
            if (this.isRadioPlaying && this.currentRadio) {
                const st = this.currentRadio;
                const np = window.RadioManager?.state?.nowPlaying;
                const title = (np && (np.title || np.raw)) ? (np.title || np.raw) : (st.name || "Radio Web");
                const artist = (np && np.artist) ? np.artist : (st.sub_label ? `${st.sub_label} • ${st.name}` : (st.country || "Radio en direct"));
                let cover = st.favicon;
                if (!cover || cover.includes("radio_placeholder") || cover.includes("wikimedia.org") || cover.includes("wikipedia.org")) {
                    if (window.RadioManager && typeof window.RadioManager.getProceduralStationCover === "function") {
                        cover = window.RadioManager.getProceduralStationCover(st.name, st.tags, st.country);
                    } else {
                        cover = "/static/assets/radio_placeholder.svg";
                    }
                }
                const originLabel = "EN DIRECT • Flux Web" + (st.codec ? ` • ${st.codec.toUpperCase()} ${st.bitrate ? st.bitrate + 'k' : ''}` : "");

                curCard.classList.remove("is-empty");
                curCard.classList.add("clickable");
                curCard.setAttribute("role", "button");
                curCard.setAttribute("tabindex", "0");
                curCard.setAttribute("title", "Aller à la station en direct (Raccourci: N)");
                curCard.innerHTML = `
                    <img class="queue-item-thumb" src="${cover}" alt="Cover" onerror="window.handleCoverError ? window.handleCoverError(this) : (this.src='/static/assets/radio_placeholder.svg');">
                    <div class="queue-item-info">
                        <div class="queue-item-title">${escapeHtml(title)}</div>
                        <div class="queue-item-artist">${escapeHtml(artist)}</div>
                        <div class="queue-item-origin" style="color: var(--accent, #89b4fa); font-weight: 600;">
                            ${escapeHtml(originLabel)}
                        </div>
                    </div>
                    <span class="player-equalizer-bars" style="display: ${this.isPlaying ? "inline-flex" : "none"};">
                        <span class="player-equalizer-bar"></span>
                        <span class="player-equalizer-bar"></span>
                        <span class="player-equalizer-bar"></span>
                    </span>
                `;
                curCard.onclick = () => {
                    if (typeof this.closeQueueDrawer === "function") {
                        this.closeQueueDrawer();
                    }
                    if (typeof window.goToNowPlaying === "function") {
                        window.goToNowPlaying();
                    }
                };
                curCard.onkeydown = (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        if (typeof this.closeQueueDrawer === "function") {
                            this.closeQueueDrawer();
                        }
                        if (typeof window.goToNowPlaying === "function") {
                            window.goToNowPlaying();
                        }
                    }
                };
            } else {
                let currentTrack = null;
                let isQueueTrack = Boolean(this.currentTrackIsFromQueue && this.currentQueueTrack);
                if (isQueueTrack) {
                    currentTrack = this.currentQueueTrack;
                } else if (this.activePlaylist && this.activePlaylist[this.currentIndex]) {
                    currentTrack = this.activePlaylist[this.currentIndex];
                } else if (this.playlist && this.playlist[this.currentIndex]) {
                    currentTrack = this.playlist[this.currentIndex];
                }

                if (currentTrack) {
                    const cover = currentTrack.cover_url || (this.currentAlbum ? this.currentAlbum.cover_url : "/static/placeholder-cover.svg");
                    const albumTitle = currentTrack.album || (this.currentAlbum ? this.currentAlbum.title : "");
                    curCard.classList.remove("is-empty");
                    curCard.classList.add("clickable");
                    curCard.setAttribute("role", "button");
                    curCard.setAttribute("tabindex", "0");
                    curCard.setAttribute("title", "Aller au morceau en cours d'écoute (Raccourci: N)");
                    curCard.innerHTML = `
                        <img class="queue-item-thumb" src="${cover}" alt="Cover" onerror="window.handleCoverError(this);">
                        <div class="queue-item-info">
                            <div class="queue-item-title">${escapeHtml(currentTrack.title || "Titre inconnu")}</div>
                            <div class="queue-item-artist">${escapeHtml(currentTrack.artist || "Artiste inconnu")}</div>
                            <div class="queue-item-origin">
                                ${currentTrack.requested_by
                                    ? `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("smartphone", 12) : ""} ${escapeHtml(((window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("remote.jukebox.requestedBy") !== "remote.jukebox.requestedBy") ? window.I18n.tk("remote.jukebox.requestedBy") : "Demandé par {name}").replace("{name}", currentTrack.requested_by))}`
                                    : (isQueueTrack ? "★ Titre intercalé en priorité" : `Album : ${escapeHtml(albumTitle)}`)}
                            </div>
                        </div>
                        ${(window.LocalMixManager && window.LocalMixManager.isLocalAudioTrack(currentTrack)) ? `<button type="button" class="btn-queue-order btn-queue-current-mix btn-track-start-mix" data-i18n-title="localMix.action.startFromTrack" data-i18n-aria-label="localMix.action.startFromTrack" title="${escapeHtml(window.LocalMixManager.getStartMixTitle())}" aria-label="${escapeHtml(window.LocalMixManager.getStartMixTitle())}">${window.LocalMixManager.getStartMixIconSvg(13)}</button>` : ""}
                        <span class="player-equalizer-bars" style="display: ${this.isPlaying ? "inline-flex" : "none"};">
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                        </span>
                    `;
                    const curMixBtn = curCard.querySelector(".btn-queue-current-mix");
                    if (curMixBtn) {
                        curMixBtn.onclick = (e) => {
                            e.stopPropagation();
                            if (window.LocalMixManager) {
                                window.LocalMixManager.startMixFromTrack(currentTrack, this.nowPlayingDisplayAlbum || this.currentAlbum, { silentSwitchView: true });
                            }
                        };
                    }
                    curCard.onclick = (e) => {
                        if (e && e.target && e.target.closest("button")) return;
                        if (typeof this.closeQueueDrawer === "function") {
                            this.closeQueueDrawer();
                        }
                        if (typeof window.goToNowPlaying === "function") {
                            window.goToNowPlaying();
                        }
                    };
                    curCard.onkeydown = (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (typeof this.closeQueueDrawer === "function") {
                                this.closeQueueDrawer();
                            }
                            if (typeof window.goToNowPlaying === "function") {
                                window.goToNowPlaying();
                            }
                        }
                    };
                } else {
                    curCard.classList.remove("clickable");
                    curCard.classList.add("is-empty");
                    curCard.removeAttribute("role");
                    curCard.removeAttribute("tabindex");
                    curCard.removeAttribute("title");
                    curCard.onclick = null;
                    curCard.onkeydown = null;
                    curCard.innerHTML = `
                        <div class="text-muted" style="font-size: 0.85rem; padding: 6px 0;">
                            Aucun morceau en cours de lecture.
                        </div>
                    `;
                }
            }
        }

        // 3. Section "File prioritaire"
        const prioList = document.getElementById("queue-priority-list");
        const prioEmpty = document.getElementById("queue-priority-empty");
        const prioCount = document.getElementById("queue-priority-count");
        if (prioCount) prioCount.textContent = String(count);

        if (prioList && prioEmpty) {
            if (count === 0) {
                prioList.innerHTML = "";
                prioEmpty.style.display = "block";
            } else {
                prioEmpty.style.display = "none";
                let listHtml = "";
                this.userQueue.forEach((item, idx) => {
                    const isFirst = (idx === 0);
                    const isLast = (idx === count - 1);
                    const cover = item.cover_url || "/static/placeholder-cover.svg";
                    const isAuto = Boolean(item.autoMix);
                    const reasonText = (isAuto && window.LocalMixManager && typeof window.LocalMixManager.formatReason === "function")
                        ? window.LocalMixManager.formatReason(item.autoMixReason || item.reason)
                        : "";
                    const autoBadgeLabel = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk("localMix.badge.auto") : "Mix";
                    const keepTitle = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk("localMix.action.keepManualTitle") : "";
                    const reqBy = (item && typeof item.requested_by === "string" && item.requested_by.trim()) ? item.requested_by.trim() : "";
                    const reqTpl = (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("remote.jukebox.requestedBy") !== "remote.jukebox.requestedBy")
                        ? window.I18n.tk("remote.jukebox.requestedBy")
                        : "Demandé par {name}";
                    const reqBadgeText = reqBy ? reqTpl.replace("{name}", reqBy) : "";
                    listHtml += `
                        <div class="queue-track-item ${isAuto ? "is-automix" : ""} ${reqBy ? "is-jukebox-request" : ""}" data-qidx="${idx}">
                            <img class="queue-item-thumb" src="${cover}" alt="Cover" onerror="window.handleCoverError(this);">
                            <div class="queue-item-info">
                                <div class="queue-item-title-row">
                                    <div class="queue-item-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
                                    ${isAuto ? `<span class="queue-automix-badge" title="${escapeHtml(reasonText || autoBadgeLabel)}">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sparkles", 11) : ""} ${escapeHtml(autoBadgeLabel)}</span>` : ""}
                                </div>
                                <div class="queue-item-artist" title="${escapeHtml(item.artist || "")}">${escapeHtml(item.artist)}</div>
                                <div class="queue-item-origin" title="${escapeHtml(item.album || "Album")}">↳ ${escapeHtml(item.album || "Album")}</div>
                                ${reqBadgeText ? `<div class="queue-item-jukebox-row"><span class="queue-jukebox-badge" title="${escapeHtml(reqBadgeText)}">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("smartphone", 11) : ""}<span class="queue-jukebox-badge-text">${escapeHtml(reqBadgeText)}</span></span></div>` : ""}
                                ${isAuto && reasonText ? `<div class="queue-item-mix-reason" title="${escapeHtml(reasonText)}">${escapeHtml(reasonText)}</div>` : ""}
                            </div>
                            <div class="queue-item-actions">
                                ${isAuto ? `<button type="button" class="btn-queue-order btn-queue-keep" data-action="keep" data-qidx="${idx}" title="${escapeHtml(keepTitle)}">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("pin", 12) : ""}</button>` : ""}
                                <button type="button" class="btn-queue-order" data-action="up" data-qidx="${idx}" title="Monter" ${isFirst ? "disabled" : ""}>▲</button>
                                <button type="button" class="btn-queue-order" data-action="down" data-qidx="${idx}" title="Descendre" ${isLast ? "disabled" : ""}>▼</button>
                                <button type="button" class="btn-queue-remove" data-action="remove" data-qidx="${idx}" title="Retirer de la file">&times;</button>
                            </div>
                        </div>
                    `;
                });
                prioList.innerHTML = listHtml;

                // Listeners réorganisation et suppression
                prioList.querySelectorAll(".btn-queue-order").forEach(btn => {
                    btn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        const idx = parseInt(btn.getAttribute("data-qidx"), 10);
                        const act = btn.getAttribute("data-action");
                        if (act === "keep" && window.LocalMixManager) window.LocalMixManager.promoteToManual(idx);
                        else if (act === "up" && idx > 0) this.moveQueueItem(idx, idx - 1);
                        else if (act === "down" && idx < this.userQueue.length - 1) this.moveQueueItem(idx, idx + 1);
                    });
                });
                prioList.querySelectorAll(".btn-queue-remove").forEach(btn => {
                    btn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        const idx = parseInt(btn.getAttribute("data-qidx"), 10);
                        this.removeFromQueue(idx);
                    });
                });
                prioList.querySelectorAll(".queue-track-item").forEach(itemEl => {
                    itemEl.addEventListener("click", (e) => {
                        if (e.target.closest(".queue-item-actions")) return;
                        const idx = parseInt(itemEl.getAttribute("data-qidx"), 10);
                        if (idx >= 0 && idx < this.userQueue.length) {
                            const track = this.userQueue.splice(idx, 1)[0];
                            this.updateQueueBadges();
                            this.playQueueTrack(track);
                            this.renderQueueDrawer();
                        }
                    });
                });
            }
        }

        // 4. Section "Suite de l'album d'origine"
        const upList = document.getElementById("queue-upcoming-list");
        const upCount = document.getElementById("queue-upcoming-count");

        let basePlaylist = [];
        let baseIndex = -1;
        let baseAlbum = null;

        if (this.isRadioPlaying) {
            basePlaylist = [];
            baseIndex = -1;
            baseAlbum = null;
        } else if (this.playbackContext && this.playbackContext.album) {
            basePlaylist = this.playbackContext.playlist || [];
            baseIndex = this.playbackContext.currentIndex;
            baseAlbum = this.playbackContext.album;
        } else if (this.playlist && this.playlist.length > 0) {
            basePlaylist = this.playlist;
            baseIndex = this.currentIndex;
            baseAlbum = this.currentAlbum;
        }

        const upcomingTracks = (!this.isRadioPlaying && baseIndex >= 0 && baseIndex < basePlaylist.length - 1)
            ? basePlaylist.slice(baseIndex + 1)
            : [];

        if (upCount) upCount.textContent = this.isRadioPlaying ? "—" : String(upcomingTracks.length);

        if (upList) {
            if (this.isRadioPlaying) {
                upList.innerHTML = `
                    <div class="text-muted" style="font-size: 0.82rem; padding: 12px 14px; font-style: italic; display: flex; align-items: flex-start; gap: 10px; line-height: 1.4; background: rgba(255, 255, 255, 0.02); border-radius: 8px;">
                        <span class="ui-icon" style="flex-shrink: 0;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("radios", 16) : ""}</span>
                        <div>
                            <strong>Flux direct ininterrompu.</strong><br>
                            Les radios web n'ont pas de liste d'attente automatique. Vous pouvez ajouter des morceaux prioritaires dans <em>"À suivre"</em> ci-dessus à tout moment.
                        </div>
                    </div>
                `;
            } else if (upcomingTracks.length === 0) {
                upList.innerHTML = `
                    <div class="text-muted" style="font-size: 0.82rem; padding: 8px 10px; font-style: italic;">
                        ${baseAlbum ? "Dernière piste de l'album en cours (aucun titre restant)." : "Aucun album d'origine en cours."}
                    </div>
                `;
            } else {
                let upHtml = "";
                const cover = (baseAlbum && baseAlbum.cover_url) ? baseAlbum.cover_url : "/static/placeholder-cover.svg";
                upcomingTracks.slice(0, 8).forEach((trk, relIdx) => {
                    const absIdx = baseIndex + 1 + relIdx;
                    upHtml += `
                        <div class="queue-track-item" style="cursor: pointer;" title="Cliquer pour reprendre directement à ce titre" data-resume-idx="${absIdx}">
                            <img class="queue-item-thumb" src="${cover}" alt="Cover" onerror="window.handleCoverError(this);">
                            <div class="queue-item-info">
                                <div class="queue-item-title">${escapeHtml(trk.title)}</div>
                                <div class="queue-item-artist">${escapeHtml(trk.artist)}</div>
                            </div>
                            <span class="text-muted" style="font-size: 0.75rem; font-family: var(--font-mono);">${escapeHtml(trk.duration || "--:--")}</span>
                        </div>
                    `;
                });
                if (upcomingTracks.length > 8) {
                    upHtml += `
                        <div class="text-muted" style="font-size: 0.78rem; text-align: center; padding: 4px;">
                            + ${upcomingTracks.length - 8} autre(s) titre(s)...
                        </div>
                    `;
                }
                upList.innerHTML = upHtml;

                upList.querySelectorAll("[data-resume-idx]").forEach(item => {
                    item.addEventListener("click", () => {
                        const targetIdx = parseInt(item.getAttribute("data-resume-idx"), 10);
                        if (!isNaN(targetIdx)) {
                            this.currentTrackIsFromQueue = false;
                            this.currentQueueTrack = null;
                            if (this.playbackContext) {
                                this.currentAlbum = this.playbackContext.album;
                                this.playlist = this.playbackContext.playlist;
                                this.playbackContext.currentIndex = targetIdx;
                            }
                            this.renderPlayerTab();
                            this.playTrackAtIndex(targetIdx);
                            this.renderQueueDrawer();
                        }
                    });
                });
            }
        }
    },
});
