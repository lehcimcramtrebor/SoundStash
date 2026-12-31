// =========================================================
// SoundStash - Module Library / Library Manager & Trash
// Gestion de la discothèque locale, export intelligent, scan et corbeille sécurisée
// =========================================================

function setupLibrary() {
    const refreshLibBtn = document.getElementById("refresh-library-btn");
    if (refreshLibBtn) {
        refreshLibBtn.addEventListener("click", loadLibrary);
    }

    const openTempBtn = document.getElementById("open-temp-folder-btn");
    if (openTempBtn) {
        openTempBtn.addEventListener("click", async () => {
            const targetPath = currentConfig.temp_download_dir;
            if (targetPath) {
                await fetch("/api/album/open-folder", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: targetPath })
                });
            }
        });
    }

    const clearTempBtn = document.getElementById("clear-temp-btn");
    if (clearTempBtn) {
        clearTempBtn.addEventListener("click", async () => {
            const confirmed = await showModalConfirm(
                "Vider le sas temporaire",
                "Voulez-vous vraiment vider l'intégralité du sas temporaire ?\nTous les albums non intégrés seront définitivement supprimés.",
                "Vider le sas",
                true
            );

            if (confirmed) {
                if (Array.isArray(tempAlbumsList)) {
                    tempAlbumsList.forEach(a => releaseMediaHandlesForPath(a.path));
                }
                try {
                    const res = await fetch("/api/temp/clear", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ confirm: true })
                    });
                    const result = await res.json();
                    if (result.success) {
                        resetEditorState();
                        const hasActiveDownload = Boolean(
                            window.currentDownloadingItem ||
                            (Array.isArray(window.currentDownloadQueue) && window.currentDownloadQueue.length > 0)
                        );
                        if (!hasActiveDownload) {
                            const urlEl = document.getElementById("url-input");
                            if (urlEl) urlEl.value = "";
                            const startBtn = document.getElementById("start-download-btn");
                            if (startBtn) {
                                startBtn.disabled = false;
                                startBtn.style.display = "inline-flex";
                            }
                            const cancelBtn = document.getElementById("cancel-download-btn");
                            if (cancelBtn) cancelBtn.style.display = "none";
                            const progEl = document.getElementById("progress-container");
                            if (progEl) progEl.style.display = "none";
                        }

                        loadLibrary();
                        if (typeof currentSearchResults !== "undefined" && currentSearchResults && currentSearchResults.length > 0) {
                            enrichItemsWithLibraryStatus(currentSearchResults);
                        }
                        showToast("Le sas temporaire a été entièrement vidé.", "success");
                    } else {
                        await showModalAlert("Erreur", "Erreur lors du nettoyage du sas temporaire.", "danger");
                    }
                } catch (err) {
                    await showModalAlert("Erreur", err.message, "danger");
                }
            }
        });
    }

    const openHorsBtn = document.getElementById("open-hors-analyse-btn");
    if (openHorsBtn) {
        openHorsBtn.addEventListener("click", async () => {
            const path = horsAnalyseDirCache || (currentConfig && currentConfig.temp_download_dir ? currentConfig.temp_download_dir + "/_Hors_Analyse" : "temp_downloads/_Hors_Analyse");
            await fetch("/api/album/open-folder", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path })
            });
        });
    }
}

window.tempSasSourceFilter = window.tempSasSourceFilter || "all";

function getTempAlbumSource(album) {
    if (!album || typeof album !== "object") return "web";
    if (album.is_cd_rip || album.source === "cd") return "cd";
    if (album.source === "local" || album.is_external) return "local";
    const normPath = String(album.path || "").replace(/\\/g, "/").toLowerCase();
    if (normPath.includes("/_external/")) return "local";
    return "web";
}
window.getTempAlbumSource = getTempAlbumSource;

function setTempSasSourceFilter(mode) {
    const valid = (mode === "web" || mode === "cd" || mode === "local") ? mode : "all";
    window.tempSasSourceFilter = valid;
    const bar = document.getElementById("temp-sas-source-filter");
    if (bar) {
        bar.querySelectorAll(".sas-filter-btn").forEach((btn) => {
            btn.classList.toggle("active", btn.getAttribute("data-sas-filter") === valid);
        });
    }
    if (typeof loadLibrary === "function") {
        loadLibrary().catch(() => {});
    }
}
window.setTempSasSourceFilter = setTempSasSourceFilter;

function _bindTempSasFilterButtons() {
    const bar = document.getElementById("temp-sas-source-filter");
    if (!bar || bar.dataset.bound === "1") return;
    bar.dataset.bound = "1";
    bar.querySelectorAll(".sas-filter-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
            const mode = btn.getAttribute("data-sas-filter") || "all";
            setTempSasSourceFilter(mode);
        });
    });
}

