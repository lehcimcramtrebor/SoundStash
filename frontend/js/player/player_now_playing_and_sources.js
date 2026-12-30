// =========================================================
// SoundStash - Player / Grand Écran « En cours », Sources & Verrous NTFS
// renderPlayerTab, téléchargement online, hooks collection & playlists
// =========================================================

Object.assign(window.AudioPlayer, {
    _nowPlayingSyncSeq: 0,
    nowPlayingDisplayAlbum: null,
    nowPlayingDisplayTracks: null,

    resolveTrackAlbumPath(track) {
        if (!track) return "";
        if (track.album_path) return String(track.album_path);
        const rawFp = track.filepath || track.path || track.rel_path || "";
        if (!rawFp) return "";
        const lastSlash = Math.max(rawFp.lastIndexOf("/"), rawFp.lastIndexOf("\\"));
        return lastSlash > 0 ? rawFp.slice(0, lastSlash) : "";
    },

    getNowPlayingDisplayData() {
        let album = this.nowPlayingDisplayAlbum || this.currentAlbum || null;
        let tracks = (Array.isArray(this.nowPlayingDisplayTracks) && this.nowPlayingDisplayTracks.length > 0)
            ? this.nowPlayingDisplayTracks
            : (Array.isArray(this.playlist) ? this.playlist : []);
        if (!album && tracks.length === 0 && !this.isRadioPlaying) {
            const cur = (typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : null)
                || this.currentQueueTrack
                || this.currentTrack
                || null;
            if (cur && (cur.title || cur.filepath || cur.path)) {
                const albPath = this.resolveTrackAlbumPath(cur);
                album = {
                    title: cur.album || cur.title || "Album",
                    artist: cur.artist || "",
                    year: cur.year || "",
                    genre: cur.genre || "",
                    cover_url: cur.cover_url || (albPath ? `/api/audio/cover?path=${encodeURIComponent(albPath)}` : "/static/placeholder-cover.svg"),
                    path: albPath || ""
                };
                tracks = [cur];
            }
        }
        return { album, tracks };
    },

    switchToNowPlayingIfNotInAllView() {
        if (this.currentView === "all" || this.currentView === "now-playing") return;
        if (this.isRadioPlaying) return;
        if (window.isVideoPlayingInBackground || document.getElementById("video-modal-backdrop")?.classList.contains("active")) return;
        if (typeof closeWorkshopDrawer === "function" && typeof isWorkshopDrawerOpen !== "undefined" && isWorkshopDrawerOpen) {
            this.previousModeWasWorkshop = true;
            closeWorkshopDrawer();
        }
        if (typeof enterPlayerMode === "function" && typeof isPlayerModeActive !== "undefined" && !isPlayerModeActive) {
            enterPlayerMode();
        }
        this.setView("now-playing");
    },

    reanchorPlaybackToCurrentAlbum(activeTrack = null) {
        const cur = activeTrack || (typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : null);
        this._localMixSingleSeed = false;
        if (!cur || this.isRadioPlaying) return;

        const albumPath = this.resolveTrackAlbumPath(cur);
        const normAlb = this._normTrackPath(albumPath);
        const normCurFp = this._normTrackPath(cur.filepath || cur.path || cur.rel_path || "");
        if (!normAlb || String(albumPath).startsWith("online:") || String(albumPath).startsWith("playlist:") || String(albumPath).startsWith("system:")) {
            return;
        }

        const findTrackIndex = (tracks) => {
            if (!Array.isArray(tracks) || tracks.length === 0) return 0;
            let idx = -1;
            if (normCurFp) {
                idx = tracks.findIndex(t => this._normTrackPath(t && (t.filepath || t.path || t.rel_path)) === normCurFp);
            }
            if (idx < 0 && cur.title) {
                const normTitle = String(cur.title).trim().toLowerCase();
                idx = tracks.findIndex(t => t && String(t.title || "").trim().toLowerCase() === normTitle);
            }
            return idx >= 0 ? idx : 0;
        };

        const applyAnchor = (targetAlbum, targetTracks) => {
            if (!targetAlbum || !Array.isArray(targetTracks) || targetTracks.length === 0) return;
            const exactIdx = findTrackIndex(targetTracks);
            this.isUserPlaylistActive = false;
            this.currentTrackIsFromQueue = false;
            this.currentQueueTrack = null;
            this.currentAlbum = targetAlbum;
            this.activeAlbumPath = targetAlbum.path;
            this.playlist = targetTracks.slice();
            this.activePlaylist = targetTracks.slice();
            this.currentIndex = exactIdx;
            this.currentTrack = targetTracks[exactIdx] || cur;
            this.playbackContext = {
                album: targetAlbum,
                playlist: targetTracks.slice(),
                currentIndex: exactIdx
            };
            this.playbackOrigin = {
                type: "album",
                view: "albums",
                path: targetAlbum.path
            };
            this._playbackOriginCtxRef = this.playbackContext;
            this.nowPlayingDisplayAlbum = targetAlbum;
            this.nowPlayingDisplayTracks = targetTracks.slice();
            this.updateCurrentTrackUI(this.currentTrack);
            this.renderPlayerTab();
            this.updatePlayStateUI();
            if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
                this.renderQueueDrawer();
            }
            if (typeof this.savePlaybackSession === "function") {
                this.savePlaybackSession(Boolean(this._hasPlayedInCurrentRun));
            }
        };

        // 1. Réutiliser directement nowPlayingDisplayAlbum / nowPlayingDisplayTracks s'ils correspondent déjà
        if (
            this.nowPlayingDisplayAlbum &&
            this._normTrackPath(this.nowPlayingDisplayAlbum.path) === normAlb &&
            Array.isArray(this.nowPlayingDisplayTracks) &&
            this.nowPlayingDisplayTracks.length > 0
        ) {
            applyAnchor(this.nowPlayingDisplayAlbum, this.nowPlayingDisplayTracks);
            return;
        }

        // 2. Sinon résoudre via syncNowPlayingAlbumForTrack (cache synchrone ou fallback + fetch async)
        this.syncNowPlayingAlbumForTrack(cur);
        if (
            this.nowPlayingDisplayAlbum &&
            this._normTrackPath(this.nowPlayingDisplayAlbum.path) === normAlb &&
            Array.isArray(this.nowPlayingDisplayTracks) &&
            this.nowPlayingDisplayTracks.length > 0
        ) {
            applyAnchor(this.nowPlayingDisplayAlbum, this.nowPlayingDisplayTracks);
            // Si le fallback n'avait qu'une piste (cache miss), ré-ancrer dès réception du fetch complet
            if (this.nowPlayingDisplayTracks.length === 1 && !(this.albumInfoCache && this.albumInfoCache.has(this.nowPlayingDisplayAlbum.path))) {
                const targetPath = this.nowPlayingDisplayAlbum.path;
                const expectedFp = normCurFp;
                fetch(`/api/album/info?path=${encodeURIComponent(targetPath)}`)
                    .then(r => (r.ok ? r.json() : null))
                    .then(freshInfo => {
                        if (!freshInfo || !Array.isArray(freshInfo.tracks) || freshInfo.tracks.length === 0) return;
                        const nowCur = typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : null;
                        if (this._normTrackPath(nowCur && (nowCur.filepath || nowCur.path)) !== expectedFp) return;
                        if (window.LocalMixManager && window.LocalMixManager.state.enabled) return;
                        if (!this.albumInfoCache) this.albumInfoCache = new Map();
                        this.albumInfoCache.set(targetPath, freshInfo);
                        this.syncNowPlayingAlbumForTrack(nowCur);
                        if (this.nowPlayingDisplayAlbum && Array.isArray(this.nowPlayingDisplayTracks) && this.nowPlayingDisplayTracks.length > 0) {
                            applyAnchor(this.nowPlayingDisplayAlbum, this.nowPlayingDisplayTracks);
                        }
                    })
                    .catch(() => {});
            }
        }
    },

    playDisplayedNowPlayingTrack(idx) {
        const { album: dispAlbum, tracks: dispTracks } = this.getNowPlayingDisplayData();
        if (!Array.isArray(dispTracks) || idx < 0 || idx >= dispTracks.length) return;
        const startPlay = () => {
            const dispPath = dispAlbum && dispAlbum.path ? String(dispAlbum.path) : "";
            const isLocalDispAlbum = Boolean(
                dispPath &&
                !dispAlbum.is_online &&
                !dispPath.startsWith("online:") &&
                !dispPath.startsWith("playlist:") &&
                !dispPath.startsWith("system:")
            );
            const isAlreadyDirectSameAlbum = Boolean(
                !this.isUserPlaylistActive &&
                !this.currentTrackIsFromQueue &&
                this.currentAlbum &&
                this._normTrackPath(this.currentAlbum.path) === this._normTrackPath(dispPath) &&
                Array.isArray(this.playlist) &&
                this.playlist.length === dispTracks.length
            );
            if (isLocalDispAlbum && !isAlreadyDirectSameAlbum) {
                this.loadAlbum(dispPath, {
                    autoPlay: true,
                    startTrackIndex: idx,
                    isCollection: Boolean(dispAlbum.is_collection),
                    switchView: false,
                    _bypassMixConfirm: true
                });
                return;
            }
            this.playTrackAtIndex(idx);
        };
        if (window.LocalMixManager) window.LocalMixManager.confirmInterruptIfNeeded(startPlay);
        else startPlay();
    },

    refreshNowPlayingIfVisible(forceRender = false) {
        const effTrack = (!this.isRadioPlaying && typeof this.getEffectiveCurrentTrack === "function")
            ? this.getEffectiveCurrentTrack()
            : this.currentTrack;
        const effAlbPath = (!this.isRadioPlaying && effTrack && typeof this.resolveTrackAlbumPath === "function")
            ? this.resolveTrackAlbumPath(effTrack)
            : "";
        const effAlbNorm = effAlbPath ? this._normTrackPath(effAlbPath) : "";

        // 1. Si la vue active est le détail d'album ouvert via « En cours » (ou correspondant à l'album précédemment joué)
        const detailView = document.getElementById("player-album-detail-view");
        const isDetailVisible = Boolean(
            this.currentView === "albums" &&
            this.isAlbumDetailOpen &&
            (!detailView || detailView.style.display !== "none")
        );
        if (isDetailVisible) {
            const detailNorm = this._normTrackPath(this.detailAlbumPath);
            const isFollowing = Boolean(
                this._followingNowPlayingDetail ||
                (this._lastPlayedAlbumNorm && detailNorm && detailNorm === this._lastPlayedAlbumNorm)
            );
            if (isFollowing) {
                if ((this.isRadioPlaying && this.currentRadio) || (!effAlbPath && effTrack)) {
                    this._lastPlayedAlbumNorm = "";
                    this._followingNowPlayingDetail = false;
                    this.setView("now-playing");
                    if (typeof this.renderPlayerTab === "function") this.renderPlayerTab();
                    if (typeof this.updatePlayStateUI === "function") this.updatePlayStateUI();
                    return true;
                }
                if (effAlbPath && effAlbNorm && effAlbNorm !== detailNorm && typeof this.openAlbumDetail === "function") {
                    this._lastPlayedAlbumNorm = effAlbNorm;
                    this._followingNowPlayingDetail = true;
                    this.openAlbumDetail(effAlbPath);
                    if (typeof this.updatePlayStateUI === "function") this.updatePlayStateUI();
                    return true;
                }
                if (effAlbNorm) this._lastPlayedAlbumNorm = effAlbNorm;
                if (typeof this.updatePlayStateUI === "function") this.updatePlayStateUI();
                return true;
            }
        }

        if (effAlbNorm) this._lastPlayedAlbumNorm = effAlbNorm;

        // 2. Si le panneau Grand Écran « En cours » (#player-view-now-playing) est actif/visible
        const pane = document.getElementById("player-view-now-playing");
        const isPaneVisible = Boolean(
            forceRender ||
            this.currentView === "now-playing" ||
            (pane && pane.style.display && pane.style.display !== "none" && !pane.classList.contains("hidden"))
        );
        if (!isPaneVisible) return false;
        if (typeof this.renderPlayerTab === "function") {
            this.renderPlayerTab();
        }
        if (typeof this.updatePlayStateUI === "function") {
            this.updatePlayStateUI();
        }
        return true;
    },

    syncNowPlayingAlbumForTrack(track) {
        if (!track || this.isRadioPlaying) return;
        const isVideo = Boolean(
            track.type === "video" ||
            track.is_video ||
            (track.filepath && /\.(mp4|mkv|webm)$/i.test(track.filepath)) ||
            (track.path && /\.(mp4|mkv|webm)$/i.test(track.path))
        );
        if (isVideo || track.is_online || track.video_id) {
            this.nowPlayingDisplayAlbum = null;
            this.nowPlayingDisplayTracks = null;
            this.updateCurrentTrackUI(track);
            this.refreshNowPlayingIfVisible();
            this.updatePlayStateUI();
            return;
        }

        const albumPath = this.resolveTrackAlbumPath(track);
        const normTarget = this._normTrackPath(albumPath);
        if (!normTarget || String(albumPath).startsWith("online:") || String(albumPath).startsWith("playlist:") || String(albumPath).startsWith("system:")) {
            this.nowPlayingDisplayAlbum = null;
            this.nowPlayingDisplayTracks = null;
            this.updateCurrentTrackUI(track);
            this.refreshNowPlayingIfVisible();
            this.updatePlayStateUI();
            return;
        }

        // Si l'album affiché dans « En cours d'écoute » correspond déjà à cet album local (hors fallback 1 piste),
        // rafraîchir tout de même renderPlayerTab() si le conteneur ne correspond pas ou ne contient pas la piste active.
        const curDispNorm = this._normTrackPath(this.nowPlayingDisplayAlbum && this.nowPlayingDisplayAlbum.path);
        const isFallbackDisp = Boolean(this.nowPlayingDisplayAlbum && this.nowPlayingDisplayAlbum._isImmediateFallback);
        if (!isFallbackDisp && curDispNorm === normTarget && Array.isArray(this.nowPlayingDisplayTracks) && this.nowPlayingDisplayTracks.length > 0) {
            this.updateCurrentTrackUI(track);
            const container = document.getElementById("player-tracklist-container");
            const mainLayout = document.getElementById("player-main-layout");
            const needsFullRender = Boolean(
                !container ||
                container.children.length !== this.nowPlayingDisplayTracks.length ||
                (mainLayout && mainLayout.style.display === "none")
            );
            if (needsFullRender || this.currentView === "now-playing") {
                this.renderPlayerTab();
            }
            this.updatePlayStateUI();
            return;
        }

        const findLibraryMatch = (targetNorm) => {
            if (!Array.isArray(this.libraryAlbums)) return null;
            return this.libraryAlbums.find(a => a && this._normTrackPath(a.path) === targetNorm) || null;
        };

        const applyDisplayAlbum = (albumObj, tracksList) => {
            this.nowPlayingDisplayAlbum = albumObj;
            this.nowPlayingDisplayTracks = tracksList;
            this.updateCurrentTrackUI(track);
            this.renderPlayerTab();
            this.updatePlayStateUI();
            if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
                this.renderQueueDrawer();
            }
            if (typeof this.syncSystemMediaState === "function") {
                this.syncSystemMediaState();
            }
            if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
                window.RemoteBridge.pushState(true);
            }
        };

        const applyAlbumInfoForNowPlaying = (albumInfo, resolvedPath) => {
            const libMatch = findLibraryMatch(this._normTrackPath(resolvedPath));
            const folderName = String(resolvedPath || "").replace(/\\/g, "/").split("/").filter(Boolean).pop() || "Album";
            const coverUrl = (libMatch && libMatch.cover_url)
                || track.cover_url
                || `/api/audio/cover?path=${encodeURIComponent(resolvedPath)}`;
            const isCol = libMatch
                ? (libMatch.is_collection !== undefined ? Boolean(libMatch.is_collection) : (this.librarySource === "library"))
                : (this.librarySource === "library");

            const dispAlbum = {
                title: albumInfo.album_name || albumInfo.title || track.album || folderName,
                artist: albumInfo.album_artist || albumInfo.artist || track.artist || "Artiste inconnu",
                year: albumInfo.year || track.year || "",
                genre: albumInfo.genre || track.genre || "",
                cover_url: coverUrl,
                path: resolvedPath,
                is_collection: isCol,
                is_video: false,
                is_concert: false,
                warning: albumInfo.warning || null,
                editor_draft: albumInfo.editor_draft || null,
                _isImmediateFallback: Boolean(albumInfo._isImmediateFallback)
            };

            const rawTracks = (albumInfo.tracks || []).slice().sort((a, b) => {
                const na = parseInt(a.track_number, 10) || 0;
                const nb = parseInt(b.track_number, 10) || 0;
                return na - nb;
            });

            const dispTracks = rawTracks.length > 0
                ? rawTracks.map(t => {
                    const fp = t.filepath || t.path || "";
                    const ext = fp.includes(".") ? fp.substring(fp.lastIndexOf(".")).toUpperCase().replace(".", "") : (t.format || "M4A");
                    const isVid = Boolean(t.is_video || t.type === "video" || ext === "MP4" || ext === "MKV" || ext === "WEBM");
                    const isConc = Boolean(t.is_concert || (isVid && (fp.toLowerCase().includes("[concert]") || fp.toLowerCase().includes("concert"))));
                    return {
                        title: t.title || t.filename || "Piste",
                        artist: t.artist || dispAlbum.artist || "Artiste inconnu",
                        album: dispAlbum.title,
                        album_path: resolvedPath,
                        track_number: t.track_number || "",
                        duration: t.duration || "--:--",
                        duration_seconds: t.duration_seconds || t.duration_sec || 0,
                        bitrate: t.bitrate || t.bitrate_kbps || 0,
                        filepath: fp,
                        path: fp,
                        format: ext || "M4A",
                        type: isVid ? "video" : "audio",
                        is_video: isVid,
                        is_concert: isConc,
                        cover_url: coverUrl,
                        stream_url: `/api/audio/stream-local?path=${encodeURIComponent(fp)}`
                    };
                })
                : [Object.assign({}, track, { album_path: resolvedPath, cover_url: coverUrl })];

            applyDisplayAlbum(dispAlbum, dispTracks);
        };

        // 0. Réutilisation directe si l'album chargé dans currentAlbum/playlist EST déjà cet album local
        if (
            !this.isUserPlaylistActive &&
            this.currentAlbum &&
            this._normTrackPath(this.currentAlbum.path) === normTarget &&
            Array.isArray(this.playlist) &&
            this.playlist.length > 0
        ) {
            this._nowPlayingSyncSeq = (this._nowPlayingSyncSeq || 0) + 1;
            applyDisplayAlbum(this.currentAlbum, this.playlist.slice());
            return;
        }

        // 1. Lookup synchrone dans albumInfoCache
        let cachedInfo = null;
        let resolvedPath = albumPath;
        if (this.albumInfoCache && typeof this.albumInfoCache.get === "function") {
            cachedInfo = this.albumInfoCache.get(albumPath) || null;
            if (!cachedInfo) {
                for (const [k, v] of this.albumInfoCache.entries()) {
                    if (this._normTrackPath(k) === normTarget) {
                        cachedInfo = v;
                        resolvedPath = k;
                        break;
                    }
                }
            }
        }

        // 2. Lookup synchrone dans allCatalog
        if (!cachedInfo && this.allCatalog && Array.isArray(this.allCatalog.albums)) {
            const foundAlb = this.allCatalog.albums.find(a => a && this._normTrackPath(a.path) === normTarget);
            if (foundAlb && Array.isArray(foundAlb.tracks) && foundAlb.tracks.length > 0) {
                resolvedPath = foundAlb.path || albumPath;
                cachedInfo = {
                    album_name: foundAlb.title,
                    album_artist: foundAlb.artist,
                    year: foundAlb.year || "",
                    genre: foundAlb.genre || "",
                    tracks: foundAlb.tracks.map(t => ({
                        title: t.title,
                        artist: t.artist || foundAlb.artist,
                        track_number: t.track_number,
                        duration: t.duration,
                        duration_seconds: t.duration_seconds || 0,
                        bitrate: t.bitrate || t.bitrate_kbps,
                        format: t.format,
                        filepath: t.filepath || t.path,
                        filename: t.filename
                    }))
                };
                if (!this.albumInfoCache) this.albumInfoCache = new Map();
                this.albumInfoCache.set(resolvedPath, cachedInfo);
            }
        }

        if (cachedInfo) {
            this._nowPlayingSyncSeq = (this._nowPlayingSyncSeq || 0) + 1;
            applyAlbumInfoForNowPlaying(cachedInfo, resolvedPath);
            return;
        }

        // 3. Mise à jour immédiate minimale (évite d'afficher l'ancien album) puis chargement asynchrone complet
        const libMatch = findLibraryMatch(normTarget);
        const immediatePath = (libMatch && libMatch.path) || albumPath;
        applyAlbumInfoForNowPlaying({
            album_name: (libMatch && libMatch.title) || track.album || "",
            album_artist: (libMatch && libMatch.artist) || track.artist || "",
            year: (libMatch && libMatch.year) || track.year || "",
            genre: (libMatch && libMatch.genre) || track.genre || "",
            tracks: [],
            _isImmediateFallback: true
        }, immediatePath);

        const seq = ++this._nowPlayingSyncSeq;
        fetch(`/api/album/info?path=${encodeURIComponent(immediatePath)}`)
            .then(r => (r.ok ? r.json() : null))
            .then(freshInfo => {
                if (!freshInfo || seq !== this._nowPlayingSyncSeq || this.isRadioPlaying) return;
                const effNow = typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : null;
                if (this._normTrackPath(this.resolveTrackAlbumPath(effNow)) !== normTarget) return;
                if (!this.albumInfoCache) this.albumInfoCache = new Map();
                this.albumInfoCache.set(immediatePath, freshInfo);
                applyAlbumInfoForNowPlaying(freshInfo, immediatePath);
            })
            .catch(() => {});
    },

    updateDisplayedAlbumUI() {
        const { album: dispAlbum, tracks: dispTracks } = this.getNowPlayingDisplayData();
        const firstTrk = (dispTracks && dispTracks.length > 0) ? dispTracks[0] : null;
        const curTrk = (typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : null) || firstTrk;
        const coverUrl = (dispAlbum && (dispAlbum.cover_url || dispAlbum.thumbnail_url)) || (curTrk && (curTrk.thumbnail_url || curTrk.cover_url)) || "/static/placeholder-cover.svg";
        const albumName = dispAlbum ? dispAlbum.title : "";

        const isVid = Boolean((firstTrk && (firstTrk.is_video || firstTrk.type === "video")) || (dispAlbum && dispAlbum.is_video));
        const isConc = Boolean((firstTrk && firstTrk.is_concert) || (dispAlbum && dispAlbum.is_concert));

        const pCover = document.getElementById("player-cover-img");
        const pFmt = document.getElementById("player-format-badge");
        const pTitle = document.getElementById("player-track-title");
        const pArtist = document.getElementById("player-track-artist");
        const pAlbum = document.getElementById("player-track-album");

        if (pCover) pCover.src = coverUrl;
        if (pFmt) pFmt.textContent = isConc ? "CONCERT" : (isVid ? "VIDÉO" : this.formatTrackBadge(curTrk || firstTrk));

        const pCoverWatchBtn = document.getElementById("player-cover-watch-btn");
        const pCoverBox = document.getElementById("player-cover-box");
        if (pCoverWatchBtn) {
            pCoverWatchBtn.style.display = isVid ? "inline-flex" : "none";
            const watchText = document.getElementById("player-cover-watch-text");
            if (watchText) {
                watchText.textContent = isConc ? "Regarder le concert" : "Regarder la vidéo";
            }
        }
        if (pCoverBox) {
            if (isVid) pCoverBox.classList.add("is-video-cover");
            else pCoverBox.classList.remove("is-video-cover");
        }

        if (pTitle) {
            const albTitle = albumName || (firstTrk ? (firstTrk.album || firstTrk.title) : "Album");
            pTitle.textContent = albTitle;
            pTitle.title = albTitle;
        }
        if (pArtist) {
            const albArtist = dispAlbum ? dispAlbum.artist : (firstTrk ? firstTrk.artist : "Artiste");
            pArtist.textContent = albArtist;
            pArtist.title = albArtist;
        }
        if (pAlbum) {
            const yr = (dispAlbum && dispAlbum.year) ? String(dispAlbum.year) : "";
            const gn = (dispAlbum && dispAlbum.genre) ? String(dispAlbum.genre) : ((firstTrk && firstTrk.genre) ? String(firstTrk.genre) : "");
            const cnt = (dispTracks && dispTracks.length) ? `${dispTracks.length} titre(s)` : "";
            pAlbum.textContent = [yr, gn, cnt].filter(Boolean).join(" • ");
        }
    },

    updateCurrentTrackUI(trk) {
        const { album: dispAlbum, tracks: dispTracks } = this.getNowPlayingDisplayData();
        const coverUrl = (trk && (trk.thumbnail_url || trk.cover_url)) || (dispAlbum ? (dispAlbum.cover_url || dispAlbum.thumbnail_url) : "/static/placeholder-cover.svg");
        const isVirtualAlbum = Boolean(dispAlbum && (dispAlbum.path === "system:all-collection" || dispAlbum.path === "system:search-results"));
        const albumName = isVirtualAlbum ? (trk?.album || "") : (dispAlbum ? dispAlbum.title : (trk?.album || ""));
        const albumYear = (dispAlbum && dispAlbum.year) ? ` • ${dispAlbum.year}` : (trk?.year ? ` • ${trk.year}` : "");

        // Mini bar flottante (persistance globale)
        const miniThumb = document.getElementById("mini-player-thumb");
        const miniTitle = document.getElementById("mini-player-title");
        const miniArtist = document.getElementById("mini-player-artist");

        if (miniThumb) miniThumb.src = coverUrl;
        if (miniTitle) miniTitle.textContent = trk.title;
        if (miniArtist) miniArtist.textContent = `${trk.artist}${albumName ? " • " + albumName : ""}`;
        const miniReqEl = document.getElementById("mini-player-requested-by");
        if (miniReqEl) {
            const reqBy = (trk && typeof trk.requested_by === "string" && trk.requested_by.trim()) ? trk.requested_by.trim() : "";
            if (reqBy && !this.isRadioPlaying) {
                const tpl = (window.I18n && typeof window.I18n.tk === "function")
                    ? window.I18n.tk("remote.jukebox.requestedBy")
                    : "Demandé par {name}";
                const label = (tpl && tpl !== "remote.jukebox.requestedBy" ? tpl : "Demandé par {name}").replace("{name}", reqBy);
                const ico = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("smartphone", 12) : "";
                miniReqEl.innerHTML = `${ico}<span>${escapeHtml(label)}</span>`;
                miniReqEl.style.display = "inline-flex";
            } else {
                miniReqEl.innerHTML = "";
                miniReqEl.style.display = "none";
            }
        }

        // Onglet Lecteur (Sidebar Album)
        const isVid = Boolean(
            trk.type === "video" ||
            trk.is_video ||
            (trk.filepath && /\.(mp4|mkv|webm)$/i.test(trk.filepath)) ||
            (trk.path && /\.(mp4|mkv|webm)$/i.test(trk.path)) ||
            (dispAlbum && dispAlbum.is_video && !dispAlbum.is_playlist)
        );
        const isConc = Boolean(trk.is_concert || (dispAlbum && dispAlbum.is_concert));

        const pCover = document.getElementById("player-cover-img");
        const pFmt = document.getElementById("player-format-badge");
        const pTitle = document.getElementById("player-track-title");
        const pArtist = document.getElementById("player-track-artist");
        const pAlbum = document.getElementById("player-track-album");

        if (pCover) pCover.src = (dispAlbum && dispAlbum.cover_url) || coverUrl;
        if (pFmt) pFmt.textContent = isConc ? "CONCERT" : (isVid ? "VIDÉO" : this.formatTrackBadge(trk));

        const pCoverWatchBtn = document.getElementById("player-cover-watch-btn");
        const pCoverBox = document.getElementById("player-cover-box");
        if (pCoverWatchBtn) {
            pCoverWatchBtn.style.display = isVid ? "inline-flex" : "none";
            const watchText = document.getElementById("player-cover-watch-text");
            if (watchText) {
                watchText.textContent = isConc ? "Regarder le concert" : "Regarder la vidéo";
            }
        }
        if (pCoverBox) {
            if (isVid) pCoverBox.classList.add("is-video-cover");
            else pCoverBox.classList.remove("is-video-cover");
        }

        if (pTitle) {
            const albTitle = isVirtualAlbum ? (trk.album || trk.title) : (albumName || trk.album || trk.title);
            pTitle.textContent = albTitle;
            pTitle.title = albTitle;
        }
        if (pArtist) {
            const albArtist = isVirtualAlbum ? (trk.artist || (dispAlbum && dispAlbum.artist)) : ((dispAlbum && dispAlbum.artist) ? dispAlbum.artist : trk.artist);
            pArtist.textContent = albArtist;
            pArtist.title = albArtist;
        }
        if (pAlbum) {
            const yr = (dispAlbum && dispAlbum.year) ? String(dispAlbum.year) : (trk.year ? String(trk.year) : "");
            const gn = (dispAlbum && dispAlbum.genre) ? String(dispAlbum.genre) : (trk.genre ? String(trk.genre) : "");
            const cnt = (dispTracks && dispTracks.length) ? `${dispTracks.length} titre(s)` : "";
            pAlbum.textContent = [yr, gn, cnt].filter(Boolean).join(" • ");
        }

        // Mode Ambiance Dock
        const ambientThumb = document.getElementById("ambient-cover-thumb");
        const ambientTitle = document.getElementById("ambient-track-title");
        const ambientSub = document.getElementById("ambient-track-sub");
        if (ambientThumb) ambientThumb.src = coverUrl;
        if (ambientTitle) {
            ambientTitle.textContent = trk.title;
            ambientTitle.title = trk.title || "";
        }
        if (ambientSub) {
            ambientSub.textContent = `${trk.artist}${albumName ? " • " + albumName : ""}${albumYear}`;
            ambientSub.title = ambientSub.textContent;
        }

        this.showPlayerBar();
        this.updateMiniDockVisibility();
        if (typeof updateHeaderNowPlayingButton === "function") updateHeaderNowPlayingButton();
    },

    _getActiveUserPlaylistContext() {
        if (this.isRadioPlaying) return null;
        if (window.LocalMixManager && typeof window.LocalMixManager.isActiveMixSession === "function" && window.LocalMixManager.isActiveMixSession()) {
            return null;
        }
        if (!this.isUserPlaylistActive) return null;
        const ctxAlbum = (this.playbackContext && this.playbackContext.album) || this.currentAlbum;
        if (!ctxAlbum || !ctxAlbum.is_playlist) return null;
        const albPath = String(ctxAlbum.path || "");
        if (!albPath || albPath === "system:all-collection" || albPath === "system:search-results") {
            return null;
        }
        const plTracks = (Array.isArray(this.playlist) && this.playlist.length > 0)
            ? this.playlist
            : ((this.playbackContext && Array.isArray(this.playbackContext.playlist)) ? this.playbackContext.playlist : []);
        if (!plTracks || plTracks.length === 0) return null;
        return {
            name: String(ctxAlbum.title || "Playlist").trim() || "Playlist",
            path: albPath,
            tracks: plTracks
        };
    },

    _resolveActivePlaylistIndex(plTracks) {
        if (!Array.isArray(plTracks) || plTracks.length === 0) return -1;
        const curEff = (typeof this.getEffectiveCurrentTrack === "function")
            ? this.getEffectiveCurrentTrack()
            : this.currentTrack;
        const curPath = curEff ? this._normTrackPath(curEff.filepath || curEff.path || "") : "";
        if (typeof this.currentIndex === "number" && this.currentIndex >= 0 && this.currentIndex < plTracks.length) {
            const byIdx = plTracks[this.currentIndex];
            const idxPath = byIdx ? this._normTrackPath(byIdx.filepath || byIdx.path || "") : "";
            if (!curPath || !idxPath || idxPath === curPath) {
                return this.currentIndex;
            }
        }
        if (curPath) {
            const foundByPath = plTracks.findIndex(t => t && this._normTrackPath(t.filepath || t.path || "") === curPath);
            if (foundByPath !== -1) return foundByPath;
        }
        if (curEff && curEff.title) {
            const normTit = String(curEff.title).trim().toLowerCase();
            const foundByTitle = plTracks.findIndex(t => t && String(t.title || "").trim().toLowerCase() === normTit);
            if (foundByTitle !== -1) return foundByTitle;
        }
        return (typeof this.currentIndex === "number" && this.currentIndex >= 0 && this.currentIndex < plTracks.length)
            ? this.currentIndex
            : 0;
    },

    renderPlayerTab() {
        this.updateNowPlayingBackLabel();
        const emptyState = document.getElementById("player-empty-state");
        const mainLayout = document.getElementById("player-main-layout");
        const badge = document.getElementById("player-active-album-badge");
        const meta = document.getElementById("player-tracklist-meta");
        const container = document.getElementById("player-tracklist-container");

        // Rendu Grand Écran dédié aux flux Radio Web en direct (Page Spéciale Haute Fidélité)
        if (this.isRadioPlaying && this.currentRadio) {
            if (emptyState) emptyState.style.display = "none";
            if (mainLayout) mainLayout.style.display = "flex";
            const st = this.currentRadio;
            const curStationId = st.id || st.stationuuid || st.url;
            const logo = st.favicon || (window.RadioManager ? window.RadioManager.getProceduralStationCover(st.name, st.tags, st.country) : "/static/assets/radio_placeholder.svg");

            const coverImg = document.getElementById("player-cover-img");
            if (coverImg) {
                coverImg.src = logo;
                coverImg.onerror = () => {
                    coverImg.onerror = null;
                    if (window.RadioManager) coverImg.src = window.RadioManager.getProceduralStationCover(st.name, st.tags, st.country);
                };
            }

            const titleEl = document.getElementById("player-track-title");
            const artistEl = document.getElementById("player-track-artist");
            const submetaEl = document.getElementById("player-track-album");
            const formatBadge = document.getElementById("player-format-badge");

            const currentLiveTitle = (window.RadioManager && window.RadioManager.state && window.RadioManager.state.nowPlaying && window.RadioManager.state.nowPlaying.raw)
                ? window.RadioManager.state.nowPlaying.raw
                : (this.lastIcyTitle || st.name || "Flux en direct");

            if (titleEl) {
                titleEl.textContent = st.name || "Radio Web";
                titleEl.title = st.name || "Radio Web";
            }
            if (artistEl) {
                const subText = st.sub_label
                    ? (st.sub_label_type === 'location' ? `${st.sub_label} • ${st.country || "France"}` : `${st.sub_label} • ${st.country || "Direct"}`)
                    : (st.tags || st.country || "Flux direct");
                artistEl.textContent = subText;
                artistEl.title = subText;
            }
            if (submetaEl) {
                submetaEl.textContent = `Flux direct • ${st.codec || 'MP3'} ${st.bitrate || 128}k • ${st.country || 'International'}`;
            }
            if (formatBadge) {
                formatBadge.textContent = "LIVE";
            }

            if (badge) {
                badge.style.display = "inline-flex";
                badge.className = "badge badge-sm badge-danger pulse-badge";
                badge.innerHTML = '<span class="radio-live-dot"></span> EN DIRECT';
            }
            if (meta) {
                meta.textContent = "Contrôle du Direct & Déclinaisons";
            }

            // Gestion des boutons du volet latéral gauche
            const playAll = document.getElementById("player-now-playing-btn-play-all");
            const nextAll = document.getElementById("player-now-playing-btn-next-all");
            const queueAll = document.getElementById("player-now-playing-btn-queue-all");
            const addPl = document.getElementById("player-btn-add-album-to-playlist");
            const onlineDown = document.getElementById("player-online-download-container");
            if (playAll) playAll.style.display = "none";
            if (nextAll) nextAll.style.display = "none";
            if (queueAll) queueAll.style.display = "none";
            if (addPl) addPl.style.display = "none";
            if (onlineDown) onlineDown.style.display = "none";

            // Helper : rendu du volet déclinaisons sous les infos de gauche
            const renderSidebarDeclinations = (variants, bName) => {
                const sidebarDecl = document.getElementById("player-radio-declinations-sidebar");
                const sidebarCount = document.getElementById("player-radio-sidebar-count-badge");
                const sidebarBrand = document.getElementById("player-radio-sidebar-brand");
                const sidebarList = document.getElementById("player-radio-sidebar-list");
                if (!sidebarDecl || !sidebarList) return;

                if (!Array.isArray(variants) || variants.length <= 1) {
                    sidebarDecl.style.display = "none";
                    return;
                }

                sidebarDecl.style.display = "flex";
                if (sidebarCount) sidebarCount.textContent = variants.length;
                if (sidebarBrand) sidebarBrand.textContent = bName || st.parent_brand || st.name || "";

                const curId = st.id || st.stationuuid || st.url;
                sidebarList.innerHTML = variants.map((v, vIdx) => {
                    const vId = v.id || v.stationuuid || v.url;
                    const isThisStation = (vId === curId || (v.url && v.url === st.url));
                    const vSub = v.sub_label
                        ? (v.sub_label_type === "location" ? `${v.sub_label}` : `${v.sub_label}`)
                        : (v.sub_label_type === "parent" ? "🇫🇷 Direct National" : v.name);
                    const fmt = v.bitrate ? `${v.bitrate}k` : (v.codec || "MP3");

                    return `
                        <div class="radio-sidebar-declination-item ${isThisStation ? 'is-active' : ''}" data-sidebar-variant-idx="${vIdx}" title="Écouter ${escapeHtml(v.name)}">
                            <div class="radio-sidebar-declination-item-left">
                                ${isThisStation ? `
                                    <span class="player-equalizer-bars" style="display: inline-flex; margin-right: 2px;">
                                        <span class="player-equalizer-bar"></span>
                                        <span class="player-equalizer-bar"></span>
                                        <span class="player-equalizer-bar"></span>
                                    </span>
                                ` : `<span style="font-size: 0.72rem; opacity: 0.6; min-width: 14px;">${vIdx + 1}</span>`}
                                <span class="radio-sidebar-declination-item-name">${escapeHtml(v.name)}</span>
                            </div>
                            <span class="radio-sidebar-declination-item-badge">${escapeHtml(vSub)} • ${escapeHtml(fmt)}</span>
                        </div>
                    `;
                }).join('');

                sidebarList.querySelectorAll(".radio-sidebar-declination-item").forEach(item => {
                    item.addEventListener("click", () => {
                        const idx = parseInt(item.getAttribute("data-sidebar-variant-idx"), 10);
                        if (variants[idx] && window.RadioManager) {
                            window.RadioManager.playStation(variants[idx]);
                        }
                    });
                });
            };

            // Identification synchrone puis asynchrone du bouquet de déclinaisons de cette station
            let bouquetVariants = [];
            let bouquetName = "";
            if (window.RadioManager) {
                const rm = window.RadioManager;
                if (st.is_group && Array.isArray(st.variants)) {
                    bouquetVariants = st.variants;
                    bouquetName = st.name;
                } else if (rm.state.currentMasterGroup && Array.isArray(rm.state.currentMasterGroup.variants)) {
                    bouquetVariants = rm.state.currentMasterGroup.variants;
                    bouquetName = rm.state.currentMasterGroup.name;
                } else if (st.parent_brand && Array.isArray(rm.state.browseResults)) {
                    const grp = rm.state.browseResults.find(g => g.is_group && (g.name === st.parent_brand || g.parent_brand === st.parent_brand));
                    if (grp && Array.isArray(grp.variants)) {
                        bouquetVariants = grp.variants;
                        bouquetName = grp.name;
                    }
                }
            }

            if (bouquetVariants.length > 1) {
                renderSidebarDeclinations(bouquetVariants, bouquetName);
            } else if (window.RadioManager && typeof window.RadioManager.getBouquetForStation === "function") {
                window.RadioManager.getBouquetForStation(st).then(b => {
                    if (b && Array.isArray(b.variants) && b.variants.length > 1) {
                        if (window.RadioManager) window.RadioManager.state.currentMasterGroup = b;
                        if (!st.variants) {
                            st.variants = b.variants;
                            st.parent_brand = b.brand || b.name;
                        }
                        renderSidebarDeclinations(b.variants, b.name);
                        // Si le volet droit n'avait pas affiché les déclinaisons, réactualiser
                        const rightSec = container ? container.querySelector(".radio-declinations-section") : null;
                        if (!rightSec && container) {
                            this.renderPlayerTab();
                        }
                    }
                }).catch(() => {});
            } else {
                const sidebarDecl = document.getElementById("player-radio-declinations-sidebar");
                if (sidebarDecl) sidebarDecl.style.display = "none";
            }

            const currentOffset = window.RadioManager ? window.RadioManager.state.currentOffset : 0;
            const isLive = currentOffset >= -2;
            const curTimeStr = isLive ? "0:00" : `-${formatSeconds(Math.abs(currentOffset))}`;

            // Rendu du volet droit
            if (container) {
                let html = `
                    <div class="radio-grand-ecran-container">
                        <!-- 1. CARTE HERO : À L'ANTENNE EN DIRECT -->
                        <div class="radio-hero-live-card">
                            <div class="radio-hero-header">
                                <div style="display: flex; align-items: center; gap: 8px;">
                                    <span class="badge-tab-count count-positive radio-live-pill-animated">
                                        <span class="radio-live-red-dot"></span> EN DIRECT
                                    </span>
                                    <span class="radio-hero-station-tag">${escapeHtml(st.name || "Station")}</span>
                                    ${st.sub_label ? `<span class="radio-hero-sub-pill">${typeof window.getUiIconSvg === 'function' ? window.getUiIconSvg(st.sub_label_type === 'location' ? 'pin' : 'genres', 12) : ''} ${escapeHtml(st.sub_label)}</span>` : ''}
                                </div>
                                <div style="display: flex; align-items: center; gap: 8px;">
                                    <button type="button" class="btn btn-secondary btn-sm" id="btn-grand-ecran-ambient" title="Ouvrir le Mode Soirée avec visualiseur plein écran">
                                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sparkles", 14) : ""} Mode Soirée
                                    </button>
                                    <button type="button" class="btn btn-secondary btn-sm" id="btn-grand-ecran-goto-catalog" title="Voir la station dans l'annuaire des radios">
                                        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H8V4h12v12z"/></svg>
                                        <span>Annuaire</span>
                                    </button>
                                </div>
                            </div>

                            <div class="radio-hero-body">
                                <div class="radio-hero-now-playing-label">TITRE DIFFUSÉ SUR CETTE STATION :</div>
                                <div class="radio-hero-track-row">
                                    <h2 id="player-now-playing-radio-live-title" class="radio-hero-track-title">${escapeHtml(currentLiveTitle)}</h2>
                                    <div class="radio-hero-equalizer-bars">
                                        <span class="player-equalizer-bar"></span>
                                        <span class="player-equalizer-bar"></span>
                                        <span class="player-equalizer-bar"></span>
                                        <span class="player-equalizer-bar"></span>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- 2. CONSOLE DU CONTRÔLE DU DIRECT (TIMESHIFTING) -->
                        <div class="radio-timeshift-console-card">
                            <div class="radio-timeshift-console-header">
                                <div style="display: flex; align-items: center; gap: 8px;">
                                    <span style="font-weight: 700; font-size: 0.88rem; color: #fff;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 14) : ""} Contrôle du Direct (Timeshifting)</span>
                                    <span class="text-muted" style="font-size: 0.78rem;">• Tampon de 30 minutes</span>
                                </div>
                                <span id="player-now-playing-radio-live-status" class="radio-live-pill ${isLive ? 'is-live' : 'is-behind'}">
                                    ${isLive ? '<span class="radio-live-dot"></span> EN DIRECT' : escapeHtml(curTimeStr)}
                                </span>
                            </div>

                            <div style="margin: 12px 0 14px 0;">
                                <input type="range" id="player-now-playing-radio-seek-slider" class="player-seek-slider" min="-1800" max="0" step="1" value="${currentOffset}" style="width: 100%;">
                                <div style="display: flex; justify-content: space-between; font-size: 0.72rem; color: var(--text-muted); margin-top: 4px;">
                                    <span>-30:00 (Début du tampon)</span>
                                    <span id="player-now-playing-radio-current-pos">${curTimeStr}</span>
                                    <span>En direct</span>
                                </div>
                            </div>

                            <div class="radio-timeshift-buttons-row">
                                <button type="button" class="btn btn-secondary btn-sm" id="btn-grand-ecran-seek-15" title="Reculer de 15 secondes">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("rewind", 12) : ""} -15s</button>
                                <button type="button" class="btn btn-secondary btn-sm" id="btn-grand-ecran-seek-60" title="Reculer d'une minute">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("rewind", 12) : ""} -1 min</button>
                                <button type="button" class="btn btn-secondary btn-sm" id="btn-grand-ecran-seek-300" title="Reculer de 5 minutes">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("rewind", 12) : ""} -5 min</button>
                                <button type="button" class="btn btn-danger btn-sm" id="btn-grand-ecran-jump-live" style="margin-left: auto;"><span class="radio-live-dot"></span> Sauter au Direct</button>
                            </div>
                        </div>
                `;

                // 3. DÉCLINAISONS DU RÉSEAU (BOUQUET) FAÇON TRACKLIST
                if (bouquetVariants.length > 1) {
                    const curId = st.id || st.stationuuid || st.url;
                    html += `
                        <div class="radio-declinations-section">
                            <div class="radio-declinations-header">
                                <div style="display: flex; align-items: center; gap: 8px;">
                                    <span class="ui-icon">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sparkles", 15) : ""}</span>
                                    <h4 style="margin: 0; font-size: 0.96rem; font-weight: 700;">Déclinaisons du réseau ${escapeHtml(bouquetName || st.parent_brand || st.name)}</h4>
                                    <span class="badge-tab-count count-positive">${bouquetVariants.length} stations</span>
                                </div>
                                <span class="text-muted" style="font-size: 0.78rem;">Cliquez sur une déclinaison pour basculer l'écoute instantanément</span>
                            </div>

                            <div class="radio-declinations-list">
                                ${bouquetVariants.map((v, vIdx) => {
                                    const vId = v.id || v.stationuuid || v.url;
                                    const isThisStation = (vId === curId);
                                    const vSub = v.sub_label || v.name;
                                    const subIcon = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg(v.sub_label_type === "location" ? "pin" : "genres", 12) : "";
                                    const fmt = v.bitrate ? `${v.codec || "MP3"} ${v.bitrate}k` : (v.codec || "MP3");

                                    return `
                                        <div class="radio-declination-row ${isThisStation ? 'is-active-declination' : ''}" data-declination-idx="${vIdx}">
                                            <div class="radio-declination-num">
                                                ${isThisStation ? `
                                                    <span class="player-equalizer-bars" style="display: inline-flex;">
                                                        <span class="player-equalizer-bar"></span>
                                                        <span class="player-equalizer-bar"></span>
                                                        <span class="player-equalizer-bar"></span>
                                                    </span>
                                                ` : `${vIdx + 1}`}
                                            </div>
                                            <div class="radio-declination-info">
                                                <span class="radio-declination-name">${escapeHtml(v.name)}</span>
                                                <div class="radio-declination-meta">
                                                    ${v.sub_label ? `<span class="radio-declination-badge">${subIcon} ${escapeHtml(v.sub_label)}</span>` : ''}
                                                    <span class="radio-declination-badge">${escapeHtml(fmt)}</span>
                                                    ${v.votes ? `<span class="radio-declination-votes">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("star", 12) : ""} ${v.votes}</span>` : ''}
                                                </div>
                                            </div>
                                            <button type="button" class="radio-declination-play-btn" title="Écouter ${escapeHtml(v.name)}">
                                                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                                                    <path d="${isThisStation ? 'M6 19h4V5H6v14zm8-14v14h4V5h-4z' : 'M8 5v14l11-7z'}"/>
                                                </svg>
                                            </button>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        </div>
                    `;
                }

                // 4. FICHE TECHNIQUE DU FLUX
                const cleanHost = (st.url && st.url.includes("://")) ? st.url.split("://")[1].split("/")[0] : "icecast.soundstash.local";
                html += `
                    <div class="radio-tech-specs-card">
                        <div style="font-weight: 700; font-size: 0.85rem; color: #fff; margin-bottom: 10px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("activity", 14) : ""} Fiche Technique du Flux Audio</div>
                        <div class="radio-tech-specs-grid">
                            <div class="radio-tech-spec-item">
                                <span class="radio-tech-spec-label">Format de diffusion</span>
                                <span class="radio-tech-spec-val">${escapeHtml(st.codec || "MP3")} Audio</span>
                            </div>
                            <div class="radio-tech-spec-item">
                                <span class="radio-tech-spec-label">Débit numérique</span>
                                <span class="radio-tech-spec-val">${st.bitrate || 128} kbps (CBR/VBR)</span>
                            </div>
                            <div class="radio-tech-spec-item">
                                <span class="radio-tech-spec-label">Serveur de streaming</span>
                                <span class="radio-tech-spec-val" title="${escapeHtml(cleanHost)}">${escapeHtml(cleanHost)}</span>
                            </div>
                            <div class="radio-tech-spec-item">
                                <span class="radio-tech-spec-label">Protection déconnexion</span>
                                <span class="radio-tech-spec-val" style="color: #10b981;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 13) : ""} Auto-reconnexion active</span>
                            </div>
                        </div>
                    </div>
                </div>`;

                container.innerHTML = html;

                // Attachement des écouteurs d'événements
                const btnAnnuaire = container.querySelector("#btn-grand-ecran-goto-catalog");
                if (btnAnnuaire) {
                    btnAnnuaire.addEventListener("click", () => {
                        if (window.RadioManager) window.RadioManager.focusStation(st);
                    });
                }
                const btnAmbient = container.querySelector("#btn-grand-ecran-ambient");
                if (btnAmbient) {
                    btnAmbient.addEventListener("click", () => {
                        if (window.AmbientVisualizer && typeof window.AmbientVisualizer.toggle === "function") {
                            window.AmbientVisualizer.toggle();
                        }
                    });
                }

                const b15 = container.querySelector("#btn-grand-ecran-seek-15");
                const b60 = container.querySelector("#btn-grand-ecran-seek-60");
                const b300 = container.querySelector("#btn-grand-ecran-seek-300");
                const bLive = container.querySelector("#btn-grand-ecran-jump-live");
                if (b15) b15.addEventListener("click", () => { if (window.RadioManager) window.RadioManager.seekRelative(-15); });
                if (b60) b60.addEventListener("click", () => { if (window.RadioManager) window.RadioManager.seekRelative(-60); });
                if (b300) b300.addEventListener("click", () => { if (window.RadioManager) window.RadioManager.seekRelative(-300); });
                if (bLive) bLive.addEventListener("click", () => { if (window.RadioManager) window.RadioManager.jumpToLive(); });

                // Slider seekbar du grand écran
                const seekSlider = container.querySelector("#player-now-playing-radio-seek-slider");
                if (seekSlider) {
                    seekSlider.addEventListener("input", (e) => {
                        this.isSeeking = true;
                        const val = parseFloat(e.target.value);
                        const curPos = container.querySelector("#player-now-playing-radio-current-pos");
                        if (curPos) curPos.textContent = (val >= -2) ? "0:00" : `-${formatSeconds(Math.abs(val))}`;
                    });
                    seekSlider.addEventListener("change", (e) => {
                        this.isSeeking = false;
                        const val = parseFloat(e.target.value);
                        if (window.RadioManager) window.RadioManager.seekTo(val);
                    });
                }

                // Clic sur les déclinaisons de bouquet
                container.querySelectorAll(".radio-declination-row").forEach(row => {
                    row.addEventListener("click", (e) => {
                        e.stopPropagation();
                        const idx = parseInt(row.getAttribute("data-declination-idx"), 10);
                        if (!isNaN(idx) && bouquetVariants[idx] && window.RadioManager) {
                            const v = bouquetVariants[idx];
                            const vId = v.id || v.stationuuid || v.url;
                            if (vId === curStationId || (v.url && v.url === st.url)) {
                                window.AudioPlayer.togglePlayPause();
                            } else {
                                window.RadioManager.playStation(v);
                            }
                        }
                    });
                });
            }
            return;
        }

        // Masquer le volet des déclinaisons radio hors mode radio
        const sidebarDeclinations = document.getElementById("player-radio-declinations-sidebar");
        if (sidebarDeclinations) sidebarDeclinations.style.display = "none";

        // Restaurer la visibilité des boutons albums
        const playAll = document.getElementById("player-now-playing-btn-play-all");
        const nextAll = document.getElementById("player-now-playing-btn-next-all");
        const queueAll = document.getElementById("player-now-playing-btn-queue-all");
        const addPl = document.getElementById("player-btn-add-album-to-playlist");
        if (playAll) playAll.style.display = "";
        if (nextAll) nextAll.style.display = "";
        if (queueAll) queueAll.style.display = "";
        if (addPl) addPl.style.display = "";

        const { album: dispAlbum, tracks: dispTracks } = this.getNowPlayingDisplayData();
        const activePlCtx = this._getActiveUserPlaylistContext();

        if (!dispAlbum && dispTracks.length === 0 && !activePlCtx) {
            if (emptyState) emptyState.style.display = "block";
            if (mainLayout) mainLayout.style.display = "none";
            return;
        }

        if (emptyState) emptyState.style.display = "none";
        if (mainLayout) mainLayout.style.display = "flex";

        const headerTitleEl = document.querySelector("#player-view-now-playing .player-tracklist-header h4");
        if (headerTitleEl) {
            headerTitleEl.textContent = activePlCtx ? "Titre en cours" : "Tracklist de l'Album";
        }

        if (badge) {
            badge.style.display = "inline-flex";
            if (activePlCtx) {
                badge.className = "badge badge-sm badge-secondary";
                badge.textContent = "Playlist";
            } else if (dispAlbum && dispAlbum.is_collection) {
                badge.className = "badge badge-sm badge-info";
                badge.textContent = "Collection";
            } else if (dispAlbum && dispAlbum.is_playlist) {
                badge.className = "badge badge-sm badge-secondary";
                badge.textContent = "Playlist";
            } else if (dispAlbum && dispAlbum.is_online) {
                badge.className = "badge badge-sm badge-warning";
                badge.textContent = dispAlbum.is_single_track ? "Titre en ligne" : "Album en ligne";
            } else {
                badge.className = "badge badge-sm badge-warning";
                badge.textContent = "Temporaire";
            }
        }

        const activePlIdx = activePlCtx ? this._resolveActivePlaylistIndex(activePlCtx.tracks) : -1;
        let tracksToRender = dispTracks;
        let idxOffsetMap = null;
        if (activePlCtx) {
            const curPlTrack = (activePlIdx >= 0 && activePlCtx.tracks[activePlIdx])
                ? activePlCtx.tracks[activePlIdx]
                : (typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : this.currentTrack);
            let matchedDispIdx = -1;
            if (Array.isArray(dispTracks) && dispTracks.length > 0) {
                matchedDispIdx = dispTracks.findIndex((trk, i) => this.isTrackCurrentlyPlaying({
                    trackPath: trk.filepath || trk.path || "",
                    albumPath: (dispAlbum && dispAlbum.path) || "",
                    trackIndex: i,
                    title: trk.title || "",
                    streamUrl: trk.stream_url || ""
                }));
            }
            if (matchedDispIdx !== -1) {
                tracksToRender = [dispTracks[matchedDispIdx]];
                idxOffsetMap = [matchedDispIdx];
            } else if (curPlTrack) {
                tracksToRender = [curPlTrack];
                idxOffsetMap = [activePlIdx >= 0 ? activePlIdx : 0];
            } else {
                tracksToRender = [];
                idxOffsetMap = [];
            }
            if (meta) {
                const posLabel = activePlIdx >= 0 ? `${activePlIdx + 1}/${activePlCtx.tracks.length}` : `${activePlCtx.tracks.length} élément(s)`;
                meta.textContent = posLabel;
            }
        } else if (meta) {
            meta.textContent = `${dispTracks.length} piste(s)`;
        }

        if (!container) return;
        container.innerHTML = "";
        try {
            container.scrollTop = 0;
            const wrapper = container.closest(".player-tracklist-wrapper");
            if (wrapper) wrapper.scrollTop = 0;
        } catch (_) {}

        tracksToRender.forEach((trk, renderIdx) => {
            const idx = idxOffsetMap ? idxOffsetMap[renderIdx] : renderIdx;
            const item = document.createElement("div");
            const trkPath = trk.filepath || trk.path || "";
            const isCur = activePlCtx ? true : this.isTrackCurrentlyPlaying({
                trackPath: trkPath,
                albumPath: (dispAlbum && dispAlbum.path) || "",
                trackIndex: idx,
                title: trk.title || "",
                streamUrl: trk.stream_url || ""
            });
            item.className = `player-track-item ${isCur ? "active" : ""}`;
            item.setAttribute("data-track-path", trkPath);
            item.setAttribute("data-trk-idx", String(idx));
            const numStr = trk.track_number ? String(trk.track_number).padStart(2, '0') : String(idx + 1).padStart(2, '0');
            const trkDisplayTitle = (typeof this._resolveCleanTrackTitle === "function")
                ? this._resolveCleanTrackTitle(trk, idx)
                : ((trk.title && String(trk.title).trim()) || trk.filename || `Piste ${idx + 1}`);

            item.innerHTML = `
                <div class="player-track-item-left">
                    <span class="player-equalizer-bars" style="display: ${isCur && this.isPlaying ? "inline-flex" : "none"};">
                        <span class="player-equalizer-bar"></span>
                        <span class="player-equalizer-bar"></span>
                        <span class="player-equalizer-bar"></span>
                    </span>
                    <span class="player-track-item-num">${numStr}</span>
                    <span class="player-track-item-title" title="${escapeHtml(trkDisplayTitle)}">${escapeHtml(trkDisplayTitle)}</span>
                </div>
                <div class="player-track-actions">
                    <button type="button" class="btn-track-action btn-track-play" title="Lire immédiatement ce morceau">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                        <span>Lire</span>
                    </button>
                    <button type="button" class="btn-track-action btn-track-play-next" title="Lire ce titre ensuite (priorité)">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                        <span>Ensuite</span>
                    </button>
                    <button type="button" class="btn-track-action btn-track-enqueue" title="Ajouter ce titre à la file d'attente">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                        <span>+ File</span>
                    </button>
                    ${(window.LocalMixManager && window.LocalMixManager.isLocalAudioTrack(trk)) ? window.LocalMixManager.buildStartMixButtonHtml("btn-np-track-mix", "", 13) : ""}
                    <button type="button" class="btn-track-action btn-track-add-playlist" title="Ajouter ce titre à une playlist">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                        <span>+ Playlist</span>
                    </button>
                    ${(trk.is_video || trk.type === "video") ? `
                    <button type="button" class="btn-track-action btn-track-watch-video" title="Regarder en plein écran">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                        <span>${trk.is_concert ? "Concert" : "Vidéo"}</span>
                    </button>
                    ` : ""}
                    ${(dispAlbum && dispAlbum.is_collection && !trk.is_online && !trk.video_id) ? `
                    <button type="button" class="btn-track-action col-edit-btn btn-track-edit col-edit-only" title="Renommer / déplacer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""}</button>
                    <button type="button" class="btn-track-action col-delete-btn btn-track-delete col-edit-only" title="Supprimer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                    ` : ""}
                    ${(trk.is_online || trk.video_id) ? `
                    <button type="button" class="btn-track-action btn-track-download-single" title="Télécharger ce morceau seul">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
                        <span>Télécharger</span>
                    </button>
                    ` : ""}
                </div>
                <span class="dense-track-format">${escapeHtml(this.formatTrackBadge(trk))}</span>
                <span class="player-track-item-dur">${escapeHtml(trk.duration || "--:--")}</span>
            `;

            const btnPlay = item.querySelector(".btn-track-play");
            const btnWatchVid = item.querySelector(".btn-track-watch-video");
            const btnNext = item.querySelector(".btn-track-play-next");
            const btnEnqueue = item.querySelector(".btn-track-enqueue");
            const btnTrackMix = item.querySelector(".btn-np-track-mix");
            const btnAddPlay = item.querySelector(".btn-track-add-playlist");
            const btnTrackEdit = item.querySelector(".btn-track-edit");
            const btnTrackDelete = item.querySelector(".btn-track-delete");
            const btnDownloadSingle = item.querySelector(".btn-track-download-single");

            const playRowTrack = () => this.playDisplayedNowPlayingTrack(idx);

            if (btnPlay) {
                btnPlay.addEventListener("click", (e) => {
                    e.stopPropagation();
                    playRowTrack();
                });
            }

            if (btnWatchVid) {
                btnWatchVid.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (isCur && window.isVideoPlayingInBackground && window.reopenVideoModal) {
                        window.reopenVideoModal();
                        return;
                    }
                    playRowTrack();
                });
            }

            if (btnNext) {
                btnNext.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.enqueueTrack(trk, dispAlbum, true);
                });
            }

            if (btnEnqueue) {
                btnEnqueue.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.enqueueTrack(trk, dispAlbum, false);
                });
            }

            if (btnTrackMix) {
                btnTrackMix.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (window.LocalMixManager) {
                        window.LocalMixManager.startMixFromTrack(trk, dispAlbum);
                    }
                });
            }

            if (btnAddPlay) {
                btnAddPlay.addEventListener("click", (e) => {
                    e.stopPropagation();
                    openAddToPlaylistModal({
                        type: trk.type === "video" ? "video" : "audio",
                        title: trk.title,
                        artist: trk.artist,
                        duration: trk.duration_seconds || trk.duration,
                        path: trk.path,
                        album_title: dispAlbum?.title,
                        cover_url: trk.cover_url
                    });
                });
            }

            if (btnDownloadSingle) {
                btnDownloadSingle.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.downloadOnlineTrackItem(trk, btnDownloadSingle);
                });
            }

            if (btnTrackEdit) {
                btnTrackEdit.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (window.CollectionEditMode) {
                        window.CollectionEditMode.openEditTrackModal(trk, dispAlbum);
                    }
                });
            }

            if (btnTrackDelete) {
                btnTrackDelete.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (window.CollectionEditMode) {
                        const fp = trk.filepath || trk.path || "";
                        window.CollectionEditMode.confirmAndDelete({
                            path: fp,
                            type: "track",
                            name: trk.title || trk.filename || "Titre"
                        });
                    }
                });
            }

            item.addEventListener("click", (e) => {
                if (e.target.closest("button")) return;
                if (isCur && window.isVideoPlayingInBackground && window.reopenVideoModal) {
                    window.reopenVideoModal();
                    return;
                }
                playRowTrack();
            });

            container.appendChild(item);
        });

        // En contexte Playlist active : séparation visuelle nette + playlist complète cliquable
        if (activePlCtx && activePlCtx.tracks.length > 0) {
            const sepEl = document.createElement("div");
            sepEl.className = "player-np-playlist-separator";
            container.appendChild(sepEl);

            const plSection = document.createElement("div");
            plSection.className = "player-np-playlist-section";

            const countVal = activePlCtx.tracks.length;
            const countLabel = `${countVal} élément${countVal > 1 ? "s" : ""}`;

            const plHeader = document.createElement("div");
            plHeader.className = "player-np-playlist-header";
            plHeader.innerHTML = `
                <span class="player-np-playlist-title">Playlist : ${escapeHtml(activePlCtx.name)}</span>
                <span class="player-np-playlist-count">${escapeHtml(countLabel)}</span>
            `;
            plSection.appendChild(plHeader);

            const plList = document.createElement("div");
            plList.className = "player-np-playlist-list";

            activePlCtx.tracks.forEach((plTrk, plIdx) => {
                const isPlActive = (plIdx === activePlIdx);
                const plRow = document.createElement("div");
                plRow.className = `player-track-item player-np-playlist-item ${isPlActive ? "active" : ""}`;
                plRow.setAttribute("data-playlist-idx", String(plIdx));
                const plPath = plTrk.filepath || plTrk.path || "";
                if (plPath) plRow.setAttribute("data-track-path", plPath);

                const plNumStr = String(plIdx + 1).padStart(2, "0");
                const plTitle = this._resolveCleanTrackTitle(plTrk, plIdx);
                const subParts = [];
                if (plTrk.artist && String(plTrk.artist).trim()) subParts.push(String(plTrk.artist).trim());
                if (plTrk.album && String(plTrk.album).trim()) subParts.push(String(plTrk.album).trim());
                const subText = subParts.join(" — ");
                const isVideoItem = Boolean(plTrk.is_video || plTrk.type === "video");
                const durText = (plTrk.duration && plTrk.duration !== "--:--") ? plTrk.duration : "";

                plRow.innerHTML = `
                    <div class="player-track-item-left player-np-playlist-item-left">
                        <span class="player-equalizer-bars" style="display: ${isPlActive && this.isPlaying ? "inline-flex" : "none"};">
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                        </span>
                        <span class="player-track-item-num">${plNumStr}</span>
                        <div class="player-np-playlist-meta">
                            <span class="player-track-item-title" title="${escapeHtml(plTitle)}">${escapeHtml(plTitle)}</span>
                            ${subText ? `<span class="player-np-playlist-sub" title="${escapeHtml(subText)}">${escapeHtml(subText)}</span>` : ""}
                        </div>
                    </div>
                    <div class="player-np-playlist-right">
                        ${isVideoItem ? `<span class="player-np-playlist-video-badge">${plTrk.is_concert ? "Concert" : "Vidéo"}</span>` : ""}
                        ${durText ? `<span class="player-track-item-dur">${escapeHtml(durText)}</span>` : ""}
                    </div>
                `;

                plRow.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (isPlActive && isVideoItem && window.isVideoPlayingInBackground && window.reopenVideoModal) {
                        window.reopenVideoModal();
                        return;
                    }
                    if (typeof this.playTrackAtIndex === "function") {
                        this.playTrackAtIndex(plIdx);
                    }
                });

                plList.appendChild(plRow);
            });

            plSection.appendChild(plList);
            container.appendChild(plSection);
        }

        this.updateOnlineDownloadButtons();
        if (this.currentView === "now-playing") {
            setTimeout(() => this.scrollToActiveTrack(true), 120);
        }
    },

    updateOnlineDownloadButtons() {
        const isOnline = Boolean(
            this.currentAlbum && 
            !this.currentAlbum.is_collection && 
            (this.currentAlbum.is_online || this.currentAlbum.online_url || (this.playlist && this.playlist.some(t => t.is_online)))
        );

        // Volet gauche (Panneau d'écoute)
        const onlineBox = document.getElementById("player-online-download-container");
        const onlineBtn = document.getElementById("player-btn-download-online");

        // En-tête volet droit (Tracklist)
        const headerBtn = document.getElementById("player-btn-download-album");

        // Mini barre flottante en bas
        const miniBtn = document.getElementById("mini-player-download-btn");

        if (!isOnline) {
            if (onlineBox) onlineBox.style.display = "none";
            if (headerBtn) headerBtn.style.display = "none";
            if (miniBtn) miniBtn.style.display = "none";
            return;
        }

        const isSingle = Boolean(this.currentAlbum && this.currentAlbum.is_single_track);
        const isPlaylist = Boolean(this.currentAlbum && ((this.currentAlbum.online_item && this.currentAlbum.online_item.is_playlist) || (this.currentAlbum.genre && String(this.currentAlbum.genre).toLowerCase() === "playlist")));
        
        const labelLeft = isSingle ? "Télécharger ce titre" : (isPlaylist ? "Télécharger la playlist" : "Télécharger tout l'album");
        const labelHeader = isSingle ? "Télécharger le titre" : (isPlaylist ? "Télécharger la playlist" : "Télécharger l'album");

        // Vérification dynamique réelle de l'état dans la file d'attente
        const onlineItem = this.currentAlbum.online_item;
        const currentUrl = (this.currentAlbum.online_url || (onlineItem && onlineItem.url) || "").trim();
        const queueList = window.currentDownloadQueue || [];
        const currentDl = window.currentDownloadingItem;

        const isInQueue = currentUrl ? queueList.some(q => q.url && q.url.trim() === currentUrl) : false;
        const isCurrent = Boolean(currentDl && currentDl.url && currentUrl && (currentDl.url.trim() === currentUrl));

        // Si l'élément avait un statut 'queued' ou 'downloading' mais qu'il n'est plus actif, réinitialiser
        if (onlineItem && (onlineItem.status === "queued" || onlineItem.status === "downloading")) {
            if (!isInQueue && !isCurrent) {
                onlineItem.status = null;
            }
        }

        let isQueued = isInQueue || Boolean(onlineItem && onlineItem.status === "queued");
        let isDownloading = isCurrent || Boolean(onlineItem && onlineItem.status === "downloading");

        if (onlineBox) onlineBox.style.display = "block";
        if (headerBtn) headerBtn.style.display = "inline-flex";
        if (miniBtn) miniBtn.style.display = "inline-flex";

        if (isDownloading) {
            if (onlineBtn) {
                onlineBtn.disabled = true;
                onlineBtn.classList.add("btn-dl-state-disabled");
                onlineBtn.title = "Cet album est actuellement en cours de téléchargement";
                onlineBtn.innerHTML = `<span style="display:inline-block; animation: spin 1.2s linear infinite; margin-right: 5px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("single", 13) : ""}</span><span id="player-btn-download-online-label">En cours de téléchargement</span>`;
            }
            if (headerBtn) {
                headerBtn.disabled = true;
                headerBtn.classList.add("btn-dl-state-disabled");
                headerBtn.title = "Cet album est actuellement en cours de téléchargement";
                headerBtn.innerHTML = `<span style="display:inline-block; animation: spin 1.2s linear infinite; margin-right: 5px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("single", 13) : ""}</span><span id="player-download-header-label">En cours...</span>`;
            }
            if (miniBtn) {
                miniBtn.disabled = true;
                miniBtn.title = "En cours de téléchargement";
            }
        } else if (isQueued) {
            if (onlineBtn) {
                onlineBtn.disabled = true;
                onlineBtn.classList.add("btn-dl-state-disabled");
                onlineBtn.title = "Déjà présent dans la file d'attente de téléchargement";
                onlineBtn.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" style="margin-right: 5px;"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z"/></svg><span id="player-btn-download-online-label">En file d'attente</span>`;
            }
            if (headerBtn) {
                headerBtn.disabled = true;
                headerBtn.classList.add("btn-dl-state-disabled");
                headerBtn.title = "Déjà présent dans la file d'attente de téléchargement";
                headerBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" style="margin-right: 5px;"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z"/></svg><span id="player-download-header-label">En file</span>`;
            }
            if (miniBtn) {
                miniBtn.disabled = true;
                miniBtn.title = "En file d'attente";
            }
        } else {
            // État normal : bouton actif et cliquable
            if (onlineBtn) {
                onlineBtn.disabled = false;
                onlineBtn.classList.remove("btn-dl-state-disabled");
                onlineBtn.title = isSingle ? "Télécharger ce titre dans votre collection" : "Télécharger tout cet album dans votre collection";
                onlineBtn.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg><span id="player-btn-download-online-label">${labelLeft}</span>`;
            }
            if (headerBtn) {
                headerBtn.disabled = false;
                headerBtn.classList.remove("btn-dl-state-disabled");
                headerBtn.title = isSingle ? "Télécharger ce titre dans votre collection" : "Télécharger tout cet album dans votre collection";
                headerBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg><span id="player-download-header-label">${labelHeader}</span>`;
            }
            if (miniBtn) {
                miniBtn.disabled = false;
                miniBtn.title = labelLeft;
            }
        }
    },

    async downloadCurrentOnlineItem(btnEl = null) {
        if (!this.currentAlbum) {
            showToast("Aucun élément en cours d'écoute.", "warning");
            return;
        }
        const isSingle = Boolean(this.currentAlbum.is_single_track);
        let targetUrl = this.currentAlbum.online_url || this.currentAlbum.online_item?.url;
        let targetTitle = this.currentAlbum.title;

        if (isSingle || !targetUrl) {
            const curTrk = this.playlist && this.playlist[this.currentIndex];
            if (curTrk && curTrk.video_id) {
                targetUrl = `https://www.youtube.com/watch?v=${curTrk.video_id}`;
                targetTitle = curTrk.title;
            }
        }

        if (!targetUrl) {
            showToast("Impossible de localiser l'URL de téléchargement pour cet élément.", "warning");
            return;
        }

        const onlineBtn = document.getElementById("player-btn-download-online");
        const headerBtn = document.getElementById("player-btn-download-album");
        const miniBtn = document.getElementById("mini-player-download-btn");

        if (onlineBtn) {
            onlineBtn.disabled = true;
            onlineBtn.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 13) : ""} Ajout...`;
        }
        if (headerBtn) {
            headerBtn.disabled = true;
            headerBtn.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 13) : ""} Ajout...`;
        }
        if (miniBtn) miniBtn.disabled = true;

        const fmt = currentConfig.default_format || "m4a";
        const itemObj = this.currentAlbum.online_item || {
            url: targetUrl,
            title: targetTitle,
            artist: this.currentAlbum.artist,
            thumbnail: this.currentAlbum.cover_url,
            type: isSingle ? "track" : "album"
        };

        try {
            await downloadItemFromSearch(
                targetUrl,
                targetTitle,
                fmt,
                null,
                "",
                itemObj
            );
            if (itemObj) itemObj.status = "queued";
            this.updateOnlineDownloadButtons();
        } catch (e) {
            console.error("Erreur téléchargement depuis le lecteur:", e);
            this.updateOnlineDownloadButtons();
        }
    },

    async downloadOnlineTrackItem(trk, btnEl = null) {
        if (!trk || !trk.video_id) {
            showToast("Piste introuvable.", "warning");
            return;
        }
        const trkUrl = `https://www.youtube.com/watch?v=${trk.video_id}`;
        const origHtml = btnEl ? btnEl.innerHTML : "";
        const fmt = currentConfig.default_format || "m4a";
        if (btnEl) {
            btnEl.disabled = true;
            btnEl.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 13) : ""}`;
        }
        try {
            await downloadItemFromSearch(
                trkUrl,
                trk.title,
                fmt,
                btnEl,
                origHtml,
                {
                    url: trkUrl,
                    title: trk.title,
                    artist: trk.artist || this.currentAlbum?.artist,
                    thumbnail: this.currentAlbum?.cover_url,
                    type: "track",
                    album: this.currentAlbum?.title
                }
            );
        } catch (e) {
            console.error("Erreur téléchargement piste:", e);
            if (btnEl && origHtml) {
                btnEl.disabled = false;
                btnEl.innerHTML = origHtml;
            }
        }
    },

    showPlayerBar() {
        this.updateFloatingBarVisibility();
    },

    async stopAndHide() {
        window._savedAudioStateBeforeVideo = null;
        window._isPlayingRandomClipChain = false;
        if (window.closeVideoModal) {
            window.closeVideoModal(true);
        }
        if (this.isPlaying && this.audio && !this.audio.paused && AudioFader.enabled) {
            await AudioFader.fadeOut(this.audio, 300);
        } else {
            AudioFader.stop(this.audio);
        }
        this.clearSavedPlaybackSession();
        this.audio.pause();
        this.audio.src = "";
        this.isPlaying = false;
        if (this.isRadioPlaying) {
            this.isRadioPlaying = false;
            this.currentRadio = null;
            fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
            if (window.RadioManager) window.RadioManager.stopStatusPolling();
        }
        this.currentAlbum = null;
        this.nowPlayingDisplayAlbum = null;
        this.nowPlayingDisplayTracks = null;
        this.currentTrack = null;
        this.playlist = [];
        this.activePlaylist = [];
        this.currentIndex = -1;
        this.updatePlayStateUI();

        // Réinitialisation de l'affichage du centre de commandes en mode repos
        const miniThumb = document.getElementById("mini-player-thumb");
        const miniTitle = document.getElementById("mini-player-title");
        const miniArtist = document.getElementById("mini-player-artist");
        const curTime = document.getElementById("mini-player-time-current");
        const totTime = document.getElementById("mini-player-time-total");
        const seekBar = document.getElementById("mini-player-seek-bar");
        if (miniThumb) miniThumb.src = "/static/placeholder-cover.svg";
        if (miniTitle) miniTitle.textContent = "Aucune lecture en cours";
        if (miniArtist) miniArtist.textContent = "SoundStash • Prêt pour la lecture";
        if (curTime) curTime.textContent = "0:00";
        if (totTime) totTime.textContent = "0:00";
        if (seekBar) seekBar.value = 0;

        this.updateFloatingBarVisibility();
        this.closeQueueDrawer();
        if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) {
            window.AmbientVisualizer.exit();
        }
    },

    _matchesPathPrefix(candidatePath, targetPath) {
        const cand = this._normTrackPath(candidatePath);
        const tgt = this._normTrackPath(targetPath);
        if (!cand || !tgt) return false;
        return cand === tgt || cand.startsWith(tgt + "/");
    },

    releaseAlbumHandle(albumPath) {
        if (!albumPath) return;
        const normTarget = this._normTrackPath(albumPath);
        if (!normTarget) return;

        let audioMatches = false;
        if (this.audio && this.audio.src) {
            try {
                const decoded = decodeURIComponent(this.audio.src);
                const m = decoded.match(/[?&]path=([^&]+)/i);
                const mediaPath = m && m[1] ? m[1] : decoded;
                audioMatches = this._matchesPathPrefix(mediaPath, normTarget);
            } catch (_) {
                audioMatches = false;
            }
        }
        const curTrk = this.getEffectiveCurrentTrack ? this.getEffectiveCurrentTrack() : this.currentTrack;
        const curTrkPath = curTrk ? (curTrk.filepath || curTrk.path || "") : "";
        const curAlbPath = (this.currentAlbum && this.currentAlbum.path) ? this.currentAlbum.path : "";
        const curMatches = this._matchesPathPrefix(curTrkPath, normTarget) || this._matchesPathPrefix(curAlbPath, normTarget);

        if (window.AudioGapless && typeof window.AudioGapless.cancel === "function") {
            const gaplessPre = window.AudioGapless.preloaded;
            if (audioMatches || curMatches || (gaplessPre && this._matchesPathPrefix(gaplessPre.trackPath || "", normTarget))) {
                window.AudioGapless.cancel("release_album_handle");
            }
        }

        if (audioMatches || curMatches) {
            if (this.audio) {
                this.audio.pause();
                this.audio.removeAttribute("src");
                this.audio.load();
            }
            this.isPlaying = false;
            this.currentAlbum = null;
            this.currentTrack = null;
            this.currentQueueTrack = null;
            this.currentTrackIsFromQueue = false;
            this.activeAlbumPath = null;
            this.playlist = [];
            this.activePlaylist = [];
            this.playbackContext = null;
            this.updatePlayStateUI();
        }
    },

    suspendPlaybackIfMatching(targetPath) {
        if (!targetPath) return { suspended: false };
        const normTarget = this._normTrackPath(targetPath);
        if (!normTarget) return { suspended: false };

        let mediaPath = "";
        if (this.audio && this.audio.src) {
            try {
                const decoded = decodeURIComponent(this.audio.src);
                const m = decoded.match(/[?&]path=([^&]+)/i);
                if (m && m[1]) mediaPath = m[1];
            } catch (_) {}
        }
        const curTrk = this.getEffectiveCurrentTrack ? this.getEffectiveCurrentTrack() : this.currentTrack;
        const curTrkPath = curTrk ? (curTrk.filepath || curTrk.path || "") : "";
        const matches = this._matchesPathPrefix(mediaPath, normTarget) || this._matchesPathPrefix(curTrkPath, normTarget);
        if (window.AudioGapless && typeof window.AudioGapless.cancel === "function") {
            const gaplessPre = window.AudioGapless.preloaded;
            if (matches || (gaplessPre && this._matchesPathPrefix(gaplessPre.trackPath || "", normTarget))) {
                window.AudioGapless.cancel("suspend_playback");
            }
        }
        if (!matches) return { suspended: false };

        const snapshot = {
            suspended: true,
            wasPlaying: Boolean(this.isPlaying && this.audio && !this.audio.paused),
            currentTime: (this.audio && !isNaN(this.audio.currentTime)) ? this.audio.currentTime : 0,
            trackPath: mediaPath || curTrkPath,
            wasFromQueue: Boolean(this.currentTrackIsFromQueue)
        };
        if (this.audio) {
            this.audio.pause();
            this.audio.removeAttribute("src");
            this.audio.load();
        }
        return snapshot;
    },

    async waitForPlaybackRelease(snapshot, delayMs = 140) {
        if (!snapshot || !snapshot.suspended) return;
        const ms = Math.max(0, Number(delayMs) || 0);
        if (ms > 0) {
            await new Promise((resolve) => setTimeout(resolve, ms));
        }
    },

    _resolveCleanTrackTitle(trk, fallbackIdx = 0) {
        if (!trk) return `Piste ${fallbackIdx + 1}`;
        const rawTitle = (trk.title != null ? String(trk.title) : "").trim();
        if (rawTitle) return rawTitle;
        const rawName = (trk.filename || trk.filepath || trk.path || "").split(/[\\/]/).pop() || "";
        const stripped = rawName
            .replace(/\.[^.]+$/, "")
            .replace(/^\s*\d{1,3}(?:\s*[-._]\s*|\s+)/, "")
            .trim();
        return stripped || rawName || `Piste ${fallbackIdx + 1}`;
    },

    resumeAfterPathRemap(snapshot, fileMappings = {}, albumMappings = {}, newMeta = null) {
        const normFileMap = new Map();
        Object.entries(fileMappings || {}).forEach(([oldP, newP]) => {
            if (oldP && newP) normFileMap.set(this._normTrackPath(oldP), newP);
        });
        const normAlbMap = new Map();
        Object.entries(albumMappings || {}).forEach(([oldA, newA]) => {
            if (oldA && newA) normAlbMap.set(this._normTrackPath(oldA), newA);
        });

        const isAlbumLevelMeta = Boolean(
            newMeta && (
                newMeta.album_title
                || (normFileMap.size > 1 && !newMeta.track_title)
                || (newMeta.album && newMeta.title && newMeta.title === newMeta.album && !newMeta.track_title)
            )
        );
        const explicitTrackTitle = (newMeta && typeof newMeta.track_title === "string" && newMeta.track_title.trim())
            ? newMeta.track_title.trim()
            : ((!isAlbumLevelMeta && newMeta && typeof newMeta.title === "string" && newMeta.title.trim())
                ? newMeta.title.trim()
                : "");

        const remapOnePath = (rawP) => {
            if (!rawP) return rawP;
            const np = this._normTrackPath(rawP);
            if (normFileMap.has(np)) return normFileMap.get(np);
            for (const [oldA, newA] of normAlbMap.entries()) {
                if (np === oldA) return newA;
                if (np.startsWith(oldA + "/")) {
                    const sub = String(rawP).replace(/[\\/]+/g, "/").slice(oldA.length).replace(/^\/+/, "");
                    const sep = newA.includes("\\") ? "\\" : "/";
                    return `${newA.replace(/[\\/]+$/, "")}${sep}${sub.replace(/\//g, sep)}`;
                }
            }
            return rawP;
        };

        const remapTrackObj = (t) => {
            if (!t) return;
            const origP = t.filepath || t.path || "";
            if (origP) {
                const updated = remapOnePath(origP);
                if (updated !== origP) {
                    t.filepath = updated;
                    t.path = updated;
                    t.stream_url = `/api/audio/stream-local?path=${encodeURIComponent(updated)}`;
                }
                if (t.album_path) {
                    t.album_path = remapOnePath(t.album_path);
                }
                if (newMeta && normFileMap.has(this._normTrackPath(origP))) {
                    if (explicitTrackTitle) t.title = explicitTrackTitle;
                    if (!isAlbumLevelMeta && newMeta.artist) t.artist = newMeta.artist;
                    if (newMeta.album || newMeta.album_title) t.album = newMeta.album_title || newMeta.album;
                    if (newMeta.genre) t.genre = newMeta.genre;
                    if (newMeta.year) t.year = newMeta.year;
                }
            }
        };

        const remapAlbumObj = (alb) => {
            if (!alb || !alb.path) return;
            const origA = alb.path;
            const nextA = remapOnePath(origA);
            if (nextA !== origA) {
                alb.path = nextA;
                alb.cover_url = `/api/audio/cover?path=${encodeURIComponent(nextA)}&t=${Date.now()}`;
            }
            if (newMeta && (normAlbMap.has(this._normTrackPath(origA)) || isAlbumLevelMeta)) {
                if (newMeta.artist) alb.artist = newMeta.artist;
                const nextAlbTitle = newMeta.album_title || newMeta.album || (!newMeta.track_title ? newMeta.title : "");
                if (nextAlbTitle) alb.title = nextAlbTitle;
                if (newMeta.genre) alb.genre = newMeta.genre;
                if (newMeta.year) alb.year = newMeta.year;
            }
        };

        remapAlbumObj(this.currentAlbum);
        if (this.activeAlbumPath) this.activeAlbumPath = remapOnePath(this.activeAlbumPath);
        if (this.detailAlbumPath) this.detailAlbumPath = remapOnePath(this.detailAlbumPath);
        if (this.playbackContext && this.playbackContext.album) remapAlbumObj(this.playbackContext.album);
        if (Array.isArray(this.playlist)) this.playlist.forEach(remapTrackObj);
        if (Array.isArray(this.activePlaylist)) this.activePlaylist.forEach(remapTrackObj);
        if (this.playbackContext && Array.isArray(this.playbackContext.playlist)) this.playbackContext.playlist.forEach(remapTrackObj);
        if (Array.isArray(this.nowPlayingDisplayTracks)) this.nowPlayingDisplayTracks.forEach(remapTrackObj);
        if (Array.isArray(this.userQueue)) this.userQueue.forEach(item => remapTrackObj(item && (item.track || item)));
        if (this.currentQueueTrack) remapTrackObj(this.currentQueueTrack);
        if (this.currentTrack) remapTrackObj(this.currentTrack);

        if (this.albumInfoCache) this.albumInfoCache.clear();

        if (snapshot && snapshot.suspended && this.audio) {
            const nextPath = remapOnePath(snapshot.trackPath);
            if (nextPath) {
                this.audio.src = `/api/audio/stream-local?path=${encodeURIComponent(nextPath)}`;
                this.audio.load();
                const seekTo = snapshot.currentTime || 0;
                const onLoaded = () => {
                    try {
                        if (seekTo > 0) this.audio.currentTime = seekTo;
                    } catch (_) {}
                    if (snapshot.wasPlaying) {
                        this.audio.play().catch(() => {});
                        this.isPlaying = true;
                        this.updatePlayStateUI();
                    }
                };
                this.audio.addEventListener("loadedmetadata", onLoaded, { once: true });
            }
        }
        const curEff = this.getEffectiveCurrentTrack();
        if (curEff) this.updateCurrentTrackUI(curEff);
        this.updatePlayStateUI();
        if (typeof this.saveSessionState === "function") this.saveSessionState();
        if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
            window.MiniPlayerBridge.pushState(true);
        }
    },

    cleanupAfterPathDelete(deletedPaths = [], cleanedAlbums = []) {
        const allDeleted = [...(deletedPaths || []), ...(cleanedAlbums || [])].filter(Boolean);
        if (allDeleted.length === 0) return;

        const isDel = (rawP) => {
            if (!rawP) return false;
            return allDeleted.some(dp => this._matchesPathPrefix(rawP, dp));
        };

        if (Array.isArray(this.userQueue)) {
            this.userQueue = this.userQueue.filter(item => {
                const t = item && (item.track || item);
                const fp = t ? (t.filepath || t.path || "") : "";
                return !isDel(fp) && !isDel(t && t.album_path);
            });
            this.updateQueueBadges();
        }

        const wasCurrentDeleted = Boolean(
            (this.currentQueueTrack && isDel(this.currentQueueTrack.filepath || this.currentQueueTrack.path)) ||
            (this.currentTrack && isDel(this.currentTrack.filepath || this.currentTrack.path)) ||
            (this.currentAlbum && isDel(this.currentAlbum.path))
        );

        if (Array.isArray(this.playlist)) {
            this.playlist = this.playlist.filter(t => !isDel(t && (t.filepath || t.path)));
        }
        if (Array.isArray(this.activePlaylist)) {
            this.activePlaylist = this.activePlaylist.filter(t => !isDel(t && (t.filepath || t.path)));
        }
        if (this.playbackContext && Array.isArray(this.playbackContext.playlist)) {
            this.playbackContext.playlist = this.playbackContext.playlist.filter(t => !isDel(t && (t.filepath || t.path)));
        }

        if (this.isAlbumDetailOpen && this.detailAlbumPath && isDel(this.detailAlbumPath)) {
            this.closeAlbumDetail(false);
        }

        if (wasCurrentDeleted) {
            if (this.playlist && this.playlist.length > 0 && !(this.currentAlbum && isDel(this.currentAlbum.path))) {
                const nextIdx = Math.min(Math.max(0, this.currentIndex), this.playlist.length - 1);
                this.currentTrackIsFromQueue = false;
                this.currentQueueTrack = null;
                this.playTrackAtIndex(nextIdx);
            } else {
                this.stopAndHide();
            }
        }
        if (this.albumInfoCache) this.albumInfoCache.clear();
        this.allCatalog = null;
        if (this.isQueueDrawerOpen) this.renderQueueDrawer();
    },

    async syncActiveAlbumPlaylistFromServer(albumPath = null) {
        const targetPath = albumPath || (this.currentAlbum && this.currentAlbum.path) || null;
        if (!targetPath) return false;
        const refreshed = await fetch(`/api/album/info?path=${encodeURIComponent(targetPath)}&force=true`)
            .then(r => r.ok ? r.json() : null)
            .catch(() => null);
        if (!refreshed || !Array.isArray(refreshed.tracks)) return false;

        if (this.albumInfoCache) this.albumInfoCache.set(targetPath, refreshed);

        const normTarget = this._normTrackPath(targetPath);
        const curAlbPath = (this.currentAlbum && this.currentAlbum.path) ? this._normTrackPath(this.currentAlbum.path) : "";
        if (this.currentAlbum && curAlbPath === normTarget) {
            this.currentAlbum.title = refreshed.album_name || this.currentAlbum.title;
            this.currentAlbum.artist = refreshed.album_artist || this.currentAlbum.artist;
            this.currentAlbum.year = refreshed.year || this.currentAlbum.year;
            this.currentAlbum.genre = refreshed.genre || this.currentAlbum.genre;

            const prevCurPath = (this.currentTrack && (this.currentTrack.filepath || this.currentTrack.path))
                ? this._normTrackPath(this.currentTrack.filepath || this.currentTrack.path)
                : "";

            const freshTracks = refreshed.tracks.map((t, idx) => {
                const fp = t.filepath || t.path || "";
                const ext = fp.includes(".") ? fp.substring(fp.lastIndexOf(".")).toUpperCase().replace(".", "") : "M4A";
                return {
                    title: this._resolveCleanTrackTitle(t, idx),
                    artist: t.artist || refreshed.album_artist || "Artiste inconnu",
                    album: refreshed.album_name || this.currentAlbum.title || "",
                    album_path: targetPath,
                    track_number: t.track_number || "",
                    disc_number: parseInt(t.disc_number, 10) || 1,
                    disc_total: parseInt(t.disc_total, 10) || 1,
                    duration: t.duration || "--:--",
                    filename: t.filename || "",
                    filepath: fp,
                    path: fp,
                    format: t.format || ext || "M4A",
                    type: "audio",
                    is_video: false,
                    is_concert: false,
                    cover_url: this.currentAlbum.cover_url || `/api/audio/cover?path=${encodeURIComponent(targetPath)}`,
                    stream_url: `/api/audio/stream-local?path=${encodeURIComponent(fp)}`
                };
            });

            this.playlist = freshTracks;
            this.activePlaylist = freshTracks.slice();
            if (this.playbackContext && this.playbackContext.album && this._normTrackPath(this.playbackContext.album.path) === normTarget) {
                this.playbackContext.album = this.currentAlbum;
                this.playbackContext.playlist = freshTracks.slice();
            }
            if (this.nowPlayingDisplayAlbum && this._normTrackPath(this.nowPlayingDisplayAlbum.path) === normTarget) {
                this.nowPlayingDisplayAlbum = this.currentAlbum;
                this.nowPlayingDisplayTracks = freshTracks.slice();
            }
            if (prevCurPath) {
                const matchedIdx = freshTracks.findIndex(ft => this._normTrackPath(ft.filepath || ft.path) === prevCurPath);
                if (matchedIdx !== -1) {
                    this.currentIndex = matchedIdx;
                    this.currentTrack = freshTracks[matchedIdx];
                }
            } else if (typeof this.currentIndex === "number" && freshTracks[this.currentIndex]) {
                this.currentTrack = freshTracks[this.currentIndex];
            }
            const curEff = this.getEffectiveCurrentTrack ? this.getEffectiveCurrentTrack() : this.currentTrack;
            if (curEff) this.updateCurrentTrackUI(curEff);
            this.renderPlayerTab();
            this.updateDisplayedAlbumUI();
            if (typeof this.saveSessionState === "function") this.saveSessionState();
            if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
                window.MiniPlayerBridge.pushState(true);
            }
            return true;
        }
        return false;
    },

    async refreshAfterCollectionMutation({ forceAllRebuild = true } = {}) {
        const savedScrollY = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
        if (this.albumInfoCache) this.albumInfoCache.clear();
        this.allCatalog = null;
        this.isCatalogReady = false;

        try {
            const res = await fetch(`/api/library/albums?source=${encodeURIComponent(this.librarySource)}`);
            if (res.ok) {
                const data = await res.json();
                this.libraryAlbums = data.albums || [];
                const colBadge = document.getElementById("player-source-col-badge");
                if (colBadge && data.library_albums_count !== undefined) {
                    colBadge.textContent = data.library_albums_count;
                }
            }
        } catch (err) {
            console.warn("Erreur rafraîchissement albums post-édition:", err);
        }

        // Toujours resynchroniser la playlist active si l'album en cours d'écoute a été édité,
        // quelle que soit la vue courante (Fiche Album, Vue Tout ou En cours d'écoute).
        if (this.currentAlbum && this.currentAlbum.path) {
            await this.syncActiveAlbumPlaylistFromServer(this.currentAlbum.path);
        }

        if (this.currentView === "all" && forceAllRebuild) {
            await this.prefetchAllCatalog(true);
            this.renderAllView(true);
            this.restoreScrollPosition(savedScrollY);
        } else if (this.currentView === "albums" && this.isAlbumDetailOpen && this.detailAlbumPath) {
            this.renderAlbumsGrid();
            await this.openAlbumDetail(this.detailAlbumPath, true, true);
            this.restoreScrollPosition(savedScrollY);
        } else if (this.currentView === "now-playing") {
            this.renderPlayerTab();
            this.updateDisplayedAlbumUI();
        } else {
            this.renderCurrentView();
            this.restoreScrollPosition(savedScrollY);
            this.prefetchAllCatalog(true);
        }
        if (window.CollectionEditMode && typeof window.CollectionEditMode.updateUI === "function") {
            window.CollectionEditMode.updateUI();
        }
    },

    // Pré-écoute en ligne d'un album ou playlist complet
    playOnlineAlbum(albumInfo, tracks, startIndex = 0, options = {}) {
        const keepWorkshopOpen = Boolean(options && options.keepWorkshopOpen);
        if (!tracks || tracks.length === 0) {
            showToast("Aucune piste disponible pour cet album.", "warning");
            return;
        }
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playOnlineAlbum(albumInfo, tracks, startIndex, options));
            return;
        }
        if (!keepWorkshopOpen && this.currentView && this.currentView !== "now-playing") {
            if (!this.savedScrollPositions) this.savedScrollPositions = {};
            this.savedScrollPositions[this.currentView] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
        }
        this.isUserPlaylistActive = false;
        this.nowPlayingDisplayAlbum = null;
        this.nowPlayingDisplayTracks = null;
        this.activeAlbumPath = `online:${albumInfo.url || albumInfo.title}`;
        this.currentAlbum = {
            title: albumInfo.title || "Album en ligne",
            artist: albumInfo.artist || "En ligne",
            year: albumInfo.year || "",
            genre: albumInfo.subtype || "Album",
            cover_url: albumInfo.thumbnail || albumInfo.cover_url || "/static/placeholder-cover.svg",
            path: `online:${albumInfo.url || albumInfo.title}`,
            is_collection: false,
            is_online: true,
            is_single_track: false,
            online_url: albumInfo.url || "",
            online_item: albumInfo.online_item || albumInfo
        };
        this.playlist = tracks.map((t, idx) => ({
            title: t.title || `Piste ${idx + 1}`,
            artist: t.artist || albumInfo.artist || "Artiste inconnu",
            track_number: t.track_number || (idx + 1),
            duration: t.duration || "--:--",
            duration_seconds: 0,
            filepath: "",
            format: "AAC",
            stream_url: `/api/stream?id=${encodeURIComponent(t.video_id)}`,
            video_id: t.video_id,
            is_online: true,
            origin_album: albumInfo.title || "",
            album_url: albumInfo.url || ""
        }));
        if (!keepWorkshopOpen) {
            if ((isWorkshopDrawerOpen || !isPlayerModeActive) && typeof enterPlayerMode === "function") {
                this.previousModeWasWorkshop = true;
                enterPlayerMode();
            } else if (isWorkshopDrawerOpen) {
                this.previousModeWasWorkshop = true;
                closeWorkshopDrawer();
            }
            this.resetPlayerScrollRobust();
        }
        this.activePlaylist = this.playlist.slice();
        this.renderPlayerTab();
        if (!keepWorkshopOpen) {
            this.setView("now-playing");
            this.resetPlayerScrollRobust();
        }
        this.showPlayerBar();
        this.updateFloatingBarVisibility();
        this.updateMiniDockVisibility();
        this.updateOnlineDownloadButtons();
        const startIdx = Math.max(0, Math.min(startIndex, this.playlist.length - 1));
        this.playTrackAtIndex(startIdx);
        showToast(`Lecture de l'album : ${this.currentAlbum.title} (${this.playlist.length} pistes)`, "info");
    },

    // Pré-écoute en ligne (Stream d'un titre seul)
    playOnlineTrack(title, artist, thumb, videoId, albumName = "", albumUrl = "", itemObj = null, options = {}) {
        const keepWorkshopOpen = Boolean(options && options.keepWorkshopOpen);
        if (!videoId) {
            showToast("Identifiant de piste introuvable.", "warning");
            return;
        }
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playOnlineTrack(title, artist, thumb, videoId, albumName, albumUrl, itemObj, options));
            return;
        }
        if (!keepWorkshopOpen) {
            if ((isWorkshopDrawerOpen || !isPlayerModeActive) && typeof enterPlayerMode === "function") {
                this.previousModeWasWorkshop = true;
                enterPlayerMode();
            } else if (isWorkshopDrawerOpen) {
                this.previousModeWasWorkshop = true;
                closeWorkshopDrawer();
            }
        }
        this.isUserPlaylistActive = false;
        this.nowPlayingDisplayAlbum = null;
        this.nowPlayingDisplayTracks = null;
        this.activeAlbumPath = `online:single:${videoId}`;
        this.currentAlbum = {
            title: albumName || title || "Morceau en ligne",
            artist: artist || "En ligne",
            year: "",
            genre: "Single",
            cover_url: thumb || "/static/placeholder-cover.svg",
            path: `online:single:${videoId}`,
            is_collection: false,
            is_online: true,
            is_single_track: true,
            online_url: albumUrl || `https://www.youtube.com/watch?v=${videoId}`,
            online_item: itemObj || {
                title: title,
                artist: artist,
                thumbnail: thumb,
                id: videoId,
                type: "track",
                url: albumUrl || `https://www.youtube.com/watch?v=${videoId}`,
                status: null
            }
        };
        this.playlist = [{
            title: title || "Piste sans titre",
            artist: artist || "Artiste inconnu",
            track_number: "01",
            duration: "--:--",
            filepath: "",
            format: "AAC",
            stream_url: `/api/stream?id=${encodeURIComponent(videoId)}`,
            video_id: videoId,
            is_online: true,
            origin_album: albumName
        }];
        if (!keepWorkshopOpen) {
            this.resetPlayerScrollRobust();
        }
        this.activePlaylist = this.playlist.slice();
        this.renderPlayerTab();
        if (!keepWorkshopOpen) {
            this.setView("now-playing");
            this.resetPlayerScrollRobust();
        }
        this.showPlayerBar();
        this.updateFloatingBarVisibility();
        this.updateMiniDockVisibility();
        this.updateOnlineDownloadButtons();
        this.playTrackAtIndex(0);
        showToast(`Pré-écoute : ${title || "Titre"}${artist ? " — " + artist : ""}`, "info");
    },

    /**
     * Charge toute la collection musicale et la met en lecture (mode aléatoire ou séquentiel).
     * Utilise les pistes déjà en mémoire (this.allCatalog) pour un lancement instantané (0 ms),
     * ou fetch en parallèle via /api/collection/all-tracks.
     */
    async playEntireCollection(opts = { shuffle: true }) {
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playEntireCollection(opts));
            return;
        }
        if (this.isRadioPlaying) {
            this.isRadioPlaying = false;
            this.currentRadio = null;
            fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
            if (window.RadioManager) window.RadioManager.stopStatusPolling();
        }
        const albums = this.libraryAlbums;
        if ((!albums || albums.length === 0) && (!this.allCatalog || !this.allCatalog.albums || this.allCatalog.albums.length === 0)) {
            showToast("La bibliothèque est vide. Synchronisez d'abord votre collection.", "warning");
            return;
        }

        const shouldShuffle = (opts && opts.shuffle !== undefined) ? Boolean(opts.shuffle) : true;

        try {
            let tracks = [];
            let totalAlbumsCount = (albums && albums.length) || 0;

            // 1. Extraction ultra-rapide 0 ms si le catalogue complet est déjà en mémoire
            if (this.allCatalog && Array.isArray(this.allCatalog.albums) && this.allCatalog.albums.length > 0) {
                totalAlbumsCount = this.allCatalog.albums.length;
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
            }

            // 2. Repli API si non présent en mémoire
            if (tracks.length === 0) {
                const res = await fetch(`/api/collection/all-tracks?source=${encodeURIComponent(this.librarySource)}`);
                if (!res.ok) throw new Error("Erreur de récupération des pistes de la collection");
                const data = await res.json();
                tracks = data.tracks || [];
                if (data.albums_count) totalAlbumsCount = data.albums_count;
            }

            if (tracks.length === 0) {
                showToast("Aucune piste trouvée dans la collection.", "warning");
                return;
            }

            const playListTracks = tracks.slice();
            const startIdx = shouldShuffle ? Math.floor(Math.random() * playListTracks.length) : 0;
            this.isShuffle = shouldShuffle;
            this.updateShuffleUI();
            this.isUserPlaylistActive = true;
            this.currentAlbum = {
                title: "Toute la Collection",
                artist: `${totalAlbumsCount} albums • ${playListTracks.length} pistes`,
                year: "",
                genre: "Collection",
                cover_url: playListTracks[startIdx]?.cover_url || "/static/placeholder-cover.svg",
                path: "system:all-collection",
                is_playlist: true,
                is_collection: true
            };
            this.playlist = playListTracks;
            this.playbackContext = {
                album: this.currentAlbum,
                playlist: playListTracks.slice(),
                currentIndex: startIdx
            };
            this.currentIndex = startIdx;
            this.activeAlbumPath = this.currentAlbum.path;
            this.activePlaylist = this.playlist.slice();
            this.playbackOrigin = { view: "all", type: "all", path: "system:all-collection" };

            this.renderPlayerTab();
            if (this.currentView === "all") {
                if (typeof this.updateActiveTrackInAllContainer === "function") {
                    this.updateActiveTrackInAllContainer();
                }
            } else if (this.currentView !== "playlists") {
                this.resetPlayerScrollRobust();
            }
            this.playTrackAtIndex(startIdx);
            this.switchToNowPlayingIfNotInAllView();
            setTimeout(() => this.scrollToActiveTrack(true), 120);

            showToast(`▶ Lecture ${shouldShuffle ? "aléatoire " : ""}démarrée : Toute la Collection (${playListTracks.length} pistes)`, "success", 3000);
        } catch (err) {
            console.error("Erreur playEntireCollection:", err);
            showToast("Impossible de lancer toute la collection : " + err.message, "danger");
        }
    },

    playSearchResults(matches, shuffle = true) {
        if (!matches || matches.length === 0) return;
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playSearchResults(matches, shuffle));
            return;
        }
        const shuffleArr = (arr) => {
            for (let i = arr.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [arr[i], arr[j]] = [arr[j], arr[i]];
            }
            return arr;
        };
        const tracks = matches.map((m, idx) => {
            const t = m.track;
            const alb = m.album;
            const fp = t.filepath || t.path || "";
            return {
                id: `search-${alb.path}-${idx}`,
                type: "audio",
                title: t.title || `Piste ${idx + 1}`,
                artist: t.artist || alb.artist,
                album: t.album || alb.title,
                album_path: alb.path,
                duration: t.duration || "--:--",
                duration_seconds: t.duration_seconds || 0,
                path: fp,
                filepath: fp,
                rel_path: fp,
                stream_url: t.stream_url || `/api/audio/stream-local?path=${encodeURIComponent(fp)}`,
                cover_url: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`,
                thumbnail_url: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`,
                track_number: t.track_number || (idx + 1),
                format: t.format || "M4A"
            };
        });
        const playListTracks = shuffle ? shuffleArr(tracks.slice()) : tracks.slice();
        this.isShuffle = shuffle;
        this.updateShuffleUI();
        this.isUserPlaylistActive = true;
        this.currentAlbum = {
            title: "Résultats de recherche",
            artist: `${playListTracks.length} piste${playListTracks.length > 1 ? "s" : ""}`,
            year: "",
            genre: "Recherche",
            cover_url: playListTracks[0]?.cover_url || "/static/placeholder-cover.svg",
            path: "system:search-results",
            is_playlist: true,
            is_collection: true
        };
        this.playlist = playListTracks;
        this.playbackContext = {
            album: this.currentAlbum,
            playlist: playListTracks.slice(),
            currentIndex: 0
        };
        this.currentIndex = 0;
        this.activeAlbumPath = this.currentAlbum.path;
        this.activePlaylist = this.playlist.slice();

        this.renderPlayerTab();
        if (this.currentView === "all") {
            if (typeof this.updateActiveTrackInAllContainer === "function") {
                this.updateActiveTrackInAllContainer();
            }
        } else if (this.currentView !== "playlists") {
            this.resetPlayerScrollRobust();
        }
        this.playTrackAtIndex(0);
        this.switchToNowPlayingIfNotInAllView();
        setTimeout(() => this.scrollToActiveTrack(true), 120);
        showToast(`▶ Lecture ${shuffle ? "aléatoire " : ""}démarrée : ${playListTracks.length} pistes`, "success", 3000);
    },

    async playUserPlaylist(playlistObj, startIndex = 0, shuffle = false) {
        if (!playlistObj) return;
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playUserPlaylist(playlistObj, startIndex, shuffle));
            return;
        }
        let pObj = playlistObj;

        const targetPath = (pObj.id && (pObj.id === "system:all-collection" || pObj.id.startsWith("system:"))) ? pObj.id : `playlist:${pObj.id}`;
        if (!shuffle && this.isUserPlaylistActive && this.playlist && this.currentAlbum && this.currentAlbum.path === targetPath && (!pObj.items || this.playlist.length === pObj.items.length)) {
            this.playTrackAtIndex(startIndex);
            this.switchToNowPlayingIfNotInAllView();
            setTimeout(() => this.scrollToActiveTrack(true), 60);
            return;
        }
        if (pObj.is_smart || !pObj.items || !Array.isArray(pObj.items)) {
            // Pour les Smart Playlists ou playlists non encore préchargées : fetch systématique pour ne jamais jouer de fichiers supprimés
            try {
                const res = await fetch(`/api/playlists/${pObj.id}`);
                if (res.ok) {
                    pObj = await res.json();
                    if (window.UserPlaylists && pObj.items) {
                        window.UserPlaylists.playlistCache.set(pObj.id, pObj);
                    }
                }
            } catch (e) {
                console.error("Erreur chargement playlist:", e);
                const cached = window.UserPlaylists?.playlistCache?.get(pObj.id);
                if (cached && cached.items) {
                    pObj = cached;
                }
            }
        }

        if (!pObj.items || pObj.items.length === 0) {
            showToast("Cette playlist est vide. Ajoutez des morceaux ou des vidéos d'abord.", "warning");
            return;
        }

        this.isUserPlaylistActive = true;
        this.currentAlbum = {
            title: pObj.name,
            artist: "Playlist Mixte",
            year: "",
            genre: "Mixte",
            cover_url: pObj.items[0]?.thumbnail_url || pObj.items[0]?.cover_url || "/static/placeholder-cover.svg",
            path: (pObj.id && (pObj.id === "system:all-collection" || pObj.id.startsWith("system:"))) ? pObj.id : `playlist:${pObj.id}`,
            is_playlist: true,
            is_collection: true
        };

        this.playlist = pObj.items.map((item, idx) => {
            let itemPath = item.path || item.filepath || item.rel_path || "";
            if (!itemPath && (item.thumbnail_url || item.cover_url)) {
                const targetUrl = item.thumbnail_url || item.cover_url || "";
                if (targetUrl.includes("path=")) {
                    try {
                        const m = targetUrl.match(/[?&]path=([^&]+)/);
                        if (m && m[1]) itemPath = decodeURIComponent(m[1]);
                    } catch (e) {}
                }
            }
            return {
                id: item.id,
                type: item.type || "audio",
                title: item.title,
                artist: item.artist,
                album: item.album_title || item.album || "",
                duration: item.duration_str || (item.duration_seconds ? this.formatTime(item.duration_seconds) : "--:--"),
                duration_seconds: item.duration_seconds || 0,
                path: itemPath,
                filepath: item.filepath || itemPath,
                rel_path: item.rel_path || itemPath,
                stream_url: item.type === "video" ? `/api/videos/stream?path=${encodeURIComponent(itemPath)}` : `/api/audio/stream-local?path=${encodeURIComponent(itemPath)}`,
                cover_url: item.cover_url || item.thumbnail_url || "/static/placeholder-cover.svg",
                thumbnail_url: item.thumbnail_url || item.cover_url || "/static/placeholder-cover.svg",
                track_number: idx + 1,
                format: item.type === "video" ? "MP4" : "M4A"
            };
        });

        this.playbackContext = {
            album: this.currentAlbum,
            playlist: this.playlist.slice(),
            currentIndex: startIndex
        };
        this.activeAlbumPath = this.currentAlbum.path;
        this.activePlaylist = this.playlist.slice();

        if (shuffle) {
            this.isShuffle = true;
            this.updateShuffleUI();
            const rnd = Math.floor(Math.random() * this.playlist.length);
            startIndex = rnd;
        }

        if ((isWorkshopDrawerOpen || !isPlayerModeActive) && typeof enterPlayerMode === "function") {
            this.previousModeWasWorkshop = true;
            enterPlayerMode();
        } else if (isWorkshopDrawerOpen) {
            this.previousModeWasWorkshop = true;
            closeWorkshopDrawer();
        }
        this.renderPlayerTab();
        // Lancer la lecture sur place dans la playlist
        this.playTrackAtIndex(startIndex);
        this.switchToNowPlayingIfNotInAllView();
        setTimeout(() => this.scrollToActiveTrack(true), 80);
        showToast(`Lecture de la playlist « ${pObj.name} » démarrée !`, "success");
    },

    syncActiveUserPlaylist(updatedPlaylist) {
        if (!updatedPlaylist || !updatedPlaylist.id) return;
        const targetPath = (updatedPlaylist.id === "system:all-collection" || (typeof updatedPlaylist.id === "string" && updatedPlaylist.id.startsWith("system:")))
            ? updatedPlaylist.id
            : `playlist:${updatedPlaylist.id}`;

        const isCurrentActive = Boolean(
            this.isUserPlaylistActive &&
            this.currentAlbum &&
            (this.currentAlbum.path === targetPath || this.activeAlbumPath === targetPath)
        );

        if (!isCurrentActive) return;

        const currentTrack = (this.playlist && this.playlist.length > 0 && this.currentIndex >= 0 && this.currentIndex < this.playlist.length)
            ? this.playlist[this.currentIndex]
            : null;

        const rawItems = Array.isArray(updatedPlaylist.items) ? updatedPlaylist.items : [];
        const newTracks = rawItems.map((item, idx) => {
            let itemPath = item.path || item.filepath || item.rel_path || "";
            if (!itemPath && (item.thumbnail_url || item.cover_url)) {
                const targetUrl = item.thumbnail_url || item.cover_url || "";
                if (targetUrl.includes("path=")) {
                    try {
                        const m = targetUrl.match(/[?&]path=([^&]+)/);
                        if (m && m[1]) itemPath = decodeURIComponent(m[1]);
                    } catch (e) {}
                }
            }
            return {
                id: item.id,
                type: item.type || "audio",
                title: item.title,
                artist: item.artist,
                album: item.album_title || item.album || "",
                duration: item.duration_str || (item.duration_seconds ? this.formatTime(item.duration_seconds) : "--:--"),
                duration_seconds: item.duration_seconds || 0,
                path: itemPath,
                filepath: item.filepath || itemPath,
                rel_path: item.rel_path || itemPath,
                stream_url: item.type === "video" ? `/api/videos/stream?path=${encodeURIComponent(itemPath)}` : `/api/audio/stream-local?path=${encodeURIComponent(itemPath)}`,
                cover_url: item.cover_url || item.thumbnail_url || "/static/placeholder-cover.svg",
                thumbnail_url: item.thumbnail_url || item.cover_url || "/static/placeholder-cover.svg",
                track_number: idx + 1,
                format: item.type === "video" ? "MP4" : "M4A"
            };
        });

        if (this.currentAlbum) {
            this.currentAlbum.title = updatedPlaylist.name || this.currentAlbum.title;
            const newCover = updatedPlaylist.cover_url || (rawItems.length > 0 && (rawItems[0].thumbnail_url || rawItems[0].cover_url));
            if (newCover) {
                this.currentAlbum.cover_url = newCover;
            }
        }

        if (newTracks.length === 0) {
            this.playlist = [];
            this.activePlaylist = [];
            if (this.playbackContext) {
                this.playbackContext.playlist = [];
                this.playbackContext.currentIndex = 0;
            }
            this.currentIndex = 0;
            this.pause();
            this.renderPlayerTab();
            if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
                this.renderQueueDrawer();
            }
            this.updatePlayStateUI();
            return;
        }

        let newIndex = -1;
        if (currentTrack) {
            if (currentTrack.id) {
                newIndex = newTracks.findIndex(t => t.id === currentTrack.id);
            }
            if (newIndex === -1 && currentTrack.path) {
                newIndex = newTracks.findIndex(t => t.path === currentTrack.path);
            }
        }

        if (newIndex !== -1) {
            this.playlist = newTracks;
            this.activePlaylist = newTracks.slice();
            this.currentIndex = newIndex;
            if (this.playbackContext) {
                this.playbackContext.playlist = newTracks.slice();
                this.playbackContext.currentIndex = newIndex;
            }
        } else {
            const nextIndex = Math.min(Math.max(0, this.currentIndex), newTracks.length - 1);
            this.playlist = newTracks;
            this.activePlaylist = newTracks.slice();
            this.currentIndex = nextIndex;
            if (this.playbackContext) {
                this.playbackContext.playlist = newTracks.slice();
                this.playbackContext.currentIndex = nextIndex;
            }
            if (this.isPlaying) {
                this.playTrackAtIndex(nextIndex);
            }
        }

        this.renderPlayerTab();
        if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
            this.renderQueueDrawer();
        }
        this.updatePlayStateUI();
    },

    handlePlaylistDeleted(playlistId) {
        if (!playlistId) return;
        const targetPath = (playlistId === "system:all-collection" || (typeof playlistId === "string" && playlistId.startsWith("system:")))
            ? playlistId
            : `playlist:${playlistId}`;

        if (this.isUserPlaylistActive && this.currentAlbum && (this.currentAlbum.path === targetPath || this.activeAlbumPath === targetPath)) {
            this.pause();
            this.isUserPlaylistActive = false;
            this.playlist = [];
            this.activePlaylist = [];
            this.playbackContext = null;
            this.renderPlayerTab();
            if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
                this.renderQueueDrawer();
            }
            this.updatePlayStateUI();
        }
    }
});
