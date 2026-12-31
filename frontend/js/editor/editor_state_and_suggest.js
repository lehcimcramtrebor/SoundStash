// =========================================================
// SoundStash - Module Editor / Tag Editor (Kid3 & Métadonnées)
// Édition des tags ID3/FLAC/M4A, navigation multi-albums et autocomplétion intelligente
// =========================================================

window.currentAlbumPath = window.currentAlbumPath || null;
window.currentAlbumIsPlaylist = window.currentAlbumIsPlaylist || false;
window.currentAlbumIsConcert = window.currentAlbumIsConcert || false;
window.currentAlbumIsSpectacle = window.currentAlbumIsSpectacle || false;
window.currentAlbumManualType = window.currentAlbumManualType || null;
window.currentAlbumDetectedType = window.currentAlbumDetectedType || "album";
window.tempAlbumsList = window.tempAlbumsList || [];
window.currentAlbumIndex = window.currentAlbumIndex !== undefined ? window.currentAlbumIndex : -1;
window.editorDirtyState = window.editorDirtyState || {};
window.editorDraftsByAlbum = window.editorDraftsByAlbum || {};
window.isCollectionEditorMode = window.isCollectionEditorMode || false;
window.editorSourceMode = window.editorSourceMode || "temp"; // "temp" | "collection" | "videos" | "covers"
window.editorWorkMode = window.editorWorkMode || "single"; // "single" | "batch"
window.editorSubMode = window.editorSubMode || "temp"; // "temp" | "collection" | "genres" | "videos" | "covers"
window.genreBatchAlbums = window.genreBatchAlbums || [];
window.genreBatchSelectedPaths = window.genreBatchSelectedPaths || new Set();
window.genreBatchCurrentScope = window.genreBatchCurrentScope || "all";
window.genreBatchSearchQuery = window.genreBatchSearchQuery || "";
window.collectionAlbumsList = window.collectionAlbumsList || [];
window.editorVideosList = window.editorVideosList || [];
window.cachedTagSuggestions = window.cachedTagSuggestions || null;

// Éditeur & Vidéothèque
async function loadVideoLibraryForEditor(force = false) {
    try {
        const url = `/api/videos/catalog${force ? "?force_refresh=true" : ""}`;
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        const vids = data.videos || [];
        window.editorVideosList = vids;

        const countBadge = document.getElementById("editor-videos-count-badge");
        if (countBadge) countBadge.textContent = vids.length;

        const select = document.getElementById("editor-videos-select");
        if (select) {
            const previousVal = select.value;
            select.innerHTML = '<option value="">-- Choisir une vidéo de ma vidéothèque --</option>';
            vids.forEach(v => {
                const opt = document.createElement("option");
                opt.value = v.filepath;
                const typeIcon = (v.video_type === "spectacle" || v.is_spectacle)
                    ? "[Spectacle]"
                    : ((v.video_type === "concert" || v.is_concert) ? "[Concert]" : "[Clip]");
                const durStr = v.duration_str ? ` (${v.duration_str})` : "";
                opt.textContent = `${typeIcon} ${v.artist || "Inconnu"} - ${v.title || v.filename}${durStr}`;
                select.appendChild(opt);
            });
            if (previousVal && Array.from(select.options).some(o => o.value === previousVal)) {
                select.value = previousVal;
            }
        }
    } catch (err) {
        console.warn("Erreur chargement vidéothèque pour l'éditeur:", err);
    }
}
window.loadVideoLibraryForEditor = loadVideoLibraryForEditor;

// Éditeur & Curation de Collection
async function loadCollectionAlbumsForEditor() {
    try {
        const res = await fetch(`/api/library/albums?source=library&_t=${Date.now()}`);
        if (!res.ok) return;
        const data = await res.json();
        const rawAlbums = data.albums || [];
        collectionAlbumsList = rawAlbums.filter(alb => {
            const p = (alb.path || "").toLowerCase();
            const t = (alb.album_type || "").toLowerCase();
            if (p.endsWith(".mp4") || p.endsWith(".mkv") || p.endsWith(".webm") || p.endsWith(".avi") || p.endsWith(".mov") || p.endsWith(".m4v")) return false;
            if (t === "video" || t === "clip") return false;
            if (p.includes("/concerts/") || p.includes("\\concerts\\") || p.includes("mes vidéos") || p.includes("mes videos")) return false;
            return true;
        });

        const countBadge = document.getElementById("editor-collection-count-badge");
        if (countBadge) countBadge.textContent = collectionAlbumsList.length;
        const coversBadge = document.getElementById("editor-covers-count-badge");
        if (coversBadge) coversBadge.textContent = collectionAlbumsList.length;

        const select = document.getElementById("editor-collection-select");
        if (select) {
            const previousVal = select.value;
            select.innerHTML = '<option value="">-- Choisir un album de ma collection --</option>';
            collectionAlbumsList.forEach(alb => {
                const opt = document.createElement("option");
                opt.value = alb.path;
                const trkCount = alb.tracks_count ? ` (${alb.tracks_count} pistes)` : "";
                const yearStr = alb.year ? ` [${alb.year}]` : "";
                opt.textContent = `${alb.artist || "Inconnu"} - ${alb.title || "Sans titre"}${yearStr}${trkCount}`;
                select.appendChild(opt);
            });
            if (previousVal && Array.from(select.options).some(o => o.value === previousVal)) {
                select.value = previousVal;
            }
        }
    } catch (err) {
        console.warn("Erreur chargement albums collection:", err);
    }
}

function updateEditorTempViewVisibility() {
    const isTempSource = (window.editorSourceMode === "temp");
    const isSingleMode = (window.editorWorkMode !== "batch");
    const sasBar = document.getElementById("editor-temp-sas-bar");
    const emptyState = document.getElementById("editor-temp-empty-state");
    const singleView = document.getElementById("editor-single-view");
    const tempGrid = document.getElementById("temp-albums-grid");

    const tempCount = Array.isArray(window.tempAlbumsList) ? window.tempAlbumsList.length : 0;
    const liveState = (typeof window.getTempLiveDownloadState === "function") ? window.getTempLiveDownloadState() : null;
    const hasLiveDownload = Boolean((liveState && liveState.active) || (tempGrid && tempGrid.querySelector("#temp-live-download-card")));
    const hasActiveAlbum = Boolean(window.currentAlbumPath);

    if (isTempSource && isSingleMode) {
        if (sasBar) {
            sasBar.style.display = (tempCount > 0 || hasLiveDownload) ? "block" : "none";
        }
        const showGuidedEmpty = (!hasActiveAlbum && tempCount === 0);
        if (emptyState) {
            emptyState.style.display = showGuidedEmpty ? "flex" : "none";
        }
        if (singleView) {
            singleView.style.display = showGuidedEmpty ? "none" : "block";
        }
    } else {
        if (sasBar) sasBar.style.display = "none";
        if (emptyState) emptyState.style.display = "none";
    }
}
window.updateEditorTempViewVisibility = updateEditorTempViewVisibility;

