// ==========================================================================
// MODULE 3.1.0 : ÉDITEUR DE GENRES PAR LOT & ACTIONS RAPIDES
// ==========================================================================

const UNIVERSAL_GENRE_PRESETS = [
    "Rock", "Pop", "Synthwave", "Électro", "Metal", 
    "Hip-Hop", "Jazz", "Classique", "Variété française", 
    "Soundtrack", "Ambient", "R&B / Soul", "Punk", "Disco"
];

function setGenreBatchScope(scope) {
    if (scope === "temp") {
        window.editorSourceMode = "temp";
    } else if (scope === "library" || scope === "collection") {
        window.editorSourceMode = "collection";
    }
}
window.setGenreBatchScope = setGenreBatchScope;

function initGenreBatchUI() {
    if (window._genreBatchUIInitialized) return;
    window._genreBatchUIInitialized = true;

    // Champ de Recherche
    const searchInput = document.getElementById("genre-batch-search-input");
    const searchClearBtn = document.getElementById("genre-batch-search-clear");
    if (searchInput) {
        let debounceTimer = null;
        searchInput.addEventListener("input", () => {
            const val = searchInput.value;
            window.genreBatchSearchQuery = val;
            if (searchClearBtn) searchClearBtn.style.display = val ? "inline-flex" : "none";
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                renderGenreBatchTable();
            }, 120);
        });
    }

    if (searchClearBtn && searchInput) {
        searchClearBtn.addEventListener("click", () => {
            searchInput.value = "";
            window.genreBatchSearchQuery = "";
            searchClearBtn.style.display = "none";
            renderGenreBatchTable();
            searchInput.focus();
        });
    }

    // Champs Cibles du Lot (Artiste, Genre, Année)
    const targetArtistInput = document.getElementById("batch-target-artist-input");
    if (targetArtistInput) {
        targetArtistInput.addEventListener("input", () => {
            updateGenreBatchSelectionUI();
        });
        targetArtistInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                applyGenreBatch();
            }
        });
    }

    const targetInput = document.getElementById("genre-batch-target-input");
    if (targetInput) {
        targetInput.addEventListener("input", () => {
            updateGenreBatchSelectionUI();
        });
        targetInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                applyGenreBatch();
            }
        });
    }

    const targetYearInput = document.getElementById("batch-target-year-input");
    if (targetYearInput) {
        targetYearInput.addEventListener("input", () => {
            updateGenreBatchSelectionUI();
        });
        targetYearInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                applyGenreBatch();
            }
        });
    }

    // Bouton Appliquer les Tags
    const applyBtn = document.getElementById("genre-batch-apply-btn");
    if (applyBtn) {
        applyBtn.addEventListener("click", () => {
            applyGenreBatch();
        });
    }

    // Bouton Détecter Années officielles par lot (MusicBrainz / iTunes)
    const batchDetectYearsBtn = document.getElementById("batch-detect-years-btn");
    if (batchDetectYearsBtn) {
        batchDetectYearsBtn.addEventListener("click", () => {
            batchDetectOfficialYears();
        });
    }

    // Tout sélectionner / Tout désélectionner
    const selectAllBtn = document.getElementById("genre-batch-select-all-btn");
    if (selectAllBtn) {
        selectAllBtn.addEventListener("click", () => {
            const visible = getFilteredGenreBatchAlbums();
            visible.forEach(a => window.genreBatchSelectedPaths.add(a.path));
            updateGenreBatchSelectionUI();
            renderGenreBatchTable();
        });
    }

    const deselectAllBtn = document.getElementById("genre-batch-deselect-all-btn");
    if (deselectAllBtn) {
        deselectAllBtn.addEventListener("click", () => {
            window.genreBatchSelectedPaths.clear();
            updateGenreBatchSelectionUI();
            renderGenreBatchTable();
        });
    }

    // Rafraîchir
    const refreshBtn = document.getElementById("genre-batch-refresh-btn");
    if (refreshBtn) {
        refreshBtn.addEventListener("click", () => {
            loadGenreBatchAlbums(true);
        });
    }

    // Master Checkbox
    const masterChk = document.getElementById("genre-batch-master-checkbox");
    if (masterChk) {
        masterChk.addEventListener("change", () => {
            const visible = getFilteredGenreBatchAlbums();
            if (masterChk.checked) {
                visible.forEach(a => window.genreBatchSelectedPaths.add(a.path));
            } else {
                visible.forEach(a => window.genreBatchSelectedPaths.delete(a.path));
            }
            updateGenreBatchSelectionUI();
            renderGenreBatchTable();
        });
    }
}