function createTempAlbumCard(album) {
    const _ic = (name, sz = 12) => (typeof window.getUiIconSvg === "function" ? window.getUiIconSvg(name, sz) : "");
    const card = document.createElement("div");
    card.className = "album-card album-card-temp temp-ribbon-card";
    card.setAttribute("data-path", album.path);
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.dataset.path = album.path;
    card.dataset.trackCount = String(album.track_count || 0);
    card.dataset.albumName = album.name || "";

    const displayTitle = album.title || album.name || "Album";
    const displayArtist = (album.artist && album.artist !== "Artiste inconnu") ? album.artist : "";
    const trackCount = Number(album.track_count || 0);
    const tracksLabel = trackCount <= 1 ? `${trackCount} piste` : `${trackCount} pistes`;
    const metaLine = displayArtist ? `${displayArtist} • ${tracksLabel}` : tracksLabel;

    const hasMissing = Boolean(album.has_missing_tracks || (album.missing_tracks_count && album.missing_tracks_count > 0));
    const isExtIncomplete = Boolean(album.is_external && album.is_ready_for_library === false);
    const isWarning = hasMissing || isExtIncomplete;
    const statusLabel = hasMissing
        ? "Piste manquante"
        : (isExtIncomplete ? "Tags requis" : "Prêt");
    const statusClass = isWarning ? "sas-pill-warn" : "sas-pill-ready";

    card.dataset.displayTitle = displayTitle;
    card.dataset.metaLine = metaLine;
    card.dataset.statusLabel = statusLabel;
    card.dataset.statusClass = statusClass;

    const coverSrc = album.cover_url || `/api/audio/cover?path=${encodeURIComponent(album.path)}`;
    const isActive = Boolean(currentAlbumPath && typeof isPathEqualOrDescendant === "function" && isPathEqualOrDescendant(currentAlbumPath, album.path));
    if (isActive) {
        card.classList.add("is-active");
    }

    const cdRep = album.cd_rip_report && typeof album.cd_rip_report === "object" ? album.cd_rip_report : null;
    let cdPillHtml = "";
    if (cdRep) {
        const repSt = String(cdRep.status || "perfect");
        const repCls = repSt === "degraded" ? "cd-q-degraded" : (repSt === "corrected" ? "cd-q-corrected" : "cd-q-perfect");
        const repTxt = repSt === "degraded" ? "Partiel" : (repSt === "corrected" ? "Corrigé" : "100 % propre");
        cdPillHtml = `<button type="button" class="sas-cd-quality-pill ${repCls}" title="Voir le rapport d'extraction CD">${escapeHtml(repTxt)}</button>`;
    }
    const hdTitle = (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("cdRip.hdBadgeTitle") !== "cdRip.hdBadgeTitle")
        ? window.I18n.tk("cdRip.hdBadgeTitle")
        : "FLAC sans perte";
    const hdBadgeHtml = album.is_flac ? `<span class="hd-flac-badge" title="${escapeHtml(hdTitle)}">HD</span>` : "";

    let replacePillHtml = "";
    const cStrat = String(album.conflict_strategy || "merge");
    if (cStrat === "replace_album") {
        replacePillHtml = `<span class="sas-replace-pill" title="L'ancien album en bibliothèque sera remplacé à l'intégration">Remplace l'existant</span>`;
    } else if (cStrat === "replace_disc") {
        const dNum = Number((album.replace_target && album.replace_target.disc_number) || 1);
        replacePillHtml = `<span class="sas-replace-pill" title="L'ancien Disque ${dNum} en bibliothèque sera remplacé à l'intégration">Remplace Disque ${dNum}</span>`;
    }

    card.innerHTML = `
        <img class="temp-ribbon-cover" src="${escapeHtml(coverSrc)}" alt="" loading="lazy" onerror="window.handleCoverError ? window.handleCoverError(this) : (this.src='/static/placeholder-cover.svg');">
        <div class="temp-ribbon-info">
            <div class="temp-ribbon-title-row">
                <span class="album-card-title temp-ribbon-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</span>
                ${album.is_external ? `<span class="sas-ext-badge" title="Issu de temp_downloads/_external">${_ic("globe", 10)}<span>Externe</span></span>` : ""}
            </div>
            <div class="album-card-meta temp-ribbon-meta" title="${escapeHtml(metaLine)}">${escapeHtml(metaLine)}</div>
            <div class="temp-ribbon-status-row">
                <span class="sas-status-pill ${statusClass}">
                    <span class="sas-status-dot"></span>
                    <span>${escapeHtml(statusLabel)}</span>
                </span>
                ${hdBadgeHtml}
                ${cdPillHtml}
                ${replacePillHtml}
            </div>
        </div>
        <button type="button" class="btn-ribbon-remove" title="Supprimer du sas temporaire" aria-label="Supprimer du sas temporaire">
            ${_ic("x", 12)}
        </button>
    `;

    const selectAlbum = async () => {
        if (currentAlbumPath && editorDirtyState && editorDirtyState[currentAlbumPath] && !isPathEqualOrDescendant(currentAlbumPath, album.path)) {
            if (typeof saveCurrentEditorDraft === "function") saveCurrentEditorDraft();
        }
        await loadAlbumInEditor(album.path, false);
    };

    card.addEventListener("click", (e) => {
        if (e.target.closest && (e.target.closest(".btn-ribbon-remove") || e.target.closest(".sas-cd-quality-pill"))) return;
        selectAlbum();
    });

    const cdPillBtn = card.querySelector(".sas-cd-quality-pill");
    if (cdPillBtn) {
        cdPillBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (window.CdRipperUI && typeof window.CdRipperUI.openReportModal === "function") {
                window.CdRipperUI.openReportModal(album.path).catch(() => {});
            }
        });
    }
    card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            selectAlbum();
        }
    });

    const removeBtn = card.querySelector(".btn-ribbon-remove");
    if (removeBtn) {
        removeBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const labelName = card.dataset.albumName || album.name;
            const confirmed = await showModalConfirm(
                "Supprimer l'album temporaire",
                `Supprimer définitivement cet album du sas temporaire ?\n\n${labelName}`,
                "Supprimer",
                true
            );
            if (confirmed) {
                releaseMediaHandlesForPath(album.path);
                await fetch("/api/album/temp", {
                    method: "DELETE",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: album.path })
                });
                if (isPathEqualOrDescendant(currentAlbumPath, album.path)) {
                    resetEditorState();
                    await refreshAlbumNavList();
                    if (tempAlbumsList && tempAlbumsList.length > 0) {
                        currentAlbumIndex = 0;
                        await loadAlbumInEditor(tempAlbumsList[0].path, false);
                    }
                }
                loadLibrary();
                if (typeof currentSearchResults !== "undefined" && currentSearchResults && currentSearchResults.length > 0) {
                    enrichItemsWithLibraryStatus(currentSearchResults);
                }
            }
        });
    }

    return card;
}

