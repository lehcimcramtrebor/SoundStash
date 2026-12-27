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
        _lastPushMs: 0,
        _lastKey: "",

        setEnabled(flag) {
            const next = Boolean(flag);
            this.enabled = next;
            if (next) {
                this.pushState(true);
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
            const ambientActive = Boolean(window.AmbientVisualizer && window.AmbientVisualizer.isActive);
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

        pushState(force = false) {
            if (!this.enabled) return false;
            const snap = this.buildStateSnapshot();
            const key = `${snap.title}|${snap.artist}|${snap.isPlaying}|${snap.isRadio}|${snap.volume}|${snap.muted}|${snap.ambientActive}|${snap.partyLocked}|${snap.queue.length}`;
            const now = Date.now();
            if (!force && key === this._lastKey && (now - this._lastPushMs) < PUSH_THROTTLE_MS) {
                return false;
            }
            this._lastKey = key;
            this._lastPushMs = now;

            fetch("/api/remote/state", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(snap)
            }).catch(() => {});
            return true;
        },

        handleCommand(cmd, payload = null) {
            const ap = window.AudioPlayer;
            if (!ap || !cmd) return false;

            // Respect strict du Mode Soirée (PartyLock)
            if (window.isPartyLockActive) {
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
                // Appelle uniquement l'API publique / bouton existant (zone ambient/* intouchée)
                if (window.AmbientVisualizer && typeof window.AmbientVisualizer.toggle === "function") {
                    window.AmbientVisualizer.toggle();
                    this.pushState(true);
                    return true;
                }
                const ambBtn = document.getElementById("mini-player-ambient-btn");
                if (ambBtn) {
                    ambBtn.click();
                    this.pushState(true);
                    return true;
                }
                return false;
            }
            return false;
        }
    };

    window.RemoteBridge = RemoteBridge;
})();
