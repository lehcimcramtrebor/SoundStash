// =========================================================
// SoundStash - Player / Grilles Bibliothèque & Détail Album
// Types/filtres, rendu Albums, Artistes, Genres & fiche album détaillée
// =========================================================

Object.assign(window.AudioPlayer, {
    getAlbumType(alb) {
        if (!alb) return "album";
        const title = (alb.title || "").toLowerCase();
        const path = (alb.path || "").toLowerCase();
        const trkCount = (alb.tracks && alb.tracks.length) || parseInt(alb.tracks_count, 10) || 0;

        if (alb.album_type) {
            // Sécurité absolue : un album de plus de 3 pistes n'est JAMAIS un single
            if (alb.album_type === "single" && trkCount > 3) {
                return "album";
            }
            return alb.album_type;
        }

        if (path.includes("singles & rips") || path.includes("singles et rips") || title.includes("singles & rips") || title.includes("rip")) {
            return "rip";
        }
        if (title.includes("[playlist]") || path.includes("[playlist]")) {
            return "playlist";
        }
        if (title.includes("[concert]") || path.includes("[concert]") || path.includes("/concerts/")) {
            return "concert";
        }
        if (trkCount > 3) {
            return "album";
        }
        if (title.includes("[single]") || path.includes("[single]")) {
            return "single";
        }
        if (trkCount > 0 && trkCount <= 3) {
            return "single";
        }
        return "album";
    },

    getAlbumTypeBadgeInfo(type) {
        switch (type) {
            case "single":
                return { label: "SINGLE", class: "badge-single", emoji: "", title: "Singles & EPs" };
            case "rip":
                return { label: "RIP AUDIO", class: "badge-rip", emoji: "", title: "Rips Audio vidéo" };
            case "playlist":
                return { label: "LISTE", class: "badge-playlist", emoji: "", title: "Listes de lecture importées" };
            case "concert":
                return { label: "CONCERT", class: "badge-concert", emoji: "", title: "Concerts & Lives" };
            case "album":
            default:
                return { label: "ALBUM", class: "badge-album", emoji: "", title: "Albums officiels" };
        }
    },

    updateTypeFilterPills() {
        const container = document.getElementById("player-type-filters");
        if (!container) return;

        if (this.currentView !== "albums") {
            container.style.display = "none";
            return;
        }
        container.style.display = "flex";

        let baseList = this.libraryAlbums.slice();
        if (this.selectedArtistFilter) {
            const normTarget = this.selectedArtistFilter.toLowerCase().trim();
            baseList = baseList.filter(a => (a.artist || "").toLowerCase().trim() === normTarget);
        }
        if (this.selectedGenreFilter) {
            const normTarget = this.selectedGenreFilter.toLowerCase().trim();
            if (normTarget === "non classé" || normTarget === "inconnu") {
                baseList = baseList.filter(a => !a.genre || !a.genre.trim());
            } else {
                baseList = baseList.filter(a => (a.genre || "").toLowerCase().trim() === normTarget);
            }
        }

        const counts = { album: 0, single: 0, rip: 0, playlist: 0, total: baseList.length };
        baseList.forEach(a => {
            const t = this.getAlbumType(a);
            if (counts[t] !== undefined) counts[t]++;
        });

        const isAllSelected = this.selectedTypeFilters.size >= 4;

        const iconFor = (name, fallback) => (typeof window.getUiIconSvg === "function" ? window.getUiIconSvg(name, 13) : fallback);
        const typesConfig = [
            { type: "album", label: "Albums", icon: iconFor("albums", ""), count: counts.album },
            { type: "single", label: "Singles", icon: iconFor("single", ""), count: counts.single },
            { type: "rip", label: "Rips", icon: iconFor("rip", ""), count: counts.rip },
            { type: "playlist", label: "Listes", icon: iconFor("playlists", ""), count: counts.playlist }
        ];

        let html = `
            <button type="button" class="player-type-filter-pill ${isAllSelected ? "active" : ""}" data-filter-type="all" title="Afficher tous les types d'albums">
                <span class="type-pill-label">Tous</span>
                <span class="type-pill-count">${counts.total}</span>
            </button>
        `;

        typesConfig.forEach(cfg => {
            const isChecked = this.selectedTypeFilters.has(cfg.type);
            html += `
                <button type="button" class="player-type-filter-pill ${isChecked ? "active" : ""}" data-filter-type="${cfg.type}" title="${cfg.label} (Clic pour activer/désactiver, Alt+Clic pour isoler)">
                    <span class="type-pill-check">${isChecked ? "✓" : ""}</span>
                    <span class="type-pill-emoji ui-icon">${cfg.icon}</span>
                    <span class="type-pill-label">${cfg.label}</span>
                    <span class="type-pill-count">${cfg.count}</span>
                </button>
            `;
        });

        container.innerHTML = html;

        container.querySelectorAll(".player-type-filter-pill").forEach(pill => {
            const fType = pill.getAttribute("data-filter-type");

            const handleFilterAction = (e, isolate = false) => {
                if (fType === "all") {
                    this.selectedTypeFilters = new Set(["album", "single", "rip", "playlist"]);
                } else if (isolate || e.altKey) {
                    this.selectedTypeFilters = new Set([fType]);
                } else {
                    if (this.selectedTypeFilters.has(fType)) {
                        this.selectedTypeFilters.delete(fType);
                        if (this.selectedTypeFilters.size === 0) {
                            this.selectedTypeFilters = new Set(["album", "single", "rip", "playlist"]);
                        }
                    } else {
                        this.selectedTypeFilters.add(fType);
                    }
                }
                this.renderAlbumsGrid();
            };

            pill.addEventListener("click", (e) => handleFilterAction(e, false));
            pill.addEventListener("contextmenu", (e) => {
                e.preventDefault();
                handleFilterAction(e, true);
            });
        });
    },

    getFilteredAlbums() {
        let list = this.libraryAlbums.slice();

        // Filtre Artiste sélectionné (clic depuis la vue Artistes)
        if (this.selectedArtistFilter) {
            const normTarget = this.selectedArtistFilter.toLowerCase().trim();
            list = list.filter(a => (a.artist || "").toLowerCase().trim() === normTarget);
        }

        // Filtre Genre sélectionné (clic depuis la vue Genres)
        if (this.selectedGenreFilter) {
            const normTarget = this.selectedGenreFilter.toLowerCase().trim();
            if (normTarget === "non classé" || normTarget === "inconnu") {
                list = list.filter(a => !a.genre || !a.genre.trim());
            } else {
                list = list.filter(a => (a.genre || "").toLowerCase().trim() === normTarget);
            }
        }

        // Filtre Type d'album (Albums officiels, Singles, Rips Audio, Playlists)
        if (this.selectedTypeFilters) {
            if (this.selectedTypeFilters.size === 0) {
                list = [];
            } else if (this.selectedTypeFilters.size < 4) {
                list = list.filter(a => this.selectedTypeFilters.has(this.getAlbumType(a)));
            }
        }

        // Recherche plein texte instantanée (< 5ms)
        if (this.searchFilter && this.searchFilter.trim()) {
            const q = this.searchFilter.toLowerCase().trim();
            list = list.filter(a => {
                const titleMatch = (a.title || "").toLowerCase().includes(q);
                const artistMatch = (a.artist || "").toLowerCase().includes(q);
                const genreMatch = (a.genre || "").toLowerCase().includes(q);
                return titleMatch || artistMatch || genreMatch;
            });
        }

        // Tri
        list.sort((a, b) => {
            const artA = (a.artist || "").toLowerCase();
            const artB = (b.artist || "").toLowerCase();
            const titA = (a.title || "").toLowerCase();
            const titB = (b.title || "").toLowerCase();
            const trkA = parseInt(a.tracks_count, 10) || 0;
            const trkB = parseInt(b.tracks_count, 10) || 0;
            const yrA = parseInt(a.year, 10) || 0;
            const yrB = parseInt(b.year, 10) || 0;
            const genA = (a.genre || "").toLowerCase();
            const genB = (b.genre || "").toLowerCase();

            const sortMode = this.sortModeAlbums || this.sortMode || "artist-asc";
            switch (sortMode) {
                case "artist-asc":
                    return artA.localeCompare(artB) || titA.localeCompare(titB);
                case "artist-desc":
                    return artB.localeCompare(artA) || titA.localeCompare(titB);
                case "title-asc":
                    return titA.localeCompare(titB) || artA.localeCompare(artB);
                case "title-desc":
                    return titB.localeCompare(titA) || artA.localeCompare(artB);
                case "genre-asc":
                    if (!genA && genB) return 1;
                    if (genA && !genB) return -1;
                    return genA.localeCompare(genB) || artA.localeCompare(artB) || titA.localeCompare(titB);
                case "genre-desc":
                    if (!genA && genB) return 1;
                    if (genA && !genB) return -1;
                    return genB.localeCompare(genA) || artA.localeCompare(artB) || titA.localeCompare(titB);
                case "tracks-desc":
                    return trkB - trkA || artA.localeCompare(artB);
                case "year-desc":
                    return yrB - yrA || artA.localeCompare(artB);
                case "year-asc":
                    if (!yrA && yrB) return 1;
                    if (yrA && !yrB) return -1;
                    return yrA - yrB || artA.localeCompare(artB);
                default:
                    return artA.localeCompare(artB) || titA.localeCompare(titB);
            }
        });

        return list;
    },

    async ensureAllCatalog() {
        if (this.allCatalog && Array.isArray(this.allCatalog.albums) && this.allCatalog.albums.length > 0) {
            return this.allCatalog;
        }
        try {
            const res = await fetch(`/api/library/catalog?source=${encodeURIComponent(this.librarySource)}`);
            if (res.ok) {
                this.allCatalog = await res.json();
                return this.allCatalog;
            }
        } catch (e) {
            console.warn("Erreur chargement catalogue complet pour lecture filtrée:", e);
        }
        return null;
    },

    async playFilteredCollection(opts = {}) {
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playFilteredCollection(opts));
            return;
        }
        if (this._isPlayingFilteredLock) return;
        this._isPlayingFilteredLock = true;
        try {
            const { artist, genre, shuffle = false } = opts;
        const targetArtist = artist || this.selectedArtistFilter;
        const targetGenre = genre || this.selectedGenreFilter;

        let filteredAlbums = [];
        if (targetArtist) {
            const norm = targetArtist.toLowerCase().trim();
            filteredAlbums = (this.libraryAlbums || []).filter(a => (a.artist || "").toLowerCase().trim() === norm);
        } else if (targetGenre) {
            const norm = targetGenre.toLowerCase().trim();
            if (norm === "non classé" || norm === "inconnu") {
                filteredAlbums = (this.libraryAlbums || []).filter(a => !a.genre || !a.genre.trim());
            } else {
                filteredAlbums = (this.libraryAlbums || []).filter(a => (a.genre || "").toLowerCase().trim() === norm);
            }
        } else {
            filteredAlbums = this.getFilteredAlbums();
        }

        if (!filteredAlbums || filteredAlbums.length === 0) {
            showToast("Aucun album correspondant trouvé.", "warning");
            return;
        }

        showToast("Préparation des morceaux...", "info");
        await this.ensureAllCatalog();

        const catAlbums = (this.allCatalog && Array.isArray(this.allCatalog.albums)) ? this.allCatalog.albums : [];
        const catMap = new Map();
        catAlbums.forEach(a => {
            if (a.path) catMap.set(a.path, a);
        });

        const allTracks = [];
        for (const alb of filteredAlbums) {
            const fullAlb = catMap.get(alb.path) || alb;
            if (fullAlb && Array.isArray(fullAlb.tracks)) {
                for (const t of fullAlb.tracks) {
                    const fp = t.filepath || t.path || "";
                    const ext = fp.substring(fp.lastIndexOf(".")).toUpperCase().replace(".", "");
                    const isVid = Boolean(t.is_video || t.type === "video" || ext === "MP4" || ext === "MKV" || ext === "WEBM");
                    allTracks.push({
                        title: t.title || t.filename || "Piste",
                        artist: t.artist || fullAlb.artist || alb.artist || "Artiste inconnu",
                        album: fullAlb.title || alb.title || "",
                        track_number: t.track_number || "",
                        duration: t.duration || "--:--",
                        filepath: fp,
                        path: fp,
                        format: ext || "M4A",
                        type: isVid ? "video" : "audio",
                        is_video: isVid,
                        stream_url: `/api/audio/stream-local?path=${encodeURIComponent(fp)}`
                    });
                }
            }
        }

        if (allTracks.length === 0) {
            showToast("Aucune piste audio trouvée pour cette sélection.", "warning");
            return;
        }

        const label = targetArtist ? `Artiste : ${targetArtist}` : (targetGenre ? `Genre : ${targetGenre}` : "Sélection filtrée");
        const firstAlb = filteredAlbums[0];
        const coverUrl = firstAlb ? (firstAlb.cover_url || `/api/audio/cover?path=${encodeURIComponent(firstAlb.path)}`) : "";

        this.currentAlbum = {
            title: label,
            artist: targetArtist || "Sélection",
            year: "",
            genre: targetGenre || "",
            cover_url: coverUrl,
            path: null,
            is_collection: (this.librarySource === "library"),
            is_video: false,
            is_concert: false
        };

        this.playlist = allTracks;

        let startIndex = 0;
        if (shuffle) {
            this.isShuffle = true;
            this.updateShuffleUI();
            startIndex = Math.floor(Math.random() * this.playlist.length);
        }

        this.playbackContext = {
            album: this.currentAlbum,
            playlist: this.playlist.slice(),
            currentIndex: startIndex
        };
        this.activeAlbumPath = null;
        this.activePlaylist = this.playlist.slice();

        if ((isWorkshopDrawerOpen || !isPlayerModeActive) && typeof enterPlayerMode === "function") {
            this.previousModeWasWorkshop = true;
            enterPlayerMode();
        } else if (isWorkshopDrawerOpen) {
            this.previousModeWasWorkshop = true;
            closeWorkshopDrawer();
        }

        this.renderPlayerTab();
        this.showPlayerBar();
        this.playTrackAtIndex(startIndex);
        if (typeof this.switchToNowPlayingIfNotInAllView === "function") {
            this.switchToNowPlayingIfNotInAllView();
        }
        setTimeout(() => this.scrollToActiveTrack(true), 80);

        showToast(`Lecture ${shuffle ? "aléatoire " : ""}de « ${label} » (${this.playlist.length} titres)`, "success");
        } finally {
            this._isPlayingFilteredLock = false;
        }
    },

    updateActiveFilterBanner() {
        const banner = document.getElementById("player-active-filter-banner");
        const bannerText = document.getElementById("player-active-filter-text");
        const filterBackBtn = document.getElementById("player-filter-back-btn");
        const filterBackLabel = document.getElementById("player-filter-back-label");
        if (!banner || !bannerText) return;

        // Afficher le bandeau de filtre UNIQUEMENT sur la grille Albums filtrée
        // (masqué sur une fiche détail d'album qui possède son propre bandeau fil d'Ariane,
        // ainsi que sur En cours d'écoute et les autres vues non filtrées).
        const shouldShow = (
            this.currentView === "albums"
            && !this.isAlbumDetailOpen
            && Boolean(this.selectedArtistFilter || this.selectedGenreFilter)
        );

        if (shouldShow && this.selectedArtistFilter) {
            banner.style.display = "flex";
            bannerText.textContent = `Filtre actif : Artiste « ${this.selectedArtistFilter} »`;
            if (filterBackBtn) {
                filterBackBtn.style.display = "inline-flex";
                filterBackBtn.title = "Revenir à la liste des Artistes (Bouton précédent souris / Échap)";
            }
            if (filterBackLabel) filterBackLabel.textContent = "← Revenir aux Artistes";
        } else if (shouldShow && this.selectedGenreFilter) {
            banner.style.display = "flex";
            bannerText.textContent = `Filtre actif : Genre « ${this.selectedGenreFilter} »`;
            if (filterBackBtn) {
                filterBackBtn.style.display = "inline-flex";
                filterBackBtn.title = "Revenir à la liste des Genres (Bouton précédent souris / Échap)";
            }
            if (filterBackLabel) filterBackLabel.textContent = "← Revenir aux Genres";
        } else {
            banner.style.display = "none";
            if (filterBackBtn) filterBackBtn.style.display = "none";
        }
        if (typeof syncPlayerControlsHeight === "function") {
            syncPlayerControlsHeight();
        }
        if (window.CollectionEditMode && typeof window.CollectionEditMode.updateUI === "function") {
            window.CollectionEditMode.updateUI();
        }
    },

    renderCurrentView() {
        this.updateActiveFilterBanner();

        if (this.currentView === "albums") {
            this.renderAlbumsGrid();
        } else if (this.currentView === "all") {
            this.loadAndRenderAllCatalog();
        } else if (this.currentView === "artists") {
            this.renderArtistsGrid();
        } else if (this.currentView === "genres") {
            this.renderGenresGrid();
        } else if (this.currentView === "videos") {
            this.loadAndRenderVideosCatalog();
        } else if (this.currentView === "concerts") {
            this.loadAndRenderConcertsCatalog();
        } else if (this.currentView === "spectacles") {
            this.loadAndRenderSpectaclesCatalog();
        } else if (this.currentView === "playlists") {
            if (window.UserPlaylists && !window.UserPlaylists.isDetailOpen) {
                window.UserPlaylists.loadAndRenderPlaylists();
            }
        } else if (this.currentView === "radios") {
            if (window.RadioManager) {
                window.RadioManager.render();
            }
        } else if (this.currentView === "search") {
            this.renderUnifiedSearch();
        } else if (this.currentView === "now-playing") {
            this.updateMiniDockVisibility();
            this.renderPlayerTab();
            if (!this.isRadioPlaying) {
                this.updateDisplayedAlbumUI();
            }
        }
        this.updateScrollBounds();
    },

    renderAlbumsGrid() {
        const grid = document.getElementById("player-albums-grid");
        const counter = document.getElementById("player-count-indicator");
        if (!grid) return;

        this.updateTypeFilterPills();

        const list = this.getFilteredAlbums();
        if (counter) {
            counter.textContent = `${list.length} album${list.length > 1 ? "s" : ""}`;
        }

        if (list.length === 0) {
            const isFreshNoLib = !this.libraryConfigured && this.librarySource === "temp" && !this.searchFilter && !this.selectedArtistFilter && !this.selectedGenreFilter;

            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("albums", 40) : ""}</div>
                    <h4 style="margin-bottom: 6px;">Aucun album trouvé</h4>
                    <p class="text-muted" style="font-size: 0.88rem; max-width: 520px; margin: 0 auto 16px auto;">
                        ${this.searchFilter ? `Aucun album ne correspond à « ${escapeHtml(this.searchFilter)} »` : (isFreshNoLib ? "Votre collection musicale n'est pas encore configurée dans les Paramètres et votre dossier temporaire ne contient aucun téléchargement pour le moment." : "Aucun album disponible dans cette source.")}
                    </p>
                    ${isFreshNoLib ? `
                        <div style="display: flex; gap: 10px; justify-content: center; flex-wrap: wrap;">
                            <button type="button" class="btn btn-primary" onclick="switchTab('tab-settings')">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" style="vertical-align: middle; margin-right: 4px;"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>
                                ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("settings", 14) : ""} Configurer ma Collection
                            </button>
                            <button type="button" class="btn btn-secondary" onclick="switchTab('tab-search')">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" style="vertical-align: middle; margin-right: 4px;"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
                                ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("search", 14) : ""} Rechercher & Télécharger
                            </button>
                        </div>
                    ` : ""}
                    ${(this.selectedArtistFilter || this.selectedGenreFilter || this.searchFilter || (this.selectedTypeFilters && this.selectedTypeFilters.size < 4)) ? `<button type="button" class="btn btn-sm btn-secondary" style="margin-top: 10px;" onclick="AudioPlayer.clearAllFilters()">Réinitialiser les filtres</button>` : ""}
                </div>
            `;
            return;
        }


        // OPT: Array.push + join au lieu de html+= (évite O(n²) sur grandes bibliothèques)
        const htmlParts = [];
        list.forEach(alb => {
            const coverUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}${alb.mtime ? `&v=${Math.floor(alb.mtime)}` : ''}`;
            const yearStr = alb.year ? `<span>${escapeHtml(String(alb.year))}</span>` : "";
            const tracksStr = `${alb.tracks_count || 0} titre${alb.tracks_count > 1 ? "s" : ""}`;
            const albType = this.getAlbumType(alb);
            const badgeInfo = this.getAlbumTypeBadgeInfo(albType);
            const typeBadgeHtml = (albType && albType !== "album")
                ? `<span class="player-card-type-badge ${badgeInfo.class}">${badgeInfo.label}</span>`
                : "";
            const genreStr = (alb.genre || "").trim();
            const genreTagHtml = genreStr
                ? `<span class="player-card-genre-tag" title="Genre : ${escapeHtml(genreStr)}"><svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" class="genre-tag-icon"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg><span>${escapeHtml(genreStr)}</span></span>`
                : `<span class="player-card-genre-tag is-empty" title="Genre non renseigné"><span>Non classé</span></span>`;

            const hdTitle = (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("cdRip.hdBadgeTitle") !== "cdRip.hdBadgeTitle")
                ? window.I18n.tk("cdRip.hdBadgeTitle")
                : "FLAC sans perte";
            const hdBadgeHtml = alb.is_flac ? `<span class="hd-flac-badge" title="${escapeHtml(hdTitle)}">HD</span>` : "";

            htmlParts.push(`
                <div class="player-album-card" data-path="${escapeHtml(alb.path)}" title="${escapeHtml(alb.artist)} — ${escapeHtml(alb.title)}">
                    <div class="player-card-thumb-wrap">
                        ${typeBadgeHtml}
                        <div class="player-card-edit-overlay col-edit-only">
                            <button type="button" class="btn-card-edit-action is-folder" data-action="open-album-folder" title="Ouvrir le dossier">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
                            </button>
                            <button type="button" class="btn-card-edit-action is-cover" data-action="change-album-cover" title="Changer la jaquette">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>
                            </button>
                            <button type="button" class="btn-card-edit-action is-edit" data-action="edit-album" title="Éditer / Réorganiser cet album">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
                            </button>
                            <button type="button" class="btn-card-edit-action is-delete" data-action="delete-album" title="Supprimer cet album">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
                            </button>
                        </div>
                        <img class="player-card-thumb" src="${coverUrl}" alt="Cover" loading="lazy" onerror="window.handleCoverError(this);">
                        <div class="player-card-quick-actions">
                            <button type="button" class="btn-card-quick-action" data-action="shuffle-album" title="Lire cet album en mode aléatoire">
                                <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                            </button>
                            <button type="button" class="btn-card-quick-action" data-action="queue-album-next" title="Lire cet album ensuite (priorité immédiate)">
                                <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                            </button>
                            <button type="button" class="btn-card-quick-action" data-action="queue-album-end" title="Ajouter cet album à la file d'attente">
                                <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                            </button>
                            <button type="button" class="btn-card-quick-action" data-action="add-album-playlist" title="Ajouter tout cet album à une playlist">
                                <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            </button>
                        </div>
                        <button type="button" class="player-card-play-btn" title="Lire l'album immédiatement" data-action="play-album" data-path="${escapeHtml(alb.path)}">
                            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                        </button>
                    </div>
                    <div class="player-card-info">
                        <div class="player-card-title">${escapeHtml(alb.title)}</div>
                        <div class="player-card-genre">
                            ${genreTagHtml}
                        </div>
                        <div class="player-card-artist">${escapeHtml(alb.artist)}</div>
                        <div class="player-card-meta">
                            <span>${tracksStr}</span>
                            ${hdBadgeHtml}
                            ${yearStr}
                        </div>
                    </div>
                </div>
            `);
        });

        grid.innerHTML = htmlParts.join("");

        // OPT: Délégation d'événements — 1 seul listener permanent sur le grid
        // au lieu de recréer les listeners à chaque filtrage/recherche
        if (!grid._hasAlbumDelegation) {
            grid._hasAlbumDelegation = true;
            grid.addEventListener("click", (e) => {
                const card = e.target.closest(".player-album-card");
                if (!card) return;
                const p = card.getAttribute("data-path");
                if (!p) return;

                const actionEl = e.target.closest("[data-action]");
                const action = actionEl ? actionEl.getAttribute("data-action") : null;

                if (action === "play-album") {
                    e.stopPropagation();
                    if (!this.savedScrollPositions) this.savedScrollPositions = {};
                    this.savedScrollPositions[this.currentView || "albums"] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                    this.loadAlbum(p, { autoPlay: true, isCollection: this.librarySource === "library", switchView: false });
                    return;
                }
                if (action === "shuffle-album") {
                    e.stopPropagation();
                    if (!this.savedScrollPositions) this.savedScrollPositions = {};
                    this.savedScrollPositions[this.currentView || "albums"] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                    this.loadAlbum(p, { autoPlay: true, shuffle: true, isCollection: this.librarySource === "library", switchView: false });
                    return;
                }
                if (action === "queue-album-next") {
                    e.stopPropagation();
                    this.enqueueAlbum(p, true);
                    return;
                }
                if (action === "queue-album-end") {
                    e.stopPropagation();
                    this.enqueueAlbum(p, false);
                    return;
                }
                if (action === "add-album-playlist") {
                    e.stopPropagation();
                    const albData = (this.libraryAlbums || []).find(a => a.path === p);
                    openAddToPlaylistModal({
                        type: "album",
                        title: albData?.title || "Album",
                        artist: albData?.artist || "Artiste",
                        path: p,
                        tracks_count: albData?.tracks_count || 0,
                        cover_url: `/api/audio/cover?path=${encodeURIComponent(p)}`
                    });
                    return;
                }
                if (action === "open-album-folder") {
                    e.stopPropagation();
                    if (typeof window.openFolderInExplorer === "function") {
                        window.openFolderInExplorer(p);
                    }
                    return;
                }
                if (action === "change-album-cover") {
                    e.stopPropagation();
                    const albData = (this.libraryAlbums || []).find(a => a.path === p) || null;
                    if (window.CollectionEditMode && typeof window.CollectionEditMode.openChangeAlbumCoverModal === "function") {
                        window.CollectionEditMode.openChangeAlbumCoverModal(p, albData);
                    }
                    return;
                }
                if (action === "edit-album") {
                    e.stopPropagation();
                    if (window.CollectionEditMode) window.CollectionEditMode.openEditAlbumModal(p);
                    return;
                }
                if (action === "delete-album") {
                    e.stopPropagation();
                    const albData = (this.libraryAlbums || []).find(a => a.path === p);
                    if (window.CollectionEditMode) {
                        window.CollectionEditMode.confirmAndDelete({
                            path: p,
                            type: "album",
                            name: albData?.title || p.split(/[\\/]/).pop()
                        });
                    }
                    return;
                }

                // Clic sur la carte (hors boutons d'action) → ouvrir le détail
                if (!e.target.closest(".btn-card-quick-action") && !e.target.closest(".btn-card-edit-action") && !e.target.closest(".player-card-play-btn")) {
                    if (!this.savedScrollPositions) this.savedScrollPositions = {};
                    this.savedScrollPositions[this.currentView || "albums"] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                    this.openAlbumDetail(p);
                }
            });

            // OPT: Pré-fetch au survol posé (debounce 250ms pour ne pas saturer le CPU/réseau lors des balayages rapides de souris)
            let prefetchTimer = null;
            grid.addEventListener("mouseover", (e) => {
                const card = e.target.closest(".player-album-card");
                if (!card) return;
                const p = card.getAttribute("data-path");
                if (!p) return;
                if (this.albumInfoCache && this.albumInfoCache.has(p)) return;

                clearTimeout(prefetchTimer);
                prefetchTimer = setTimeout(() => {
                    if (!this.albumInfoCache) this.albumInfoCache = new Map();
                    if (this.albumInfoCache.has(p)) return;
                    fetch(`/api/album/info?path=${encodeURIComponent(p)}`)
                        .then(r => r.ok ? r.json() : null)
                        .then(info => { if (info) this.albumInfoCache.set(p, info); })
                        .catch(() => {});
                }, 250);
            });
        }
        this.updateScrollBounds();
    },

    async openAlbumDetail(albumPath, forceRefresh = false, preserveScroll = false) {
        if (!albumPath) return;

        const isSameAlbumAlreadyOpen = Boolean(this.isAlbumDetailOpen && this.detailAlbumPath === albumPath);
        const currentDetailScrollY = (isSameAlbumAlreadyOpen || preserveScroll)
            ? ((typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0))
            : 0;

        // Mémoriser la position exacte de la grille UNIQUEMENT si le détail n'était pas déjà ouvert !
        if (!this.isAlbumDetailOpen) {
            if (!this.savedScrollPositions) this.savedScrollPositions = {};
            this.savedScrollPositions["albums"] = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
        }

        this.isAlbumDetailOpen = true;
        this.detailAlbumPath = albumPath;
        this.detailAlbumTitle = null;
        this.detailAlbumArtist = null;
        this.detailAlbumTracksCount = 0;
        this.updateDetailContextBar();
        this.updateActiveFilterBanner();

        // Masquer la barre de recherche/tri de la collection pour harmoniser avec la vue Tout
        const toolbar = document.getElementById("player-toolbar-row");
        if (toolbar) toolbar.style.display = "none";
        if (typeof syncPlayerControlsHeight === "function") syncPlayerControlsHeight();

        const gridView = document.getElementById("player-albums-grid");
        const detailView = document.getElementById("player-album-detail-view");
        const detailBlock = document.getElementById("player-album-detail-block");

        if (forceRefresh && this.albumInfoCache) {
            this.albumInfoCache.delete(albumPath);
        }

        // 1. Chercher dans le cache mémoire AudioPlayer ou synthétiser depuis allCatalog
        const normAlbPath = typeof this._normTrackPath === "function" ? this._normTrackPath(albumPath) : String(albumPath || "");
        let info = (!forceRefresh && this.albumInfoCache) ? this.albumInfoCache.get(albumPath) : null;
        if (!info && !forceRefresh && this.albumInfoCache && normAlbPath) {
            for (const [k, v] of this.albumInfoCache.entries()) {
                if ((typeof this._normTrackPath === "function" ? this._normTrackPath(k) : k) === normAlbPath) {
                    info = v;
                    break;
                }
            }
        }
        if (!info && !forceRefresh && this.allCatalog && Array.isArray(this.allCatalog.albums)) {
            const foundAlb = this.allCatalog.albums.find(a => a && (a.path === albumPath || (normAlbPath && typeof this._normTrackPath === "function" && this._normTrackPath(a.path) === normAlbPath)));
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

        // Si non présent en cache mémoire ou forceRefresh, afficher le spinner de chargement si bloc vide
        if (!info) {
            if (gridView) gridView.style.display = "none";
            if (detailView) detailView.style.display = "block";
            if (detailBlock && (!forceRefresh || !detailBlock.firstElementChild)) {
                detailBlock.innerHTML = `
                    <div style="padding: 60px 20px; text-align: center;">
                        <div class="spinner"></div>
                        <p class="text-muted" style="margin-top: 14px; font-size: 0.9rem;">Chargement des pistes de l'album...</p>
                    </div>
                `;
                this.cancelPendingScrolls();
                this.restoreScrollPosition(0);
            }

            try {
                const res = await fetch(`/api/album/info?path=${encodeURIComponent(albumPath)}${forceRefresh ? '&force=1' : ''}`);
                if (res.ok) {
                    info = await res.json();
                    if (!this.albumInfoCache) this.albumInfoCache = new Map();
                    this.albumInfoCache.set(albumPath, info);
                }
            } catch (err) {
                console.error("Erreur chargement détail album:", err);
            }
        }

        // Si l'utilisateur a fermé ou changé d'album entre-temps
        if (!this.isAlbumDetailOpen || this.detailAlbumPath !== albumPath) return;

        if (!info) {
            if (detailBlock) {
                detailBlock.innerHTML = `
                    <div style="padding: 40px 20px; text-align: center;">
                        <p class="text-danger" style="font-weight: 600;">Impossible de charger cet album.</p>
                        <button type="button" class="btn btn-secondary btn-sm" onclick="window.AudioPlayer && window.AudioPlayer.closeAlbumDetail()">
                            ← Revenir aux Albums
                        </button>
                    </div>
                `;
            }
            return;
        }

        const albMatch = this.libraryAlbums
            ? this.libraryAlbums.find(a => a && (a.path === albumPath || (normAlbPath && typeof this._normTrackPath === "function" && this._normTrackPath(a.path) === normAlbPath)))
            : null;
        if (albMatch && info) {
            if (albMatch.year && (!info.year || info.year !== albMatch.year)) info.year = albMatch.year;
            if (albMatch.genre && (!info.genre || info.genre !== albMatch.genre)) info.genre = albMatch.genre;
            if (albMatch.artist && (!info.album_artist || info.album_artist !== albMatch.artist)) info.album_artist = albMatch.artist;
            if (albMatch.title && (!info.album_name || info.album_name !== albMatch.title)) info.album_name = albMatch.title;
        }

        if (gridView) gridView.style.display = "none";
        if (detailView) detailView.style.display = "block";

        // Construction du rendu
        const folderName = albumPath.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "Album";
        const albumTitle = (albMatch && albMatch.title) || info.album_name || folderName;
        const albumArtist = (albMatch && albMatch.artist) || info.album_artist || "Artiste inconnu";
        const effectiveYear = (albMatch && albMatch.year) || (info && info.year) || "";
        const coverUrl = (albMatch && albMatch.cover_url) || (info && info.cover_url) || `/api/audio/cover?path=${encodeURIComponent(albumPath)}${albMatch && albMatch.mtime ? `&v=${Math.floor(albMatch.mtime)}` : ''}`;
        const rawTracks = (info.tracks || []).slice().sort((a, b) => {
            const da = parseInt(a.disc_number, 10) || 1;
            const db = parseInt(b.disc_number, 10) || 1;
            if (da !== db) return da - db;
            const na = parseInt(a.track_number, 10) || 0;
            const nb = parseInt(b.track_number, 10) || 0;
            if (na !== nb) return na - nb;
            return String(a.filename || a.title || "").localeCompare(String(b.filename || b.title || ""));
        });

        const distinctDiscs = new Set(rawTracks.map(t => parseInt(t.disc_number, 10) || 1));
        const maxDiscNum = rawTracks.reduce((m, t) => Math.max(m, parseInt(t.disc_number, 10) || 1), 1);
        const isMultiDisc = distinctDiscs.size > 1 || maxDiscNum > 1;
        const discsCountNum = Math.max(distinctDiscs.size, maxDiscNum);

        this.detailAlbumTitle = albumTitle;
        this.detailAlbumArtist = albumArtist;
        this.detailAlbumTracksCount = rawTracks.length;
        this.updateDetailContextBar();

        const firstFormat = (rawTracks[0] && (rawTracks[0].format || (rawTracks[0].filepath && rawTracks[0].filepath.split('.').pop()))) || "M4A";
        const yearStr = effectiveYear ? `${escapeHtml(String(effectiveYear))} • ` : "";
        const discsPrefix = isMultiDisc
            ? `${escapeHtml(
                (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("collection.discsCount", { count: discsCountNum }) !== "collection.discsCount")
                    ? window.I18n.tk("collection.discsCount", { count: discsCountNum })
                    : `${discsCountNum} disques`
            )} • `
            : "";
        const tracksCountStr = `${discsPrefix}${rawTracks.length} titre${rawTracks.length > 1 ? "s" : ""}`;
        const isPlayingThisAlbum = this.isAlbumCurrentlyActive(albumPath);

        if (this.currentAlbum && this.currentAlbum.path === albumPath) {
            if (effectiveYear) this.currentAlbum.year = effectiveYear;
            if (albumTitle) this.currentAlbum.title = albumTitle;
            if (albumArtist) this.currentAlbum.artist = albumArtist;
            if (typeof this.updatePlayerBarUI === "function") this.updatePlayerBarUI();
        }

        // OPT: Array.push + join au lieu de concaténation string (évite la pression O(n²))
        const trackParts = [];
        let lastRenderedDisc = null;
        rawTracks.forEach((trk, trkIdx) => {
            if (isMultiDisc) {
                const curDisc = parseInt(trk.disc_number, 10) || 1;
                if (curDisc !== lastRenderedDisc) {
                    lastRenderedDisc = curDisc;
                    const discTxt = (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("collection.discLabel", { n: curDisc }) !== "collection.discLabel")
                        ? window.I18n.tk("collection.discLabel", { n: curDisc })
                        : `Disque ${curDisc}`;
                    trackParts.push(`<div class="player-disc-separator" data-disc-num="${curDisc}"><span>${escapeHtml(discTxt)}</span></div>`);
                }
            }
            const trkPath = trk.filepath || trk.path || (albumPath && trk.filename ? `${albumPath}\\${trk.filename}` : "");
            const isThisTrackPlaying = this.isTrackCurrentlyPlaying({
                trackPath: trkPath,
                albumPath: albumPath,
                trackIndex: trkIdx,
                title: trk.title || trk.filename || ""
            });
            const numStr = trk.track_number ? String(trk.track_number).padStart(2, '0') : String(trkIdx + 1).padStart(2, '0');
            const ext = (trk.format || (trk.filepath ? trk.filepath.split('.').pop() : "M4A")).toUpperCase();

            trackParts.push(`
                <div class="player-track-item ${isThisTrackPlaying ? "active" : ""}" data-trk-idx="${trkIdx}" data-alb-path="${escapeHtml(albumPath)}" data-track-path="${escapeHtml(trkPath)}">
                    <div class="player-track-item-left">
                        <span class="player-equalizer-bars" style="display: ${isThisTrackPlaying && this.isPlaying ? "inline-flex" : "none"};">
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                        </span>
                        <span class="player-track-item-num">${numStr}</span>
                        <span class="player-track-item-title" title="${escapeHtml(trk.title || trk.filename || 'Piste')}">${escapeHtml(trk.title || trk.filename || 'Piste')}</span>
                    </div>
                    <div class="player-track-actions">
                        <button type="button" class="btn-track-action btn-detail-trk-play" title="Lire immédiatement ce morceau">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            <span>Lire</span>
                        </button>
                        <button type="button" class="btn-track-action btn-detail-trk-next" title="Lire ce titre ensuite (priorité)">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                            <span>Ensuite</span>
                        </button>
                        <button type="button" class="btn-track-action btn-detail-trk-enqueue" title="Ajouter à la file d'attente">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                            <span>+ File</span>
                        </button>
                        ${(window.LocalMixManager && window.LocalMixManager.isLocalAudioTrack(Object.assign({}, trk, { filepath: trkPath, path: trkPath }))) ? window.LocalMixManager.buildStartMixButtonHtml("btn-detail-trk-mix", "", 12) : ""}
                        <button type="button" class="btn-track-action btn-detail-trk-playlist" title="Ajouter ce morceau à une playlist">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            <span>+ Playlist</span>
                        </button>
                        <button type="button" class="btn-track-action col-order-btn btn-detail-trk-up col-edit-only" title="Monter cette piste" ${trkIdx === 0 ? "disabled" : ""}>▲</button>
                        <button type="button" class="btn-track-action col-order-btn btn-detail-trk-down col-edit-only" title="Descendre cette piste" ${trkIdx === rawTracks.length - 1 ? "disabled" : ""}>▼</button>
                        <button type="button" class="btn-track-action col-edit-btn btn-detail-trk-edit col-edit-only" title="Renommer / déplacer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""}</button>
                        <button type="button" class="btn-track-action col-delete-btn btn-detail-trk-delete col-edit-only" title="Supprimer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                    </div>
                    <span class="dense-track-format">${escapeHtml(this.formatTrackBadge(trk))}</span>
                    <span class="player-track-item-dur">${escapeHtml(trk.duration || "--:--")}</span>
                </div>
            `);
        });
        const tracksHtml = trackParts.join("");

        const albObj = albMatch || (this.libraryAlbums ? this.libraryAlbums.find(a => a.path === albumPath) : null);
        const albType = this.getAlbumType(albObj || { title: albumTitle, path: albumPath, tracks: rawTracks });
        const badgeInfo = this.getAlbumTypeBadgeInfo(albType);
        const albumGenre = ((albMatch && albMatch.genre) || (info && info.genre) || (albObj && albObj.genre) || (rawTracks[0] && rawTracks[0].genre) || "").trim();
        const genreTagHtml = albumGenre
            ? `<span class="player-card-genre-tag" title="Genre : ${escapeHtml(albumGenre)}"><svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" class="genre-tag-icon"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg><span>${escapeHtml(albumGenre)}</span></span>`
            : "";

        if (this.currentAlbum && this.currentAlbum.path === albumPath && albumGenre) {
            this.currentAlbum.genre = albumGenre;
        }

        if (detailBlock) {
            detailBlock.innerHTML = `
                <div class="player-all-album-block ${isPlayingThisAlbum ? "is-active-album" : ""}" data-alb-path="${escapeHtml(albumPath)}">
                    <!-- Volet Gauche : Pochette & Métadonnées Album -->
                    <div class="all-album-sidebar">
                        <div class="all-album-cover-box">
                            <img class="all-album-cover-img" src="${coverUrl}" alt="Cover" onerror="window.handleCoverError(this);">
                            <div class="player-format-badge">${escapeHtml(firstFormat)}</div>
                        </div>
                        <div class="all-album-meta-info">
                            <div class="all-album-title" title="${escapeHtml(albumTitle)}">${escapeHtml(albumTitle)}</div>
                            <div class="all-album-artist" title="${escapeHtml(albumArtist)}">${escapeHtml(albumArtist)}</div>
                            <div class="all-album-submeta">
                                <span class="player-type-badge-inline ${badgeInfo.class}">${badgeInfo.label}</span>
                                ${genreTagHtml}
                                <span>${yearStr}${tracksCountStr}</span>
                            </div>
                        </div>
                        <div class="all-album-actions">
                            <button type="button" class="btn-all-action btn-all-action-play btn-detail-alb-play" title="Lire tout l'album">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                                <span>Lire tout</span>
                            </button>
                            <button type="button" class="btn-all-action btn-detail-alb-shuffle" title="Lire l'album en mode aléatoire">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                                <span>Aléatoire</span>
                            </button>
                            <button type="button" class="btn-all-action btn-detail-alb-next" title="Lire l'album ensuite en tête de file">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                                <span>Ensuite</span>
                            </button>
                            <button type="button" class="btn-all-action btn-detail-alb-queue" title="Ajouter tout l'album à la file">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                                <span>+ File</span>
                            </button>
                            <button type="button" class="btn-all-action btn-detail-alb-playlist" title="Ajouter tout cet album à une playlist">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                                <span>${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("plus", 13) : ""} Playlist</span>
                            </button>
                            <button type="button" class="btn-all-action is-col-folder btn-detail-alb-folder col-edit-only" title="Ouvrir le dossier">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
                                <span>Ouvrir le dossier</span>
                            </button>
                            <button type="button" class="btn-all-action is-col-cover btn-detail-alb-cover col-edit-only" title="Changer la jaquette de cet album">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>
                                <span>Changer la jaquette</span>
                            </button>
                            <button type="button" class="btn-all-action is-col-edit btn-detail-alb-edit col-edit-only" title="Éditer et réorganiser cet album">
                                <span>${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""} Éditer / Réorganiser</span>
                            </button>
                            <button type="button" class="btn-all-action is-col-delete btn-detail-alb-delete col-edit-only" title="Supprimer cet album du disque">
                                <span>${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""} Supprimer</span>
                            </button>
                        </div>
                    </div>

                    <!-- Volet Droit : Tracklist Complète Défilante -->
                    <div class="all-album-tracks player-tracklist-col">
                        ${tracksHtml}
                    </div>
                </div>
            `;

            if (isSameAlbumAlreadyOpen || preserveScroll) {
                this.restoreScrollPosition(currentDetailScrollY);
            } else if (isPlayingThisAlbum) {
                this.scrollToActiveTrack(true);
            } else {
                this.cancelPendingScrolls();
                this.restoreScrollPosition(0);
            }

            // OPT: Délégation d'événements — 1 seul listener sur le container
            // au lieu de N listeners sur N boutons (évite la pression GC)
            const block = detailBlock.querySelector(".player-all-album-block");
            if (block) {
                block.addEventListener("click", (e) => {
                    e.stopPropagation();

                    // --- Boutons d'action Album ---
                    if (e.target.closest(".btn-detail-alb-play")) {
                        this.loadAlbum(albumPath, { autoPlay: true, startTrackIndex: 0, isCollection: (this.librarySource === "library"), switchView: false });
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-shuffle")) {
                        this.loadAlbum(albumPath, { autoPlay: true, shuffle: true, isCollection: (this.librarySource === "library"), switchView: false });
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-next")) {
                        this.enqueueAlbum(albumPath, true);
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-queue")) {
                        this.enqueueAlbum(albumPath, false);
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-playlist")) {
                        if (typeof openAddToPlaylistModal === "function") {
                            openAddToPlaylistModal({
                                type: "album",
                                title: albumTitle,
                                artist: albumArtist,
                                path: albumPath,
                                tracks_count: rawTracks.length,
                                cover_url: coverUrl
                            });
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-folder")) {
                        if (typeof window.openFolderInExplorer === "function") {
                            window.openFolderInExplorer(albumPath);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-cover")) {
                        if (window.CollectionEditMode && typeof window.CollectionEditMode.openChangeAlbumCoverModal === "function") {
                            window.CollectionEditMode.openChangeAlbumCoverModal(albumPath, {
                                path: albumPath,
                                title: albumTitle,
                                artist: albumArtist,
                                cover_url: coverUrl
                            });
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-edit")) {
                        if (window.CollectionEditMode) window.CollectionEditMode.openEditAlbumModal(albumPath);
                        return;
                    }
                    if (e.target.closest(".btn-detail-alb-delete")) {
                        if (window.CollectionEditMode) {
                            window.CollectionEditMode.confirmAndDelete({
                                path: albumPath,
                                type: "album",
                                name: albumTitle
                            });
                        }
                        return;
                    }

                    // --- Boutons d'action Piste ---
                    const trackItem = e.target.closest(".player-track-item");
                    if (!trackItem) return;
                    const trkIdx = parseInt(trackItem.getAttribute("data-trk-idx"), 10);

                    if (e.target.closest(".btn-detail-trk-up")) {
                        if (window.CollectionEditMode) window.CollectionEditMode.moveTrackOrderQuick(albumPath, trkIdx, -1);
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-down")) {
                        if (window.CollectionEditMode) window.CollectionEditMode.moveTrackOrderQuick(albumPath, trkIdx, 1);
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-edit")) {
                        if (rawTracks[trkIdx] && window.CollectionEditMode) {
                            window.CollectionEditMode.openEditTrackModal(rawTracks[trkIdx], {
                                title: albumTitle,
                                artist: albumArtist,
                                year: effectiveYear,
                                genre: albumGenre,
                                path: albumPath
                            });
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-delete")) {
                        if (rawTracks[trkIdx] && window.CollectionEditMode) {
                            const trk = rawTracks[trkIdx];
                            const fp = trk.filepath || trk.path || (albumPath && trk.filename ? `${albumPath}\\${trk.filename}` : "");
                            window.CollectionEditMode.confirmAndDelete({
                                path: fp,
                                type: "track",
                                name: trk.title || trk.filename || "Titre"
                            });
                        }
                        return;
                    }

                    const isDetailPlaylistSynced = () => Boolean(
                        this.currentAlbum
                        && this.currentAlbum.path === albumPath
                        && this.activeAlbumPath === albumPath
                        && Array.isArray(this.playlist)
                        && this.playlist.length === rawTracks.length
                        && rawTracks.every((rt, i) => {
                            const pt = this.playlist[i];
                            if (!pt) return false;
                            const rp = this._normTrackPath(rt.filepath || rt.path || "");
                            const pp = this._normTrackPath(pt.filepath || pt.path || "");
                            return rp === pp
                                && String(pt.title || "").trim() === String(rt.title || "").trim()
                                && String(pt.track_number || "").trim() === String(rt.track_number || "").trim();
                        })
                    );

                    if (e.target.closest(".btn-detail-trk-play")) {
                        if (isDetailPlaylistSynced()) {
                            const playIt = () => {
                                this.playTrackAtIndex(trkIdx);
                                if (typeof this.switchToNowPlayingIfNotInAllView === "function") this.switchToNowPlayingIfNotInAllView();
                            };
                            if (window.LocalMixManager) window.LocalMixManager.confirmInterruptIfNeeded(playIt);
                            else playIt();
                        } else {
                            this.loadAlbum(albumPath, { autoPlay: true, startTrackIndex: trkIdx, isCollection: (this.librarySource === "library"), switchView: false });
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-next")) {
                        if (rawTracks[trkIdx]) {
                            this.enqueueTrack(rawTracks[trkIdx], { title: albumTitle, artist: albumArtist, path: albumPath }, true);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-enqueue")) {
                        if (rawTracks[trkIdx]) {
                            this.enqueueTrack(rawTracks[trkIdx], { title: albumTitle, artist: albumArtist, path: albumPath }, false);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-mix")) {
                        e.stopPropagation();
                        if (rawTracks[trkIdx] && window.LocalMixManager) {
                            const trk = rawTracks[trkIdx];
                            const fp = trk.filepath || trk.path || (albumPath && trk.filename ? `${albumPath}\\${trk.filename}` : "");
                            window.LocalMixManager.startMixFromTrack(
                                Object.assign({}, trk, { filepath: fp, path: fp }),
                                { title: albumTitle, artist: albumArtist, year: effectiveYear, genre: albumGenre, path: albumPath, cover_url: coverUrl }
                            );
                        }
                        return;
                    }
                    if (e.target.closest(".btn-detail-trk-playlist")) {
                        if (rawTracks[trkIdx]) {
                            const trk = rawTracks[trkIdx];
                            if (typeof openAddToPlaylistModal === "function") {
                                openAddToPlaylistModal({
                                    type: trk.type === "video" ? "video" : "audio",
                                    title: trk.title || trk.filename || "Piste",
                                    artist: trk.artist || albumArtist || "Artiste",
                                    duration: trk.duration_seconds || trk.duration || 0,
                                    path: trk.path || (albumPath ? `${albumPath}\\${trk.filename}` : trk.filename),
                                    album_title: albumTitle,
                                    cover_url: coverUrl
                                });
                            }
                        }
                        return;
                    }

                    // Clic direct sur la ligne de piste (hors boutons)
                    if (!e.target.closest(".btn-track-action")) {
                        if (isDetailPlaylistSynced()) {
                            const playIt = () => {
                                this.playTrackAtIndex(trkIdx);
                                if (typeof this.switchToNowPlayingIfNotInAllView === "function") this.switchToNowPlayingIfNotInAllView();
                            };
                            if (window.LocalMixManager) window.LocalMixManager.confirmInterruptIfNeeded(playIt);
                            else playIt();
                        } else {
                            this.loadAlbum(albumPath, { autoPlay: true, startTrackIndex: trkIdx, isCollection: (this.librarySource === "library"), switchView: false });
                        }
                    }
                });
            }
        }
        this.updateScrollBounds();
    },

    closeAlbumDetail(restoreScroll = true) {
        if (!this.isAlbumDetailOpen) return;
        this.isAlbumDetailOpen = false;
        this._followingNowPlayingDetail = false;
        this.detailAlbumPath = null;
        this.detailAlbumTitle = null;
        this.detailAlbumArtist = null;
        this.detailAlbumTracksCount = 0;
        const gridView = document.getElementById("player-albums-grid");
        const detailView = document.getElementById("player-album-detail-view");
        if (detailView) detailView.style.display = "none";
        if (gridView) gridView.style.display = "grid";

        // Réafficher la barre de recherche/tri pour la grille des albums
        const toolbar = document.getElementById("player-toolbar-row");
        if (toolbar && this.currentView === "albums") toolbar.style.display = "flex";
        this.updateDetailContextBar();
        this.updateActiveFilterBanner();
        if (typeof syncPlayerControlsHeight === "function") syncPlayerControlsHeight();

        if (restoreScroll) {
            const savedY = (this.savedScrollPositions && typeof this.savedScrollPositions["albums"] === "number")
                ? this.savedScrollPositions["albums"]
                : 0;
            this.restoreScrollPosition(savedY);
        }
    },

    _buildEntityCoverThumbHtml(covers, fallbackHtml, roleClass = "", label = "") {
        const list = Array.isArray(covers) ? covers.filter(Boolean) : [];
        const altSafe = escapeHtml(label || "");
        if (list.length >= 4) {
            const imgs = list.slice(0, 4).map(url =>
                `<img src="${escapeHtml(url)}" alt="${altSafe}" loading="lazy" decoding="async" onerror="window.handleCoverError(this);">`
            ).join("");
            return `<div class="player-entity-thumb ${roleClass} mosaic-4">${imgs}</div>`;
        }
        if (list.length >= 2) {
            const imgs = list.slice(0, 2).map(url =>
                `<img src="${escapeHtml(url)}" alt="${altSafe}" loading="lazy" decoding="async" onerror="window.handleCoverError(this);">`
            ).join("");
            return `<div class="player-entity-thumb ${roleClass} mosaic-2">${imgs}</div>`;
        }
        if (list.length === 1) {
            return `<div class="player-entity-thumb ${roleClass} mosaic-1"><img src="${escapeHtml(list[0])}" alt="${altSafe}" loading="lazy" decoding="async" onerror="window.handleCoverError(this);"></div>`;
        }
        return `<div class="player-entity-thumb ${roleClass} is-fallback">${fallbackHtml}</div>`;
    },

    renderArtistsGrid() {
        const grid = document.getElementById("player-artists-grid");
        const counter = document.getElementById("player-count-indicator");
        if (!grid) return;

        try {
            const currentCols = localStorage.getItem("ytm_artists_cols") || "4";
            grid.classList.toggle("cols-3", currentCols === "3");
        } catch (_) {}

        // Regrouper par artiste (avec jusqu'à 4 pochettes en cache pour la mini-vignette visuelle)
        const artistMap = new Map();
        this.libraryAlbums.forEach(alb => {
            const art = (alb.artist || "Artiste inconnu").trim();
            if (!artistMap.has(art)) {
                artistMap.set(art, { name: art, albumCount: 0, trackCount: 0, covers: [] });
            }
            const data = artistMap.get(art);
            data.albumCount += 1;
            data.trackCount += (alb.tracks_count || 0);
            if (data.covers.length < 4 && alb.has_cover !== false && (alb.cover_url || alb.path)) {
                const cUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}${alb.mtime ? `&v=${Math.floor(alb.mtime)}` : ''}`;
                if (cUrl && !data.covers.includes(cUrl)) {
                    data.covers.push(cUrl);
                }
            }
        });

        let artists = Array.from(artistMap.values());

        // Filtrage recherche
        if (this.searchFilter && this.searchFilter.trim()) {
            const q = this.searchFilter.toLowerCase().trim();
            artists = artists.filter(a => a.name.toLowerCase().includes(q));
        }

        // Tri selon le mode sélectionné
        const artSort = this.sortModeArtists || "name-asc";
        artists.sort((a, b) => {
            const nameA = a.name.toLowerCase();
            const nameB = b.name.toLowerCase();
            switch (artSort) {
                case "name-asc":
                    return nameA.localeCompare(nameB);
                case "name-desc":
                    return nameB.localeCompare(nameA);
                case "albums-desc":
                    return (b.albumCount - a.albumCount) || nameA.localeCompare(nameB);
                case "albums-asc":
                    return (a.albumCount - b.albumCount) || nameA.localeCompare(nameB);
                case "tracks-desc":
                    return (b.trackCount - a.trackCount) || nameA.localeCompare(nameB);
                default:
                    return nameA.localeCompare(nameB);
            }
        });

        if (counter) {
            counter.textContent = `${artists.length} artiste${artists.length > 1 ? "s" : ""}`;
        }

        if (artists.length === 0) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("artists", 40) : ""}</div>
                    <h4 style="margin-bottom: 6px;">Aucun artiste trouvé</h4>
                    <p class="text-muted" style="font-size: 0.85rem;">Aucun artiste ne correspond aux critères.</p>
                </div>
            `;
            return;
        }

        const editIconSvg = (typeof window.getUiIconSvg === "function" && window.getUiIconSvg("edit", 13)) || "";
        const trashIconSvg = (typeof window.getUiIconSvg === "function" && window.getUiIconSvg("trash", 13)) || "✕";

        const htmlParts = [];
        artists.forEach(art => {
            const initials = art.name.substring(0, 2).toUpperCase();
            const thumbHtml = this._buildEntityCoverThumbHtml(art.covers, `<span>${escapeHtml(initials)}</span>`, "player-artist-avatar", art.name);
            htmlParts.push(`
                <div class="player-artist-card" data-artist="${escapeHtml(art.name)}">
                    ${thumbHtml}
                    <div class="player-artist-info">
                        <div class="player-artist-name" title="${escapeHtml(art.name)}">${escapeHtml(art.name)}</div>
                        <div class="player-artist-count">${art.albumCount} album${art.albumCount > 1 ? "s" : ""} • ${art.trackCount} titre${art.trackCount > 1 ? "s" : ""}</div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 4px; margin-left: 4px;">
                        <button type="button" class="btn-artist-shuffle" title="Lire la discographie de « ${escapeHtml(art.name)} » en aléatoire" data-artist="${escapeHtml(art.name)}">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor">
                                <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                            </svg>
                        </button>
                        <button type="button" class="btn-artist-search-online" title="Rechercher les nouveautés de « ${escapeHtml(art.name)} » en ligne (Mode Artiste strict & Non possédés)" data-artist="${escapeHtml(art.name)}">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor">
                                <path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>
                            </svg>
                        </button>
                        <button type="button" class="btn-entity-edit btn-artist-edit col-edit-only" title="Renommer « ${escapeHtml(art.name)} »" data-artist="${escapeHtml(art.name)}">${editIconSvg}</button>
                        <button type="button" class="btn-entity-delete btn-artist-delete col-edit-only" title="Supprimer « ${escapeHtml(art.name)} » et tous ses albums" data-artist="${escapeHtml(art.name)}">${trashIconSvg}</button>
                    </div>
                </div>
            `);
        });

        grid.innerHTML = htmlParts.join("");

        // OPT: Délégation d'événements — 1 seul listener permanent sur la grille artistes
        if (!grid._hasArtistDelegation) {
            grid._hasArtistDelegation = true;
            grid.addEventListener("click", (e) => {
                const card = e.target.closest(".player-artist-card");
                if (!card) return;
                const artName = card.getAttribute("data-artist");
                if (!artName) return;

                if (e.target.closest(".btn-artist-shuffle")) {
                    e.stopPropagation();
                    this.playFilteredCollection({ artist: artName, shuffle: true });
                    return;
                }

                if (e.target.closest(".btn-artist-search-online")) {
                    e.stopPropagation();
                    if (window.isPartyLockActive) return;
                    if (typeof window.searchArtistStrictUnowned === "function") {
                        window.searchArtistStrictUnowned(artName);
                    }
                    return;
                }
                if (e.target.closest(".btn-artist-edit")) {
                    e.stopPropagation();
                    if (window.CollectionEditMode) window.CollectionEditMode.openRenameArtistModal(artName);
                    return;
                }
                if (e.target.closest(".btn-artist-delete")) {
                    e.stopPropagation();
                    if (window.CollectionEditMode) {
                        window.CollectionEditMode.confirmAndDelete({
                            type: "artist",
                            artistName: artName,
                            name: artName
                        });
                    }
                    return;
                }

                this.selectedArtistFilter = artName;
                this.selectedGenreFilter = null;
                this.setView("albums");
            });
        }
        this.updateScrollBounds();
    },

    renderGenresGrid() {
        const grid = document.getElementById("player-genres-grid");
        const counter = document.getElementById("player-count-indicator");
        if (!grid) return;

        // Appliquer la densité sauvegardée (colonnes)
        let savedCols = "4";
        try {
            savedCols = localStorage.getItem("ytm_artists_cols") || "4";
        } catch (_) {}
        if (savedCols === "3") {
            grid.classList.add("cols-3");
        } else {
            grid.classList.remove("cols-3");
        }

        // Regrouper par genre (avec jusqu'à 4 pochettes en cache pour la mini-vignette visuelle)
        const genreMap = new Map();
        this.libraryAlbums.forEach(alb => {
            let g = (alb.genre || "").trim();
            if (!g) g = "Non classé";
            if (!genreMap.has(g)) {
                genreMap.set(g, { name: g, albumCount: 0, trackCount: 0, covers: [] });
            }
            const gData = genreMap.get(g);
            gData.albumCount += 1;
            gData.trackCount += (alb.tracks_count || (alb.tracks ? alb.tracks.length : 0));
            if (gData.covers.length < 4 && alb.has_cover !== false && (alb.cover_url || alb.path)) {
                const cUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}${alb.mtime ? `&v=${Math.floor(alb.mtime)}` : ''}`;
                if (cUrl && !gData.covers.includes(cUrl)) {
                    gData.covers.push(cUrl);
                }
            }
        });

        let genres = Array.from(genreMap.values());

        // Filtrage recherche
        if (this.searchFilter && this.searchFilter.trim()) {
            const q = this.searchFilter.toLowerCase().trim();
            genres = genres.filter(g => g.name.toLowerCase().includes(q));
        }

        // Tri selon le mode sélectionné
        const genSort = this.sortModeGenres || "albums-desc";
        genres.sort((a, b) => {
            const nameA = a.name.toLowerCase();
            const nameB = b.name.toLowerCase();
            switch (genSort) {
                case "albums-desc":
                    return (b.albumCount - a.albumCount) || nameA.localeCompare(nameB);
                case "albums-asc":
                    return (a.albumCount - b.albumCount) || nameA.localeCompare(nameB);
                case "tracks-desc":
                    return (b.trackCount - a.trackCount) || nameA.localeCompare(nameB);
                case "name-asc":
                    return nameA.localeCompare(nameB);
                case "name-desc":
                    return nameB.localeCompare(nameA);
                default:
                    return (b.albumCount - a.albumCount) || nameA.localeCompare(nameB);
            }
        });

        if (counter) {
            counter.textContent = `${genres.length} genre${genres.length > 1 ? "s" : ""}`;
        }

        if (genres.length === 0) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 40) : ""}</div>
                    <h4 style="margin-bottom: 6px;">Aucun genre trouvé</h4>
                    <p class="text-muted" style="font-size: 0.85rem;">Aucun genre disponible.</p>
                </div>
            `;
            return;
        }

        const genreFallbackIcon = (typeof window.getUiIconSvg === "function" && window.getUiIconSvg("genres", 20))
            || `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L3 13V4a1 1 0 0 1 1-1h9l7.59 7.59a2 2 0 0 1 0 2.82z"/><circle cx="7.5" cy="7.5" r="1.2"/></svg>`;
        const editIconSvg = (typeof window.getUiIconSvg === "function" && window.getUiIconSvg("edit", 13)) || "";

        const htmlParts = [];
        genres.forEach(g => {
            const isUnclassified = g.name.toLowerCase() === "non classé" || g.name.toLowerCase() === "unclassified";
            const thumbHtml = this._buildEntityCoverThumbHtml(g.covers, genreFallbackIcon, "player-genre-avatar", g.name);
            htmlParts.push(`
                <div class="player-genre-card" data-genre="${escapeHtml(g.name)}">
                    ${thumbHtml}
                    <div class="player-genre-info">
                        <div class="player-genre-name" title="${escapeHtml(g.name)}">${escapeHtml(g.name)}</div>
                        <div class="player-genre-count">${g.albumCount} album${g.albumCount > 1 ? "s" : ""}${g.trackCount ? ` • ${g.trackCount} titre${g.trackCount > 1 ? "s" : ""}` : ""}</div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 4px; margin-left: 4px;">
                        <button type="button" class="btn-genre-shuffle" title="Lire le genre « ${escapeHtml(g.name)} » en aléatoire" data-genre="${escapeHtml(g.name)}">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor">
                                <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                            </svg>
                        </button>
                        ${!isUnclassified ? `
                        <button type="button" class="btn-genre-search-online" title="Rechercher des albums de genre « ${escapeHtml(g.name)} » en ligne (Albums & Non possédés)" data-genre="${escapeHtml(g.name)}">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor">
                                <path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>
                            </svg>
                        </button>
                        ` : ''}
                        <button type="button" class="btn-entity-edit btn-genre-edit col-edit-only" title="Renommer / attribuer le genre « ${escapeHtml(g.name)} »" data-genre="${escapeHtml(g.name)}">${editIconSvg}</button>
                    </div>
                </div>
            `);
        });

        grid.innerHTML = htmlParts.join("");

        // OPT: Délégation d'événements — 1 seul listener permanent sur la grille genres
        if (!grid._hasGenreDelegation) {
            grid._hasGenreDelegation = true;
            grid.addEventListener("click", (e) => {
                const card = e.target.closest(".player-genre-card");
                if (!card) return;
                const gName = card.getAttribute("data-genre");
                if (!gName) return;

                if (e.target.closest(".btn-genre-shuffle")) {
                    e.stopPropagation();
                    this.playFilteredCollection({ genre: gName, shuffle: true });
                    return;
                }

                if (e.target.closest(".btn-genre-search-online")) {
                    e.stopPropagation();
                    if (window.isPartyLockActive) return;
                    if (typeof window.searchGenreOnline === "function") {
                        window.searchGenreOnline(gName);
                    }
                    return;
                }
                if (e.target.closest(".btn-genre-edit")) {
                    e.stopPropagation();
                    if (window.CollectionEditMode) window.CollectionEditMode.openRenameGenreModal(gName);
                    return;
                }

                this.selectedGenreFilter = gName;
                this.selectedArtistFilter = null;
                this.setView("albums");
            });
        }
        this.updateScrollBounds();
    },
});