let isLoadingLibrary = false;
let needsReloadLibrary = false;
async function loadLibrary() {
    if (isLoadingLibrary) {
        needsReloadLibrary = true;
        return;
    }
    isLoadingLibrary = true;
    needsReloadLibrary = false;
    const tempGrid = document.getElementById("temp-albums-grid");
    if (!tempGrid) {
        isLoadingLibrary = false;
        return;
    }

    try {
        const data = typeof window.fetchTempAlbumsDedup === "function"
            ? await window.fetchTempAlbumsDedup()
            : await (await fetch("/api/albums")).json();

        // Albums temporaires unifiés (temp_downloads + _external)
        _bindTempSasFilterButtons();
        const allTempAlbums = (data && Array.isArray(data.temp_albums)) ? data.temp_albums : [];
        const sasFilter = window.tempSasSourceFilter || "all";
        const tempAlbums = allTempAlbums.filter((a) => {
            if (sasFilter === "all") return true;
            return getTempAlbumSource(a) === sasFilter;
        });
        tempAlbumsList = allTempAlbums.filter(a => a.track_count > 0);
        window.tempAlbumsList = tempAlbumsList;
        updateTempTabBadge(allTempAlbums.length);
        if (window.AtelierStatusHub) {
            const incompleteCount = allTempAlbums.filter((a) => Boolean(
                a && (
                    a.has_missing_tracks ||
                    (a.missing_tracks_count && a.missing_tracks_count > 0) ||
                    (a.is_external && a.is_ready_for_library === false)
                )
            )).length;
            if (incompleteCount > 0 && typeof window.AtelierStatusHub.upsert === "function") {
                const detailTxt = (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("atelierHub.sasIncompleteDetail", { count: incompleteCount }) !== "atelierHub.sasIncompleteDetail")
                    ? window.I18n.tk("atelierHub.sasIncompleteDetail", { count: incompleteCount })
                    : `${incompleteCount} album(s) à vérifier ou compléter dans le Sas`;
                window.AtelierStatusHub.upsert({
                    id: "sas_pending",
                    tier: "passive",
                    severity: "warning",
                    labelKey: "atelierHub.sasIncomplete",
                    labelVars: { count: incompleteCount },
                    labelFallback: "Sas : {count} incomplet",
                    detailText: detailTxt,
                    targetRoute: { tab: "tab-editor", subMode: "temp" }
                });
            } else if (allTempAlbums.length > 0 && typeof window.AtelierStatusHub.upsert === "function") {
                const detailTxt = (window.I18n && typeof window.I18n.tk === "function" && window.I18n.tk("atelierHub.sasReadyDetail", { count: allTempAlbums.length }) !== "atelierHub.sasReadyDetail")
                    ? window.I18n.tk("atelierHub.sasReadyDetail", { count: allTempAlbums.length })
                    : `${allTempAlbums.length} album(s) prêt(s) à intégrer dans Ma Collection`;
                window.AtelierStatusHub.upsert({
                    id: "sas_pending",
                    tier: "passive",
                    severity: "passive",
                    labelKey: "atelierHub.sasReady",
                    labelVars: { count: allTempAlbums.length },
                    labelFallback: "Sas ({count})",
                    detailText: detailTxt,
                    targetRoute: { tab: "tab-editor", subMode: "temp" }
                });
            } else if (typeof window.AtelierStatusHub.remove === "function") {
                window.AtelierStatusHub.remove("sas_pending");
            }
        }
        const editorTempBadge = document.getElementById("editor-temp-count-badge");
        if (editorTempBadge) editorTempBadge.textContent = allTempAlbums.length;

        // Fichiers non-médias isolés (_Hors_Analyse)
        if (data && data.hors_analyse_dir) {
            horsAnalyseDirCache = data.hors_analyse_dir;
        }
        const horsCount = Number((data && data.hors_analyse_count) || 0);
        const horsBtn = document.getElementById("open-hors-analyse-btn");
        const horsCountSpan = document.getElementById("hors-analyse-count");
        if (horsBtn && horsCountSpan) {
            horsCountSpan.textContent = String(horsCount);
            horsBtn.style.display = horsCount > 0 ? "inline-flex" : "none";
        }

        if (typeof updateAlbumNavUI === "function") updateAlbumNavUI();
        updateEditorInteractiveState();

        tempGrid.dataset.initialized = "1";

        // Retirer d'éventuels textes résiduels
        Array.from(tempGrid.children).forEach((ch) => {
            if (ch.tagName === "P" && (ch.classList.contains("text-muted") || ch.classList.contains("text-danger"))) {
                ch.remove();
            }
        });

        // Maintenir ou injecter la carte live dédiée en tête du ruban si un téléchargement est actif
        if (typeof window.renderTempLiveDownloadCardInGrid === "function") {
            window.renderTempLiveDownloadCardInGrid(tempGrid);
        }

        const liveCard = tempGrid.querySelector("#temp-live-download-card");

        // Réconciliation DOM non destructive des mini-cartes du ruban par data-path
        const existingByPath = new Map();
        Array.from(tempGrid.querySelectorAll(".album-card-temp")).forEach((card) => {
            const p = card.getAttribute("data-path") || card.dataset.path;
            if (p) existingByPath.set(p, card);
            else card.remove();
        });

        const nextPaths = new Set(tempAlbums.map(a => a.path));
        existingByPath.forEach((card, pathKey) => {
            if (!nextPaths.has(pathKey)) {
                card.remove();
                existingByPath.delete(pathKey);
            }
        });

        const existingEmpty = tempGrid.querySelector(".empty-state");
        if (existingEmpty) existingEmpty.remove();

        if (tempAlbums.length === 0 && !liveCard && sasFilter !== "all") {
            const emptyEl = document.createElement("div");
            emptyEl.className = "empty-state temp-sas-filter-empty";
            const keyMap = {
                local: ["cdRip.sasEmptyLocal", "Aucun album local en attente dans le sas."],
                cd: ["cdRip.sasEmptyCd", "Aucun rip CD en attente dans le sas."],
                web: ["cdRip.sasEmptyWeb", "Aucun téléchargement Web en attente dans le sas."],
            };
            const [i18nKey, fallbackTxt] = keyMap[sasFilter] || ["", "Aucun album dans cette catégorie."];
            const translated = (i18nKey && window.I18n && typeof window.I18n.tk === "function")
                ? window.I18n.tk(i18nKey)
                : "";
            emptyEl.textContent = (translated && translated !== i18nKey) ? translated : fallbackTxt;
            tempGrid.appendChild(emptyEl);
        }

        let anchorNode = liveCard || null;
        tempAlbums.forEach((album) => {
            let card = existingByPath.get(album.path);
            if (card) {
                const nextCountStr = String(album.track_count || 0);
                const nextName = album.name || "";
                const displayTitle = album.title || nextName || "Album";
                const displayArtist = (album.artist && album.artist !== "Artiste inconnu") ? album.artist : "";
                const tc = Number(album.track_count || 0);
                const tracksLabel = tc <= 1 ? `${tc} piste` : `${tc} pistes`;
                const metaLine = displayArtist ? `${displayArtist} • ${tracksLabel}` : tracksLabel;

                const hasMissing = Boolean(album.has_missing_tracks || (album.missing_tracks_count && album.missing_tracks_count > 0));
                const isExtIncomplete = Boolean(album.is_external && album.is_ready_for_library === false);
                const isWarning = hasMissing || isExtIncomplete;
                const statusLabel = hasMissing
                    ? "Piste manquante"
                    : (isExtIncomplete ? "Tags requis" : "Prêt");
                const statusClass = isWarning ? "sas-pill-warn" : "sas-pill-ready";

                card.dataset.albumName = nextName;
                card.dataset.trackCount = nextCountStr;

                if (card.dataset.displayTitle !== displayTitle) {
                    card.dataset.displayTitle = displayTitle;
                    const titleEl = card.querySelector(".temp-ribbon-title");
                    if (titleEl) {
                        titleEl.textContent = displayTitle;
                        titleEl.title = displayTitle;
                    }
                }
                if (card.dataset.metaLine !== metaLine) {
                    card.dataset.metaLine = metaLine;
                    const metaEl = card.querySelector(".temp-ribbon-meta");
                    if (metaEl) {
                        metaEl.textContent = metaLine;
                        metaEl.title = metaLine;
                    }
                }
                if (card.dataset.statusLabel !== statusLabel || card.dataset.statusClass !== statusClass) {
                    card.dataset.statusLabel = statusLabel;
                    card.dataset.statusClass = statusClass;
                    const pillEl = card.querySelector(".sas-status-pill");
                    if (pillEl) {
                        pillEl.className = `sas-status-pill ${statusClass}`;
                        const pillSpans = pillEl.querySelectorAll("span");
                        const txtSpan = pillSpans.length > 1 ? pillSpans[pillSpans.length - 1] : null;
                        if (txtSpan) txtSpan.textContent = statusLabel;
                    }
                }
                const isActive = Boolean(currentAlbumPath && typeof isPathEqualOrDescendant === "function" && isPathEqualOrDescendant(currentAlbumPath, album.path));
                card.classList.toggle("is-active", isActive);
            } else {
                card = createTempAlbumCard(album);
            }

            const expectedNext = anchorNode ? anchorNode.nextElementSibling : tempGrid.firstElementChild;
            if (expectedNext !== card) {
                if (anchorNode) {
                    tempGrid.insertBefore(card, anchorNode.nextSibling);
                } else {
                    tempGrid.insertBefore(card, tempGrid.firstChild);
                }
            }
            anchorNode = card;
        });

        // Auto-sélectionner le 1er album du sas si la vue Sas Temporaire est ouverte sans album actif
        if (
            window.editorSourceMode === "temp" &&
            window.editorWorkMode === "single" &&
            !currentAlbumPath &&
            tempAlbumsList.length > 0 &&
            typeof loadAlbumInEditor === "function"
        ) {
            currentAlbumIndex = 0;
            loadAlbumInEditor(tempAlbumsList[0].path, false);
        }

        if (typeof window.updateEditorTempViewVisibility === "function") {
            window.updateEditorTempViewVisibility();
        }
        if (window.CdRipperUI && typeof window.CdRipperUI.refreshAutocompleteFromSas === "function") {
            window.CdRipperUI.refreshAutocompleteFromSas();
        }
    } catch (err) {
        console.warn("loadLibrary (rafraîchissement sas temporaire):", err);
        if (typeof window.updateEditorTempViewVisibility === "function") {
            window.updateEditorTempViewVisibility();
        }
    } finally {
        isLoadingLibrary = false;
        if (needsReloadLibrary) {
            needsReloadLibrary = false;
            loadLibrary();
        }
    }
}