async function loadGenreBatchAlbums(forceRefresh = false) {
    const tbody = document.getElementById("genre-batch-table-body");
    if (!tbody) return;

    if (forceRefresh || !window.genreBatchAlbums || window.genreBatchAlbums.length === 0) {
        if (!window.genreBatchAlbums || window.genreBatchAlbums.length === 0) {
            tbody.innerHTML = `<tr><td colspan="7" class="table-empty-cell"><div class="table-empty-state"><span>Chargement des albums et playlists...</span></div></td></tr>`;
        }
        try {
            const res = await fetch(`/api/library/albums?source=all&_t=${Date.now()}`);
            if (!res.ok) throw new Error("Erreur de communication avec le serveur");
            const data = await res.json();
            window.genreBatchAlbums = data.albums || [];

            const genresBadge = document.getElementById("editor-genres-count-badge");
            if (genresBadge) genresBadge.textContent = window.genreBatchAlbums.length;

            updateGenreScopeBadges();
            populateGenreBatchDatalistAndChips();
        } catch (err) {
            if (!window.genreBatchAlbums || window.genreBatchAlbums.length === 0) {
                tbody.innerHTML = `<tr><td colspan="7" class="table-empty-cell"><div class="table-empty-state"><span style="color: var(--color-danger);">Erreur lors de la récupération des albums : ${err.message}</span></div></td></tr>`;
            }
            return;
        }
    }
    renderGenreBatchTable();
}

function updateGenreScopeBadges() {
    let libCount = 0;
    let tempCount = 0;

    (window.genreBatchAlbums || []).forEach(alb => {
        if (alb.source === "temp") tempCount++;
        else libCount++;
    });

    const genresBadge = document.getElementById("editor-genres-count-badge");
    if (genresBadge) {
        if (window.editorSourceMode === "temp") {
            genresBadge.textContent = tempCount;
        } else {
            genresBadge.textContent = libCount;
        }
    }
}

function populateGenreBatchDatalistAndChips() {
    const datalist = document.getElementById("genre-batch-datalist");
    const chipsContainer = document.getElementById("genre-batch-preset-chips");

    const genreFreq = new Map();
    (window.genreBatchAlbums || []).forEach(alb => {
        const g = (alb.genre || "").trim();
        if (g) {
            genreFreq.set(g, (genreFreq.get(g) || 0) + 1);
        }
    });

    if (window.cachedTagSuggestions && Array.isArray(window.cachedTagSuggestions.genres)) {
        window.cachedTagSuggestions.genres.forEach(g => {
            const cleanG = (g || "").trim();
            if (cleanG && !genreFreq.has(cleanG)) genreFreq.set(cleanG, 0);
        });
    }

    if (datalist) {
        datalist.innerHTML = "";
        const sortedGenres = Array.from(genreFreq.keys()).sort((a, b) => a.localeCompare(b));
        sortedGenres.forEach(g => {
            const opt = document.createElement("option");
            opt.value = g;
            datalist.appendChild(opt);
        });
    }

    if (chipsContainer) {
        chipsContainer.innerHTML = "";
        const topGenres = Array.from(genreFreq.entries())
            .filter(([_, count]) => count > 0)
            .sort((a, b) => b[1] - a[1])
            .map(([g]) => g)
            .slice(0, 8);

        const displayedPresets = Array.from(new Set([...topGenres, ...UNIVERSAL_GENRE_PRESETS])).slice(0, 14);

        displayedPresets.forEach(preset => {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "genre-preset-chip";
            chip.textContent = preset;
            chip.title = `Définir le genre "${preset}"`;
            chip.addEventListener("click", () => {
                const targetInput = document.getElementById("genre-batch-target-input");
                if (targetInput) {
                    targetInput.value = preset;
                    targetInput.dispatchEvent(new Event("input"));
                }
                chipsContainer.querySelectorAll(".genre-preset-chip").forEach(c => c.classList.remove("active"));
                chip.classList.add("active");
            });
            chipsContainer.appendChild(chip);
        });
    }
}

