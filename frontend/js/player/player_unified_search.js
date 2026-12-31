// =========================================================
// SoundStash - Player / Recherche Globale Unifiée (Multi-onglets)
// Pastilles de résultats, Top Match, pistes/albums/vidéos & événements
// =========================================================

Object.assign(window.AudioPlayer, {
    // =========================================================
    // RECHERCHE GLOBALE UNIFIÉE (OPTION A)
    // =========================================================

    // ── MOTEUR DE RECHERCHE GLOBALE MULTI-ONGLETS AVEC PASTILLES DE RÉSULTAT ──
    globalSearchQuery: "",
    _unifiedSearchSeq: 0,

    _normalizeSearchText(str) {
        if (str === null || str === undefined) return "";
        try {
            return String(str).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
        } catch (_) {
            return String(str).toLowerCase().trim();
        }
    },

    highlightMatch(text, query) {
        if (!text || !query) return escapeHtml(text || "");
        const s = String(text);
        const normQ = this._normalizeSearchText(query);
        if (!normQ) return escapeHtml(s);

        // Recherche insensible aux accents et 100 % sûre vis-à-vis des métacaractères Regex ([ ( * ? \)
        const lowerS = s.toLowerCase();
        const directIdx = lowerS.indexOf(String(query).toLowerCase().trim());
        if (directIdx !== -1) {
            const qLen = String(query).trim().length;
            return escapeHtml(s.substring(0, directIdx)) +
                `<mark class="search-highlight">${escapeHtml(s.substring(directIdx, directIdx + qLen))}</mark>` +
                escapeHtml(s.substring(directIdx + qLen));
        }

        // Correspondance avec normalisation NFD en mappant chaque caractère normalisé vers son index source
        let normS = "";
        const indexMap = [];
        for (let i = 0; i < s.length; i++) {
            const stripped = s[i].normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
            for (let j = 0; j < stripped.length; j++) {
                normS += stripped[j];
                indexMap.push(i);
            }
        }
        const matchIdx = normS.indexOf(normQ);
        if (matchIdx === -1) return escapeHtml(s);
        const startOrig = indexMap[matchIdx];
        const endOrig = indexMap[matchIdx + normQ.length - 1] + 1;
        return escapeHtml(s.substring(0, startOrig)) +
            `<mark class="search-highlight">${escapeHtml(s.substring(startOrig, endOrig))}</mark>` +
            escapeHtml(s.substring(endOrig));
    },

    setGlobalSearch(rawQuery, sourceInput = null) {
        this._unifiedSearchSeq = (this._unifiedSearchSeq || 0) + 1;
        const q = (rawQuery || "").trim();
        this.globalSearchQuery = q;

        const pInp = document.getElementById("player-search-input");
        const rInp = document.getElementById("radios-search-input");
        const pClr = document.getElementById("player-search-clear-btn");
        const rClr = document.getElementById("radios-search-clear-btn");

        if (pInp && pInp !== sourceInput && pInp.value !== (rawQuery || "")) pInp.value = rawQuery || "";
        if (rInp && rInp !== sourceInput && rInp.value !== (rawQuery || "")) rInp.value = rawQuery || "";
        if (pClr) pClr.style.display = q ? "block" : "none";
        if (rClr) rClr.style.display = q ? "flex" : "none";

        this.searchFilter = q;
        this.videosSearchFilter = q;
        this.concertsSearchFilter = q;
        this.spectaclesSearchFilter = q;
        this.allSearchQuery = q;
        if (window.UserPlaylists) window.UserPlaylists.searchFilter = q;
        if (window.RadioManager) window.RadioManager.state.searchQuery = q;

        this.updateSearchTabBadges(q);
        this.applySearchToCurrentView(q, sourceInput);
    },

    clearGlobalSearch() {
        clearTimeout(this._unifiedSearchDebounceTimer);
        this._unifiedSearchDebounceTimer = null;
        this._unifiedSearchSeq = (this._unifiedSearchSeq || 0) + 1;
        this.globalSearchQuery = "";
        this.searchFilter = "";
        this.videosSearchFilter = "";
        this.concertsSearchFilter = "";
        this.spectaclesSearchFilter = "";
        this.allSearchQuery = "";
        if (window.UserPlaylists) window.UserPlaylists.searchFilter = "";
        if (window.RadioManager) {
            window.RadioManager.state.searchQuery = "";
            window.RadioManager.handleSearch("");
        }

        const pInp = document.getElementById("player-search-input");
        const rInp = document.getElementById("radios-search-input");
        const pClr = document.getElementById("player-search-clear-btn");
        const rClr = document.getElementById("radios-search-clear-btn");

        if (pInp) pInp.value = "";
        if (rInp) rInp.value = "";
        if (pClr) pClr.style.display = "none";
        if (rClr) rClr.style.display = "none";

        this.updateSearchTabBadges("");
        this.renderCurrentView();
    },

    updateSearchTabBadges(query) {
        const q = this._normalizeSearchText(query);
        const badges = {
            all: document.getElementById("player-all-count-badge"),
            albums: document.getElementById("player-albums-count-badge"),
            artists: document.getElementById("player-artists-count-badge"),
            genres: document.getElementById("player-genres-count-badge"),
            videos: document.getElementById("player-videos-count-badge"),
            concerts: document.getElementById("player-concerts-count-badge"),
            spectacles: document.getElementById("player-spectacles-count-badge"),
            playlists: document.getElementById("player-playlists-count-badge")
        };

        // L'onglet Radios du haut ne porte pas de pastille de recherche (réservée aux pilules de pays/favoris)
        const radiosBadge = document.getElementById("player-radios-count-badge");
        if (radiosBadge) radiosBadge.style.display = "none";

        if (!q) {
            Object.keys(badges).forEach(k => {
                const b = badges[k];
                if (!b) return;
                b.style.display = "none";
                b.className = "badge badge-sm badge-tab-count";
            });
            if (window.RadioManager && typeof window.RadioManager.updateFilterPillBadges === "function") {
                window.RadioManager.updateFilterPillBadges("");
            }
            return;
        }

        // Compter les albums
        const catAlbums = (this.allCatalog && Array.isArray(this.allCatalog.albums)) ? this.allCatalog.albums : (this.libraryAlbums || []);
        let albumsCount = 0;
        for (const a of catAlbums) {
            if (this._normalizeSearchText(a.title).includes(q) || this._normalizeSearchText(a.artist).includes(q) || this._normalizeSearchText(a.genre).includes(q)) {
                albumsCount++;
            }
        }

        // Compter les artistes uniques
        const artSet = new Set();
        for (const a of catAlbums) {
            const art = (a.artist || "").trim();
            if (art && this._normalizeSearchText(art).includes(q)) artSet.add(this._normalizeSearchText(art));
        }
        const artistsCount = artSet.size;

        // Compter les genres uniques
        const genSet = new Set();
        for (const a of catAlbums) {
            const gen = (a.genre || "").trim();
            if (gen && this._normalizeSearchText(gen).includes(q)) genSet.add(this._normalizeSearchText(gen));
        }
        const genresCount = genSet.size;

        // Compter clips, concerts et spectacles
        let videosCount = 0;
        let concertsCount = 0;
        let spectaclesCount = 0;
        const vids = this.videosCatalog || [];
        for (const v of vids) {
            const m = this._normalizeSearchText(v.title).includes(q) || this._normalizeSearchText(v.artist).includes(q) || this._normalizeSearchText(v.filename).includes(q);
            if (m) {
                if (v.video_type === "spectacle" || v.is_spectacle) spectaclesCount++;
                else if (v.video_type === "concert" || v.is_concert) concertsCount++;
                else videosCount++;
            }
        }

        // Compter playlists
        let playlistsCount = 0;
        const pls = (window.UserPlaylists && Array.isArray(window.UserPlaylists.playlists)) ? window.UserPlaylists.playlists : [];
        for (const p of pls) {
            if (this._normalizeSearchText(p.name).includes(q)) playlistsCount++;
        }

        // Synchroniser également les pilules de sous-filtres des radios (Favoris, Top, Pays...)
        if (window.RadioManager && typeof window.RadioManager.updateFilterPillBadges === "function") {
            window.RadioManager.updateFilterPillBadges(q);
        }

        const allCount = albumsCount + artistsCount + genresCount + videosCount + concertsCount + spectaclesCount + playlistsCount;

        const counts = {
            all: allCount,
            albums: albumsCount,
            artists: artistsCount,
            genres: genresCount,
            videos: videosCount,
            concerts: concertsCount,
            spectacles: spectaclesCount,
            playlists: playlistsCount
        };

        Object.keys(badges).forEach(k => {
            const b = badges[k];
            if (!b) return;
            const cnt = counts[k] || 0;
            b.textContent = cnt;
            b.style.display = "inline-flex";
            b.className = `badge badge-sm badge-tab-count ${cnt > 0 ? "count-positive" : "count-zero"}`;
        });
    },

    applySearchToCurrentView(q, sourceInput = null) {
        if (this.currentView === "albums") {
            this.renderAlbumsGrid();
        } else if (this.currentView === "artists") {
            this.renderArtistsGrid();
        } else if (this.currentView === "genres") {
            this.renderGenresGrid();
        } else if (this.currentView === "videos") {
            this.renderVideosGrid();
        } else if (this.currentView === "concerts") {
            this.renderConcertsGrid();
        } else if (this.currentView === "spectacles") {
            this.renderSpectaclesGrid();
        } else if (this.currentView === "playlists") {
            if (window.UserPlaylists) window.UserPlaylists.renderGrid();
        } else if (this.currentView === "radios") {
            const rInp = document.getElementById("radios-search-input");
            if (window.RadioManager && (!sourceInput || sourceInput !== rInp)) {
                window.RadioManager.handleSearch(q);
            }
        } else if (this.currentView === "all") {
            this.renderAllView(true);
        } else if (this.currentView === "search") {
            this.performUnifiedSearch(q);
        }
    },

    onSearchInputChanged(rawQuery) {
        const q = (rawQuery || "").trim();
        if (!q) {
            if (this.currentView === "search") {
                this.clearUnifiedSearch(true);
            }
            return;
        }

        this.unifiedSearchQuery = q;

        // Si on n'est pas encore sur la vue recherche, mémoriser la vue d'origine et basculer
        if (this.currentView !== "search") {
            this.preSearchView = (this.currentView && this.currentView !== "now-playing") ? this.currentView : "albums";
            this.savedScrollPositions = this.savedScrollPositions || {};
            this.savedScrollPositions[this.preSearchView] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
            this.setView("search");

            const searchInput = document.getElementById("player-search-input");
            if (searchInput && searchInput.value !== rawQuery) {
                searchInput.value = rawQuery;
            }
        }

        this.performUnifiedSearch(q);
    },

    clearUnifiedSearch(restoreView = true) {
        clearTimeout(this._unifiedSearchDebounceTimer);
        this._unifiedSearchDebounceTimer = null;
        this._unifiedSearchSeq = (this._unifiedSearchSeq || 0) + 1;
        this.unifiedSearchQuery = "";
        this.unifiedSearchResults = null;
        this.activeUnifiedSearchChip = "all";

        const searchInput = document.getElementById("player-search-input");
        const searchClearBtn = document.getElementById("player-search-clear-btn");
        if (searchInput) searchInput.value = "";
        if (searchClearBtn) searchClearBtn.style.display = "none";

        const searchContainer = document.getElementById("unified-search-view");
        if (searchContainer) searchContainer.innerHTML = "";

        if (restoreView) {
            const target = (this.preSearchView && this.preSearchView !== "search" && this.preSearchView !== "now-playing")
                ? this.preSearchView
                : "albums";
            this.setView(target);
            const savedY = (this.savedScrollPositions && typeof this.savedScrollPositions[target] === "number")
                ? this.savedScrollPositions[target]
                : 0;
            this.restoreScrollPosition(savedY);
        }
    },

    performUnifiedSearch(query, expectedSeq = null) {
        if (expectedSeq !== null && expectedSeq !== this._unifiedSearchSeq) {
            return;
        }
        const reqSeq = (expectedSeq !== null) ? expectedSeq : ++this._unifiedSearchSeq;
        this.unifiedSearchQuery = query || "";
        const q = this._normalizeSearchText(query);
        if (!q) {
            this.unifiedSearchResults = null;
            this.renderUnifiedSearch();
            return;
        }

        const results = {
            query: query,
            tracks: [],
            albums: [],
            videos: [],
            artists: [],
            genres: [],
            playlists: [],
            topMatch: null
        };

        // 1. Titres et Albums depuis allCatalog ou libraryAlbums
        const catAlbums = (this.allCatalog && Array.isArray(this.allCatalog.albums))
            ? this.allCatalog.albums
            : (this.libraryAlbums || []);

        const matchedAlbums = [];
        const matchedTracks = [];
        const seenAlbumPaths = new Set();

        for (const alb of catAlbums) {
            const albTitle = this._normalizeSearchText(alb.title);
            const albArtist = this._normalizeSearchText(alb.artist);
            const albGenre = this._normalizeSearchText(alb.genre);
            const albPath = alb.path || "";

            const albMatch = albTitle.includes(q) || albArtist.includes(q) || albGenre.includes(q);
            if (albMatch && !seenAlbumPaths.has(albPath)) {
                seenAlbumPaths.add(albPath);
                let score = 0;
                if (albTitle === q) score += 100;
                else if (albTitle.startsWith(q)) score += 60;
                else if (albTitle.includes(q)) score += 30;
                if (albArtist === q) score += 50;
                else if (albArtist.startsWith(q)) score += 30;
                matchedAlbums.push({ album: alb, score });
            }

            // Recherche des morceaux : ne retenir STRICTEMENT que les pistes dont le TITRE correspond à la recherche
            const tracks = alb.tracks || [];
            for (let i = 0; i < tracks.length; i++) {
                const trk = tracks[i];
                const trkTitle = this._normalizeSearchText(trk.title || trk.filename);

                if (trkTitle.includes(q)) {
                    let score = 0;
                    if (trkTitle === q) score += 120;
                    else if (trkTitle.startsWith(q)) score += 80;
                    else score += 40;

                    matchedTracks.push({
                        track: trk,
                        album: alb,
                        trackIndex: i,
                        score
                    });
                }
            }
        }

        matchedAlbums.sort((a, b) => b.score - a.score);
        matchedTracks.sort((a, b) => b.score - a.score);

        results.albums = matchedAlbums.map(m => m.album);
        results.tracks = matchedTracks;

        // 2. Clips & Concerts depuis videosCatalog
        const allVids = this.videosCatalog || [];
        const matchedVids = [];
        for (const v of allVids) {
            const vTitle = this._normalizeSearchText(v.title);
            const vArtist = this._normalizeSearchText(v.artist);
            const vFile = this._normalizeSearchText(v.filename);
            if (vTitle.includes(q) || vArtist.includes(q) || vFile.includes(q)) {
                let score = 0;
                if (vTitle === q) score += 110;
                else if (vTitle.startsWith(q)) score += 70;
                else score += 30;
                if (vArtist === q) score += 40;
                matchedVids.push({ video: v, score });
            }
        }
        matchedVids.sort((a, b) => b.score - a.score);
        results.videos = matchedVids.map(m => m.video);

        // 3. Artistes uniques
        const artistMap = new Map();
        for (const alb of (this.libraryAlbums || [])) {
            const artName = (alb.artist || "").trim();
            if (!artName || this.isUnknownArtist(artName)) continue;
            const norm = this._normalizeSearchText(artName);
            if (!artistMap.has(norm)) {
                artistMap.set(norm, { name: artName, albumCount: 0, coverUrl: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}` });
            }
            artistMap.get(norm).albumCount++;
        }
        for (const v of (this.videosCatalog || [])) {
            const artName = (v.artist || "").trim();
            if (!artName || this.isUnknownArtist(artName)) continue;
            const norm = this._normalizeSearchText(artName);
            if (!artistMap.has(norm)) {
                artistMap.set(norm, { name: artName, albumCount: 0, coverUrl: `/api/videos/thumbnail?path=${encodeURIComponent(v.rel_path || v.path)}` });
            }
        }
        const matchedArtists = [];
        for (const [norm, data] of artistMap.entries()) {
            if (norm.includes(q)) {
                let score = 0;
                if (norm === q) score += 150;
                else if (norm.startsWith(q)) score += 90;
                else score += 40;
                matchedArtists.push({ ...data, score });
            }
        }
        matchedArtists.sort((a, b) => b.score - a.score || b.albumCount - a.albumCount);
        results.artists = matchedArtists;

        // 4. Genres uniques
        const genreMap = new Map();
        for (const alb of (this.libraryAlbums || [])) {
            const gName = (alb.genre || "").trim();
            if (!gName) continue;
            const norm = this._normalizeSearchText(gName);
            if (!genreMap.has(norm)) {
                genreMap.set(norm, { name: gName, count: 0 });
            }
            genreMap.get(norm).count++;
        }
        const matchedGenres = [];
        for (const [norm, data] of genreMap.entries()) {
            if (norm.includes(q)) {
                let score = (norm === q) ? 100 : (norm.startsWith(q) ? 60 : 30);
                matchedGenres.push({ ...data, score });
            }
        }
        matchedGenres.sort((a, b) => b.score - a.score || b.count - a.count);
        results.genres = matchedGenres;

        // 5. Playlists utilisateur
        const userPlaylists = (window.UserPlaylists && Array.isArray(window.UserPlaylists.playlists))
            ? window.UserPlaylists.playlists
            : [];
        const matchedPlaylists = [];
        for (const pl of userPlaylists) {
            const plName = this._normalizeSearchText(pl.name);
            if (plName.includes(q)) {
                let score = (plName === q) ? 100 : (plName.startsWith(q) ? 60 : 30);
                matchedPlaylists.push({ ...pl, score });
            }
        }
        matchedPlaylists.sort((a, b) => b.score - a.score);
        results.playlists = matchedPlaylists;

        if (reqSeq !== this._unifiedSearchSeq) {
            return;
        }

        // 6. Détermination du Top Match (Meilleur résultat absolu)
        let bestCandidate = null;
        let highestScore = 0;

        if (matchedArtists.length > 0 && matchedArtists[0].score >= 80) {
            bestCandidate = { type: "artist", data: matchedArtists[0], score: matchedArtists[0].score };
            highestScore = matchedArtists[0].score;
        }
        if (matchedAlbums.length > 0 && matchedAlbums[0].score > highestScore) {
            bestCandidate = { type: "album", data: matchedAlbums[0].album, score: matchedAlbums[0].score };
            highestScore = matchedAlbums[0].score;
        }
        if (matchedTracks.length > 0 && matchedTracks[0].score > highestScore) {
            bestCandidate = { type: "track", data: matchedTracks[0], score: matchedTracks[0].score };
            highestScore = matchedTracks[0].score;
        }
        if (matchedVids.length > 0 && matchedVids[0].score > highestScore) {
            bestCandidate = { type: "video", data: matchedVids[0].video, score: matchedVids[0].score };
            highestScore = matchedVids[0].score;
        }

        results.topMatch = bestCandidate;
        this.unifiedSearchResults = results;
        this.renderUnifiedSearch();
    },

    renderUnifiedSearch() {
        const container = document.getElementById("unified-search-view");
        if (!container) return;

        this.bindUnifiedSearchEvents(container);

        const results = this.unifiedSearchResults;
        const query = this.unifiedSearchQuery || "";

        if (!query.trim() || !results) {
            container.innerHTML = `
                <div class="search-empty-state">
                    <div class="search-empty-icon ui-icon">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("search", 38) : ""}</div>
                    <div class="search-empty-title">Recherche unifiée dans votre collection</div>
                    <div class="search-empty-hint">Tapez un titre, artiste, album, clip ou genre musical pour afficher instantanément tous les résultats.</div>
                </div>
            `;
            return;
        }

        const totalCount = results.tracks.length + results.albums.length + results.videos.length + results.artists.length + results.genres.length + results.playlists.length;
        const countIndicator = document.getElementById("player-count-indicator");
        if (countIndicator) {
            countIndicator.textContent = `${totalCount} résultat${totalCount > 1 ? "s" : ""}`;
        }
        if (totalCount === 0) {
            container.innerHTML = `
                <div class="unified-search-nav-row">
                    <button type="button" class="btn btn-secondary player-context-back-btn" id="btn-unified-search-back">
                        <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
                        <span>← Revenir</span>
                    </button>
                    <span class="search-results-summary-count">0 résultat pour « ${escapeHtml(query)} »</span>
                </div>
                <div class="search-empty-state">
                    <div class="search-empty-icon ui-icon">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("folder", 38) : ""}</div>
                    <div class="search-empty-title">Aucun résultat trouvé</div>
                    <div class="search-empty-hint">Aucun élément ne correspond à « <strong>${escapeHtml(query)}</strong> ». Vérifiez l'orthographe ou essayez un mot-clé plus court.</div>
                </div>
            `;
            return;
        }

        const activeChip = this.activeUnifiedSearchChip || "all";

        // Navigation & Barre de filtres (Pills)
        const pillsHtml = `
            <div class="unified-search-nav-row">
                <button type="button" class="btn btn-secondary player-context-back-btn" id="btn-unified-search-back" title="Fermer la recherche et revenir à la vue précédente (Échap)">
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
                    <span>← Revenir</span>
                </button>
                <div class="search-pills-bar">
                    <button type="button" class="search-pill ${activeChip === "all" ? "active" : ""}" data-chip="all">
                        Tout <span class="search-pill-count">${totalCount}</span>
                    </button>
                    <button type="button" class="search-pill ${activeChip === "tracks" ? "active" : ""}" data-chip="tracks" ${results.tracks.length === 0 ? "style='display:none;'" : ""}>
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("music", 14) : ""} Titres <span class="search-pill-count">${results.tracks.length}</span>
                    </button>
                    <button type="button" class="search-pill ${activeChip === "albums" ? "active" : ""}" data-chip="albums" ${results.albums.length === 0 ? "style='display:none;'" : ""}>
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("albums", 14) : ""} Albums <span class="search-pill-count">${results.albums.length}</span>
                    </button>
                    <button type="button" class="search-pill ${activeChip === "videos" ? "active" : ""}" data-chip="videos" ${results.videos.length === 0 ? "style='display:none;'" : ""}>
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clips", 14) : ""} Clips & Concerts <span class="search-pill-count">${results.videos.length}</span>
                    </button>
                    <button type="button" class="search-pill ${activeChip === "artists" ? "active" : ""}" data-chip="artists" ${results.artists.length === 0 ? "style='display:none;'" : ""}>
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("artists", 14) : ""} Artistes <span class="search-pill-count">${results.artists.length}</span>
                    </button>
                    <button type="button" class="search-pill ${activeChip === "genres" ? "active" : ""}" data-chip="genres" ${results.genres.length === 0 ? "style='display:none;'" : ""}>
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 14) : ""} Genres <span class="search-pill-count">${results.genres.length}</span>
                    </button>
                    <button type="button" class="search-pill ${activeChip === "playlists" ? "active" : ""}" data-chip="playlists" ${results.playlists.length === 0 ? "style='display:none;'" : ""}>
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("playlists", 14) : ""} Playlists <span class="search-pill-count">${results.playlists.length}</span>
                    </button>
                </div>
            </div>
        `;

        // Section Top Match (affiché si mode "all" et topMatch présent)
        let topMatchHtml = "";
        if (activeChip === "all" && results.topMatch) {
            topMatchHtml = this._buildTopMatchCardHtml(results.topMatch, query);
        }

        // Section Titres
        let tracksHtml = "";
        if ((activeChip === "all" || activeChip === "tracks") && results.tracks.length > 0) {
            const limit = (activeChip === "all") ? 8 : results.tracks.length;
            const slice = results.tracks.slice(0, limit);
            const trkRows = slice.map((m, idx) => this._buildSearchTrackRowHtml(m, idx, query)).join("");
            tracksHtml = `
                <div class="search-section">
                    <div class="search-section-header">
                        <div class="search-section-title">
                            ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("music", 14) : ""} Titres
                            <span class="search-section-badge">${results.tracks.length}</span>
                        </div>
                        ${(activeChip === "all" && results.tracks.length > limit) ? `
                            <button type="button" class="search-section-see-all" data-chip="tracks">Voir tous les titres (${results.tracks.length}) →</button>
                        ` : ""}
                    </div>
                    <div class="search-tracks-list">
                        ${trkRows}
                    </div>
                </div>
            `;
        }

        // Section Albums
        let albumsHtml = "";
        if ((activeChip === "all" || activeChip === "albums") && results.albums.length > 0) {
            const limit = (activeChip === "all") ? 6 : results.albums.length;
            const slice = results.albums.slice(0, limit);
            const albCards = slice.map(a => this._buildSearchAlbumCardHtml(a, query)).join("");
            albumsHtml = `
                <div class="search-section">
                    <div class="search-section-header">
                        <div class="search-section-title">
                            ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("albums", 14) : ""} Albums
                            <span class="search-section-badge">${results.albums.length}</span>
                        </div>
                        ${(activeChip === "all" && results.albums.length > limit) ? `
                            <button type="button" class="search-section-see-all" data-chip="albums">Voir tous les albums (${results.albums.length}) →</button>
                        ` : ""}
                    </div>
                    <div class="search-albums-grid">
                        ${albCards}
                    </div>
                </div>
            `;
        }

        // Section Vidéos & Concerts
        let videosHtml = "";
        if ((activeChip === "all" || activeChip === "videos") && results.videos.length > 0) {
            const limit = (activeChip === "all") ? 4 : results.videos.length;
            const slice = results.videos.slice(0, limit);
            const vidCards = slice.map(v => this._buildSearchVideoCardHtml(v, query)).join("");
            videosHtml = `
                <div class="search-section">
                    <div class="search-section-header">
                        <div class="search-section-title">
                            ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clips", 14) : ""} Clips & Concerts
                            <span class="search-section-badge">${results.videos.length}</span>
                        </div>
                        ${(activeChip === "all" && results.videos.length > limit) ? `
                            <button type="button" class="search-section-see-all" data-chip="videos">Voir tous les clips & concerts (${results.videos.length}) →</button>
                        ` : ""}
                    </div>
                    <div class="search-videos-grid">
                        ${vidCards}
                    </div>
                </div>
            `;
        }

        // Section Artistes
        let artistsHtml = "";
        if ((activeChip === "all" || activeChip === "artists") && results.artists.length > 0) {
            const limit = (activeChip === "all") ? 6 : results.artists.length;
            const slice = results.artists.slice(0, limit);
            const artCards = slice.map(art => `
                <div class="player-artist-card" data-action="open-artist" data-artist="${escapeHtml(art.name)}" style="cursor: pointer;">
                    <div class="player-artist-avatar" style="background-image: url('${art.coverUrl}'); background-size: cover; background-position: center;"></div>
                    <div class="player-artist-info">
                        <div class="player-artist-name">${this.highlightMatch(art.name, query)}</div>
                        <div class="player-artist-count">${art.albumCount} album${art.albumCount > 1 ? "s" : ""}</div>
                    </div>
                </div>
            `).join("");
            artistsHtml = `
                <div class="search-section">
                    <div class="search-section-header">
                        <div class="search-section-title">
                            ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("artists", 14) : ""} Artistes
                            <span class="search-section-badge">${results.artists.length}</span>
                        </div>
                        ${(activeChip === "all" && results.artists.length > limit) ? `
                            <button type="button" class="search-section-see-all" data-chip="artists">Voir tous les artistes (${results.artists.length}) →</button>
                        ` : ""}
                    </div>
                    <div class="search-artists-grid">
                        ${artCards}
                    </div>
                </div>
            `;
        }

        // Section Genres
        let genresHtml = "";
        if ((activeChip === "all" || activeChip === "genres") && results.genres.length > 0) {
            const chips = results.genres.map(g => `
                <button type="button" class="search-genre-chip" data-action="open-genre" data-genre="${escapeHtml(g.name)}">
                    <span class="ui-icon">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 14) : ""}</span>
                    <span>${this.highlightMatch(g.name, query)}</span>
                    <span style="font-size: 0.75rem; opacity: 0.65; margin-left: 2px;">(${g.count})</span>
                </button>
            `).join("");
            genresHtml = `
                <div class="search-section">
                    <div class="search-section-header">
                        <div class="search-section-title">
                            ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 14) : ""} Genres
                            <span class="search-section-badge">${results.genres.length}</span>
                        </div>
                    </div>
                    <div class="search-genres-cloud">
                        ${chips}
                    </div>
                </div>
            `;
        }

        // Section Playlists
        let playlistsHtml = "";
        if ((activeChip === "all" || activeChip === "playlists") && results.playlists.length > 0) {
            const plCards = results.playlists.map(pl => `
                <div class="playlist-card" data-action="open-playlist" data-playlist-id="${escapeHtml(pl.id)}" style="cursor: pointer;">
                    <div class="playlist-card-inner">
                        <div class="playlist-card-title">${this.highlightMatch(pl.name, query)}</div>
                        <div class="playlist-card-count text-muted">${(pl.tracks && pl.tracks.length) || 0} pistes</div>
                    </div>
                </div>
            `).join("");
            playlistsHtml = `
                <div class="search-section">
                    <div class="search-section-header">
                        <div class="search-section-title">
                            ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("playlists", 14) : ""} Playlists
                            <span class="search-section-badge">${results.playlists.length}</span>
                        </div>
                    </div>
                    <div class="search-playlists-grid">
                        ${plCards}
                    </div>
                </div>
            `;
        }

        container.innerHTML = `
            ${pillsHtml}
            ${topMatchHtml}
            ${tracksHtml}
            ${albumsHtml}
            ${videosHtml}
            ${artistsHtml}
            ${genresHtml}
            ${playlistsHtml}
        `;

        this.bindUnifiedSearchEvents(container);
    },

    _buildTopMatchCardHtml(topMatch, query) {
        if (!topMatch) return "";
        const { type, data } = topMatch;
        let thumbUrl = "/static/placeholder-cover.svg";
        let title = "";
        let subtitle = "";
        let badge = "MEILLEUR RÉSULTAT";
        let cardAction = "";
        let playAction = "";

        if (type === "artist") {
            badge = "ARTISTE";
            title = data.name;
            subtitle = `${data.albumCount} album${data.albumCount > 1 ? "s" : ""} dans votre discographie`;
            thumbUrl = data.coverUrl || thumbUrl;
            cardAction = `data-action="open-artist" data-artist="${escapeHtml(data.name)}"`;
            playAction = `data-action="play-artist" data-artist="${escapeHtml(data.name)}"`;
        } else if (type === "album") {
            badge = "ALBUM";
            title = data.title || "Album";
            subtitle = data.artist || "Artiste inconnu";
            thumbUrl = data.cover_url || `/api/audio/cover?path=${encodeURIComponent(data.path)}`;
            cardAction = `data-action="open-album" data-path="${escapeHtml(data.path)}"`;
            playAction = `data-action="play-album" data-path="${escapeHtml(data.path)}"`;
        } else if (type === "track") {
            const trk = data.track;
            const alb = data.album;
            badge = "TITRE";
            title = trk.title || trk.filename || "Piste";
            subtitle = `${trk.artist || alb.artist || "Artiste"} • ${alb.title || "Album"}`;
            thumbUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`;
            cardAction = `data-action="play-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${data.trackIndex}"`;
            playAction = `data-action="play-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${data.trackIndex}"`;
        } else if (type === "video") {
            badge = data.is_concert ? "CONCERT" : "CLIP VIDÉO";
            title = data.title;
            subtitle = data.artist || "Artiste";
            thumbUrl = `/api/videos/thumbnail?path=${encodeURIComponent(data.rel_path || data.path)}`;
            cardAction = `data-action="play-video" data-video-path="${escapeHtml(data.rel_path || data.path)}"`;
            playAction = `data-action="play-video" data-video-path="${escapeHtml(data.rel_path || data.path)}"`;
        }

        return `
            <div class="search-top-match-card" ${cardAction} style="cursor: pointer;">
                <img class="search-top-match-thumb" src="${thumbUrl}" alt="Cover" onerror="this.src='/static/placeholder-cover.svg';">
                <div class="search-top-match-info">
                    <span class="search-top-match-badge">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("star", 12) : ""} ${badge}</span>
                    <div class="search-top-match-title">${this.highlightMatch(title, query)}</div>
                    <div class="search-top-match-subtitle">${escapeHtml(subtitle)}</div>
                </div>
                <button type="button" class="search-top-match-play-btn" ${playAction} title="Lire immédiatement">
                    <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                </button>
            </div>
        `;
    },

    _buildSearchTrackRowHtml(matchItem, idx, query) {
        const trk = matchItem.track;
        const alb = matchItem.album;
        const trkIdx = matchItem.trackIndex;
        const trkTitle = trk.title || trk.filename || "Piste";
        const trkArtist = trk.artist || alb.artist || "Artiste inconnu";
        const albTitle = alb.title || "Album";
        const coverUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`;
        const durStr = trk.duration || "--:--";

        const trkPath = trk.filepath || trk.path || "";
        const isCurrentActive = this.isTrackCurrentlyPlaying({
            trackPath: trkPath,
            albumPath: alb.path,
            trackIndex: trkIdx,
            title: trkTitle
        });

        return `
            <div class="search-track-item ${isCurrentActive ? "active" : ""}" data-action="play-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" data-track-path="${escapeHtml(trkPath)}">
                <div class="search-track-cover-wrap">
                    <img class="search-track-cover" src="${coverUrl}" alt="Cover" onerror="this.src='/static/placeholder-cover.svg';">
                    <span class="player-equalizer-bars" style="display: ${isCurrentActive && this.isPlaying ? "inline-flex" : "none"};">
                        <span class="player-equalizer-bar"></span>
                        <span class="player-equalizer-bar"></span>
                        <span class="player-equalizer-bar"></span>
                    </span>
                </div>
                <div class="search-track-main-info">
                    <div class="search-track-title">${this.highlightMatch(trkTitle, query)}</div>
                    <div class="search-track-sub">${this.highlightMatch(trkArtist, query)} • ${escapeHtml(albTitle)}</div>
                </div>
                <div class="search-track-actions">
                    <button type="button" class="btn-track-action" data-action="queue-track-next" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" title="Lire ensuite en priorité">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                        <span>Ensuite</span>
                    </button>
                    <button type="button" class="btn-track-action" data-action="queue-track-end" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" title="Ajouter à la file d'attente">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                        <span>+ File</span>
                    </button>
                    ${(window.LocalMixManager && window.LocalMixManager.isLocalAudioTrack(Object.assign({}, trk, { filepath: trkPath, path: trkPath }))) ? window.LocalMixManager.buildStartMixButtonHtml("", `data-action="start-mix-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}"`, 12) : ""}
                    <button type="button" class="btn-track-action" data-action="playlist-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" title="Ajouter à une playlist">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                        <span>+ Playlist</span>
                    </button>
                    <button type="button" class="btn-track-action col-edit-btn col-edit-only" data-action="edit-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" title="Renommer / déplacer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""}</button>
                    <button type="button" class="btn-track-action col-delete-btn col-edit-only" data-action="delete-track" data-album-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" title="Supprimer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                </div>
                <span class="search-track-dur">${escapeHtml(durStr)}</span>
            </div>
        `;
    },

    _buildSearchAlbumCardHtml(alb, query) {
        const coverUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`;
        const albType = this.getAlbumType(alb);
        const badgeInfo = this.getAlbumTypeBadgeInfo(albType);
        const albumGenre = (alb.genre || (alb.tracks && alb.tracks[0] && alb.tracks[0].genre) || "").trim();
        const trkCount = (alb.tracks && alb.tracks.length) || parseInt(alb.tracks_count, 10) || 0;
        const genreTagHtml = albumGenre
            ? `<div class="player-card-genre"><span class="player-card-genre-tag" title="Genre : ${escapeHtml(albumGenre)}"><svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" class="genre-tag-icon"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg><span>${escapeHtml(albumGenre)}</span></span></div>`
            : "";

        return `
            <div class="player-album-card" data-action="open-album" data-path="${escapeHtml(alb.path)}" style="cursor: pointer;">
                <div class="player-card-thumb-wrap">
                    <span class="player-card-type-badge ${badgeInfo.class}">${badgeInfo.label}</span>
                    <div class="player-card-edit-overlay col-edit-only">
                        <button type="button" class="btn-card-edit-action is-folder" data-action="open-album-folder" data-path="${escapeHtml(alb.path)}" title="Ouvrir le dossier">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
                        </button>
                        <button type="button" class="btn-card-edit-action is-cover" data-action="change-album-cover" data-path="${escapeHtml(alb.path)}" title="Changer la jaquette">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>
                        </button>
                        <button type="button" class="btn-card-edit-action is-edit" data-action="edit-album" data-path="${escapeHtml(alb.path)}" title="Éditer / Réorganiser cet album">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
                        </button>
                        <button type="button" class="btn-card-edit-action is-delete" data-action="delete-album" data-path="${escapeHtml(alb.path)}" title="Supprimer cet album">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
                        </button>
                    </div>
                    <img class="player-card-thumb" src="${coverUrl}" alt="Cover" onerror="window.handleCoverError(this);">
                    <div class="player-card-quick-actions">
                        <button type="button" class="btn-card-quick-action" data-action="shuffle-album" data-path="${escapeHtml(alb.path)}" title="Lire cet album en mode aléatoire">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                        </button>
                        <button type="button" class="btn-card-quick-action" data-action="queue-album-next" data-path="${escapeHtml(alb.path)}" title="Lire cet album ensuite (priorité immédiate)">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                        </button>
                        <button type="button" class="btn-card-quick-action" data-action="queue-album-end" data-path="${escapeHtml(alb.path)}" title="Ajouter cet album à la file d'attente">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                        </button>
                        <button type="button" class="btn-card-quick-action" data-action="add-album-playlist" data-path="${escapeHtml(alb.path)}" title="Ajouter tout cet album à une playlist">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                        </button>
                    </div>
                    <button type="button" class="player-card-play-btn" data-action="play-album" data-path="${escapeHtml(alb.path)}" title="Lire l'album immédiatement">
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </button>
                </div>
                <div class="player-card-info">
                    <div class="player-card-title">${this.highlightMatch(alb.title, query)}</div>
                    ${genreTagHtml}
                    <div class="player-card-artist">${this.highlightMatch(alb.artist, query)}</div>
                    <div class="player-card-meta">
                        <span>${trkCount} titre${trkCount > 1 ? "s" : ""}</span>
                        ${alb.year ? `<span>• ${alb.year}</span>` : ""}
                    </div>
                </div>
            </div>
        `;
    },

    _buildSearchVideoCardHtml(v, query) {
        const thumbUrl = `/api/videos/thumbnail?path=${encodeURIComponent(v.rel_path || v.path)}`;
        const durStr = v.duration_str || (v.duration_seconds ? formatTime(v.duration_seconds) : "");
        const isSpectacle = v.is_spectacle || v.video_type === "spectacle";
        const isConcert = !isSpectacle && (v.is_concert || v.video_type === "concert");
        const badgeHtml = isSpectacle
            ? `<span class="player-video-badge-spectacle">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("spectacles", 12) : ""} Spectacle</span>`
            : (isConcert
                ? `<span class="player-video-badge-concert">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("concerts", 12) : ""} Concert</span>`
                : "");

        return `
            <div class="player-video-card" data-action="play-video" data-video-path="${escapeHtml(v.rel_path || v.path)}" style="cursor: pointer;">
                <div class="player-video-thumb-wrap">
                    <img class="player-video-thumb" src="${thumbUrl}" alt="Thumb" onerror="this.src='/static/placeholder-cover.svg';">
                    ${badgeHtml}
                    ${durStr ? `<span class="player-video-badge-dur">${durStr}</span>` : ""}
                    <div class="player-video-play-overlay">
                        <div class="player-video-play-icon-btn">
                            <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                        </div>
                    </div>
                </div>
                <div class="player-video-body">
                    <h4 class="player-video-title">${this.highlightMatch(v.title, query)}</h4>
                    <div class="player-video-artist">
                        <span>${this.highlightMatch(v.artist, query)}</span>
                    </div>
                    <div class="player-video-footer">
                        <span>${durStr || ""}</span>
                        <div class="player-video-actions">
                            <button type="button" class="player-video-action-btn" data-action="queue-video-next" data-video-path="${escapeHtml(v.rel_path || v.path)}" title="Lire ce clip ensuite (priorité)">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                            </button>
                            <button type="button" class="player-video-action-btn" data-action="queue-video-end" data-video-path="${escapeHtml(v.rel_path || v.path)}" title="Ajouter ce clip à la file d'attente">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                            </button>
                            <button type="button" class="player-video-action-btn" data-action="add-video-playlist" data-video-path="${escapeHtml(v.rel_path || v.path)}" title="Ajouter ce clip à une playlist">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            </button>
                            <button type="button" class="player-video-action-btn btn-col-folder-inline col-edit-only" data-action="open-video-folder" data-video-path="${escapeHtml(v.rel_path || v.path)}" title="Ouvrir le dossier"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg></button>
                            <button type="button" class="player-video-action-btn btn-col-edit-inline col-edit-only" data-action="edit-video" data-video-path="${escapeHtml(v.rel_path || v.path)}" title="Éditer les tags dans l'Atelier">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""}</button>
                            <button type="button" class="player-video-action-btn btn-col-delete-inline col-edit-only" data-action="delete-video" data-video-path="${escapeHtml(v.rel_path || v.path)}" title="Supprimer cette vidéo / ce concert">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                        </div>
                    </div>
                </div>
            </div>
        `;
    },

    bindUnifiedSearchEvents(container) {
        if (!container) return;
        // OPT / Anti-flood : délégation d'événements unique et permanente sur le conteneur de recherche
        if (container._unifiedSearchBound) return;
        container._unifiedSearchBound = true;

        // Délégation globale des clics sur les résultats et contrôles de recherche
        container.addEventListener("click", (e) => {
            // 1. Bouton Retour
            const backBtn = e.target.closest("#btn-unified-search-back");
            if (backBtn) {
                e.stopPropagation();
                this.clearUnifiedSearch(true);
                return;
            }

            // 2. Filtres catégories (Pills & Voir tout)
            const pillBtn = e.target.closest(".search-pill, .search-section-see-all");
            if (pillBtn) {
                e.stopPropagation();
                const chip = pillBtn.getAttribute("data-chip");
                if (chip) {
                    this.activeUnifiedSearchChip = chip;
                    this.renderUnifiedSearch();
                    this.restoreScrollPosition(0);
                }
                return;
            }

            // 3. Actions sur les cartes / pistes / boutons
            const actionEl = e.target.closest("[data-action]");
            if (!actionEl) return;

            const action = actionEl.getAttribute("data-action");
            e.stopPropagation();

            // 1. Lecture directe de piste
            if (action === "play-track") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                if (albPath && !isNaN(trkIdx)) {
                    this.loadAlbum(albPath, {
                        autoPlay: true,
                        startTrackIndex: trkIdx,
                        isCollection: (this.librarySource === "library"),
                        switchView: false
                    });
                }
                return;
            }

            // 2. File d'attente : ensuite
            if (action === "queue-track-next") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                const results = this.unifiedSearchResults;
                const match = results?.tracks?.find(m => m.album?.path === albPath && m.trackIndex === trkIdx);
                if (match) {
                    this.enqueueTrack(match.track, {
                        title: match.album.title,
                        artist: match.album.artist,
                        path: match.album.path
                    }, true);
                }
                return;
            }

            // 3. File d'attente : à la fin
            if (action === "queue-track-end") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                const results = this.unifiedSearchResults;
                const match = results?.tracks?.find(m => m.album?.path === albPath && m.trackIndex === trkIdx);
                if (match) {
                    this.enqueueTrack(match.track, {
                        title: match.album.title,
                        artist: match.album.artist,
                        path: match.album.path
                    }, false);
                }
                return;
            }

            // 3.5. Démarrer un mix local depuis ce titre
            if (action === "start-mix-track") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                const match = this.unifiedSearchResults?.tracks?.find(m => m.album?.path === albPath && m.trackIndex === trkIdx);
                if (match && window.LocalMixManager) {
                    const trk = match.track;
                    const fp = trk.filepath || trk.path || (albPath && trk.filename ? `${albPath}\\${trk.filename}` : "");
                    window.LocalMixManager.startMixFromTrack(Object.assign({}, trk, { filepath: fp, path: fp }), match.album);
                }
                return;
            }

            // 4. Ajouter la piste à une playlist
            if (action === "playlist-track") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                const results = this.unifiedSearchResults;
                const match = results?.tracks?.find(m => m.album?.path === albPath && m.trackIndex === trkIdx);
                if (match && typeof openAddToPlaylistModal === "function") {
                    const trk = match.track;
                    const alb = match.album;
                    openAddToPlaylistModal({
                        type: "audio",
                        title: trk.title || trk.filename || "Piste",
                        artist: trk.artist || alb.artist || "Artiste",
                        duration: trk.duration || 0,
                        path: trk.path || trk.filepath || (albPath ? `${albPath}\\${trk.filename}` : trk.filename),
                        album_title: alb.title,
                        cover_url: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(albPath)}`
                    });
                }
                return;
            }

            if (action === "edit-track") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                const match = this.unifiedSearchResults?.tracks?.find(m => m.album?.path === albPath && m.trackIndex === trkIdx);
                if (match && window.CollectionEditMode) {
                    window.CollectionEditMode.openEditTrackModal(match.track, match.album);
                }
                return;
            }
            if (action === "delete-track") {
                const albPath = actionEl.getAttribute("data-album-path");
                const trkIdx = parseInt(actionEl.getAttribute("data-trk-idx"), 10);
                const match = this.unifiedSearchResults?.tracks?.find(m => m.album?.path === albPath && m.trackIndex === trkIdx);
                if (match && window.CollectionEditMode) {
                    const trk = match.track;
                    const fp = trk.filepath || trk.path || (albPath && trk.filename ? `${albPath}\\${trk.filename}` : "");
                    window.CollectionEditMode.confirmAndDelete({ path: fp, type: "track", name: trk.title || trk.filename || "Titre" });
                }
                return;
            }
            if (action === "shuffle-album") {
                const p = actionEl.getAttribute("data-path");
                if (p) this.loadAlbum(p, { autoPlay: true, shuffle: true, isCollection: this.librarySource === "library", switchView: false });
                return;
            }
            if (action === "queue-album-next") {
                const p = actionEl.getAttribute("data-path");
                if (p) this.enqueueAlbum(p, true);
                return;
            }
            if (action === "queue-album-end") {
                const p = actionEl.getAttribute("data-path");
                if (p) this.enqueueAlbum(p, false);
                return;
            }
            if (action === "add-album-playlist") {
                const p = actionEl.getAttribute("data-path");
                if (p && typeof openAddToPlaylistModal === "function") {
                    const albData = (this.libraryAlbums || []).find(a => a.path === p);
                    openAddToPlaylistModal({
                        type: "album",
                        title: albData?.title || "Album",
                        artist: albData?.artist || "Artiste",
                        path: p,
                        tracks_count: albData?.tracks_count || 0,
                        cover_url: `/api/audio/cover?path=${encodeURIComponent(p)}`
                    });
                }
                return;
            }
            if (action === "open-album-folder") {
                const p = actionEl.getAttribute("data-path");
                if (p && typeof window.openFolderInExplorer === "function") {
                    window.openFolderInExplorer(p);
                }
                return;
            }
            if (action === "change-album-cover") {
                const p = actionEl.getAttribute("data-path");
                const alb = (this.libraryAlbums || []).find(a => a.path === p) || null;
                if (p && window.CollectionEditMode && typeof window.CollectionEditMode.openChangeAlbumCoverModal === "function") {
                    window.CollectionEditMode.openChangeAlbumCoverModal(p, alb);
                }
                return;
            }
            if (action === "edit-album") {
                const p = actionEl.getAttribute("data-path");
                if (p && window.CollectionEditMode) window.CollectionEditMode.openEditAlbumModal(p);
                return;
            }
            if (action === "delete-album") {
                const p = actionEl.getAttribute("data-path");
                const alb = (this.libraryAlbums || []).find(a => a.path === p);
                if (p && window.CollectionEditMode) {
                    window.CollectionEditMode.confirmAndDelete({ path: p, type: "album", name: alb?.title || p.split(/[\\/]/).pop() });
                }
                return;
            }
            if (action === "open-video-folder") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                const targetPath = (vMatch && (vMatch.filepath || vMatch.path || vMatch.rel_path)) || vPath;
                if (targetPath && typeof window.openFolderInExplorer === "function") {
                    window.openFolderInExplorer(targetPath);
                }
                return;
            }
            if (action === "edit-video") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                if (vMatch && typeof this.sendVideoToTagEditor === "function") this.sendVideoToTagEditor(vMatch);
                return;
            }
            if (action === "delete-video") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                if (vMatch && window.CollectionEditMode) {
                    window.CollectionEditMode.confirmAndDelete({
                        path: vMatch.filepath || vMatch.path || vMatch.rel_path,
                        type: "video",
                        name: vMatch.title || "Vidéo"
                    });
                }
                return;
            }

            // 5. Lecture d'un album complet
            if (action === "play-album") {
                const p = actionEl.getAttribute("data-path");
                if (p) {
                    this.loadAlbum(p, {
                        autoPlay: true,
                        startTrackIndex: 0,
                        isCollection: (this.librarySource === "library"),
                        switchView: false
                    });
                }
                return;
            }

            // 6. Ouvrir les détails de l'album
            if (action === "open-album") {
                const p = actionEl.getAttribute("data-path") || actionEl.getAttribute("data-album-path");
                if (p) {
                    this.clearUnifiedSearch(false);
                    this.setView("albums");
                    this.openAlbumDetail(p);
                }
                return;
            }

            // 7. Lecture d'un clip ou concert vidéo
            if (action === "play-video") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                if (vMatch) {
                    if (typeof window.captureAudioStateBeforeVideo === "function") {
                        window.captureAudioStateBeforeVideo();
                    }
                    if (typeof openLocalVideoModal === "function") {
                        openLocalVideoModal(vMatch);
                    }
                }
                return;
            }

            if (action === "queue-video-next") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                if (vMatch) this.enqueueVideo(vMatch, true);
                return;
            }

            if (action === "queue-video-end") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                if (vMatch) this.enqueueVideo(vMatch, false);
                return;
            }

            if (action === "add-video-playlist") {
                const vPath = actionEl.getAttribute("data-video-path");
                const vMatch = (this.videosCatalog || []).find(v => (v.rel_path || v.path) === vPath);
                if (vMatch && typeof openAddToPlaylistModal === "function") {
                    openAddToPlaylistModal({
                        type: "video",
                        title: vMatch.title,
                        artist: vMatch.artist,
                        path: vMatch.rel_path || vMatch.filepath || vMatch.path,
                        filepath: vMatch.filepath || vMatch.path || vMatch.rel_path,
                        rel_path: vMatch.rel_path || "",
                        duration: vMatch.duration || vMatch.duration_seconds || 0,
                        height: vMatch.height || 1080,
                        cover_url: `/api/videos/thumbnail?path=${encodeURIComponent(vMatch.rel_path || vMatch.path || vMatch.filepath)}`
                    });
                }
                return;
            }

            // 8. Ouvrir et filtrer par artiste
            if (action === "open-artist" || action === "play-artist") {
                const art = actionEl.getAttribute("data-artist");
                if (art) {
                    this.clearUnifiedSearch(false);
                    this.selectedArtistFilter = art;
                    this.selectedGenreFilter = null;
                    this.setView("albums");
                    if (action === "play-artist") {
                        this.playFilteredCollection({ artist: art, shuffle: false });
                    }
                }
                return;
            }

            // 9. Ouvrir et filtrer par genre
            if (action === "open-genre") {
                const g = actionEl.getAttribute("data-genre");
                if (g) {
                    this.clearUnifiedSearch(false);
                    this.selectedGenreFilter = g;
                    this.selectedArtistFilter = null;
                    this.setView("albums");
                }
                return;
            }

            // 10. Ouvrir une playlist
            if (action === "open-playlist") {
                const plId = actionEl.getAttribute("data-playlist-id");
                if (plId) {
                    this.clearUnifiedSearch(false);
                    this.setView("playlists");
                    if (window.UserPlaylists && typeof window.UserPlaylists.openDetail === "function") {
                        window.UserPlaylists.openDetail(plId);
                    }
                }
                return;
            }
        });
    },
});
