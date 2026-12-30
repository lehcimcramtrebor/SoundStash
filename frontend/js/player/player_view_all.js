// =========================================================
// SoundStash - Player / Vue « Tout » (Catalogue Global & Recherche Dense)
// Préchargement catalogue, délégation DOM & surlignage piste active
// =========================================================

Object.assign(window.AudioPlayer, {
    // =========================================================
    // VUE « TOUT » : CATALOGUE GLOBAL & RECHERCHE DYNAMIQUE
    // =========================================================

    setAllCatalogPreparingState(isPreparing, hasError = false) {
        const btn = document.getElementById("player-subtab-all");
        const refreshIndicator = document.getElementById("player-catalog-refresh-indicator");
        const refreshText = document.getElementById("player-catalog-refresh-text");

        const iconSvg = (name) => (typeof window.getUiIconSvg === "function" ? window.getUiIconSvg(name, 15) : "");

        if (isPreparing) {
            if (btn) {
                btn.classList.add("is-preparing", "tab-disabled");
                btn.title = "Rafraîchissement et préparation du catalogue complet...";
                const iconSpan = btn.querySelector(".subtab-all-icon");
                if (iconSpan) {
                    iconSpan.innerHTML = iconSvg("all");
                } else {
                    btn.innerHTML = `<span class="subtab-all-icon ui-icon">${iconSvg("all")}</span> <span class="subtab-all-label">Tout</span>`;
                }
            }
            if (refreshIndicator) {
                refreshIndicator.classList.add("visible");
                if (refreshText) refreshText.textContent = "Rafraîchissement…";
            }
        } else if (hasError) {
            if (btn) {
                btn.classList.remove("is-preparing");
                btn.classList.add("tab-disabled");
                btn.title = "Erreur lors du rafraîchissement du catalogue complet";
                const iconSpan = btn.querySelector(".subtab-all-icon");
                if (iconSpan) {
                    iconSpan.innerHTML = iconSvg("warning");
                } else {
                    btn.innerHTML = `<span class="subtab-all-icon ui-icon">${iconSvg("warning")}</span> <span class="subtab-all-label">Tout</span>`;
                }
            }
            if (refreshIndicator) {
                refreshIndicator.classList.add("visible");
                if (refreshText) refreshText.textContent = "Erreur rafraîchissement";
                setTimeout(() => {
                    refreshIndicator.classList.remove("visible");
                }, 4000);
            }
        } else {
            if (btn) {
                btn.classList.remove("is-preparing", "tab-disabled");
                btn.title = "Tout le catalogue (vue continue et recherche globale)";
                const iconSpan = btn.querySelector(".subtab-all-icon");
                if (iconSpan) {
                    iconSpan.innerHTML = iconSvg("all");
                } else {
                    btn.innerHTML = `<span class="subtab-all-icon ui-icon">${iconSvg("all")}</span> <span class="subtab-all-label">Tout</span>`;
                }
            }
            if (refreshIndicator) {
                refreshIndicator.classList.remove("visible");
            }
        }
    },

    async prefetchAllCatalog(force = false) {
        if (this.isCatalogReady && !force && this.allCatalog) {
            return;
        }
        if (this._prefetchPromise && !force) {
            return this._prefetchPromise;
        }

        this._prefetchPromise = (async () => {
            this.isLoadingCatalog = true;
            this.isCatalogReady = false;
            this.setAllCatalogPreparingState(true);

            try {
                const res = await fetch(`/api/library/catalog?source=${encodeURIComponent(this.librarySource)}`);
                if (!res.ok) throw new Error("Erreur HTTP " + res.status + " lors du chargement du catalogue");
                const data = await res.json();
                this.allCatalog = data;
                if (this._pendingAllCollectionHydration) {
                    this.hydrateRestoredAllCollection();
                }

                // Indexation instantanée pour recherche (< 1ms pour l'ensemble des pistes)
                if (this.allCatalog && this.allCatalog.albums) {
                    this.allCatalog.albums.forEach(alb => {
                        const albPart = `${alb.title || ""} ${alb.artist || ""}`.toLowerCase();
                        (alb.tracks || []).forEach(trk => {
                            trk._haystack = `${albPart} ${trk.title || ""} ${trk.artist || ""}`.toLowerCase();
                        });
                    });
                }

                // Rendu intelligent dans le conteneur #player-all-container
                const allContainer = document.getElementById("player-all-container");
                const hasExistingBlocks = Boolean(allContainer && allContainer.querySelector(".player-all-album-block"));

                if (!hasExistingBlocks) {
                    this.renderCatalogAlbums();
                    if (this.currentView === "all" && (this.isPlaying || this.currentIndex >= 0)) {
                        this.updateActiveTrackInAllContainer();
                        setTimeout(() => this.scrollToActiveTrack(true), 60);
                    }
                } else {
                    // Les blocs d'albums sont déjà rendus : ne JAMAIS écraser le DOM pendant la lecture !
                    if (this.currentView === "all") {
                        this.updateActiveTrackInAllContainer();
                    }
                }

                this.isCatalogReady = true;
                this.setAllCatalogPreparingState(false);
            } catch (err) {
                console.error("Erreur prefetchAllCatalog:", err);
                this.isCatalogReady = false;
                this.setAllCatalogPreparingState(false, true);
            } finally {
                this.isLoadingCatalog = false;
                this._prefetchPromise = null;
            }
        })();

        return this._prefetchPromise;
    },

    async loadAndRenderAllCatalog(force = false) {
        const container = document.getElementById("player-all-container");
        const hasExistingBlocks = Boolean(container && container.querySelector(".player-all-album-block"));
        if (!this.isCatalogReady || !this.allCatalog || force) {
            if (container && (!this.allCatalog || force) && !hasExistingBlocks) {
                container.innerHTML = `
                    <div style="padding: 40px 20px; text-align: center;">
                        <span class="spinner" style="display:inline-block;width:24px;height:24px;margin-bottom:12px;vertical-align:middle;"></span>
                        <p class="text-muted" style="font-size: 0.9rem;">Chargement du catalogue complet...</p>
                    </div>
                `;
            }
            try {
                await this.prefetchAllCatalog(force);
            } catch (err) {
                if (container && !hasExistingBlocks) {
                    container.innerHTML = `
                        <div class="empty-state" style="padding: 40px 20px; text-align: center;">
                            <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("warning", 40) : ""}</div>
                            <h4>Impossible de charger le catalogue</h4>
                            <p class="text-muted" style="font-size: 0.88rem; max-width: 480px; margin: 0 auto 16px auto;">${escapeHtml(err.message)}</p>
                            <button type="button" class="btn btn-secondary" onclick="AudioPlayer.loadAndRenderAllCatalog(true)">Réessayer</button>
                        </div>
                    `;
                }
                return;
            }
        }
        if (this.currentView === "all") {
            this.renderAllView();
            this.updateScrollBounds();
        }
    },

    updateActiveTrackInAllContainer() {
        const allContainer = document.getElementById("player-all-container");
        if (!allContainer) return;

        const curTrack = this.getEffectiveCurrentTrack();
        const curTrackPath = curTrack ? (curTrack.filepath || curTrack.path || curTrack.rel_path || "") : "";
        const curAlbPath = this.getEffectiveActiveAlbumPath();

        // 1. Trouver l'élément piste cible et le bloc album cible
        let targetTrack = null;
        let targetBlock = null;

        // Stratégie A : Recherche directe par attribut data-track-path (100% robuste sur chemins Windows sans parsing CSS)
        if (curTrackPath) {
            const items = allContainer.querySelectorAll(".player-track-item, .dense-track-row");
            const curNorm = this._normTrackPath(curTrackPath);
            for (let i = 0; i < items.length; i++) {
                const p = items[i].getAttribute("data-track-path");
                if (!p) continue;
                if (p === curTrackPath || this._normTrackPath(p) === curNorm) {
                    targetTrack = items[i];
                    break;
                }
            }
        }

        // Stratégie B : Recherche par chemin d'album et index de piste (jamais utilisée pour un titre intercalé de la file)
        if (!targetTrack && !this.currentTrackIsFromQueue && this.activeAlbumPath && !this.activeAlbumPath.startsWith("system:") && !this.activeAlbumPath.startsWith("playlist:")) {
            const albNorm = this.activeAlbumPath.replace(/\\/g, "/").toLowerCase();
            const items = allContainer.querySelectorAll(".player-track-item, .dense-track-row");
            for (let i = 0; i < items.length; i++) {
                const ap = items[i].getAttribute("data-alb-path");
                if (ap && ap.replace(/\\/g, "/").toLowerCase() === albNorm) {
                    const idxStr = items[i].getAttribute("data-trk-idx");
                    if (idxStr !== null && parseInt(idxStr, 10) === this.currentIndex) {
                        targetTrack = items[i];
                        break;
                    }
                }
            }
        }

        // Stratégie C : Recherche dans le bloc album par titre de morceau
        if (!targetTrack && curAlbPath && curTrack) {
            const curAlbNorm = curAlbPath.replace(/\\/g, "/").toLowerCase();
            const blocks = allContainer.querySelectorAll(".player-all-album-block");
            let albBlock = null;
            for (let i = 0; i < blocks.length; i++) {
                const ap = blocks[i].getAttribute("data-alb-path");
                if (ap && ap.replace(/\\/g, "/").toLowerCase() === curAlbNorm) {
                    albBlock = blocks[i];
                    break;
                }
            }
            if (albBlock) {
                const trkNum = curTrack.track_number ? parseInt(curTrack.track_number, 10) : null;
                const trackItems = albBlock.querySelectorAll(".player-track-item");
                if (trkNum !== null && !isNaN(trkNum) && trkNum > 0 && trackItems[trkNum - 1]) {
                    targetTrack = trackItems[trkNum - 1];
                }
                if (!targetTrack && curTrack.title) {
                    const titleLower = curTrack.title.trim().toLowerCase();
                    for (let i = 0; i < trackItems.length; i++) {
                        const tEl = trackItems[i].querySelector(".player-track-item-title");
                        if (tEl && tEl.textContent.trim().toLowerCase() === titleLower) {
                            targetTrack = trackItems[i];
                            break;
                        }
                    }
                }
            }
        }

        // Déterminer le bloc album parent actif
        if (targetTrack) {
            targetBlock = targetTrack.closest(".player-all-album-block");
        }
        if (!targetBlock && curAlbPath) {
            const curAlbNorm = curAlbPath.replace(/\\/g, "/").toLowerCase();
            const blocks = allContainer.querySelectorAll(".player-all-album-block");
            for (let i = 0; i < blocks.length; i++) {
                const ap = blocks[i].getAttribute("data-alb-path");
                if (ap && ap.replace(/\\/g, "/").toLowerCase() === curAlbNorm) {
                    targetBlock = blocks[i];
                    break;
                }
            }
        }

        // 2. Mettre à jour les classes sur les blocs d'albums
        allContainer.querySelectorAll(".player-all-album-block.is-active-album").forEach(block => {
            if (block !== targetBlock) {
                block.classList.remove("is-active-album");
            }
        });
        if (targetBlock) {
            targetBlock.classList.add("is-active-album");
        }

        // 3. Mettre à jour les pistes et l'égaliseur animé
        allContainer.querySelectorAll(".player-track-item.active, .dense-track-row.active").forEach(el => {
            if (el !== targetTrack) {
                el.classList.remove("active");
                const eq = el.querySelector(".player-equalizer-bars");
                if (eq) eq.style.display = "none";
            }
        });

        if (targetTrack) {
            targetTrack.classList.add("active");
            const eq = targetTrack.querySelector(".player-equalizer-bars");
            if (eq) eq.style.display = this.isPlaying ? "inline-flex" : "none";
        }
    },

    renderAllView(force = false) {
        const container = document.getElementById("player-all-container");
        if (!container) return;

        if (!this.allCatalog || !this.allCatalog.albums) {
            this.loadAndRenderAllCatalog();
            return;
        }

        const q = (this.allSearchQuery || "").trim().toLowerCase();
        if (q.length > 0) {
            this.renderCatalogSearch(q);
        } else {
            const hasBlocks = container.firstElementChild && container.querySelector(".player-all-album-block");
            if (hasBlocks && !force) {
                this.updateActiveTrackInAllContainer();
                return;
            }
            this.renderCatalogAlbums();
        }
    },

    _buildCatalogAlbumBlockHtml(alb, albIdx) {
        const isPlayingThisAlbum = this.isAlbumCurrentlyActive(alb.path);
        const coverUrl = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`;
        const yearStr = alb.year ? `${escapeHtml(String(alb.year))} • ` : "";
        const tracksCountStr = `${alb.tracks_count || (alb.tracks ? alb.tracks.length : 0)} titre(s)`;

        let tracksHtml = "";
        (alb.tracks || []).forEach((trk, trkIdx) => {
            const trkPath = trk.filepath || trk.path || "";
            const isThisTrackPlaying = this.isTrackCurrentlyPlaying({
                trackPath: trkPath,
                albumPath: alb.path,
                trackIndex: trkIdx,
                title: trk.title || ""
            });
            const numStr = trk.track_number ? String(trk.track_number).padStart(2, '0') : String(trkIdx + 1).padStart(2, '0');

            tracksHtml += `
                <div class="player-track-item ${isThisTrackPlaying ? "active" : ""}" data-alb-idx="${albIdx}" data-trk-idx="${trkIdx}" data-alb-path="${escapeHtml(alb.path)}" data-track-path="${escapeHtml(trkPath)}">
                    <div class="player-track-item-left">
                        <span class="player-equalizer-bars" style="display: ${isThisTrackPlaying && this.isPlaying ? "inline-flex" : "none"};">
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                        </span>
                        <span class="player-track-item-num">${numStr}</span>
                        <span class="player-track-item-title" title="${escapeHtml(trk.title)}">${escapeHtml(trk.title)}</span>
                    </div>
                    <div class="player-track-actions">
                        <button type="button" class="btn-track-action btn-cat-track-play" title="Lire immédiatement ce morceau">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            <span>Lire</span>
                        </button>
                        <button type="button" class="btn-track-action btn-cat-track-next" title="Lire ce titre ensuite (priorité)">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                            <span>Ensuite</span>
                        </button>
                        <button type="button" class="btn-track-action btn-cat-track-enqueue" title="Ajouter à la file d'attente">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                            <span>+ File</span>
                        </button>
                        ${(window.LocalMixManager && window.LocalMixManager.isLocalAudioTrack(Object.assign({}, trk, { filepath: trkPath, path: trkPath }))) ? window.LocalMixManager.buildStartMixButtonHtml("btn-cat-track-mix", "", 12) : ""}
                        <button type="button" class="btn-track-action btn-cat-track-playlist" title="Ajouter ce titre à une playlist">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            <span>+ Playlist</span>
                        </button>
                        <button type="button" class="btn-track-action col-order-btn btn-cat-track-up col-edit-only" title="Monter cette piste" ${trkIdx === 0 ? "disabled" : ""}>▲</button>
                        <button type="button" class="btn-track-action col-order-btn btn-cat-track-down col-edit-only" title="Descendre cette piste" ${trkIdx === (alb.tracks ? alb.tracks.length - 1 : 0) ? "disabled" : ""}>▼</button>
                        <button type="button" class="btn-track-action col-edit-btn btn-cat-track-edit col-edit-only" title="Renommer / déplacer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""}</button>
                        <button type="button" class="btn-track-action col-delete-btn btn-cat-track-delete col-edit-only" title="Supprimer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                    </div>
                    <span class="dense-track-format">${escapeHtml(this.formatTrackBadge(trk))}</span>
                    <span class="player-track-item-dur">${escapeHtml(trk.duration || "--:--")}</span>
                </div>
            `;
        });

        const albType = this.getAlbumType(alb);
        const badgeInfo = this.getAlbumTypeBadgeInfo(albType);
        const albumGenre = (alb.genre || (alb.tracks && alb.tracks[0] && alb.tracks[0].genre) || "").trim();
        const genreTagHtml = albumGenre
            ? `<span class="player-card-genre-tag" title="Genre : ${escapeHtml(albumGenre)}"><svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" class="genre-tag-icon"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg><span>${escapeHtml(albumGenre)}</span></span>`
            : "";

        return `
            <div class="player-all-album-block ${isPlayingThisAlbum ? "is-active-album" : ""}" data-alb-idx="${albIdx}" data-alb-path="${escapeHtml(alb.path)}">
                <!-- Volet Gauche : Pochette & Métadonnées Album -->
                <div class="all-album-sidebar">
                    <div class="all-album-cover-box">
                        <img class="all-album-cover-img" src="${coverUrl}" alt="Cover" loading="lazy" decoding="async" onerror="window.handleCoverError(this);">
                        <div class="player-format-badge">${alb.tracks && alb.tracks[0] ? escapeHtml(alb.tracks[0].format || "M4A") : "M4A"}</div>
                    </div>
                    <div class="all-album-meta-info">
                        <div class="all-album-title" title="${escapeHtml(alb.title)}">${escapeHtml(alb.title)}</div>
                        <div class="all-album-artist" title="${escapeHtml(alb.artist)}">${escapeHtml(alb.artist)}</div>
                        <div class="all-album-submeta">
                            <span class="player-type-badge-inline ${badgeInfo.class}">${badgeInfo.label}</span>
                            ${genreTagHtml}
                            <span>${yearStr}${tracksCountStr}</span>
                        </div>
                    </div>
                    <div class="all-album-actions">
                        <button type="button" class="btn-all-action btn-all-action-play btn-cat-alb-play" title="Lire tout l'album">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            <span>Lire tout</span>
                        </button>
                        <button type="button" class="btn-all-action btn-cat-alb-shuffle" title="Lire uniquement cet album en mode aléatoire">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                            <span>Aléatoire album</span>
                        </button>
                        <button type="button" class="btn-all-action btn-cat-alb-next" title="Lire l'album ensuite en tête de file">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                            <span>Ensuite</span>
                        </button>
                        <button type="button" class="btn-all-action btn-cat-alb-queue" title="Ajouter tout l'album à la file">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                            <span>+ File</span>
                        </button>
                        <button type="button" class="btn-all-action btn-cat-alb-playlist" title="Ajouter tout cet album à une playlist">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            <span>+ Playlist</span>
                        </button>
                        <button type="button" class="btn-all-action is-col-folder btn-cat-alb-folder col-edit-only" title="Ouvrir le dossier">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
                            <span>Dossier</span>
                        </button>
                        <button type="button" class="btn-all-action is-col-cover btn-cat-alb-cover col-edit-only" title="Changer la jaquette de cet album">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>
                            <span>Jaquette</span>
                        </button>
                        <button type="button" class="btn-all-action is-col-edit btn-cat-alb-edit col-edit-only" title="Éditer / Réorganiser cet album">
                            <span>${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""} Éditer</span>
                        </button>
                        <button type="button" class="btn-all-action is-col-delete btn-cat-alb-delete col-edit-only" title="Supprimer cet album">
                            <span>${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""} Supprimer</span>
                        </button>
                    </div>
                </div>

                <!-- Volet Droit : Tracklist Complète Défilante -->
                <div class="all-album-tracks">
                    ${tracksHtml}
                </div>
            </div>
        `;
    },

    _buildDenseSearchRowHtml(item, matchIdx, query, isCurrentAlbumActive) {
        const trk = item.track;
        const alb = item.album;
        const trkIdx = item.trackIndex;
        const trkPath = trk.filepath || trk.path || "";
        const isThisTrackPlaying = this.isTrackCurrentlyPlaying({
            trackPath: trkPath,
            albumPath: alb.path,
            trackIndex: trkIdx,
            title: trk.title || ""
        });
        const numStr = trk.track_number ? String(trk.track_number).padStart(2, '0') : String(trkIdx + 1).padStart(2, '0');

        const highlightedTitle = this.highlightMatch(trk.title, query);
        const highlightedArtist = this.highlightMatch(trk.artist || alb.artist, query);
        const highlightedAlbum = this.highlightMatch(alb.title, query);

        return `
            <div class="dense-track-row ${isThisTrackPlaying ? "active" : ""}" data-match-idx="${matchIdx}" data-alb-path="${escapeHtml(alb.path)}" data-trk-idx="${trkIdx}" data-track-path="${escapeHtml(trkPath)}">
                <!-- Colonne Gauche : Artiste & Album (sans pochette) -->
                <div class="dense-col-origin">
                    <div class="dense-artist" title="${escapeHtml(trk.artist || alb.artist)}">${highlightedArtist}</div>
                    <div class="dense-album" title="${escapeHtml(alb.title)}">${highlightedAlbum}</div>
                </div>

                <!-- Colonne Droite : Piste, Actions & Durée -->
                <div class="dense-col-track">
                    <div class="dense-track-info">
                        <span class="player-equalizer-bars" style="display: ${isThisTrackPlaying && this.isPlaying ? "inline-flex" : "none"};">
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                            <span class="player-equalizer-bar"></span>
                        </span>
                        <span class="dense-track-num">${numStr}</span>
                        <span class="dense-track-title" title="${escapeHtml(trk.title)}">${highlightedTitle}</span>
                    </div>
                    <div class="dense-track-actions">
                        <button type="button" class="btn-track-action btn-dense-play" title="Lire ce morceau immédiatement">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            <span>Lire</span>
                        </button>
                        <button type="button" class="btn-track-action btn-dense-next" title="Lire ce titre ensuite (priorité)">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
                            <span>Ensuite</span>
                        </button>
                        <button type="button" class="btn-track-action btn-dense-enqueue" title="Ajouter à la file d'attente">
                            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
                            <span>+ File</span>
                        </button>
                        ${(window.LocalMixManager && window.LocalMixManager.isLocalAudioTrack(Object.assign({}, trk, { filepath: trkPath, path: trkPath }))) ? window.LocalMixManager.buildStartMixButtonHtml("btn-dense-mix", "", 12) : ""}
                        <button type="button" class="btn-track-action btn-dense-playlist" title="Ajouter ce titre à une playlist">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            <span>+ Playlist</span>
                        </button>
                        <button type="button" class="btn-track-action col-edit-btn btn-dense-edit col-edit-only" title="Renommer / déplacer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("edit", 13) : ""}</button>
                        <button type="button" class="btn-track-action col-delete-btn btn-dense-delete col-edit-only" title="Supprimer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                    </div>
                    <span class="dense-track-format">${escapeHtml(this.formatTrackBadge(trk))}</span>
                    <span class="dense-track-dur">${escapeHtml(trk.duration || "--:--")}</span>
                </div>
            </div>
        `;
    },

    async playTrackInAllCollection(alb, trkIdx, trackObj = null) {
        if (!alb) return;
        if (window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
            window.LocalMixManager.confirmInterruptIfNeeded(() => this.playTrackInAllCollection(alb, trkIdx, trackObj));
            return;
        }

        // Si la collection complète est déjà chargée dans this.playlist, retrouver directement le morceau sans tout reconstruire
        if (this.currentAlbum && this.currentAlbum.path === "system:all-collection" && this.playlist && this.playlist.length > 0) {
            let targetIdx = -1;
            const targetFp = (trackObj && (trackObj.filepath || trackObj.path))
                ? (trackObj.filepath || trackObj.path)
                : (alb.tracks && alb.tracks[trkIdx] ? (alb.tracks[trkIdx].filepath || alb.tracks[trkIdx].path) : "");

            if (targetFp) {
                const normFp = targetFp.replace(/\\/g, "/").toLowerCase();
                targetIdx = this.playlist.findIndex(t => (t.filepath || t.path || "").replace(/\\/g, "/").toLowerCase() === normFp);
            }
            if (targetIdx < 0 && alb.path) {
                const normAlb = (alb.path || "").replace(/\\/g, "/").toLowerCase();
                targetIdx = this.playlist.findIndex(t => (t.album_path || "").replace(/\\/g, "/").toLowerCase() === normAlb && (t.track_number === (trkIdx + 1) || String(t.id).endsWith(`-${trkIdx}`)));
            }
            if (targetIdx < 0) {
                const trkTitle = trackObj ? trackObj.title : (alb.tracks && alb.tracks[trkIdx] ? alb.tracks[trkIdx].title : null);
                if (trkTitle) {
                    const normTitle = trkTitle.toLowerCase().trim();
                    const normAlb = (alb.path || "").replace(/\\/g, "/").toLowerCase();
                    targetIdx = this.playlist.findIndex(t => (t.album_path || "").replace(/\\/g, "/").toLowerCase() === normAlb && (t.title || "").toLowerCase().trim() === normTitle);
                }
            }

            if (targetIdx >= 0) {
                this.currentIndex = targetIdx;
                if (this.playbackContext) this.playbackContext.currentIndex = targetIdx;
                this.playTrackAtIndex(targetIdx);
                if (typeof this.updateActiveTrackInAllContainer === "function") {
                    this.updateActiveTrackInAllContainer();
                }
                setTimeout(() => this.scrollToActiveTrack(true), 100);
                return;
            }
        }

        // Sinon, construire la liste ordonnée des pistes de toute la collection
        const catalogAlbums = (this._currentCatalogAlbums && this._currentCatalogAlbums.length > 0)
            ? this._currentCatalogAlbums
            : ((this.allCatalog && Array.isArray(this.allCatalog.albums)) ? this.allCatalog.albums : (this.libraryAlbums || []));

        if (!catalogAlbums || catalogAlbums.length === 0) {
            this.loadAlbum(alb.path, { autoPlay: true, startTrackIndex: trkIdx, isCollection: (this.librarySource === "library"), switchView: false });
            return;
        }

        const allTracks = [];
        for (const a of catalogAlbums) {
            const cover = a.cover_url || `/api/audio/cover?path=${encodeURIComponent(a.path)}`;
            const albTitle = a.title || "";
            const albArtist = a.artist || "";
            const albPath = a.path || "";
            const rawTracks = (a.tracks || []).slice().sort((t1, t2) => {
                const d1 = parseInt(t1.disc_number, 10) || 1;
                const d2 = parseInt(t2.disc_number, 10) || 1;
                if (d1 !== d2) return d1 - d2;
                return (parseInt(t1.track_number, 10) || 0) - (parseInt(t2.track_number, 10) || 0);
            });
            for (let idx = 0; idx < rawTracks.length; idx++) {
                const t = rawTracks[idx];
                const fp = t.filepath || t.path || "";
                const ext = fp.substring(fp.lastIndexOf(".")).toUpperCase().replace(".", "");
                const isVid = Boolean(t.is_video || t.type === "video" || ext === "MP4" || ext === "MKV" || ext === "WEBM");
                const isConc = Boolean(t.is_concert || a.is_concert || (isVid && (fp.toLowerCase().includes("[concert]") || fp.toLowerCase().includes("concert") || fp.toLowerCase().includes("live") || fp.toLowerCase().includes("tour"))));
                allTracks.push({
                    id: `collection-${albPath}-${idx}`,
                    type: isVid ? "video" : "audio",
                    title: t.title || t.filename || `Piste ${idx + 1}`,
                    artist: t.artist || albArtist || "Artiste inconnu",
                    album: t.album || albTitle || "Album",
                    album_path: albPath,
                    duration: t.duration || "--:--",
                    duration_seconds: t.duration_seconds || 0,
                    path: fp,
                    filepath: fp,
                    rel_path: fp,
                    format: ext || t.format || "M4A",
                    stream_url: t.stream_url || `/api/audio/stream-local?path=${encodeURIComponent(fp)}`,
                    cover_url: cover,
                    thumbnail_url: cover,
                    track_number: t.track_number || (idx + 1),
                    is_video: isVid,
                    is_concert: isConc
                });
            }
        }

        if (allTracks.length === 0) {
            this.loadAlbum(alb.path, { autoPlay: true, startTrackIndex: trkIdx, isCollection: (this.librarySource === "library"), switchView: false });
            return;
        }

        let targetIdx = -1;
        const targetFp = (trackObj && (trackObj.filepath || trackObj.path))
            ? (trackObj.filepath || trackObj.path)
            : (alb.tracks && alb.tracks[trkIdx] ? (alb.tracks[trkIdx].filepath || alb.tracks[trkIdx].path) : "");

        if (targetFp) {
            const normFp = targetFp.replace(/\\/g, "/").toLowerCase();
            targetIdx = allTracks.findIndex(t => (t.filepath || t.path || "").replace(/\\/g, "/").toLowerCase() === normFp);
        }
        if (targetIdx < 0 && alb.path) {
            const normAlb = (alb.path || "").replace(/\\/g, "/").toLowerCase();
            targetIdx = allTracks.findIndex(t => (t.album_path || "").replace(/\\/g, "/").toLowerCase() === normAlb && (t.track_number === (trkIdx + 1) || String(t.id).endsWith(`-${trkIdx}`)));
        }
        if (targetIdx < 0) {
            const trkTitle = trackObj ? trackObj.title : (alb.tracks && alb.tracks[trkIdx] ? alb.tracks[trkIdx].title : null);
            if (trkTitle) {
                const normTitle = trkTitle.toLowerCase().trim();
                const normAlb = (alb.path || "").replace(/\\/g, "/").toLowerCase();
                targetIdx = allTracks.findIndex(t => (t.album_path || "").replace(/\\/g, "/").toLowerCase() === normAlb && (t.title || "").toLowerCase().trim() === normTitle);
            }
        }
        if (targetIdx < 0) targetIdx = 0;

        // Conserver STRICTEMENT les options de lecture de l'utilisateur (isShuffle et repeatMode)
        const currentTargetTrack = allTracks[targetIdx];
        this.currentAlbum = {
            title: "Toute la Collection",
            artist: `${catalogAlbums.length} albums • ${allTracks.length} pistes`,
            year: "",
            genre: "Collection",
            cover_url: currentTargetTrack?.cover_url || alb.cover_url || "/static/placeholder-cover.svg",
            path: "system:all-collection",
            is_playlist: true,
            is_collection: true
        };
        this.activeAlbumPath = "system:all-collection";
        this.playlist = allTracks;
        this.activePlaylist = allTracks.slice();
        this.currentIndex = targetIdx;
        this.playbackContext = {
            album: this.currentAlbum,
            playlist: allTracks.slice(),
            currentIndex: targetIdx
        };
        this.isUserPlaylistActive = true;
        this.playbackOrigin = { view: "all", type: "all", path: "system:all-collection" };

        this.renderPlayerTab();
        if (typeof this.updateActiveTrackInAllContainer === "function") {
            this.updateActiveTrackInAllContainer();
        }
        if (this.isQueueDrawerOpen && typeof this.renderQueueDrawer === "function") {
            this.renderQueueDrawer();
        }
        this.updateMiniDockVisibility();
        this.playTrackAtIndex(targetIdx);
        setTimeout(() => this.scrollToActiveTrack(true), 100);
    },

    ensureAllContainerDelegation(container) {
        if (!container || container._hasAllDelegation) return;
        container._hasAllDelegation = true;

        container.addEventListener("click", (e) => {
            // ── ACTIONS BANNIÈRE GLOBALE ──
            if (e.target.closest(".btn-all-global-shuffle") || e.target.closest(".btn-all-collection-shuffle")) {
                e.stopPropagation();
                this.playEntireCollection({ shuffle: true });
                return;
            }
            if (e.target.closest(".btn-all-global-play") || e.target.closest(".btn-all-collection-play")) {
                e.stopPropagation();
                this.playEntireCollection({ shuffle: false });
                return;
            }
            if (e.target.closest(".btn-search-results-shuffle")) {
                e.stopPropagation();
                if (this._currentCatalogMatches && this._currentCatalogMatches.length > 0) {
                    this.playSearchResults(this._currentCatalogMatches, true);
                } else {
                    this.playEntireCollection({ shuffle: true });
                }
                return;
            }

            // ── 1. MODE CATALOGUE CONTINU ──
            const albBlock = e.target.closest(".player-all-album-block");
            if (albBlock) {
                const albIdx = parseInt(albBlock.getAttribute("data-alb-idx"), 10);
                const alb = (this._currentCatalogAlbums && this._currentCatalogAlbums[albIdx])
                    ? this._currentCatalogAlbums[albIdx]
                    : ((this.allCatalog && this.allCatalog.albums) ? this.allCatalog.albums.find(a => a.path === albBlock.getAttribute("data-alb-path")) : null);

                // Action Lire tout album
                if (e.target.closest(".btn-cat-alb-play")) {
                    e.stopPropagation();
                    this.playTrackInAllCollection(alb, 0, alb.tracks ? alb.tracks[0] : null);
                    return;
                }
                // Action Aléatoire album
                if (e.target.closest(".btn-cat-alb-shuffle")) {
                    e.stopPropagation();
                    this.loadAlbum(alb.path, { autoPlay: true, shuffle: true, isCollection: (this.librarySource === "library"), switchView: false });
                    return;
                }
                // Action Ensuite album
                if (e.target.closest(".btn-cat-alb-next")) {
                    e.stopPropagation();
                    this.enqueueAlbum(alb.path, true);
                    return;
                }
                // Action + File album
                if (e.target.closest(".btn-cat-alb-queue")) {
                    e.stopPropagation();
                    this.enqueueAlbum(alb.path, false);
                    return;
                }
                // Action + Playlist album
                if (e.target.closest(".btn-cat-alb-playlist")) {
                    e.stopPropagation();
                    if (typeof openAddToPlaylistModal === "function") {
                        openAddToPlaylistModal({
                            type: "album",
                            title: alb.title || "Album",
                            artist: alb.artist || "Artiste",
                            path: alb.path,
                            tracks_count: alb.tracks_count || (alb.tracks ? alb.tracks.length : 0),
                            cover_url: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`
                        });
                    }
                    return;
                }
                if (e.target.closest(".btn-cat-alb-folder")) {
                    e.stopPropagation();
                    if (alb && typeof window.openFolderInExplorer === "function") {
                        window.openFolderInExplorer(alb.path);
                    }
                    return;
                }
                if (e.target.closest(".btn-cat-alb-cover")) {
                    e.stopPropagation();
                    if (alb && window.CollectionEditMode && typeof window.CollectionEditMode.openChangeAlbumCoverModal === "function") {
                        window.CollectionEditMode.openChangeAlbumCoverModal(alb.path, alb);
                    }
                    return;
                }
                if (e.target.closest(".btn-cat-alb-edit")) {
                    e.stopPropagation();
                    if (alb && window.CollectionEditMode) window.CollectionEditMode.openEditAlbumModal(alb.path);
                    return;
                }
                if (e.target.closest(".btn-cat-alb-delete")) {
                    e.stopPropagation();
                    if (alb && window.CollectionEditMode) {
                        window.CollectionEditMode.confirmAndDelete({
                            path: alb.path,
                            type: "album",
                            name: alb.title || "Album"
                        });
                    }
                    return;
                }

                // Actions Piste
                const trkItem = e.target.closest(".player-track-item");
                if (trkItem) {
                    const trkIdx = parseInt(trkItem.getAttribute("data-trk-idx"), 10);
                    if (e.target.closest(".btn-cat-track-up")) {
                        e.stopPropagation();
                        if (alb && window.CollectionEditMode) window.CollectionEditMode.moveTrackOrderQuick(alb.path, trkIdx, -1);
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-down")) {
                        e.stopPropagation();
                        if (alb && window.CollectionEditMode) window.CollectionEditMode.moveTrackOrderQuick(alb.path, trkIdx, 1);
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-edit")) {
                        e.stopPropagation();
                        if (alb && alb.tracks && alb.tracks[trkIdx] && window.CollectionEditMode) {
                            window.CollectionEditMode.openEditTrackModal(alb.tracks[trkIdx], alb);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-delete")) {
                        e.stopPropagation();
                        if (alb && alb.tracks && alb.tracks[trkIdx] && window.CollectionEditMode) {
                            const trk = alb.tracks[trkIdx];
                            const fp = trk.filepath || trk.path || (alb.path && trk.filename ? `${alb.path}\\${trk.filename}` : "");
                            window.CollectionEditMode.confirmAndDelete({
                                path: fp,
                                type: "track",
                                name: trk.title || trk.filename || "Titre"
                            });
                        }
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-play")) {
                        e.stopPropagation();
                        this.playTrackInAllCollection(alb, trkIdx, alb.tracks ? alb.tracks[trkIdx] : null);
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-next")) {
                        e.stopPropagation();
                        if (alb.tracks && alb.tracks[trkIdx]) {
                            this.enqueueTrack(alb.tracks[trkIdx], alb, true);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-enqueue")) {
                        e.stopPropagation();
                        if (alb.tracks && alb.tracks[trkIdx]) {
                            this.enqueueTrack(alb.tracks[trkIdx], alb, false);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-mix")) {
                        e.stopPropagation();
                        if (alb.tracks && alb.tracks[trkIdx] && window.LocalMixManager) {
                            const trk = alb.tracks[trkIdx];
                            const fp = trk.filepath || trk.path || (alb.path && trk.filename ? `${alb.path}\\${trk.filename}` : "");
                            window.LocalMixManager.startMixFromTrack(Object.assign({}, trk, { filepath: fp, path: fp }), alb);
                        }
                        return;
                    }
                    if (e.target.closest(".btn-cat-track-playlist")) {
                        e.stopPropagation();
                        if (alb.tracks && alb.tracks[trkIdx] && typeof openAddToPlaylistModal === "function") {
                            const trk = alb.tracks[trkIdx];
                            openAddToPlaylistModal({
                                type: trk.type === "video" ? "video" : "audio",
                                title: trk.title || trk.filename || "Piste",
                                artist: trk.artist || alb.artist || "Artiste",
                                duration: trk.duration_seconds || trk.duration || 0,
                                path: trk.path || trk.filepath || (alb.path ? `${alb.path}\\${trk.filename}` : trk.filename),
                                album_title: alb.title,
                                cover_url: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`
                            });
                        }
                        return;
                    }

                    // Clic direct sur la ligne de piste
                    if (!e.target.closest(".btn-track-action")) {
                        this.playTrackInAllCollection(alb, trkIdx, alb.tracks ? alb.tracks[trkIdx] : null);
                    }
                }
                return;
            }

            // ── 2. MODE RECHERCHE DENSE ──
            const denseRow = e.target.closest(".dense-track-row");
            if (denseRow) {
                const mIdx = parseInt(denseRow.getAttribute("data-match-idx"), 10);
                const match = (this._currentCatalogMatches && this._currentCatalogMatches[mIdx])
                    ? this._currentCatalogMatches[mIdx]
                    : null;
                if (!match) return;

                const albPath = match.album.path;
                const trkIdx = match.trackIndex;

                if (e.target.closest(".btn-dense-play")) {
                    e.stopPropagation();
                    this.playTrackInAllCollection(match.album, trkIdx, match.track);
                    return;
                }
                if (e.target.closest(".btn-dense-next")) {
                    e.stopPropagation();
                    this.enqueueTrack(match.track, match.album, true);
                    return;
                }
                if (e.target.closest(".btn-dense-enqueue")) {
                    e.stopPropagation();
                    this.enqueueTrack(match.track, match.album, false);
                    return;
                }
                if (e.target.closest(".btn-dense-mix")) {
                    e.stopPropagation();
                    if (window.LocalMixManager) {
                        const trk = match.track;
                        const alb = match.album;
                        const fp = trk.filepath || trk.path || (alb.path && trk.filename ? `${alb.path}\\${trk.filename}` : "");
                        window.LocalMixManager.startMixFromTrack(Object.assign({}, trk, { filepath: fp, path: fp }), alb);
                    }
                    return;
                }
                if (e.target.closest(".btn-dense-playlist")) {
                    e.stopPropagation();
                    if (typeof openAddToPlaylistModal === "function") {
                        const trk = match.track;
                        const alb = match.album;
                        openAddToPlaylistModal({
                            type: trk.type === "video" ? "video" : "audio",
                            title: trk.title || trk.filename || "Piste",
                            artist: trk.artist || alb.artist || "Artiste",
                            duration: trk.duration_seconds || trk.duration || 0,
                            path: trk.path || trk.filepath || (alb.path ? `${alb.path}\\${trk.filename}` : trk.filename),
                            album_title: alb.title,
                            cover_url: alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`
                        });
                    }
                    return;
                }
                if (e.target.closest(".btn-dense-edit")) {
                    e.stopPropagation();
                    if (window.CollectionEditMode) {
                        window.CollectionEditMode.openEditTrackModal(match.track, match.album);
                    }
                    return;
                }
                if (e.target.closest(".btn-dense-delete")) {
                    e.stopPropagation();
                    if (window.CollectionEditMode) {
                        const trk = match.track;
                        const alb = match.album;
                        const fp = trk.filepath || trk.path || (alb.path && trk.filename ? `${alb.path}\\${trk.filename}` : "");
                        window.CollectionEditMode.confirmAndDelete({
                            path: fp,
                            type: "track",
                            name: trk.title || trk.filename || "Titre"
                        });
                    }
                    return;
                }

                // Clic direct sur la ligne dense
                if (!e.target.closest(".btn-track-action")) {
                    this.playTrackInAllCollection(match.album, trkIdx, match.track);
                }
            }
        });
    },

    renderCatalogAlbums() {
        const container = document.getElementById("player-all-container");
        const countIndicator = document.getElementById("player-count-indicator") || document.getElementById("player-all-count-indicator");
        if (!container) return;

        const albums = (this.allCatalog && this.allCatalog.albums) ? this.allCatalog.albums.slice() : [];
        const totalTracks = this.allCatalog ? (this.allCatalog.total_tracks || 0) : 0;

        // Tri des albums du catalogue selon le mode sélectionné
        const catSort = this.sortModeAllCatalog || "artist-asc";
        albums.sort((a, b) => {
            const artA = (a.artist || "").toLowerCase();
            const artB = (b.artist || "").toLowerCase();
            const titA = (a.title || "").toLowerCase();
            const titB = (b.title || "").toLowerCase();
            const genA = (a.genre || "").toLowerCase();
            const genB = (b.genre || "").toLowerCase();
            const yrA = parseInt(a.year, 10) || 0;
            const yrB = parseInt(b.year, 10) || 0;
            const trkA = parseInt(a.tracks_count || (a.tracks ? a.tracks.length : 0), 10) || 0;
            const trkB = parseInt(b.tracks_count || (b.tracks ? b.tracks.length : 0), 10) || 0;

            switch (catSort) {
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
                case "year-desc":
                    return yrB - yrA || artA.localeCompare(artB);
                case "year-asc":
                    if (!yrA && yrB) return 1;
                    if (yrA && !yrB) return -1;
                    return yrA - yrB || artA.localeCompare(artB);
                case "tracks-desc":
                    return trkB - trkA || artA.localeCompare(artB);
                default:
                    return artA.localeCompare(artB) || titA.localeCompare(titB);
            }
        });

        this._currentCatalogAlbums = albums;

        if (countIndicator) {
            countIndicator.textContent = `${totalTracks} titres • ${albums.length} album${albums.length > 1 ? "s" : ""}`;
        }

        if (albums.length === 0) {
            container.innerHTML = `
                <div class="empty-state" style="padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("albums", 40) : ""}</div>
                    <h4>Aucun album trouvé</h4>
                    <p class="text-muted" style="font-size: 0.88rem;">Aucun morceau disponible dans cette source.</p>
                </div>
            `;
            return;
        }

        // OPT: Rendu direct complet en une seule passe sans découpage (chunking) visuel.
        // content-visibility: auto assure que le navigateur ne calcule et ne peint que les blocs visibles à l'écran.
        const bannerHtml = `
            <div class="player-all-catalog-banner">
                <div class="player-all-catalog-info">
                    <span class="player-all-catalog-icon ui-icon">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("globe", 18) : ""}</span>
                    <div class="player-all-catalog-texts">
                        <span class="player-all-catalog-title">Catalogue Intégral</span>
                        <span class="player-all-catalog-sub">${totalTracks} titres • ${albums.length} album${albums.length > 1 ? "s" : ""}</span>
                    </div>
                </div>
                <div class="player-all-catalog-actions">
                    <button type="button" class="btn btn-sm btn-primary btn-all-global-shuffle" id="btn-all-banner-shuffle" title="Lancer une lecture aléatoire qui pioche dans tous les titres de la collection">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                        <span>Aléatoire (Toute la collection)</span>
                    </button>
                    <button type="button" class="btn btn-sm btn-secondary btn-all-global-play" id="btn-all-banner-play" title="Lire tous les morceaux de la collection dans l'ordre">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                        <span>Tout lire</span>
                    </button>
                </div>
            </div>
        `;
        const allParts = [bannerHtml];
        for (let i = 0; i < albums.length; i++) {
            allParts.push(this._buildCatalogAlbumBlockHtml(albums[i], i));
        }

        container.innerHTML = allParts.join("");
        this.ensureAllContainerDelegation(container);
        if (typeof syncPlayerControlsHeight === "function") {
            requestAnimationFrame(syncPlayerControlsHeight);
        }

        if (this.currentView === "all") {
            if (this.isPlaying || this.currentIndex >= 0) {
                this.updateActiveTrackInAllContainer();
            }
            const targetAllY = (this.savedScrollPositions && typeof this.savedScrollPositions["all"] === "number")
                ? this.savedScrollPositions["all"]
                : 0;
            this.restoreScrollPosition(targetAllY);
        }
    },

    bindCatalogAlbumEvents(container, albums) {
        // OPT: Remplacé par délégation d'événements unique (0 ms de liaison pour des milliers d'éléments)
        this.ensureAllContainerDelegation(container);
    },

    highlightMatch(text, query) {
        if (!text || !query) return escapeHtml(text || "");
        const s = String(text);
        const q = String(query).toLowerCase();
        const idx = s.toLowerCase().indexOf(q);
        if (idx === -1) return escapeHtml(s);
        return escapeHtml(s.substring(0, idx)) +
               `<mark class="search-highlight">${escapeHtml(s.substring(idx, idx + q.length))}</mark>` +
               escapeHtml(s.substring(idx + q.length));
    },

    renderCatalogSearch(query) {
        const container = document.getElementById("player-all-container");
        const countIndicator = document.getElementById("player-count-indicator") || document.getElementById("player-all-count-indicator");
        if (!container) return;

        const albums = (this.allCatalog && this.allCatalog.albums) ? this.allCatalog.albums : [];
        const matches = [];

        // OPT: Recherche instantanée via haystack pré-normalisé
        for (const alb of albums) {
            const albTitleMatch = (alb.title || "").toLowerCase().includes(query);
            const albArtistMatch = (alb.artist || "").toLowerCase().includes(query);

            for (let i = 0; i < (alb.tracks || []).length; i++) {
                const trk = alb.tracks[i];
                const isMatch = trk._haystack
                    ? trk._haystack.includes(query)
                    : (albTitleMatch || albArtistMatch ||
                       (trk.title || "").toLowerCase().includes(query) ||
                       (trk.artist || "").toLowerCase().includes(query));

                if (isMatch) {
                    matches.push({
                        track: trk,
                        album: alb,
                        trackIndex: i
                    });
                }
            }
        }

        if (countIndicator) {
            countIndicator.textContent = `${matches.length} titre${matches.length > 1 ? "s" : ""} trouvé${matches.length > 1 ? "s" : ""}`;
        }

        if (matches.length === 0) {
            container.innerHTML = `
                <div class="empty-state" style="padding: 40px 20px; text-align: center;">
                    <div class="ui-icon" style="opacity: 0.45; margin-bottom: 8px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("search", 40) : ""}</div>
                    <h4>Aucun titre trouvé</h4>
                    <p class="text-muted" style="font-size: 0.88rem;">Aucun morceau ne correspond à « <strong>${escapeHtml(query)}</strong> ».</p>
                </div>
            `;
            return;
        }

        // Tri des résultats de recherche selon le mode sélectionné
        const sMode = this.sortModeAllSearch || "relevance";
        if (sMode !== "relevance") {
            const parseDurationSeconds = (d) => {
                if (!d || typeof d !== "string") return 0;
                const parts = d.split(":").map(p => parseInt(p, 10) || 0);
                if (parts.length === 2) return parts[0] * 60 + parts[1];
                if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
                return 0;
            };

            matches.sort((a, b) => {
                const trkA = (a.track.title || "").toLowerCase();
                const trkB = (b.track.title || "").toLowerCase();
                const artA = (a.track.artist || a.album.artist || "").toLowerCase();
                const artB = (b.track.artist || b.album.artist || "").toLowerCase();
                const albA = (a.album.title || "").toLowerCase();
                const albB = (b.album.title || "").toLowerCase();
                const durA = parseDurationSeconds(a.track.duration);
                const durB = parseDurationSeconds(b.track.duration);

                switch (sMode) {
                    case "title-asc":
                        return trkA.localeCompare(trkB) || artA.localeCompare(artB);
                    case "title-desc":
                        return trkB.localeCompare(trkA) || artA.localeCompare(artB);
                    case "artist-asc":
                        return artA.localeCompare(artB) || trkA.localeCompare(trkB);
                    case "artist-desc":
                        return artB.localeCompare(artA) || trkA.localeCompare(trkB);
                    case "album-asc":
                        return albA.localeCompare(albB) || trkA.localeCompare(trkB);
                    case "album-desc":
                        return albB.localeCompare(albA) || trkA.localeCompare(trkB);
                    case "genre-asc": {
                        const genA = (a.track.genre || a.album.genre || "").toLowerCase();
                        const genB = (b.track.genre || b.album.genre || "").toLowerCase();
                        if (!genA && genB) return 1;
                        if (genA && !genB) return -1;
                        return genA.localeCompare(genB) || artA.localeCompare(artB) || trkA.localeCompare(trkB);
                    }
                    case "genre-desc": {
                        const genA = (a.track.genre || a.album.genre || "").toLowerCase();
                        const genB = (b.track.genre || b.album.genre || "").toLowerCase();
                        if (!genA && genB) return 1;
                        if (genA && !genB) return -1;
                        return genB.localeCompare(genA) || artA.localeCompare(artB) || trkA.localeCompare(trkB);
                    }
                    case "dur-desc":
                        return durB - durA || trkA.localeCompare(trkB);
                    case "dur-asc":
                        return durA - durB || trkA.localeCompare(trkB);
                    default:
                        return 0;
                }
            });
        }

        this._currentCatalogMatches = matches;

        const isCurrentAlbumActive = Boolean(this.activeAlbumPath);
        const rowsParts = [];
        for (let i = 0; i < matches.length; i++) {
            rowsParts.push(this._buildDenseSearchRowHtml(matches[i], i, query, isCurrentAlbumActive));
        }

        const searchBannerHtml = `
            <div class="player-all-catalog-banner">
                <div class="player-all-catalog-info">
                    <span class="player-all-catalog-icon ui-icon">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("search", 18) : ""}</span>
                    <div class="player-all-catalog-texts">
                        <span class="player-all-catalog-title">${matches.length} titre${matches.length > 1 ? "s" : ""} trouvé${matches.length > 1 ? "s" : ""}</span>
                        <span class="player-all-catalog-sub">Recherche : « ${escapeHtml(query)} »</span>
                    </div>
                </div>
                <div class="player-all-catalog-actions">
                    <button type="button" class="btn btn-sm btn-primary btn-search-results-shuffle" title="Lire ces ${matches.length} titres en mode aléatoire">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                        <span>Aléatoire (${matches.length} titres)</span>
                    </button>
                    <button type="button" class="btn btn-sm btn-secondary btn-all-global-shuffle" title="Lancer une lecture aléatoire de toute la collection">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                        <span>Aléatoire (Collection)</span>
                    </button>
                </div>
            </div>
        `;

        container.innerHTML = `
            ${searchBannerHtml}
            <div class="player-dense-search-container" id="player-dense-search-wrapper">
                <div class="dense-track-header">
                    <div style="width: 280px; max-width: 320px;">Artiste & Album</div>
                    <div style="flex: 1; display: flex; justify-content: space-between;">
                        <span>Titre du morceau</span>
                        <span>Durée</span>
                    </div>
                </div>
                ${rowsParts.join("")}
            </div>
        `;

        this.ensureAllContainerDelegation(container);
        if (typeof syncPlayerControlsHeight === "function") {
            requestAnimationFrame(syncPlayerControlsHeight);
        }
    },
});