function getFilteredGenreBatchAlbums() {
    const isTempSource = (window.editorSourceMode === "temp");
    const query = (window.genreBatchSearchQuery || "").toLowerCase().trim();

    return (window.genreBatchAlbums || []).filter(alb => {
        // Filtrage direct selon la source active (Dossier Temporaire vs Ma Collection)
        if (isTempSource) {
            if (alb.source !== "temp") return false;
        } else {
            if (alb.source === "temp") return false;
        }

        if (query) {
            const t = (alb.title || "").toLowerCase();
            const a = (alb.artist || "").toLowerCase();
            const g = (alb.genre || "").toLowerCase();
            const y = (alb.year ? String(alb.year) : "");
            if (!t.includes(query) && !a.includes(query) && !g.includes(query) && !y.includes(query)) {
                return false;
            }
        }
        return true;
    });
}

function renderGenreBatchTable() {
    const tbody = document.getElementById("genre-batch-table-body");
    if (!tbody) return;

    const filtered = getFilteredGenreBatchAlbums();
    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="table-empty-cell"><div class="table-empty-state"><span>Aucun album ne correspond aux critères de recherche.</span></div></td></tr>`;
        updateGenreBatchSelectionUI();
        return;
    }

    const fragment = document.createDocumentFragment();

    filtered.forEach(alb => {
        const tr = document.createElement("tr");
        const isSelected = window.genreBatchSelectedPaths.has(alb.path);
        if (isSelected) tr.classList.add("selected");

        const coverSrc = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}${alb.mtime ? `&v=${Math.floor(alb.mtime)}` : ''}`;
        const curGenre = (alb.genre || "").trim();
        const curYear = (alb.year ? String(alb.year).trim() : "");
        const genreBadgeHtml = curGenre
            ? `<span class="genre-badge-cell" title="${escapeHtml(curGenre)}">${escapeHtml(curGenre)}</span>`
            : `<span class="genre-badge-cell genre-badge-empty">— Aucun —</span>`;

        tr.innerHTML = `
            <td style="text-align: center;">
                <input type="checkbox" class="genre-batch-row-checkbox" data-path="${escapeHtml(alb.path)}" ${isSelected ? "checked" : ""}>
            </td>
            <td style="text-align: center;">
                <img src="${coverSrc}" class="genre-row-cover" loading="lazy" alt="Cover" onerror="this.src='/static/placeholder-cover.svg';">
            </td>
            <td>
                <div style="font-weight: 600; color: var(--text-main); display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                    <span>${escapeHtml(alb.title || "Sans titre")}</span>
                    ${alb.album_type === "playlist" ? `<span class="badge badge-secondary" style="font-size: 0.70rem; padding: 1px 5px;">Playlist</span>` : ""}
                </div>
                <div style="font-size: 0.75rem; color: var(--text-muted); font-family: var(--font-mono);">${alb.tracks_count ? `${alb.tracks_count} pistes` : ""}</div>
            </td>
            <td>
                <div style="color: var(--text-secondary); font-weight: 500;">${escapeHtml(alb.artist || "Artiste inconnu")}</div>
            </td>
            <td class="col-year" style="text-align: center; white-space: nowrap;">
                <div class="year-quick-unit-wrap">
                    <input type="text" inputmode="numeric" pattern="[0-9]*" maxlength="4" class="year-quick-input" placeholder="AAAA" value="${escapeHtml(curYear)}" data-album-path="${escapeHtml(alb.path)}" title="Corriger l'année de sortie (Appuyez sur Entrée ou cliquez ✓ pour valider)">
                    <button type="button" class="btn-year-magic-detect" data-album-path="${escapeHtml(alb.path)}" title="Détecter l'année officielle (MusicBrainz / iTunes)">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("single", 13) : ""}</button>
                    <button type="button" class="btn-year-quick-save" title="Enregistrer l'année">✓</button>
                </div>
            </td>
            <td>
                ${genreBadgeHtml}
            </td>
            <td>
                <div class="genre-quick-unit-wrap">
                    <input type="text" class="genre-quick-input" placeholder="Nouveau genre..." list="genre-batch-datalist" value="${escapeHtml(curGenre)}" data-album-path="${escapeHtml(alb.path)}">
                    <button type="button" class="btn-genre-quick-save" title="Enregistrer le genre pour cet album en 1 clic">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>
                        <span>OK</span>
                    </button>
                </div>
            </td>
        `;

        const chk = tr.querySelector(".genre-batch-row-checkbox");
        if (chk) {
            chk.addEventListener("change", () => {
                if (chk.checked) {
                    window.genreBatchSelectedPaths.add(alb.path);
                    tr.classList.add("selected");
                } else {
                    window.genreBatchSelectedPaths.delete(alb.path);
                    tr.classList.remove("selected");
                }
                updateGenreBatchSelectionUI();
            });
        }

        // Gestion de la saisie / détection unitaire d'année
        const quickYearInput = tr.querySelector(".year-quick-input");
        const magicYearBtn = tr.querySelector(".btn-year-magic-detect");
        const quickYearSaveBtn = tr.querySelector(".btn-year-quick-save");

        const saveYear = async (val, isMagic = false) => {
            const cleanY = (val || "").trim();
            if (!cleanY) {
                showToast("Veuillez saisir une année à 4 chiffres (ex: 2000).", "warning");
                return;
            }
            if (quickYearSaveBtn) {
                quickYearSaveBtn.disabled = true;
                quickYearSaveBtn.textContent = "...";
            }
            try {
                const res = await fetch("/api/albums/batch-tags", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ albums: [alb.path], year: cleanY })
                });
                const d = await res.json();
                if (!res.ok || !d.success) throw new Error(d.detail || "Erreur enregistrement année");
                alb.year = cleanY;
                if (window.AudioPlayer && typeof window.AudioPlayer.invalidateAlbumCache === "function") {
                    window.AudioPlayer.invalidateAlbumCache(alb.path);
                }
                if (quickYearInput) {
                    quickYearInput.value = cleanY;
                    quickYearInput.classList.add("updated-highlight");
                    setTimeout(() => quickYearInput.classList.remove("updated-highlight"), 1500);
                }
                if (isMagic) {
                    showToast(`Année officielle ${cleanY} détectée et enregistrée pour "${alb.title || 'album'}" !`, "success");
                } else {
                    showToast(`Année ${cleanY} enregistrée pour "${alb.title || 'album'}"`, "success");
                }
            } catch (err) {
                showToast(`Erreur : ${err.message}`, "error");
            } finally {
                if (quickYearSaveBtn) {
                    quickYearSaveBtn.disabled = false;
                    quickYearSaveBtn.textContent = "✓";
                }
            }
        };

        if (quickYearSaveBtn && quickYearInput) {
            quickYearSaveBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                saveYear(quickYearInput.value, false);
            });
            quickYearInput.addEventListener("click", (e) => e.stopPropagation());
            quickYearInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    saveYear(quickYearInput.value, false);
                }
            });
        }

        if (magicYearBtn && quickYearInput) {
            magicYearBtn.addEventListener("click", async (e) => {
                e.stopPropagation();
                magicYearBtn.disabled = true;
                magicYearBtn.innerHTML = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 13) : "...";
                try {
                    const res = await fetch("/api/album/detect-year", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            album: alb.title || "",
                            artist: alb.artist || ""
                        })
                    });
                    const d = await res.json();
                    if (!res.ok || !d.success || !d.year) {
                        throw new Error(d.message || "Année officielle introuvable.");
                    }
                    quickYearInput.value = d.year;
                    await saveYear(d.year, true);
                } catch (err) {
                    showToast(`Détection : ${err.message}`, "warning");
                } finally {
                    magicYearBtn.disabled = false;
                    magicYearBtn.innerHTML = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("single", 13) : "";
                }
            });
        }

        // Gestion de la saisie unitaire de genre
        const quickInput = tr.querySelector(".genre-quick-input");
        const quickSaveBtn = tr.querySelector(".btn-genre-quick-save");
        if (quickSaveBtn && quickInput) {
            const doQuickSave = async () => {
                const newG = quickInput.value.trim();
                if (!newG) {
                    showToast("Veuillez saisir un genre.", "warning");
                    return;
                }
                quickSaveBtn.disabled = true;
                quickSaveBtn.innerHTML = `...`;
                try {
                    const res = await fetch("/api/albums/batch-tags", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ albums: [alb.path], genre: newG })
                    });
                    const d = await res.json();
                    if (!res.ok || !d.success) throw new Error(d.detail || "Erreur de mise à jour");

                    alb.genre = newG;
                    if (window.AudioPlayer && typeof window.AudioPlayer.invalidateAlbumCache === "function") {
                        window.AudioPlayer.invalidateAlbumCache(alb.path);
                    }
                    showToast(`Genre "${newG}" appliqué à "${alb.title || 'album'}"`, "success");
                    updateGenreScopeBadges();
                    populateGenreBatchDatalistAndChips();
                    renderGenreBatchTable();
                } catch (err) {
                    showToast(`Erreur : ${err.message}`, "error");
                    quickSaveBtn.disabled = false;
                    quickSaveBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg> <span>OK</span>`;
                }
            };

            quickSaveBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                doQuickSave();
            });

            quickInput.addEventListener("click", (e) => {
                e.stopPropagation();
            });

            quickInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    doQuickSave();
                }
            });
        }

        fragment.appendChild(tr);
    });

    tbody.innerHTML = "";
    tbody.appendChild(fragment);
    updateGenreBatchSelectionUI();
}

function updateGenreBatchSelectionUI() {
    const selCount = window.genreBatchSelectedPaths.size;
    const countSpan = document.getElementById("genre-batch-selected-count");
    if (countSpan) countSpan.textContent = selCount;

    const targetArtistInput = document.getElementById("batch-target-artist-input");
    const targetGenreInput = document.getElementById("genre-batch-target-input");
    const targetYearInput = document.getElementById("batch-target-year-input");

    const targetArtist = (targetArtistInput ? targetArtistInput.value : "").trim();
    const targetGenre = (targetGenreInput ? targetGenreInput.value : "").trim();
    const targetYear = (targetYearInput ? targetYearInput.value : "").trim();

    const hasAnyTag = !!(targetArtist || targetGenre || targetYear);

    const applyBtn = document.getElementById("genre-batch-apply-btn");
    if (applyBtn) {
        applyBtn.disabled = (selCount === 0 || !hasAnyTag);
        applyBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg> <span>Appliquer (${selCount})</span>`;
    }

    const batchDetectYearsBtn = document.getElementById("batch-detect-years-btn");
    if (batchDetectYearsBtn) {
        batchDetectYearsBtn.disabled = (selCount === 0);
    }
    const batchDetectCount = document.getElementById("batch-detect-count");
    if (batchDetectCount) {
        batchDetectCount.textContent = selCount;
    }

    const masterChk = document.getElementById("genre-batch-master-checkbox");
    if (masterChk) {
        const visibleAlbums = getFilteredGenreBatchAlbums();
        if (visibleAlbums.length === 0) {
            masterChk.checked = false;
            masterChk.indeterminate = false;
        } else {
            const visibleSelectedCount = visibleAlbums.filter(a => window.genreBatchSelectedPaths.has(a.path)).length;
            masterChk.checked = (visibleSelectedCount > 0 && visibleSelectedCount === visibleAlbums.length);
            masterChk.indeterminate = (visibleSelectedCount > 0 && visibleSelectedCount < visibleAlbums.length);
        }
    }
}

