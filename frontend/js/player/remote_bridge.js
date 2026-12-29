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
        _lastObservedPartyLock: false,

        _isAmbientActive() {
            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) return true;
            if (document.body && document.body.classList.contains("ambient-mode-active")) return true;
            const overlay = document.getElementById("ambient-mode-overlay");
            return Boolean(overlay && overlay.style.display && overlay.style.display !== "none");
        },

        _syncAmbientObserver() {
            if (this.enabled && !this._ambientObserver && typeof MutationObserver !== "undefined" && document.body) {
                this._lastObservedAmbient = this._isAmbientActive();
                this._lastObservedPartyLock = Boolean(window.isPartyLockActive || document.body.classList.contains("party-lock-active"));
                try {
                    this._ambientObserver = new MutationObserver(() => {
                        const cur = this._isAmbientActive();
                        const curParty = Boolean(window.isPartyLockActive || document.body.classList.contains("party-lock-active"));
                        if (cur !== this._lastObservedAmbient || curParty !== this._lastObservedPartyLock) {
                            this._lastObservedAmbient = cur;
                            this._lastObservedPartyLock = curParty;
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
            if (n > 0 && !this.enabled) {
                this.enabled = true;
                this._syncAmbientObserver();
            }
            this.connectedClients = n;
            if (this.enabled && n > 0 && prev === 0) {
                this.pushState(true);
            }
            if (window.RemoteQrOverlay && typeof window.RemoteQrOverlay.updateGuestCount === "function") {
                window.RemoteQrOverlay.updateGuestCount(n);
            }
            if (window.RemoteDrawer && typeof window.RemoteDrawer.syncVisibility === "function") {
                window.RemoteDrawer.syncVisibility();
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
            if (window.RemoteDrawer && typeof window.RemoteDrawer.syncVisibility === "function") {
                window.RemoteDrawer.syncVisibility();
            }
            return this.enabled;
        },

        _getRadioPool(rm) {
            if (!rm) return [];
            const st = (rm.state && typeof rm.state === "object") ? rm.state : null;
            const rawPool = []
                .concat(st && Array.isArray(st.favorites) ? st.favorites : [])
                .concat(st && Array.isArray(st.custom) ? st.custom : [])
                .concat(st && Array.isArray(st.browseResults) ? st.browseResults : [])
                .concat(Array.isArray(rm.favorites) ? rm.favorites : [])
                .concat(Array.isArray(rm.stations) ? rm.stations : []);
            const seenIds = new Set();
            const seenUrls = new Set();
            const deduped = [];
            for (const item of rawPool) {
                if (!item || typeof item !== "object") continue;
                const sid = String(item.stationuuid || item.id || item.url || item.name || "").trim();
                const url = String(item.url || item.url_resolved || "").trim();
                if (!sid || seenIds.has(sid) || (url && seenUrls.has(url))) continue;
                seenIds.add(sid);
                if (url) seenUrls.add(url);
                deduped.push(item);
            }
            return deduped;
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
            let coverRemoteUrl = "";
            let currentTrackId = null;
            let currentRequestedBy = null;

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
                if (!coverPath && typeof covUrl === "string" && covUrl.trim().startsWith("https://")) {
                    coverRemoteUrl = covUrl.trim();
                }
                if (typeof trk.track_id === "string" && (trk.track_id.startsWith("v_") || trk.track_id.startsWith("yt:"))) {
                    currentTrackId = trk.track_id;
                } else if (trk.track_id != null && Number.isFinite(Number(trk.track_id))) {
                    currentTrackId = Number(trk.track_id);
                } else if (typeof trk.id === "string" && (trk.id.startsWith("v_") || trk.id.startsWith("yt:"))) {
                    currentTrackId = trk.id;
                } else if (trk.id != null && Number.isFinite(Number(trk.id))) {
                    currentTrackId = Number(trk.id);
                } else if (trk.is_online && trk.video_id) {
                    currentTrackId = `yt:${String(trk.video_id).trim()}`;
                }
                currentRequestedBy = (typeof trk.requested_by === "string" && trk.requested_by.trim())
                    ? trk.requested_by.trim()
                    : null;
            }

            // Construire la file "À suivre" unifiée (userQueue prioritaire + pistes à venir de la playlist)
            const queueSummary = [];
            if (Array.isArray(ap.userQueue)) {
                ap.userQueue.slice(0, 30).forEach((qItem, qIdx) => {
                    const isVid = Boolean(qItem && (qItem.type === "video" || qItem.is_video));
                    queueSummary.push({
                        queue_index: queueSummary.length,
                        index: qIdx,
                        source: "user_queue",
                        title: qItem.title || "",
                        artist: qItem.artist || "",
                        album: qItem.album || "",
                        isCurrent: false,
                        fromUserQueue: true,
                        media_type: isVid ? "video" : "audio",
                        request_id: qItem.request_id || null,
                        track_id: qItem.track_id != null ? qItem.track_id : (qItem.id != null ? qItem.id : null),
                        requested_by: qItem.requested_by || null,
                        requested_by_session_id: qItem.requested_by_session_id || null,
                        requested_by_role: qItem.requested_by_role || null
                    });
                });
            }
            const baseList = (ap.playbackContext && Array.isArray(ap.playbackContext.playlist) && ap.playbackContext.playlist.length > 0)
                ? ap.playbackContext.playlist
                : ((ap.activePlaylist && ap.activePlaylist.length > 0) ? ap.activePlaylist : (ap.playlist || []));
            const baseCurIdx = (ap.playbackContext && typeof ap.playbackContext.currentIndex === "number")
                ? ap.playbackContext.currentIndex
                : (typeof ap.currentIndex === "number" ? ap.currentIndex : -1);
            if (!isRadio && Array.isArray(baseList) && baseList.length > 0 && baseCurIdx >= 0) {
                const startIdx = baseCurIdx + 1;
                const sliceEnd = Math.min(baseList.length, startIdx + 25);
                for (let i = startIdx; i < sliceEnd; i++) {
                    const item = baseList[i];
                    if (!item) continue;
                    const isVid = Boolean(item.type === "video" || item.is_video);
                    queueSummary.push({
                        queue_index: queueSummary.length,
                        index: i,
                        source: "playlist",
                        title: item.title || "",
                        artist: item.artist || (ap.currentAlbum ? ap.currentAlbum.artist : "") || "",
                        album: item.album || (ap.currentAlbum ? ap.currentAlbum.title : "") || "",
                        isCurrent: false,
                        fromUserQueue: false,
                        media_type: isVid ? "video" : "audio",
                        request_id: item.request_id || null,
                        track_id: item.track_id != null ? item.track_id : (item.id != null ? item.id : null),
                        requested_by: item.requested_by || null,
                        requested_by_session_id: item.requested_by_session_id || null,
                        requested_by_role: item.requested_by_role || null
                    });
                }
            }

            // Liste des stations Radio Web connues (favoris, personnalisées puis résultats)
            const radiosSummary = [];
            if (window.RadioManager) {
                const rm = window.RadioManager;
                const activeStationObj = isRadio
                    ? (ap.currentRadio || (rm.state ? rm.state.currentStation : null))
                    : null;
                const activeStationId = activeStationObj
                    ? String(activeStationObj.stationuuid || activeStationObj.id || activeStationObj.url || activeStationObj.name || "").trim()
                    : "";
                const activeStationUrl = activeStationObj
                    ? String(activeStationObj.url || activeStationObj.url_resolved || "").trim()
                    : "";
                const pool = this._getRadioPool(rm);
                for (const st of pool) {
                    if (radiosSummary.length >= 30) break;
                    const sid = String(st.stationuuid || st.id || st.url || st.name || "").trim();
                    const sUrl = String(st.url || st.url_resolved || "").trim();
                    if (!sid) continue;
                    const isActiveStation = Boolean(
                        isRadio && (
                            (activeStationId && sid === activeStationId) ||
                            (activeStationUrl && sUrl && sUrl === activeStationUrl)
                        )
                    );
                    radiosSummary.push({
                        id: sid,
                        name: st.name || sid,
                        country: st.country || "",
                        tags: st.tags || "",
                        isActive: isActiveStation
                    });
                }
            }

            const curTime = (!isRadio && ap.audio && Number.isFinite(ap.audio.currentTime)) ? ap.audio.currentTime : 0;
            const dur = (!isRadio && ap.audio && Number.isFinite(ap.audio.duration)) ? ap.audio.duration : 0;

            const lyricsPayload = (!isRadio && window.LyricsViewer && typeof window.LyricsViewer.getRemotePayload === "function")
                ? window.LyricsViewer.getRemotePayload()
                : { available: false, synced: false, lines: [], plain_text: "", offset_ms: 0, track_key: "", source: "none" };

            return {
                title,
                artist,
                album,
                track_path: trackPath,
                cover_path: coverPath,
                cover_remote_url: coverRemoteUrl,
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
                currentTrackId,
                currentRequestedBy,
                lyrics: lyricsPayload,
                lang
            };
        },

        enqueueJukeboxTrack(trackObj) {
            const ap = window.AudioPlayer;
            if (!ap || !trackObj) return -1;
            if (!Array.isArray(ap.userQueue)) ap.userQueue = [];
            // Insertion FIFO stricte : fin du bloc des demandes Jukebox existantes,
            // avant toute piste autoMix et avant le reste de la playlist de fond.
            let lastJbIdx = -1;
            for (let i = 0; i < ap.userQueue.length; i++) {
                if (ap.userQueue[i] && (ap.userQueue[i].isJukeboxRequest || ap.userQueue[i].request_id)) {
                    lastJbIdx = i;
                }
            }
            let insertAt = ap.userQueue.length;
            if (lastJbIdx >= 0) {
                insertAt = lastJbIdx + 1;
            } else {
                const firstAutoIdx = ap.userQueue.findIndex((it) => Boolean(it && it.autoMix));
                insertAt = firstAutoIdx >= 0 ? firstAutoIdx : ap.userQueue.length;
            }
            ap.userQueue.splice(insertAt, 0, trackObj);
            if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
            if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") ap.renderQueueDrawer();
            return insertAt;
        },

        _getUpcomingPlaylistRefs() {
            const ap = window.AudioPlayer;
            if (!ap) return { lists: [], startIdx: 0, upcomingLen: 0 };
            const useCtx = Boolean(ap.playbackContext && Array.isArray(ap.playbackContext.playlist) && ap.playbackContext.playlist.length > 0);
            const curIdx = useCtx
                ? (typeof ap.playbackContext.currentIndex === "number" ? ap.playbackContext.currentIndex : -1)
                : (typeof ap.currentIndex === "number" ? ap.currentIndex : -1);
            if (curIdx < 0) return { lists: [], startIdx: 0, upcomingLen: 0 };
            const startIdx = curIdx + 1;
            const lists = [];
            if (useCtx) lists.push(ap.playbackContext.playlist);
            if (Array.isArray(ap.playlist) && !lists.includes(ap.playlist)) lists.push(ap.playlist);
            if (Array.isArray(ap.activePlaylist) && !lists.includes(ap.activePlaylist)) lists.push(ap.activePlaylist);
            const primary = lists[0] || [];
            return { lists, startIdx, upcomingLen: Math.max(0, primary.length - startIdx) };
        },

        removeQueueItemByIndex(queueIndex) {
            const ap = window.AudioPlayer;
            if (!ap) return false;
            const qIdx = parseInt(queueIndex, 10);
            if (!Number.isFinite(qIdx) || qIdx < 0) return false;
            if (!Array.isArray(ap.userQueue)) ap.userQueue = [];
            const uLen = ap.userQueue.length;
            if (qIdx < uLen) {
                ap.userQueue.splice(qIdx, 1);
                this._refreshPcNowPlayingUI({ queueChanged: true });
                return true;
            }
            const { lists, startIdx, upcomingLen } = this._getUpcomingPlaylistRefs();
            const plOff = qIdx - uLen;
            if (plOff < 0 || plOff >= upcomingLen) return false;
            const targetPlIdx = startIdx + plOff;
            lists.forEach((lst) => {
                if (targetPlIdx >= 0 && targetPlIdx < lst.length) {
                    lst.splice(targetPlIdx, 1);
                }
            });
            this._refreshPcNowPlayingUI({ queueChanged: true, trackChanged: false });
            if (typeof ap.refreshNowPlayingIfVisible === "function") ap.refreshNowPlayingIfVisible();
            return true;
        },

        reorderQueueItem(fromIndex, toIndex) {
            const ap = window.AudioPlayer;
            if (!ap) return false;
            const fi = parseInt(fromIndex, 10);
            const ti = parseInt(toIndex, 10);
            if (!Number.isFinite(fi) || !Number.isFinite(ti) || fi < 0 || ti < 0) return false;
            if (!Array.isArray(ap.userQueue)) ap.userQueue = [];
            const uLen = ap.userQueue.length;
            const { lists, startIdx, upcomingLen } = this._getUpcomingPlaylistRefs();
            const total = uLen + upcomingLen;
            if (fi >= total || ti >= total) return false;
            if (fi === ti) return true;

            if (fi < uLen && ti < uLen) {
                const [moved] = ap.userQueue.splice(fi, 1);
                ap.userQueue.splice(ti, 0, moved);
            } else if (fi >= uLen && ti >= uLen) {
                const fromPl = startIdx + (fi - uLen);
                const toPl = startIdx + (ti - uLen);
                lists.forEach((lst) => {
                    if (fromPl < lst.length && toPl < lst.length) {
                        const [m] = lst.splice(fromPl, 1);
                        lst.splice(toPl, 0, m);
                    }
                });
            } else if (fi >= uLen && ti < uLen) {
                // Monter un titre de la playlist à venir dans userQueue
                const fromPl = startIdx + (fi - uLen);
                let picked = null;
                lists.forEach((lst, lIdx) => {
                    if (fromPl < lst.length) {
                        const [m] = lst.splice(fromPl, 1);
                        if (lIdx === 0) picked = m;
                    }
                });
                if (picked) ap.userQueue.splice(ti, 0, picked);
            } else {
                // Descendre un titre de userQueue dans la playlist à venir
                const [picked] = ap.userQueue.splice(fi, 1);
                const newULen = ap.userQueue.length;
                const destPl = startIdx + Math.max(0, ti - newULen);
                lists.forEach((lst) => {
                    const clamped = Math.min(lst.length, destPl);
                    lst.splice(clamped, 0, picked);
                });
            }
            this._refreshPcNowPlayingUI({ queueChanged: true });
            if (typeof ap.refreshNowPlayingIfVisible === "function") ap.refreshNowPlayingIfVisible();
            return true;
        },

        clearUpcomingQueue() {
            const ap = window.AudioPlayer;
            if (!ap) return false;
            ap.userQueue = [];
            const { lists, startIdx } = this._getUpcomingPlaylistRefs();
            lists.forEach((lst) => {
                if (startIdx >= 0 && startIdx < lst.length) {
                    lst.splice(startIdx);
                }
            });
            this._refreshPcNowPlayingUI({ queueChanged: true });
            if (typeof ap.refreshNowPlayingIfVisible === "function") ap.refreshNowPlayingIfVisible();
            return true;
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
            const rPool = rm ? this._getRadioPool(rm) : [];
            const rLen = rPool.length;
            const rSig = rPool.slice(0, 30).map((s) => String(s.stationuuid || s.id || s.url || s.name || "")).join(",");
            const activeRadObj = isRadio ? (ap.currentRadio || (rm && rm.state ? rm.state.currentStation : null)) : null;
            const activeRadId = activeRadObj ? String(activeRadObj.stationuuid || activeRadObj.id || activeRadObj.url || activeRadObj.name || "") : "";
            const curReqBy = (!isRadio && trk && trk.requested_by) ? String(trk.requested_by) : "";
            const curCovRemote = (!isRadio && trk && typeof trk.cover_url === "string" && trk.cover_url.startsWith("https://"))
                ? trk.cover_url
                : "";
            const jbSig = Array.isArray(ap.userQueue)
                ? ap.userQueue.map((it) => (it && it.request_id) ? it.request_id : "").join(",")
                : "";
            return `${title}|${artist}|${Boolean(ap.isPlaying)}|${isRadio}|${ap.volume}|${Boolean(ap.isMuted)}|${ambientActive}|${partyLocked}|${qLen}|${pLen}|${curIdx}|${Boolean(ap.currentTrackIsFromQueue)}|${rLen}|${rSig}|${activeRadId}|${lang}|${curReqBy}|${curCovRemote}|${jbSig}`;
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

        _refreshPcNowPlayingUI(opts = {}) {
            const ap = window.AudioPlayer;
            if (!ap) return;
            const trackChanged = Boolean(opts.trackChanged);
            const queueChanged = Boolean(opts.queueChanged);
            const radioChanged = Boolean(opts.radioChanged);
            const progressChanged = Boolean(opts.progressChanged);

            const isRadio = Boolean(ap.isRadioPlaying && ap.currentRadio);
            const effTrack = (!isRadio && typeof ap.getEffectiveCurrentTrack === "function")
                ? ap.getEffectiveCurrentTrack()
                : ap.currentTrack;

            if (!isRadio && effTrack && (trackChanged || radioChanged)) {
                if (typeof ap.updateCurrentTrackUI === "function") {
                    ap.updateCurrentTrackUI(effTrack);
                }
            }
            if (trackChanged || radioChanged) {
                if (typeof ap.renderPlayerTab === "function") {
                    ap.renderPlayerTab();
                }
                if (typeof ap.updateActiveTrackInAllContainer === "function") {
                    ap.updateActiveTrackInAllContainer();
                }
            }
            if (typeof ap.updatePlayStateUI === "function") {
                ap.updatePlayStateUI();
            }
            if (progressChanged && typeof ap.updateProgressUI === "function") {
                ap.updateProgressUI();
            }
            if (queueChanged || trackChanged || radioChanged) {
                if (typeof ap.updateQueueBadges === "function") {
                    ap.updateQueueBadges();
                }
                if (ap.isQueueDrawerOpen && typeof ap.renderQueueDrawer === "function") {
                    ap.renderQueueDrawer();
                }
            }
            if (trackChanged && !isRadio && effTrack && window.LyricsViewer && typeof window.LyricsViewer.loadForTrack === "function") {
                window.LyricsViewer.loadForTrack(effTrack);
            }
            if (typeof ap.syncSystemMediaState === "function") {
                ap.syncSystemMediaState();
            }
            this.pushState(true);
        },

        _resolveAlbumFolder(rawPath) {
            const fp = String(rawPath || "").trim();
            if (!fp) return "";
            const idx = Math.max(fp.lastIndexOf("/"), fp.lastIndexOf("\\"));
            return idx > 0 ? fp.slice(0, idx) : "";
        },

        _buildLocalTrackObj(rawItem, defaults = {}) {
            if (!rawItem || typeof rawItem !== "object" || !rawItem.path) return null;
            const rawPath = String(rawItem.path);
            const albumFolder = this._resolveAlbumFolder(rawPath);
            const covSource = String(rawItem.cover_path || defaults.cover_path || albumFolder || rawPath);
            const reqBy = (typeof (rawItem.requested_by || defaults.requested_by) === "string" && String(rawItem.requested_by || defaults.requested_by).trim())
                ? String(rawItem.requested_by || defaults.requested_by).trim()
                : null;
            const isVid = Boolean(rawItem.is_video || String(rawItem.media_type || "").toLowerCase() === "video");
            const tid = rawItem.track_id != null ? rawItem.track_id : rawItem.id;
            return {
                id: tid,
                track_id: tid,
                request_id: rawItem.request_id || defaults.request_id || null,
                requested_by: reqBy,
                requested_by_session_id: rawItem.requested_by_session_id || defaults.requested_by_session_id || null,
                requested_by_role: rawItem.requested_by_role || defaults.requested_by_role || "guest",
                isJukeboxRequest: Boolean(defaults.isJukeboxRequest || rawItem.request_id || defaults.request_id || reqBy),
                title: String(rawItem.title || defaults.title || "Track"),
                artist: String(rawItem.artist || defaults.artist || ""),
                album: String(rawItem.album || defaults.album || ""),
                album_path: isVid ? undefined : (albumFolder || undefined),
                duration: Number(rawItem.duration || 0),
                track_number: rawItem.track_number != null ? rawItem.track_number : null,
                filepath: rawPath,
                path: rawPath,
                rel_path: rawPath,
                type: isVid ? "video" : "audio",
                is_video: isVid,
                is_concert: Boolean(rawItem.is_concert),
                stream_url: isVid ? "" : `/api/audio/stream-local?path=${encodeURIComponent(rawPath)}`,
                cover_url: isVid
                    ? `/api/videos/thumbnail?path=${encodeURIComponent(rawPath)}`
                    : `/api/audio/cover?path=${encodeURIComponent(covSource)}`
            };
        },

        reportPlaybackError(trackObj, message) {
            if (!this.enabled) return;
            const payload = {
                title: (trackObj && trackObj.title) ? String(trackObj.title) : "",
                artist: (trackObj && trackObj.artist) ? String(trackObj.artist) : "",
                is_online: Boolean(trackObj && (trackObj.is_online || trackObj.video_id)),
                video_id: (trackObj && trackObj.video_id) ? String(trackObj.video_id) : "",
                message: String(message || "Impossible de lire ce flux audio (format ou réseau non supporté).")
            };
            fetch("/api/remote/playback-error", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
            }).catch(() => {});
            this.pushState(true);
        },

        _buildOnlineTrackObj(rawItem, defaults = {}) {
            if (!rawItem || typeof rawItem !== "object") return null;
            const vid = String(rawItem.video_id || rawItem.id || "").trim();
            if (!vid) return null;
            const title = String(rawItem.title || defaults.title || "Track").trim();
            const artist = String(rawItem.artist || defaults.artist || "").trim();
            const album = String(rawItem.album || defaults.album || "").trim();
            const rawCov = String(rawItem.cover_url || rawItem.thumbnail || defaults.cover_url || "").trim();
            const coverUrl = rawCov.startsWith("https://")
                ? rawCov
                : `https://i.ytimg.com/vi/${encodeURIComponent(vid)}/hqdefault.jpg`;
            const durNum = Number(rawItem.duration_sec != null ? rawItem.duration_sec : (rawItem.duration || 0));
            const reqBy = (typeof defaults.requested_by === "string" && defaults.requested_by.trim())
                ? defaults.requested_by.trim()
                : null;
            return {
                id: `yt:${vid}`,
                track_id: `yt:${vid}`,
                video_id: vid,
                is_online: true,
                request_id: rawItem.request_id || defaults.request_id || null,
                requested_by: reqBy,
                requested_by_session_id: defaults.requested_by_session_id || null,
                requested_by_role: defaults.requested_by_role || "guest",
                isJukeboxRequest: Boolean(defaults.isJukeboxRequest || rawItem.request_id || defaults.request_id || reqBy),
                title,
                artist,
                album,
                duration: Number.isFinite(durNum) && durNum > 0 ? durNum : 0,
                track_number: rawItem.track_number != null ? rawItem.track_number : null,
                filepath: "",
                path: "",
                rel_path: "",
                type: "audio",
                is_video: false,
                stream_url: `/api/stream?id=${encodeURIComponent(vid)}`,
                cover_url: coverUrl
            };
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

            if (cmd === "play-pause" || cmd === "toggle") {
                ap.togglePlayPause();
                this._refreshPcNowPlayingUI({});
                return true;
            }
            if (cmd === "play") {
                if (!ap.isPlaying) {
                    if (typeof ap.play === "function") ap.play();
                    else if (typeof ap.togglePlayPause === "function") ap.togglePlayPause();
                }
                this._refreshPcNowPlayingUI({});
                return true;
            }
            if (cmd === "pause") {
                if (ap.isPlaying) {
                    if (typeof ap.pause === "function") ap.pause();
                    else if (typeof ap.togglePlayPause === "function") ap.togglePlayPause();
                }
                this._refreshPcNowPlayingUI({});
                return true;
            }
            if (cmd === "next") {
                if (ap.isRadioPlaying && window.RadioManager && typeof window.RadioManager.jumpToLive === "function") {
                    window.RadioManager.jumpToLive();
                    this._refreshPcNowPlayingUI({ radioChanged: true });
                } else if (typeof ap.playNext === "function") {
                    ap.playNext();
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                } else {
                    this.pushState(true);
                }
                return true;
            }
            if (cmd === "prev") {
                if (ap.isRadioPlaying && window.RadioManager && typeof window.RadioManager.seekRelative === "function") {
                    window.RadioManager.seekRelative(-15);
                    this._refreshPcNowPlayingUI({ radioChanged: true });
                } else if (typeof ap.playPrev === "function") {
                    ap.playPrev();
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                } else {
                    this.pushState(true);
                }
                return true;
            }
            if (cmd === "set-lyrics-offset") {
                if (!isOwner) return false;
                const offVal = (payload && typeof payload === "object") ? Number(payload.offset_ms) : Number(payload);
                if (!Number.isFinite(offVal)) return false;
                if (window.LyricsViewer && typeof window.LyricsViewer.setOffsetMs === "function") {
                    window.LyricsViewer.setOffsetMs(offVal, false);
                }
                return true;
            }
            if (cmd === "seek") {
                if (ap.isRadioPlaying || !ap.audio) return false;
                const targetSec = Number(payload);
                const dur = Number(ap.audio.duration);
                if (!Number.isFinite(targetSec) || targetSec < 0) return false;
                const appliedTarget = (Number.isFinite(dur) && dur > 0) ? Math.min(dur, targetSec) : targetSec;
                ap._seekGuardUntilMs = Date.now() + 600;
                ap._seekGuardTargetSec = appliedTarget;
                try {
                    ap.audio.currentTime = appliedTarget;
                } catch (e) {
                    return false;
                }
                if (window.LyricsViewer && typeof window.LyricsViewer.syncTime === "function") {
                    window.LyricsViewer.syncTime(appliedTarget, true);
                }
                this._refreshPcNowPlayingUI({ progressChanged: true });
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
            if (cmd === "play-radio" || cmd === "radio") {
                const rm = window.RadioManager;
                if (!rm || typeof rm.playStation !== "function") return false;
                const wantedId = (payload && typeof payload === "object") ? String(payload.id || payload.stationuuid || "").trim() : String(payload || "").trim();
                const wantedName = (payload && typeof payload === "object") ? String(payload.name || "").trim() : wantedId;
                const pool = this._getRadioPool(rm);
                const match = pool.find((s) => s && (
                    (wantedId && (
                        String(s.stationuuid || "") === wantedId ||
                        String(s.id || "") === wantedId ||
                        String(s.url || "") === wantedId
                    )) ||
                    (wantedName && String(s.name || "") === wantedName)
                ));
                if (!match) return false;
                rm.playStation(match);
                this._refreshPcNowPlayingUI({ radioChanged: true, queueChanged: true });
                return true;
            }
            if (cmd === "stop-radio") {
                if (ap.isRadioPlaying) {
                    if (typeof ap.pause === "function") ap.pause();
                    ap.isRadioPlaying = false;
                    ap.currentRadio = null;
                    fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
                    if (window.RadioManager) {
                        if (window.RadioManager.state) {
                            window.RadioManager.state.isPlaying = false;
                            window.RadioManager.state.currentStation = null;
                        }
                        if (typeof window.RadioManager.stopStatusPolling === "function") {
                            window.RadioManager.stopStatusPolling();
                        }
                    }
                }
                this._refreshPcNowPlayingUI({ radioChanged: true, queueChanged: true });
                return true;
            }
            if (cmd === "play-queue-index") {
                if (!payload || typeof payload !== "object") return false;
                const idx = parseInt(payload.index, 10);
                if (!Number.isFinite(idx) || idx < 0) return false;
                if (payload.fromUserQueue && Array.isArray(ap.userQueue) && idx < ap.userQueue.length) {
                    const [picked] = ap.userQueue.splice(idx, 1);
                    if (typeof ap.playQueueTrack === "function") ap.playQueueTrack(picked);
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                    return true;
                }
                const targetList = (Array.isArray(ap.activePlaylist) && ap.activePlaylist.length > 0)
                    ? ap.activePlaylist
                    : (Array.isArray(ap.playlist) ? ap.playlist : []);
                if (idx < targetList.length && typeof ap.playTrackAtIndex === "function") {
                    if (ap.isRadioPlaying) {
                        ap.isRadioPlaying = false;
                        ap.currentRadio = null;
                        fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
                        if (window.RadioManager && typeof window.RadioManager.stopStatusPolling === "function") {
                            window.RadioManager.stopStatusPolling();
                        }
                    }
                    ap.playTrackAtIndex(idx);
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                    return true;
                }
                return false;
            }
            if (cmd === "queue-track" || cmd === "play-track") {
                if (!payload || typeof payload !== "object" || !payload.path) return false;
                const rawPath = String(payload.path);
                const albumFolder = this._resolveAlbumFolder(rawPath);
                const covSource = String(payload.cover_path || albumFolder || rawPath);
                const reqBy = (typeof payload.requested_by === "string" && payload.requested_by.trim())
                    ? payload.requested_by.trim()
                    : null;
                const isVid = Boolean(payload.is_video || String(payload.media_type || "").toLowerCase() === "video");
                const trackObj = {
                    id: payload.track_id,
                    track_id: payload.track_id,
                    request_id: payload.request_id || null,
                    requested_by: reqBy,
                    requested_by_session_id: payload.requested_by_session_id || null,
                    requested_by_role: payload.requested_by_role || role || "guest",
                    isJukeboxRequest: cmd === "queue-track" || Boolean(payload.request_id || reqBy),
                    title: String(payload.title || "Track"),
                    artist: String(payload.artist || ""),
                    album: String(payload.album || ""),
                    album_path: isVid ? undefined : (albumFolder || undefined),
                    duration: Number(payload.duration || 0),
                    track_number: payload.track_number != null ? payload.track_number : null,
                    filepath: rawPath,
                    path: rawPath,
                    rel_path: rawPath,
                    type: isVid ? "video" : "audio",
                    is_video: isVid,
                    is_concert: Boolean(payload.is_concert),
                    stream_url: isVid ? "" : `/api/audio/stream-local?path=${encodeURIComponent(rawPath)}`,
                    cover_url: isVid
                        ? `/api/videos/thumbnail?path=${encodeURIComponent(rawPath)}`
                        : `/api/audio/cover?path=${encodeURIComponent(covSource)}`
                };
                if (cmd === "queue-track") {
                    this.enqueueJukeboxTrack(trackObj);
                    this._refreshPcNowPlayingUI({ queueChanged: true });
                    return true;
                }
                if (payload.remove_duplicate_track_id != null && Array.isArray(ap.userQueue)) {
                    const dupId = String(payload.remove_duplicate_track_id);
                    ap.userQueue = ap.userQueue.filter((it) => !it || String(it.track_id != null ? it.track_id : it.id) !== dupId);
                }
                if (typeof ap.playQueueTrack === "function") {
                    ap.playQueueTrack(trackObj);
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                    return true;
                }
                return false;
            }
            if (cmd === "queue-album" || cmd === "play-album") {
                if (!payload || typeof payload !== "object" || !Array.isArray(payload.tracks) || payload.tracks.length === 0) {
                    return false;
                }
                const defaults = {
                    album: payload.album || payload.title || "",
                    artist: payload.artist || "",
                    requested_by: payload.requested_by,
                    requested_by_session_id: payload.requested_by_session_id,
                    requested_by_role: payload.requested_by_role || role || "guest",
                    request_id: payload.request_id || null,
                    isJukeboxRequest: cmd === "queue-album" || Boolean(payload.request_id || payload.requested_by)
                };
                const builtTracks = payload.tracks
                    .map((tr) => this._buildLocalTrackObj(tr, defaults))
                    .filter(Boolean);
                if (!builtTracks.length) return false;
                if (cmd === "queue-album") {
                    builtTracks.forEach((tr) => this.enqueueJukeboxTrack(tr));
                    this._refreshPcNowPlayingUI({ queueChanged: true });
                    return true;
                }
                if (typeof ap.playQueueTrack === "function") {
                    const [firstTrack, ...restTracks] = builtTracks;
                    if (!Array.isArray(ap.userQueue)) ap.userQueue = [];
                    if (restTracks.length > 0) {
                        ap.userQueue.unshift(...restTracks);
                    }
                    ap.playQueueTrack(firstTrack);
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                    return true;
                }
                return false;
            }
            if (cmd === "queue-online-track" || cmd === "play-online-track") {
                if (!payload || typeof payload !== "object") return false;
                const trackObj = this._buildOnlineTrackObj(payload, {
                    requested_by: payload.requested_by,
                    requested_by_session_id: payload.requested_by_session_id,
                    requested_by_role: payload.requested_by_role || role || "guest",
                    request_id: payload.request_id || null,
                    isJukeboxRequest: cmd === "queue-online-track" || Boolean(payload.request_id || payload.requested_by)
                });
                if (!trackObj) return false;
                if (typeof window.prefetchOnlineTrack === "function") {
                    try { window.prefetchOnlineTrack(trackObj.video_id); } catch (e) {}
                }
                if (cmd === "queue-online-track") {
                    this.enqueueJukeboxTrack(trackObj);
                    this._refreshPcNowPlayingUI({ queueChanged: true });
                    return true;
                }
                if (Array.isArray(ap.userQueue)) {
                    ap.userQueue = ap.userQueue.filter((it) => !it || String(it.video_id || "") !== trackObj.video_id);
                }
                if (typeof ap.playQueueTrack === "function") {
                    ap.playQueueTrack(trackObj);
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                    return true;
                }
                return false;
            }
            if (cmd === "queue-online-album" || cmd === "play-online-album") {
                if (!payload || typeof payload !== "object" || !Array.isArray(payload.tracks) || payload.tracks.length === 0) {
                    return false;
                }
                const defaults = {
                    album: payload.album || payload.title || "",
                    artist: payload.artist || "",
                    cover_url: payload.cover_url || payload.thumbnail || "",
                    requested_by: payload.requested_by,
                    requested_by_session_id: payload.requested_by_session_id,
                    requested_by_role: payload.requested_by_role || role || "guest",
                    request_id: payload.request_id || null,
                    isJukeboxRequest: cmd === "queue-online-album" || Boolean(payload.request_id || payload.requested_by)
                };
                const builtTracks = payload.tracks
                    .map((tr) => this._buildOnlineTrackObj(tr, defaults))
                    .filter(Boolean);
                if (!builtTracks.length) return false;

                if (typeof window.prefetchOnlineTrack === "function") {
                    try { window.prefetchOnlineTrack(builtTracks[0].video_id); } catch (e) {}
                }
                if (cmd === "queue-online-album") {
                    builtTracks.forEach((tr) => this.enqueueJukeboxTrack(tr));
                    this._refreshPcNowPlayingUI({ queueChanged: true });
                    return true;
                }
                // Lecture immédiate de la 1re piste + insertion ordonnée des suivantes en tête de userQueue (zéro bascule UI PC)
                if (typeof ap.playQueueTrack === "function") {
                    const [firstTrack, ...restTracks] = builtTracks;
                    if (!Array.isArray(ap.userQueue)) ap.userQueue = [];
                    if (restTracks.length > 0) {
                        ap.userQueue.unshift(...restTracks);
                        if (typeof window.prefetchOnlineTrack === "function") {
                            try { window.prefetchOnlineTrack(restTracks[0].video_id); } catch (e) {}
                        }
                    }
                    ap.playQueueTrack(firstTrack);
                    this._refreshPcNowPlayingUI({ trackChanged: true, queueChanged: true });
                    return true;
                }
                return false;
            }
            if (cmd === "remove-queue-index") {
                const qIdx = payload && typeof payload === "object" ? payload.queue_index : payload;
                return this.removeQueueItemByIndex(qIdx);
            }
            if (cmd === "reorder-queue") {
                if (!payload || typeof payload !== "object") return false;
                return this.reorderQueueItem(payload.from_index, payload.to_index);
            }
            if (cmd === "clear-queue") {
                return this.clearUpcomingQueue();
            }
            if (cmd === "remove-queue-request") {
                const reqId = payload && typeof payload === "object" ? String(payload.request_id || "") : String(payload || "");
                if (!reqId || !Array.isArray(ap.userQueue)) return false;
                const before = ap.userQueue.length;
                ap.userQueue = ap.userQueue.filter((it) => !it || it.request_id !== reqId);
                if (ap.userQueue.length !== before) {
                    this._refreshPcNowPlayingUI({ queueChanged: true });
                    return true;
                }
                return false;
            }
            if (cmd === "remove-guest-queue") {
                const sid = payload && typeof payload === "object" ? String(payload.session_id || "") : String(payload || "");
                if (!sid || !Array.isArray(ap.userQueue)) return false;
                const before = ap.userQueue.length;
                ap.userQueue = ap.userQueue.filter((it) => !it || it.requested_by_session_id !== sid);
                if (ap.userQueue.length !== before) {
                    this._refreshPcNowPlayingUI({ queueChanged: true });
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

    // =========================================================
    // Overlay QR Code grand écran sur touche Q (capture-phase)
    // Fonctionne partout, y compris au-dessus du Mode Ambiance,
    // sans modifier la Zone Mode Ambiance.
    // =========================================================
    function _isEditableTarget(el) {
        if (!el) return false;
        const tag = el.tagName ? el.tagName.toUpperCase() : "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        if (el.isContentEditable) return true;
        if (typeof el.getAttribute === "function" && el.getAttribute("contenteditable") === "true") return true;
        return false;
    }

    function _formatSpacedPin(pin) {
        const clean = String(pin || "").trim();
        if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
        return clean || "------";
    }

    function _qrTr(key, fallback) {
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key);
            if (val && val !== key) return val;
        }
        return fallback;
    }

    const RemoteQrOverlay = {
        _lastStatus: null,
        _bound: false,

        _getEl() {
            return document.getElementById("remote-qr-overlay");
        },

        isOpen() {
            const el = this._getEl();
            return Boolean(el && el.style.display && el.style.display !== "none");
        },

        _formatGuestLabel(count) {
            const n = Math.max(0, parseInt(count, 10) || 0);
            const tpl = n === 1
                ? _qrTr("remote.qrOverlay.guestSingular", "{n} connecté")
                : _qrTr("remote.qrOverlay.guestPlural", "{n} connectés");
            return tpl.replace("{n}", String(n));
        },

        updateGuestCount(count) {
            const el = document.getElementById("remote-qr-overlay-guests");
            if (el) el.textContent = this._formatGuestLabel(count);
        },

        render(data) {
            this._lastStatus = data || null;
            const activeBody = document.getElementById("remote-qr-active-body");
            const inactiveBody = document.getElementById("remote-qr-inactive-body");
            const svgBox = document.getElementById("remote-qr-overlay-svg");
            const pinEl = document.getElementById("remote-qr-overlay-pin");
            const urlEl = document.getElementById("remote-qr-overlay-url");
            const instPill = document.getElementById("remote-qr-overlay-instance");
            const instNameEl = document.getElementById("remote-qr-overlay-instance-name");
            const instIdEl = document.getElementById("remote-qr-overlay-instance-id");
            const isOn = Boolean(data && data.enabled && data.running);

            if (instPill) {
                const iName = String((data && data.instance_name) || "").trim();
                const iId = String((data && data.instance_id) || "").trim();
                if (iName || iId) {
                    instPill.style.display = "inline-flex";
                    if (instNameEl) instNameEl.textContent = iName || "SoundStash";
                    if (instIdEl) instIdEl.textContent = iId ? `#${iId}` : "";
                } else {
                    instPill.style.display = "none";
                }
            }

            if (activeBody) activeBody.style.display = isOn ? "flex" : "none";
            if (inactiveBody) inactiveBody.style.display = isOn ? "none" : "flex";

            if (isOn) {
                if (svgBox) svgBox.innerHTML = data.qr_svg || "";
                if (pinEl) pinEl.textContent = _formatSpacedPin(data.pin);
                if (urlEl) urlEl.textContent = data.url || "";
                const count = typeof data.connected_clients === "number"
                    ? data.connected_clients
                    : (Array.isArray(data.guests) ? data.guests.length : 0);
                this.updateGuestCount(count);
            }
        },

        async refresh() {
            try {
                const res = await fetch("/api/remote/status");
                if (!res.ok) return null;
                const data = await res.json();
                this.render(data);
                return data;
            } catch (e) {
                this.render({ enabled: false, running: false });
                return null;
            }
        },

        async open() {
            const el = this._getEl();
            if (!el) return false;
            this._bindButtons();
            el.style.display = "flex";
            el.classList.add("active");
            await this.refresh();
            return true;
        },

        close() {
            const el = this._getEl();
            if (!el) return false;
            el.classList.remove("active");
            el.style.display = "none";
            return true;
        },

        toggle() {
            if (this.isOpen()) {
                this.close();
                return false;
            }
            this.open();
            return true;
        },

        _bindButtons() {
            if (this._bound) return;
            const overlay = this._getEl();
            if (!overlay) return;
            this._bound = true;

            const closeBtn = document.getElementById("remote-qr-overlay-close");
            if (closeBtn) {
                closeBtn.addEventListener("click", () => this.close());
            }
            overlay.addEventListener("click", (ev) => {
                if (ev.target === overlay) this.close();
            });
            const enableBtn = document.getElementById("remote-qr-enable-now-btn");
            if (enableBtn) {
                enableBtn.addEventListener("click", () => {
                    const runEnable = async () => {
                        enableBtn.disabled = true;
                        try {
                            const portInput = document.getElementById("cfg-remote-port");
                            const portVal = parseInt(portInput ? portInput.value : "8766", 10) || 8766;
                            const res = await fetch("/api/remote/toggle", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ enabled: true, port: portVal })
                            });
                            if (res.ok) {
                                const data = await res.json();
                                this.render(data);
                                if (typeof window.renderRemoteLanStatusUI === "function") {
                                    window.renderRemoteLanStatusUI(data);
                                }
                                if (typeof window.refreshRemoteFirewallStatus === "function") {
                                    window.refreshRemoteFirewallStatus().catch(() => {});
                                }
                            }
                        } catch (e) {
                        } finally {
                            enableBtn.disabled = false;
                        }
                    };
                    if (window.isPartyLockActive && window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                        window.PartyLock.requestUnlock("Déverrouillez le Mode Soirée pour activer la Télécommande LAN.", runEnable);
                        return;
                    }
                    runEnable();
                });
            }
        }
    };

    window.RemoteQrOverlay = RemoteQrOverlay;

    // =========================================================
    // Bannière PC temps réel unifiée (#remote-request-banner, z-index 340000)
    // - Supporte play_now (local/online) & guest_download (local/online), TTL 10 min (MM:SS)
    // - Repli automatique anti-gêne après 12 s en pastille discrète cliquable
    // =========================================================
    function _formatReqMmSs(totalSec) {
        const s = Math.max(0, Math.ceil(Number(totalSec) || 0));
        const m = Math.floor(s / 60);
        const rem = s % 60;
        return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    }

    function _formatReqDuration(secVal) {
        const s = Math.max(0, Math.round(Number(secVal) || 0));
        if (s <= 0) return "";
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const rem = s % 60;
        if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
        return `${m}:${String(rem).padStart(2, "0")}`;
    }

    const RemoteRequestBanner = {
        AUTO_COLLAPSE_MS: 12000,
        autoCollapseMs: 12000,
        _queue: [],
        _active: null,
        _timer: null,
        _collapseTimer: null,
        _isCollapsed: false,
        _isHovered: false,
        _bound: false,

        _getEl() {
            return document.getElementById("remote-request-banner");
        },

        isCollapsed() {
            return Boolean(this._isCollapsed);
        },

        getPendingCount() {
            return (this._active ? 1 : 0) + this._queue.length;
        },

        _bind() {
            if (this._bound) return;
            const banner = this._getEl();
            if (!banner) return;
            this._bound = true;
            const btnAccept = document.getElementById("btn-remote-req-accept");
            const btnQueue = document.getElementById("btn-remote-req-queue");
            const btnDecline = document.getElementById("btn-remote-req-decline");
            const btnCollapse = document.getElementById("btn-remote-req-collapse");
            const pill = document.getElementById("remote-request-pill");
            const card = document.getElementById("remote-request-card");
            if (btnAccept) btnAccept.addEventListener("click", () => this.resolveActive("accept"));
            if (btnQueue) btnQueue.addEventListener("click", () => this.resolveActive("queue"));
            if (btnDecline) btnDecline.addEventListener("click", () => this.resolveActive("decline"));
            if (btnCollapse) btnCollapse.addEventListener("click", () => this.collapse());
            if (pill) pill.addEventListener("click", () => this.expand());
            if (card) {
                card.addEventListener("mouseenter", () => {
                    this._isHovered = true;
                    this._clearCollapseTimer();
                });
                card.addEventListener("mouseleave", () => {
                    this._isHovered = false;
                    if (this._active && !this._isCollapsed) {
                        this._scheduleAutoCollapse();
                    }
                });
            }
        },

        _clearCollapseTimer() {
            if (this._collapseTimer) {
                clearTimeout(this._collapseTimer);
                this._collapseTimer = null;
            }
        },

        _scheduleAutoCollapse() {
            this._clearCollapseTimer();
            if (!this._active || this._isCollapsed || this._isHovered) return;
            const delay = Math.max(50, Number(this.autoCollapseMs != null ? this.autoCollapseMs : this.AUTO_COLLAPSE_MS));
            this._collapseTimer = setTimeout(() => {
                this._collapseTimer = null;
                if (this._active && !this._isHovered) {
                    this.collapse();
                }
            }, delay);
        },

        collapse() {
            if (!this._active) return false;
            this._clearCollapseTimer();
            this._isCollapsed = true;
            this._syncVisibility();
            return true;
        },

        expand() {
            if (!this._active) return false;
            this._isCollapsed = false;
            this._syncVisibility();
            this._scheduleAutoCollapse();
            return true;
        },

        _syncVisibility() {
            const banner = this._getEl();
            const card = document.getElementById("remote-request-card");
            const pill = document.getElementById("remote-request-pill");
            if (!banner) return;
            if (!this._active) {
                banner.style.display = "none";
                banner.classList.remove("is-collapsed");
                if (card) card.style.display = "none";
                if (pill) pill.style.display = "none";
                return;
            }
            banner.style.display = "block";
            banner.classList.toggle("is-collapsed", this._isCollapsed);
            if (card) card.style.display = this._isCollapsed ? "none" : "flex";
            if (pill) pill.style.display = this._isCollapsed ? "inline-flex" : "none";
            this._updateQueueBadges();
        },

        _updateQueueBadges() {
            const total = this.getPendingCount();
            const qBadge = document.getElementById("remote-req-queue-badge");
            if (qBadge) {
                if (total > 1) {
                    qBadge.textContent = `+${total - 1}`;
                    qBadge.style.display = "inline-flex";
                } else {
                    qBadge.style.display = "none";
                }
            }
            const pillCount = document.getElementById("remote-req-pill-count");
            if (pillCount) pillCount.textContent = String(total);
            const pillLabel = document.getElementById("remote-req-pill-label");
            if (pillLabel) {
                pillLabel.textContent = total > 1
                    ? _qrTr("remote.request.pillPlural", "Demandes en attente")
                    : _qrTr("remote.request.pillSingular", "Demande en attente");
            }
        },

        showRequest(req) {
            if (!req || !req.request_id) return false;
            this._bind();
            if (this._active && this._active.request_id === req.request_id) {
                this._updateQueueBadges();
                return true;
            }
            this._queue = this._queue.filter((r) => r && r.request_id !== req.request_id);
            if (this._active) {
                this._queue.push(req);
                this._updateQueueBadges();
                return true;
            }
            this._isCollapsed = false;
            this._display(req);
            return true;
        },

        syncPendingList(list) {
            const arr = Array.isArray(list) ? list.filter((r) => r && r.request_id && (!r.status || r.status === "pending")) : [];
            const validIds = new Set(arr.map((r) => String(r.request_id)));
            this._queue = this._queue.filter((r) => r && validIds.has(String(r.request_id)));
            if (this._active && !validIds.has(String(this._active.request_id))) {
                this.dismissRequest(this._active.request_id);
            }
            arr.forEach((r) => {
                if (this._active && String(this._active.request_id) === String(r.request_id)) return;
                if (this._queue.some((q) => String(q.request_id) === String(r.request_id))) return;
                this.showRequest(r);
            });
            this._updateQueueBadges();
        },

        _display(req) {
            this._active = req;
            const banner = this._getEl();
            if (!banner) return;
            const kind = String(req.kind || "play_now").toLowerCase();
            const isDownload = kind === "guest_download";
            const isOnline = String(req.source || "local").toLowerCase() === "online";
            const guestName = String(req.guest_name || req.nickname || "Invité");

            const kindIconEl = document.getElementById("remote-req-kind-icon");
            const hdrEl = document.getElementById("remote-req-header-text");
            const srcBadge = document.getElementById("remote-req-source-badge");
            const titleEl = document.getElementById("remote-req-title");
            const artistEl = document.getElementById("remote-req-artist");
            const metaEl = document.getElementById("remote-req-meta");
            const coverEl = document.getElementById("remote-req-cover");
            const cdEl = document.getElementById("remote-req-countdown");
            const pillCdEl = document.getElementById("remote-req-pill-countdown");
            const barEl = document.getElementById("remote-req-progress-bar");
            const acceptIconEl = document.getElementById("remote-req-accept-icon");
            const acceptLblEl = document.getElementById("remote-req-accept-label");
            const btnQueue = document.getElementById("btn-remote-req-queue");

            if (kindIconEl && typeof window.getUiIconSvg === "function") {
                kindIconEl.innerHTML = window.getUiIconSvg(isDownload ? "import" : "play", 13);
            }
            if (hdrEl) {
                const tpl = isDownload
                    ? _qrTr("remote.request.wantsToDownload", "{name} souhaite télécharger")
                    : _qrTr("remote.request.wantsToPlay", "{name} souhaite jouer maintenant");
                hdrEl.textContent = tpl.replace("{name}", guestName);
            }
            if (srcBadge) {
                srcBadge.textContent = isOnline
                    ? _qrTr("remote.request.sourceOnline", "En ligne")
                    : _qrTr("remote.request.sourceLocal", "Local");
                srcBadge.classList.toggle("is-online", isOnline);
            }
            if (titleEl) titleEl.textContent = String(req.title || "Titre");
            if (artistEl) artistEl.textContent = String(req.artist || req.album || "");

            if (metaEl) {
                const parts = [];
                if (req.target_type === "album" && Number(req.track_count || 0) > 1) {
                    parts.push(
                        _qrTr("remote.request.albumTracks", "{n} pistes").replace("{n}", String(req.track_count))
                    );
                } else if (req.album && req.artist) {
                    parts.push(String(req.album));
                }
                const durTxt = _formatReqDuration(req.duration_sec);
                if (durTxt) parts.push(durTxt);
                if (isDownload && req.format) {
                    parts.push(
                        String(req.format).toLowerCase() === "mp3"
                            ? _qrTr("remote.download.formatMp3", "MP3 320k")
                            : _qrTr("remote.download.formatOriginal", "Original")
                    );
                }
                if (parts.length > 0) {
                    metaEl.textContent = parts.join(" • ");
                    metaEl.style.display = "block";
                } else {
                    metaEl.textContent = "";
                    metaEl.style.display = "none";
                }
            }

            if (coverEl) {
                const rawCov = String(req.cover_url || "").trim();
                const safePcCov = (rawCov.startsWith("https://") || rawCov.startsWith("/api/audio/cover"))
                    ? rawCov
                    : "/static/placeholder-cover.svg";
                coverEl.src = safePcCov;
            }

            if (acceptIconEl && typeof window.getUiIconSvg === "function") {
                acceptIconEl.innerHTML = window.getUiIconSvg(isDownload ? "check" : "play", 13);
            }
            if (acceptLblEl) {
                acceptLblEl.textContent = isDownload
                    ? _qrTr("remote.request.allowBtn", "Autoriser")
                    : _qrTr("remote.request.acceptBtn", "Accepter");
            }
            if (btnQueue) {
                btnQueue.style.display = isDownload ? "none" : "inline-flex";
            }

            const totalSec = Math.max(1, Number(req.expires_in || 600));
            const expiresAtMs = req.expires_at ? Number(req.expires_at) * 1000 : (Date.now() + totalSec * 1000);

            const updateTick = () => {
                const remMs = Math.max(0, expiresAtMs - Date.now());
                const formatted = _formatReqMmSs(remMs / 1000);
                if (cdEl) cdEl.textContent = formatted;
                if (pillCdEl) pillCdEl.textContent = formatted;
                if (barEl) barEl.style.width = `${Math.max(0, Math.min(100, (remMs / (totalSec * 1000)) * 100)).toFixed(1)}%`;
                if (remMs <= 0) {
                    this.dismissRequest(req.request_id);
                }
            };

            if (this._timer) clearInterval(this._timer);
            updateTick();
            this._timer = setInterval(updateTick, 500);
            this._syncVisibility();
            if (!this._isCollapsed) {
                this._scheduleAutoCollapse();
            }
        },

        dismissRequest(requestId) {
            const cleanId = String(requestId || "");
            this._queue = this._queue.filter((r) => r && String(r.request_id) !== cleanId);
            if (!this._active || (cleanId && String(this._active.request_id) !== cleanId)) {
                this._updateQueueBadges();
                return false;
            }
            if (this._timer) {
                clearInterval(this._timer);
                this._timer = null;
            }
            this._clearCollapseTimer();
            this._active = null;
            if (this._queue.length > 0) {
                this._display(this._queue.shift());
            } else {
                this._isCollapsed = false;
                this._syncVisibility();
            }
            return true;
        },

        async resolveActive(decision) {
            if (!this._active || !this._active.request_id) return false;
            if (!this._resolvingIds) this._resolvingIds = new Set();
            const reqId = String(this._active.request_id);
            if (this._resolvingIds.has(reqId)) return false;
            const getActionBtns = () => [
                document.getElementById("remote-req-accept"),
                document.getElementById("remote-req-queue"),
                document.getElementById("remote-req-decline")
            ].filter(Boolean);
            const runResolve = async () => {
                if (this._resolvingIds.has(reqId)) return;
                this._resolvingIds.add(reqId);
                const btns = getActionBtns();
                btns.forEach((b) => { b.disabled = true; });
                let dismissed = false;
                try {
                    const res = await fetch(`/api/remote/requests/${encodeURIComponent(reqId)}/resolve`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ decision })
                    });
                    if (res && (res.ok || res.status === 404 || res.status === 409)) {
                        this.dismissRequest(reqId);
                        dismissed = true;
                    }
                } catch (e) {
                } finally {
                    this._resolvingIds.delete(reqId);
                    if (!dismissed) {
                        getActionBtns().forEach((b) => { b.disabled = false; });
                    } else {
                        getActionBtns().forEach((b) => { b.disabled = false; });
                    }
                }
            };
            if (window.isPartyLockActive && window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                window.PartyLock.requestUnlock("Déverrouillez le Mode Soirée pour répondre à cette demande.", runResolve);
                return false;
            }
            await runResolve();
            return true;
        }
    };

    window.RemoteRequestBanner = RemoteRequestBanner;

    // =========================================================
    // Formatage unifié & Toasts activité Télécommande LAN (PC + au-dessus Mode Ambiance)
    // =========================================================
    function _actTr(key, fallback, vars) {
        let out = _qrTr(key, fallback);
        if (vars && typeof vars === "object") {
            Object.keys(vars).forEach((k) => {
                out = out.replace(new RegExp(`\\{${k}\\}`, "g"), String(vars[k]));
            });
        }
        return out;
    }

    function _fmtActivityTimeSec(secVal) {
        const n = Number(secVal || 0);
        if (!Number.isFinite(n) || n < 0) return "0:00";
        const m = Math.floor(n / 60);
        const s = Math.floor(n % 60);
        return `${m}:${s < 10 ? "0" : ""}${s}`;
    }

    function formatRemoteActivityEntry(entry) {
        const e = entry && typeof entry === "object" ? entry : {};
        const cat = String(e.category || "other");
        const act = String(e.action || "");
        const det = (e.detail && typeof e.detail === "object") ? e.detail : {};
        const isOwner = String(e.actor_role || "").toLowerCase() === "owner";
        const rawActor = String(e.actor_name || "").trim();
        const actorLabel = rawActor
            ? rawActor
            : (isOwner
                ? _actTr("remote.activity.hostLabel", "Hôte")
                : _actTr("remote.activity.guestLabel", "Invité"));

        const iconMap = {
            volume: "volume",
            playback: "play",
            queue: "music",
            radio: "radios",
            ambient: "sparkles",
            download: "import",
            session: "user"
        };
        const iconName = iconMap[cat] || "activity";
        const fmtLabel = String(det.format || "original").toLowerCase() === "mp3"
            ? _actTr("remote.download.formatMp3", "MP3 320k")
            : _actTr("remote.download.formatOriginal", "Original");

        let actionText = "";
        if (act === "volume") {
            const pct = Math.max(0, Math.min(100, parseInt(det.value != null ? det.value : 0, 10) || 0));
            actionText = _actTr("remote.activity.action.volume", "a réglé le volume à {value} %", { value: pct });
        } else if (act === "mute") {
            const isMuted = typeof det.muted === "boolean"
                ? det.muted
                : Boolean(window.AudioPlayer && window.AudioPlayer.isMuted);
            actionText = isMuted
                ? _actTr("remote.activity.action.muted", "a coupé le son")
                : _actTr("remote.activity.action.unmuted", "a rétabli le son");
        } else if (act === "play") {
            actionText = _actTr("remote.activity.action.play", "a repris la lecture");
        } else if (act === "pause") {
            actionText = _actTr("remote.activity.action.pause", "a mis en pause");
        } else if (act === "toggle" || act === "play-pause") {
            const playingNow = typeof det.playing === "boolean"
                ? det.playing
                : Boolean(window.AudioPlayer && window.AudioPlayer.isPlaying);
            actionText = playingNow
                ? _actTr("remote.activity.action.play", "a repris la lecture")
                : _actTr("remote.activity.action.pause", "a mis en pause");
        } else if (act === "next") {
            actionText = _actTr("remote.activity.action.next", "est passé au titre suivant");
        } else if (act === "prev") {
            actionText = _actTr("remote.activity.action.prev", "est revenu au titre précédent");
        } else if (act === "seek") {
            actionText = _actTr("remote.activity.action.seek", "s'est déplacé à {time}", {
                time: _fmtActivityTimeSec(det.position)
            });
        } else if (act === "play_track") {
            const label = det.artist ? `${det.title || ""} — ${det.artist}` : (det.title || "");
            actionText = _actTr("remote.activity.action.playTrack", "a lancé « {title} »", { title: label });
        } else if (act === "queue_track") {
            actionText = _actTr("remote.activity.action.queueTrack", "a ajouté « {title} » à la file", {
                title: det.title || ""
            });
        } else if (act === "play_queue_index") {
            actionText = det.title
                ? _actTr("remote.activity.action.playQueueTrack", "a lancé « {title} » depuis la file", { title: det.title })
                : _actTr("remote.activity.action.playQueueIndex", "a changé de titre dans la file");
        } else if (act === "reorder_queue") {
            actionText = det.title
                ? _actTr("remote.activity.action.reorderQueueTitle", "a réordonné « {title} » dans la file", { title: det.title })
                : _actTr("remote.activity.action.reorderQueue", "a réordonné la file d'attente");
        } else if (act === "remove_queue") {
            actionText = det.title
                ? _actTr("remote.activity.action.removeQueueTitle", "a retiré « {title} » de la file", { title: det.title })
                : _actTr("remote.activity.action.removeQueue", "a retiré un titre de la file");
        } else if (act === "clear_queue") {
            actionText = _actTr("remote.activity.action.clearQueue", "a vidé la file d'attente");
        } else if (act === "play_radio") {
            actionText = _actTr("remote.activity.action.playRadio", "a lancé la radio « {name} »", {
                name: det.name || "Radio"
            });
        } else if (act === "stop_radio") {
            actionText = _actTr("remote.activity.action.stopRadio", "a arrêté la radio Web");
        } else if (act === "toggle_ambient") {
            const ambOn = typeof det.active === "boolean"
                ? det.active
                : Boolean(window.RemoteBridge && window.RemoteBridge._isAmbientActive());
            actionText = ambOn
                ? _actTr("remote.activity.action.ambientEnter", "a activé le Mode Ambiance")
                : _actTr("remote.activity.action.ambientExit", "a quitté le Mode Ambiance");
        } else if (act === "download_prepare") {
            actionText = _actTr("remote.activity.action.downloadPrepare", "prépare « {label} » ({format})", {
                label: det.label || "",
                format: fmtLabel
            });
        } else if (act === "download_start") {
            actionText = _actTr("remote.activity.action.downloadStart", "télécharge « {label} » ({format})", {
                label: det.label || det.filename || "",
                format: fmtLabel
            });
        } else if (act === "download_cancel") {
            actionText = _actTr("remote.activity.action.downloadCancel", "a annulé le téléchargement de « {label} »", {
                label: det.label || ""
            });
        } else if (act === "guest_connected") {
            actionText = _actTr("remote.activity.action.guestConnected", "a rejoint la télécommande");
        } else {
            actionText = act;
        }

        const iconSvg = typeof window.getUiIconSvg === "function"
            ? window.getUiIconSvg(iconName, 15)
            : "";

        return {
            iconName,
            iconSvg,
            isOwner,
            actorLabel,
            actionText
        };
    }
    window.formatRemoteActivityEntry = formatRemoteActivityEntry;

    const RemoteActivityToast = {
        MAX_VISIBLE: 3,
        _items: [],

        _getContainer() {
            return document.getElementById("remote-activity-toasts");
        },

        _dismissItem(rec, immediate = false) {
            if (!rec) return;
            if (rec.timer) {
                clearTimeout(rec.timer);
                rec.timer = null;
            }
            this._items = this._items.filter((x) => x !== rec);
            if (!rec.el) return;
            if (immediate) {
                rec.el.remove();
                return;
            }
            rec.el.classList.remove("visible");
            rec.el.classList.add("leaving");
            setTimeout(() => {
                if (rec.el && rec.el.parentNode) rec.el.remove();
            }, 220);
        },

        clearAll() {
            const copy = this._items.slice();
            copy.forEach((rec) => this._dismissItem(rec, true));
            const cont = this._getContainer();
            if (cont) cont.innerHTML = "";
        },

        show(entry) {
            if (!entry || typeof entry !== "object") return false;
            if (entry.show_toast === false) return false;
            if (window.remoteActivityNotificationsEnabled === false) return false;
            const cont = this._getContainer();
            if (!cont) return false;

            const fmt = formatRemoteActivityEntry(entry);
            const durMs = entry.category === "download" ? 4500 : 3500;
            const cKey = entry.coalesce_key ? String(entry.coalesce_key) : null;

            // Coalescence sur place si un toast actif porte la même coalesce_key
            if (cKey) {
                const existing = this._items.find((it) => it.coalesceKey === cKey);
                if (existing && existing.el) {
                    const icoBox = existing.el.querySelector(".remote-activity-toast-icon");
                    const txtBox = existing.el.querySelector(".remote-activity-toast-text");
                    if (icoBox) icoBox.innerHTML = fmt.iconSvg;
                    if (txtBox) txtBox.textContent = fmt.actionText;
                    if (existing.timer) clearTimeout(existing.timer);
                    existing.timer = setTimeout(() => this._dismissItem(existing, false), durMs);
                    return true;
                }
            }

            // Plafond strict de 3 toasts simultanés : retirer le plus ancien si dépassement
            while (this._items.length >= this.MAX_VISIBLE) {
                this._dismissItem(this._items[0], true);
            }

            const card = document.createElement("div");
            card.className = "remote-activity-toast";
            if (cKey) card.setAttribute("data-coalesce-key", cKey);

            const icoSpan = document.createElement("span");
            icoSpan.className = "remote-activity-toast-icon";
            icoSpan.setAttribute("aria-hidden", "true");
            icoSpan.innerHTML = fmt.iconSvg;

            const bodyDiv = document.createElement("div");
            bodyDiv.className = "remote-activity-toast-body";

            const actorSpan = document.createElement("span");
            actorSpan.className = "remote-activity-actor-pill" + (fmt.isOwner ? " is-owner" : "");
            actorSpan.textContent = fmt.actorLabel;

            const textSpan = document.createElement("span");
            textSpan.className = "remote-activity-toast-text";
            textSpan.textContent = fmt.actionText;

            bodyDiv.appendChild(actorSpan);
            bodyDiv.appendChild(textSpan);
            card.appendChild(icoSpan);
            card.appendChild(bodyDiv);
            cont.appendChild(card);

            const rec = { el: card, coalesceKey: cKey, timer: null };
            this._items.push(rec);
            requestAnimationFrame(() => card.classList.add("visible"));
            rec.timer = setTimeout(() => this._dismissItem(rec, false), durMs);
            return true;
        }
    };
    window.RemoteActivityToast = RemoteActivityToast;

    // Écouteur en phase capture : intercepte Échap avant le Mode Ambiance (sans le quitter)
    // et ouvre/ferme l'overlay QR sur la touche Q (libre dans SoundStash).
    window.addEventListener("keydown", (e) => {
        const hasSystemModal = Boolean(document.querySelector(
            "#close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #custom-modal-backdrop.active"
        ));
        const hasTopModal = hasSystemModal || Boolean(document.querySelector(".modal-backdrop.active"));
        if (RemoteQrOverlay.isOpen() && e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            RemoteQrOverlay.close();
            return;
        }
        if (window.RemoteDrawer && typeof window.RemoteDrawer.isOpen === "function" && window.RemoteDrawer.isOpen() && e.key === "Escape" && !hasTopModal) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            window.RemoteDrawer.close();
            return;
        }
        if (_isEditableTarget(e.target)) return;
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
        if (e.code === "KeyQ" || e.key === "q" || e.key === "Q") {
            if (hasSystemModal) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            RemoteQrOverlay.toggle();
        }
    }, true);
})();