let horsAnalyseDirCache = "";

async function loadExternalTempAlbums() {
    // Les contenus _external sont désormais unifiés dans /api/albums et affichés dans le ruban Sas & Éditeur
    if (typeof loadLibrary === "function") {
        return loadLibrary();
    }
}

// Paramètres & Export Intelligent
// ═══════════════════════════════════════════════════════════════════════

let isAutoScanningLibrary = false;
let isPromptingLibrary = false;

async function promptAndConfigureLibrary(targetDir) {
    if (isPromptingLibrary) return;
    const cleanDir = (targetDir || "").trim();
    const previousDir = (currentConfig && currentConfig.library_dir) ? currentConfig.library_dir.trim() : "";

    // Si le dossier n'a pas changé et est déjà configuré, indexer directement
    if (cleanDir === previousDir && cleanDir) {
        await autoConfigureAndScanLibrary(cleanDir);
        return;
    }

    // Si l'utilisateur a effacé le champ
    if (!cleanDir) {
        await autoConfigureAndScanLibrary("");
        return;
    }

    isPromptingLibrary = true;
    try {
        const confirmed = await showModalConfirm(
            "Surveillance & Auto-organisation (Tag-First Truth)",
            `Vous êtes sur le point de configurer ce dossier comme Collection Musicale Maître :\n\n${cleanDir}\n\nAVERTISSEMENT IMPORTANT :\nDès son activation, ce dossier fait l'objet d'une surveillance continue en tâche de fond (Tag-First Truth) :\n\n• Rangement en vrac : Tout fichier audio déposé à la racine sera automatiquement rangé dans « Artiste / Album / XX Titre.ext » selon ses tags.\n• Réalignement : Les albums mal rangés seront automatiquement replacés sous leur artiste réel.\n• Harmonisation : Les répertoires seront harmonisés d'après les tags officiels des pistes.\n• Export Intelligent : Vos futurs téléchargements seront intégrés directement dans cette arborescence.\n\nSouhaitez-vous activer ce dossier avec la surveillance permanente ?`,
            "Activer la surveillance & Indexer",
            false,
            "Annuler"
        );

        const input = document.getElementById("cfg-library-dir");
        if (!confirmed) {
            if (input) input.value = previousDir;
            return;
        }

        await autoConfigureAndScanLibrary(cleanDir);
        await checkAndPromptMigration("music", cleanDir);
    } finally {
        isPromptingLibrary = false;
    }
}