async function applyGenreBatch() {
    const targetArtistInput = document.getElementById("batch-target-artist-input");
    const targetGenreInput = document.getElementById("genre-batch-target-input");
    const targetYearInput = document.getElementById("batch-target-year-input");

    const targetArtist = (targetArtistInput ? targetArtistInput.value : "").trim();
    const targetGenre = (targetGenreInput ? targetGenreInput.value : "").trim();
    const targetYear = (targetYearInput ? targetYearInput.value : "").trim();

    if (!targetArtist && !targetGenre && !targetYear) {
        showToast("Veuillez renseigner au moins un Artiste, un Genre ou une Année à appliquer.", "warning");
        if (targetArtistInput) targetArtistInput.focus();
        return;
    }
    const paths = Array.from(window.genreBatchSelectedPaths);
    if (paths.length === 0) {
        showToast("Veuillez cocher au moins un album.", "warning");
        return;
    }

    const applyBtn = document.getElementById("genre-batch-apply-btn");
    if (applyBtn) {
        applyBtn.disabled = true;
        applyBtn.innerHTML = `<span>Application en cours (${paths.length} albums)...</span>`;
    }

    try {
        const payload = {
            albums: paths,
            artist: targetArtist || null,
            genre: targetGenre || null,
            year: targetYear || null
        };
        const res = await fetch("/api/albums/batch-tags", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
            throw new Error(data.detail || "Erreur lors de l'application des tags");
        }

        const pathSet = new Set(paths);
        (window.genreBatchAlbums || []).forEach(alb => {
            if (pathSet.has(alb.path)) {
                if (targetArtist) alb.artist = targetArtist;
                if (targetGenre) alb.genre = targetGenre;
                if (targetYear) alb.year = targetYear;
            }
        });

        const modifiedLabels = [];
        if (targetArtist) modifiedLabels.push(`Artiste "${targetArtist}"`);
        if (targetGenre) modifiedLabels.push(`Genre "${targetGenre}"`);
        if (targetYear) modifiedLabels.push(`Année "${targetYear}"`);

        showToast(`${modifiedLabels.join(", ")} appliqué avec succès à ${data.updated_albums_count} album(s) !`, "success");

        if (window.AudioPlayer && typeof window.AudioPlayer.invalidateAlbumCache === "function") {
            window.AudioPlayer.invalidateAlbumCache();
        }

        window.genreBatchSelectedPaths.clear();
        updateGenreScopeBadges();
        populateGenreBatchDatalistAndChips();
        renderGenreBatchTable();
    } catch (err) {
        showToast(`Erreur : ${err.message}`, "error");
    } finally {
        if (applyBtn) {
            applyBtn.disabled = false;
        }
        updateGenreBatchSelectionUI();
    }
}

