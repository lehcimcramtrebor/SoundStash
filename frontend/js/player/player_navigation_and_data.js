// =========================================================
// SoundStash - Player / Navigation, Scroll, Tris & Données Bibliothèque
// Bornes scroll, vues/contextes retour, cache albums & refresh library
// =========================================================

Object.assign(window.AudioPlayer, {
    resetPlayerScroll() {
        if (typeof window.setAppScrollY === "function") {
            window.setAppScrollY(0, "instant");
        } else {
            try {
                window.scrollTo({ top: 0, left: 0, behavior: "instant" });
            } catch (_) {
                try { window.scrollTo(0, 0); } catch (_) {}
            }
            if (document.documentElement) {
                document.documentElement.scrollTop = 0;
                document.documentElement.scrollLeft = 0;
            }
            if (document.body) {
                document.body.scrollTop = 0;
                document.body.scrollLeft = 0;
            }
        }

        const ids = [
            "tab-player",
            "player-view-now-playing",
            "player-main-layout",
            "player-tracklist-container",
            "player-albums-grid",
            "player-all-container",
            "player-view-all"
        ];
        ids.forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                try {
                    el.scrollTop = 0;
                    el.scrollLeft = 0;
                } catch (_) {}
            }
        });

        const selectors = [
            ".player-tracklist-wrapper",
            ".all-album-tracks",
            ".player-tracklist-col",
            ".player-tracklist-list",
            ".app-content",
            ".app-container",
            "main"
        ];
        selectors.forEach(sel => {
            document.querySelectorAll(sel).forEach(el => {
                try {
                    el.scrollTop = 0;
                    el.scrollLeft = 0;
                } catch (_) {}
            });
        });
    },

    cancelPendingScrolls() {
        if (this._scrollRafId) {
            cancelAnimationFrame(this._scrollRafId);
            this._scrollRafId = null;
        }
        if (this._scrollTimeoutId) {
            clearTimeout(this._scrollTimeoutId);
            this._scrollTimeoutId = null;
        }
        if (this._restoreScrollTimer1) {
            clearTimeout(this._restoreScrollTimer1);
            this._restoreScrollTimer1 = null;
        }
        if (this._restoreScrollTimer2) {
            clearTimeout(this._restoreScrollTimer2);
            this._restoreScrollTimer2 = null;
        }
        if (this._restoreScrollTimer3) {
            clearTimeout(this._restoreScrollTimer3);
            this._restoreScrollTimer3 = null;
        }
    },

    resetPlayerScrollRobust() {
        this.cancelPendingScrolls();
        this.resetPlayerScroll();
        if (typeof requestAnimationFrame === "function") {
            this._scrollRafId = requestAnimationFrame(() => {
                this.resetPlayerScroll();
                this._scrollRafId = null;
            });
        }
    },

    getHeaderCollapseOffset() {
        return 0;
    },

    getMaxAllowedScroll() {
        const controlsCard = document.getElementById("player-controls-card");
        const contentCard = document.getElementById("player-content-card");
        if (!controlsCard || !contentCard) return 0;

        const controlsHeight = Math.round(controlsCard.getBoundingClientRect().height || controlsCard.offsetHeight || 140);
        const viewportHeight = window.innerHeight || 800;
        const controlsMargin = 16;

        // Prise en compte dynamique de la barre persistante du bas (centre de commande)
        const persistentBar = document.getElementById("persistent-player-bar");
        const isBarVisible = Boolean(
            persistentBar &&
            persistentBar.style.display !== "none" &&
            !persistentBar.classList.contains("hidden") &&
            (persistentBar.offsetHeight || 0) > 0
        );
        const bottomDockHeight = isBarVisible ? Math.round(persistentBar.offsetHeight + 16) : 0;

        // Espace libre visible sous le bandeau de commandes et au-dessus de la barre persistante
        const availableBelowControls = Math.max(0, viewportHeight - controlsHeight - controlsMargin - bottomDockHeight);

        const activePane = contentCard.querySelector(".player-view-pane:not([style*='display: none'])") || contentCard;
        const panePaddingBottom = activePane ? (parseFloat(getComputedStyle(activePane).paddingBottom) || 0) : 0;
        const naturalContentHeight = Math.max(0, (activePane ? activePane.scrollHeight : contentCard.scrollHeight) - panePaddingBottom);

        // Si le contenu réel tient entièrement dans l'espace disponible sous le bandeau :
        // Aucun défilement n'est nécessaire ni autorisé !
        if (naturalContentHeight <= availableBelowControls) {
            return 0;
        }

        // Si le contenu dépasse la hauteur visible, le scroll maximal permet d'atteindre
        // le fond physique complet du document afin que tous les éléments (dernières pistes, jaquettes)
        // soient 100% dégagés et visibles au-dessus du centre de commande du bas
        const scrollRoot = document.getElementById("app-scroll-root");
        const docScrollHeight = scrollRoot
            ? scrollRoot.scrollHeight
            : Math.max(
                document.documentElement ? document.documentElement.scrollHeight : 0,
                document.body ? document.body.scrollHeight : 0
            );
        const docMaxScroll = Math.max(0, docScrollHeight - viewportHeight);

        return docMaxScroll;
    },

    updateScrollBounds() {
        const controlsCard = document.getElementById("player-controls-card");
        const contentCard = document.getElementById("player-content-card");
        if (!controlsCard || !contentCard) return;

        contentCard.style.minHeight = "";
        const activePane = contentCard.querySelector(".player-view-pane:not([style*='display: none'])");
        if (activePane) {
            activePane.style.minHeight = "";
        }

        // Si la position de défilement actuelle dépasse la limite autorisée pour la vue, recaler immédiatement
        const maxAllowed = this.getMaxAllowedScroll();
        const currentY = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
        if (currentY > maxAllowed) {
            if (typeof window.setAppScrollY === "function") {
                window.setAppScrollY(maxAllowed, "instant");
            } else {
                try {
                    window.scrollTo({ top: maxAllowed, left: 0, behavior: "instant" });
                } catch (_) {}
            }
            const cv = this.currentView;
            if (cv && cv !== "now-playing") {
                if (!this.savedScrollPositions) this.savedScrollPositions = {};
                if (cv === "albums" && this.isAlbumDetailOpen) {
                    this.savedScrollPositions["album_detail"] = maxAllowed;
                } else if (cv === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                    this.savedScrollPositions["playlist_detail"] = maxAllowed;
                } else {
                    this.savedScrollPositions[cv] = maxAllowed;
                }
            }
        }
    },

    restoreScrollPosition(targetY) {
        if (typeof targetY !== "number" || isNaN(targetY) || targetY < 0) targetY = 0;
        this.updateScrollBounds();
        this.cancelPendingScrolls();
        this._isRestoringScroll = true;

        const requestedY = targetY;

        const doScroll = () => {
            const currentMax = this.getMaxAllowedScroll();
            const effectiveY = Math.min(requestedY, currentMax);
            if (typeof window.setAppScrollY === "function") {
                window.setAppScrollY(effectiveY, "instant");
            } else {
                try {
                    window.scrollTo({ top: effectiveY, left: 0, behavior: "instant" });
                } catch (_) {
                    try { window.scrollTo(0, effectiveY); } catch (_) {}
                }
                if (document.documentElement) document.documentElement.scrollTop = effectiveY;
                if (document.body) document.body.scrollTop = effectiveY;
            }
        };

        doScroll();
        if (typeof requestAnimationFrame === "function") {
            this._scrollRafId = requestAnimationFrame(() => {
                doScroll();
                this._scrollRafId = null;
            });
        }
        this._restoreScrollTimer1 = setTimeout(() => { doScroll(); this._restoreScrollTimer1 = null; }, 30);
        this._restoreScrollTimer2 = setTimeout(() => { doScroll(); this._restoreScrollTimer2 = null; }, 90);
        this._restoreScrollTimer3 = setTimeout(() => {
            doScroll();
            this._restoreScrollTimer3 = null;
            this._isRestoringScroll = false;
        }, 200);
    },

    setView(view) {
        if (document.activeElement && typeof document.activeElement.blur === "function" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
            try { document.activeElement.blur(); } catch (_) {}
        }
        if (view === "all" && !this.isCatalogReady) {
            if (typeof showToast === "function") {
                showToast("Préparation du catalogue en cours, disponible dans un instant...", "info");
            }
            view = "albums";
        }

        if (view === this.currentView && !this.isAlbumDetailOpen) {
            return;
        }

        if (view === "now-playing" && window.isVideoPlayingInBackground && window.reopenVideoModal) {
            window.reopenVideoModal();
        }

        const prevV = this.currentView;
        const currentY = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);

        // Mémoriser la position de défilement de la vue qu'on quitte si ce n'est pas "now-playing"
        if (prevV && prevV !== "now-playing") {
            if (!this.savedScrollPositions) this.savedScrollPositions = {};
            if (prevV === "albums" && this.isAlbumDetailOpen) {
                this.savedScrollPositions["album_detail"] = currentY;
            } else if (prevV === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
                this.savedScrollPositions["playlist_detail"] = currentY;
            } else {
                this.savedScrollPositions[prevV] = currentY;
            }
        }

        // Mémoriser la vue précédente lors de la transition vers "now-playing"
        if (prevV && prevV !== "now-playing" && view === "now-playing") {
            this.previousView = prevV;
        } else if (view !== "now-playing") {
            this.previousModeWasWorkshop = false;
        }

        if (prevV === "albums" && view !== "albums" && view !== "now-playing" && this.isAlbumDetailOpen) {
            this._followingNowPlayingDetail = false;
            this.closeAlbumDetail(false);
        }
        if (prevV === "albums" && view !== "albums" && view !== "now-playing") {
            this.selectedArtistFilter = null;
            this.selectedGenreFilter = null;
        }
        if (prevV === "playlists" && view !== "playlists" && view !== "now-playing" && window.UserPlaylists && window.UserPlaylists.isDetailOpen) {
            window.UserPlaylists.closeDetail();
        }

        // Gestion du scroll indépendant par onglet et initialisation au démarrage
        if (!this._visitedTabs) {
            this._visitedTabs = new Set();
            if (prevV) this._visitedTabs.add(prevV);
        }

        let targetY = 0;
        if (view !== "now-playing") {
            const isFirstVisit = !this._visitedTabs.has(view);
            this._visitedTabs.add(view);

            if (isFirstVisit) {
                targetY = 0;
                if (!this.savedScrollPositions) this.savedScrollPositions = {};
                this.savedScrollPositions[view] = targetY;
            } else {
                targetY = (this.savedScrollPositions && typeof this.savedScrollPositions[view] === "number")
                    ? this.savedScrollPositions[view]
                    : 0;
            }
        }

        this.currentView = view;

        // Mettre à jour les sous-onglets
        document.querySelectorAll(".player-subtab-btn").forEach(btn => {
            btn.classList.toggle("active", btn.getAttribute("data-pview") === view);
        });

        // Afficher/Masquer les panneaux
        const panes = {
            "search": document.getElementById("player-view-search"),
            "albums": document.getElementById("player-view-albums"),
            "all": document.getElementById("player-view-all"),
            "artists": document.getElementById("player-view-artists"),
            "genres": document.getElementById("player-view-genres"),
            "videos": document.getElementById("player-view-videos"),
            "concerts": document.getElementById("player-view-concerts"),
            "spectacles": document.getElementById("player-view-spectacles"),
            "playlists": document.getElementById("player-view-playlists"),
            "radios": document.getElementById("player-view-radios"),
            "now-playing": document.getElementById("player-view-now-playing")
        };

        Object.keys(panes).forEach(k => {
            if (panes[k]) {
                panes[k].style.display = (k === view) ? "block" : "none";
            }
        });

        // La barre de recherche/outils reste accessible sur tous les onglets de navigation (masquée uniquement en Grand Écran ou Détail d'album)
        const toolbar = document.getElementById("player-toolbar-row");
        if (toolbar) {
            const shouldHideToolbar = (
                view === "now-playing" ||
                view === "radios" ||
                (view === "albums" && this.isAlbumDetailOpen)
            );
            toolbar.style.display = shouldHideToolbar ? "none" : "flex";
        }
        this.updateDetailContextBar();
        if (typeof this.updateActiveFilterBanner === "function") this.updateActiveFilterBanner();
        if (typeof syncPlayerControlsHeight === "function") syncPlayerControlsHeight();

        // Mettre à jour la barre de retour depuis "En cours d'écoute"
        this.updateNowPlayingBackLabel();

        // Synchroniser le champ de recherche globale et son bouton d'effacement
        const searchInput = document.getElementById("player-search-input");
        const searchClearBtn = document.getElementById("player-search-clear-btn");
        const radiosSearchInput = document.getElementById("radios-search-input");
        const radiosClearBtn = document.getElementById("radios-search-clear-btn");

        const q = this.globalSearchQuery || "";
        if (searchInput && document.activeElement !== searchInput) {
            searchInput.value = q;
            if (searchClearBtn) searchClearBtn.style.display = q ? "block" : "none";
        }
        if (radiosSearchInput && document.activeElement !== radiosSearchInput) {
            radiosSearchInput.value = q;
            if (radiosClearBtn) radiosClearBtn.style.display = q ? "flex" : "none";
        }

        // Répercuter la recherche active sur les filtres de la vue courante
        this.searchFilter = q;
        this.videosSearchFilter = q;
        this.concertsSearchFilter = q;
        this.spectaclesSearchFilter = q;
        this.allSearchQuery = q;
        if (window.UserPlaylists) window.UserPlaylists.searchFilter = q;
        if (view === "radios" && window.RadioManager) {
            window.RadioManager.state.searchQuery = q;
            window.RadioManager.handleSearch(q);
        }

        // Maintenir les pastilles de résultat à jour sur chaque sous-onglet
        this.updateSearchTabBadges(q);

        this.updateSortSelectForView(view);

        this.updateMiniDockVisibility();
        this.updateFloatingBarVisibility();
        if (view === "now-playing" && !this.isRadioPlaying && typeof this.syncNowPlayingAlbumForTrack === "function") {
            const effTrack = typeof this.getEffectiveCurrentTrack === "function" ? this.getEffectiveCurrentTrack() : null;
            if (effTrack && typeof this.resolveTrackAlbumPath === "function") {
                const effAlb = this._normTrackPath(this.resolveTrackAlbumPath(effTrack));
                const dispAlb = this._normTrackPath(this.nowPlayingDisplayAlbum && this.nowPlayingDisplayAlbum.path);
                if (effAlb && dispAlb !== effAlb) {
                    this.syncNowPlayingAlbumForTrack(effTrack);
                }
            }
        }
        this.renderCurrentView();

        if (view === "now-playing") {
            this.resetPlayerScrollRobust();
            this.updateNowPlayingBackLabel();
            // Scroll précis vers la piste active dès l'ouverture de la vue
            setTimeout(() => {
                this.scrollToActiveTrack(true);
            }, 180);
        } else {
            this.restoreScrollPosition(targetY);
        }
    },

    /**
     * Fait défiler la page pour placer la piste active dans le champ visible utile,
     * en respectant impérativement les zones de sécurité :
     * - Ne passe JAMAIS sous le header sticky supérieur
     * - Ne passe JAMAIS sous le mini-lecteur flottant inférieur
     * - N'effectue aucun scroll superflu si le morceau est déjà confortablement visible
     */
    scrollToActiveTrack(force = false) {
        const scrollKey = this.getActiveTrackScrollKey();
        if (!force && this._lastScrolledTrackKey === scrollKey) {
            return;
        }
        this._lastScrolledTrackKey = scrollKey;
        this.cancelPendingScrolls();

        this._scrollRafId = requestAnimationFrame(() => {
            this._scrollRafId = null;

            let activeItem = null;
            if (this.currentView === "playlists") {
                activeItem = document.querySelector("#playlist-tracks-body tr.active-track-row");
            } else if (this.currentView === "albums") {
                if (this.isAlbumDetailOpen) {
                    activeItem = document.querySelector("#player-album-detail-block .player-track-item.active");
                }
            } else if (this.currentView === "all") {
                if (typeof this.updateActiveTrackInAllContainer === "function") {
                    this.updateActiveTrackInAllContainer();
                }
                activeItem = document.querySelector("#player-view-all .player-track-item.active, #player-view-all .dense-track-row.active");
            } else if (this.currentView === "now-playing") {
                activeItem = document.querySelector("#player-tracklist-container .player-track-item.active");
            }

            // Fallback si rien trouvé dans la vue spécifique
            if (!activeItem) {
                const candidates = document.querySelectorAll(
                    "#player-view-all .player-track-item.active, " +
                    "#player-view-all .dense-track-row.active, " +
                    "#playlist-tracks-body tr.active-track-row, " +
                    "#player-album-detail-block .player-track-item.active, " +
                    "#player-tracklist-container .player-track-item.active, " +
                    ".dense-track-row.active"
                );
                for (const cand of candidates) {
                    const r = cand.getBoundingClientRect();
                    if (r.height > 0 && r.width > 0 && cand.offsetParent !== null) {
                        activeItem = cand;
                        break;
                    }
                }
            }

            if (!activeItem) return;

            const rect = activeItem.getBoundingClientRect();
            // CRITIQUE : Si l'élément est dans un conteneur masqué ou n'a aucune dimension, NE JAMAIS scroller !
            if (rect.height <= 0 || rect.width <= 0) return;

            // 1. En-tête supérieur sticky (#player-controls-card + bannière sticky « Catalogue Intégral » en vue Tout)
            const headerCard = document.getElementById("player-controls-card");
            const headerHeight = headerCard ? (headerCard.offsetHeight || headerCard.getBoundingClientRect().height) : 150;
            // Quand le document scrolle, headerCard colle au top (top: 8px), son bas est donc à headerHeight + 8 du viewport
            let effectiveHeaderBottom = Math.max(headerHeight, 130);
            if (this.currentView === "all") {
                const allBanner = document.querySelector("#player-view-all .player-all-catalog-banner");
                if (allBanner) {
                    const bRect = allBanner.getBoundingClientRect();
                    if (bRect.height > 0 && bRect.bottom > effectiveHeaderBottom) {
                        effectiveHeaderBottom = Math.max(effectiveHeaderBottom, Math.round(bRect.bottom));
                    }
                }
            }

            // 2. Centre de commandes inférieur fixe (#persistent-player-bar)
            const bottomBar = document.getElementById("persistent-player-bar");
            const isBottomBarVisible = Boolean(
                bottomBar &&
                bottomBar.style.display !== "none" &&
                (bottomBar.offsetHeight > 0 || (this.playlist && this.playlist.length > 0))
            );
            const effectiveBottomTop = (isBottomBarVisible && bottomBar && bottomBar.getBoundingClientRect().top > 0)
                ? bottomBar.getBoundingClientRect().top
                : (window.innerHeight - (isBottomBarVisible ? 90 : 20));

            // Marges de confort indispensables (tampon anti-collision avec l'en-tête et le centre de commandes)
            const safeMarginTop = 15;
            const safeMarginBottom = 20;
            const safetyTop = effectiveHeaderBottom + safeMarginTop;
            const safetyBottom = effectiveBottomTop - safeMarginBottom;

            // RÈGLE D'OR : Si le morceau est déjà confortablement visible dans la zone sécurisée,
            // NE PAS BOUGER L'ÉCRAN ! Cela élimine tout sautillement / scintillement de la vue.
            if (rect.top >= safetyTop && rect.bottom <= safetyBottom) {
                return;
            }

            const currentScrollY = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
            const maxAllowed = typeof this.getMaxAllowedScroll === "function" ? this.getMaxAllowedScroll() : 0;

            // Si tout le contenu tient déjà à l'écran sans ascenseur et qu'on est au sommet : ne jamais scroller
            if (maxAllowed <= 0 && currentScrollY <= 0) {
                return;
            }

            let targetScrollY = currentScrollY;

            // Uniquement en vue "Tout" (liste infinie d'albums multiples) : on cherche à aligner l'en-tête du bloc album
            const parentBlock = (this.currentView === "all")
                ? activeItem.closest(".player-all-album-block")
                : null;

            if (parentBlock && parentBlock !== activeItem) {
                // Aligner le haut du bloc album juste sous le cadre supérieur avec une marge aérée de 8px
                const blockRect = parentBlock.getBoundingClientRect();
                const idealBlockTopScrollY = Math.max(0, Math.round(currentScrollY + blockRect.top - effectiveHeaderBottom - 8));

                // Vérifier si avec cette position au sommet de l'album, la piste active reste visible dans la zone de lecture
                const projectedTrackTop = rect.top - (idealBlockTopScrollY - currentScrollY);
                const projectedTrackBottom = rect.bottom - (idealBlockTopScrollY - currentScrollY);

                if (projectedTrackTop >= safetyTop && projectedTrackBottom <= safetyBottom) {
                    targetScrollY = idealBlockTopScrollY;
                } else if (projectedTrackBottom > safetyBottom) {
                    // Piste plus bas dans la liste d'un très long album : faire défiler juste assez depuis le sommet de l'album pour ramener la piste dans la vue
                    targetScrollY = Math.max(0, idealBlockTopScrollY + Math.round(projectedTrackBottom - safetyBottom));
                } else if (projectedTrackTop < safetyTop) {
                    // Piste au-dessus de la vue : faire défiler pour la ramener en dessous de l'en-tête
                    targetScrollY = Math.max(0, idealBlockTopScrollY - Math.round(safetyTop - projectedTrackTop));
                } else {
                    targetScrollY = idealBlockTopScrollY;
                }
            } else {
                // Pour les vues avec un seul album (Détail Album, En écoute, Playlists) :
                // Défilement minimaliste ciblé : ramener la piste dans la zone utile sans décaler inutilement l'en-tête
                if (rect.bottom > safetyBottom) {
                    targetScrollY = Math.max(0, currentScrollY + Math.round(rect.bottom - safetyBottom + 12));
                } else if (rect.top < safetyTop) {
                    targetScrollY = Math.max(0, currentScrollY - Math.round(safetyTop - rect.top + 12));
                }
            }

            // Borner impérativement par le défilement maximal autorisé pour la vue
            if (targetScrollY > maxAllowed) {
                targetScrollY = maxAllowed;
            }
            if (targetScrollY < 0) {
                targetScrollY = 0;
            }

            // Ignorer les micro-deltas (< 6px) pour éviter les micro-saccades
            if (Math.abs(targetScrollY - currentScrollY) < 6) {
                return;
            }

            // Saut immédiat et instantané (0ms) : élimine tout artefact graphique et dérive relative
            if (typeof window.setAppScrollY === "function") {
                window.setAppScrollY(targetScrollY, "instant");
            } else {
                try {
                    window.scrollTo({ top: targetScrollY, left: 0, behavior: "instant" });
                } catch (_) {
                    try { window.scrollTo(0, targetScrollY); } catch (_) {}
                }
                if (document.documentElement) document.documentElement.scrollTop = targetScrollY;
                if (document.body) document.body.scrollTop = targetScrollY;
            }
        });
    },

    /**
     * Mémorise la section d'origine d'une lecture au moment de son lancement (v3.3.2).
     * Cette trace permet à « En écoute » (touche N) de toujours renvoyer vers l'endroit
     * exact d'où la lecture a été lancée, quel que soit l'onglet où l'on se trouve ensuite.
     */
    recordPlaybackOrigin(forcedType = null) {
        const alb = this.currentAlbum || {};
        const albPath = alb.path || "";

        // Contenu en ligne, dossier temporaire ou lancé depuis l'Atelier : router vers now-playing
        if (alb.is_online || alb.is_collection === false || this.previousModeWasWorkshop || String(albPath).startsWith("online:")) {
            this.playbackOrigin = {
                type: "now-playing",
                view: "now-playing",
                path: albPath,
                title: alb.title || "",
                artist: alb.artist || ""
            };
            this._playbackOriginCtxRef = this.playbackContext || null;
            return;
        }

        // Vue de lancement : si on a déjà basculé en Grand Écran, retenir la vue d'où l'on venait
        let view = this.currentView || "albums";
        if (view === "now-playing") {
            view = this.previousView || "albums";
        }

        let type = forcedType;
        if (!type) {
            if (alb.is_video && (albPath === "video_standalone" || (this.playlist && this.playlist.length === 1 && this.playlist[0] && this.playlist[0].is_video))
                && !String(albPath).startsWith("playlist:") && !String(albPath).startsWith("system:")) {
                type = "video";
            } else if (view === "all") {
                // Tout lancement depuis l'onglet Tout (album, aléatoire collection, recherche) revient sur Tout
                type = "all";
            } else if (String(albPath).startsWith("playlist:") || (albPath && String(albPath).startsWith("system:") && view === "playlists")) {
                type = "playlist";
            } else if (albPath === "system:all-collection") {
                type = (view === "playlists") ? "playlist" : "all";
            } else if (albPath === "system:search-results") {
                type = "all";
            } else if (!albPath) {
                type = "filtered";
            } else {
                type = "album";
            }
        }

        if (type === "video") {
            if (alb.is_spectacle || alb.video_type === "spectacle") {
                view = "spectacles";
            } else if (alb.is_concert || alb.video_type === "concert") {
                view = "concerts";
            } else if (view !== "concerts" && view !== "spectacles") {
                view = "videos";
            }
        }

        this.playbackOrigin = {
            type,
            view,
            path: albPath,
            artistFilter: this.selectedArtistFilter || null,
            genreFilter: this.selectedGenreFilter || null
        };
        this._playbackOriginCtxRef = this.playbackContext || null;
    },

    /**
     * Redirige vers la section d'où la lecture en cours a été lancée (v3.3.2 / v4.0.0) :
     * - Album en ligne / Atelier → vue Grand Écran (now-playing) avec tracklist et scroll actif
     * - Album collection         → ce seul album (détail) avec scroll actif
     * - Tout                     → onglet Tout, morceau en cours mis en vision
     * - Playlist                 → la playlist concernée avec scroll actif
     * - Vidéo                    → réouverture du lecteur vidéo grand écran
     * Le comportement ne dépend plus de l'onglet où se trouve l'utilisateur.
     */
    navigateToCurrentlyPlaying() {
        // 1. Fermer le tiroir de la file d'attente s'il est ouvert pour dégager la vue
        if (this.isQueueDrawerOpen && typeof this.closeQueueDrawer === "function") {
            this.closeQueueDrawer();
        }

        const origin = this.playbackOrigin || null;
        const videoEl = document.getElementById("video-modal-player");
        const isVideoActive = Boolean(
            (window.isVideoPlayingInBackground || (videoEl && videoEl.src && !videoEl.paused)) &&
            window.currentModalVideoItem &&
            videoEl &&
            videoEl.src
        );

        // Vidéo active en arrière-plan : rouvrir le lecteur vidéo
        if (isVideoActive && window.reopenVideoModal) {
            window.reopenVideoModal();
            return;
        }

        // Flux Radio Web actif : ouvrir la vue Grand Écran de la radio en direct
        if (this.isRadioPlaying && this.currentRadio) {
            if (typeof isWorkshopDrawerOpen !== "undefined" && isWorkshopDrawerOpen && typeof closeWorkshopDrawer === "function") {
                closeWorkshopDrawer();
            }
            if (typeof isPlayerModeActive !== "undefined" && !isPlayerModeActive && typeof enterPlayerMode === "function") {
                enterPlayerMode();
            }
            this.setView("now-playing");
            this.renderPlayerTab();
            return;
        }

        if (!this.currentAlbum && !this.isPlaying && (!this.playlist || this.playlist.length === 0)) {
            showToast("Aucun morceau en cours de lecture", "info", 2000);
            return;
        }

        // Fermer l'Atelier si ouvert et entrer dans le mode lecteur
        if (typeof isWorkshopDrawerOpen !== "undefined" && isWorkshopDrawerOpen && typeof closeWorkshopDrawer === "function") {
            closeWorkshopDrawer();
        }
        if (typeof isPlayerModeActive !== "undefined" && !isPlayerModeActive && typeof enterPlayerMode === "function") {
            enterPlayerMode();
        }

        // Trace absente (lecture lancée avant la v3.3.2) : la reconstituer à partir du contexte actuel
        const ctxAlbum = (this.playbackContext && this.playbackContext.album) || this.currentAlbum || {};
        const o = origin || (() => {
            const p = ctxAlbum.path || "";
            if (ctxAlbum.is_online || ctxAlbum.is_collection === false || String(p).startsWith("online:")) return { type: "now-playing", view: "now-playing", path: p };
            if (String(p).startsWith("playlist:")) return { type: "playlist", view: "playlists", path: p };
            if (p === "system:all-collection" || p === "system:search-results") return { type: "all", view: "all", path: p };
            if (p && p !== "video_standalone") return { type: "album", view: "albums", path: p };
            return { type: "now-playing", view: "now-playing", path: p };
        })();

        const scrollLater = (delay = 150) => setTimeout(() => this.scrollToActiveTrack(true), delay);

        // Piste de file locale (Jukebox / télécommande / Mix local) issue d'un autre album : ouvrir directement son album
        if (this.currentTrackIsFromQueue && this.currentQueueTrack) {
            const effAlbPath = this.getEffectiveActiveAlbumPath();
            if (effAlbPath && !String(effAlbPath).startsWith("online:") && !String(effAlbPath).startsWith("playlist:") && !String(effAlbPath).startsWith("system:")) {
                const alreadyOpen = this.currentView === "albums" && this.isAlbumDetailOpen && this._normTrackPath(this.detailAlbumPath) === this._normTrackPath(effAlbPath);
                this._followingNowPlayingDetail = true;
                this._lastPlayedAlbumNorm = this._normTrackPath(effAlbPath);
                if (!alreadyOpen) {
                    if (this.currentView !== "albums") this.setView("albums");
                    this.openAlbumDetail(effAlbPath);
                }
                scrollLater(alreadyOpen ? 0 : 150);
                return;
            }
        }

        // Contenu Grand Écran (Album en ligne, Atelier, hors collection, etc.) : affichage dédié dans now-playing
        if (o.type === "now-playing" || o.type === "online" || ctxAlbum.is_online || ctxAlbum.is_collection === false || String(o.path || "").startsWith("online:") || String(this.activeAlbumPath || "").startsWith("online:")) {
            if (this.currentView !== "now-playing") {
                this.setView("now-playing");
            }
            this.renderPlayerTab();
            scrollLater(100);
            return;
        }

        switch (o.type) {
            case "all": {
                if (this.currentView !== "all") this.setView("all");
                const refresh = () => {
                    if (typeof this.updateActiveTrackInAllContainer === "function") {
                        this.updateActiveTrackInAllContainer();
                    }
                    this.scrollToActiveTrack(true);
                };
                refresh();
                setTimeout(refresh, 180);
                return;
            }

            case "playlist": {
                const curPath = o.path || (ctxAlbum.path || "");
                const plOpen = window.UserPlaylists && window.UserPlaylists.isDetailOpen;
                if (this.currentView !== "playlists") this.setView("playlists");
                if (curPath === "system:all-collection" || String(curPath).includes("all-collection")) {
                    if (window.UserPlaylists && window.UserPlaylists.openAllCollectionDetail) {
                        window.UserPlaylists.openAllCollectionDetail();
                    }
                } else if (String(curPath).startsWith("playlist:")) {
                    const plId = curPath.replace("playlist:", "");
                    const openPl = window.UserPlaylists && window.UserPlaylists.currentDetailPlaylist;
                    const sameOpen = plOpen && openPl && String(openPl.id) === String(plId);
                    if (!sameOpen && window.UserPlaylists && window.UserPlaylists.openDetail) {
                        window.UserPlaylists.openDetail(plId);
                    }
                }
                scrollLater(150);
                return;
            }

            case "album": {
                const albPath = (this.currentTrackIsFromQueue && this.currentQueueTrack)
                    ? (this.getEffectiveActiveAlbumPath() || (this.currentAlbum && this.currentAlbum.path) || o.path || this.activeAlbumPath)
                    : ((this.currentAlbum && this.currentAlbum.path) || o.path || this.activeAlbumPath);
                if (albPath && String(albPath).startsWith("online:")) {
                    if (this.currentView !== "now-playing") this.setView("now-playing");
                    this.renderPlayerTab();
                    scrollLater(100);
                    return;
                }
                if (albPath) {
                    const alreadyOpen = this.currentView === "albums" && this.isAlbumDetailOpen && this.detailAlbumPath === albPath;
                    this._followingNowPlayingDetail = true;
                    this._lastPlayedAlbumNorm = this._normTrackPath(albPath);
                    if (!alreadyOpen) {
                        if (this.currentView !== "albums") this.setView("albums");
                        this.openAlbumDetail(albPath);
                    }
                    scrollLater(alreadyOpen ? 0 : 150);
                    return;
                }
                break;
            }

            case "filtered": {
                if (o.view === "albums" && (this.selectedArtistFilter || this.selectedGenreFilter)) {
                    if (this.currentView !== "albums") this.setView("albums");
                    scrollLater(150);
                    return;
                }
                if (this.currentView !== "now-playing") {
                    this.setView("now-playing");
                }
                this.renderPlayerTab();
                scrollLater(120);
                return;
            }

            case "video": {
                // Si la piste vidéo fait partie d'un album de la collection (ex: album concert)
                const albPath = (this.currentAlbum && this.currentAlbum.path) || o.path || this.activeAlbumPath;
                if (albPath && albPath !== "video_standalone" && !String(albPath).startsWith("online:") && this.currentAlbum && this.currentAlbum.is_collection) {
                    if (this.currentView !== "albums") this.setView("albums");
                    this.openAlbumDetail(albPath);
                    scrollLater(150);
                    return;
                }

                // Pour un concert ou clip autonome fermé : afficher l'onglet Grand Écran / Now-Playing
                if (this.currentView !== "now-playing") {
                    this.setView("now-playing");
                }
                this.renderPlayerTab();
                scrollLater(100);
                return;
            }
        }

        // Fallback (ex: titre seul en ligne) : Grand Écran
        if (this.currentView !== "now-playing") {
            this.setView("now-playing");
        }
        this.renderPlayerTab();
        scrollLater(120);
    },

    _getDirectFilterOriginReturn() {
        if (this.previousModeWasWorkshop) return null;
        if (this.previousView !== "albums") return null;
        if (!Array.isArray(this.libraryAlbums) || this.libraryAlbums.length === 0) return null;

        const rawArtist = (typeof this.selectedArtistFilter === "string") ? this.selectedArtistFilter.trim() : "";
        if (rawArtist) {
            const normTarget = rawArtist.toLowerCase();
            let count = 0;
            for (const a of this.libraryAlbums) {
                if (a && String(a.artist || "").toLowerCase().trim() === normTarget) {
                    count += 1;
                    if (count > 1) return null;
                }
            }
            return count === 1 ? "artists" : null;
        }

        const rawGenre = (typeof this.selectedGenreFilter === "string") ? this.selectedGenreFilter.trim() : "";
        if (rawGenre) {
            const normTarget = rawGenre.toLowerCase();
            const isUnclassified = (normTarget === "non classé" || normTarget === "inconnu");
            let count = 0;
            for (const a of this.libraryAlbums) {
                if (!a) continue;
                const g = String(a.genre || "").trim();
                const matches = isUnclassified ? !g : (g.toLowerCase() === normTarget);
                if (matches) {
                    count += 1;
                    if (count > 1) return null;
                }
            }
            return count === 1 ? "genres" : null;
        }

        return null;
    },

    updateNowPlayingBackLabel() {
        const navBar = document.getElementById("player-now-playing-nav-bar");
        const labelEl = document.getElementById("player-now-playing-back-label");
        if (!navBar) return;

        if (this.currentView !== "now-playing") {
            navBar.style.display = "none";
            return;
        }

        navBar.style.display = "flex";

        if (!labelEl) return;
        if (this.previousModeWasWorkshop) {
            labelEl.textContent = "Retourner à l'Atelier";
            return;
        }

        const directOrigin = this._getDirectFilterOriginReturn();
        if (directOrigin === "artists") {
            labelEl.textContent = "Retourner aux Artistes";
            return;
        }
        if (directOrigin === "genres") {
            labelEl.textContent = "Retourner aux Genres";
            return;
        }

        const viewNames = {
            "all": "Retourner à Tout",
            "albums": "Retourner aux Albums",
            "artists": "Retourner aux Artistes",
            "genres": "Retourner aux Genres",
            "videos": "Retourner aux Clips",
            "concerts": "Retourner aux Concerts",
            "spectacles": "Retourner aux Spectacles",
            "playlists": "Retourner aux Playlists",
            "radios": "Retourner aux Radios"
        };
        const prev = this.previousView || (this.isRadioPlaying ? "radios" : "albums");
        labelEl.textContent = viewNames[prev] || (this.isRadioPlaying ? "Retourner aux Radios" : "Retourner à la collection");
    },

    updateDetailContextBar() {
        const bar = document.getElementById("player-detail-context-bar");
        const backBtn = document.getElementById("player-context-back-btn");
        const backLabel = document.getElementById("player-context-back-label");
        const breadcrumb = document.getElementById("player-context-breadcrumb");
        if (!bar) return;

        const isAlbumDetail = (this.currentView === "albums" && this.isAlbumDetailOpen);
        const isPlDetail = (this.currentView === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen);

        if (isAlbumDetail) {
            bar.style.display = "flex";
            if (backLabel) {
                if (this.selectedArtistFilter) {
                    backLabel.textContent = `← Revenir aux albums (${this.selectedArtistFilter})`;
                } else if (this.selectedGenreFilter) {
                    backLabel.textContent = `← Revenir aux albums (${this.selectedGenreFilter})`;
                } else {
                    backLabel.textContent = "← Revenir aux Albums";
                }
            }
            if (backBtn) {
                if (this.selectedArtistFilter) {
                    backBtn.setAttribute("title", `Revenir aux albums de ${this.selectedArtistFilter} (Échap / Retour)`);
                } else if (this.selectedGenreFilter) {
                    backBtn.setAttribute("title", `Revenir aux albums du genre ${this.selectedGenreFilter} (Échap / Retour)`);
                } else {
                    backBtn.setAttribute("title", "Revenir à la grille des albums (Échap / Retour)");
                }
            }

            let infoText = "";
            const albumName = this.detailAlbumTitle || (this.currentAlbum && this.activeAlbumPath === this.detailAlbumPath ? this.currentAlbum.title : "");
            const artistName = this.detailAlbumArtist || (this.currentAlbum && this.activeAlbumPath === this.detailAlbumPath ? this.currentAlbum.artist : "");
            const count = this.detailAlbumTracksCount || (this.playlist && this.activeAlbumPath === this.detailAlbumPath ? this.playlist.length : 0);

            if (albumName || artistName) {
                const trkCountStr = count ? ` (${count} titre${count > 1 ? "s" : ""})` : "";
                if (this.selectedArtistFilter) {
                    infoText = `Artistes › <strong>${escapeHtml(this.selectedArtistFilter)}</strong> › <strong>${escapeHtml(albumName || "Détail")}</strong>${trkCountStr}`;
                } else if (this.selectedGenreFilter) {
                    infoText = `Genres › <strong>${escapeHtml(this.selectedGenreFilter)}</strong> › <strong>${escapeHtml(albumName || "Détail")}</strong>${trkCountStr}`;
                } else {
                    infoText = `Albums › <strong>${escapeHtml(artistName ? `${artistName} — ` : "")}${escapeHtml(albumName || "Détail")}</strong>${trkCountStr}`;
                }
            } else {
                infoText = `Albums › <strong>Détail de l'album</strong>`;
            }
            if (breadcrumb) {
                breadcrumb.innerHTML = infoText;
                breadcrumb.title = breadcrumb.textContent;
            }
        } else if (isPlDetail) {
            bar.style.display = "flex";
            if (backLabel) backLabel.textContent = "← Retour aux Playlists";
            if (backBtn) backBtn.setAttribute("title", "Revenir à la grille des playlists (Échap / Retour)");

            const pl = window.UserPlaylists ? window.UserPlaylists.currentDetailPlaylist : null;
            let infoText = "Playlists › <strong>Détail</strong>";
            if (pl) {
                const count = (typeof pl.items_count === "number") ? pl.items_count : (pl.items ? pl.items.length : 0);
                const countStr = count ? ` (${count} élément${count > 1 ? "s" : ""})` : "";
                infoText = `Playlists › <strong>${escapeHtml(pl.name || "Playlist")}</strong>${countStr}`;
            }
            if (breadcrumb) {
                breadcrumb.innerHTML = infoText;
                breadcrumb.title = breadcrumb.textContent;
            }
        } else {
            bar.style.display = "none";
        }

        if (typeof syncPlayerControlsHeight === "function") {
            syncPlayerControlsHeight();
        }
    },

    returnToPreviousView() {
        if (this.previousModeWasWorkshop) {
            this.previousModeWasWorkshop = false;
            exitPlayerMode();
            return;
        }
        const directOrigin = this._getDirectFilterOriginReturn();
        if (directOrigin === "artists" || directOrigin === "genres") {
            if (this.isAlbumDetailOpen && typeof this.closeAlbumDetail === "function") {
                this.closeAlbumDetail(false);
            }
            if (directOrigin === "artists") {
                this.selectedArtistFilter = null;
            } else {
                this.selectedGenreFilter = null;
            }
            const savedY = (this.savedScrollPositions && typeof this.savedScrollPositions[directOrigin] === "number")
                ? this.savedScrollPositions[directOrigin]
                : 0;
            this.setView(directOrigin);
            if (typeof this.updateActiveFilterBanner === "function") {
                this.updateActiveFilterBanner();
            }
            this.restoreScrollPosition(savedY);
            return;
        }
        const targetView = (this.previousView && this.previousView !== "now-playing") ? this.previousView : (this.isRadioPlaying ? "radios" : "albums");
        const savedY = (this.savedScrollPositions && typeof this.savedScrollPositions[targetView] === "number")
            ? this.savedScrollPositions[targetView]
            : 0;
        if (targetView === "albums" && this.isAlbumDetailOpen && typeof this.closeAlbumDetail === "function") {
            this.closeAlbumDetail(false);
        }
        if (targetView === "playlists" && window.UserPlaylists && window.UserPlaylists.isDetailOpen && typeof window.UserPlaylists.closeDetail === "function") {
            window.UserPlaylists.closeDetail();
        }
        this.setView(targetView);
        if (targetView === "albums" && typeof this.updateActiveFilterBanner === "function") {
            this.updateActiveFilterBanner();
        }
        this.restoreScrollPosition(savedY);
    },

    returnFromFilterToOrigin() {
        if (this.selectedArtistFilter) {
            this.selectedArtistFilter = null;
            this.setView("artists");
            return true;
        }
        if (this.selectedGenreFilter) {
            this.selectedGenreFilter = null;
            this.setView("genres");
            return true;
        }
        return false;
    },

    updateSortSelectForView(view) {
        const sortSelect = document.getElementById("player-sort-select");
        const searchInput = document.getElementById("player-search-input");
        const typeFilters = document.getElementById("player-type-filters");
        const artistsDensityToggle = document.getElementById("player-artists-density-toggle");
        const toolbar = document.getElementById("player-toolbar-row");
        const sortWrapper = toolbar ? toolbar.querySelector(".player-sort-wrapper") : null;
        const statsBadge = toolbar ? toolbar.querySelector(".player-stats-badge") : null;

        const isAlbumLikeSortView = (view === "albums" || view === "all" || view === "artists" || view === "genres");
        const showStatsBadge = (isAlbumLikeSortView || view === "search");

        if (typeFilters) {
            typeFilters.style.display = (view === "albums") ? "flex" : "none";
        }
        if (artistsDensityToggle) {
            artistsDensityToggle.style.display = (view === "artists" || view === "genres") ? "inline-flex" : "none";
        }
        if (sortWrapper) {
            sortWrapper.style.display = isAlbumLikeSortView ? "flex" : "none";
        }
        if (statsBadge) {
            statsBadge.style.display = showStatsBadge ? "flex" : "none";
        }

        if (view === "videos") {
            if (searchInput) searchInput.placeholder = "Filtrer les clips vidéo...";
            return;
        }
        if (view === "concerts") {
            if (searchInput) searchInput.placeholder = "Filtrer les concerts...";
            return;
        }
        if (view === "spectacles") {
            if (searchInput) searchInput.placeholder = "Filtrer les spectacles...";
            return;
        }
        if (view === "playlists") {
            if (searchInput) searchInput.placeholder = "Filtrer vos playlists...";
            return;
        }
        if (view === "radios" || view === "now-playing" || view === "search") {
            if (view === "search" && searchInput) {
                searchInput.placeholder = "Rechercher un titre, album, artiste, clip, genre...";
            }
            return;
        }

        if (!sortSelect) return;

        if (view === "all") {
            const isSearchMode = Boolean(this.allSearchQuery && this.allSearchQuery.trim());
            if (isSearchMode) {
                sortSelect.innerHTML = `
                    <option value="relevance">Pertinence (Ordre naturel)</option>
                    <option value="title-asc">Titre (A → Z)</option>
                    <option value="title-desc">Titre (Z → A)</option>
                    <option value="artist-asc">Artiste (A → Z)</option>
                    <option value="artist-desc">Artiste (Z → A)</option>
                    <option value="album-asc">Album (A → Z)</option>
                    <option value="album-desc">Album (Z → A)</option>
                    <option value="genre-asc">Genre (A → Z)</option>
                    <option value="genre-desc">Genre (Z → A)</option>
                    <option value="dur-desc">Durée (Plus long)</option>
                    <option value="dur-asc">Durée (Plus court)</option>
                `;
                sortSelect.value = this.sortModeAllSearch || "relevance";
            } else {
                sortSelect.innerHTML = `
                    <option value="artist-asc">Artiste (A → Z)</option>
                    <option value="artist-desc">Artiste (Z → A)</option>
                    <option value="title-asc">Album (A → Z)</option>
                    <option value="title-desc">Album (Z → A)</option>
                    <option value="genre-asc">Genre (A → Z)</option>
                    <option value="genre-desc">Genre (Z → A)</option>
                    <option value="tracks-desc">Nb de pistes (Décroissant)</option>
                    <option value="year-desc">Année (Plus récent)</option>
                    <option value="year-asc">Année (Plus ancien)</option>
                `;
                sortSelect.value = this.sortModeAllCatalog || "artist-asc";
            }
            if (searchInput) searchInput.placeholder = "Rechercher un titre, un artiste, un album...";
        } else if (view === "artists") {
            sortSelect.innerHTML = `
                <option value="name-asc">Artiste (A → Z)</option>
                <option value="name-desc">Artiste (Z → A)</option>
                <option value="albums-desc">Nb d'albums (Décroissant)</option>
                <option value="albums-asc">Nb d'albums (Croissant)</option>
                <option value="tracks-desc">Nb de titres (Décroissant)</option>
            `;
            sortSelect.value = this.sortModeArtists || "name-asc";
            if (searchInput) searchInput.placeholder = "Filtrer les artistes...";
        } else if (view === "genres") {
            sortSelect.innerHTML = `
                <option value="albums-desc">Nb d'albums (Décroissant)</option>
                <option value="albums-asc">Nb d'albums (Croissant)</option>
                <option value="name-asc">Genre (A → Z)</option>
                <option value="name-desc">Genre (Z → A)</option>
            `;
            sortSelect.value = this.sortModeGenres || "albums-desc";
            if (searchInput) searchInput.placeholder = "Filtrer les genres...";
        } else {
            sortSelect.innerHTML = `
                <option value="artist-asc">Artiste (A → Z)</option>
                <option value="artist-desc">Artiste (Z → A)</option>
                <option value="title-asc">Album (A → Z)</option>
                <option value="title-desc">Album (Z → A)</option>
                <option value="genre-asc">Genre (A → Z)</option>
                <option value="genre-desc">Genre (Z → A)</option>
                <option value="tracks-desc">Nb de pistes (Décroissant)</option>
                <option value="year-desc">Année (Plus récent)</option>
                <option value="year-asc">Année (Plus ancien)</option>
            `;
            sortSelect.value = this.sortModeAlbums || this.sortMode || "artist-asc";
            if (searchInput) searchInput.placeholder = "Filtrer dans la collection (artiste, album, genre...)";
        }
    },

    updateAllSortSelect(isSearchMode) {
        if (this.currentView === "all") {
            this.updateSortSelectForView("all");
        }
    },

    updateMiniDockVisibility() {
        // Le mini-dock supérieur a été retiré au profit exclusif de la barre flottante du bas
    },

    updateFloatingBarVisibility() {
        const bar = document.getElementById("persistent-player-bar");
        if (!bar) return;

        // Le centre de commandes inférieur reste affiché en permanence en mode standard
        // (En mode Ambiance, la règle body.ambient-mode-active applique display: none !important)
        bar.style.display = "flex";
        if (typeof updateHeaderNowPlayingButton === "function") updateHeaderNowPlayingButton();
    },

    async loadLibraryData(preservePlayback = false) {
        this.isLoadingLibrary = true;
        if (this.albumInfoCache) {
            this.albumInfoCache.clear();
        }
        const grid = document.getElementById("player-albums-grid");
        if (grid && (!this.libraryAlbums || this.libraryAlbums.length === 0)) {
            grid.innerHTML = '<p class="text-muted" style="padding: 30px; text-align: center;"><span class="spinner" style="display:inline-block;width:18px;height:18px;margin-right:8px;vertical-align:middle;"></span>Chargement des données...</p>';
        }

        try {
            const res = await fetch(`/api/library/albums?source=${encodeURIComponent(this.librarySource)}`);
            if (!res.ok) throw new Error("Erreur de chargement de la bibliothèque");
            const data = await res.json();

            this.libraryConfigured = !!data.library_configured;

            // Auto-fallback sur le temporaire si collection demandée mais non configurée
            if (this.librarySource === "library" && !this.libraryConfigured) {
                this.librarySource = "temp";
                return this.loadLibraryData();
            }

            this.libraryAlbums = data.albums || [];
            this.hasLoadedOnce = true;
            this.allCatalog = null;

            // Mettre à jour les badges de source
            const colBadge = document.getElementById("player-source-col-badge");
            const tempBadge = document.getElementById("player-source-temp-badge");
            const colBtn = document.getElementById("player-source-col-btn");

            if (colBadge) {
                colBadge.textContent = data.library_albums_count !== undefined ? data.library_albums_count : (data.source === "library" ? data.total : "...");
            }
            if (tempBadge) {
                if (data.source === "temp") {
                    tempBadge.textContent = data.total;
                } else {
                    this.updateTempCountBadgeOnly();
                }
            }

            if (colBtn) {
                if (!this.libraryConfigured) {
                    colBtn.classList.add("disabled");
                    colBtn.title = "Collection non configurée (définissez le dossier dans Paramètres)";
                } else {
                    colBtn.classList.remove("disabled");
                    colBtn.title = "Lire les albums de votre collection musicale";
                }
            }

            this.updateSourceButtonsUI();
            if (this.currentView !== "now-playing") {
                const allContainer = document.getElementById("player-all-container");
                const hasAllBlocks = Boolean(allContainer && allContainer.querySelector(".player-all-album-block"));
                if (this.currentView === "all" && hasAllBlocks) {
                    this.updateActiveTrackInAllContainer();
                } else if (this.currentView === "albums" && this.isAlbumDetailOpen) {
                    // Si le détail d'un album est ouvert, ne pas écraser la grille sous-jacente
                } else {
                    const currentY = (typeof window.getAppScrollY === "function") ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0);
                    this.renderCurrentView();
                    this.restoreScrollPosition(currentY);
                }
            }

            if (window.UserPlaylists) {
                window.UserPlaylists.hasSystemPlaylist = (this.libraryAlbums.length > 0);
                if (typeof window.UserPlaylists.updateBadgeUI === "function") {
                    window.UserPlaylists.updateBadgeUI();
                }
            }

            if (this.librarySource === "library") {
                setTimeout(() => this.checkAndExtractMissingCovers(), 8000);
            }

            // Pré-charger les infos des albums en arrière-plan avec répit (pour priorité totale au clic utilisateur)
            setTimeout(() => this.warmAlbumCache(), 3500);

            // Pré-charger le catalogue global « Tout » dès l'ouverture de la collection
            this.prefetchAllCatalog();

            // Si la vue détail d'un album est actuellement ouverte, la rafraîchir en préservant le scroll
            if (this.isAlbumDetailOpen && this.detailAlbumPath) {
                this.openAlbumDetail(this.detailAlbumPath, true, true);
            }
        } catch (err) {
            console.error("Erreur loadLibraryData:", err);
            showToast("Impossible de charger la collection audio : " + err.message, "danger");
            if (grid) {
                grid.innerHTML = `<div class="empty-state" style="padding: 40px 20px; text-align: center;"><p class="text-muted">Erreur de chargement.</p><button type="button" class="btn btn-sm btn-primary" onclick="AudioPlayer.loadLibraryData()">Réessayer</button></div>`;
            }
        } finally {
            this.isLoadingLibrary = false;
        }
    },

    invalidateAlbumCache(albumPath = null) {
        if (!this.albumInfoCache) this.albumInfoCache = new Map();
        if (albumPath) {
            this.albumInfoCache.delete(albumPath);
            if (this.allCatalog && Array.isArray(this.allCatalog.albums)) {
                const idx = this.allCatalog.albums.findIndex(a => a.path === albumPath);
                if (idx >= 0) {
                    this.allCatalog.albums.splice(idx, 1);
                }
            }
            if (this.isAlbumDetailOpen && this.detailAlbumPath === albumPath) {
                this.openAlbumDetail(albumPath, true, true);
            }
        } else {
            this.albumInfoCache.clear();
            this.allCatalog = null;
            if (this.isAlbumDetailOpen && this.detailAlbumPath) {
                this.openAlbumDetail(this.detailAlbumPath, true, true);
            }
        }
    },

    remapAlbumPaths(oldPath, newPath, newMeta = null) {
        if (!oldPath || !newPath) return;
        const normOld = String(oldPath).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
        const normNew = String(newPath).replace(/[\\/]+/g, "/").replace(/\/+$/, "");
        if (normOld === normNew.toLowerCase()) return;

        if (this.currentAlbum && this.currentAlbum.path) {
            const curNorm = String(this.currentAlbum.path).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
            if (curNorm === normOld) {
                this.currentAlbum.path = newPath;
                if (newMeta) {
                    if (newMeta.artist) this.currentAlbum.artist = newMeta.artist;
                    if (newMeta.title || newMeta.album) this.currentAlbum.title = newMeta.title || newMeta.album;
                    if (newMeta.genre) this.currentAlbum.genre = newMeta.genre;
                    if (newMeta.year) this.currentAlbum.year = newMeta.year;
                    if (newMeta.cover_url) this.currentAlbum.cover_url = newMeta.cover_url;
                }
            }
        }

        if (Array.isArray(this.playlist)) {
            this.playlist.forEach(t => {
                if (t && (t.path || t.filepath)) {
                    const rawP = t.path || t.filepath;
                    const tNorm = String(rawP).replace(/[\\/]+/g, "/");
                    if (tNorm.toLowerCase().startsWith(normOld)) {
                        const sub = tNorm.slice(normOld.length).replace(/^\/+/, "");
                        const updatedPath = `${normNew}/${sub}`;
                        t.path = updatedPath;
                        t.filepath = updatedPath;
                        t.stream_url = `/api/audio/stream-local?path=${encodeURIComponent(updatedPath)}`;
                        if (newMeta) {
                            if (newMeta.artist) t.artist = newMeta.artist;
                            if (newMeta.title || newMeta.album) t.album = newMeta.title || newMeta.album;
                        }
                    }
                }
            });
        }

        if (Array.isArray(this.userQueue)) {
            this.userQueue.forEach(item => {
                const t = item.track || item;
                if (t && (t.path || t.filepath)) {
                    const rawP = t.path || t.filepath;
                    const tNorm = String(rawP).replace(/[\\/]+/g, "/");
                    if (tNorm.toLowerCase().startsWith(normOld)) {
                        const sub = tNorm.slice(normOld.length).replace(/^\/+/, "");
                        const updatedPath = `${normNew}/${sub}`;
                        t.path = updatedPath;
                        t.filepath = updatedPath;
                        t.stream_url = `/api/audio/stream-local?path=${encodeURIComponent(updatedPath)}`;
                        if (t.album_path) t.album_path = newPath;
                    }
                }
                if (item.album && item.album.path) {
                    const aNorm = String(item.album.path).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
                    if (aNorm === normOld) {
                        item.album.path = newPath;
                    }
                }
            });
        }

        if (this.albumInfoCache) {
            this.albumInfoCache.delete(oldPath);
            this.albumInfoCache.delete(newPath);
        }
    },

    async refreshLibrary() {
        const btn = document.getElementById("player-btn-refresh-library");
        if (btn) btn.classList.add("rotating");
        this.isCatalogReady = false;
        this.setAllCatalogPreparingState(true);
        try {
            // Déclencher la synchronisation complète (sas _imports, orphelins, dossiers vides et scan disque)
            let res = await fetch("/api/library/synchronize?is_automatic=false", { method: "POST" });
            let data = null;
            if (res.ok) {
                data = await res.json();
            }
            // Si la synchronisation est déjà en cours ou indisponible, forcer une réindexation directe
            if (!data || data.status === "in_progress") {
                const scanRes = await fetch("/api/library/scan", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ force: true })
                });
                if (scanRes.ok) data = await scanRes.json();
            }

            await this.loadLibraryData();
            await this.prefetchAllCatalog(true);
            if (typeof loadLibrary === "function") {
                loadLibrary();
            }
            if (typeof window.refreshSearchBadges === "function") {
                window.refreshSearchBadges();
            }

            const count = (data && data.albums_count !== undefined)
                ? data.albums_count
                : (this.libraryAlbums ? this.libraryAlbums.length : 0);

            showToast(`Collection synchronisée : ${count} album(s) actif(s)`, "success");
        } catch (err) {
            console.error("Erreur refreshLibrary:", err);
            showToast("Erreur lors de la synchronisation de la collection", "danger");
        } finally {
            if (btn) {
                setTimeout(() => btn.classList.remove("rotating"), 500);
            }
        }
    },

    /**
     * Pré-charge les infos détaillées de chaque album en arrière-plan.
     * Throttlé à ~5 requêtes/sec pour ne pas saturer le backend local.
     * S'arrête si la bibliothèque est rechargée (albumInfoCache.clear()) ou si l'utilisateur
     * ouvre un album (qui met lui-même à jour le cache, priorité donnée à la navigation).
     * Limite à MAX_PREFETCH albums pour économiser les ressources.
     */
    async warmAlbumCache() {
        const MAX_PREFETCH = 80;   // Au-delà, l'utilisateur scrollera — ça se chargera au survol
        const THROTTLE_MS = 150;   // Délai entre chaque fetch (~6 req/s max côté backend)

        if (!this.libraryAlbums || this.libraryAlbums.length === 0) return;
        if (!this.albumInfoCache) this.albumInfoCache = new Map();

        // Jeton unique pour annuler ce warm si la bibliothèque est rechargée
        const warmToken = Date.now();
        this._warmToken = warmToken;

        const toFetch = this.libraryAlbums.slice(0, MAX_PREFETCH);
        const total = toFetch.length;

        // --- Indicateur visuel ---
        const indicator = document.getElementById("player-cache-warm-indicator");
        const warmText = document.getElementById("player-cache-warm-text");
        const warmIcon = document.getElementById("player-cache-warm-icon");

        const showIndicator = () => {
            if (!indicator) return;
            // Reset état
            indicator.classList.remove("done");
            indicator.classList.add("visible");
            if (warmIcon) warmIcon.innerHTML = `
                <svg class="player-cache-spinner" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                    <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
                </svg>`;
        };
        const updateProgress = (done) => {
            if (warmText) warmText.textContent = `Cache ${done}/${total}…`;
        };
        const showDone = (cached) => {
            if (!indicator) return;
            indicator.classList.add("done");
            if (warmIcon) warmIcon.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
            if (warmText) warmText.textContent = `✓ ${cached} album${cached > 1 ? "s" : ""} en cache`;
            setTimeout(() => {
                indicator.classList.remove("visible", "done");
            }, 3000);
        };

        showIndicator();
        updateProgress(0);

        let fetchedCount = 0;
        for (const alb of toFetch) {
            // Annulation : si loadLibraryData a été rappelée, le token change
            if (this._warmToken !== warmToken) {
                if (indicator) indicator.classList.remove("visible", "done");
                return;
            }
            // Déjà en cache → compter sans fetch
            if (this.albumInfoCache.has(alb.path)) {
                fetchedCount++;
                updateProgress(fetchedCount);
                continue;
            }
            // L'utilisateur navigue ou écoute de la musique → céder la priorité absolue
            if (this.isAlbumDetailOpen || this.isPlaying || this.isUserPlaylistActive) {
                await new Promise(r => setTimeout(r, 600));
            }

            try {
                const res = await fetch(`/api/album/info?path=${encodeURIComponent(alb.path)}`);
                if (res.ok && this._warmToken === warmToken) {
                    const info = await res.json();
                    this.albumInfoCache.set(alb.path, info);
                    fetchedCount++;
                    updateProgress(fetchedCount);
                }
            } catch (_) {
                // Silencieux — ce n'est qu'un warm-up optionnel
            }

            // Throttle
            await new Promise(r => setTimeout(r, THROTTLE_MS));
        }

        showDone(this.albumInfoCache.size);
    },

    checkAndExtractMissingCovers() {
        if (this.isExtractingCovers) return;
        if (!this.libraryAlbums || this.libraryAlbums.length === 0) return;
        const missing = this.libraryAlbums.filter(a => !a.has_cover);
        if (missing.length === 0) return;

        this.isExtractingCovers = true;
        showToast(`Normalisation des jaquettes : analyse de ${missing.length} album(s)...`, "info");
        fetch(`/api/library/extract-embedded-covers?source=${encodeURIComponent(this.librarySource)}`, {
            method: "POST"
        }).then(r => r.json()).then(data => {
            if (data && data.extracted_count > 0) {
                // Recharger silencieusement les données pour actualiser has_cover
                fetch(`/api/library/albums?source=${encodeURIComponent(this.librarySource)}`)
                    .then(r => r.json())
                    .then(d => {
                        if (d && d.albums) {
                            this.libraryAlbums = d.albums;
                            if (!this.isPlaying && this.currentView !== "all") {
                                this.renderCurrentView();
                            }
                        }
                    }).catch(() => {});
            }
        }).catch(err => {
            console.warn("Erreur auto-extraction jaquettes:", err);
        }).finally(() => {
            this.isExtractingCovers = false;
        });
    },

    async updateTempCountBadgeOnly() {
        try {
            const res = await fetch("/api/library/albums?source=temp");
            if (res.ok) {
                const d = await res.json();
                const tb = document.getElementById("player-source-temp-badge");
                if (tb) tb.textContent = d.total || 0;
            }
        } catch (e) {}
    },
});