function updateEditorSourceModeUI() {
    const tempBtn = document.getElementById("editor-source-temp-btn");
    const colBtn = document.getElementById("editor-source-collection-btn");
    const videosBtn = document.getElementById("editor-source-videos-btn");
    const coversBtn = document.getElementById("editor-source-covers-btn");

    const workmodeGroup = document.getElementById("editor-workmode-group");
    const workmodeSingleBtn = document.getElementById("editor-workmode-single-btn");
    const workmodeBatchBtn = document.getElementById("editor-workmode-batch-btn");

    const pickerWrap = document.getElementById("editor-collection-picker-wrapper");
    const videosPickerWrap = document.getElementById("editor-videos-picker-wrapper");
    const singleView = document.getElementById("editor-single-view");
    const genreBatchView = document.getElementById("editor-genre-batch-view");
    const coversGalleryView = document.getElementById("editor-covers-gallery-view");
    const deleteBtn = document.getElementById("delete-current-album-btn");
    const deleteLabel = document.getElementById("delete-current-album-label");
    const openExportBtn = document.getElementById("open-export-modal-btn");
    const exportCartBtn = document.getElementById("btn-editor-export-cart");
    const exportAllBtn = document.getElementById("export-all-editor-btn");
    const exportPanel = document.getElementById("export-panel");
    const statusBadge = document.getElementById("editor-album-tag-status");
    const applyBtn = document.getElementById("apply-uniform-btn");

    const _saveIcon = (typeof window.getUiIconSvg === "function")
        ? `<span class="ui-icon">${window.getUiIconSvg("save", 14)}</span>`
        : "";

    window.editorSourceMode = window.editorSourceMode || (isCollectionEditorMode ? "collection" : "temp");
    window.editorWorkMode = window.editorWorkMode || "single";

    const isTempSource = (window.editorSourceMode === "temp");
    const isColSource = (window.editorSourceMode === "collection");
    const isVideosSource = (window.editorSourceMode === "videos");
    const isCoversSource = (window.editorSourceMode === "covers");

    const isBatchMode = (window.editorWorkMode === "batch" && (isTempSource || isColSource));
    const isSingleMode = (!isBatchMode);

    // Synchronisation de compatibilité ascendante
    window.isCollectionEditorMode = isColSource;
    if (isBatchMode) {
        window.editorSubMode = "genres";
    } else {
        window.editorSubMode = window.editorSourceMode;
    }

    if (tempBtn) tempBtn.classList.toggle("active", isTempSource);
    if (colBtn) colBtn.classList.toggle("active", isColSource);
    if (videosBtn) videosBtn.classList.toggle("active", isVideosSource);
    if (coversBtn) coversBtn.classList.toggle("active", isCoversSource);

    if (workmodeGroup) {
        workmodeGroup.style.display = (isTempSource || isColSource) ? "inline-flex" : "none";
    }
    if (workmodeSingleBtn) workmodeSingleBtn.classList.toggle("active", isSingleMode);
    if (workmodeBatchBtn) workmodeBatchBtn.classList.toggle("active", isBatchMode);

    if (singleView) singleView.style.display = (isBatchMode || isCoversSource) ? "none" : "block";
    if (genreBatchView) genreBatchView.style.display = isBatchMode ? "block" : "none";
    if (coversGalleryView) coversGalleryView.style.display = isCoversSource ? "block" : "none";
    if (pickerWrap) pickerWrap.style.display = (isColSource && isSingleMode) ? "flex" : "none";
    if (videosPickerWrap) videosPickerWrap.style.display = isVideosSource ? "flex" : "none";

    if (isCoversSource) {
        if (deleteBtn) deleteBtn.style.display = "none";
        if (openExportBtn) openExportBtn.style.display = "none";
        if (exportCartBtn) exportCartBtn.style.display = "none";
        if (exportAllBtn) exportAllBtn.style.display = "none";
        if (exportPanel) exportPanel.style.display = "none";
        if (statusBadge) {
            statusBadge.className = "badge badge-warning";
            statusBadge.textContent = "Galerie Jaquettes";
        }
        updateEditorTempViewVisibility();
        return;
    }

    // Mise à jour réactive du badge de comptage des lots selon la source active
    const batchCountBadge = document.getElementById("editor-genres-count-badge");
    if (batchCountBadge && Array.isArray(window.genreBatchAlbums) && window.genreBatchAlbums.length > 0) {
        if (isTempSource) {
            batchCountBadge.textContent = window.genreBatchAlbums.filter(a => a.source === "temp").length;
        } else if (isColSource) {
            batchCountBadge.textContent = window.genreBatchAlbums.filter(a => a.source === "library" || !a.source).length;
        } else {
            batchCountBadge.textContent = window.genreBatchAlbums.length;
        }
    }

    if (isBatchMode) {
        if (deleteBtn) deleteBtn.style.display = "none";
        if (openExportBtn) openExportBtn.style.display = "none";
        if (exportCartBtn) exportCartBtn.style.display = "none";
        if (exportAllBtn) exportAllBtn.style.display = "none";
        if (exportPanel) exportPanel.style.display = "none";
        if (statusBadge) {
            statusBadge.className = "badge badge-primary";
            statusBadge.textContent = isTempSource ? "Tags par lot (Sas)" : "Tags par lot (Collection)";
        }
        updateEditorTempViewVisibility();
        return;
    }

    if (isVideosSource) {
        if (deleteBtn) {
            deleteBtn.style.display = "inline-flex";
            deleteBtn.title = "Déplacer cette vidéo vers la Corbeille Windows (sécurisé)";
        }
        if (deleteLabel) deleteLabel.textContent = "Supprimer";
        if (openExportBtn) openExportBtn.style.display = "none";
        if (exportCartBtn) exportCartBtn.style.display = "inline-flex";
        if (exportAllBtn) exportAllBtn.style.display = "none";
        if (exportPanel) exportPanel.style.display = "none";
        if (statusBadge) {
            statusBadge.className = "badge badge-info";
            statusBadge.textContent = "Vidéothèque";
        }
        if (applyBtn) {
            applyBtn.className = "btn btn-primary btn-sm";
            applyBtn.title = "Sauvegarder les modifications (titre, artiste, type clip/concert) de cette vidéo";
            applyBtn.innerHTML = `${_saveIcon}<span>Enregistrer les modifications</span>`;
        }
    } else if (isColSource) {
        if (deleteBtn) {
            deleteBtn.style.display = "inline-flex";
            deleteBtn.title = "Déplacer cet album de votre collection vers la Corbeille Windows (sécurisé)";
        }
        if (deleteLabel) deleteLabel.textContent = "Supprimer";
        if (openExportBtn) openExportBtn.style.display = "none";
        if (exportCartBtn) exportCartBtn.style.display = "inline-flex";
        if (exportAllBtn) exportAllBtn.style.display = "none";
        if (exportPanel) exportPanel.style.display = "none";
        if (statusBadge) {
            statusBadge.className = "badge badge-success";
            statusBadge.textContent = "Ma Collection";
        }
        if (applyBtn) {
            applyBtn.className = "btn btn-primary btn-sm";
            applyBtn.title = "Sauvegarder les tags directement dans votre collection musicale (Kid3)";
            applyBtn.innerHTML = `${_saveIcon}<span>Enregistrer dans la collection</span>`;
        }
    } else {
        if (deleteBtn) {
            deleteBtn.style.display = "inline-flex";
            deleteBtn.title = "Supprimer cet album du sas temporaire";
        }
        if (deleteLabel) deleteLabel.textContent = "Supprimer";
        if (openExportBtn) openExportBtn.style.display = "inline-flex";
        if (exportCartBtn) exportCartBtn.style.display = "none";
        if (exportAllBtn) exportAllBtn.style.display = "inline-flex";
        if (statusBadge) {
            statusBadge.className = "badge badge-idle";
            statusBadge.textContent = "Sas temporaire";
        }
        if (applyBtn) {
            applyBtn.className = "btn btn-secondary btn-sm";
            applyBtn.title = "Sauvegarder les tags (titres, artistes, album) sans intégrer tout de suite";
            applyBtn.innerHTML = `${_saveIcon}<span>Sauvegarder les tags</span>`;
        }
    }
    if (typeof updateEditorVideoModeUI === "function") {
        updateEditorVideoModeUI();
    }
    updateEditorInteractiveState();
    updateEditorTempViewVisibility();
}

