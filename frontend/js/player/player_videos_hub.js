// =========================================================
// SoundStash - Player / Hub Vidéo & Concerts 16:9
// Catalogue vidéos/concerts, badges, grilles & passerelle éditeur tags
// =========================================================

Object.assign(window.AudioPlayer, {
    // =========================================================
    // HUB VIDÉO MUSICAL (CLIPS & VIDÉOS 16:9)
    // =========================================================

    async loadAndRenderVideosCatalog(force = false) {
        const grid = document.getElementById("player-videos-grid");
        if (this.videosCatalog && this.videosCatalog.length > 0 && !force) {
            this.updateVideoBadges();
            this.renderVideosGrid();
            if (this.currentView === "videos") {
                const targetVideosY = (this.savedScrollPositions && typeof this.savedScrollPositions["videos"] === "number")
                    ? this.savedScrollPositions["videos"]
                    : 0;
                this.restoreScrollPosition(targetVideosY);
            }
            return;
        }

        const loadSeq = (this._videosCatalogSeq = (this._videosCatalogSeq || 0) + 1);
        this.isLoadingVideos = true;
        if (grid) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <span class="spinner" style="display:inline-block;width:24px;height:24px;margin-bottom:12px;vertical-align:middle;"></span>
                    <p class="text-muted" style="font-size: 0.9rem;">Chargement des clips vidéo...</p>
                </div>
            `;
        }

        try {
            const url = `/api/videos/catalog${force ? "?force_refresh=true" : ""}`;
            const res = await fetch(url);
            if (!res.ok) throw new Error("Erreur de récupération du catalogue vidéo");
            const data = await res.json();
            if (loadSeq !== this._videosCatalogSeq) return;
            this.videosCatalog = data.videos || [];
            this.updateVideoBadges();
            this.renderVideosGrid();
            this.updateScrollBounds();
            if (this.currentView === "videos") {
                const targetVideosY = (this.savedScrollPositions && typeof this.savedScrollPositions["videos"] === "number")
                    ? this.savedScrollPositions["videos"]
                    : 0;
                this.restoreScrollPosition(targetVideosY);
            }
        } catch (err) {
            console.error("Erreur loadAndRenderVideosCatalog:", err);
            if (grid) {
                grid.innerHTML = `
                    <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                        <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clips", 40) : ""}</div>
                        <h4>Aucun clip vidéo disponible</h4>
                        <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">
                            Configurez un dossier de vidéos dans les Paramètres ou téléchargez des clips en format MP4.
                        </p>
                        <button type="button" class="btn btn-secondary" onclick="switchTab('tab-settings')">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("settings", 14) : ""} Configurer</button>
                    </div>
                `;
            }
        } finally {
            this.isLoadingVideos = false;
        }
    },

    async loadAndRenderConcertsCatalog(force = false) {
        const grid = document.getElementById("player-concerts-grid");
        if (this.videosCatalog && this.videosCatalog.length > 0 && !force) {
            this.updateVideoBadges();
            this.renderConcertsGrid();
            if (this.currentView === "concerts") {
                const targetConcertsY = (this.savedScrollPositions && typeof this.savedScrollPositions["concerts"] === "number")
                    ? this.savedScrollPositions["concerts"]
                    : 0;
                this.restoreScrollPosition(targetConcertsY);
            }
            return;
        }

        const concertSeq = (this._concertsCatalogSeq = (this._concertsCatalogSeq || 0) + 1);
        this.isLoadingVideos = true;
        if (grid) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <span class="spinner" style="display:inline-block;width:24px;height:24px;margin-bottom:12px;vertical-align:middle;"></span>
                    <p class="text-muted" style="font-size: 0.9rem;">Chargement des concerts vidéo...</p>
                </div>
            `;
        }

        try {
            const url = `/api/videos/catalog${force ? "?force_refresh=true" : ""}`;
            const res = await fetch(url);
            if (!res.ok) throw new Error("Erreur de récupération du catalogue vidéo");
            const data = await res.json();
            if (concertSeq !== this._concertsCatalogSeq) return;
            this.videosCatalog = data.videos || [];
            this.updateVideoBadges();
            this.renderConcertsGrid();
            this.updateScrollBounds();
            if (this.currentView === "concerts") {
                const targetConcertsY = (this.savedScrollPositions && typeof this.savedScrollPositions["concerts"] === "number")
                    ? this.savedScrollPositions["concerts"]
                    : 0;
                this.restoreScrollPosition(targetConcertsY);
            }
        } catch (err) {
            console.error("Erreur loadAndRenderConcertsCatalog:", err);
            if (grid) {
                grid.innerHTML = `
                    <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                        <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("concerts", 40) : ""}</div>
                        <h4>Aucun concert vidéo disponible</h4>
                        <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">
                            Configurez un dossier de vidéos dans les Paramètres ou téléchargez des concerts en format MP4.
                        </p>
                    </div>
                `;
            }
        } finally {
            this.isLoadingVideos = false;
        }
    },

    _resolveVideoCategory(v) {
        if (!v || typeof v !== "object") return "clip";
        if (v.video_type === "spectacle" || v.is_spectacle) return "spectacle";
        if (v.video_type === "concert" || v.is_concert) return "concert";
        return "clip";
    },

    _getVideoDurationSec(v) {
        if (!v || typeof v !== "object") return 0;
        return Number(v.duration ?? v.duration_seconds ?? 0) || 0;
    },

    async loadAndRenderSpectaclesCatalog(force = false) {
        const grid = document.getElementById("player-spectacles-grid");
        if (this.videosCatalog && this.videosCatalog.length > 0 && !force) {
            this.updateVideoBadges();
            this.renderSpectaclesGrid();
            if (this.currentView === "spectacles") {
                const targetY = (this.savedScrollPositions && typeof this.savedScrollPositions["spectacles"] === "number")
                    ? this.savedScrollPositions["spectacles"]
                    : 0;
                this.restoreScrollPosition(targetY);
            }
            return;
        }

        const specSeq = (this._spectaclesCatalogSeq = (this._spectaclesCatalogSeq || 0) + 1);
        this.isLoadingVideos = true;
        if (grid) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <span class="spinner" style="display:inline-block;width:24px;height:24px;margin-bottom:12px;vertical-align:middle;"></span>
                    <p class="text-muted" style="font-size: 0.9rem;">Chargement des spectacles...</p>
                </div>
            `;
        }

        try {
            const url = `/api/videos/catalog${force ? "?force_refresh=true" : ""}`;
            const res = await fetch(url);
            if (!res.ok) throw new Error("Erreur de récupération du catalogue vidéo");
            const data = await res.json();
            if (specSeq !== this._spectaclesCatalogSeq) return;
            this.videosCatalog = data.videos || [];
            this.updateVideoBadges();
            this.renderSpectaclesGrid();
            this.updateScrollBounds();
            if (this.currentView === "spectacles") {
                const targetY = (this.savedScrollPositions && typeof this.savedScrollPositions["spectacles"] === "number")
                    ? this.savedScrollPositions["spectacles"]
                    : 0;
                this.restoreScrollPosition(targetY);
            }
        } catch (err) {
            console.error("Erreur loadAndRenderSpectaclesCatalog:", err);
            if (grid) {
                grid.innerHTML = `
                    <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                        <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("spectacles", 40) : ""}</div>
                        <h4>Aucun spectacle disponible</h4>
                        <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">
                            Configurez un dossier de vidéos dans les Paramètres ou classez vos spectacles dans un sous-dossier Spectacles.
                        </p>
                    </div>
                `;
            }
        } finally {
            this.isLoadingVideos = false;
        }
    },

    updateVideoBadges() {
        const all = this.videosCatalog || [];
        const clips = all.filter(v => this._resolveVideoCategory(v) === "clip");
        const concerts = all.filter(v => this._resolveVideoCategory(v) === "concert");
        const spectacles = all.filter(v => this._resolveVideoCategory(v) === "spectacle");

        const clipsBadge = document.getElementById("player-videos-total-badge");
        if (clipsBadge) {
            clipsBadge.textContent = `${clips.length} clip${clips.length > 1 ? "s" : ""}`;
            clipsBadge.className = clips.length > 0 ? "badge badge-success" : "badge badge-idle";
        }

        const concertsBadge = document.getElementById("player-concerts-total-badge");
        if (concertsBadge) {
            concertsBadge.textContent = `${concerts.length} concert${concerts.length > 1 ? "s" : ""}`;
            concertsBadge.className = concerts.length > 0 ? "badge badge-success" : "badge badge-idle";
        }

        const spectaclesBadge = document.getElementById("player-spectacles-total-badge");
        if (spectaclesBadge) {
            spectaclesBadge.textContent = `${spectacles.length} spectacle${spectacles.length > 1 ? "s" : ""}`;
            spectaclesBadge.className = spectacles.length > 0 ? "badge badge-success" : "badge badge-idle";
        }
    },

    // Utilitaire : vérifie si l'artiste est inconnu ou générique (SoundStash v3.3.1)
    isUnknownArtist(artist) {
        if (!artist) return true;
        const a = artist.trim().toLowerCase();
        return [
            "artiste inconnu", "unknown artist", "unknown", "inconnu",
            "clips divers", "divers", "na", "n/a", "none"
        ].includes(a);
    },

    // Action : envoyer directement un élément à l'Atelier de tag pour identifier l'artiste
    async sendVideoToTagEditor(item) {
        if (!item) return;
        const targetPath = item.filepath || item.path || item.rel_path;
        if (!targetPath) {
            if (typeof showToast === "function") showToast("Chemin du média introuvable.", "warning");
            return;
        }

        // Fermer la fenêtre de lecture vidéo si elle est active
        if (typeof closeVideoModal === "function") {
            closeVideoModal(false);
        }

        // Ouvrir le tiroir Atelier sur l'onglet Éditeur
        if (typeof openWorkshopDrawer === "function") {
            openWorkshopDrawer("tab-editor");
        } else if (typeof switchTab === "function") {
            switchTab("tab-editor");
        }

        // Charger l'élément dans l'éditeur de tags (mode vidéothèque)
        if (typeof window.loadAlbumInEditor === "function") {
            await window.loadAlbumInEditor(targetPath, "videos");
        }

        // Donner le focus immédiat au champ de saisie de l'artiste
        setTimeout(() => {
            const artInput = document.getElementById("edit-album-artist") || document.getElementById("editor-album-artist");
            if (artInput) {
                artInput.focus();
                artInput.select();
            }
            if (typeof showToast === "function") {
                showToast("Vidéo chargée dans l'Atelier. Renseignez l'artiste puis validez !", "info");
            }
        }, 350);
    },

    renderVideosGrid() {
        const grid = document.getElementById("player-videos-grid");
        const countBadge = document.getElementById("player-videos-total-badge");
        if (!grid) return;

        let list = [...(this.videosCatalog || [])].filter(v => this._resolveVideoCategory(v) === "clip");

        // 1. Filtrage recherche
        if (this.videosSearchFilter && this.videosSearchFilter.trim()) {
            const q = this.videosSearchFilter.toLowerCase().trim();
            list = list.filter(v => 
                (v.title || "").toLowerCase().includes(q) ||
                (v.artist || "").toLowerCase().includes(q) ||
                (v.filename || "").toLowerCase().includes(q)
            );
        }

        // 2. Tri
        const sortMode = this.videosSortMode || "recent";
        list.sort((a, b) => {
            const artA = (a.artist || "").toLowerCase();
            const artB = (b.artist || "").toLowerCase();
            const titA = (a.title || "").toLowerCase();
            const titB = (b.title || "").toLowerCase();

            switch (sortMode) {
                case "artist-asc":
                    return artA.localeCompare(artB) || titA.localeCompare(titB);
                case "title-asc":
                    return titA.localeCompare(titB) || artA.localeCompare(artB);
                case "resolution-desc": {
                    const hA = a.height || 0;
                    const hB = b.height || 0;
                    return (hB - hA) || artA.localeCompare(artB);
                }
                case "duration-desc": {
                    const dA = this._getVideoDurationSec(a);
                    const dB = this._getVideoDurationSec(b);
                    return (dB - dA);
                }
                case "recent":
                default:
                    return (b.mtime || 0) - (a.mtime || 0);
            }
        });

        if (countBadge) {
            countBadge.textContent = `${list.length} clip${list.length > 1 ? "s" : ""}`;
            countBadge.className = list.length > 0 ? "badge badge-success" : "badge badge-idle";
        }

        if (list.length === 0) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clips", 40) : ""}</div>
                    <h4>Aucun clip trouvé</h4>
                    <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">
                        ${this.videosSearchFilter ? `Aucun clip ne correspond à « ${escapeHtml(this.videosSearchFilter)} »` : "Votre bibliothèque vidéo est vide pour le moment. Déposez des fichiers .mp4 ou téléchargez un clip."}
                    </p>
                    ${!this.videosSearchFilter ? `
                        <div style="display: flex; gap: 10px; justify-content: center; flex-wrap: wrap;">
                            <button type="button" class="btn btn-primary" onclick="switchTab('tab-download')">
                                ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("import", 14) : ""} Télécharger un Clip MP4
                            </button>
                            <button type="button" class="btn btn-secondary" onclick="AudioPlayer.syncAndReloadVideos()">
                                ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sync", 14) : ""} Vérifier le dossier
                            </button>
                        </div>
                    ` : ""}
                </div>
            `;
            return;
        }

        let html = "";
        list.forEach((v, idx) => {
            const h = v.height || 0;
            let resBadge = "HD";
            let resClass = "";
            if (h >= 2160) {
                resBadge = "4K";
                resClass = "badge-4k";
            } else if (h >= 1440) {
                resBadge = "2K";
                resClass = "badge-2k";
            } else if (h >= 1080) {
                resBadge = "1080p";
                resClass = "badge-1080p";
            } else if (h >= 720) {
                resBadge = "720p";
            } else if (h > 0) {
                resBadge = `${h}p`;
            }

            const durStr = v.duration_str || (v.duration_seconds ? formatTime(v.duration_seconds) : "");
            const thumbUrl = `/api/videos/thumbnail?path=${encodeURIComponent(v.rel_path || v.path)}`;

            html += `
                <div class="player-video-card" data-video-idx="${idx}">
                    <div class="player-video-thumb-wrap">
                        <img class="player-video-thumb" src="${thumbUrl}" alt="${escapeHtml(v.title)}" loading="lazy" onerror="this.onerror=null; this.src='/static/placeholder-cover.svg';">
                        <span class="player-video-badge-res ${resClass}">${resBadge}</span>
                        ${durStr ? `<span class="player-video-badge-dur">${durStr}</span>` : ""}
                        <div class="player-video-play-overlay">
                            <div class="player-video-play-icon-btn" title="Regarder le clip">
                                <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            </div>
                        </div>
                    </div>
                    <div class="player-video-body">
                        <h4 class="player-video-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</h4>
                        <div class="player-video-artist ${this.isUnknownArtist(v.artist) ? 'artist-unknown' : ''}" title="${escapeHtml(v.artist)}">
                            <span>${escapeHtml(v.artist)}</span>
                            ${this.isUnknownArtist(v.artist) ? `<button type="button" class="btn-tag-unknown-artist" title="Identifier et taguer cet artiste dans l'Atelier" data-video-idx="${idx}">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 12) : ""} Taguer</button>` : ""}
                        </div>
                        <div class="player-video-footer">
                            <span>${v.size_str || ""}</span>
                            <div class="player-video-actions">
                                ${this.isUnknownArtist(v.artist) ? `
                                    <button type="button" class="player-video-action-btn btn-send-to-tagger" title="Artiste inconnu : envoyer vers l'Atelier de tag" data-video-idx="${idx}">
                                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg>
                                    </button>
                                ` : ""}
                                <button type="button" class="player-video-action-btn btn-video-enqueue-next" title="Lire ce clip ensuite (priorité)" data-video-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-video-enqueue" title="Ajouter ce clip à la file d'attente" data-video-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-video-add-playlist" title="Ajouter ce clip à une playlist" data-video-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-extract-audio" title="Extraire l'audio en M4A dans ma collection" data-video-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-col-folder-inline btn-video-open-folder col-edit-only" title="Ouvrir le dossier" data-video-idx="${idx}"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg></button>
                                <button type="button" class="player-video-action-btn btn-col-edit-inline btn-video-edit-tags col-edit-only" title="Éditer les tags dans l'Atelier" data-video-idx="${idx}">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("edit", 14)) || ""}</button>
                                <button type="button" class="player-video-action-btn btn-col-delete-inline btn-video-delete col-edit-only" title="Supprimer cette vidéo / ce concert" data-video-idx="${idx}">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("trash", 14)) || "✕"}</button>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        });

        grid.innerHTML = html;

        // Écouteur pour envoyer vers l'Atelier de tag si artiste inconnu
        grid.querySelectorAll(".btn-tag-unknown-artist, .btn-send-to-tagger").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item) {
                    this.sendVideoToTagEditor(item);
                }
            });
        });

        // Écouteurs de clics sur les cartes vidéo
        grid.querySelectorAll(".player-video-card").forEach(card => {
            card.addEventListener("click", (e) => {
                // Si l'utilisateur clique sur un bouton d'action, ne pas ouvrir la vidéo
                if (e.target.closest(".player-video-action-btn") || e.target.closest(".btn-tag-unknown-artist")) return;
                const idx = parseInt(card.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item) {
                    if (typeof window.captureAudioStateBeforeVideo === "function") {
                        window.captureAudioStateBeforeVideo();
                    }
                    openLocalVideoModal(item);
                }
            });
        });

        // Écouteur pour lire la vidéo ensuite
        grid.querySelectorAll(".btn-video-enqueue-next").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item) this.enqueueVideo(item, true);
            });
        });

        // Écouteur pour ajouter la vidéo à la file d'attente
        grid.querySelectorAll(".btn-video-enqueue").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item) this.enqueueVideo(item, false);
            });
        });

        // Écouteur pour ajouter une vidéo à une playlist
        grid.querySelectorAll(".btn-video-add-playlist").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (!item) return;
                openAddToPlaylistModal({
                    type: "video",
                    title: item.title,
                    artist: item.artist,
                    path: item.rel_path || item.filepath || item.path,
                    filepath: item.filepath || item.path || item.rel_path,
                    rel_path: item.rel_path || "",
                    duration: item.duration || item.duration_seconds || 0,
                    height: item.height || 1080,
                    cover_url: `/api/videos/thumbnail?path=${encodeURIComponent(item.rel_path || item.path || item.filepath)}`
                });
            });
        });

        // Écouteur pour ouvrir le dossier du clip
        grid.querySelectorAll(".btn-video-open-folder").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item && typeof window.openFolderInExplorer === "function") {
                    window.openFolderInExplorer(item.filepath || item.path || item.rel_path);
                }
            });
        });

        // Écouteurs pour l'extraction audio directe depuis la carte
        grid.querySelectorAll(".btn-video-edit-tags").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item && typeof this.sendVideoToTagEditor === "function") this.sendVideoToTagEditor(item);
            });
        });
        grid.querySelectorAll(".btn-video-delete").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (item && window.CollectionEditMode) {
                    window.CollectionEditMode.confirmAndDelete({
                        path: item.filepath || item.path || item.rel_path,
                        type: "video",
                        name: item.title || "Vidéo"
                    });
                }
            });
        });

        grid.querySelectorAll(".btn-extract-audio").forEach(btn => {
            btn.addEventListener("click", async (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-video-idx"), 10);
                const item = list[idx];
                if (!item) return;

                const trackArtist = item.artist || "Artiste inconnu";
                const trackTitle = item.title || "Titre du clip";

                const confirmed = await showModalConfirm(
                    "Extraire la piste audio",
                    `Voulez-vous extraire la piste audio de « ${trackTitle} » et l'ajouter à votre collection sous « ${trackArtist} / Singles & Rips » ?`,
                    "Extraire l'audio",
                    false,
                    "Annuler"
                );
                if (!confirmed) return;

                btn.disabled = true;
                btn.style.opacity = "0.5";
                showToast(`Extraction audio de « ${item.title} » en cours...`, "info");

                try {
                    const res = await fetch("/api/videos/extract-audio", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            path: item.rel_path || item.filepath || item.path,
                            artist: item.artist,
                            title: item.title
                        })
                    });
                    let resData = null;
                    try {
                        resData = await res.json();
                    } catch (parseErr) {
                        resData = { detail: `Erreur serveur (${res.status})` };
                    }

                    if (res.ok && resData && resData.success) {
                        showToast(resData.message || "Piste audio extraite dans votre collection !", "success");
                        if (window.AudioPlayer && typeof window.AudioPlayer.loadLibraryData === "function") {
                            window.AudioPlayer.loadLibraryData();
                        }
                        if (typeof loadLibrary === "function") {
                            loadLibrary();
                        }
                    } else {
                        showToast(resData?.detail || resData?.error || `Erreur lors de l'extraction (${res.status})`, "error");
                    }
                } catch (err) {
                    showToast("Échec de communication lors de l'extraction audio", "error");
                } finally {
                    btn.disabled = false;
                    btn.style.opacity = "1";
                }
            });
        });
    },

    renderConcertsGrid() {
        const grid = document.getElementById("player-concerts-grid");
        const countBadge = document.getElementById("player-concerts-total-badge");
        if (!grid) return;

        let list = [...(this.videosCatalog || [])].filter(v => this._resolveVideoCategory(v) === "concert");

        // 1. Filtrage recherche
        if (this.concertsSearchFilter && this.concertsSearchFilter.trim()) {
            const q = this.concertsSearchFilter.toLowerCase().trim();
            list = list.filter(v => 
                (v.title || "").toLowerCase().includes(q) ||
                (v.artist || "").toLowerCase().includes(q) ||
                (v.filename || "").toLowerCase().includes(q)
            );
        }

        // 2. Tri (défaut : duration-desc)
        const sortMode = this.concertsSortMode || "duration-desc";
        list.sort((a, b) => {
            const artA = (a.artist || "").toLowerCase();
            const artB = (b.artist || "").toLowerCase();
            const titA = (a.title || "").toLowerCase();
            const titB = (b.title || "").toLowerCase();

            switch (sortMode) {
                case "artist-asc":
                    return artA.localeCompare(artB) || titA.localeCompare(titB);
                case "title-asc":
                    return titA.localeCompare(titB) || artA.localeCompare(artB);
                case "resolution-desc": {
                    const hA = a.height || 0;
                    const hB = b.height || 0;
                    return (hB - hA) || artA.localeCompare(artB);
                }
                case "recent":
                    return (b.mtime || 0) - (a.mtime || 0);
                case "duration-desc":
                default: {
                    const dA = this._getVideoDurationSec(a);
                    const dB = this._getVideoDurationSec(b);
                    return (dB - dA);
                }
            }
        });

        if (countBadge) {
            countBadge.textContent = `${list.length} concert${list.length > 1 ? "s" : ""}`;
            countBadge.className = list.length > 0 ? "badge badge-success" : "badge badge-idle";
        }

        if (list.length === 0) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("concerts", 40) : ""}</div>
                    <h4>Aucun concert trouvé</h4>
                    <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">
                        ${this.concertsSearchFilter ? `Aucun concert ne correspond à « ${escapeHtml(this.concertsSearchFilter)} »` : "Votre bibliothèque de concerts est vide pour le moment. Téléchargez des concerts complets en MP4 ou classez vos vidéos dans un sous-dossier Concerts."}
                    </p>
                    ${!this.concertsSearchFilter ? `
                        <div style="display: flex; gap: 10px; justify-content: center; flex-wrap: wrap;">
                            <button type="button" class="btn btn-primary" onclick="switchTab('tab-download')">
                                ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("import", 14) : ""} Télécharger un Concert MP4
                            </button>
                            <button type="button" class="btn btn-secondary" onclick="AudioPlayer.syncAndReloadVideos()">
                                ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sync", 14) : ""} Vérifier le dossier
                            </button>
                        </div>
                    ` : ""}
                </div>
            `;
            return;
        }

        let html = "";
        list.forEach((v, idx) => {
            const h = v.height || 0;
            let resBadge = "HD";
            let resClass = "";
            if (h >= 2160) {
                resBadge = "4K";
                resClass = "badge-4k";
            } else if (h >= 1440) {
                resBadge = "2K";
                resClass = "badge-2k";
            } else if (h >= 1080) {
                resBadge = "1080p";
                resClass = "badge-1080p";
            } else if (h >= 720) {
                resBadge = "720p";
            } else if (h > 0) {
                resBadge = `${h}p`;
            }

            // Durée formatée élégante (ex: 1h 45m ou 45m 12s)
            let durFormatted = "";
            if (v.duration_seconds) {
                const sec = Math.round(v.duration_seconds);
                const hrs = Math.floor(sec / 3600);
                const mins = Math.floor((sec % 3600) / 60);
                if (hrs > 0) {
                    durFormatted = `${hrs}h ${mins.toString().padStart(2, '0')}m`;
                } else {
                    durFormatted = `${mins}m ${(sec % 60).toString().padStart(2, '0')}s`;
                }
            } else if (v.duration_str) {
                durFormatted = v.duration_str;
            }

            const thumbUrl = `/api/videos/thumbnail?path=${encodeURIComponent(v.rel_path || v.path)}`;

            html += `
                <div class="player-video-card player-concert-card" data-concert-idx="${idx}">
                    <div class="player-video-thumb-wrap">
                        <img class="player-video-thumb" src="${thumbUrl}" alt="${escapeHtml(v.title)}" loading="lazy" onerror="this.onerror=null; this.src='/static/placeholder-cover.svg';">
                        <span class="player-video-badge-concert">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("concerts", 11)) || ""}<span>Concert</span></span>
                        <span class="player-video-badge-res ${resClass}">${resBadge}</span>
                        ${durFormatted ? `<span class="player-video-badge-dur" style="font-weight: 700; background: rgba(0,0,0,0.85);">${durFormatted}</span>` : ""}
                        <div class="player-video-play-overlay">
                            <div class="player-video-play-icon-btn" title="Regarder le concert">
                                <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            </div>
                        </div>
                    </div>
                    <div class="player-video-body">
                        <h4 class="player-video-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</h4>
                        <div class="player-video-artist ${this.isUnknownArtist(v.artist) ? 'artist-unknown' : ''}" title="${escapeHtml(v.artist)}">
                            <span>${escapeHtml(v.artist)}</span>
                            ${this.isUnknownArtist(v.artist) ? `<button type="button" class="btn-tag-unknown-artist" title="Identifier et taguer cet artiste dans l'Atelier" data-concert-idx="${idx}">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 12) : ""} Taguer</button>` : ""}
                        </div>
                        <div class="player-video-footer">
                            <span>${v.size_str || ""}</span>
                            <div class="player-video-actions">
                                ${this.isUnknownArtist(v.artist) ? `
                                    <button type="button" class="player-video-action-btn btn-send-to-tagger" title="Artiste inconnu : envoyer vers l'Atelier de tag" data-concert-idx="${idx}">
                                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg>
                                    </button>
                                ` : ""}
                                <button type="button" class="player-video-action-btn btn-concert-enqueue-next" title="Lire ce concert ensuite (priorité)" data-concert-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-concert-enqueue" title="Ajouter ce concert à la file d'attente" data-concert-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-concert-add-playlist" title="Ajouter ce concert à une playlist" data-concert-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-extract-concert-audio" title="Extraire l'audio du concert en M4A dans ma collection" data-concert-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-col-folder-inline btn-concert-open-folder col-edit-only" title="Ouvrir le dossier" data-concert-idx="${idx}"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg></button>
                                <button type="button" class="player-video-action-btn btn-col-edit-inline btn-concert-edit-tags col-edit-only" title="Éditer les tags dans l'Atelier" data-concert-idx="${idx}">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("edit", 14)) || ""}</button>
                                <button type="button" class="player-video-action-btn btn-col-delete-inline btn-concert-delete col-edit-only" title="Supprimer cette vidéo / ce concert" data-concert-idx="${idx}">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("trash", 14)) || "✕"}</button>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        });

        grid.innerHTML = html;

        // Écouteur pour envoyer vers l'Atelier de tag si artiste inconnu
        grid.querySelectorAll(".btn-tag-unknown-artist, .btn-send-to-tagger").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item) {
                    this.sendVideoToTagEditor(item);
                }
            });
        });

        // Écouteurs de clics sur les cartes concert (lancement direct en grand écran)
        grid.querySelectorAll(".player-concert-card").forEach(card => {
            card.addEventListener("click", (e) => {
                if (e.target.closest(".player-video-action-btn") || e.target.closest(".btn-tag-unknown-artist")) return;
                const idx = parseInt(card.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item) {
                    if (typeof window.captureAudioStateBeforeVideo === "function") {
                        window.captureAudioStateBeforeVideo();
                    }
                    openLocalVideoModal(item);
                }
            });
        });

        // Écouteur pour lire le concert ensuite
        grid.querySelectorAll(".btn-concert-enqueue-next").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item) this.enqueueVideo(item, true);
            });
        });

        // Écouteur pour ajouter le concert à la file d'attente
        grid.querySelectorAll(".btn-concert-enqueue").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item) this.enqueueVideo(item, false);
            });
        });

        // Écouteur pour ajouter un concert à une playlist
        grid.querySelectorAll(".btn-concert-add-playlist").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (!item) return;
                openAddToPlaylistModal({
                    type: "video",
                    title: item.title,
                    artist: item.artist,
                    path: item.rel_path || item.filepath || item.path,
                    filepath: item.filepath || item.path || item.rel_path,
                    rel_path: item.rel_path || "",
                    duration: item.duration || item.duration_seconds || 0,
                    height: item.height || 1080,
                    cover_url: `/api/videos/thumbnail?path=${encodeURIComponent(item.rel_path || item.path || item.filepath)}`
                });
            });
        });

        // Écouteurs pour l'extraction audio du concert
        // Écouteur pour ouvrir le dossier du concert
        grid.querySelectorAll(".btn-concert-open-folder").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item && typeof window.openFolderInExplorer === "function") {
                    window.openFolderInExplorer(item.filepath || item.path || item.rel_path);
                }
            });
        });

        grid.querySelectorAll(".btn-concert-edit-tags").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item && typeof this.sendVideoToTagEditor === "function") this.sendVideoToTagEditor(item);
            });
        });
        grid.querySelectorAll(".btn-concert-delete").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (item && window.CollectionEditMode) {
                    window.CollectionEditMode.confirmAndDelete({
                        path: item.filepath || item.path || item.rel_path,
                        type: "video",
                        name: item.title || "Concert"
                    });
                }
            });
        });

        grid.querySelectorAll(".btn-extract-concert-audio").forEach(btn => {
            btn.addEventListener("click", async (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-concert-idx"), 10);
                const item = list[idx];
                if (!item) return;

                const trackArtist = item.artist || "Artiste inconnu";
                const trackTitle = item.title || "Concert";

                const confirmed = await showModalConfirm(
                    "Extraire l'audio du concert",
                    `Voulez-vous extraire la piste audio de « ${trackTitle} » et l'ajouter à votre collection sous « ${trackArtist} / Singles & Rips » ?`,
                    "Extraire l'audio",
                    false,
                    "Annuler"
                );
                if (!confirmed) return;

                btn.disabled = true;
                btn.style.opacity = "0.5";
                showToast(`Extraction audio de « ${item.title} » en cours...`, "info");

                try {
                    const res = await fetch("/api/videos/extract-audio", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            path: item.rel_path || item.filepath || item.path,
                            artist: item.artist,
                            title: item.title
                        })
                    });
                    let resData = null;
                    try {
                        resData = await res.json();
                    } catch (parseErr) {
                        resData = { detail: `Erreur serveur (${res.status})` };
                    }

                    if (res.ok && resData && resData.success) {
                        showToast(resData.message || "Piste audio du concert extraite dans votre collection !", "success");
                        if (window.AudioPlayer && typeof window.AudioPlayer.loadLibraryData === "function") {
                            window.AudioPlayer.loadLibraryData();
                        }
                        if (typeof loadLibrary === "function") {
                            loadLibrary();
                        }
                    } else {
                        showToast(resData?.detail || resData?.error || `Erreur lors de l'extraction (${res.status})`, "error");
                    }
                } catch (err) {
                    showToast("Échec de communication lors de l'extraction audio", "error");
                } finally {
                    btn.disabled = false;
                    btn.style.opacity = "1";
                }
            });
        });
    },

    renderSpectaclesGrid() {
        const grid = document.getElementById("player-spectacles-grid");
        const countBadge = document.getElementById("player-spectacles-total-badge");
        if (!grid) return;

        let list = [...(this.videosCatalog || [])].filter(v => this._resolveVideoCategory(v) === "spectacle");

        if (this.spectaclesSearchFilter && this.spectaclesSearchFilter.trim()) {
            const q = this.spectaclesSearchFilter.toLowerCase().trim();
            list = list.filter(v =>
                (v.title || "").toLowerCase().includes(q) ||
                (v.artist || "").toLowerCase().includes(q) ||
                (v.filename || "").toLowerCase().includes(q)
            );
        }

        const sortMode = this.spectaclesSortMode || "duration-desc";
        list.sort((a, b) => {
            const artA = (a.artist || "").toLowerCase();
            const artB = (b.artist || "").toLowerCase();
            const titA = (a.title || "").toLowerCase();
            const titB = (b.title || "").toLowerCase();

            switch (sortMode) {
                case "artist-asc":
                    return artA.localeCompare(artB) || titA.localeCompare(titB);
                case "title-asc":
                    return titA.localeCompare(titB) || artA.localeCompare(artB);
                case "resolution-desc": {
                    const hA = a.height || 0;
                    const hB = b.height || 0;
                    return (hB - hA) || artA.localeCompare(artB);
                }
                case "recent":
                    return (b.mtime || 0) - (a.mtime || 0);
                case "duration-desc":
                default: {
                    const dA = this._getVideoDurationSec(a);
                    const dB = this._getVideoDurationSec(b);
                    return (dB - dA);
                }
            }
        });

        if (countBadge) {
            countBadge.textContent = `${list.length} spectacle${list.length > 1 ? "s" : ""}`;
            countBadge.className = list.length > 0 ? "badge badge-success" : "badge badge-idle";
        }

        if (list.length === 0) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("spectacles", 40) : ""}</div>
                    <h4>Aucun spectacle trouvé</h4>
                    <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">
                        ${this.spectaclesSearchFilter ? `Aucun spectacle ne correspond à « ${escapeHtml(this.spectaclesSearchFilter)} »` : "Votre bibliothèque de spectacles est vide pour le moment. Classez vos vidéos dans un sous-dossier Spectacles ou forcez le type Spectacle dans l'Atelier."}
                    </p>
                </div>
            `;
            return;
        }

        let html = "";
        list.forEach((v, idx) => {
            const h = v.height || 0;
            let resBadge = "HD";
            let resClass = "";
            if (h >= 2160) { resBadge = "4K"; resClass = "badge-4k"; }
            else if (h >= 1440) { resBadge = "2K"; resClass = "badge-2k"; }
            else if (h >= 1080) { resBadge = "1080p"; resClass = "badge-1080p"; }
            else if (h >= 720) { resBadge = "720p"; }
            else if (h > 0) { resBadge = `${h}p`; }

            const durVal = this._getVideoDurationSec(v);
            let durFormatted = "";
            if (durVal > 0) {
                const sec = Math.round(durVal);
                const hrs = Math.floor(sec / 3600);
                const mins = Math.floor((sec % 3600) / 60);
                durFormatted = hrs > 0
                    ? `${hrs}h ${mins.toString().padStart(2, "0")}m`
                    : `${mins}m ${(sec % 60).toString().padStart(2, "0")}s`;
            } else if (v.duration_str) {
                durFormatted = v.duration_str;
            }

            const thumbUrl = `/api/videos/thumbnail?path=${encodeURIComponent(v.rel_path || v.path || v.filepath || "")}`;

            html += `
                <div class="player-video-card player-spectacle-card" data-spectacle-idx="${idx}">
                    <div class="player-video-thumb-wrap">
                        <img class="player-video-thumb" src="${thumbUrl}" alt="${escapeHtml(v.title)}" loading="lazy" onerror="this.onerror=null; this.src='/static/placeholder-cover.svg';">
                        <span class="player-video-badge-spectacle">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("spectacles", 11)) || ""}<span>Spectacle</span></span>
                        <span class="player-video-badge-res ${resClass}">${resBadge}</span>
                        ${durFormatted ? `<span class="player-video-badge-dur" style="font-weight: 700; background: rgba(0,0,0,0.85);">${durFormatted}</span>` : ""}
                        <div class="player-video-play-overlay">
                            <div class="player-video-play-icon-btn" title="Regarder le spectacle">
                                <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            </div>
                        </div>
                    </div>
                    <div class="player-video-body">
                        <h4 class="player-video-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</h4>
                        <div class="player-video-artist ${this.isUnknownArtist(v.artist) ? "artist-unknown" : ""}" title="${escapeHtml(v.artist)}">
                            <span>${escapeHtml(v.artist)}</span>
                            ${this.isUnknownArtist(v.artist) ? `<button type="button" class="btn-tag-unknown-artist" title="Identifier et taguer cet artiste dans l'Atelier" data-spectacle-idx="${idx}">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("genres", 12) : ""} Taguer</button>` : ""}
                        </div>
                        <div class="player-video-footer">
                            <span>${v.size_str || ""}</span>
                            <div class="player-video-actions">
                                ${this.isUnknownArtist(v.artist) ? `
                                    <button type="button" class="player-video-action-btn btn-send-to-tagger" title="Artiste inconnu : envoyer vers l'Atelier de tag" data-spectacle-idx="${idx}">
                                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg>
                                    </button>
                                ` : ""}
                                <button type="button" class="player-video-action-btn btn-spectacle-enqueue-next" title="Lire ce spectacle ensuite (priorité)" data-spectacle-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-spectacle-enqueue" title="Ajouter ce spectacle à la file d'attente" data-spectacle-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-spectacle-add-playlist" title="Ajouter ce spectacle à une playlist" data-spectacle-idx="${idx}">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                                </button>
                                <button type="button" class="player-video-action-btn btn-col-folder-inline btn-spectacle-open-folder col-edit-only" title="Ouvrir le dossier" data-spectacle-idx="${idx}"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg></button>
                                <button type="button" class="player-video-action-btn btn-col-edit-inline btn-spectacle-edit-tags col-edit-only" title="Éditer les tags dans l'Atelier" data-spectacle-idx="${idx}">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("edit", 14)) || ""}</button>
                                <button type="button" class="player-video-action-btn btn-col-delete-inline btn-spectacle-delete col-edit-only" title="Supprimer ce spectacle" data-spectacle-idx="${idx}">${(typeof window.getUiIconSvg === "function" && window.getUiIconSvg("trash", 14)) || "x"}</button>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        });

        grid.innerHTML = html;

        grid.querySelectorAll(".btn-tag-unknown-artist, .btn-send-to-tagger").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item) this.sendVideoToTagEditor(item);
            });
        });

        grid.querySelectorAll(".player-spectacle-card").forEach(card => {
            card.addEventListener("click", (e) => {
                if (e.target.closest(".player-video-action-btn") || e.target.closest(".btn-tag-unknown-artist")) return;
                const idx = parseInt(card.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item) {
                    if (typeof window.captureAudioStateBeforeVideo === "function") {
                        window.captureAudioStateBeforeVideo();
                    }
                    openLocalVideoModal(item);
                }
            });
        });

        grid.querySelectorAll(".btn-spectacle-enqueue-next").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item) this.enqueueVideo(item, true);
            });
        });

        grid.querySelectorAll(".btn-spectacle-enqueue").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item) this.enqueueVideo(item, false);
            });
        });

        grid.querySelectorAll(".btn-spectacle-add-playlist").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (!item) return;
                openAddToPlaylistModal({
                    type: "video",
                    video_type: "spectacle",
                    is_spectacle: true,
                    title: item.title,
                    artist: item.artist,
                    path: item.rel_path || item.filepath || item.path,
                    filepath: item.filepath || item.path || item.rel_path,
                    rel_path: item.rel_path || "",
                    duration: this._getVideoDurationSec(item),
                    height: item.height || 1080,
                    cover_url: `/api/videos/thumbnail?path=${encodeURIComponent(item.rel_path || item.path || item.filepath)}`
                });
            });
        });

        grid.querySelectorAll(".btn-spectacle-open-folder").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item && typeof window.openFolderInExplorer === "function") {
                    window.openFolderInExplorer(item.filepath || item.path || item.rel_path);
                }
            });
        });

        grid.querySelectorAll(".btn-spectacle-edit-tags").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item && typeof this.sendVideoToTagEditor === "function") this.sendVideoToTagEditor(item);
            });
        });

        grid.querySelectorAll(".btn-spectacle-delete").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-spectacle-idx"), 10);
                const item = list[idx];
                if (item && window.CollectionEditMode) {
                    window.CollectionEditMode.confirmAndDelete({
                        path: item.filepath || item.path || item.rel_path,
                        type: "video",
                        name: item.title || "Spectacle"
                    });
                }
            });
        });
    },

    async syncAndReloadVideos() {
        const syncBtn = document.getElementById("player-videos-sync-btn");
        const concSyncBtn = document.getElementById("player-concerts-sync-btn");
        const specSyncBtn = document.getElementById("player-spectacles-sync-btn");
        if (syncBtn) {
            syncBtn.disabled = true;
            syncBtn.innerHTML = `<span class="spinner" style="display:inline-block;width:14px;height:14px;"></span>`;
        }
        if (concSyncBtn) {
            concSyncBtn.disabled = true;
            concSyncBtn.innerHTML = `<span class="spinner" style="display:inline-block;width:14px;height:14px;"></span>`;
        }
        if (specSyncBtn) {
            specSyncBtn.disabled = true;
            specSyncBtn.innerHTML = `<span class="spinner" style="display:inline-block;width:14px;height:14px;"></span>`;
        }

        try {
            const res = await fetch("/api/videos/synchronize", { method: "POST" });
            const data = await res.json();
            if (res.ok && data.success) {
                const rep = data.report || {};
                if (rep.healed_loose > 0 || rep.renamed_titles > 0) {
                    showToast(`Sync terminée : ${rep.healed_loose} vidéo(s) classée(s), ${rep.renamed_titles} titre(s) nettoyé(s).`, "success");
                } else {
                    showToast("Vidéothèque, concerts et spectacles actualisés avec succès !", "success");
                }
            } else {
                showToast(data.detail || "Erreur lors de l'actualisation", "warning");
            }
        } catch (err) {
            showToast("Échec de communication lors de l'actualisation", "error");
        } finally {
            const syncIcon = `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/></svg>`;
            if (syncBtn) {
                syncBtn.disabled = false;
                syncBtn.innerHTML = syncIcon;
            }
            if (concSyncBtn) {
                concSyncBtn.disabled = false;
                concSyncBtn.innerHTML = syncIcon;
            }
            if (specSyncBtn) {
                specSyncBtn.disabled = false;
                specSyncBtn.innerHTML = syncIcon;
            }
            await this.loadAndRenderVideosCatalog(true);
            if (this.currentView === "concerts") {
                this.renderConcertsGrid();
            } else if (this.currentView === "spectacles") {
                this.renderSpectaclesGrid();
            }
        }
    },
});
