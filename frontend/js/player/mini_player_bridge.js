// =========================================================
// SoundStash v8.0 - Pont Renderer <-> Electron (Tray, Thumbar, Mini-lecteur)
// Écoute onPlaybackCommand (respecte PartyLock) & synchronise l'état throtllé.
// =========================================================

(function () {
    const PROGRESS_THROTTLE_MS = 950;

    const MiniPlayerBridge = {
        _initialized: false,
        _miniPlayerOpen: false,
        _unsubscribeCmd: null,
        _unsubscribeVis: null,
        _themeObserver: null,
        _lastPushMs: 0,
        _lastKey: "",

        init() {
            if (this._initialized) return;
            this._initialized = true;

            const btn = document.getElementById("mini-player-float-btn");
            const isElectronAvailable = Boolean(
                window.electronAPI && typeof window.electronAPI.toggleMiniPlayer === "function"
            );

            if (btn) {
                if (!isElectronAvailable) {
                    btn.style.display = "none";
                } else {
                    btn.style.display = "";
                    btn.addEventListener("click", () => {
                        if (window.electronAPI && typeof window.electronAPI.toggleMiniPlayer === "function") {
                            window.electronAPI.toggleMiniPlayer().catch(() => {});
                        }
                    });
                }
            }

            if (window.electronAPI && typeof window.electronAPI.onPlaybackCommand === "function") {
                this._unsubscribeCmd = window.electronAPI.onPlaybackCommand((cmd, payload) => {
                    this.handleCommand(cmd, payload);
                });
            }

            if (window.electronAPI && typeof window.electronAPI.onMiniPlayerVisibility === "function") {
                this._unsubscribeVis = window.electronAPI.onMiniPlayerVisibility((isOpen) => {
                    this._miniPlayerOpen = Boolean(isOpen);
                    if (this._miniPlayerOpen) {
                        this.pushState(true);
                    }
                });
            }

            // Observer les changements de thème Dark/Light pour resynchroniser le Mini-lecteur
            try {
                this._themeObserver = new MutationObserver(() => {
                    this.pushState(true);
                });
                this._themeObserver.observe(document.documentElement, {
                    attributes: true,
                    attributeFilter: ["data-theme", "data-lang"]
                });
            } catch (e) {}
        },

        destroy() {
            if (typeof this._unsubscribeCmd === "function") {
                try { this._unsubscribeCmd(); } catch (e) {}
                this._unsubscribeCmd = null;
            }
            if (typeof this._unsubscribeVis === "function") {
                try { this._unsubscribeVis(); } catch (e) {}
                this._unsubscribeVis = null;
            }
            if (this._themeObserver) {
                try { this._themeObserver.disconnect(); } catch (e) {}
                this._themeObserver = null;
            }
            this._miniPlayerOpen = false;
            this._initialized = false;
        },

        handleCommand(cmd, payload = null) {
            const ap = window.AudioPlayer;
            if (!ap || !cmd) return false;

            // Respect strict du Mode Soirée (PartyLock) : bloquer les commandes de contrôle si verrouillé
            if (window.isPartyLockActive) {
                if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                    const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
                    const msg = tk ? tk("miniPlayer.partyLockBlocked") : "Mode Soirée actif : déverrouillez pour contrôler la lecture.";
                    if (typeof showToast === "function") {
                        showToast(msg, "warning", 2500);
                    }
                }
                return false;
            }

            if (ap.eqAudioCtx && ap.eqAudioCtx.state === "suspended") {
                ap.eqAudioCtx.resume().catch(() => {});
            }

            if (cmd === "play-pause") {
                ap.togglePlayPause();
                this.pushState(true);
                return true;
            }
            if (cmd === "next") {
                if (ap.isRadioPlaying && window.RadioManager && typeof window.RadioManager.jumpToLive === "function") {
                    window.RadioManager.jumpToLive();
                } else if (typeof ap.playNext === "function") {
                    ap.playNext();
                }
                this.pushState(true);
                return true;
            }
            if (cmd === "prev") {
                if (ap.isRadioPlaying && window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                    window.RadioManager.seekRelative(-15);
                } else if (typeof ap.playPrev === "function") {
                    ap.playPrev();
                }
                this.pushState(true);
                return true;
            }
            if (cmd === "seek-percent") {
                if (ap.isRadioPlaying || !ap.audio) return false;
                const pct = Number(payload);
                const dur = Number(ap.audio.duration);
                if (!Number.isFinite(pct) || !Number.isFinite(dur) || dur <= 0) return false;
                const clampedPct = Math.max(0, Math.min(100, pct));
                try {
                    ap.audio.currentTime = (clampedPct / 100) * dur;
                } catch (e) {
                    return false;
                }
                if (typeof ap.updateProgressUI === "function") {
                    ap.updateProgressUI();
                }
                this.pushState(true);
                return true;
            }
            return false;
        },

        buildStateSnapshot() {
            const ap = window.AudioPlayer;
            const theme = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
            const lang = (window.I18n && window.I18n.currentLang === "en") ? "en" : "fr";

            if (!ap) {
                return {
                    title: "",
                    artist: "",
                    album: "",
                    coverUrl: "/static/placeholder-cover.svg",
                    isPlaying: false,
                    isRadio: false,
                    currentTime: 0,
                    duration: 0,
                    theme,
                    lang
                };
            }

            const isRadio = Boolean(ap.isRadioPlaying && ap.currentRadio);
            const trk = (!isRadio && typeof ap.getEffectiveCurrentTrack === "function")
                ? ap.getEffectiveCurrentTrack()
                : ap.currentTrack;

            const thumbEl = document.getElementById("mini-player-thumb");
            const fallbackThumb = (thumbEl && thumbEl.getAttribute("src")) || "/static/placeholder-cover.svg";

            let title = "";
            let artist = "";
            let album = "";
            let coverUrl = fallbackThumb;

            if (isRadio && ap.currentRadio) {
                title = ap.currentRadio.name || "Radio Web";
                artist = ap.currentRadio.sub_label || ap.currentRadio.country || "Radio";
                coverUrl = fallbackThumb;
            } else if (trk) {
                title = trk.title || "";
                artist = trk.artist || (ap.currentAlbum ? ap.currentAlbum.artist : "") || "";
                album = trk.album || (ap.currentAlbum ? ap.currentAlbum.title : "") || "";
                coverUrl = trk.cover_url || trk.thumbnail_url || (ap.currentAlbum ? ap.currentAlbum.cover_url : "") || fallbackThumb;
            }

            const rawCur = (!isRadio && ap.audio && Number.isFinite(ap.audio.currentTime)) ? ap.audio.currentTime : 0;
            const dur = (!isRadio && ap.audio && Number.isFinite(ap.audio.duration) && ap.audio.duration > 0) ? ap.audio.duration : 0;
            const curTime = (dur > 0) ? Math.min(rawCur, dur) : rawCur;
            const localMixActive = Boolean(
                window.LocalMixManager &&
                typeof window.LocalMixManager.isControlsLocked === "function" &&
                window.LocalMixManager.isControlsLocked()
            );

            return {
                title,
                artist,
                album,
                coverUrl,
                isPlaying: Boolean(ap.isPlaying),
                isRadio,
                localMixActive,
                currentTime: curTime,
                duration: dur,
                theme,
                lang
            };
        },

        pushState(force = false) {
            if (!window.electronAPI || typeof window.electronAPI.updatePlaybackState !== "function") {
                return false;
            }
            const snap = this.buildStateSnapshot();
            const key = `${snap.title}|${snap.artist}|${snap.isPlaying}|${snap.isRadio}|${snap.localMixActive}|${Math.round(snap.duration || 0)}|${snap.theme}|${snap.lang}`;
            const now = Date.now();
            // Perf v8.0 : si le Mini-lecteur est fermé et qu'aucune métadonnée/état n'a changé,
            // ne rien envoyer en IPC sur les ticks timeupdate (zéro charge compositor / Win32).
            if (!force && key === this._lastKey) {
                if (!this._miniPlayerOpen) {
                    return false;
                }
                if ((now - this._lastPushMs) < PROGRESS_THROTTLE_MS) {
                    return false;
                }
            }
            this._lastKey = key;
            this._lastPushMs = now;
            try {
                window.electronAPI.updatePlaybackState(snap);
                return true;
            } catch (e) {
                return false;
            }
        }
    };

    window.MiniPlayerBridge = MiniPlayerBridge;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => MiniPlayerBridge.init());
    } else {
        MiniPlayerBridge.init();
    }
})();