async function batchDetectOfficialYears() {
    const paths = Array.from(window.genreBatchSelectedPaths);
    if (paths.length === 0) {
        showToast("Veuillez cocher au moins un album pour détecter les années.", "warning");
        return;
    }

    const detectBtn = document.getElementById("batch-detect-years-btn");
    if (detectBtn) {
        detectBtn.disabled = true;
        detectBtn.textContent = `Détection (0/${paths.length})...`;
    }

    let successCount = 0;
    try {
        for (let i = 0; i < paths.length; i++) {
            const albPath = paths[i];
            const alb = (window.genreBatchAlbums || []).find(a => a.path === albPath);
            if (!alb) continue;

            if (detectBtn) {
                detectBtn.textContent = `Détection (${i + 1}/${paths.length})...`;
            }

            try {
                const res = await fetch("/api/album/detect-year", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ album: alb.title || "", artist: alb.artist || "" })
                });
                const d = await res.json();
                if (d.success && d.year) {
                    await fetch("/api/albums/batch-tags", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ albums: [alb.path], year: d.year })
                    });
                    alb.year = d.year;
                    successCount++;
                }
            } catch (itemErr) {
                console.warn(`Erreur détection année pour ${alb.title}:`, itemErr);
            }
        }

        if (successCount > 0) {
            if (window.AudioPlayer && typeof window.AudioPlayer.invalidateAlbumCache === "function") {
                window.AudioPlayer.invalidateAlbumCache();
            }
            showToast(`Années officielles détectées et appliquées avec succès pour ${successCount}/${paths.length} album(s) !`, "success");
            renderGenreBatchTable();
        } else {
            showToast("Aucune année officielle n'a pu être détectée pour la sélection.", "info");
        }
    } catch (err) {
        showToast(`Erreur lors de la détection des années : ${err.message}`, "error");
    } finally {
        if (detectBtn) {
            detectBtn.disabled = false;
            detectBtn.textContent = `Années officielles (${window.genreBatchSelectedPaths.size})`;
        }
        updateGenreBatchSelectionUI();
    }
}


