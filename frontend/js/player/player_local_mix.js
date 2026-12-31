// =========================================================
// SoundStash - Player / Mode « Mix local » (Auto-Queue 100 % Hors Ligne)
// Extension dédiée : window.LocalMixManager
// Préserve intact le noyau audio_player.js (hooks minimaux uniquement).
// =========================================================

(function () {
    const STORAGE_KEY = "soundstash_local_mix_prefs";
    const HISTORY_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 heures glissantes
    const HISTORY_MAX_ITEMS = 250;
    const EMPTY_COOLDOWN_MS = 12 * 1000; // Cooldown anti-spam si API retourne vide
    const AUDIO_EXT_RE = /\.(m4a|mp3|flac|opus|ogg|aac|wav|wma)$/i;
    const VIDEO_EXT_RE = /\.(mp4|mkv|webm|avi|mov|m4v)$/i;
    const VALID_PROFILES = ["faithful", "balanced", "rediscovery"];

    function tk(key, vars = null) {
        if (window.I18n && typeof window.I18n.tk === "function") {
            return window.I18n.tk(key, vars);
        }
        return key;
    }

    function normPath(raw) {
        if (!raw) return "";
        return String(raw).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
    }

    function toast(msg, type = "info") {
        if (typeof showToast === "function") {
            showToast(msg, type);
        }
    }

    const LocalMixManager = {
        state: {
            enabled: false,
            profile: "balanced",
            prefetchThreshold: 3,
            sameDecadeOnly: false,
            allowSameAlbum: false,
        },
        _initialized: false,
        _inFlight: false,
        _confirmModalOpen: false,
        _mixGeneration: 0,
        _emptyCooldownUntil: 0,
        _exhausted: false,
        _lastStatusKey: "",
        _prefetchTimerId: null,
        _recentHistory: [],   // Array<{ id: string, artist: string, ts: number }>

        init() {
            if (this._initialized) {
                this.syncUI();
                return;
            }
            this._initialized = true;
            this._loadPrefs();
            this._bindControls();
            window.addEventListener("soundstash-language-changed", () => {
                this.syncUI();
                if (window.AudioPlayer && window.AudioPlayer.isQueueDrawerOpen && typeof window.AudioPlayer.renderQueueDrawer === "function") {
                    window.AudioPlayer.renderQueueDrawer();
                }
            });
            this.syncUI();
        },

        _guardPartyLock(onAllowed) {
            if (!window.isPartyLockActive) return false;
            if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                window.PartyLock.requestUnlock(tk("localMix.partyLock.prompt"), onAllowed);
            }
            return true;
        },

        getStartMixIconSvg(size = 13) {
            return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z"/></svg>`;
        },

        getStartMixTitle() {
            return tk("localMix.action.startFromTrack");
        },

        buildStartMixButtonHtml(extraClasses = "", extraAttrs = "", iconSize = 13) {
            const title = escapeHtml(this.getStartMixTitle());
            const cls = extraClasses ? ` ${extraClasses}` : "";
            const attrs = extraAttrs ? ` ${extraAttrs}` : "";
            return `<button type="button" class="btn-track-action btn-track-icon-only btn-track-start-mix${cls}" data-i18n-title="localMix.action.startFromTrack" data-i18n-aria-label="localMix.action.startFromTrack" title="${title}" aria-label="${title}"${attrs}>${this.getStartMixIconSvg(iconSize)}</button>`;
        },

        _loadPrefs() {
            try {
                const raw = localStorage.getItem(STORAGE_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === "object") {
                        if (typeof parsed.enabled === "boolean") this.state.enabled = parsed.enabled;
                        if (VALID_PROFILES.includes(parsed.profile)) this.state.profile = parsed.profile;
                        const thr = parseInt(parsed.prefetchThreshold, 10);
                        if (!isNaN(thr) && thr >= 1 && thr <= 5) this.state.prefetchThreshold = thr;
                        if (typeof parsed.sameDecadeOnly === "boolean") this.state.sameDecadeOnly = parsed.sameDecadeOnly;
                        if (typeof parsed.allowSameAlbum === "boolean") this.state.allowSameAlbum = parsed.allowSameAlbum;
                    }
                }
            } catch (_) {}
        },

        _savePrefs() {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({
                    enabled: Boolean(this.state.enabled),
                    profile: this.state.profile,
                    prefetchThreshold: this.state.prefetchThreshold,
                    sameDecadeOnly: Boolean(this.state.sameDecadeOnly),
                    allowSameAlbum: Boolean(this.state.allowSameAlbum),
                }));
            } catch (_) {}
        },

        syncFromConfig(cfg) {
            if (!cfg || typeof cfg !== "object") return;
            if (VALID_PROFILES.includes(cfg.local_mix_default_profile)) {
                this.state.profile = cfg.local_mix_default_profile;
            }
            const thr = parseInt(cfg.local_mix_prefetch_threshold, 10);
            if (!isNaN(thr) && thr >= 1 && thr <= 5) {
                this.state.prefetchThreshold = thr;
            }
            if (typeof cfg.local_mix_same_decade_only === "boolean") {
                this.state.sameDecadeOnly = cfg.local_mix_same_decade_only;
            }
            if (typeof cfg.local_mix_allow_same_album === "boolean") {
                this.state.allowSameAlbum = cfg.local_mix_allow_same_album;
            }
            this._savePrefs();
            this.syncUI();
        },

        async _persistSettingsToBackend() {
            try {
                await fetch("/api/config", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        local_mix_default_profile: this.state.profile,
                        local_mix_prefetch_threshold: this.state.prefetchThreshold,
                        local_mix_same_decade_only: this.state.sameDecadeOnly,
                        local_mix_allow_same_album: this.state.allowSameAlbum,
                    }),
                });
            } catch (_) {}
        },

        _pruneHistory() {
            const cutoff = Date.now() - HISTORY_WINDOW_MS;
            this._recentHistory = this._recentHistory.filter((item) => item && item.ts >= cutoff);
            if (this._recentHistory.length > HISTORY_MAX_ITEMS) {
                this._recentHistory = this._recentHistory.slice(-HISTORY_MAX_ITEMS);
            }
        },

        _recordHistory(track) {
            if (!track) return;
            const fp = track.filepath || track.path || "";
            const id = normPath(fp);
            if (!id) return;
            this._pruneHistory();
            this._recentHistory.push({
                id,
                artist: String(track.artist || "").trim(),
                ts: Date.now(),
            });
            if (this._recentHistory.length > HISTORY_MAX_ITEMS) {
                this._recentHistory = this._recentHistory.slice(-HISTORY_MAX_ITEMS);
            }
        },

        isLocalAudioTrack(track) {
            if (!track) return false;
            if (track.is_online || track.video_id || track.is_video || track.type === "video") return false;
            const fp = String(track.filepath || track.path || "");
            if (!fp) return false;
            if (VIDEO_EXT_RE.test(fp)) return false;
            return AUDIO_EXT_RE.test(fp) || track.type === "audio" || !fp.includes("http");
        },

        _isVideoCurrentlyActive() {
            if (window.isVideoPlayingInBackground) return true;
            const vPlayer = document.getElementById("video-modal-player");
            if (vPlayer && !vPlayer.paused) return true;
            const backdrop = document.getElementById("video-modal-backdrop");
            if (backdrop && backdrop.classList.contains("active")) return true;
            return false;
        },

        getSuspensionReason() {
            if (!this.state.enabled) return "off";
            const ap = window.AudioPlayer;
            if (!ap) return "no_seed";
            if (ap.isRadioPlaying) return "radio";
            if (this._isVideoCurrentlyActive()) return "video";
            if (ap.repeatMode === "all" || ap.endOfAlbumBehavior === "repeat") {
                return "repeat";
            }
            const seed = this._resolveSeedTrack();
            if (!seed) return "no_seed";
            return null;
        },

        isControlsLocked() {
            if (!this.state.enabled) return false;
            const ap = window.AudioPlayer;
            if (ap && ap.isRadioPlaying) return false;
            if (this._isVideoCurrentlyActive()) return false;
            return true;
        },

        _resolveSeedTrack() {
            const ap = window.AudioPlayer;
            if (!ap) return null;
            // Si des pistes audio locales sont en file d'attente, prendre la dernière comme graine de continuité
            if (Array.isArray(ap.userQueue) && ap.userQueue.length > 0) {
                for (let i = ap.userQueue.length - 1; i >= 0; i--) {
                    if (this.isLocalAudioTrack(ap.userQueue[i])) return ap.userQueue[i];
                }
            }
            // Sinon la piste active courante
            const cur = typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : null;
            if (this.isLocalAudioTrack(cur)) return cur;
            // Fallback sur la dernière piste locale de la playlist active
            const list = (ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : (ap.playlist || []);
            for (let i = list.length - 1; i >= 0; i--) {
                if (this.isLocalAudioTrack(list[i])) return list[i];
            }
            return null;
        },

        _countRemainingTracks() {
            const ap = window.AudioPlayer;
            if (!ap) return 0;
            const qLen = Array.isArray(ap.userQueue) ? ap.userQueue.length : 0;
            if (ap._localMixSingleSeed) return qLen;
            if (ap.isShuffle) {
                const list = (ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : (ap.playlist || []);
                if (list.length > 1) return Math.max(qLen, 999);
            }
            const list = (ap.playbackContext && Array.isArray(ap.playbackContext.playlist))
                ? ap.playbackContext.playlist
                : ((ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : (ap.playlist || []));
            const idx = (ap.playbackContext && typeof ap.playbackContext.currentIndex === "number")
                ? ap.playbackContext.currentIndex
                : (typeof ap.currentIndex === "number" ? ap.currentIndex : -1);
            const remainingOrigin = (idx >= 0 && list.length > idx + 1) ? (list.length - 1 - idx) : 0;
            return qLen + remainingOrigin;
        },

        _buildExcludeIds(extraExcludes = []) {
            const ap = window.AudioPlayer;
            const seen = new Set();
            const add = (val) => {
                const n = normPath(val);
                if (n) seen.add(n);
            };
            this._pruneHistory();
            this._recentHistory.forEach((h) => seen.add(h.id));
            extraExcludes.forEach(add);

            if (ap) {
                const cur = typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : null;
                if (cur) add(cur.filepath || cur.path);
                if (Array.isArray(ap.userQueue)) {
                    ap.userQueue.forEach((it) => add(it.filepath || it.path));
                }
                if (!ap._localMixSingleSeed) {
                    const list = (ap.playbackContext && Array.isArray(ap.playbackContext.playlist))
                        ? ap.playbackContext.playlist
                        : (ap.playlist || []);
                    const idx = (ap.playbackContext && typeof ap.playbackContext.currentIndex === "number")
                        ? ap.playbackContext.currentIndex
                        : (typeof ap.currentIndex === "number" ? ap.currentIndex : -1);
                    if (idx >= 0 && idx < list.length) {
                        for (let i = idx; i < Math.min(list.length, idx + 40); i++) {
                            add(list[i].filepath || list[i].path);
                        }
                    }
                }
            }
            return Array.from(seen);
        },

        _buildRecentArtists() {
            const ap = window.AudioPlayer;
            const artists = [];
            this._pruneHistory();
            this._recentHistory.slice(-8).forEach((h) => {
                if (h.artist) artists.push(h.artist);
            });
            if (ap) {
                const cur = typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : null;
                if (cur && cur.artist) artists.push(cur.artist);
                if (Array.isArray(ap.userQueue)) {
                    ap.userQueue.slice(-6).forEach((it) => {
                        if (it && it.artist) artists.push(it.artist);
                    });
                }
            }
            return artists.slice(-10);
        },

        _disableRepeatIfNeeded() {
            const ap = window.AudioPlayer;
            if (!ap) return false;
            let changed = false;
            if (ap.isShuffle) {
                ap.isShuffle = false;
                if (typeof ap.updateShuffleUI === "function") ap.updateShuffleUI();
            }
            if (ap.repeatMode === "all") {
                ap.repeatMode = "none";
                try { localStorage.setItem("ytm_player_repeat_mode", "none"); } catch (_) {}
                if (typeof ap.updateRepeatUI === "function") ap.updateRepeatUI();
                changed = true;
            }
            if (ap.endOfAlbumBehavior === "repeat") {
                ap.endOfAlbumBehavior = "stop";
                try { localStorage.setItem("ytm_player_end_behavior", "stop"); } catch (_) {}
                const sel = document.getElementById("queue-end-behavior-select");
                if (sel) sel.value = "stop";
                changed = true;
            }
            return changed;
        },

        getActiveLocalAudioTrack() {
            const ap = window.AudioPlayer;
            if (!ap) return null;
            if (ap.isRadioPlaying || this._isVideoCurrentlyActive()) return null;
            const cur = typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : null;
            if (!cur || !this.isLocalAudioTrack(cur)) return null;
            return cur;
        },

        isSameAsCurrentTrack(track) {
            const active = this.getActiveLocalAudioTrack();
            if (!active || !track) return false;
            const pA = normPath(active.filepath || active.path || "");
            const pB = normPath(track.filepath || track.path || "");
            return Boolean(pA && pB && pA === pB);
        },

        _buildSeedItem(track, album = null) {
            const ap = window.AudioPlayer;
            const dispAlb = (ap && typeof ap.getNowPlayingDisplayData === "function") ? ap.getNowPlayingDisplayData().album : null;
            const alb = album || dispAlb || (ap && ap.currentAlbum) || {};
            const fp = track.filepath || track.path || "";
            return {
                title: track.title || track.filename || "Piste",
                artist: track.artist || alb.artist || "Artiste inconnu",
                album: track.album || alb.title || "",
                year: track.year || alb.year || "",
                genre: track.genre || alb.genre || "",
                filepath: fp,
                path: fp,
                duration: track.duration || "--:--",
                duration_seconds: track.duration_seconds || track.duration_sec || 0,
                format: track.format || (fp.split(".").pop() || "M4A").toUpperCase(),
                track_number: track.track_number || "",
                cover_url: track.cover_url || alb.cover_url || (alb.path ? `/api/audio/cover?path=${encodeURIComponent(alb.path)}` : "/static/placeholder-cover.svg"),
                album_path: track.album_path || alb.path || "",
                stream_url: track.stream_url || `/api/audio/stream-local?path=${encodeURIComponent(fp)}`,
                type: "audio",
            };
        },

        getAutoTrackCount() {
            const ap = window.AudioPlayer;
            if (!ap || !Array.isArray(ap.userQueue)) return 0;
            return ap.userQueue.filter((it) => Boolean(it && it.autoMix)).length;
        },

        isActiveMixSession() {
            if (!this.state.enabled) return false;
            const ap = window.AudioPlayer;
            if (!ap) return false;
            if (ap.isRadioPlaying || this._isVideoCurrentlyActive()) return false;
            const curTrack = (typeof ap.getEffectiveCurrentTrack === "function") ? ap.getEffectiveCurrentTrack() : null;
            const hasActivePlayback = Boolean(
                ap.isPlaying ||
                (ap.audio && ap.audio.src) ||
                curTrack
            );
            if (!hasActivePlayback) return false;
            return Boolean(
                ap._localMixSingleSeed ||
                (ap.currentTrackIsFromQueue && ap.currentQueueTrack && ap.currentQueueTrack.autoMix) ||
                this.getAutoTrackCount() > 0
            );
        },

        _cutActiveMixSilently() {
            const ap = window.AudioPlayer;
            if (ap) ap._localMixSingleSeed = false;
            this.setEnabled(false, { silent: true, bypassPartyLock: true });
            this.clearAutoTracks({ silent: true });
        },

        confirmInterruptIfNeeded(actionFn, opts = {}) {
            if (typeof actionFn !== "function") return Promise.resolve(false);
            const mode = opts && opts.mode ? opts.mode : (opts && opts.isStartNewMix ? "replace" : "cut");
            const keepsMixActive = (mode === "replace" || mode === "regenerate");

            if (mode !== "disable" && !this.isActiveMixSession() && !(mode === "regenerate" && this.state.enabled)) {
                actionFn();
                return Promise.resolve(true);
            }

            // Le Mode Soirée (PartyLock) reste prioritaire s'il est actif
            if (window.isPartyLockActive && !opts.skipPartyLockCheck) {
                if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                    window.PartyLock.requestUnlock(tk("localMix.partyLock.prompt"), () => {
                        this.confirmInterruptIfNeeded(actionFn, Object.assign({}, opts, { skipPartyLockCheck: true }));
                    });
                }
                return Promise.resolve(false);
            }

            // Anti-double déclenchement si la modale est déjà ouverte
            if (this._confirmModalOpen) {
                return Promise.resolve(false);
            }

            if (typeof window.showModalConfirm !== "function") {
                if (!keepsMixActive && mode !== "disable") this._cutActiveMixSilently();
                actionFn();
                return Promise.resolve(true);
            }

            let titleKey = "localMix.confirmCut.title";
            let msgKey = "localMix.confirmCut.message";
            let btnKey = "localMix.confirmCut.confirmBtn";
            if (mode === "replace") {
                titleKey = "localMix.confirmCut.titleReplace";
                msgKey = "localMix.confirmCut.messageReplace";
                btnKey = "localMix.confirmCut.replaceBtn";
            } else if (mode === "regenerate") {
                titleKey = "localMix.confirmRegenerate.title";
                msgKey = "localMix.confirmRegenerate.message";
                btnKey = "localMix.confirmRegenerate.confirmBtn";
            } else if (mode === "disable") {
                titleKey = "localMix.confirmDisable.title";
                msgKey = "localMix.confirmDisable.message";
                btnKey = "localMix.confirmDisable.confirmBtn";
            }

            this._confirmModalOpen = true;
            const title = tk(titleKey);
            const message = tk(msgKey);
            const confirmLabel = tk(btnKey);
            const cancelLabel = tk("localMix.confirmCut.cancelBtn");

            return window.showModalConfirm(title, message, confirmLabel, false, cancelLabel)
                .then((confirmed) => {
                    this._confirmModalOpen = false;
                    if (!confirmed) return false;
                    if (!keepsMixActive && mode !== "disable") {
                        this._cutActiveMixSilently();
                    }
                    actionFn();
                    return true;
                })
                .catch(() => {
                    this._confirmModalOpen = false;
                    return false;
                });
        },

        async activateOnCurrentTrackWithoutRestart({ silentSwitchView = false, track = null, album = null } = {}) {
            const ap = window.AudioPlayer;
            if (!ap) return [];
            const cur = track || this.getActiveLocalAudioTrack();
            if (!cur || !this.isLocalAudioTrack(cur)) return [];

            const seedItem = this._buildSeedItem(cur, album);
            const fp = seedItem.filepath;
            const wasEnabled = Boolean(this.state.enabled);

            // Activer le Mix sans jamais recharger la source audio ni modifier currentTime
            this.state.enabled = true;
            this._emptyCooldownUntil = 0;
            this._exhausted = false;
            const disabledRepeat = this._disableRepeatIfNeeded();
            this._savePrefs();

            // Purger uniquement les anciennes pistes auto (conserver les pistes manuelles + File)
            const discarded = [];
            if (Array.isArray(ap.userQueue)) {
                ap.userQueue = ap.userQueue.filter((it) => {
                    if (it && it.autoMix) {
                        discarded.push(it.filepath || it.path || "");
                        return false;
                    }
                    return true;
                });
                this._mixGeneration++;
                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
                if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") ap.renderQueueDrawer();
            }

            // Basculer le flux en mode Mix continu sans interrompre la lecture actuelle
            ap._localMixSingleSeed = true;
            this._recordHistory(seedItem);
            this.syncUI();

            if (!silentSwitchView && typeof ap.switchToNowPlayingIfNotInAllView === "function") {
                ap.switchToNowPlayingIfNotInAllView();
            }

            const added = await this._fetchMixBatch({
                count: 6,
                seedTrack: seedItem,
                extraExcludes: [fp].concat(discarded),
                silent: true,
            });
            if (added.length > 0) {
                toast(
                    wasEnabled
                        ? tk("localMix.toast.regenerated", { count: added.length })
                        : tk("localMix.toast.started", { title: seedItem.title, count: added.length }),
                    "success"
                );
            } else if (!wasEnabled) {
                const profLabel = tk(`localMix.profile.${this.state.profile}`);
                toast(
                    disabledRepeat
                        ? tk("localMix.toast.repeatDisabled")
                        : tk("localMix.toast.enabled", { profile: profLabel }),
                    "info"
                );
            }
            this.syncUI();
            return added;
        },

        requestDisableWithConfirm() {
            const activeTrack = this.getActiveLocalAudioTrack();
            if (!this.state.enabled) return Promise.resolve(false);
            if (!activeTrack) return Promise.resolve(false);
            if (this._guardPartyLock(() => this.requestDisableWithConfirm())) return Promise.resolve(false);

            return this.confirmInterruptIfNeeded(() => {
                const ap = window.AudioPlayer;
                const cur = this.getActiveLocalAudioTrack() || activeTrack;
                this.state.enabled = false;
                this._mixGeneration++;
                this._emptyCooldownUntil = 0;
                this._exhausted = false;
                this._savePrefs();
                this.clearAutoTracks({ silent: true });
                if (ap && typeof ap.reanchorPlaybackToCurrentAlbum === "function") {
                    ap.reanchorPlaybackToCurrentAlbum(cur);
                } else if (ap) {
                    ap._localMixSingleSeed = false;
                }
                this.syncUI();
                toast(tk("localMix.toast.disabled"), "info");
                if (ap && ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") {
                    ap.renderQueueDrawer();
                }
            }, { mode: "disable", skipPartyLockCheck: true });
        },

        setEnabled(enabled, opts = {}) {
            if (!opts.silent && !opts.bypassPartyLock && this._guardPartyLock(() => this.setEnabled(enabled, opts))) {
                return;
            }
            const next = Boolean(enabled);
            this.state.enabled = next;
            if (!next) {
                this._mixGeneration++;
                if (this._prefetchTimerId) {
                    clearTimeout(this._prefetchTimerId);
                    this._prefetchTimerId = null;
                }
            }
            this._emptyCooldownUntil = 0;
            this._exhausted = false;

            let disabledRepeat = false;
            if (next && !opts.keepRepeat) {
                disabledRepeat = this._disableRepeatIfNeeded();
            }
            this._savePrefs();
            this.syncUI();

            if (!opts.silent) {
                if (next) {
                    const profLabel = tk(`localMix.profile.${this.state.profile}`);
                    toast(
                        disabledRepeat
                            ? tk("localMix.toast.repeatDisabled")
                            : tk("localMix.toast.enabled", { profile: profLabel }),
                        "info"
                    );
                } else {
                    toast(tk("localMix.toast.disabled"), "info");
                }
            }

            if (next) {
                this.checkAndPrefetch({ force: Boolean(opts.forcePrefetch) });
            }
            if (window.AudioPlayer && window.AudioPlayer.isQueueDrawerOpen) {
                window.AudioPlayer.renderQueueDrawer();
            }
        },

        toggleEnabled() {
            const activeTrack = this.getActiveLocalAudioTrack();
            if (!activeTrack) return;
            if (this._guardPartyLock(() => this.toggleEnabled())) return;
            if (this.state.enabled) {
                this.requestDisableWithConfirm();
            } else {
                this.activateOnCurrentTrackWithoutRestart({ silentSwitchView: true, track: activeTrack });
            }
        },

        setProfile(profileId, opts = {}) {
            if (!VALID_PROFILES.includes(profileId)) return;
            if (!opts.skipBackend && !opts.bypassPartyLock && this._guardPartyLock(() => this.setProfile(profileId, opts))) {
                return;
            }
            if (this.state.profile === profileId && !opts.force) return;
            this.state.profile = profileId;
            this._emptyCooldownUntil = 0;
            this._exhausted = false;
            this._savePrefs();
            if (!opts.skipBackend) {
                this._persistSettingsToBackend();
            }
            this.syncUI();
            if (this.state.enabled && this.getAutoTrackCount() > 0 && !opts.noRegenerate) {
                this.regenerateAutoMix();
            } else if (this.state.enabled) {
                this.checkAndPrefetch({ force: true });
            }
        },

        setOptions({ prefetchThreshold, sameDecadeOnly, allowSameAlbum }, persistBackend = true) {
            if (persistBackend && this._guardPartyLock(() => this.setOptions({ prefetchThreshold, sameDecadeOnly, allowSameAlbum }, persistBackend))) {
                return;
            }
            if (prefetchThreshold !== undefined) {
                const thr = parseInt(prefetchThreshold, 10);
                if (!isNaN(thr) && thr >= 1 && thr <= 5) this.state.prefetchThreshold = thr;
            }
            if (typeof sameDecadeOnly === "boolean") this.state.sameDecadeOnly = sameDecadeOnly;
            if (typeof allowSameAlbum === "boolean") this.state.allowSameAlbum = allowSameAlbum;
            this._emptyCooldownUntil = 0;
            this._exhausted = false;
            this._savePrefs();
            if (persistBackend) this._persistSettingsToBackend();
            this.syncUI();
            if (this.state.enabled) this.checkAndPrefetch();
        },

        onTrackStarted(track) {
            if (this.isLocalAudioTrack(track)) {
                this._recordHistory(track);
                this._emptyCooldownUntil = 0;
                this._exhausted = false;
            }
            this.syncUI();
            if (this._prefetchTimerId) {
                clearTimeout(this._prefetchTimerId);
                this._prefetchTimerId = null;
            }
            if (this.state.enabled) {
                this._prefetchTimerId = setTimeout(() => {
                    this._prefetchTimerId = null;
                    this.checkAndPrefetch();
                }, 80);
            }
        },

        onPlaybackAdvanced() {
            this.syncUI();
            if (this.state.enabled) {
                this.checkAndPrefetch();
            }
        },

        onQueueMutated(removedItem = null) {
            if (removedItem && removedItem.autoMix) {
                this._recordHistory(removedItem);
            }
            this.syncUI();
            if (this.state.enabled) {
                this.checkAndPrefetch();
            }
        },

        promoteToManual(queueIndex) {
            if (this._guardPartyLock(() => this.promoteToManual(queueIndex))) return false;
            const ap = window.AudioPlayer;
            if (!ap || !Array.isArray(ap.userQueue)) return false;
            const item = ap.userQueue[queueIndex];
            if (!item || !item.autoMix) return false;
            item.autoMix = false;
            delete item.autoMixReason;
            delete item.reason;
            if (typeof ap.renderQueueDrawer === "function" && ap.isQueueDrawerOpen) {
                ap.renderQueueDrawer();
            }
            this.syncUI();
            toast(tk("localMix.toast.keptManual"), "info");
            return true;
        },

        clearAutoTracks(opts = {}) {
            if (!opts.silent && this._guardPartyLock(() => this.clearAutoTracks(opts))) return 0;
            this._mixGeneration++;
            if (this._prefetchTimerId) {
                clearTimeout(this._prefetchTimerId);
                this._prefetchTimerId = null;
            }
            const ap = window.AudioPlayer;
            if (!ap || !Array.isArray(ap.userQueue)) return 0;
            const before = ap.userQueue.length;
            const removed = [];
            ap.userQueue = ap.userQueue.filter((it) => {
                if (it && it.autoMix) {
                    removed.push(it);
                    return false;
                }
                return true;
            });
            const removedCount = before - ap.userQueue.length;
            if (removedCount > 0) {
                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
                if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") ap.renderQueueDrawer();
                if (!opts.silent) {
                    toast(tk("localMix.toast.clearedAuto", { count: removedCount }), "info");
                }
            }
            this.syncUI();
            return removedCount;
        },

        async checkAndPrefetch(opts = {}) {
            if (this._inFlight) return [];
            const reason = this.getSuspensionReason();
            if (reason) {
                this.syncUI();
                return [];
            }
            const now = Date.now();
            if (!opts.force && now < this._emptyCooldownUntil) {
                return [];
            }
            const remaining = this._countRemainingTracks();
            if (!opts.force && remaining >= this.state.prefetchThreshold) {
                return [];
            }
            const targetCount = opts.count || Math.max(4, this.state.prefetchThreshold + 2);
            return await this._fetchMixBatch({
                count: targetCount,
                seedTrack: opts.seedTrack || null,
                extraExcludes: opts.extraExcludes || [],
                silent: opts.silent !== false,
            });
        },

        async regenerateAutoMix() {
            if (this._guardPartyLock(() => this.regenerateAutoMix())) return [];
            const ap = window.AudioPlayer;
            if (!ap || !Array.isArray(ap.userQueue)) return [];
            const discarded = [];
            ap.userQueue = ap.userQueue.filter((it) => {
                if (it && it.autoMix) {
                    discarded.push(it.filepath || it.path || "");
                    return false;
                }
                return true;
            });
            this._emptyCooldownUntil = 0;
            this._exhausted = false;
            if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
            if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") ap.renderQueueDrawer();

            const seed = this._resolveSeedTrack();
            if (!seed) {
                this.syncUI();
                return [];
            }
            const count = Math.max(5, this.state.prefetchThreshold + 2);
            const added = await this._fetchMixBatch({
                count,
                seedTrack: seed,
                extraExcludes: discarded,
                silent: false,
            });
            if (added.length > 0) {
                toast(tk("localMix.toast.regenerated", { count: added.length }), "success");
            }
            return added;
        },

        async startMixFromTrack(track, album = null, opts = {}) {
            if (!track) return [];
            if (!opts._skipPartyLock && this._guardPartyLock(() => this.startMixFromTrack(track, album, Object.assign({}, opts, { _skipPartyLock: true })))) return [];
            const ap = window.AudioPlayer;
            if (!ap) return [];
            const fp = track.filepath || track.path || "";
            if (!fp || VIDEO_EXT_RE.test(fp) || track.is_online || track.video_id) {
                toast(tk("localMix.status.suspendedNoSeed"), "warning");
                return [];
            }

            // Cas 1 : la piste demandée EST déjà la piste locale en lecture / en pause → zéro redémarrage
            if (this.isSameAsCurrentTrack(track)) {
                if (this.state.enabled && !opts._confirmedMixInterrupt) {
                    this.confirmInterruptIfNeeded(
                        () => this.activateOnCurrentTrackWithoutRestart({
                            silentSwitchView: Boolean(opts.silentSwitchView),
                            track,
                            album,
                        }),
                        { mode: "regenerate", skipPartyLockCheck: true }
                    );
                    return [];
                }
                return await this.activateOnCurrentTrackWithoutRestart({
                    silentSwitchView: Boolean(opts.silentSwitchView),
                    track,
                    album,
                });
            }

            // Cas 2 : une autre piste B pendant qu'un Mix est actif → confirmation avant remplacement
            if (!opts._confirmedMixInterrupt && this.isActiveMixSession()) {
                this.confirmInterruptIfNeeded(
                    () => this.startMixFromTrack(track, album, Object.assign({}, opts, { _confirmedMixInterrupt: true, _skipPartyLock: true })),
                    { mode: "replace", skipPartyLockCheck: true }
                );
                return [];
            }

            const seedItem = this._buildSeedItem(track, album);

            // Activer le Mix local et désengager la répétition bloquante
            this.state.enabled = true;
            this._emptyCooldownUntil = 0;
            this._exhausted = false;
            this._disableRepeatIfNeeded();
            this._savePrefs();

            // Purger uniquement les anciennes pistes auto (conserver les ajouts manuels)
            this.clearAutoTracks({ silent: true });

            // Démarrer la piste graine immédiatement en mode graine unique
            ap._localMixSingleSeed = true;
            ap._startingSingleSeedMix = true;
            try {
                if (typeof ap.playQueueTrack === "function") {
                    ap.playQueueTrack(seedItem);
                }
            } finally {
                ap._startingSingleSeedMix = false;
            }
            if (typeof ap.switchToNowPlayingIfNotInAllView === "function") {
                ap.switchToNowPlayingIfNotInAllView();
            }
            this._recordHistory(seedItem);

            // Précharger immédiatement un lot frais basé sur ce titre
            const added = await this._fetchMixBatch({
                count: 6,
                seedTrack: seedItem,
                extraExcludes: [fp],
                silent: true,
            });
            if (added.length > 0) {
                toast(tk("localMix.toast.started", { title: seedItem.title, count: added.length }), "success");
            }
            this.syncUI();
            return added;
        },

        async _fetchMixBatch({ count = 5, seedTrack = null, extraExcludes = [], silent = true } = {}) {
            if (this._inFlight) return [];
            const ap = window.AudioPlayer;
            if (!ap) return [];
            const seed = seedTrack || this._resolveSeedTrack();
            if (!seed || !this.isLocalAudioTrack(seed)) return [];

            const fetchGen = this._mixGeneration;
            this._inFlight = true;
            this._lastStatusKey = "localMix.status.loading";
            this.syncUI();

            try {
                const payload = {
                    seed_track: {
                        filepath: seed.filepath || seed.path || "",
                        path: seed.path || seed.filepath || "",
                        title: seed.title || "",
                        artist: seed.artist || "",
                        album: seed.album || (ap.currentAlbum ? ap.currentAlbum.title : ""),
                        album_path: seed.album_path || (ap.currentAlbum ? ap.currentAlbum.path : ""),
                        genre: seed.genre || (ap.currentAlbum ? ap.currentAlbum.genre : ""),
                        year: seed.year || (ap.currentAlbum ? ap.currentAlbum.year : ""),
                        duration: seed.duration || "",
                        duration_seconds: seed.duration_seconds || seed.duration_sec || 0,
                    },
                    seed_path: seed.filepath || seed.path || "",
                    profile: this.state.profile,
                    count: Math.max(1, Math.min(25, count)),
                    exclude_ids: this._buildExcludeIds(extraExcludes),
                    recent_artists: this._buildRecentArtists(),
                    allow_same_album: Boolean(this.state.allowSameAlbum),
                    same_decade_only: Boolean(this.state.sameDecadeOnly),
                    artist_window: 5,
                };

                const res = await fetch("/api/mix/next", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                if (!this.state.enabled || fetchGen !== this._mixGeneration) {
                    return [];
                }
                const incoming = (data && Array.isArray(data.tracks)) ? data.tracks : [];

                if (incoming.length === 0) {
                    this._exhausted = true;
                    this._emptyCooldownUntil = Date.now() + EMPTY_COOLDOWN_MS;
                    if (!silent) toast(tk("localMix.toast.exhausted"), "info");
                    return [];
                }

                this._exhausted = Boolean(data.exhausted);
                const existingPaths = new Set((ap.userQueue || []).map((it) => normPath(it.filepath || it.path)));
                const existingSigs = new Set();
                const makeSig = (it) => {
                    const t = String((it && it.title) || "").trim().toLowerCase();
                    const a = String((it && it.artist) || "").trim().toLowerCase();
                    return t ? `${a}::${t}` : "";
                };
                const curActive = typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : null;
                if (curActive) {
                    const cp = normPath(curActive.filepath || curActive.path);
                    if (cp) existingPaths.add(cp);
                    const cs = makeSig(curActive);
                    if (cs) existingSigs.add(cs);
                }
                (ap.userQueue || []).forEach((it) => {
                    const s = makeSig(it);
                    if (s) existingSigs.add(s);
                });
                const appended = [];

                incoming.forEach((raw) => {
                    const fp = raw.filepath || raw.path || "";
                    const np = normPath(fp);
                    const sig = makeSig(raw);
                    if (!np || existingPaths.has(np) || (sig && existingSigs.has(sig))) return;
                    existingPaths.add(np);
                    if (sig) existingSigs.add(sig);
                    const item = Object.assign({}, raw, {
                        autoMix: true,
                        autoMixReason: raw.reason || raw.autoMixReason || null,
                    });
                    ap.userQueue.push(item);
                    appended.push(item);
                });

                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
                if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") ap.renderQueueDrawer();
                return appended;
            } catch (err) {
                console.warn("[LocalMix] Erreur recommandation:", err);
                this._emptyCooldownUntil = Date.now() + EMPTY_COOLDOWN_MS;
                return [];
            } finally {
                this._inFlight = false;
                this._lastStatusKey = "";
                this.syncUI();
            }
        },

        formatReason(reason) {
            if (!reason || typeof reason !== "object") return "";
            const parts = [];
            const code = reason.code || "";
            const genre = reason.genre || "";
            const famKey = reason.family ? `localMix.reason.family.${reason.family}` : "";
            const famLabel = famKey ? tk(famKey) : "";
            const year = reason.year;
            const yearDiff = reason.year_diff;
            const playCount = typeof reason.play_count === "number" ? reason.play_count : 0;
            const days = reason.days_since_last_play;

            if (code === "genre_exact" && genre) {
                parts.push(tk("localMix.reason.genre_exact", { genre }));
            } else if (code === "genre_family") {
                parts.push(tk("localMix.reason.genre_family", { family: famLabel || genre, genre: genre || famLabel }));
            } else if (code === "genre_related" && genre) {
                parts.push(tk("localMix.reason.genre_related", { genre }));
            } else if (code === "rediscovery_unplayed") {
                parts.push(tk("localMix.reason.rediscovery_unplayed"));
            } else if (code === "rediscovery_long_ago" && typeof days === "number") {
                parts.push(tk("localMix.reason.rediscovery_long_ago", { days }));
            } else if (code === "rediscovery_rare") {
                parts.push(tk("localMix.reason.rediscovery_rare", { count: playCount }));
            } else if (code === "appreciated") {
                parts.push(tk("localMix.reason.appreciated", { count: playCount }));
            } else if (code === "era_close" && year) {
                parts.push(tk("localMix.reason.era_close", { year }));
            } else if (code === "fallback") {
                parts.push(tk("localMix.reason.fallback"));
            }

            if (typeof yearDiff === "number") {
                parts.push(yearDiff === 0 ? tk("localMix.reason.same_year") : tk("localMix.reason.year_diff", { diff: yearDiff }));
            } else if (year && code !== "era_close") {
                parts.push(tk("localMix.reason.year_val", { year }));
            }

            if (code !== "rediscovery_unplayed" && code !== "rediscovery_long_ago" && code !== "rediscovery_rare" && code !== "appreciated") {
                if (reason.play_signal === "unplayed") {
                    parts.push(tk("localMix.reason.rediscovery_unplayed"));
                } else if (reason.play_signal === "favorite" && playCount > 0) {
                    parts.push(tk("localMix.reason.play_count", { count: playCount }));
                } else if (typeof days === "number" && days >= 30) {
                    parts.push(tk("localMix.reason.days_ago", { days }));
                }
            }

            return parts.filter(Boolean).join(" • ");
        },

        _getStatusText() {
            if (this._inFlight) return tk("localMix.status.loading");
            const susp = this.getSuspensionReason();
            if (susp === "off") return tk("localMix.status.off");
            if (susp === "radio") return tk("localMix.status.suspendedRadio");
            if (susp === "video") return tk("localMix.status.suspendedVideo");
            if (susp === "repeat") return tk("localMix.status.suspendedRepeat");
            if (susp === "no_seed") return tk("localMix.status.suspendedNoSeed");
            if (this._exhausted) return tk("localMix.status.exhausted");
            return tk("localMix.status.active", { profile: tk(`localMix.profile.${this.state.profile}`) });
        },

        syncUI() {
            const activeLocalTrack = this.getActiveLocalAudioTrack();
            const isUnavailable = !activeLocalTrack;
            const susp = this.getSuspensionReason();
            const isEffectivelyActive = !isUnavailable && this.state.enabled && !susp;
            const autoCount = this.getAutoTrackCount();
            const disabledTitle = tk("localMix.disabled.noLocalTrack");
            const normalTitle = `${tk("localMix.title")} — ${this._getStatusText()}`;

            // Bouton compact mini-barre
            const miniBtn = document.getElementById("mini-player-mix-btn");
            const miniDot = document.getElementById("mini-player-mix-dot");
            if (miniBtn) {
                miniBtn.disabled = isUnavailable;
                miniBtn.setAttribute("aria-disabled", String(isUnavailable));
                miniBtn.classList.toggle("is-disabled-no-track", isUnavailable);
                miniBtn.classList.toggle("active", !isUnavailable && this.state.enabled);
                miniBtn.classList.toggle("is-suspended", !isUnavailable && this.state.enabled && Boolean(susp));
                miniBtn.setAttribute("aria-pressed", String(!isUnavailable && this.state.enabled));
                miniBtn.title = isUnavailable ? disabledTitle : normalTitle;
            }
            if (miniDot) {
                miniDot.style.display = (!isUnavailable && this.state.enabled) ? "block" : "none";
                miniDot.classList.toggle("is-paused", Boolean(susp));
            }

            // Bouton compact vue « En cours d'écoute »
            const mainBtn = document.getElementById("player-btn-local-mix");
            if (mainBtn) {
                mainBtn.disabled = isUnavailable;
                mainBtn.setAttribute("aria-disabled", String(isUnavailable));
                mainBtn.classList.toggle("is-disabled-no-track", isUnavailable);
                mainBtn.classList.toggle("active", !isUnavailable && this.state.enabled);
                mainBtn.classList.toggle("is-suspended", !isUnavailable && this.state.enabled && Boolean(susp));
                mainBtn.setAttribute("aria-pressed", String(!isUnavailable && this.state.enabled));
                mainBtn.title = isUnavailable ? disabledTitle : normalTitle;
            }

            // Bouton compact dock Mode Ambiance
            const ambientBtn = document.getElementById("ambient-mix-btn");
            const ambientDot = document.getElementById("ambient-mix-dot");
            if (ambientBtn) {
                ambientBtn.disabled = isUnavailable;
                ambientBtn.setAttribute("aria-disabled", String(isUnavailable));
                ambientBtn.classList.toggle("is-disabled-no-track", isUnavailable);
                ambientBtn.classList.toggle("active", !isUnavailable && this.state.enabled);
                ambientBtn.classList.toggle("is-suspended", !isUnavailable && this.state.enabled && Boolean(susp));
                ambientBtn.setAttribute("aria-pressed", String(!isUnavailable && this.state.enabled));
                ambientBtn.title = isUnavailable ? disabledTitle : normalTitle;
            }
            if (ambientDot) {
                ambientDot.style.display = (!isUnavailable && this.state.enabled) ? "block" : "none";
                ambientDot.classList.toggle("is-paused", Boolean(susp));
            }

            // Synchroniser Shuffle, Repeat, Vider la file et Mini-lecteur
            const ap = window.AudioPlayer;
            if (ap) {
                if (typeof ap.updateShuffleUI === "function") ap.updateShuffleUI();
                if (typeof ap.updateRepeatUI === "function") ap.updateRepeatUI();
                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
            }
            if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
                window.MiniPlayerBridge.pushState(false);
            }

            // Panneau dans le tiroir File d'attente
            const panel = document.getElementById("queue-local-mix-panel");
            if (panel) {
                panel.classList.toggle("is-active", isEffectivelyActive);
                panel.classList.toggle("is-enabled", !isUnavailable && this.state.enabled);
                panel.classList.toggle("is-suspended", !isUnavailable && this.state.enabled && Boolean(susp));
                panel.classList.toggle("is-unavailable", isUnavailable);
            }
            const toggleBtn = document.getElementById("btn-local-mix-toggle");
            if (toggleBtn) {
                toggleBtn.disabled = isUnavailable;
                toggleBtn.setAttribute("aria-disabled", String(isUnavailable));
                toggleBtn.classList.toggle("is-disabled-no-track", isUnavailable);
                toggleBtn.classList.toggle("active", !isUnavailable && this.state.enabled);
                toggleBtn.setAttribute("aria-pressed", String(!isUnavailable && this.state.enabled));
                toggleBtn.textContent = (!isUnavailable && this.state.enabled) ? tk("localMix.on") : tk("localMix.off");
                toggleBtn.title = isUnavailable ? disabledTitle : normalTitle;
            }
            const statusEl = document.getElementById("local-mix-status-text");
            if (statusEl) {
                statusEl.textContent = isUnavailable ? disabledTitle : this._getStatusText();
            }
            document.querySelectorAll("#queue-local-mix-panel .mix-profile-pill").forEach((pill) => {
                const pid = pill.getAttribute("data-mix-profile");
                const active = pid === this.state.profile;
                pill.classList.toggle("active", active);
                pill.setAttribute("aria-pressed", String(active));
                if (pid) {
                    pill.textContent = tk(`localMix.profile.${pid}`);
                    pill.title = tk(`localMix.profile.${pid}Desc`);
                }
            });
            const regenBtn = document.getElementById("btn-local-mix-regenerate");
            const clearAutoBtn = document.getElementById("btn-local-mix-clear-auto");
            if (regenBtn) {
                regenBtn.style.display = (this.state.enabled || autoCount > 0) ? "inline-flex" : "none";
                regenBtn.disabled = this._inFlight || !this._resolveSeedTrack();
            }
            if (clearAutoBtn) {
                clearAutoBtn.style.display = autoCount > 0 ? "inline-flex" : "none";
                clearAutoBtn.disabled = autoCount === 0;
            }

            // Synchronisation formulaire Paramètres
            const cfgProf = document.getElementById("cfg-local-mix-profile");
            if (cfgProf && document.activeElement !== cfgProf) cfgProf.value = this.state.profile;
            const cfgThr = document.getElementById("cfg-local-mix-threshold");
            if (cfgThr && document.activeElement !== cfgThr) cfgThr.value = String(this.state.prefetchThreshold);
            const cfgDec = document.getElementById("cfg-local-mix-same-decade");
            if (cfgDec) cfgDec.checked = Boolean(this.state.sameDecadeOnly);
            const cfgAlb = document.getElementById("cfg-local-mix-allow-same-album");
            if (cfgAlb) cfgAlb.checked = Boolean(this.state.allowSameAlbum);
        },

        _bindControls() {
            const miniBtn = document.getElementById("mini-player-mix-btn");
            if (miniBtn && !miniBtn._mixBound) {
                miniBtn._mixBound = true;
                miniBtn.addEventListener("click", () => this.toggleEnabled());
            }
            const mainBtn = document.getElementById("player-btn-local-mix");
            if (mainBtn && !mainBtn._mixBound) {
                mainBtn._mixBound = true;
                mainBtn.addEventListener("click", () => this.toggleEnabled());
            }
            const ambientBtn = document.getElementById("ambient-mix-btn");
            if (ambientBtn && !ambientBtn._mixBound) {
                ambientBtn._mixBound = true;
                ambientBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.toggleEnabled();
                    if (window.AmbientVisualizer && typeof window.AmbientVisualizer.handleUserActivity === "function") {
                        window.AmbientVisualizer.handleUserActivity();
                    }
                });
            }
            const toggleBtn = document.getElementById("btn-local-mix-toggle");
            if (toggleBtn && !toggleBtn._mixBound) {
                toggleBtn._mixBound = true;
                toggleBtn.addEventListener("click", () => this.toggleEnabled());
            }
            const regenBtn = document.getElementById("btn-local-mix-regenerate");
            if (regenBtn && !regenBtn._mixBound) {
                regenBtn._mixBound = true;
                regenBtn.addEventListener("click", () => this.regenerateAutoMix());
            }
            const clearAutoBtn = document.getElementById("btn-local-mix-clear-auto");
            if (clearAutoBtn && !clearAutoBtn._mixBound) {
                clearAutoBtn._mixBound = true;
                clearAutoBtn.addEventListener("click", () => this.clearAutoTracks());
            }
            document.querySelectorAll("#queue-local-mix-panel .mix-profile-pill").forEach((pill) => {
                if (pill._mixBound) return;
                pill._mixBound = true;
                pill.addEventListener("click", () => {
                    const pid = pill.getAttribute("data-mix-profile");
                    if (pid) this.setProfile(pid);
                });
            });
        },
    };

    window.LocalMixManager = LocalMixManager;
})();
