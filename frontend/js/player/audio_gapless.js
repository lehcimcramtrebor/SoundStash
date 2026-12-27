// =========================================================
// SoundStash v8.0 - Moteur de Lecture Sans Blanc (Gapless)
// Pré-charge la piste locale suivante sur un second deck <audio>
// connecté à la même chaîne Web Audio (EQ 10 bandes + LUFS + Analyser).
// =========================================================

(function () {
    const STORAGE_KEY = "soundstash_gapless_enabled";
    const VIDEO_EXT_RE = /\.(mp4|mkv|webm|avi|mov)$/i;

    function readSavedEnabled() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw === null) return true;
            return raw !== "false";
        } catch (e) {
            return true;
        }
    }

    const AudioGapless = {
        enabled: readSavedEnabled(),
        preloadWindowSec: 9,
        standbyDeck: null,
        preloaded: null,
        _boundDecks: new WeakSet(),

        setEnabled(flag) {
            const nextVal = Boolean(flag);
            this.enabled = nextVal;
            try {
                localStorage.setItem(STORAGE_KEY, String(nextVal));
            } catch (e) {}
            if (!nextVal) {
                this.cancel("disabled");
            }
            return this.enabled;
        },

        isLocalAudioTrack(track) {
            if (!track || typeof track !== "object") return false;
            if (track.type === "video" || track.is_video || track.is_concert) return false;
            const rawPath = String(track.filepath || track.path || "").trim();
            if (rawPath && VIDEO_EXT_RE.test(rawPath)) return false;

            const streamUrl = String(track.stream_url || "").trim();
            if (streamUrl) {
                if (streamUrl.includes("/api/audio/stream-local")) return true;
                if (streamUrl.includes("/api/stream") || streamUrl.includes("/api/radio/") || /^https?:\/\//i.test(streamUrl)) {
                    return false;
                }
            }
            return Boolean(rawPath);
        },

        buildLocalStreamUrl(track) {
            if (!track) return "";
            const existing = String(track.stream_url || "").trim();
            if (existing && existing.includes("/api/audio/stream-local")) {
                return existing;
            }
            const rawPath = String(track.filepath || track.path || "").trim();
            if (!rawPath) return "";
            return `/api/audio/stream-local?path=${encodeURIComponent(rawPath)}`;
        },

        _isVideoModalOrPlaybackActive() {
            const vPlayer = document.getElementById("video-modal-player");
            const backdrop = document.getElementById("video-modal-backdrop");
            return Boolean(
                window.isVideoPlayingInBackground ||
                (backdrop && backdrop.classList.contains("active")) ||
                (vPlayer && !vPlayer.paused && vPlayer.currentSrc)
            );
        },

        canUseGapless(ap) {
            if (!this.enabled) return false;
            if (!ap || !ap.audio) return false;
            if (ap.isRadioPlaying) return false;
            if (ap.repeatMode === "one") return false;
            if (ap.isShuffle) return false;
            // Désactivé automatiquement si un vrai crossfade chevauchant est actif
            if (ap.crossfadeEnabled || (typeof ap.crossfadeDuration === "number" && ap.crossfadeDuration > 0)) {
                return false;
            }
            if (this._isVideoModalOrPlaybackActive()) return false;
            return true;
        },

        _ensureStandbyDeck(ap) {
            if (!this.standbyDeck) {
                let el = document.getElementById("global-audio-gapless-deck");
                if (!el) {
                    el = document.createElement("audio");
                    el.id = "global-audio-gapless-deck";
                    el.preload = "auto";
                    el.crossOrigin = "anonymous";
                    el.style.display = "none";
                    if (document.body) {
                        document.body.appendChild(el);
                    }
                }
                this.standbyDeck = el;
            }

            if (ap && typeof ap._bindAudioElementEvents === "function" && !this._boundDecks.has(this.standbyDeck)) {
                ap._bindAudioElementEvents(this.standbyDeck);
                this._boundDecks.add(this.standbyDeck);
            }
            if (ap && typeof ap.connectSecondaryAudioElement === "function") {
                ap.connectSecondaryAudioElement(this.standbyDeck);
            }
            if (ap && ap.audioOutputDeviceId && ap.audioOutputDeviceId !== "default" && typeof this.standbyDeck.setSinkId === "function") {
                this.standbyDeck.setSinkId(ap.audioOutputDeviceId).catch(() => {});
            }
            return this.standbyDeck;
        },

        peekNextCandidate(ap) {
            if (!this.canUseGapless(ap)) return null;

            const curTrack = (typeof ap.getEffectiveCurrentTrack === "function")
                ? ap.getEffectiveCurrentTrack()
                : ap.currentTrack;
            if (!this.isLocalAudioTrack(curTrack)) return null;

            const originList = (ap.playbackContext && Array.isArray(ap.playbackContext.playlist) && ap.playbackContext.playlist.length > 0)
                ? ap.playbackContext.playlist
                : ((ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : ap.playlist);
            const originIdx = (ap.playbackContext && typeof ap.playbackContext.currentIndex === "number")
                ? ap.playbackContext.currentIndex
                : ap.currentIndex;
            const hasMoreOriginTracks = Boolean(!ap._localMixSingleSeed && !ap.isShuffle && originList && originIdx >= 0 && originIdx + 1 < originList.length);

            // Niveau 1 : File prioritaire (userQueue)
            if (ap.userQueue && ap.userQueue.length > 0 && (!ap.userQueue[0].autoMix || !hasMoreOriginTracks)) {
                const qTrack = ap.userQueue[0];
                if (!this.isLocalAudioTrack(qTrack)) return null;
                const streamUrl = this.buildLocalStreamUrl(qTrack);
                if (!streamUrl) return null;
                return {
                    sourceType: "queue",
                    track: qTrack,
                    nextIndex: -1,
                    streamUrl,
                    trackPath: String(qTrack.filepath || qTrack.path || "").trim(),
                };
            }

            // Niveau 2 : Retour au contexte d'album après piste de file
            if (ap.currentTrackIsFromQueue && ap.playbackContext && Array.isArray(ap.playbackContext.playlist)) {
                const nextIdx = ap.playbackContext.currentIndex + 1;
                if (nextIdx >= 0 && nextIdx < ap.playbackContext.playlist.length) {
                    const nextTrk = ap.playbackContext.playlist[nextIdx];
                    if (!this.isLocalAudioTrack(nextTrk)) return null;
                    const streamUrl = this.buildLocalStreamUrl(nextTrk);
                    if (!streamUrl) return null;
                    return {
                        sourceType: "context_resume",
                        track: nextTrk,
                        nextIndex: nextIdx,
                        streamUrl,
                        trackPath: String(nextTrk.filepath || nextTrk.path || "").trim(),
                    };
                }
                return null;
            }

            // Niveau 3 : Piste séquentielle suivante dans la playlist active
            const list = (ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : ap.playlist;
            if (!Array.isArray(list) || list.length === 0) return null;
            const nextIdx = ap.currentIndex + 1;
            if (nextIdx < 0 || nextIdx >= list.length) return null;

            const nextTrk = list[nextIdx];
            if (!this.isLocalAudioTrack(nextTrk)) return null;
            const streamUrl = this.buildLocalStreamUrl(nextTrk);
            if (!streamUrl) return null;

            return {
                sourceType: "playlist",
                track: nextTrk,
                nextIndex: nextIdx,
                streamUrl,
                trackPath: String(nextTrk.filepath || nextTrk.path || "").trim(),
            };
        },

        maybePreloadNext(ap, forceCheck = false) {
            if (!this.canUseGapless(ap)) {
                if (this.preloaded) this.cancel("ineligible");
                return false;
            }
            const audio = ap.audio;
            if (!audio || (audio.paused && !forceCheck)) return false;

            const dur = audio.duration;
            const cur = audio.currentTime || 0;
            if (!forceCheck) {
                if (!Number.isFinite(dur) || dur <= 0) return false;
                const remaining = dur - cur;
                const shortTrackReady = dur <= (this.preloadWindowSec + 3) && cur >= dur * 0.2;
                if (remaining > this.preloadWindowSec && !shortTrackReady) {
                    return false;
                }
            }

            const candidate = this.peekNextCandidate(ap);
            if (!candidate) {
                if (this.preloaded) this.cancel("no_next_candidate");
                return false;
            }

            if (
                this.preloaded &&
                this.preloaded.streamUrl === candidate.streamUrl &&
                this.preloaded.sourceType === candidate.sourceType &&
                this.preloaded.nextIndex === candidate.nextIndex
            ) {
                return true;
            }

            const deck = this._ensureStandbyDeck(ap);
            try {
                deck.pause();
                deck.muted = Boolean(ap.isMuted);
                deck.volume = ap.isMuted ? 0 : (typeof ap.volume === "number" ? ap.volume : 1);
                deck.src = candidate.streamUrl;
                deck.preload = "auto";
                deck.load();
            } catch (err) {
                console.warn("[AudioGapless] Pré-chargement impossible:", err);
                this.preloaded = null;
                return false;
            }

            const entry = {
                ...candidate,
                ready: deck.readyState >= 2,
                preloadedAt: Date.now(),
            };
            deck.addEventListener(
                "canplay",
                () => {
                    if (this.preloaded === entry) {
                        entry.ready = true;
                    }
                },
                { once: true }
            );
            this.preloaded = entry;

            // Pré-chauffer le cache LUFS de la piste suivante (0ms au passage de piste)
            if (typeof ap.prefetchTrackLufs === "function" && candidate.trackPath) {
                ap.prefetchTrackLufs(candidate.trackPath);
            }
            return true;
        },

        tryConsumeTransition(ap) {
            if (!this.preloaded || !this.standbyDeck) return false;
            if (!this.canUseGapless(ap)) {
                this.cancel("transition_ineligible");
                return false;
            }

            const expected = this.peekNextCandidate(ap);
            const pre = this.preloaded;
            if (
                !expected ||
                expected.streamUrl !== pre.streamUrl ||
                expected.sourceType !== pre.sourceType ||
                expected.nextIndex !== pre.nextIndex
            ) {
                this.cancel("candidate_changed");
                return false;
            }

            const nextDeck = this.standbyDeck;
            const oldDeck = ap.audio;
            if (!nextDeck || nextDeck === oldDeck || !nextDeck.getAttribute("src")) {
                this.cancel("deck_unavailable");
                return false;
            }

            // Échange atomique des decks : le deck pré-chargé devient ap.audio
            this.preloaded = null;
            if (window.AudioFader && typeof window.AudioFader.stop === "function") {
                window.AudioFader.stop(oldDeck);
                window.AudioFader.stop(nextDeck);
            }

            ap.audio = nextDeck;
            this.standbyDeck = oldDeck;

            // S'assurer que le nouveau deck actif est bien relié aux événements & Web Audio
            if (typeof ap._bindAudioElementEvents === "function" && !this._boundDecks.has(nextDeck)) {
                ap._bindAudioElementEvents(nextDeck);
                this._boundDecks.add(nextDeck);
            }
            if (typeof ap.connectSecondaryAudioElement === "function") {
                ap.connectSecondaryAudioElement(nextDeck);
            }

            // Neutraliser immédiatement l'ancien deck (zéro double lecture possible)
            try {
                oldDeck.pause();
                oldDeck.removeAttribute("src");
                oldDeck.load();
            } catch (e) {}

            // Synchroniser l'état AudioPlayer exactement comme playNext/playTrackAtIndex/playQueueTrack
            const trk = pre.track;
            ap.currentTrackPlayLogged = false;
            ap._isRestoringSavedSession = false;
            ap._showResumeNotificationOnLoad = false;
            ap._pendingResumeSeekTime = 0;
            ap._pendingResumeDuration = 0;
            ap._hasPlayedInCurrentRun = true;
            ap.isPlaying = true;

            if (pre.sourceType === "queue") {
                if (!ap.playbackContext && ap.currentAlbum && ap.playlist && ap.currentIndex >= 0) {
                    ap.playbackContext = {
                        album: ap.currentAlbum,
                        playlist: ap.playlist.slice(),
                        currentIndex: ap.currentIndex,
                    };
                }
                if (ap.userQueue && ap.userQueue.length > 0) {
                    ap.userQueue.shift();
                }
                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
                if (trk.autoMix) {
                    ap._localMixSingleSeed = true;
                }
                ap.currentTrackIsFromQueue = true;
                ap.currentQueueTrack = trk;
                ap.currentTrack = trk;
            } else if (pre.sourceType === "context_resume") {
                ap.currentTrackIsFromQueue = false;
                ap.currentQueueTrack = null;
                if (ap.playbackContext && ap.playbackContext.album) {
                    ap.currentAlbum = ap.playbackContext.album;
                    ap.playlist = ap.playbackContext.playlist;
                    ap.activePlaylist = ap.playlist.slice();
                    ap.playbackContext.currentIndex = pre.nextIndex;
                    ap.currentIndex = pre.nextIndex;
                    ap.currentTrack = trk;
                    if (typeof ap.renderPlayerTab === "function") ap.renderPlayerTab();
                }
            } else {
                ap.currentTrackIsFromQueue = false;
                ap.currentQueueTrack = null;
                ap.currentIndex = pre.nextIndex;
                if (ap.playbackContext) {
                    ap.playbackContext.currentIndex = pre.nextIndex;
                }
                ap.currentTrack = trk;
            }

            // Appliquer le gain LUFS de la piste entrante et lancer sans micro-blanc (pas de fade-in)
            if (typeof ap.applyLufsForTrack === "function") {
                ap.applyLufsForTrack(trk);
            }
            if (window.LyricsViewer && typeof window.LyricsViewer.loadForTrack === "function") {
                window.LyricsViewer.loadForTrack(trk);
            }
            nextDeck.muted = Boolean(ap.isMuted);
            nextDeck.volume = ap.isMuted ? 0 : (typeof ap.volume === "number" ? ap.volume : 1);
            try {
                nextDeck.currentTime = 0;
            } catch (e) {}

            const playRes = nextDeck.play();
            if (playRes && typeof playRes.catch === "function") {
                playRes.catch((err) => console.warn("[AudioGapless] Lecture enchaînée différée:", err));
            }

            if (typeof ap.syncNowPlayingAlbumForTrack === "function") {
                ap.syncNowPlayingAlbumForTrack(trk);
            } else {
                if (typeof ap.updateCurrentTrackUI === "function") ap.updateCurrentTrackUI(trk);
                if (typeof ap.updatePlayStateUI === "function") ap.updatePlayStateUI();
            }
            if (typeof ap.refreshNowPlayingIfVisible === "function") {
                ap.refreshNowPlayingIfVisible();
            }
            if (typeof ap.syncSystemMediaState === "function") {
                ap.syncSystemMediaState();
            }
            if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
                window.RemoteBridge.pushState(true);
            }
            if (typeof ap.savePlaybackSession === "function") ap.savePlaybackSession(true);
            if (window.LocalMixManager) {
                if (pre.sourceType === "queue" && typeof window.LocalMixManager.onPlaybackAdvanced === "function") {
                    window.LocalMixManager.onPlaybackAdvanced();
                }
                if (typeof window.LocalMixManager.onTrackStarted === "function") {
                    window.LocalMixManager.onTrackStarted(trk);
                }
            }
            if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") {
                ap.renderQueueDrawer();
            }
            if (typeof window.syncPreviewPlayingState === "function") {
                window.syncPreviewPlayingState();
            }
            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && typeof window.AmbientVisualizer.syncState === "function") {
                window.AmbientVisualizer.syncState();
            }
            return true;
        },

        cancel(reason = "") {
            this.preloaded = null;
            if (!this.standbyDeck) return;
            try {
                if (window.AudioFader && typeof window.AudioFader.stop === "function") {
                    window.AudioFader.stop(this.standbyDeck);
                }
                this.standbyDeck.pause();
                if (this.standbyDeck.getAttribute("src")) {
                    this.standbyDeck.removeAttribute("src");
                    this.standbyDeck.load();
                }
            } catch (e) {}
            this._lastCancelReason = reason;
        },
    };

    window.AudioGapless = AudioGapless;
})();