// Exports globaux

// =========================================================================
// Galerie des Jaquettes (Onglet Jaquettes dans Uniformiser & Éditer)
// =========================================================================
window.coversGalleryAlbums = [];
window.coversGalleryFilterScope = "all";
window.coversGallerySearchQuery = "";
let _coversGalleryInitialized = false;

function initCoversGalleryUI() {
    if (_coversGalleryInitialized) return;
    _coversGalleryInitialized = true;

    const searchInput = document.getElementById("covers-gallery-search");
    if (searchInput) {
        searchInput.addEventListener("input", (e) => {
            window.coversGallerySearchQuery = e.target.value.trim().toLowerCase();
            renderCoversGallery();
        });
    }

    const refreshBtn = document.getElementById("covers-gallery-refresh-btn");
    if (refreshBtn) {
        refreshBtn.addEventListener("click", () => {
            loadCoversGalleryAlbums(true);
        });
    }

    const scopeBtns = document.querySelectorAll("#covers-gallery-scope-group .genre-scope-btn");
    scopeBtns.forEach(btn => {
        btn.addEventListener("click", () => {
            scopeBtns.forEach(b => b.classList.remove("active"));
            btn.classList.add("active");
            window.coversGalleryFilterScope = btn.getAttribute("data-scope") || "all";
            renderCoversGallery();
        });
    });
}