async function autoConfigureAndScanLibrary(dirPath) {
    const cleanDir = (dirPath || "").trim();
    const statusEl = document.getElementById("library-status-text");
    const scanBtn = document.getElementById("scan-library-btn");

    if (!cleanDir) {
        if (statusEl) {
            statusEl.innerHTML = "Permet de marquer les albums déjà possédés avec le badge vert <code>Dans ma collection</code> et de détecter les albums manquants dans la discographie officielle de vos artistes.";
        }
        if (currentConfig) currentConfig.library_dir = null;
        updateSmartExportUIState();
        if (typeof AudioPlayer !== "undefined" && AudioPlayer.loadLibraryData) {
            AudioPlayer.loadLibraryData();
        }
        return;
    }

    if (isAutoScanningLibrary) return;
    isAutoScanningLibrary = true;

    const origScanHtml = scanBtn ? scanBtn.innerHTML : "Indexer";
    if (scanBtn) {
        scanBtn.disabled = true;
        scanBtn.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 13) : ""} Indexation...`;
    }
    if (statusEl) {
        statusEl.innerHTML = `<span style="color: var(--accent, #89b4fa); font-weight: 500;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sync", 14) : ""} Indexation automatique en cours pour : <code>${escapeHtml(cleanDir)}</code>...</span>`;
    }

    try {
        const res = await fetch("/api/library/scan", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ library_dir: cleanDir })
        });
        const data = await res.json();
        if (data.status === "success") {
            if (currentConfig) currentConfig.library_dir = cleanDir;
            const input = document.getElementById("cfg-library-dir");
            if (input && input.value.trim() !== cleanDir) {
                input.value = cleanDir;
            }
            if (statusEl) {
                statusEl.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} <strong>${data.albums_count}</strong> album(s) et <strong>${data.artists_count}</strong> artiste(s) indexés en <strong>${data.duration_seconds}s</strong>.`;
            }
            showToast(`Collection indexée : ${data.albums_count} album(s) et ${data.artists_count} artiste(s) trouvés !`, "success");
            updateSmartExportUIState();
            if (typeof loadConfiguration === "function") {
                loadConfiguration();
            }
            if (window.UserPlaylists && typeof window.UserPlaylists.loadAndRenderPlaylists === "function") {
                window.UserPlaylists.loadAndRenderPlaylists();
            }
            if (typeof AudioPlayer !== "undefined" && AudioPlayer.loadLibraryData) {
                AudioPlayer.loadLibraryData();
            }
            if (typeof loadLibrary === "function") {
                loadLibrary();
            }
            if (typeof window.refreshSearchBadges === "function") {
                window.refreshSearchBadges();
            }
            if (typeof enrichItemsWithLibraryStatus === "function" && typeof currentSearchResults !== "undefined" && currentSearchResults.length > 0) {
                enrichItemsWithLibraryStatus(currentSearchResults);
            }
        } else {
            if (statusEl) {
                statusEl.innerHTML = `<span style="color: var(--danger, #f38ba8);">${escapeHtml(data.error || "Impossible d'indexer le dossier")}</span>`;
            }
            showToast(data.error || "Erreur durant l'indexation de la collection.", "danger");
            updateSmartExportUIState();
        }
    } catch (err) {
        if (statusEl) {
            statusEl.innerHTML = `<span style="color: var(--danger, #f38ba8);">${escapeHtml(err.message)}</span>`;
        }
        showToast(`Erreur : ${err.message}`, "danger");
        updateSmartExportUIState();
    } finally {
        isAutoScanningLibrary = false;
        if (scanBtn) {
            scanBtn.disabled = false;
            scanBtn.innerHTML = origScanHtml;
        }
    }
}