function _isVideoFilename(name) {
    const low = (name || "").toLowerCase();
    return low.endsWith(".mp4") || low.endsWith(".mkv") || low.endsWith(".webm") || low.endsWith(".avi") || low.endsWith(".mov") || low.endsWith(".m4v");
}

function isCurrentEditorItemVideo() {
    if (window.editorSubMode === "videos") return true;
    const trs = document.querySelectorAll("#tracks-table-body tr[data-filename]");
    const hasVideoRows = trs.length > 0 && Array.from(trs).some(tr => _isVideoFilename(tr.getAttribute("data-filename")));
    const allVideoRows = trs.length > 0 && Array.from(trs).every(tr => _isVideoFilename(tr.getAttribute("data-filename")));
    if (window.currentAlbumManualType === "video" || window.currentAlbumManualType === "clip" || window.currentAlbumManualType === "spectacle") return true;
    if (window.currentAlbumManualType === "concert") {
        // Un concert peut être une vidéo (fichier direct en vidéothèque ou dossier vidéo dans le Sas)
        if (_isVideoFilename(window.currentAlbumPath) || hasVideoRows) {
            return true;
        }
    }
    if (window.currentAlbumManualType && window.currentAlbumManualType !== "video" && window.currentAlbumManualType !== "clip" && window.currentAlbumManualType !== "spectacle") {
        return allVideoRows;
    }
    if (window.currentAlbumDetectedType === "video" || window.currentAlbumDetectedType === "clip" || window.currentAlbumDetectedType === "spectacle") return true;
    if (window.currentAlbumPath && (
        window.currentAlbumPath.includes("[Vidéo]") || 
        window.currentAlbumPath.includes("[Video]") || 
        window.currentAlbumPath.includes("[Clip]")
    )) return true;
    if (hasVideoRows) return true;
    if (_isVideoFilename(window.currentAlbumPath)) {
        return true;
    }
    return false;
}
window.isCurrentEditorItemVideo = isCurrentEditorItemVideo;

function cleanVideoTitleFromArtist(title, artist) {
    if (!title) return "";
    let clean = title.replace(/^\s*\d{1,3}(?:\s*[\.\-_]\s*|\s+)/, "").trim();
    if (artist && artist.trim()) {
        const escaped = artist.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const reg = new RegExp('^' + escaped + '\\s*[\\-–—\\/:|_~]+\\s*', 'i');
        clean = clean.replace(reg, '').trim();
    }
    return clean;
}
window.cleanVideoTitleFromArtist = cleanVideoTitleFromArtist;

function updateEditorVideoModeUI() {
    const isVideo = isCurrentEditorItemVideo();
    const banner = document.getElementById("editor-video-mode-banner");
    const albumNameGroup = document.getElementById("editor-group-album-name");
    const yearGenreRow = document.getElementById("editor-year-genre-row");
    const artistLabel = document.getElementById("edit-album-artist-label");
    const artistInput = document.getElementById("edit-album-artist");
    const mbBtn = document.getElementById("musicbrainz-lookup-btn");
    const directExportBtn = document.getElementById("direct-video-export-btn");
    const openExportBtn = document.getElementById("open-export-modal-btn");
    const thTrackNum = document.getElementById("th-track-num");
    const thTrackArtist = document.getElementById("th-track-artist");
    const thTrackGenre = document.getElementById("th-track-genre");
    const thTrackTitle = document.getElementById("th-track-title");
    const editorToolbarEl = document.getElementById("editor-tracks-toolbar");
    const editorTableEl = document.getElementById("editor-tracks-table");

    const hasAlbum = Boolean(window.currentAlbumPath);

    if (isVideo && hasAlbum) {
        if (banner) banner.style.display = "flex";
        if (albumNameGroup) albumNameGroup.style.display = "none";
        if (yearGenreRow) yearGenreRow.style.display = "none";
        if (editorToolbarEl) editorToolbarEl.style.display = "none";
        if (editorTableEl) editorTableEl.classList.remove("show-multidisc-col");
        if (artistLabel) artistLabel.textContent = "Artiste (Dossier de destination) :";
        if (artistInput) artistInput.placeholder = "Ex: Nom de l'artiste ou chaîne...";
        if (mbBtn) mbBtn.style.display = "none";
        const mbMagicBtn = document.getElementById("musicbrainz-magic-tag-btn");
        if (mbMagicBtn) mbMagicBtn.style.display = "none";

        if (directExportBtn) {
            directExportBtn.style.display = (window.editorSourceMode === "temp") ? "inline-flex" : "none";
        }
        if (openExportBtn) {
            openExportBtn.style.display = "none";
        }

        // En mode vidéo, masquer N° Piste, Artiste et Genre du tableau
        // (L'artiste est unique et défini dans le champ principal en haut)
        if (thTrackNum) thTrackNum.style.display = "none";
        if (thTrackArtist) thTrackArtist.style.display = "none";
        if (thTrackGenre) thTrackGenre.style.display = "none";
        if (thTrackTitle) thTrackTitle.textContent = "Titre / Nom de fichier";

        const currentArtistVal = (artistInput ? artistInput.value : "").trim();

        // Ajuster les cellules des pistes déjà affichées dans tbody
        // Colonnes (7 td) : [0]=Disque, [1]=N°, [2]=Titre (visible), [3]=Artiste, [4]=Genre, [5]=Fichier, [6]=Actions
        document.querySelectorAll("#tracks-table-body tr").forEach(tr => {
            const cells = tr.children;
            if (cells.length >= 7) {
                cells[0].style.display = "none"; // Disque (multi-disques)
                cells[1].style.display = "none"; // N° Piste
                cells[2].style.display = "";     // Titre / Nom de fichier (toujours visible)
                cells[3].style.display = "none"; // Artiste de piste (masqué pour éviter la double saisie)
                cells[4].style.display = "none"; // Genre
            }
            const trackArtistInput = tr.querySelector(".track-artist-input");
            if (trackArtistInput) {
                if (currentArtistVal) {
                    trackArtistInput.value = currentArtistVal;
                } else if (trackArtistInput.value && artistInput) {
                    artistInput.value = trackArtistInput.value;
                }
            }
            const titleInput = tr.querySelector(".track-title-input");
            if (titleInput) {
                titleInput.placeholder = "Titre de la vidéo (nom du fichier)";
                let effArt = currentArtistVal || (artistInput ? artistInput.value.trim() : "");
                let clean = cleanVideoTitleFromArtist(titleInput.value, effArt);
                if (clean && clean !== titleInput.value) {
                    titleInput.value = clean;
                }
            }
            const btnPlay = tr.querySelector(".btn-editor-track-add-playlist");
            if (btnPlay) {
                btnPlay.style.display = "none";
            }
        });
    } else {
        if (banner) banner.style.display = "none";
        if (albumNameGroup) albumNameGroup.style.display = "";
        if (yearGenreRow) yearGenreRow.style.display = "";
        if (editorToolbarEl) editorToolbarEl.style.display = "flex";
        if (artistLabel) artistLabel.textContent = "Artiste de l'Album :";
        if (artistInput) artistInput.placeholder = "Ex: Depeche Mode, Daft Punk...";
        if (mbBtn) mbBtn.style.display = "none";
        const mbMagicBtn = document.getElementById("musicbrainz-magic-tag-btn");
        if (mbMagicBtn) mbMagicBtn.style.display = (hasAlbum && !currentAlbumIsConcert) ? "inline-flex" : "none";

        if (directExportBtn) {
            directExportBtn.style.display = "none";
        }
        if (openExportBtn) {
            openExportBtn.style.display = (window.isCollectionEditorMode || !hasAlbum) ? "none" : "inline-flex";
        }

        if (thTrackNum) thTrackNum.style.display = "";
        if (thTrackArtist) thTrackArtist.style.display = "";
        if (thTrackGenre) thTrackGenre.style.display = "";
        if (thTrackTitle) thTrackTitle.textContent = "Titre";

        // Restaurer les cellules des pistes
        document.querySelectorAll("#tracks-table-body tr").forEach(tr => {
            const cells = tr.children;
            if (cells.length >= 7) {
                cells[0].style.display = ""; // Disque (contrôlé par CSS .show-multidisc-col)
                cells[1].style.display = ""; // N° Piste
                cells[2].style.display = ""; // Titre
                cells[3].style.display = ""; // Artiste
                cells[4].style.display = ""; // Genre
            }
            const titleInput = tr.querySelector(".track-title-input");
            if (titleInput) {
                titleInput.placeholder = "Titre de la piste";
            }
            const btnPlay = tr.querySelector(".btn-editor-track-add-playlist");
            if (btnPlay) {
                btnPlay.style.display = (window.editorSourceMode === "temp" || window.currentAlbumIsConcert) ? "none" : "";
            }
            const btnTrackExp = tr.querySelector(".btn-editor-track-export");
            if (btnTrackExp) {
                btnTrackExp.style.display = (window.editorSourceMode === "temp") ? "none" : "";
            }
        });
    }
}
window.updateEditorVideoModeUI = updateEditorVideoModeUI;

