// =========================================================
// SoundStash - Module Éditeur / Orchestrateur Unitaire
// Sélecteurs de sources, types manuels, actions Kid3 & chargement album
// =========================================================

function setupEditorActions() {
    const applyBtn = document.getElementById("apply-uniform-btn");
    const openFolderBtn = document.getElementById("open-folder-btn");
    const deleteCurrentBtn = document.getElementById("delete-current-album-btn");
    const playAlbumBtn = document.getElementById("editor-play-album-btn");
    const sourceTempBtn = document.getElementById("editor-source-temp-btn");
    const sourceColBtn = document.getElementById("editor-source-collection-btn");
    const sourceCoversBtn = document.getElementById("editor-source-covers-btn");
    const sourceVideosBtn = document.getElementById("editor-source-videos-btn");
    const colSelect = document.getElementById("editor-collection-select");
    const videosSelect = document.getElementById("editor-videos-select");

    // 3 boutons de l'état vide guidé du Sas Temporaire
    const emptyGoSearchBtn = document.getElementById("btn-empty-sas-go-search");
    if (emptyGoSearchBtn) {
        emptyGoSearchBtn.addEventListener("click", () => {
            if (typeof switchTab === "function") switchTab("tab-search");
            const sIn = document.getElementById("search-query-input");
            if (sIn) setTimeout(() => sIn.focus(), 80);
        });
    }
    const emptyGoDownloadBtn = document.getElementById("btn-empty-sas-go-download");
    if (emptyGoDownloadBtn) {
        emptyGoDownloadBtn.addEventListener("click", () => {
            if (typeof switchTab === "function") switchTab("tab-download");
            const uIn = document.getElementById("url-input");
            if (uIn) setTimeout(() => uIn.focus(), 80);
        });
    }
    const emptyGoCollectionBtn = document.getElementById("btn-empty-sas-go-collection");
    if (emptyGoCollectionBtn) {
        emptyGoCollectionBtn.addEventListener("click", () => {
            if (sourceColBtn) sourceColBtn.click();
        });
    }

    // Barre repliable "Outils avancés" (fermée par défaut, mémorisée en session)
    const advToolsToggle = document.getElementById("editor-advanced-tools-toggle");
    const advToolsPanel = document.getElementById("editor-advanced-tools-panel");
    const setAdvToolsOpen = (open) => {
        if (!advToolsToggle || !advToolsPanel) return;
        advToolsToggle.setAttribute("aria-expanded", open ? "true" : "false");
        advToolsToggle.classList.toggle("is-open", open);
        advToolsPanel.style.display = open ? "flex" : "none";
        try {
            sessionStorage.setItem("soundstash_editor_advanced_open", open ? "1" : "0");
        } catch (_) {}
    };
    if (advToolsToggle && advToolsPanel) {
        let initialAdvOpen = false;
        try {
            initialAdvOpen = sessionStorage.getItem("soundstash_editor_advanced_open") === "1";
        } catch (_) {}
        setAdvToolsOpen(initialAdvOpen);
        advToolsToggle.addEventListener("click", () => {
            const currentlyOpen = advToolsToggle.getAttribute("aria-expanded") === "true";
            setAdvToolsOpen(!currentlyOpen);
        });
    }

    // Toggle colonnes expertes (Genre par piste & Fichier actuel — masquées par défaut)
    const toggleExpertColsBtn = document.getElementById("toggle-expert-track-cols-btn");
    const editorTracksTable = document.getElementById("editor-tracks-table");
    const setExpertTrackColsVisible = (visible) => {
        if (editorTracksTable) {
            editorTracksTable.classList.toggle("hide-expert-cols", !visible);
        }
        if (toggleExpertColsBtn) {
            toggleExpertColsBtn.setAttribute("aria-pressed", visible ? "true" : "false");
            toggleExpertColsBtn.classList.toggle("active", visible);
        }
        try {
            sessionStorage.setItem("soundstash_editor_expert_cols", visible ? "1" : "0");
        } catch (_) {}
    };
    if (toggleExpertColsBtn && editorTracksTable) {
        let initialExpertCols = false;
        try {
            initialExpertCols = sessionStorage.getItem("soundstash_editor_expert_cols") === "1";
        } catch (_) {}
        setExpertTrackColsVisible(initialExpertCols);
        toggleExpertColsBtn.addEventListener("click", () => {
            const isShown = !editorTracksTable.classList.contains("hide-expert-cols");
            setExpertTrackColsVisible(!isShown);
        });
    }

    // Détection de l'année officielle depuis Outils avancés
    const detectYearBtn = document.getElementById("editor-detect-year-btn");
    if (detectYearBtn) {
        detectYearBtn.addEventListener("click", async () => {
            const albumVal = document.getElementById("edit-album-name")?.value.trim() || "";
            const artistVal = document.getElementById("edit-album-artist")?.value.trim() || "";
            if (!albumVal) {
                showToast("Renseignez d'abord le nom de l'album pour détecter son année officielle.", "warning");
                return;
            }
            detectYearBtn.disabled = true;
            try {
                const res = await fetch("/api/album/detect-year", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ album: albumVal, artist: artistVal })
                });
                const data = await res.json();
                if (data && data.success && data.year) {
                    const yearEl = document.getElementById("edit-album-year");
                    if (yearEl) {
                        yearEl.value = String(data.year);
                        yearEl.classList.add("input-highlight");
                        setTimeout(() => yearEl.classList.remove("input-highlight"), 900);
                        markEditorDirty();
                    }
                    showToast(`Année officielle détectée : ${data.year}`, "success");
                } else {
                    showToast("Aucune année officielle trouvée pour cet album.", "info");
                }
            } catch (err) {
                showToast("Erreur détection d'année : " + err.message, "danger");
            } finally {
                detectYearBtn.disabled = !Boolean(currentAlbumPath);
            }
        });
    }

    // Menu déroulant compact "Type : Auto ▾"
    const typeSelectorBtn = document.getElementById("editor-type-selector-btn");
    const typeDropdownMenu = document.getElementById("editor-type-dropdown-menu");
    if (typeSelectorBtn && typeDropdownMenu) {
        typeSelectorBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (!currentAlbumPath) return;
            const isOpen = typeDropdownMenu.style.display !== "none";
            typeDropdownMenu.style.display = isOpen ? "none" : "flex";
            typeSelectorBtn.setAttribute("aria-expanded", isOpen ? "false" : "true");
        });
        document.addEventListener("click", (e) => {
            if (typeDropdownMenu.style.display !== "none" && !e.target.closest("#editor-type-toggle")) {
                typeDropdownMenu.style.display = "none";
                typeSelectorBtn.setAttribute("aria-expanded", "false");
            }
        });
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && typeDropdownMenu.style.display !== "none") {
                e.preventDefault();
                e.stopPropagation();
                typeDropdownMenu.style.display = "none";
                typeSelectorBtn.setAttribute("aria-expanded", "false");
            }
        });
    }

    if (playAlbumBtn) {
        playAlbumBtn.addEventListener("click", () => {
            if (!currentAlbumPath) {
                showToast("Aucun album chargé dans l'éditeur.", "warning");
                return;
            }
            AudioPlayer.loadAlbum(currentAlbumPath, 0, isCollectionEditorMode);
            switchTab("tab-player");
        });
    }

    if (sourceTempBtn) {
        sourceTempBtn.addEventListener("click", async () => {
            window.editorSourceMode = "temp";
            if (window.editorWorkMode === "batch") {
                updateEditorSourceModeUI();
                await loadGenreBatchAlbums(false);
            } else {
                window.editorSubMode = "temp";
                isCollectionEditorMode = false;
                updateEditorSourceModeUI();
                await refreshAlbumNavList();
                if (tempAlbumsList.length > 0) {
                    currentAlbumIndex = Math.max(0, Math.min(currentAlbumIndex, tempAlbumsList.length - 1));
                    await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path, false);
                } else {
                    resetEditorState("Dossier temporaire vide", "Aucun album à taguer");
                }
            }
        });
    }

    if (sourceColBtn) {
        sourceColBtn.addEventListener("click", async () => {
            window.editorSourceMode = "collection";
            if (window.editorWorkMode === "batch") {
                updateEditorSourceModeUI();
                await loadGenreBatchAlbums(false);
            } else {
                window.editorSubMode = "collection";
                isCollectionEditorMode = true;
                updateEditorSourceModeUI();
                await loadCollectionAlbumsForEditor();
                if (colSelect && colSelect.value) {
                    await loadAlbumInEditor(colSelect.value, "collection");
                } else if (collectionAlbumsList.length > 0) {
                    colSelect.value = collectionAlbumsList[0].path;
                    await loadAlbumInEditor(collectionAlbumsList[0].path, "collection");
                } else {
                    resetEditorState("Collection vide", "Aucun album trouvé");
                }
            }
        });
    }

    if (sourceVideosBtn) {
        sourceVideosBtn.addEventListener("click", async () => {
            window.editorSourceMode = "videos";
            window.editorSubMode = "videos";
            isCollectionEditorMode = false;
            updateEditorSourceModeUI();
            await loadVideoLibraryForEditor(true);
            if (videosSelect && videosSelect.value) {
                await loadAlbumInEditor(videosSelect.value, "videos");
            } else if (window.editorVideosList && window.editorVideosList.length > 0) {
                videosSelect.value = window.editorVideosList[0].filepath;
                await loadAlbumInEditor(window.editorVideosList[0].filepath, "videos");
            } else {
                resetEditorState("Vidéothèque vide", "Aucune vidéo trouvée");
            }
        });
    }

    if (sourceCoversBtn) {
        sourceCoversBtn.addEventListener("click", async () => {
            window.editorSourceMode = "covers";
            window.editorSubMode = "covers";
            isCollectionEditorMode = false;
            updateEditorSourceModeUI();
            initCoversGalleryUI();
            await loadCoversGalleryAlbums(true);
        });
    }

    // Sous-modes : Album individuel vs Tags par lot
    const workmodeSingleBtn = document.getElementById("editor-workmode-single-btn");
    const workmodeBatchBtn = document.getElementById("editor-workmode-batch-btn");

    if (workmodeSingleBtn) {
        workmodeSingleBtn.addEventListener("click", async () => {
            window.editorWorkMode = "single";
            window.editorSubMode = window.editorSourceMode;
            isCollectionEditorMode = (window.editorSourceMode === "collection");
            updateEditorSourceModeUI();
            if (window.editorSourceMode === "collection") {
                if (colSelect && colSelect.value) {
                    await loadAlbumInEditor(colSelect.value, "collection");
                } else if (collectionAlbumsList.length > 0) {
                    colSelect.value = collectionAlbumsList[0].path;
                    await loadAlbumInEditor(collectionAlbumsList[0].path, "collection");
                } else {
                    await loadCollectionAlbumsForEditor();
                }
            } else {
                await refreshAlbumNavList();
                if (tempAlbumsList.length > 0) {
                    currentAlbumIndex = Math.max(0, Math.min(currentAlbumIndex, tempAlbumsList.length - 1));
                    await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path, false);
                } else {
                    resetEditorState("Dossier temporaire vide", "Aucun album à taguer");
                }
            }
        });
    }

    if (workmodeBatchBtn) {
        workmodeBatchBtn.addEventListener("click", async () => {
            window.editorWorkMode = "batch";
            window.editorSubMode = "genres";
            updateEditorSourceModeUI();
            initGenreBatchUI();
            await loadGenreBatchAlbums(false);
        });
    }

    if (colSelect) {
        colSelect.addEventListener("change", async () => {
            if (colSelect.value) {
                await loadAlbumInEditor(colSelect.value, "collection");
            }
        });
    }

    if (videosSelect) {
        videosSelect.addEventListener("change", async () => {
            if (videosSelect.value) {
                await loadAlbumInEditor(videosSelect.value, "videos");
            }
        });
    }

    if (typeof setupEditorMusicBrainzAndGenre === "function") setupEditorMusicBrainzAndGenre();

    // =========================================================
    // Sélecteur de type d'album & Aperçu dynamique du Badge (v3.3.3)
    // =========================================================
    function updateEditorBadgePreview(type, isManual = false) {
        const badgeEl = document.getElementById("editor-type-badge-preview");
        if (!badgeEl) return;
        const info = (typeof window.getBadgeInfoForType === "function")
            ? window.getBadgeInfoForType(type)
            : { label: (type || "ALBUM").toUpperCase(), class: "badge-album", emoji: "" };

        badgeEl.className = `player-card-type-badge ${info.class}`;
        badgeEl.textContent = info.label;
        badgeEl.title = isManual
            ? `Aperçu : ${info.label} (Choix manuel - Cliquez pour changer de type)`
            : `Aperçu : ${info.label} (Détection automatique - Cliquez pour forcer manuellement)`;
    }
    window.updateEditorBadgePreview = updateEditorBadgePreview;

    const toggleAutoBtn = document.getElementById("toggle-type-auto-btn");
    const toggleAlbumBtn = document.getElementById("toggle-type-album-btn");
    const toggleSingleBtn = document.getElementById("toggle-type-single-btn");
    const toggleRipBtn = document.getElementById("toggle-type-rip-btn");
    const togglePlaylistBtn = document.getElementById("toggle-type-playlist-btn");
    const toggleConcertBtn = document.getElementById("toggle-type-concert-btn");
    const toggleSpectacleBtn = document.getElementById("toggle-type-spectacle-btn");
    const toggleVideoBtn = document.getElementById("toggle-type-video-btn");
    const badgePreviewEl = document.getElementById("editor-type-badge-preview");

    if (toggleAutoBtn) {
        toggleAutoBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = null;
            const det = currentAlbumDetectedType || "album";
            currentAlbumIsPlaylist = (det === "playlist");
            currentAlbumIsConcert = (det === "concert");
            window.currentAlbumIsSpectacle = (det === "spectacle");
            updateEditorTypeToggleUI(det, false);
            updateEditorBadgePreview(det, false);
            markEditorDirty();
            const bInfo = window.getBadgeInfoForType ? window.getBadgeInfoForType(det) : { label: det.toUpperCase() };
            showToast(`Mode Automatique réactivé : badge « ${bInfo.label} » appliqué.`, "info");
        });
    }

    if (toggleAlbumBtn) {
        toggleAlbumBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "album";
            currentAlbumIsPlaylist = false;
            currentAlbumIsConcert = false;
            window.currentAlbumIsSpectacle = false;
            updateEditorTypeToggleUI("album", true);
            updateEditorBadgePreview("album", true);

            // 1. Nettoyer ou restaurer le champ Nom de l'Album
            const nameInput = document.getElementById("edit-album-name");
            if (nameInput) {
                const prevName = nameInput.value;
                if (nameInput.value.trim().toLowerCase() === "singles & rips" || nameInput.value.trim().toLowerCase() === "vidéos") {
                    nameInput.value = nameInput.dataset.originalAlbumName || "Album";
                } else {
                    nameInput.value = nameInput.value.replace(/\s*\[(playlist|mix|compilation|vidéo|video|clip)\]/gi, "").trim();
                }
                const titleEl = document.getElementById("editor-album-title");
                if (titleEl) titleEl.textContent = nameInput.value || "Album sans nom";
                if (nameInput.value !== prevName) {
                    nameInput.classList.add("input-highlight");
                    setTimeout(() => nameInput.classList.remove("input-highlight"), 600);
                }
            }

            // 2. Nettoyer les titres des pistes : retirer (Nom Album) et [Single] et [AUDIO RIP]
            const titleInputs = document.querySelectorAll("#tracks-table-body .track-title-input");
            let cleanedCount = 0;
            titleInputs.forEach(input => {
                const original = input.value;
                let cleaned = original.replace(/\s*\[(single|audio\s*rip|rip|extrait\s*vid[eé]o|vid[eé]o|clip)\]\s*$/gi, "");
                cleaned = cleaned.replace(/\s*\([^\)]+\)\s*$/, "");
                cleaned = cleaned.trim();
                if (cleaned !== original && cleaned) {
                    input.value = cleaned;
                    input.classList.add("input-highlight");
                    setTimeout(() => input.classList.remove("input-highlight"), 600);
                    cleanedCount++;
                }
            });

            markEditorDirty();
            showToast(`Type forcé en « ALBUM »${cleanedCount > 0 ? ` (${cleanedCount} titres nettoyés)` : ""}.`, "success");
        });
    }

    if (toggleSingleBtn) {
        toggleSingleBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "single";
            currentAlbumIsPlaylist = false;
            currentAlbumIsConcert = false;
            window.currentAlbumIsSpectacle = false;
            updateEditorTypeToggleUI("single", true);
            updateEditorBadgePreview("single", true);

            markEditorDirty();
            showToast("Type forcé en « SINGLE ».", "info");
        });
    }

    if (toggleRipBtn) {
        toggleRipBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "rip";
            currentAlbumIsPlaylist = false;
            currentAlbumIsConcert = false;
            window.currentAlbumIsSpectacle = false;
            updateEditorTypeToggleUI("rip", true);
            updateEditorBadgePreview("rip", true);

            const nameInput = document.getElementById("edit-album-name");
            if (nameInput && nameInput.value.trim().toLowerCase() !== "singles & rips") {
                nameInput.dataset.originalAlbumName = nameInput.value.replace(/\s*\[(playlist|mix|compilation)\]/gi, "").trim();
                nameInput.value = "Singles & Rips";
                const titleEl = document.getElementById("editor-album-title");
                if (titleEl) titleEl.textContent = "Singles & Rips";
                nameInput.classList.add("input-highlight");
                setTimeout(() => nameInput.classList.remove("input-highlight"), 600);
            }

            markEditorDirty();
            showToast("Type forcé en « RIP AUDIO » (dossier Singles & Rips).", "info");
        });
    }

    if (togglePlaylistBtn) {
        togglePlaylistBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "playlist";
            currentAlbumIsPlaylist = true;
            currentAlbumIsConcert = false;
            window.currentAlbumIsSpectacle = false;
            updateEditorTypeToggleUI("playlist", true);
            updateEditorBadgePreview("playlist", true);

            const nameInput = document.getElementById("edit-album-name");
            if (nameInput) {
                if (nameInput.value.trim().toLowerCase() === "singles & rips") {
                    nameInput.value = `${(nameInput.dataset.originalAlbumName || "Playlist").trim()} [Playlist]`;
                } else if (!nameInput.value.toLowerCase().includes("[playlist]")) {
                    nameInput.value = `${nameInput.value.trim()} [Playlist]`;
                }
                const titleEl = document.getElementById("editor-album-title");
                if (titleEl) titleEl.textContent = nameInput.value;
                nameInput.classList.add("input-highlight");
                setTimeout(() => nameInput.classList.remove("input-highlight"), 600);
            }

            markEditorDirty();
            showToast("Type forcé en « PLAYLIST ».", "info");
        });
    }

    if (toggleConcertBtn) {
        toggleConcertBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "concert";
            currentAlbumIsPlaylist = false;
            currentAlbumIsConcert = true;
            window.currentAlbumIsSpectacle = false;
            updateEditorTypeToggleUI("concert", true);
            updateEditorBadgePreview("concert", true);

            const nameInput = document.getElementById("edit-album-name");
            if (nameInput) {
                if (nameInput.value.trim().toLowerCase() === "singles & rips") {
                    nameInput.value = nameInput.dataset.originalAlbumName || "Concert";
                }
                const titleEl = document.getElementById("editor-album-title");
                if (titleEl) titleEl.textContent = nameInput.value || "Concert & Live";
                nameInput.classList.add("input-highlight");
                setTimeout(() => nameInput.classList.remove("input-highlight"), 600);
            }

            markEditorDirty();
            if (typeof updateEditorVideoModeUI === "function") {
                updateEditorVideoModeUI();
            }
            showToast("Type forcé en « CONCERT ».", "info");
        });
    }

    if (toggleSpectacleBtn) {
        toggleSpectacleBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "spectacle";
            currentAlbumIsPlaylist = false;
            currentAlbumIsConcert = false;
            window.currentAlbumIsSpectacle = true;
            updateEditorTypeToggleUI("spectacle", true);
            updateEditorBadgePreview("spectacle", true);

            const nameInput = document.getElementById("edit-album-name");
            if (nameInput) {
                if (nameInput.value.trim().toLowerCase() === "singles & rips") {
                    nameInput.value = nameInput.dataset.originalAlbumName || "Spectacle";
                }
                const titleEl = document.getElementById("editor-album-title");
                if (titleEl) titleEl.textContent = nameInput.value || "Spectacle";
                nameInput.classList.add("input-highlight");
                setTimeout(() => nameInput.classList.remove("input-highlight"), 600);
            }

            markEditorDirty();
            if (typeof updateEditorVideoModeUI === "function") {
                updateEditorVideoModeUI();
            }
            showToast("Type forcé en « SPECTACLE ».", "info");
        });
    }

    if (toggleVideoBtn) {
        toggleVideoBtn.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            window.editorAlbumTypeTouched = true;
            currentAlbumManualType = "video";
            currentAlbumIsPlaylist = false;
            currentAlbumIsConcert = false;
            window.currentAlbumIsSpectacle = false;
            updateEditorTypeToggleUI("video", true);
            updateEditorBadgePreview("video", true);

            const nameInput = document.getElementById("edit-album-name");
            if (nameInput) {
                if (nameInput.value.trim().toLowerCase() === "singles & rips") {
                    nameInput.dataset.originalAlbumName = nameInput.value;
                }
                nameInput.value = "Vidéos";
                const titleEl = document.getElementById("editor-album-title");
                if (titleEl) titleEl.textContent = "Vidéos";
                nameInput.classList.add("input-highlight");
                setTimeout(() => nameInput.classList.remove("input-highlight"), 600);
            }

            markEditorDirty();
            if (typeof updateEditorVideoModeUI === "function") {
                updateEditorVideoModeUI();
            }
            showToast("Mode Vidéo activé (destination Vidéothèque).", "info");
        });
    }

    // Clic direct sur l'aperçu du badge sur la pochette pour cycler entre les modes
    if (badgePreviewEl) {
        badgePreviewEl.addEventListener("click", () => {
            if (!currentAlbumPath) return;
            const cycle = ["auto", "album", "single", "rip", "playlist", "concert", "spectacle", "video"];
            const currentMode = currentAlbumManualType || "auto";
            const nextIdx = (cycle.indexOf(currentMode) + 1) % cycle.length;
            const nextMode = cycle[nextIdx];

            if (nextMode === "auto") {
                if (toggleAutoBtn) toggleAutoBtn.click();
            } else if (nextMode === "album") {
                if (toggleAlbumBtn) toggleAlbumBtn.click();
            } else if (nextMode === "single") {
                if (toggleSingleBtn) toggleSingleBtn.click();
            } else if (nextMode === "rip") {
                if (toggleRipBtn) toggleRipBtn.click();
            } else if (nextMode === "playlist") {
                if (togglePlaylistBtn) togglePlaylistBtn.click();
            } else if (nextMode === "concert") {
                if (toggleConcertBtn) toggleConcertBtn.click();
            } else if (nextMode === "spectacle") {
                if (toggleSpectacleBtn) toggleSpectacleBtn.click();
            } else if (nextMode === "video") {
                if (toggleVideoBtn) toggleVideoBtn.click();
            }
        });
    }

    if (typeof setupEditorExportActions === "function") setupEditorExportActions();

    applyBtn.addEventListener("click", async () => {
        if (!currentAlbumPath) return;

        const _tk = (key, fallback, vars = null) => {
            if (window.I18n && typeof window.I18n.tk === "function") {
                const v = window.I18n.tk(key, vars);
                if (v && v !== key) return v;
            }
            if (!vars || typeof vars !== "object") return fallback;
            return String(fallback).replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (
                Object.prototype.hasOwnProperty.call(vars, k) && vars[k] !== undefined && vars[k] !== null
                    ? String(vars[k])
                    : m
            ));
        };

        const albumName = (document.getElementById("edit-album-name")?.value || "").trim();
        const albumArtist = (document.getElementById("edit-album-artist")?.value || "").trim();
        const year = (document.getElementById("edit-album-year")?.value || "").trim();
        const genre = (document.getElementById("edit-album-genre")?.value || "").trim();

        const isVideoItem = isCurrentEditorItemVideo();
        const expertColsHidden = Boolean(document.getElementById("editor-tracks-table")?.classList.contains("hide-expert-cols"));
        const editorMdToggle = document.getElementById("editor-multidisc-toggle");
        const isMultiDiscActive = Boolean(!isVideoItem && editorMdToggle && editorMdToggle.checked);

        // Récupérer les pistes personnalisées (sans écraser le genre global par une colonne experte masquée)
        const customTracks = [];
        const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
        rows.forEach((row, idx) => {
            const filename = row.getAttribute("data-filename");
            const filepath = row.getAttribute("data-filepath") || "";
            const trackNum = row.getAttribute("data-track-num") || (idx + 1);
            const discInput = row.querySelector(".editor-trk-disc-input");
            const titleInput = row.querySelector(".track-title-input");
            const artistInput = row.querySelector(".track-artist-input");
            const genreInput = row.querySelector(".track-genre-input");
            if (filename) {
                let cleanTitle = titleInput ? titleInput.value.trim() : "";
                if (isVideoItem) {
                    cleanTitle = cleanVideoTitleFromArtist(cleanTitle, albumArtist);
                }
                const isCustomTrackGenre = Boolean(!isVideoItem && !expertColsHidden && genreInput && genreInput.dataset.customGenre === "1");
                const effectiveRowGenre = isVideoItem ? "" : (isCustomTrackGenre ? genreInput.value.trim() : genre);
                const discNumVal = isMultiDiscActive ? Math.max(1, parseInt(discInput ? discInput.value : "1", 10) || 1) : 1;
                customTracks.push({
                    filepath: filepath || undefined,
                    filename: filename,
                    title: cleanTitle,
                    artist: isVideoItem ? albumArtist : (artistInput ? artistInput.value.trim() : ""),
                    genre: effectiveRowGenre,
                    track_genre_custom: isCustomTrackGenre,
                    track_number: isVideoItem ? "" : trackNum,
                    disc_number: discNumVal
                });
            }
        });

        if (typeof cancelPendingEditorDraftSave === "function") {
            cancelPendingEditorDraftSave();
        }
        applyBtn.disabled = true;
        applyBtn.textContent = "Sauvegarde en cours...";

        // Libérer temporairement tout verrou de lecture/pré-écoute Windows (AudioPlayer + deck Gapless + aperçu vidéo)
        const oldAlbumPath = currentAlbumPath;
        const playbackSnap = (window.AudioPlayer && typeof window.AudioPlayer.suspendPlaybackIfMatching === "function")
            ? window.AudioPlayer.suspendPlaybackIfMatching(oldAlbumPath)
            : null;
        if (typeof releasePreviewMediaElementsOnly === "function") {
            releasePreviewMediaElementsOnly(oldAlbumPath);
        }

        try {
            const albumTypeTouched = Boolean(window.editorAlbumTypeTouched);
            const effectiveCustomType = currentAlbumManualType
                ? currentAlbumManualType
                : (albumTypeTouched ? "auto" : null);
            const clearTypeOverride = Boolean(albumTypeTouched && !currentAlbumManualType);

            const res = await fetch("/api/album/retag", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    album_dir: oldAlbumPath,
                    custom_album: isVideoItem ? (albumName || "Vidéos") : albumName,
                    custom_artist: albumArtist,
                    custom_year: isVideoItem ? "" : year,
                    custom_genre: isVideoItem ? "" : genre,
                    rename_files: true,
                    clean_titles: true,
                    custom_tracks: customTracks.length > 0 ? customTracks : undefined,
                    is_playlist: currentAlbumIsPlaylist,
                    custom_album_type: effectiveCustomType,
                    clear_type_override: clearTypeOverride,
                    multi_disc: isVideoItem ? false : isMultiDiscActive
                })
            });

            let result = null;
            try {
                result = await res.json();
            } catch (_) {
                result = null;
            }

            if (res.ok && result && result.success) {
                clearCurrentEditorDraft(oldAlbumPath);
                if (result.album_dir) {
                    currentAlbumPath = result.album_dir;
                }
                clearCurrentEditorDraft(currentAlbumPath);
                clearEditorDirty();
                if (typeof setEditorBaselineSnapshot === "function") {
                    setEditorBaselineSnapshot(currentAlbumPath);
                }
                window._lastRetaggedAlbumPath = currentAlbumPath;

                const resolvedAlbumTitle = result.album || albumName || "Album";
                const resolvedArtistName = result.album_artist || albumArtist;
                const resolvedGenre = result.genre !== undefined ? result.genre : genre;
                const resolvedYear = result.year !== undefined ? result.year : year;
                const albumMappings = result.album_mappings || (oldAlbumPath !== currentAlbumPath ? { [oldAlbumPath]: currentAlbumPath } : {});

                if (playbackSnap && playbackSnap.suspended && window.AudioPlayer && typeof window.AudioPlayer.resumeAfterPathRemap === "function") {
                    window.AudioPlayer.resumeAfterPathRemap(
                        playbackSnap,
                        result.file_mappings || {},
                        albumMappings,
                        {
                            artist: resolvedArtistName,
                            title: resolvedAlbumTitle,
                            album: resolvedAlbumTitle,
                            genre: resolvedGenre,
                            year: resolvedYear
                        }
                    );
                } else if (window.AudioPlayer && typeof window.AudioPlayer.remapAlbumPaths === "function" && oldAlbumPath !== currentAlbumPath) {
                    window.AudioPlayer.remapAlbumPaths(oldAlbumPath, currentAlbumPath, {
                        artist: resolvedArtistName,
                        title: resolvedAlbumTitle,
                        genre: resolvedGenre,
                        year: resolvedYear
                    });
                }

                const isVideosMode = (window.editorSubMode === "videos" || isVideoItem);
                if (isVideosMode) {
                    await loadVideoLibraryForEditor(true);
                    if (videosSelect) videosSelect.value = currentAlbumPath;
                    await loadAlbumInEditor(currentAlbumPath, "videos", true);
                    if (window.AudioPlayer) {
                        if (typeof window.AudioPlayer.loadAndRenderVideosCatalog === "function") window.AudioPlayer.loadAndRenderVideosCatalog(true);
                        if (typeof window.AudioPlayer.loadAndRenderConcertsCatalog === "function") window.AudioPlayer.loadAndRenderConcertsCatalog(true);
                        if (typeof window.AudioPlayer.loadAndRenderSpectaclesCatalog === "function") window.AudioPlayer.loadAndRenderSpectaclesCatalog(true);
                    }
                    showToast(_tk("atelierSas.toastTagsSavedVideo", "Tags de la vidéo enregistrés"), "success");
                } else if (isCollectionEditorMode) {
                    await loadCollectionAlbumsForEditor();
                    if (colSelect) colSelect.value = currentAlbumPath;
                    await loadAlbumInEditor(currentAlbumPath, "collection", true);
                    if (window.AudioPlayer) {
                        if (typeof window.AudioPlayer.invalidateAlbumCache === "function") window.AudioPlayer.invalidateAlbumCache();
                        if (typeof window.AudioPlayer.loadLibraryData === "function") window.AudioPlayer.loadLibraryData(true);
                        if (typeof window.AudioPlayer.loadAndRenderVideosCatalog === "function") window.AudioPlayer.loadAndRenderVideosCatalog(true);
                        if (typeof window.AudioPlayer.loadAndRenderConcertsCatalog === "function") window.AudioPlayer.loadAndRenderConcertsCatalog(true);
                        if (typeof window.AudioPlayer.loadAndRenderSpectaclesCatalog === "function") window.AudioPlayer.loadAndRenderSpectaclesCatalog(true);
                    }
                    if (typeof ensureLibraryTagSuggestions === "function") ensureLibraryTagSuggestions(true);
                    if (Array.isArray(window.genreBatchAlbums) && window.genreBatchAlbums.length > 0 && typeof loadGenreBatchAlbums === "function") {
                        loadGenreBatchAlbums(true);
                    }
                    if (Array.isArray(window.coversGalleryAlbums) && window.coversGalleryAlbums.length > 0 && typeof loadCoversGalleryAlbums === "function") {
                        loadCoversGalleryAlbums(true);
                    }
                    showToast(
                        _tk("atelierSas.toastTagsSavedCollection", "Tags enregistrés dans Ma Collection pour « {album} »", { album: resolvedAlbumTitle }),
                        "success"
                    );
                } else {
                    // Mise à jour immédiate de l'état mémoire du Sas et de la vignette du ruban avant rechargement de l'album
                    if (Array.isArray(window.tempAlbumsList)) {
                        const existingIdx = window.tempAlbumsList.findIndex(a => isPathEqualOrDescendant(oldAlbumPath, a.path) || isPathEqualOrDescendant(currentAlbumPath, a.path));
                        if (existingIdx >= 0) {
                            const updatedEntry = {
                                ...window.tempAlbumsList[existingIdx],
                                path: currentAlbumPath,
                                title: resolvedAlbumTitle,
                                artist: resolvedArtistName || window.tempAlbumsList[existingIdx].artist,
                                year: resolvedYear,
                                genre: resolvedGenre,
                                album_type: result.album_type || window.tempAlbumsList[existingIdx].album_type
                            };
                            window.tempAlbumsList[existingIdx] = updatedEntry;
                            tempAlbumsList = window.tempAlbumsList;
                            currentAlbumIndex = existingIdx;
                        }
                    }
                    if (typeof loadLibrary === "function") {
                        await loadLibrary();
                    } else {
                        await refreshAlbumNavList();
                    }
                    await loadAlbumInEditor(currentAlbumPath, "temp", true);
                    if (window.AudioPlayer && window.AudioPlayer.librarySource === "temp" && typeof window.AudioPlayer.loadLibraryData === "function") {
                        window.AudioPlayer.loadLibraryData(true);
                    }
                    if (Array.isArray(window.genreBatchAlbums) && window.genreBatchAlbums.length > 0 && typeof loadGenreBatchAlbums === "function") {
                        loadGenreBatchAlbums(true);
                    }
                    showToast(
                        _tk("atelierSas.toastTagsSavedTemp", "Tags enregistrés pour « {album} »", { album: resolvedAlbumTitle }),
                        "success"
                    );
                }
            } else {
                if (playbackSnap && playbackSnap.suspended && window.AudioPlayer && typeof window.AudioPlayer.resumeAfterPathRemap === "function") {
                    window.AudioPlayer.resumeAfterPathRemap(playbackSnap, {}, {}, null);
                }
                const errDetail = (result && (result.message || result.detail)) || `HTTP ${res.status}`;
                showToast(_tk("atelierSas.toastTagsSaveError", "Échec de la sauvegarde des tags : {error}", { error: errDetail }), "danger", 5500);
            }
        } catch (err) {
            if (playbackSnap && playbackSnap.suspended && window.AudioPlayer && typeof window.AudioPlayer.resumeAfterPathRemap === "function") {
                window.AudioPlayer.resumeAfterPathRemap(playbackSnap, {}, {}, null);
            }
            showToast(_tk("atelierSas.toastTagsSaveError", "Échec de la sauvegarde des tags : {error}", { error: err.message }), "danger", 5500);
        } finally {
            applyBtn.disabled = !Boolean(currentAlbumPath);
            updateEditorSourceModeUI();
        }
    });

    openFolderBtn.addEventListener("click", async () => {
        if (!currentAlbumPath) return;
        try {
            await fetch("/api/album/open-folder", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: currentAlbumPath })
            });
        } catch (err) {
            await showModalAlert("Erreur", err.message, "danger");
        }
    });

    deleteCurrentBtn.addEventListener("click", async () => {
        if (!currentAlbumPath) return;
        releaseMediaHandlesForPath(currentAlbumPath);

        if (window.editorSubMode === "videos") {
            const vidTitle = document.getElementById("editor-album-title")?.textContent.trim() || "Vidéo";
            await confirmDeleteCollectionItem(currentAlbumPath, "video", vidTitle);
            return;
        }

        if (isCollectionEditorMode) {
            const albumName = document.getElementById("edit-album-name")?.value.trim() || document.getElementById("editor-album-title")?.textContent.trim() || "Album";
            await confirmDeleteCollectionItem(currentAlbumPath, "album", albumName);
            return;
        }

        const confirmed = await showModalConfirm(
            "Supprimer l'album temporaire",
            "Voulez-vous vraiment supprimer cet album du dossier temporaire ?\nTous les fichiers non exportés seront définitivement perdus.",
            "Supprimer",
            true
        );
        if (confirmed) {
            try {
                const res = await fetch("/api/album/temp", {
                    method: "DELETE",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: currentAlbumPath })
                });
                const result = await res.json();
                if (result.success) {
                    delete editorDirtyState[currentAlbumPath];
                    await refreshAlbumNavList();
                    if (tempAlbumsList.length > 0) {
                        currentAlbumIndex = Math.min(currentAlbumIndex, tempAlbumsList.length - 1);
                        await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path);
                    } else {
                        resetEditorState("Dossier temporaire vide", "Aucun album à taguer");
                    }
                    loadLibrary();
                    await showModalAlert("Album supprimé", "L'album a été retiré du dossier temporaire.", "info");
                } else {
                    await showModalAlert("Erreur", result.message || "Erreur lors de la suppression.", "danger");
                }
            } catch (err) {
                await showModalAlert("Erreur", err.message, "danger");
            }
        }
    });

    // Raccourcis clavier dans le Sas Temporaire : Alt + Flèche Gauche / Droite
    document.addEventListener("keydown", (e) => {
        if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
            const tabEditorEl = document.getElementById("tab-editor");
            if (
                tabEditorEl &&
                tabEditorEl.classList.contains("active") &&
                window.editorSourceMode === "temp" &&
                tempAlbumsList &&
                tempAlbumsList.length > 1
            ) {
                e.preventDefault();
                if (e.key === "ArrowLeft") {
                    navPrevAlbum();
                } else {
                    navNextAlbum();
                }
            }
        }
    });

    // Activer le tracking des modifications (dirty state)
    setupEditorDirtyTracking();

    // Verrouiller l'éditeur par défaut si aucun album n'est encore chargé
    updateEditorInteractiveState();
    if (typeof updateEditorTempViewVisibility === "function") {
        updateEditorTempViewVisibility();
    }
}