function updateSmartExportUIState() {
    const libInput = document.getElementById("cfg-library-dir");
    const libDir = libInput ? libInput.value.trim() : "";
    const hasMasterLib = Boolean(libDir);

    const smartExportCheckbox = document.getElementById("cfg-smart-export");
    const reqHint = document.getElementById("smart-export-req-hint");
    const policyWrap = document.getElementById("smart-export-policy-wrap");

    if (smartExportCheckbox) {
        if (!hasMasterLib) {
            smartExportCheckbox.checked = false;
            smartExportCheckbox.disabled = true;
            if (policyWrap) policyWrap.style.display = "none";
            if (reqHint) reqHint.style.display = "block";
        } else {
            smartExportCheckbox.disabled = false;
            if (reqHint) reqHint.style.display = "none";
            if (policyWrap) {
                policyWrap.style.display = smartExportCheckbox.checked ? "flex" : "none";
            }
        }
    }

    const syncStatusBadge = document.getElementById("library-sync-status-badge");
    if (syncStatusBadge) {
        if (hasMasterLib) {
            syncStatusBadge.textContent = "Surveillance active en continu";
            syncStatusBadge.classList.add("active");
        } else {
            syncStatusBadge.textContent = "Actif dès configuration";
            syncStatusBadge.classList.remove("active");
        }
    }

    const isSmartExportActive = hasMasterLib && smartExportCheckbox && smartExportCheckbox.checked;

    // Éléments du dossier d'export Musique dans les paramètres
    const exportDirInput = document.getElementById("cfg-export-dir");
    const browseExportBtn = document.getElementById("browse-settings-export-btn");
    const exportDirHint = document.getElementById("cfg-export-dir-hint");
    const musicQuickDests = document.getElementById("music-export-quick-dests");

    if (exportDirInput) {
        exportDirInput.disabled = isSmartExportActive;
        exportDirInput.style.opacity = isSmartExportActive ? "0.5" : "";
        exportDirInput.style.cursor = isSmartExportActive ? "not-allowed" : "";
        if (isSmartExportActive) {
            exportDirInput.removeAttribute("required");
        } else {
            exportDirInput.setAttribute("required", "required");
        }
    }
    if (browseExportBtn) {
        browseExportBtn.disabled = isSmartExportActive;
        browseExportBtn.style.opacity = isSmartExportActive ? "0.5" : "";
        browseExportBtn.style.cursor = isSmartExportActive ? "not-allowed" : "";
    }
    if (musicQuickDests) {
        musicQuickDests.style.opacity = isSmartExportActive ? "0.45" : "";
        musicQuickDests.style.pointerEvents = isSmartExportActive ? "none" : "";
        musicQuickDests.querySelectorAll("button").forEach(btn => {
            btn.disabled = isSmartExportActive;
        });
    }
    if (exportDirHint) {
        exportDirHint.style.display = isSmartExportActive ? "block" : "none";
    }

    if (currentConfig) {
        currentConfig.library_dir = libDir || null;
        if (!hasMasterLib) {
            currentConfig.smart_export = false;
        } else if (smartExportCheckbox) {
            currentConfig.smart_export = smartExportCheckbox.checked;
        }
    }

    updateEditorExportUIState();
}