// Libération immédiate des verrous de lecture audio/vidéo Chromium avant export ou suppression
function releaseMediaHandlesForPath(targetPath) {
    if (!targetPath) return;
    if (window.AudioGapless && typeof window.AudioGapless.cancel === "function") {
        const pre = window.AudioGapless.preloaded;
        if (!pre || !pre.trackPath || isPathEqualOrDescendant(pre.trackPath, targetPath)) {
            window.AudioGapless.cancel("release_media_handles");
        }
    }
    if (window.AudioPlayer && typeof window.AudioPlayer.releaseAlbumHandle === "function") {
        window.AudioPlayer.releaseAlbumHandle(targetPath);
    }
    releasePreviewMediaElementsOnly(targetPath);
}

function releasePreviewMediaElementsOnly(targetPath) {
    if (!targetPath) return;
    const normTarget = String(targetPath).replace(/\\/g, "/").toLowerCase();
    const vp = document.getElementById("video-player");
    if (vp && vp.src && decodeURIComponent(vp.src).replace(/\\/g, "/").toLowerCase().includes(normTarget)) {
        vp.pause();
        vp.removeAttribute("src");
        vp.load();
    }
    const recPlayer = document.getElementById("reconstitute-audio-player");
    if (recPlayer && recPlayer.src && decodeURIComponent(recPlayer.src).replace(/\\/g, "/").toLowerCase().includes(normTarget)) {
        recPlayer.pause();
        recPlayer.removeAttribute("src");
        recPlayer.load();
    }
}

// Éditeur & Kid3 & Export

// ═══════════════════════════════════════════════════════════════════
// Navigation multi-albums dans l'éditeur
// ═══════════════════════════════════════════════════════════════════

async function refreshAlbumNavList() {
    try {
        const data = typeof window.fetchTempAlbumsDedup === "function"
            ? await window.fetchTempAlbumsDedup()
            : await (await fetch("/api/albums")).json();
        const allTemp = (data && data.temp_albums) ? data.temp_albums : [];
        tempAlbumsList = allTemp.filter(a => a.track_count > 0);
        window.tempAlbumsList = tempAlbumsList;
        if (typeof updateTempTabBadge === "function") {
            updateTempTabBadge(allTemp.length);
        }
    } catch (e) {
        console.warn("refreshAlbumNavList:", e);
    }
    updateAlbumNavUI();
    updateEditorInteractiveState();
}

function updateAlbumNavUI() {
    // Synchroniser currentAlbumIndex et la surbrillance active dans le ruban visuel temporaire
    if (currentAlbumPath && Array.isArray(tempAlbumsList)) {
        const idx = tempAlbumsList.findIndex(a => isPathEqualOrDescendant(currentAlbumPath, a.path));
        if (idx >= 0) {
            currentAlbumIndex = idx;
        }
    }
    const tempGrid = document.getElementById("temp-albums-grid");
    if (tempGrid) {
        tempGrid.querySelectorAll(".temp-ribbon-card").forEach((card) => {
            const p = card.getAttribute("data-path") || card.dataset.path;
            const active = Boolean(currentAlbumPath && p && isPathEqualOrDescendant(currentAlbumPath, p));
            card.classList.toggle("is-active", active);
            if (active && typeof card.scrollIntoView === "function") {
                try {
                    card.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
                } catch (_) {}
            }
        });
    }
}

function captureCurrentEditorDraft() {
    if (!currentAlbumPath) return null;
    const nameInput = document.getElementById("edit-album-name");
    const artistInput = document.getElementById("edit-album-artist");
    const yearInput = document.getElementById("edit-album-year");
    const genreInput = document.getElementById("edit-album-genre");

    const tracks = [];
    const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
    rows.forEach((row, idx) => {
        const filename = row.getAttribute("data-filename");
        const trackNum = row.getAttribute("data-track-num") || (idx + 1);
        const titleInput = row.querySelector(".track-title-input");
        const trackArtistInput = row.querySelector(".track-artist-input");
        const trackGenreInput = row.querySelector(".track-genre-input");
        if (filename) {
            tracks.push({
                filename: filename,
                track_number: trackNum,
                title: titleInput ? titleInput.value : "",
                artist: trackArtistInput ? trackArtistInput.value : "",
                genre: trackGenreInput ? trackGenreInput.value : ""
            });
        }
    });

    return {
        album_name: nameInput ? nameInput.value : "",
        album_artist: artistInput ? artistInput.value : "",
        year: yearInput ? yearInput.value : "",
        genre: genreInput ? genreInput.value : "",
        is_playlist: !!currentAlbumIsPlaylist,
        is_concert: !!currentAlbumIsConcert,
        manual_type: currentAlbumManualType || null,
        tracks: tracks,
        updated_at: Date.now()
    };
}

let _editorDraftSaveTimer = null;
function cancelPendingEditorDraftSave() {
    if (_editorDraftSaveTimer) {
        clearTimeout(_editorDraftSaveTimer);
        _editorDraftSaveTimer = null;
    }
}

function saveCurrentEditorDraft() {
    if (!currentAlbumPath) return;
    const draft = captureCurrentEditorDraft();
    if (!draft) return;

    editorDraftsByAlbum[currentAlbumPath] = draft;
    editorDirtyState[currentAlbumPath] = true;

    try {
        localStorage.setItem("ytm_editor_draft_" + currentAlbumPath, JSON.stringify(draft));
    } catch (e) {
        console.warn("Erreur localStorage saveCurrentEditorDraft:", e);
    }

    const targetDraftPath = currentAlbumPath;
    cancelPendingEditorDraftSave();
    _editorDraftSaveTimer = setTimeout(() => {
        _editorDraftSaveTimer = null;
        if (!currentAlbumPath || currentAlbumPath !== targetDraftPath || !editorDirtyState[targetDraftPath]) return;
        fetch("/api/album/save-draft", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                album_dir: targetDraftPath,
                draft: draft
            })
        }).catch(err => console.warn("Erreur sauvegarde draft backend:", err));
    }, 350);
}