async function loadCoversGalleryAlbums(forceRefresh = false) {
    const loadingEl = document.getElementById("covers-gallery-loading");
    const emptyEl = document.getElementById("covers-gallery-empty");
    const gridEl = document.getElementById("covers-gallery-grid");

    if (!window.coversGalleryAlbums || window.coversGalleryAlbums.length === 0) {
        if (loadingEl) loadingEl.style.display = "flex";
        if (emptyEl) emptyEl.style.display = "none";
        if (gridEl) gridEl.innerHTML = "";
    }

    try {
        const res = await fetch(`/api/library/albums?source=library&_t=${Date.now()}`);
        if (!res.ok) throw new Error("Erreur chargement discothèque");
        const data = await res.json();
        window.coversGalleryAlbums = data.albums || [];

        // Mettre à jour les compteurs
        const total = window.coversGalleryAlbums.length;
        const countBadge = document.getElementById("editor-covers-count-badge");
        if (countBadge) countBadge.textContent = total;

        const countAll = document.getElementById("covers-filter-count-all");
        if (countAll) countAll.textContent = total;

        const hasCount = window.coversGalleryAlbums.filter(a => a.has_cover).length;
        const missingCount = total - hasCount;

        const countHas = document.getElementById("covers-filter-count-has");
        if (countHas) countHas.textContent = hasCount;

        const countMissing = document.getElementById("covers-filter-count-missing");
        if (countMissing) countMissing.textContent = missingCount;

        renderCoversGallery();
    } catch (err) {
        console.error("Erreur chargement albums galerie jaquettes:", err);
        showToast("Impossible de charger les albums de la collection.", "danger");
    } finally {
        if (loadingEl) loadingEl.style.display = "none";
    }
}