function updateEditorExportUIState() {
    const exportPanel = document.getElementById("export-panel");
    if (!exportPanel || exportPanel.style.display === "none") return;

    const isVideo = (currentAlbumPath && (currentAlbumPath.includes("[Vidéo]") || currentAlbumPath.includes("[Video]"))) ||
        document.querySelectorAll('#tracks-table-body td[title$=".mp4"], #tracks-table-body td[title$=".mkv"], #tracks-table-body td[title$=".webm"]').length > 0;

    const isSmartAudioActive = !isVideo && Boolean(currentConfig && currentConfig.smart_export !== false && currentConfig.library_dir);

    const targetInput = document.getElementById("export-dir-input");
    const browseBtn = document.getElementById("browse-export-btn");
    const quickDests = document.getElementById("editor-quick-dest-group");
    const smartHint = document.getElementById("editor-export-dest-smart-hint");

    if (targetInput) {
        targetInput.disabled = isSmartAudioActive;
        targetInput.style.opacity = isSmartAudioActive ? "0.5" : "";
        targetInput.style.cursor = isSmartAudioActive ? "not-allowed" : "";
    }
    if (browseBtn) {
        browseBtn.disabled = isSmartAudioActive;
        browseBtn.style.opacity = isSmartAudioActive ? "0.5" : "";
        browseBtn.style.cursor = isSmartAudioActive ? "not-allowed" : "";
    }
    if (quickDests) {
        quickDests.style.opacity = isSmartAudioActive ? "0.45" : "";
        quickDests.style.pointerEvents = isSmartAudioActive ? "none" : "";
        quickDests.querySelectorAll("button").forEach(b => {
            b.disabled = isSmartAudioActive;
        });
    }
    if (smartHint) {
        smartHint.style.display = isSmartAudioActive ? "block" : "none";
    }
}


// [MODULARISÉ] Paramètres, Modales Système & Mode Ambiance
// Déplacés dans :
// - frontend/js/extras/settings.js
// - frontend/js/ambient/synthwave_canvas.js
// - frontend/js/ambient/ambient_manager.js