function clearCurrentEditorDraft(albumPath) {
    if (!albumPath) return;
    cancelPendingEditorDraftSave();
    const normTarget = String(albumPath).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
    Object.keys(editorDraftsByAlbum).forEach((k) => {
        if (k === albumPath || String(k).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "") === normTarget) {
            delete editorDraftsByAlbum[k];
        }
    });
    Object.keys(editorDirtyState).forEach((k) => {
        if (k === albumPath || String(k).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "") === normTarget) {
            delete editorDirtyState[k];
        }
    });

    try {
        localStorage.removeItem("ytm_editor_draft_" + albumPath);
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const lk = localStorage.key(i);
            if (lk && lk.startsWith("ytm_editor_draft_")) {
                const lp = lk.slice("ytm_editor_draft_".length).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
                if (lp === normTarget) {
                    localStorage.removeItem(lk);
                }
            }
        }
    } catch (e) {}

    fetch("/api/album/clear-draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ album_dir: albumPath })
    }).catch(err => console.warn("Erreur suppression draft backend:", err));
}

function captureNormalizedEditorSnapshot() {
    if (!currentAlbumPath) return null;
    const nameInput = document.getElementById("edit-album-name");
    const artistInput = document.getElementById("edit-album-artist");
    const yearInput = document.getElementById("edit-album-year");
    const genreInput = document.getElementById("edit-album-genre");
    const mdToggle = document.getElementById("editor-multidisc-toggle");

    const tracks = [];
    const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
    rows.forEach((row, idx) => {
        const filename = row.getAttribute("data-filename") || "";
        const numInput = row.querySelector(".editor-trk-num-input");
        const discInput = row.querySelector(".editor-trk-disc-input");
        const titleInput = row.querySelector(".track-title-input");
        const trackArtistInput = row.querySelector(".track-artist-input");
        const trackGenreInput = row.querySelector(".track-genre-input");
        if (filename) {
            const rawNum = numInput ? numInput.value : (row.getAttribute("data-track-num") || String(idx + 1));
            const rawDisc = discInput ? discInput.value : (row.getAttribute("data-disc-num") || "1");
            tracks.push({
                filename: String(filename),
                track_number: String(rawNum).trim(),
                disc_number: String(rawDisc).trim() || "1",
                title: titleInput ? titleInput.value.trim() : "",
                artist: trackArtistInput ? trackArtistInput.value.trim() : "",
                genre: trackGenreInput ? trackGenreInput.value.trim() : ""
            });
        }
    });

    return {
        album_name: nameInput ? nameInput.value.trim() : "",
        album_artist: artistInput ? artistInput.value.trim() : "",
        year: yearInput ? yearInput.value.trim() : "",
        genre: genreInput ? genreInput.value.trim() : "",
        is_playlist: !!currentAlbumIsPlaylist,
        is_concert: !!currentAlbumIsConcert,
        manual_type: currentAlbumManualType || null,
        multi_disc: Boolean(mdToggle && mdToggle.checked),
        tracks: tracks
    };
}

window.editorBaselineSnapshots = window.editorBaselineSnapshots || {};

function setEditorBaselineSnapshot(albumPath = currentAlbumPath) {
    if (!albumPath) return;
    const snap = captureNormalizedEditorSnapshot();
    if (snap) {
        window.editorBaselineSnapshots[albumPath] = JSON.stringify(snap);
    }
}

function clearEditorBaselineSnapshot(albumPath = currentAlbumPath) {
    if (!albumPath || !window.editorBaselineSnapshots) return;
    delete window.editorBaselineSnapshots[albumPath];
}

function hasUnsavedEditorChanges(albumPath = currentAlbumPath) {
    if (!albumPath) return false;
    const baseline = window.editorBaselineSnapshots && window.editorBaselineSnapshots[albumPath];
    if (baseline) {
        const cur = captureNormalizedEditorSnapshot();
        if (cur) {
            return JSON.stringify(cur) !== baseline;
        }
    }
    return Boolean(editorDirtyState && editorDirtyState[albumPath]);
}

function updateEditorDirtyUI(isDirty) {
    const indicator = document.getElementById("editor-dirty-indicator");
    const resetBtn = document.getElementById("editor-reset-draft-btn");
    if (indicator) indicator.style.display = isDirty ? "inline-flex" : "none";
    if (resetBtn) resetBtn.style.display = isDirty ? "inline-flex" : "none";
}

function markEditorDirty() {
    if (!currentAlbumPath) return;
    const baseline = window.editorBaselineSnapshots && window.editorBaselineSnapshots[currentAlbumPath];
    if (baseline) {
        const cur = captureNormalizedEditorSnapshot();
        if (cur && JSON.stringify(cur) === baseline) {
            clearCurrentEditorDraft(currentAlbumPath);
            clearEditorDirty();
            return;
        }
    }
    window._lastRetaggedAlbumPath = null;
    editorDirtyState[currentAlbumPath] = true;
    updateEditorDirtyUI(true);
    saveCurrentEditorDraft();
}

function clearEditorDirty() {
    if (!currentAlbumPath) return;
    editorDirtyState[currentAlbumPath] = false;
    updateEditorDirtyUI(false);
}

async function navPrevAlbum() {
    if (currentAlbumIndex <= 0 || tempAlbumsList.length === 0) return;
    if (currentAlbumPath && editorDirtyState[currentAlbumPath]) {
        saveCurrentEditorDraft();
    }
    currentAlbumIndex--;
    await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path);
}

async function navNextAlbum() {
    if (currentAlbumIndex >= tempAlbumsList.length - 1) return;
    if (currentAlbumPath && editorDirtyState[currentAlbumPath]) {
        saveCurrentEditorDraft();
    }
    currentAlbumIndex++;
    await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path);
}

// ===================================================================
// Sanctuarisation de l'Éditeur & Gestion de la Collection
// ===================================================================

function isPathEqualOrDescendant(activePath, targetPath) {
    if (!activePath || !targetPath) return false;
    const normActive = String(activePath).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
    const normTarget = String(targetPath).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "");
    return normActive === normTarget || normActive.startsWith(normTarget + "/");
}

function resetEditorState(customTitle = "Sélectionnez un album", customPath = "Aucun dossier chargé") {
    if (currentAlbumPath) {
        clearEditorBaselineSnapshot(currentAlbumPath);
        delete editorDirtyState[currentAlbumPath];
        clearCurrentEditorDraft(currentAlbumPath);
    }
    currentAlbumPath = null;
    currentAlbumIsPlaylist = false;
    currentAlbumIsConcert = false;
    currentAlbumManualType = null;
    currentAlbumDetectedType = "album";
    updateEditorTypeToggleUI("album", false);
    updateEditorBadgePreview("album", false);
    const wb = document.getElementById("editor-warning-banner");
    if (wb) wb.style.display = "none";
    const titleEl = document.getElementById("editor-album-title");
    if (titleEl) titleEl.textContent = customTitle;
    const pathEl = document.getElementById("editor-album-path");
    if (pathEl) pathEl.textContent = customPath;
    const nameEl = document.getElementById("edit-album-name");
    if (nameEl) {
        nameEl.value = "";
        delete nameEl.dataset.originalAlbumName;
    }
    const artEl = document.getElementById("edit-album-artist");
    if (artEl) artEl.value = "";
    const yrEl = document.getElementById("edit-album-year");
    if (yrEl) yrEl.value = "";
    const genEl = document.getElementById("edit-album-genre");
    if (genEl) genEl.value = "";
    const covEl = document.getElementById("editor-cover");
    if (covEl) covEl.src = "/static/placeholder-cover.png";
    const tbody = document.getElementById("tracks-table-body");
    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell"><div class="table-empty-state"><svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg><span>Aucune piste chargée.</span></div></td></tr>`;
    }
    const artBadge = document.getElementById("artist-collection-match-badge");
    if (artBadge) artBadge.style.display = "none";
    const albBadge = document.getElementById("album-collection-match-badge");
    if (albBadge) albBadge.style.display = "none";
    clearEditorDirty();
    updateAlbumNavUI();
    updateEditorInteractiveState();
    updateEditorTempViewVisibility();
    if (typeof updateEditorVideoModeUI === "function") {
        updateEditorVideoModeUI();
    }
}