// Charger les données d'un album dans l'éditeur
function _updateEditorCdConflictBanner(targetMode) {
    const banner = document.getElementById("editor-cd-conflict-banner");
    const pill = document.getElementById("editor-cd-conflict-pill");
    const textEl = document.getElementById("editor-cd-conflict-text");
    const toggleBtn = document.getElementById("btn-editor-toggle-conflict-strategy");
    if (!banner) return;

    const strat = String(window.currentAlbumConflictStrategy || "merge");
    const origStrat = window.currentAlbumOriginalReplaceStrategy;
    const rTarget = window.currentAlbumReplaceTarget;
    const shouldShow = (targetMode === "temp") && (strat === "replace_album" || strat === "replace_disc" || Boolean(origStrat));

    if (!shouldShow) {
        banner.style.display = "none";
        return;
    }

    const discNum = Number((rTarget && rTarget.disc_number) || 1);
    if (strat === "replace_album") {
        banner.classList.remove("is-merge-override");
        if (pill) pill.textContent = "Remplace l'existant";
        if (textEl) textEl.textContent = "À l'intégration, l'ancien album en bibliothèque sera remplacé après vérification des nouvelles pistes.";
        if (toggleBtn) toggleBtn.textContent = "Basculer vers Conserver / Fusionner";
    } else if (strat === "replace_disc") {
        banner.classList.remove("is-merge-override");
        if (pill) pill.textContent = `Remplace Disque ${discNum}`;
        if (textEl) textEl.textContent = `À l'intégration, seul l'ancien Disque ${discNum} en bibliothèque sera remplacé après vérification.`;
        if (toggleBtn) toggleBtn.textContent = "Basculer vers Conserver / Fusionner";
    } else {
        banner.classList.add("is-merge-override");
        if (pill) pill.textContent = "Conserver / Fusionner";
        if (textEl) textEl.textContent = "Aucune piste existante en bibliothèque ne sera supprimée lors de l'intégration.";
        if (toggleBtn) toggleBtn.textContent = origStrat === "replace_disc"
            ? `Revenir au remplacement (Disque ${discNum})`
            : "Revenir au remplacement de l'album";
    }

    if (toggleBtn && toggleBtn.dataset.cdConflictBound !== "1") {
        toggleBtn.dataset.cdConflictBound = "1";
        toggleBtn.addEventListener("click", async () => {
            if (!currentAlbumPath) return;
            const cur = String(window.currentAlbumConflictStrategy || "merge");
            const nextStrat = (cur === "merge")
                ? (window.currentAlbumOriginalReplaceStrategy || "replace_album")
                : "merge";
            toggleBtn.disabled = true;
            try {
                const resp = await fetch("/api/cd/rip/sas-strategy", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        album_dir: currentAlbumPath,
                        conflict_strategy: nextStrat,
                        replace_target: window.currentAlbumReplaceTarget,
                    }),
                });
                if (resp.ok) {
                    window.currentAlbumConflictStrategy = nextStrat;
                    _updateEditorCdConflictBanner("temp");
                    if (typeof loadLibrary === "function") loadLibrary();
                }
            } catch (_) {
            } finally {
                toggleBtn.disabled = false;
            }
        });
    }

    banner.style.display = "flex";
}