// =========================================================
// PHASE 48 : Gestion Sécurisée & Suppression vers la Corbeille
// =========================================================
async function confirmDeleteCollectionItem(targetPath, itemType = "album", itemName = "") {
    if (!targetPath) return;
    if (window.CollectionEditMode && typeof window.CollectionEditMode.confirmAndDelete === "function") {
        return window.CollectionEditMode.confirmAndDelete({
            path: targetPath,
            type: itemType,
            name: itemName,
            bypassModeCheck: true
        });
    }

    let info = {
        path: targetPath,
        size_str: "Calcul en cours...",
        files_count: 1,
        type: itemType
    };

    try {
        const res = await fetch(`/api/library/item-info?path=${encodeURIComponent(targetPath)}`);
        if (res.ok) {
            info = await res.json();
        }
    } catch (e) {
        console.warn("Impossible de récupérer les infos de l'élément:", e);
    }

    let typeLabel = "l'album";
    let icon = "";
    if (itemType === "video" || info.type === "video") {
        typeLabel = "le clip vidéo";
        icon = "";
    } else if (itemType === "track" || info.type === "track") {
        typeLabel = "la piste audio";
        icon = "";
    }

    const title = `Mettre ${typeLabel} à la Corbeille`;
    const details = `${itemName || info.path.split(/[\\/]/).pop()}\n\nEmplacement : ${info.path}\nTaille : ${info.size_str}${info.files_count > 1 ? ` (${info.files_count} fichiers)` : ""}\n\nCet élément sera déplacé en toute sécurité vers la Corbeille Windows. Vous pourrez le restaurer à tout moment.`;

    const confirmed = await showModalConfirm(
        title,
        details,
        "Mettre à la corbeille",
        true
    );

    if (!confirmed) return;

    try {
        let moved = false;
        // 1. Tenter via Electron native shell.trashItem
        if (window.electronAPI && typeof window.electronAPI.trashItem === "function") {
            const elRes = await window.electronAPI.trashItem(targetPath);
            if (elRes && elRes.success) {
                moved = true;
            }
        }

        // 2. Notifier et purger dans le backend (ou fallback PowerShell si Electron indisponible)
        const res = await fetch("/api/library/trash", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: targetPath })
        });
        const data = await res.json();

        if (data.success || moved) {
            showToast(`« ${itemName || "Élément"} » déplacé dans la Corbeille Windows.`, "success");

            // Mettre à jour les indexothèques en mémoire et les vues
            if (itemType === "album") {
                if (window.AudioPlayer) {
                    window.AudioPlayer.libraryAlbums = (window.AudioPlayer.libraryAlbums || []).filter(a => a.path !== targetPath);
                    if (window.AudioPlayer.currentAlbum && window.AudioPlayer.currentAlbum.path === targetPath) {
                        window.AudioPlayer.stopAndHide();
                    }
                    if (typeof window.AudioPlayer.renderCurrentView === "function") {
                        window.AudioPlayer.renderCurrentView();
                    }
                }
                if (typeof loadCollectionAlbumsForEditor === "function") {
                    await loadCollectionAlbumsForEditor();
                }
                if (isPathEqualOrDescendant(currentAlbumPath, targetPath)) {
                    resetEditorState();
                    const colSelect = document.getElementById("editor-collection-select");
                    if (colSelect && colSelect.options.length > 1) {
                        colSelect.selectedIndex = 1;
                        await loadAlbumInEditor(colSelect.value, true);
                    }
                }
                ensureLibraryTagSuggestions(true);
            } else if (itemType === "video") {
                if (window.AudioPlayer) {
                    window.AudioPlayer.videosCatalog = (window.AudioPlayer.videosCatalog || []).filter(v => v.filepath !== targetPath && v.path !== targetPath && v.rel_path !== targetPath);
                    if (window.AudioPlayer.currentView === "videos") {
                        window.AudioPlayer.renderVideosGrid();
                    }
                    if (typeof window.AudioPlayer.loadAndRenderVideosCatalog === "function") {
                        window.AudioPlayer.loadAndRenderVideosCatalog(true);
                    }
                    if (typeof window.AudioPlayer.loadAndRenderConcertsCatalog === "function") {
                        window.AudioPlayer.loadAndRenderConcertsCatalog(true);
                    }
                    if (typeof window.AudioPlayer.loadAndRenderSpectaclesCatalog === "function") {
                        window.AudioPlayer.loadAndRenderSpectaclesCatalog(true);
                    }
                }
                if (typeof loadVideoLibraryForEditor === "function") {
                    await loadVideoLibraryForEditor(true);
                }
                if (typeof isPathEqualOrDescendant === "function" && isPathEqualOrDescendant(currentAlbumPath, targetPath)) {
                    resetEditorState("Vidéo supprimée", "Choisissez une autre vidéo");
                    const vSelect = document.getElementById("editor-videos-select");
                    if (vSelect && vSelect.options.length > 1) {
                        vSelect.selectedIndex = 1;
                        await loadAlbumInEditor(vSelect.value, "videos");
                    }
                }
            } else if (itemType === "track") {
                if (currentAlbumPath) {
                    await loadAlbumInEditor(currentAlbumPath, isCollectionEditorMode);
                }
            }

            // Rafraîchir l'arborescence si le panneau est ouvert
            if (typeof loadAndRenderCollectionTree === "function") {
                loadAndRenderCollectionTree(true);
            }
        } else {
            showToast(data.message || "Erreur lors du déplacement vers la corbeille.", "danger");
        }
    } catch (err) {
        showToast("Erreur de communication : " + err.message, "danger");
    }
}

// ── Arborescence Collection Retirée (Atelier : sélection directe d'albums) ────
function setupCollectionTree() {}
async function loadAndRenderCollectionTree(force = false) {}
function renderCollectionTree() {}



// Exports globaux
window.setupLibrary = setupLibrary;
window.loadLibrary = loadLibrary;
window.loadExternalTempAlbums = loadExternalTempAlbums;
window.promptAndConfigureLibrary = promptAndConfigureLibrary;
window.autoConfigureAndScanLibrary = autoConfigureAndScanLibrary;
window.updateSmartExportUIState = updateSmartExportUIState;
window.updateEditorExportUIState = updateEditorExportUIState;
window.confirmDeleteCollectionItem = confirmDeleteCollectionItem;
window.setupCollectionTree = setupCollectionTree;
window.loadAndRenderCollectionTree = loadAndRenderCollectionTree;
window.renderCollectionTree = renderCollectionTree;