function updateEditorInteractiveState() {
    const hasAlbum = Boolean(currentAlbumPath);
    const tempCount = (typeof tempAlbumsList !== "undefined" && Array.isArray(tempAlbumsList)) ? tempAlbumsList.length : 0;

    // 1. Verrouillage / Déverrouillage des 4 champs de saisie de métadonnées
    const inputsConfig = [
        { id: "edit-album-name", placeholderActive: "Ex: Violator, Discovery...", placeholderDisabled: "Aucun album chargé (Saisie désactivée)" },
        { id: "edit-album-artist", placeholderActive: "Ex: Depeche Mode, Daft Punk...", placeholderDisabled: "Aucun album chargé (Saisie désactivée)" },
        { id: "edit-album-year", placeholderActive: "Ex: 2024", placeholderDisabled: "----" },
        { id: "edit-album-genre", placeholderActive: "Ex: Variété française, Pop, Rock...", placeholderDisabled: "Aucun album chargé (Saisie désactivée)" }
    ];

    inputsConfig.forEach(({ id, placeholderActive, placeholderDisabled }) => {
        const el = document.getElementById(id);
        if (el) {
            el.disabled = !hasAlbum;
            el.placeholder = hasAlbum ? placeholderActive : placeholderDisabled;
            if (!hasAlbum) {
                el.value = "";
                el.classList.add("input-disabled-state");
            } else {
                el.classList.remove("input-disabled-state");
            }
        }
    });

    // 2. Verrouillage / Déverrouillage des boutons d'actions unitaires
    const albumActionBtnIds = [
        "apply-uniform-btn",            // Sauvegarder les tags
        "open-export-modal-btn",        // Intégrer dans Ma Collection
        "direct-video-export-btn",      // Ranger dans la Vidéothèque
        "btn-search-cover-ytm",         // Changer jaquette
        "editor-play-album-btn",        // Écouter l'album
        "musicbrainz-magic-tag-btn",    // Tags MusicBrainz
        "musicbrainz-lookup-btn",       // feat. MusicBrainz
        "editor-detect-year-btn",       // Années officielles
        "open-folder-btn",              // Ouvrir Dossier
        "delete-current-album-btn",     // Supprimer (Temp / Collection)
        "detect-genre-btn",             // Détecter genre
        "apply-genre-to-all-btn",       // Appliquer genre à tous
        "editor-type-selector-btn",     // Sélecteur compact Type : Auto
        "toggle-type-auto-btn",         // Type Auto
        "toggle-type-album-btn",        // Type Studio
        "toggle-type-single-btn",       // Type Single
        "toggle-type-rip-btn",          // Type Rip Audio
        "toggle-type-playlist-btn",     // Type Playlist
        "toggle-type-concert-btn",      // Type Concert & Live
        "toggle-type-spectacle-btn",    // Type Spectacle
        "toggle-type-video-btn"         // Type Clip Vidéo
    ];

    albumActionBtnIds.forEach(id => {
        const btn = document.getElementById(id);
        if (btn) {
            btn.disabled = !hasAlbum;
            if (!hasAlbum) {
                btn.classList.add("btn-disabled-state");
            } else {
                btn.classList.remove("btn-disabled-state");
            }
        }
    });

    // 3. Gestion du bouton "Tout intégrer (N)" dans le ruban Sas
    const exportAllBtn = document.getElementById("export-all-editor-btn");
    const exportAllLabel = document.getElementById("export-all-editor-label");
    if (exportAllBtn) {
        if (isCollectionEditorMode) {
            exportAllBtn.style.display = "none";
        } else {
            exportAllBtn.style.display = "inline-flex";
            const canExport = tempCount > 0;
            exportAllBtn.disabled = !canExport;
            if (canExport) {
                exportAllBtn.classList.remove("btn-disabled-state");
                exportAllBtn.title = `Intégrer les ${tempCount} album(s) du sas temporaire dans Ma Collection`;
                if (exportAllLabel) exportAllLabel.textContent = `Tout intégrer (${tempCount})`;
            } else {
                exportAllBtn.classList.add("btn-disabled-state");
                exportAllBtn.title = "Sas temporaire vide (aucun album à intégrer)";
                if (exportAllLabel) exportAllLabel.textContent = "Tout intégrer";
            }
        }
    }

    const clearTempBtn = document.getElementById("clear-temp-btn");
    if (clearTempBtn) {
        clearTempBtn.disabled = tempCount === 0;
        clearTempBtn.classList.toggle("btn-disabled-state", tempCount === 0);
    }

    // 4. Masquer le panneau d'export et les indicateurs si aucun album
    if (!hasAlbum) {
        const exportPanel = document.getElementById("export-panel");
        if (exportPanel) exportPanel.style.display = "none";
        const dirtyIndicator = document.getElementById("editor-dirty-indicator");
        if (dirtyIndicator) dirtyIndicator.style.display = "none";
        const resetDraftBtn = document.getElementById("editor-reset-draft-btn");
        if (resetDraftBtn) resetDraftBtn.style.display = "none";
        const artBadge = document.getElementById("artist-collection-match-badge");
        if (artBadge) artBadge.style.display = "none";
        const albBadge = document.getElementById("album-collection-match-badge");
        if (albBadge) albBadge.style.display = "none";
    }
}

async function verifyAndValidateEditorActiveAlbum() {
    if (!currentAlbumPath) return;
    try {
        const res = await fetch(`/api/album/info?path=${encodeURIComponent(currentAlbumPath)}`);
        if (!res.ok) {
            console.warn("Éditeur : Le dossier actif n'existe plus sur le disque, réinitialisation automatique :", currentAlbumPath);
            resetEditorState();
            await refreshAlbumNavList();
            if (tempAlbumsList && tempAlbumsList.length > 0) {
                currentAlbumIndex = 0;
                await loadAlbumInEditor(tempAlbumsList[0].path);
            }
        }
    } catch (e) {
        console.warn("Erreur vérification dossier actif éditeur:", e);
    }
}

// ===================================================================
// Autocomplétion Intelligente des Tags depuis la Collection Musicale
// ===================================================================

// cachedTagSuggestions on window
let isFetchingTagSuggestions = false;

async function ensureLibraryTagSuggestions(force = false) {
    if (cachedTagSuggestions && !force) return cachedTagSuggestions;
    if (isFetchingTagSuggestions) return null;
    isFetchingTagSuggestions = true;
    try {
        const res = await fetch("/api/library/tag-suggestions");
        if (res.ok) {
            cachedTagSuggestions = await res.json();
            populateTagSuggestionsDatalists();
        }
    } catch (err) {
        console.warn("Erreur chargement suggestions tags:", err);
    } finally {
        isFetchingTagSuggestions = false;
    }
    return cachedTagSuggestions;
}

function populateTagSuggestionsDatalists() {
    if (!cachedTagSuggestions) return;

    const artistDatalist = document.getElementById("editor-artists-datalist");
    if (artistDatalist && cachedTagSuggestions.artists) {
        artistDatalist.innerHTML = cachedTagSuggestions.artists
            .map(art => `<option value="${escapeHtml(art)}">`)
            .join("");
    }

    const yearsDatalist = document.getElementById("editor-years-datalist");
    if (yearsDatalist && cachedTagSuggestions.years) {
        yearsDatalist.innerHTML = cachedTagSuggestions.years
            .map(yr => `<option value="${escapeHtml(yr)}">`)
            .join("");
    }

    const genresDatalist = document.getElementById("genres-datalist");
    if (genresDatalist && cachedTagSuggestions.genres) {
        const existingOptions = new Set(Array.from(genresDatalist.querySelectorAll("option")).map(o => o.value.trim().toLowerCase()));
        cachedTagSuggestions.genres.forEach(g => {
            if (!existingOptions.has(g.trim().toLowerCase())) {
                const opt = document.createElement("option");
                opt.value = g;
                genresDatalist.appendChild(opt);
                existingOptions.add(g.trim().toLowerCase());
            }
        });
    }

    updateEditorAlbumsDatalist();
    updateCollectionMatchBadges();
}