async function loadAlbumInEditor(albumPath, modeOrIsCollection = null, forceRefresh = false) {
    currentAlbumPath = albumPath;

    // Déterminer le sous-mode de manière robuste :
    const pathLow = String(albumPath || "").toLowerCase();
    const isVideoFile = pathLow.endsWith(".mp4") || pathLow.endsWith(".mkv") || pathLow.endsWith(".webm") || pathLow.endsWith(".avi") || pathLow.endsWith(".mov") || pathLow.endsWith(".m4v");

    let targetMode = "temp";
    if (modeOrIsCollection === "videos" || window.editorSubMode === "videos" || isVideoFile) {
        targetMode = "videos";
    } else if (modeOrIsCollection === "collection" || modeOrIsCollection === true) {
        targetMode = "collection";
    } else if (modeOrIsCollection === "temp" || modeOrIsCollection === false) {
        targetMode = "temp";
    } else if (window.editorSubMode) {
        targetMode = window.editorSubMode;
    }

    window.editorSourceMode = targetMode;
    window.editorWorkMode = "single";
    window.editorSubMode = targetMode;
    isCollectionEditorMode = (targetMode === "collection");
    updateEditorSourceModeUI();

    if (targetMode === "temp") {
        if (tempAlbumsList.length === 0) await refreshAlbumNavList();
        updateAlbumNavUI();
    } else if (targetMode === "collection") {
        const select = document.getElementById("editor-collection-select");
        if (select && albumPath && select.value !== albumPath) {
            select.value = albumPath;
        }
    } else if (targetMode === "videos") {
        const vSelect = document.getElementById("editor-videos-select");
        if (vSelect && albumPath && vSelect.value !== albumPath) {
            vSelect.value = albumPath;
        }
    }
    try {
        const infoUrl = `/api/album/info?path=${encodeURIComponent(albumPath)}${forceRefresh ? "&force=true" : ""}`;
        const res = await fetch(infoUrl);
        if (!res.ok) throw new Error("Album non trouvé");
        const info = await res.json();

        if (targetMode === "collection") {
            const select = document.getElementById("editor-collection-select");
            if (select && albumPath) {
                for (let i = 0; i < select.options.length; i++) {
                    if (select.options[i].value === albumPath) {
                        select.selectedIndex = i;
                        break;
                    }
                }
            }
        } else if (targetMode === "videos") {
            const vSelect = document.getElementById("editor-videos-select");
            if (vSelect && albumPath) {
                let found = false;
                for (let i = 0; i < vSelect.options.length; i++) {
                    if (vSelect.options[i].value === albumPath) {
                        vSelect.selectedIndex = i;
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    const opt = document.createElement("option");
                    opt.value = albumPath;
                    const typeIcon = (info.album_type === "concert" || info.is_concert) ? "[Concert]" : "[Clip]";
                    opt.textContent = `${typeIcon} ${info.album_artist || "Inconnu"} - ${info.album_name || "Média"}`;
                    vSelect.appendChild(opt);
                    vSelect.value = albumPath;
                }
            }
        }

        // Récupérer un éventuel brouillon (en mémoire, localStorage ou backend)
        let activeDraft = editorDraftsByAlbum[albumPath] || null;
        if (!activeDraft) {
            try {
                const raw = localStorage.getItem("ytm_editor_draft_" + albumPath);
                if (raw) activeDraft = JSON.parse(raw);
            } catch (e) {}
        }
        if (!activeDraft && info.editor_draft) {
            activeDraft = info.editor_draft;
        }

        if (activeDraft) {
            editorDraftsByAlbum[albumPath] = activeDraft;
            editorDirtyState[albumPath] = true;
            if (typeof clearEditorBaselineSnapshot === "function") {
                clearEditorBaselineSnapshot(albumPath);
            }
            updateEditorDirtyUI(true);
        } else {
            clearEditorDirty();
        }

        currentAlbumIsPlaylist = (activeDraft && activeDraft.is_playlist !== undefined)
            ? !!activeDraft.is_playlist
            : !!info.is_playlist;

        currentAlbumIsConcert = (activeDraft && activeDraft.is_concert !== undefined)
            ? !!activeDraft.is_concert
            : Boolean(info.is_concert || info.album_type === "concert" || info.manual_type === "concert");

        const isSinglesRips = !currentAlbumIsPlaylist && !currentAlbumIsConcert && info.album_name && info.album_name.toLowerCase() === "singles & rips";
        const isVideoFolder = info.album_type === "video" || info.album_type === "clip" || !!info.is_video || (info.tracks && info.tracks.some(t => {
            const ext = (t.filepath || t.filename || "").toLowerCase();
            return ext.endsWith(".mp4") || ext.endsWith(".mkv") || ext.endsWith(".webm");
        }));
        let initialToggleMode = info.album_type || "album";
        if (isVideoFolder && !currentAlbumIsConcert) initialToggleMode = "video";
        else if (currentAlbumIsPlaylist) initialToggleMode = "playlist";
        else if (currentAlbumIsConcert) initialToggleMode = "concert";
        else if (isSinglesRips) initialToggleMode = "rip";

        currentAlbumDetectedType = info.album_type || initialToggleMode;

        const draftManualType = (activeDraft && activeDraft.manual_type !== undefined) ? activeDraft.manual_type : null;
        if (draftManualType) {
            currentAlbumManualType = draftManualType;
            updateEditorTypeToggleUI(currentAlbumManualType, true);
            updateEditorBadgePreview(currentAlbumManualType, true);
        } else if (info.is_manual_type && info.manual_type) {
            currentAlbumManualType = info.manual_type;
            updateEditorTypeToggleUI(currentAlbumManualType, true);
            updateEditorBadgePreview(currentAlbumManualType, true);
        } else {
            currentAlbumManualType = null;
            updateEditorTypeToggleUI(currentAlbumDetectedType, false);
            updateEditorBadgePreview(currentAlbumDetectedType, false);
        }

        const effectiveAlbumName = (activeDraft && activeDraft.album_name !== undefined) ? activeDraft.album_name : (info.album_name || "");
        const effectiveArtist = (activeDraft && activeDraft.album_artist !== undefined) ? activeDraft.album_artist : (info.album_artist || "");
        let effectiveYear = (activeDraft && activeDraft.year !== undefined) ? activeDraft.year : (info.year || "");
        const effectiveGenre = (activeDraft && activeDraft.genre !== undefined) ? activeDraft.genre : (info.genre || "");

        // Formatage strict de l'année sur 4 chiffres YYYY si non-brouillon
        if (!activeDraft) {
            const ym = effectiveYear.match(/\b(19\d\d|20\d\d)\b/);
            if (ym) {
                effectiveYear = ym[1];
            } else if (effectiveYear.length >= 4 && /^(19\d\d|20\d\d)/.test(effectiveYear)) {
                effectiveYear = effectiveYear.substring(0, 4);
            } else {
                effectiveYear = "";
            }
        }

        const nameInputEl = document.getElementById("edit-album-name");
        nameInputEl.value = effectiveAlbumName;
        if (effectiveAlbumName && effectiveAlbumName.trim().toLowerCase() !== "singles & rips") {
            nameInputEl.dataset.originalAlbumName = effectiveAlbumName.replace(/\s*\[(playlist|mix|compilation)\]/gi, "").trim();
        }

        // Rappel et bascule strategie de remplacement Rip CD dans le Sas
        const rawStrat = String(info.conflict_strategy || "merge").toLowerCase();
        window.currentAlbumConflictStrategy = (targetMode === "temp" && (rawStrat === "replace_album" || rawStrat === "replace_disc"))
            ? rawStrat
            : "merge";
        window.currentAlbumReplaceTarget = (targetMode === "temp" && info.replace_target && typeof info.replace_target === "object")
            ? info.replace_target
            : null;
        window.currentAlbumOriginalReplaceStrategy = (window.currentAlbumConflictStrategy !== "merge")
            ? window.currentAlbumConflictStrategy
            : null;
        _updateEditorCdConflictBanner(targetMode);
        document.getElementById("editor-album-title").textContent = effectiveAlbumName || (currentAlbumIsPlaylist ? "Playlist sans nom" : (currentAlbumIsConcert ? "Concert sans nom" : "Album sans nom"));
        document.getElementById("editor-album-path").textContent = info.album_dir;
        const artInputEl = document.getElementById("edit-album-artist");
        artInputEl.value = effectiveArtist;
        artInputEl.dataset.prevAlbumArtist = effectiveArtist;
        document.getElementById("edit-album-year").value = effectiveYear;
        const genInputEl = document.getElementById("edit-album-genre");
        genInputEl.value = effectiveGenre;
        genInputEl.dataset.prevGlobalGenre = effectiveGenre;

        updateEditorAlbumsDatalist(effectiveArtist);
        updateCollectionMatchBadges();
        updateEditorInteractiveState();

        window.editorAlbumTypeTouched = false;
        const coverImg = document.getElementById("editor-cover");
        if (coverImg) {
            const isLoadedVideo = Boolean(
                targetMode === "videos"
                || info.is_video
                || info.is_concert
                || info.is_spectacle
                || (typeof isCurrentEditorItemVideo === "function" && isCurrentEditorItemVideo())
            );
            coverImg.onerror = () => {
                coverImg.onerror = null;
                coverImg.src = "/static/placeholder-cover.svg";
            };
            if (info.cover_art) {
                coverImg.src = `/api/cover?path=${encodeURIComponent(info.cover_art)}&t=${Date.now()}`;
            } else if (info.album_dir && isLoadedVideo) {
                coverImg.src = `/api/videos/thumbnail?path=${encodeURIComponent(info.album_dir)}&t=${Date.now()}`;
            } else if (info.album_dir) {
                coverImg.src = `/api/audio/cover?path=${encodeURIComponent(info.album_dir)}&t=${Date.now()}`;
            } else {
                coverImg.src = "/static/placeholder-cover.svg";
            }
        }

        // Gestion du bandeau d'avertissement de pistes manquantes
        const warningBanner = document.getElementById("editor-warning-banner");
        const warningText = document.getElementById("editor-warning-text");
        const reconstituteBtn = document.getElementById("editor-reconstitute-btn");
        if (info.missing_tracks && info.missing_tracks.length > 0) {
            const missingList = info.missing_tracks.map(n => String(n).padStart(2, '0')).join(', ');
            if (warningText) {
                warningText.textContent = `${info.missing_tracks.length} piste(s) manquante(s) : ${missingList}. L'album ou la playlist semble incomplet sur la source.`;
            }
            if (warningBanner) warningBanner.style.display = "flex";
            if (reconstituteBtn) {
                reconstituteBtn.onclick = () => {
                    openReconstituteModal(info.album_dir);
                };
            }
        } else {
            if (warningBanner) warningBanner.style.display = "none";
        }

        const tbody = document.getElementById("tracks-table-body");
        tbody.innerHTML = "";

        const discFolderRe = /(?:^|[\\/])(?:cd|disc|disque|disk)\s*(\d+)(?:[\\/]|$)/i;
        const detectTrackDisc = (t) => {
            const dn = parseInt(t && t.disc_number, 10);
            if (dn > 0) return dn;
            const fp = (t && (t.filepath || t.path)) || "";
            const m = fp.match(discFolderRe);
            return m ? Math.max(1, parseInt(m[1], 10) || 1) : 1;
        };

        const tracksForMultiCheck = Array.isArray(info.tracks) ? info.tracks : [];
        const distinctEditorDiscs = new Set(tracksForMultiCheck.map(detectTrackDisc));
        const initialMultiDisc = Boolean(
            !isCurrentEditorItemVideo() && (
                info.is_multi_disc
                || distinctEditorDiscs.size > 1
                || tracksForMultiCheck.some(t => detectTrackDisc(t) > 1 || (parseInt(t.disc_total, 10) || 1) > 1 || discFolderRe.test(String(t.filepath || t.path || "")))
            )
        );
        const editorTableEl = document.getElementById("editor-tracks-table");
        const editorMdToggle = document.getElementById("editor-multidisc-toggle");
        const editorToolbarEl = document.getElementById("editor-tracks-toolbar");
        const editorRenumBtn = document.getElementById("editor-renumber-tracks-btn");

        const syncEditorMultiDiscUI = (enabled) => {
            if (editorTableEl) {
                editorTableEl.classList.toggle("show-multidisc-col", Boolean(enabled));
            }
            if (editorMdToggle) {
                editorMdToggle.checked = Boolean(enabled);
            }
        };
        if (editorToolbarEl) {
            editorToolbarEl.style.display = isCurrentEditorItemVideo() ? "none" : "flex";
        }
        syncEditorMultiDiscUI(initialMultiDisc);
        if (editorMdToggle) {
            editorMdToggle.onchange = () => {
                const active = Boolean(editorMdToggle.checked);
                syncEditorMultiDiscUI(active);
                if (active && tbody) {
                    tbody.querySelectorAll(".editor-trk-disc-input").forEach((inp) => {
                        if (!inp.value || parseInt(inp.value, 10) < 1) inp.value = "1";
                    });
                }
                if (typeof markEditorDirty === "function") markEditorDirty();
            };
        }
        if (editorRenumBtn) {
            editorRenumBtn.onclick = () => {
                if (!tbody) return;
                const multiOn = Boolean(editorMdToggle && editorMdToggle.checked);
                const rowsList = tbody.querySelectorAll("tr:not(.missing-track-row)");
                const perDisc = {};
                let seqAll = 0;
                rowsList.forEach((row) => {
                    let nextNum = 1;
                    if (multiOn) {
                        const dInp = row.querySelector(".editor-trk-disc-input");
                        const dNum = Math.max(1, parseInt(dInp ? dInp.value : "1", 10) || 1);
                        perDisc[dNum] = (perDisc[dNum] || 0) + 1;
                        nextNum = perDisc[dNum];
                    } else {
                        seqAll += 1;
                        nextNum = seqAll;
                    }
                    const padded = String(nextNum).padStart(2, "0");
                    row.setAttribute("data-track-num", String(nextNum));
                    const badge = row.querySelector(".track-num-badge");
                    if (badge) badge.textContent = padded;
                });
                if (typeof markEditorDirty === "function") markEditorDirty();
            };
        }

        function getTrackFieldValues(track) {
            const trackDisc = detectTrackDisc(track);
            if (activeDraft && activeDraft.tracks && Array.isArray(activeDraft.tracks)) {
                const dt = activeDraft.tracks.find(d => (d.filepath && track.filepath && d.filepath === track.filepath) || d.filename === track.filename);
                if (dt) {
                    return {
                        title: dt.title !== undefined ? dt.title : (track.title || ""),
                        artist: dt.artist !== undefined ? dt.artist : (track.artist || info.album_artist || ""),
                        genre: dt.genre !== undefined ? dt.genre : (track.genre || info.genre || ""),
                        track_number: dt.track_number !== undefined ? dt.track_number : null,
                        disc_number: dt.disc_number !== undefined ? dt.disc_number : trackDisc
                    };
                }
            }
            return {
                title: track.title || "",
                artist: track.artist || info.album_artist || "",
                genre: track.genre || info.genre || "",
                track_number: null,
                disc_number: trackDisc
            };
        }

        function createEditorTrackRow(track, trackNum, fields) {
            const isTempRow = (targetMode === "temp");
            const tr = document.createElement("tr");
            tr.setAttribute("data-filename", track.filename);
            if (track.filepath) tr.setAttribute("data-filepath", track.filepath);
            tr.setAttribute("data-track-num", trackNum);
            const discVal = Math.max(1, parseInt(fields.disc_number, 10) || 1);
            const isCustomArtist = Boolean(
                fields.artist &&
                effectiveArtist &&
                fields.artist.trim().toLowerCase() !== effectiveArtist.trim().toLowerCase()
            );
            const isCustomGenre = Boolean(
                fields.genre &&
                effectiveGenre &&
                fields.genre.trim().toLowerCase() !== effectiveGenre.trim().toLowerCase()
            );
            tr.innerHTML = `
                <td class="col-multidisc-only"><input type="number" min="1" max="99" class="editor-trk-disc-input" value="${discVal}" title="Numéro de disque"></td>
                <td><span class="track-num-badge">${trackNum || "--"}</span></td>
                <td><input type="text" class="track-title-input" value="${escapeHtml(fields.title)}" placeholder="Titre de la piste"></td>
                <td><input type="text" class="track-artist-input" list="editor-artists-datalist" data-custom-artist="${isCustomArtist ? "1" : "0"}" value="${escapeHtml(fields.artist)}" placeholder="Artiste"></td>
                <td class="col-expert-genre"><input type="text" class="track-genre-input" list="genres-datalist" data-custom-genre="${isCustomGenre ? "1" : "0"}" value="${escapeHtml(fields.genre)}" placeholder="Genre"></td>
                <td class="col-expert-file text-muted" style="font-family: var(--font-mono); font-size: 0.8rem;" title="${escapeHtml(track.filename)}">${escapeHtml(track.filename)}</td>
                <td style="text-align: center; white-space: nowrap;">
                    <div style="display: inline-flex; gap: 4px; justify-content: center;">
                        ${isTempRow ? "" : `
                            <button type="button" class="btn btn-ghost btn-sm btn-editor-track-export" title="Ajouter ce morceau au panier d'export externe" style="padding: 3px 6px; color: var(--accent, #89b4fa);">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
                            </button>
                            <button type="button" class="btn btn-ghost btn-sm btn-editor-track-add-playlist" title="Ajouter ce morceau à une playlist" style="padding: 3px 6px;">
                                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/></svg>
                            </button>
                        `}
                        <button type="button" class="btn btn-ghost btn-sm btn-editor-track-trash" title="Déplacer cette piste vers la Corbeille Windows" style="padding: 3px 6px; color: var(--danger, #ef4444);">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
                        </button>
                    </div>
                </td>
            `;

            if (isCurrentEditorItemVideo()) {
                const tdDisc = tr.children[0];
                const tdNum = tr.children[1];
                const tdArtist = tr.children[3];
                const tdGenre = tr.children[4];
                if (tdDisc) tdDisc.style.display = "none";
                if (tdNum) tdNum.style.display = "none";
                if (tdArtist) tdArtist.style.display = "none";
                if (tdGenre) tdGenre.style.display = "none";
                const curArt = (document.getElementById("edit-album-artist")?.value || "").trim();
                const trackArtistInput = tr.querySelector(".track-artist-input");
                if (trackArtistInput && curArt) {
                    trackArtistInput.value = curArt;
                }
                const titleInput = tr.querySelector(".track-title-input");
                if (titleInput) {
                    titleInput.placeholder = "Titre de la vidéo (nom du fichier)";
                    let clean = cleanVideoTitleFromArtist(titleInput.value, curArt);
                    if (clean && clean !== titleInput.value) {
                        titleInput.value = clean;
                    }
                }
            }

            const btnPlay = tr.querySelector(".btn-editor-track-add-playlist");
            if (btnPlay) {
                if (currentAlbumIsConcert || isCurrentEditorItemVideo()) {
                    btnPlay.style.display = "none";
                } else {
                    btnPlay.addEventListener("click", () => {
                        const fullPath = track.path || (info.album_dir ? `${info.album_dir}\\${track.filename}` : track.filename);
                        openAddToPlaylistModal({
                            type: "audio",
                            title: fields.title || track.title || track.filename,
                            artist: fields.artist || track.artist || info.album_artist || "Artiste",
                            duration: track.duration_seconds || track.duration || 0,
                            path: fullPath,
                            album_title: effectiveAlbumName
                        });
                    });
                }
            }

            const btnTrash = tr.querySelector(".btn-editor-track-trash");
            if (btnTrash) {
                btnTrash.addEventListener("click", () => {
                    const fullPath = track.path || (info.album_dir ? `${info.album_dir}\\${track.filename}` : track.filename);
                    confirmDeleteCollectionItem(fullPath, "track", fields.title || track.filename);
                });
            }

            const btnTrackExp = tr.querySelector(".btn-editor-track-export");
            if (btnTrackExp) {
                btnTrackExp.addEventListener("click", () => {
                    const fullPath = track.path || (info.album_dir ? `${info.album_dir}\\${track.filename}` : track.filename);
                    if (typeof window.addToExportCart === "function") {
                        window.addToExportCart({
                            type: isCurrentEditorItemVideo() ? "video" : "track",
                            path: fullPath,
                            title: tr.querySelector(".track-title-input")?.value || fields.title || track.title || track.filename,
                            artist: tr.querySelector(".track-artist-input")?.value || fields.artist || track.artist || info.album_artist || "Artiste",
                            album: effectiveAlbumName || "",
                            year: document.getElementById("edit-album-year")?.value || info.album_year || "",
                            genre: tr.querySelector(".track-genre-input")?.value || fields.genre || track.genre || "",
                            track_num: trackNum
                        });
                    }
                });
            }

            return tr;
        }

        if (info.tracks && info.tracks.length > 0) {
            const missingSet = new Set(info.missing_tracks || []);
            const maxTrack = info.max_track || info.tracks.length;

            // Associer chaque piste à son numéro effectif
            const tracksByNum = new Map();
            const unnumberedTracks = [];

            info.tracks.forEach(t => {
                let num = null;
                const fnMatch = t.filename ? t.filename.match(/^(\d{1,3})[\s\.\-_]/) : null;
                if (fnMatch) {
                    num = parseInt(fnMatch[1], 10);
                } else if (t.track_number) {
                    const tnMatch = String(t.track_number).match(/^(\d+)/);
                    if (tnMatch) num = parseInt(tnMatch[1], 10);
                }

                if (num !== null && !tracksByNum.has(num)) {
                    tracksByNum.set(num, t);
                } else {
                    unnumberedTracks.push(t);
                }
            });

            // Si on a des pistes manquantes et des numéros valides, afficher dans l'ordre séquentiel de 1 à maxTrack
            if (missingSet.size > 0 && tracksByNum.size > 0) {
                for (let i = 1; i <= maxTrack; i++) {
                    if (missingSet.has(i)) {
                        const _wIc = (typeof window.getUiIconSvg === "function") ? window.getUiIconSvg("warning", 13) : "";
                        const _sIc = (typeof window.getUiIconSvg === "function") ? window.getUiIconSvg("search", 13) : "";
                        const tr = document.createElement("tr");
                        tr.className = "missing-track-row";
                        tr.innerHTML = `
                            <td><span class="track-num-badge badge-missing">${String(i).padStart(2, '0')}</span></td>
                            <td colspan="4" class="text-warning">
                                <em style="display: inline-flex; align-items: center; gap: 6px;">${_wIc}<span>Piste ${String(i).padStart(2, '0')} manquante (Non disponible ou absente de la source)</span></em>
                            </td>
                            <td style="text-align: right;">
                                <button type="button" class="btn btn-warning btn-sm btn-replace-missing" data-track-num="${i}" style="padding: 3px 10px; font-size: 0.78rem; display: inline-flex; align-items: center; gap: 5px;">
                                    ${_sIc}<span>Remplacer...</span>
                                </button>
                            </td>
                        `;
                        const btnReplace = tr.querySelector(".btn-replace-missing");
                        if (btnReplace) {
                            btnReplace.addEventListener("click", () => {
                                openReconstituteModal(info.album_dir, i);
                            });
                        }
                        tbody.appendChild(tr);
                    } else if (tracksByNum.has(i)) {
                        const track = tracksByNum.get(i);
                        const fields = getTrackFieldValues(track);
                        tbody.appendChild(createEditorTrackRow(track, fields.track_number || track.track_number || String(i).padStart(2, '0'), fields));
                    }
                }
                unnumberedTracks.forEach(track => {
                    const fields = getTrackFieldValues(track);
                    tbody.appendChild(createEditorTrackRow(track, fields.track_number || track.track_number || "--", fields));
                });
            } else {
                const isSingleOrRip = (
                    (info.tracks.length === 1 && info.album_type !== "album" && currentAlbumManualType !== "album") ||
                    (info.album_name && info.album_name.toLowerCase().includes("singles"))
                );
                info.tracks.forEach((track, idx) => {
                    const fields = getTrackFieldValues(track);
                    const displayNum = isSingleOrRip ? "--" : (fields.track_number || track.track_number || String(idx + 1).padStart(2, '0'));
                    tbody.appendChild(createEditorTrackRow(track, displayNum, fields));
                });
            }
        } else {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">Aucun morceau audio trouvé dans ce dossier.</td></tr>`;
        }

        if (typeof updateEditorVideoModeUI === "function") {
            updateEditorVideoModeUI();
        }
        if (!activeDraft && typeof setEditorBaselineSnapshot === "function") {
            setEditorBaselineSnapshot(albumPath);
        }
    } catch (err) {
        console.error("Erreur chargement album:", err);
        resetEditorState();
    }
}

// Bibliothèque


window.setupEditorActions = setupEditorActions;
window.loadAlbumInEditor = loadAlbumInEditor;
