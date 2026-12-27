// =========================================================
// SoundStash v8.0 - Pont PC <-> Télécommande Mobile LAN
// - Zéro polling / zéro trafic tant que la télécommande est désactivée.
// - Relaie les commandes mobiles arrivées par WebSocket en respectant PartyLock.
// - Pousse l'état de lecture throtllé (~1s) vers POST /api/remote/state.
// =========================================================

(function () {
    const PUSH_THROTTLE_MS = 1000;

    const RemoteBridge = {
        enabled: false,
        connectedClients: 0,
        _lastPushMs: 0,
        _lastKey: "",
        _ambientObserver: null,
        _lastObservedAmbient: false,

        _isAmbientActive() {
            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) return true;
            if (document.body && document.body.classList.contains("ambient-mode-active")) return true;
            const overlay = document.getElementById("ambient-mode-overlay");
            return Boolean(overlay && overlay.style.display && overlay.style.display !== "none");
        },

        _syncAmbientObserver() {
            if (this.enabled && !this._ambientObserver && typeof MutationObserver !== "undefined" && document.body) {
                this._lastObservedAmbient = this._isAmbientActive();
                try {
                    this._ambientObserver = new MutationObserver(() => {
                        const cur = this._isAmbientActive();
                        if (cur !== this._lastObservedAmbient) {
                            this._lastObservedAmbient = cur;
                            this.pushState(true);
                        }
                    });
                    this._ambientObserver.observe(document.body, {
                        attributes: true,
                        attributeFilter: ["class"]
                    });
                } catch (e) {}
            } else if (!this.enabled && this._ambientObserver) {
                try { this._ambientObserver.disconnect(); } catch (e) {}
                this._ambientObserver = null;
            }
        },

        setConnectedClients(count) {
            const n = Math.max(0, parseInt(count, 10) || 0);
            const prev = this.connectedClients;
            this.connectedClients = n;
            if (this.enabled && n > 0 && prev === 0) {
                this.pushState(true);
            }
            return this.connectedClients;
        },

        setEnabled(flag) {
            const next = Boolean(flag);
            this.enabled = next;
            this._syncAmbientObserver();
            if (next) {
                this.pushState(true);
            } else {
                this.connectedClients = 0;
            }
            return this.enabled;
        },

        _extractCoverPathFromUrl(urlStr) {
            if (!urlStr || typeof urlStr !== "string") return "";
            const m = urlStr.match(/[?&]path=([^&]+)/);
            if (!m || !m[1]) return "";
            try {
                return decodeURIComponent(m[1]);
            } catch (e) {
                return "";
            }
        },

        buildStateSnapshot() {
            const ap = window.AudioPlayer;
            const lang = (window.I18n && window.I18n.currentLang === "en") ? "en" : "fr";
            const ambientActive = this._isAmbientActive();
            const partyLocked = Boolean(window.isPartyLockActive);

            if (!ap) {
                return {
                    title: "",
                    artist: "",
                    album: "",
                    isPlaying: false,
                    isRadio: false,
                    currentTime: 0,
                    duration: 0,
                    volume: 0.85,
                    muted: false,
                    queue: [],
                    radios: [],
                    ambientActive,
                    partyLocked,
                    lang
                };
            }

            const isRadio = Boolean(ap.isRadioPlaying && ap.currentRadio);
            const trk = (!isRadio && typeof ap.getEffectiveCurrentTrack === "function")
                ? ap.getEffectiveCurrentTrack()
                : ap.currentTrack;

            let title = "";
            let artist = "";
            let album = "";
            let trackPath = "";
            let coverPath = "";

            if (isRadio && ap.currentRadio) {
                title = ap.currentRadio.name || "Radio Web";
                artist = ap.currentRadio.sub_label || ap.currentRadio.country || "Radio";
            } else if (trk) {
                title = trk.title || "";
                artist = trk.artist || (ap.currentAlbum ? ap.currentAlbum.artist : "") || "";
                album = trk.album || (ap.currentAlbum ? ap.currentAlbum.title : "") || "";
                trackPath = String(trk.filepath || trk.path || "").trim();
                const covUrl = trk.cover_url || (ap.currentAlbum ? ap.currentAlbum.cover_url : "") || "";
                coverPath = this._extractCoverPathFromUrl(covUrl);
            }

            // Construire la file résumée (userQueue prioritaire + pistes de la playlist active)
            const queueSummary = [];
            if (Array.isArray(ap.userQueue)) {
                ap.userQueue.slice(0, 15).forEach((qItem, qIdx) => {
                    queueSummary.push({
                        index: qIdx,
                        title: qItem.title || "",
                        artist: qItem.artist || "",
                        album: qItem.album || "",
                        isCurrent: false,
                        fromUserQueue: true
                    });
                });
            }
            const activeList = (ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : (ap.playlist || []);
            if (Array.isArray(activeList) && activeList.length > 0) {
                const startIdx = Math.max(0, (typeof ap.currentIndex === "number" ? ap.currentIndex : 0));
                const sliceEnd = Math.min(activeList.length, startIdx + 20);
                for (let i = startIdx; i < sliceEnd; i++) {
                    const item = activeList[i];
                    if (!item) continue;
                    queueSummary.push({
                        index: i,
                        title: item.title || "",
                        artist: item.artist || (ap.currentAlbum ? ap.currentAlbum.artist : "") || "",
                        album: item.album || (ap.currentAlbum ? ap.currentAlbum.title : "") || "",
                        isCurrent: !isRadio && !ap.currentTrackIsFromQueue && i === ap.currentIndex,
                        fromUserQueue: false
                    });
                }
            }

            // Liste des stations Radio Web connues (favoris en priorité)
            const radiosSummary = [];
            if (window.RadioManager) {
                const rm = window.RadioManager;
                const seen = new Set();
                const activeStationId = (isRadio && ap.currentRadio) ? String(ap.currentRadio.stationuuid || ap.currentRadio.id || ap.currentRadio.name || "") : "";
                const pool = []
                    .concat(Array.isArray(rm.favorites) ? rm.favorites : [])
                    .concat(Array.isArray(rm.stations) ? rm.stations : []);
                for (const st of pool) {
                    if (!st || radiosSummary.length >= 30) break;
                    const sid = String(st.stationuuid || st.id || st.name || "").trim();
                    if (!sid || seen.has(sid)) continue;
                    seen.add(sid);
                    radiosSummary.push({
                        id: sid,
                        name: st.name || sid,
                        country: st.country || "",
                        tags: st.tags || "",
                        isActive: Boolean(isRadio && activeStationId && sid === activeStationId)
                    });
                }
            }

            const curTime = (!isRadio && ap.audio && Number.isFinite(ap.audio.currentTime)) ? ap.audio.currentTime : 0;
            const dur = (!isRadio && ap.audio && Number.isFinite(ap.audio.duration)) ? ap.audio.duration : 0;

            return {
                title,
                artist,
                album,
                track_path: trackPath,
                cover_path: coverPath,
                isPlaying: Boolean(ap.isPlaying),
                isRadio,
                currentTime: curTime,
                duration: dur,
                volume: typeof ap.volume === "number" ? ap.volume : 0.85,
                muted: Boolean(ap.isMuted),
                queue: queueSummary,
                radios: radiosSummary,
                ambientActive,
                partyLocked,
                lang
            };
        },

        _computeFastStateKey() {
            const ap = window.AudioPlayer;
            const lang = (window.I18n && window.I18n.currentLang === "en") ? "en" : "fr";
            const ambientActive = this._isAmbientActive();
            const partyLocked = Boolean(window.isPartyLockActive);
            if (!ap) {
                return `noap|${ambientActive}|${partyLocked}|${lang}`;
            }
            const isRadio = Boolean(ap.isRadioPlaying && ap.currentRadio);
            const trk = (!isRadio && typeof ap.getEffectiveCurrentTrack === "function")
                ? ap.getEffectiveCurrentTrack()
                : ap.currentTrack;
            const title = isRadio && ap.currentRadio ? (ap.currentRadio.name || "") : ((trk && trk.title) || "");
            const artist = isRadio && ap.currentRadio ? (ap.currentRadio.sub_label || ap.currentRadio.country || "") : ((trk && trk.artist) || "");
            const qLen = (Array.isArray(ap.userQueue) ? ap.userQueue.length : 0);
            const pLen = (Array.isArray(ap.activePlaylist) && ap.activePlaylist.length > 0)
                ? ap.activePlaylist.length
                : (Array.isArray(ap.playlist) ? ap.playlist.length : 0);
            const curIdx = typeof ap.currentIndex === "number" ? ap.currentIndex : -1;
            const rm = window.RadioManager;
            const rLen = rm ? ((Array.isArray(rm.favorites) ? rm.favorites.length : 0) + (Array.isArray(rm.stations) ? rm.stations.length : 0)) : 0;
            return `${title}|${artist}|${Boolean(ap.isPlaying)}|${isRadio}|${ap.volume}|${Boolean(ap.isMuted)}|${ambientActive}|${partyLocked}|${qLen}|${pLen}|${curIdx}|${Boolean(ap.currentTrackIsFromQueue)}|${rLen}|${lang}`;
        },

        pushState(force = false) {
            if (!this.enabled) return false;
            const key = this._computeFastStateKey();
            const now = Date.now();

            if (!force && key === this._lastKey) {
                // Perf v8.0 : si aucun mobile n'est connecté et que seul currentTime avance, 0 requête HTTP.
                if (this.connectedClients <= 0) {
                    return false;
                }
                if ((now - this._lastPushMs) < PUSH_THROTTLE_MS) {
                    return false;
                }
                // Envoi d'un tick ultra-léger (sans queue/radios/cover I/O)
                const ap = window.AudioPlayer;
                const isRadio = Boolean(ap && ap.isRadioPlaying && ap.currentRadio);
                const curTime = (!isRadio && ap && ap.audio && Number.isFinite(ap.audio.currentTime)) ? ap.audio.currentTime : 0;
                const dur = (!isRadio && ap && ap.audio && Number.isFinite(ap.audio.duration)) ? ap.audio.duration : 0;
                this._lastPushMs = now;
                fetch("/api/remote/state", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        tick_only: true,
                        currentTime: curTime,
                        duration: dur,
                        isPlaying: Boolean(ap && ap.isPlaying)
                    })
                }).catch(() => {});
                return true;
            }

            const snap = this.buildStateSnapshot();
            this._lastKey = key;
            this._lastPushMs = now;
            this._lastObservedAmbient = Boolean(snap.ambientActive);

            fetch("/api/remote/state", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(snap)
            }).catch(() => {});
            return true;
        },

        handleCommand(cmd, payload = null, role = "guest") {
            const ap = window.AudioPlayer;
            if (!ap || !cmd) return false;

            // Respect strict du Mode Soirée (PartyLock) pour les invités ; le rôle propriétaire garde la main
            const isOwner = String(role || "").toLowerCase() === "owner";
            if (window.isPartyLockActive && !isOwner) {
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
            if (cmd === "seek") {
                if (ap.isRadioPlaying || !ap.audio) return false;
                const targetSec = Number(payload);
                const dur = Number(ap.audio.duration);
                if (!Number.isFinite(targetSec) || targetSec < 0) return false;
                try {
                    ap.audio.currentTime = (Number.isFinite(dur) && dur > 0) ? Math.min(dur, targetSec) : targetSec;
                } catch (e) {
                    return false;
                }
                if (typeof ap.updateProgressUI === "function") ap.updateProgressUI();
                this.pushState(true);
                return true;
            }
            if (cmd === "volume") {
                const vol = Number(payload);
                if (!Number.isFinite(vol)) return false;
                if (typeof ap.setVolume === "function") {
                    ap.setVolume(Math.max(0, Math.min(1, vol)));
                }
                this.pushState(true);
                return true;
            }
            if (cmd === "mute") {
                if (typeof ap.toggleMute === "function") {
                    ap.toggleMute();
                }
                this.pushState(true);
                return true;
            }
            if (cmd === "play-radio") {
                const rm = window.RadioManager;
                if (!rm || typeof rm.playStation !== "function") return false;
                const wantedId = (payload && typeof payload === "object") ? String(payload.id || payload.name || "") : String(payload || "");
                const pool = []
                    .concat(Array.isArray(rm.favorites) ? rm.favorites : [])
                    .concat(Array.isArray(rm.stations) ? rm.stations : []);
                const match = pool.find((s) => s && (String(s.stationuuid || s.id || "") === wantedId || String(s.name || "") === wantedId));
                if (!match) return false;
                rm.playStation(match);
                this.pushState(true);
                return true;
            }
            if (cmd === "stop-radio") {
                if (ap.isRadioPlaying) {
                    ap.pause();
                    ap.isRadioPlaying = false;
                    ap.currentRadio = null;
                    fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
                    if (window.RadioManager && typeof window.RadioManager.stopStatusPolling === "function") {
                        window.RadioManager.stopStatusPolling();
                    }
                    if (typeof ap.updatePlayStateUI === "function") ap.updatePlayStateUI();
                }
                this.pushState(true);
                return true;
            }
            if (cmd === "play-queue-index") {
                if (!payload || typeof payload !== "object") return false;
                const idx = parseInt(payload.index, 10);
                if (!Number.isFinite(idx) || idx < 0) return false;
                if (payload.fromUserQueue && Array.isArray(ap.userQueue) && idx < ap.userQueue.length) {
                    const [picked] = ap.userQueue.splice(idx, 1);
                    if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
                    if (typeof ap.playQueueTrack === "function") ap.playQueueTrack(picked);
                    this.pushState(true);
                    return true;
                }
                if (Array.isArray(ap.playlist) && idx < ap.playlist.length && typeof ap.playTrackAtIndex === "function") {
                    ap.playTrackAtIndex(idx);
                    this.pushState(true);
                    return true;
                }
                return false;
            }
            if (cmd === "toggle-ambient") {
                // Appelle uniquement l'API publique / boutons existants (zone ambient/* strictement intouchée)
                const isActive = this._isAmbientActive();
                let handled = false;
                if (isActive) {
                    if (window.AmbientVisualizer && typeof window.AmbientVisualizer.exit === "function") {
                        window.AmbientVisualizer.exit();
                        handled = true;
                    } else {
                        const exitBtn = document.getElementById("ambient-exit-btn");
                        if (exitBtn) {
                            exitBtn.click();
                            handled = true;
                        }
                    }
                } else {
                    if (window.AmbientVisualizer && typeof window.AmbientVisualizer.enter === "function") {
                        window.AmbientVisualizer.enter();
                        handled = true;
                    } else if (window.AmbientVisualizer && typeof window.AmbientVisualizer.toggle === "function") {
                        window.AmbientVisualizer.toggle();
                        handled = true;
                    } else {
                        const ambBtn = document.getElementById("mini-player-ambient-btn");
                        if (ambBtn) {
                            ambBtn.click();
                            handled = true;
                        }
                    }
                }
                if (handled) {
                    this.pushState(true);
                }
                return handled;
            }
            return false;
        }
    };

    window.RemoteBridge = RemoteBridge;
})();