function updateEditorAlbumsDatalist(artistName = null) {
    if (!cachedTagSuggestions) return;
    const albumDatalist = document.getElementById("editor-albums-datalist");
    if (!albumDatalist) return;

    const artInput = document.getElementById("edit-album-artist");
    const currentArtist = (artistName !== null ? artistName : (artInput ? artInput.value : "")).trim();

    let albumsToShow = [];
    if (currentArtist && cachedTagSuggestions.artist_albums) {
        const artLower = currentArtist.toLowerCase();
        const matchingKey = Object.keys(cachedTagSuggestions.artist_albums).find(k => k.toLowerCase() === artLower);
        if (matchingKey && cachedTagSuggestions.artist_albums[matchingKey]?.length > 0) {
            albumsToShow = cachedTagSuggestions.artist_albums[matchingKey];
        }
    }

    if (albumsToShow.length === 0 && cachedTagSuggestions.albums) {
        albumsToShow = cachedTagSuggestions.albums;
    }

    albumDatalist.innerHTML = albumsToShow
        .map(alb => `<option value="${escapeHtml(alb)}">`)
        .join("");
}

function updateCollectionMatchBadges() {
    const artInput = document.getElementById("edit-album-artist");
    const albInput = document.getElementById("edit-album-name");
    const artBadge = document.getElementById("artist-collection-match-badge");
    const albBadge = document.getElementById("album-collection-match-badge");

    const artistVal = (artInput?.value || "").trim();
    const albumVal = (albInput?.value || "").trim();

    if (artBadge) {
        if (!artistVal || !cachedTagSuggestions) {
            artBadge.style.display = "none";
        } else {
            const exactArt = (cachedTagSuggestions.artists || []).find(a => a.toLowerCase() === artistVal.toLowerCase());
            if (exactArt) {
                artBadge.className = "badge badge-sm badge-collection-match";
                if (exactArt === artistVal) {
                    artBadge.textContent = "✓ Dans la collection";
                    artBadge.title = "Cet artiste existe déjà dans votre bibliothèque musicale.";
                } else {
                    artBadge.textContent = `✓ Suggéré : ${exactArt}`;
                    artBadge.title = `Cliquer pour adopter la casse officielle : ${exactArt}`;
                }
                artBadge.style.display = "inline-flex";
            } else {
                artBadge.className = "badge badge-sm badge-collection-new";
                artBadge.textContent = "+ Nouvel artiste";
                artBadge.title = "Cet artiste n'est pas encore répertorié dans votre collection.";
                artBadge.style.display = "inline-flex";
            }
        }
    }

    if (albBadge) {
        if (!albumVal || !cachedTagSuggestions) {
            albBadge.style.display = "none";
        } else {
            let isKnown = false;
            if (artistVal && cachedTagSuggestions.artist_albums) {
                const artLower = artistVal.toLowerCase();
                const matchingKey = Object.keys(cachedTagSuggestions.artist_albums).find(k => k.toLowerCase() === artLower);
                if (matchingKey) {
                    isKnown = (cachedTagSuggestions.artist_albums[matchingKey] || []).some(a => a.toLowerCase() === albumVal.toLowerCase());
                }
            }
            if (!isKnown && cachedTagSuggestions.albums) {
                isKnown = (cachedTagSuggestions.albums || []).some(a => a.toLowerCase() === albumVal.toLowerCase());
            }

            if (isKnown) {
                albBadge.className = "badge badge-sm badge-collection-match";
                albBadge.textContent = "✓ Album connu";
                albBadge.title = "Cet album est déjà répertorié dans votre collection.";
                albBadge.style.display = "inline-flex";
            } else {
                albBadge.className = "badge badge-sm badge-collection-new";
                albBadge.textContent = "+ Nouvel album";
                albBadge.title = "Cet album sera créé comme nouvel album dans votre collection.";
                albBadge.style.display = "inline-flex";
            }
        }
    }
}

function propagateEditorGlobalGenreToTracks(newGenre) {
    const genEl = document.getElementById("edit-album-genre");
    const prevGlobal = genEl ? (genEl.dataset.prevGlobalGenre || "") : "";
    const prevLow = prevGlobal.trim().toLowerCase();
    const cleanNext = String(newGenre || "");
    document.querySelectorAll("#tracks-table-body .track-genre-input").forEach((inp) => {
        const curLow = (inp.value || "").trim().toLowerCase();
        if (inp.dataset.customGenre !== "1" || !curLow || (prevLow && curLow === prevLow)) {
            inp.value = cleanNext;
            inp.dataset.customGenre = "0";
        }
    });
    if (genEl) {
        genEl.dataset.prevGlobalGenre = cleanNext.trim();
    }
}

function propagateEditorGlobalArtistToTracks(newArtist) {
    const artEl = document.getElementById("edit-album-artist");
    const prevArt = artEl ? (artEl.dataset.prevAlbumArtist || "").trim() : "";
    const prevLow = prevArt.toLowerCase();
    const cleanNext = String(newArtist || "");
    if (prevLow !== "various artists") {
        document.querySelectorAll("#tracks-table-body .track-artist-input").forEach((inp) => {
            const curVal = (inp.value || "").trim();
            const curLow = curVal.toLowerCase();
            if (
                inp.dataset.customArtist !== "1" &&
                (!curLow || curLow === "artiste inconnu" || curLow === "unknown artist" || (prevLow && curLow === prevLow))
            ) {
                inp.value = cleanNext;
                inp.dataset.customArtist = "0";
            }
        });
    }
    if (artEl) {
        artEl.dataset.prevAlbumArtist = cleanNext.trim();
    }
}