function renderCoversGallery() {
    const gridEl = document.getElementById("covers-gallery-grid");
    const emptyEl = document.getElementById("covers-gallery-empty");
    if (!gridEl) return;

    gridEl.innerHTML = "";

    const query = window.coversGallerySearchQuery || "";
    const scope = window.coversGalleryFilterScope || "all";

    const filtered = (window.coversGalleryAlbums || []).filter(alb => {
        // Filtre de portée
        if (scope === "has" && !alb.has_cover) return false;
        if (scope === "missing" && alb.has_cover) return false;

        // Filtre de recherche texte
        if (query) {
            const str = `${alb.title || ""} ${alb.artist || ""} ${alb.album_name || ""} ${alb.album_artist || ""}`.toLowerCase();
            if (!str.includes(query)) return false;
        }
        return true;
    });

    if (filtered.length === 0) {
        if (emptyEl) emptyEl.style.display = "block";
        return;
    } else {
        if (emptyEl) emptyEl.style.display = "none";
    }

    filtered.forEach(alb => {
        const card = document.createElement("div");
        card.className = "cover-gallery-card";
        card.setAttribute("data-path", alb.path);

        const albumTitle = alb.title || alb.album_name || "Sans titre";
        const albumArtist = alb.artist || alb.album_artist || "Artiste inconnu";
        const coverSrc = alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}${alb.mtime ? `&v=${Math.floor(alb.mtime)}` : ''}`;

        const metaParts = [];
        if (alb.year) metaParts.push(alb.year);
        if (alb.tracks_count) metaParts.push(`${alb.tracks_count} pistes`);
        const metaStr = metaParts.join(" • ");

        card.innerHTML = `
            <div class="cover-gallery-thumb-wrap">
                <img class="cover-gallery-thumb" src="${coverSrc}" alt="${escapeHtml(albumTitle)}" loading="lazy" onerror="window.handleCoverError ? window.handleCoverError(this) : (this.src='/static/placeholder-cover.svg');">
                <div class="cover-gallery-overlay">
                    <span class="cover-gallery-hover-action">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>
                        Changer jaquette
                    </span>
                </div>
            </div>
            <div class="cover-gallery-info">
                <div class="cover-gallery-title" title="${escapeHtml(albumTitle)}">${escapeHtml(albumTitle)}</div>
                <div class="cover-gallery-artist" title="${escapeHtml(albumArtist)}">${escapeHtml(albumArtist)}</div>
                ${metaStr ? `<div class="cover-gallery-meta">${escapeHtml(metaStr)}</div>` : ""}
            </div>
        `;

        // Clic sur l'album -> Déclenche immédiatement la modale de changement de jaquette multi-sources
        card.addEventListener("click", () => {
            openCoverSearchModalForAlbum(alb);
        });

        gridEl.appendChild(card);
    });
}

function openCoverSearchModalForAlbum(alb) {
    if (!alb || !alb.path) return;

    if (window.openCoverSearchModal) {
        window.openCoverSearchModal(null, alb);
    }
}

window.openCoverSearchModalForAlbum = openCoverSearchModalForAlbum;
window.initCoversGalleryUI = initCoversGalleryUI;
window.loadCoversGalleryAlbums = loadCoversGalleryAlbums;
window.renderCoversGallery = renderCoversGallery;


// =========================================================
// Exports globaux (Lot Genres/Tags/Années & Galerie Jaquettes)
// =========================================================
window.initGenreBatchUI = initGenreBatchUI;
window.setGenreBatchScope = setGenreBatchScope;
window.loadGenreBatchAlbums = loadGenreBatchAlbums;
window.applyGenreBatch = applyGenreBatch;
window.applyBatchTags = applyGenreBatch;
window.batchDetectOfficialYears = batchDetectOfficialYears;
window.openCoverSearchModalForAlbum = openCoverSearchModalForAlbum;
window.initCoversGalleryUI = initCoversGalleryUI;
window.loadCoversGalleryAlbums = loadCoversGalleryAlbums;
window.renderCoversGallery = renderCoversGallery;