function setupEditorDirtyTracking() {
    // Champs album globaux
    ["edit-album-name", "edit-album-artist", "edit-album-year", "edit-album-genre"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener("input", markEditorDirty);
    });

    const genInput = document.getElementById("edit-album-genre");
    if (genInput) {
        const syncGlobalGenre = () => {
            propagateEditorGlobalGenreToTracks(genInput.value);
        };
        genInput.addEventListener("input", syncGlobalGenre);
        genInput.addEventListener("change", syncGlobalGenre);
    }

    const artInput = document.getElementById("edit-album-artist");
    if (artInput) {
        artInput.addEventListener("input", () => {
            updateEditorAlbumsDatalist(artInput.value);
            updateCollectionMatchBadges();
            if (isCurrentEditorItemVideo()) {
                const newArt = artInput.value.trim();
                document.querySelectorAll("#tracks-table-body tr").forEach(tr => {
                    const trackArtistInput = tr.querySelector(".track-artist-input");
                    if (trackArtistInput) trackArtistInput.value = artInput.value;
                    const titleInput = tr.querySelector(".track-title-input");
                    if (titleInput && newArt) {
                        let clean = cleanVideoTitleFromArtist(titleInput.value, newArt);
                        if (clean && clean !== titleInput.value) {
                            titleInput.value = clean;
                        }
                    }
                });
            } else {
                propagateEditorGlobalArtistToTracks(artInput.value);
            }
        });
        artInput.addEventListener("blur", () => {
            if (cachedTagSuggestions && cachedTagSuggestions.artists) {
                const trimmed = artInput.value.trim();
                const exact = cachedTagSuggestions.artists.find(a => a.toLowerCase() === trimmed.toLowerCase());
                if (exact && exact !== trimmed) {
                    artInput.value = exact;
                    if (!isCurrentEditorItemVideo()) {
                        propagateEditorGlobalArtistToTracks(exact);
                    }
                    markEditorDirty();
                }
            }
            updateEditorAlbumsDatalist(artInput.value);
            updateCollectionMatchBadges();
            if (isCurrentEditorItemVideo()) {
                const newArt = artInput.value.trim();
                document.querySelectorAll("#tracks-table-body tr").forEach(tr => {
                    const trackArtistInput = tr.querySelector(".track-artist-input");
                    if (trackArtistInput) trackArtistInput.value = artInput.value;
                    const titleInput = tr.querySelector(".track-title-input");
                    if (titleInput && newArt) {
                        let clean = cleanVideoTitleFromArtist(titleInput.value, newArt);
                        if (clean && clean !== titleInput.value) {
                            titleInput.value = clean;
                        }
                    }
                });
            } else {
                propagateEditorGlobalArtistToTracks(artInput.value);
            }
        });
    }

    const albInput = document.getElementById("edit-album-name");
    if (albInput) {
        albInput.addEventListener("input", () => {
            const titleHeader = document.getElementById("editor-album-title");
            if (titleHeader && currentAlbumPath) {
                const trimmedAlb = albInput.value.trim();
                titleHeader.textContent = trimmedAlb || (currentAlbumIsPlaylist ? "Playlist sans nom" : (currentAlbumIsConcert ? "Concert sans nom" : "Album sans nom"));
            }
            updateCollectionMatchBadges();
        });
        albInput.addEventListener("change", () => {
            if (cachedTagSuggestions && cachedTagSuggestions.album_details) {
                const artistVal = (document.getElementById("edit-album-artist")?.value || "").trim();
                const albumVal = albInput.value.trim();
                const detailKey = `${artistVal} - ${albumVal}`.toLowerCase();
                const detail = cachedTagSuggestions.album_details[detailKey];
                if (detail) {
                    const yrInput = document.getElementById("edit-album-year");
                    const genEl = document.getElementById("edit-album-genre");
                    if (yrInput && !yrInput.value.trim() && detail.year) {
                        yrInput.value = detail.year;
                        markEditorDirty();
                    }
                    if (genEl && !genEl.value.trim() && detail.genre) {
                        genEl.value = detail.genre;
                        propagateEditorGlobalGenreToTracks(detail.genre);
                        markEditorDirty();
                    }
                }
            }
            updateCollectionMatchBadges();
        });
    }

    const artBadge = document.getElementById("artist-collection-match-badge");
    if (artBadge) {
        artBadge.style.cursor = "pointer";
        artBadge.addEventListener("click", () => {
            if (cachedTagSuggestions && cachedTagSuggestions.artists && artInput) {
                const trimmed = artInput.value.trim();
                const exact = cachedTagSuggestions.artists.find(a => a.toLowerCase() === trimmed.toLowerCase());
                if (exact && exact !== trimmed) {
                    artInput.value = exact;
                    if (!isCurrentEditorItemVideo()) {
                        propagateEditorGlobalArtistToTracks(exact);
                    }
                    markEditorDirty();
                    updateEditorAlbumsDatalist(exact);
                    updateCollectionMatchBadges();
                }
            }
        });
    }

    // Champs pistes (délégation sur le tbody)
    const tbody = document.getElementById("tracks-table-body");
    if (tbody) {
        tbody.addEventListener("input", (e) => {
            if (e.target.matches(".track-genre-input")) {
                const globalGen = (document.getElementById("edit-album-genre")?.value || "").trim();
                e.target.dataset.customGenre = (e.target.value.trim().toLowerCase() !== globalGen.toLowerCase()) ? "1" : "0";
                markEditorDirty();
            } else if (e.target.matches(".track-artist-input")) {
                const globalArt = (document.getElementById("edit-album-artist")?.value || "").trim();
                e.target.dataset.customArtist = (e.target.value.trim().toLowerCase() !== globalArt.toLowerCase()) ? "1" : "0";
                markEditorDirty();
            } else if (e.target.matches(".track-title-input")) {
                markEditorDirty();
            }
        });
    }

    // Bouton de réinitialisation / abandon du brouillon
    const resetDraftBtn = document.getElementById("editor-reset-draft-btn");
    if (resetDraftBtn) {
        resetDraftBtn.addEventListener("click", async () => {
            if (!currentAlbumPath) return;
            const confirmed = await showModalConfirm(
                "Rétablir les tags d'origine",
                "Voulez-vous abandonner toutes les modifications en cours pour cet album et rétablir les métadonnées d'origine du disque ?",
                "Rétablir l'original",
                true
            );
            if (confirmed) {
                clearCurrentEditorDraft(currentAlbumPath);
                await loadAlbumInEditor(currentAlbumPath);
                showToast("Brouillon abandonné, métadonnées du disque rétablies.", "info");
            }
        });
    }
}


// =========================================================
// Exports globaux (État, Navigation, Brouillons & Suggestions)
// =========================================================
window.loadVideoLibraryForEditor = loadVideoLibraryForEditor;
window.loadCollectionAlbumsForEditor = loadCollectionAlbumsForEditor;
window.updateEditorSourceModeUI = updateEditorSourceModeUI;
window.isCurrentEditorItemVideo = isCurrentEditorItemVideo;
window.cleanVideoTitleFromArtist = cleanVideoTitleFromArtist;
window.updateEditorVideoModeUI = updateEditorVideoModeUI;
window.releaseMediaHandlesForPath = releaseMediaHandlesForPath;
window.releasePreviewMediaElementsOnly = releasePreviewMediaElementsOnly;
window.cancelPendingEditorDraftSave = cancelPendingEditorDraftSave;
window.propagateEditorGlobalGenreToTracks = propagateEditorGlobalGenreToTracks;
window.propagateEditorGlobalArtistToTracks = propagateEditorGlobalArtistToTracks;
window.refreshAlbumNavList = refreshAlbumNavList;
window.updateAlbumNavUI = updateAlbumNavUI;
window.captureCurrentEditorDraft = captureCurrentEditorDraft;
window.saveCurrentEditorDraft = saveCurrentEditorDraft;
window.clearCurrentEditorDraft = clearCurrentEditorDraft;
window.updateEditorDirtyUI = updateEditorDirtyUI;
window.markEditorDirty = markEditorDirty;
window.clearEditorDirty = clearEditorDirty;
window.captureNormalizedEditorSnapshot = captureNormalizedEditorSnapshot;
window.setEditorBaselineSnapshot = setEditorBaselineSnapshot;
window.clearEditorBaselineSnapshot = clearEditorBaselineSnapshot;
window.hasUnsavedEditorChanges = hasUnsavedEditorChanges;
window.navPrevAlbum = navPrevAlbum;
window.navNextAlbum = navNextAlbum;
window.isPathEqualOrDescendant = isPathEqualOrDescendant;
window.resetEditorState = resetEditorState;
window.updateEditorInteractiveState = updateEditorInteractiveState;
window.verifyAndValidateEditorActiveAlbum = verifyAndValidateEditorActiveAlbum;
window.ensureLibraryTagSuggestions = ensureLibraryTagSuggestions;
window.populateTagSuggestionsDatalists = populateTagSuggestionsDatalists;
window.updateEditorAlbumsDatalist = updateEditorAlbumsDatalist;
window.updateCollectionMatchBadges = updateCollectionMatchBadges;
window.setupEditorDirtyTracking = setupEditorDirtyTracking;
