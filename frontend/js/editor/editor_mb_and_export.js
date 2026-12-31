// =========================================================
// SoundStash - Module Éditeur / MusicBrainz, Genre & Export
// Modale MusicBrainz, détection iTunes/MB, export individuel/vidéo/groupé
// =========================================================

function setupEditorMusicBrainzAndGenre() {
    const mbLookupBtn = document.getElementById("musicbrainz-lookup-btn");

    // ── Tags Complets MusicBrainz (Magique avec aplatissement Multi-CD continu) ──
    const mbMagicBtn = document.getElementById("musicbrainz-magic-tag-btn");
    const mbModalBackdrop = document.getElementById("mb-select-modal-backdrop");
    const mbModalCloseBtn = document.getElementById("mb-select-modal-close-btn");
    const mbModalCancelBtn = document.getElementById("mb-select-modal-cancel-btn");
    const mbModalList = document.getElementById("mb-select-releases-list");
    const mbModalLoading = document.getElementById("mb-select-loading");
    const mbModalEmpty = document.getElementById("mb-select-empty");
    const mbModalSearchAlbum = document.getElementById("mb-modal-search-album");
    const mbModalSearchArtist = document.getElementById("mb-modal-search-artist");
    const mbModalSearchSubmit = document.getElementById("mb-modal-search-submit");

    function openMusicBrainzModal() {
        if (!mbModalBackdrop) return;
        mbModalBackdrop.style.display = "flex";
        requestAnimationFrame(() => {
            mbModalBackdrop.classList.add("active");
        });
    }

    function closeMusicBrainzModal() {
        if (!mbModalBackdrop) return;
        mbModalBackdrop.classList.remove("active");
        setTimeout(() => {
            if (!mbModalBackdrop.classList.contains("active")) {
                mbModalBackdrop.style.display = "none";
            }
        }, 220);
    }

    if (mbModalCloseBtn) mbModalCloseBtn.addEventListener("click", closeMusicBrainzModal);
    if (mbModalCancelBtn) mbModalCancelBtn.addEventListener("click", closeMusicBrainzModal);
    if (mbModalBackdrop) {
        mbModalBackdrop.addEventListener("click", (e) => {
            if (e.target === mbModalBackdrop) closeMusicBrainzModal();
        });
    }
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && mbModalBackdrop && mbModalBackdrop.classList.contains("active")) {
            e.preventDefault();
            e.stopPropagation();
            closeMusicBrainzModal();
        }
    });

    function renderMusicBrainzReleases(releases, expectedCount) {
        if (!mbModalList) return;
        mbModalList.innerHTML = "";

        if (!releases || releases.length === 0) {
            if (mbModalEmpty) {
                mbModalEmpty.textContent = "Aucune édition trouvée pour ces termes de recherche.";
                mbModalEmpty.style.display = "block";
            }
            return;
        }
        if (mbModalEmpty) mbModalEmpty.style.display = "none";

        releases.forEach(rel => {
            const card = document.createElement("div");
            card.style.cssText = "display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; cursor: pointer; transition: all 0.2s ease; gap: 12px;";
            card.onmouseover = () => { card.style.background = "rgba(137, 180, 250, 0.1)"; card.style.borderColor = "var(--accent)"; };
            card.onmouseout = () => { card.style.background = "rgba(255,255,255,0.03)"; card.style.borderColor = "rgba(255,255,255,0.08)"; };

            const isMatchCount = expectedCount > 0 && rel.track_count === expectedCount;
            const countBadge = isMatchCount
                ? `<span class="badge badge-success" style="font-size: 0.75rem;">✓ ${rel.track_count} pistes (Exact)</span>`
                : `<span class="badge badge-idle" style="font-size: 0.75rem;">${rel.track_count || "?"} pistes</span>`;

            const discsBadge = (rel.medium_count && rel.medium_count > 1)
                ? `<span class="badge badge-sm" style="background: rgba(245, 169, 127, 0.2); color: #f5a97f; font-size: 0.72rem;">${rel.medium_count} Disques réunis</span>`
                : "";

            card.innerHTML = `
                <div style="flex: 1; min-width: 0;">
                    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 4px;">
                        <strong style="color: var(--text); font-size: 0.95rem;">${escapeHtml(rel.title)}</strong>
                        ${countBadge}
                        ${discsBadge}
                        ${rel.year ? `<span class="text-muted" style="font-size: 0.8rem;">[${rel.year}]</span>` : ""}
                        ${rel.country ? `<span class="text-muted" style="font-size: 0.78rem;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("globe", 12) : ""} ${rel.country}</span>` : ""}
                    </div>
                    <div style="font-size: 0.82rem; color: var(--text-muted);">
                        Artiste : <strong>${escapeHtml(rel.artist)}</strong> ${rel.disambiguation ? `· <em>(${escapeHtml(rel.disambiguation)})</em>` : ""}
                    </div>
                </div>
                <button type="button" class="btn btn-primary btn-sm" style="white-space: nowrap; font-weight: 600;">
                    Appliquer
                </button>
            `;

            card.addEventListener("click", () => {
                applyMusicBrainzReleaseDetail(rel.id, rel.title);
            });

            mbModalList.appendChild(card);
        });
    }

    async function executeMusicBrainzSearch(albumVal, artistVal) {
        const currentRows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
        const trackCount = currentRows.length;

        if (mbModalLoading) mbModalLoading.style.display = "block";
        if (mbModalEmpty) mbModalEmpty.style.display = "none";
        if (mbModalList) mbModalList.innerHTML = "";

        try {
            const res = await fetch("/api/musicbrainz/search", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    album: albumVal,
                    artist: artistVal,
                    expected_track_count: trackCount
                })
            });
            if (!res.ok) {
                const errText = await res.text();
                showToast(`Erreur serveur (${res.status}) : ${errText.slice(0, 100)}`, "danger");
                if (mbModalEmpty) {
                    mbModalEmpty.textContent = `Erreur de recherche (${res.status})`;
                    mbModalEmpty.style.display = "block";
                }
                return [];
            }
            const data = await res.json();
            if (mbModalLoading) mbModalLoading.style.display = "none";

            if (!data.success || !data.releases || data.releases.length === 0) {
                if (mbModalEmpty) {
                    mbModalEmpty.textContent = data.message || "Aucune édition trouvée pour ces termes de recherche.";
                    mbModalEmpty.style.display = "block";
                }
                return [];
            }

            renderMusicBrainzReleases(data.releases, trackCount);
            return data.releases;
        } catch (err) {
            if (mbModalLoading) mbModalLoading.style.display = "none";
            if (mbModalEmpty) {
                mbModalEmpty.textContent = `Erreur : ${err.message}`;
                mbModalEmpty.style.display = "block";
            }
            showToast(`Erreur MusicBrainz : ${err.message}`, "danger");
            return [];
        }
    }

    if (mbModalSearchSubmit) {
        mbModalSearchSubmit.addEventListener("click", async () => {
            const alb = mbModalSearchAlbum ? mbModalSearchAlbum.value.trim() : "";
            const art = mbModalSearchArtist ? mbModalSearchArtist.value.trim() : "";
            if (!alb && !art) {
                showToast("Saisissez au moins un nom d'album ou un artiste.", "warning");
                return;
            }
            await executeMusicBrainzSearch(alb, art);
        });
    }

    const handleSearchKeydown = (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            if (mbModalSearchSubmit) mbModalSearchSubmit.click();
        }
    };
    if (mbModalSearchAlbum) mbModalSearchAlbum.addEventListener("keydown", handleSearchKeydown);
    if (mbModalSearchArtist) mbModalSearchArtist.addEventListener("keydown", handleSearchKeydown);

    async function applyMusicBrainzReleaseDetail(releaseId, releaseTitleFallback) {
        if (!releaseId) return;
        closeMusicBrainzModal();
        if (mbMagicBtn) {
            mbMagicBtn.disabled = true;
            mbMagicBtn.innerHTML = `<span>Application des tags...</span>`;
        }
        showToast("Récupération des tags officiels et featurings...", "info");

        try {
            const albumNameVal = document.getElementById("edit-album-name")?.value.trim() || "";
            const artistVal = document.getElementById("edit-album-artist")?.value.trim() || "";

            const res = await fetch("/api/musicbrainz/release-detail", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    release_id: releaseId,
                    album_fallback: albumNameVal,
                    artist_fallback: artistVal
                })
            });
            if (!res.ok) {
                const errText = await res.text();
                showToast(`Erreur serveur (${res.status}) : ${errText.slice(0, 100)}`, "danger");
                return;
            }
            const data = await res.json();
            if (!data.success) {
                showToast(data.message || "Impossible de récupérer les détails de cette édition.", "warning");
                return;
            }

            let modifiedCount = 0;

            // 1. Mettre à jour l'artiste et le nom d'album si vides ou différents
            const albumInput = document.getElementById("edit-album-name");
            if (albumInput && data.title) {
                if (albumInput.value.trim() !== data.title) {
                    albumInput.value = data.title;
                    albumInput.classList.add("input-highlight");
                    setTimeout(() => albumInput.classList.remove("input-highlight"), 1200);
                    modifiedCount++;
                }
            }

            const artistInput = document.getElementById("edit-album-artist");
            if (artistInput && data.artist) {
                if (artistInput.value.trim() !== data.artist) {
                    artistInput.value = data.artist;
                    artistInput.classList.add("input-highlight");
                    setTimeout(() => artistInput.classList.remove("input-highlight"), 1200);
                    modifiedCount++;
                }
                artistInput.dataset.prevAlbumArtist = data.artist;
            }

            // 2. Année (YYYY)
            const yearInput = document.getElementById("edit-album-year");
            if (yearInput && data.year) {
                if (yearInput.value.trim() !== data.year) {
                    yearInput.value = data.year;
                    yearInput.classList.add("input-highlight");
                    setTimeout(() => yearInput.classList.remove("input-highlight"), 1200);
                    modifiedCount++;
                }
            }

            // 3. Genre (détecté ou complété)
            const genreInput = document.getElementById("edit-album-genre");
            if (genreInput && data.genre) {
                if (!genreInput.value.trim() || genreInput.value.trim() !== data.genre) {
                    genreInput.value = data.genre;
                    genreInput.classList.add("input-highlight");
                    setTimeout(() => genreInput.classList.remove("input-highlight"), 1200);
                    modifiedCount++;
                }
                genreInput.dataset.prevGlobalGenre = data.genre;
            }

            // 4. Mettre à jour les pistes dans le tableau : numérotation séquentielle continue (multi-CD aplatis !)
            const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
            const mbTracks = data.tracks || [];

            console.log(`[MusicBrainz] Détails reçus pour '${data.title}' de '${data.artist}' (${data.tracks?.length || 0} pistes, ${rows.length} lignes dans le tableau). modifiedCount initial=0`);

            rows.forEach((row, idx) => {
                const mbTrk = mbTracks[idx];
                const seqNum = String(idx + 1).padStart(2, "0");

                // Mettre à jour le badge de numéro de piste
                const numBadge = row.querySelector(".track-num-badge");
                if (numBadge) {
                    numBadge.textContent = seqNum;
                }
                row.setAttribute("data-track-num", seqNum);

                // Titre
                const titleInput = row.querySelector(".track-title-input");
                if (titleInput && mbTrk && mbTrk.title) {
                    if (titleInput.value.trim() !== mbTrk.title) {
                        titleInput.value = mbTrk.title;
                        titleInput.classList.add("input-highlight");
                        setTimeout(() => titleInput.classList.remove("input-highlight"), 1200);
                        modifiedCount++;
                    }
                }

                // Artiste de piste (avec featurings exacts)
                const trkArtistInput = row.querySelector(".track-artist-input");
                if (trkArtistInput) {
                    const targetArt = (mbTrk && mbTrk.artist) ? mbTrk.artist : (data.artist || artistInput?.value.trim());
                    if (targetArt && trkArtistInput.value.trim() !== targetArt) {
                        trkArtistInput.value = targetArt;
                        trkArtistInput.classList.add("input-highlight");
                        setTimeout(() => trkArtistInput.classList.remove("input-highlight"), 1200);
                        modifiedCount++;
                    }
                }

                // Genre de piste
                const trkGenreInput = row.querySelector(".track-genre-input");
                if (trkGenreInput && data.genre) {
                    if (trkGenreInput.dataset.customGenre !== "1") {
                        trkGenreInput.value = data.genre;
                        trkGenreInput.dataset.customGenre = "0";
                    }
                }
            });

            markEditorDirty();
            saveCurrentEditorDraft();

            const discNotice = (data.total_tracks && data.total_tracks !== rows.length)
                ? ` (Attention : l'édition officielle compte ${data.total_tracks} pistes, votre dossier en contient ${rows.length})`
                : "";

            if (modifiedCount > 0) {
                showToast(`MusicBrainz : ${modifiedCount} champ(s) mis à jour sur ${rows.length} pistes.${discNotice}`, "success");
            } else {
                showToast(`MusicBrainz : Les tags appliqués correspondent déjà à votre saisie.${discNotice}`, "info");
            }
        } catch (err) {
            showToast(`Erreur application tags MusicBrainz : ${err.message}`, "danger");
        } finally {
            if (mbMagicBtn) {
                mbMagicBtn.disabled = false;
                mbMagicBtn.innerHTML = `
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M7.5 5.6L5 7l1.4-2.5L5 2l2.5 1.4L10 2l-1.4 2.5L10 7 7.5 5.6zm12 9.8L22 14l-1.4 2.5L22 19l-2.5-1.4L17 19l1.4-2.5L17 14l2.5 1.4zM22 2l-2.5 1.4L17 2l1.4 2.5L17 7l2.5-1.4L22 7l-1.4-2.5L22 2zm-7.63 5.29c-.39-.39-1.02-.39-1.41 0L1.29 18.96c-.39.39-.39 1.02 0 1.41l2.34 2.34c.39.39 1.02.39 1.41 0L16.7 11.05c.39-.39.39-1.02 0-1.41l-2.33-2.35zm-1.06 3.53l-1.41-1.41 1.41-1.41 1.41 1.41-1.41 1.41z"/></svg>
                    <span>Tags MusicBrainz</span>
                `;
            }
        }
    }

    if (mbMagicBtn) {
        mbMagicBtn.addEventListener("click", async () => {
            const albumNameVal = document.getElementById("edit-album-name")?.value.trim() || "";
            const artistVal = document.getElementById("edit-album-artist")?.value.trim() || "";

            if (!albumNameVal && !artistVal) {
                showToast("Renseignez au moins le nom de l'album ou l'artiste dans l'éditeur.", "warning");
                return;
            }

            // Pré-remplir la barre de recherche intégrée à la modale
            if (mbModalSearchAlbum) mbModalSearchAlbum.value = albumNameVal;
            if (mbModalSearchArtist) mbModalSearchArtist.value = artistVal;

            mbMagicBtn.disabled = true;
            const origHtml = mbMagicBtn.innerHTML;
            mbMagicBtn.innerHTML = `<span>Recherche MusicBrainz...</span>`;

            try {
                // Ouvrir immédiatement la modale avec retour visuel
                openMusicBrainzModal();
                const releases = await executeMusicBrainzSearch(albumNameVal, artistVal);

                // S'il n'y a qu'un résultat unique, on peut l'appliquer immédiatement
                if (releases && releases.length === 1) {
                    await applyMusicBrainzReleaseDetail(releases[0].id, releases[0].title);
                }
            } catch (err) {
                showToast(`Erreur MusicBrainz : ${err.message}`, "danger");
            } finally {
                mbMagicBtn.disabled = false;
                mbMagicBtn.innerHTML = origHtml;
            }
        });
    }

    // ── Lookup MusicBrainz feat. (Bouton secondaire) ──────────────────────────
    if (mbLookupBtn) {
        mbLookupBtn.addEventListener("click", async () => {
            const album = document.getElementById("edit-album-name").value.trim();
            const artist = document.getElementById("edit-album-artist").value.trim();
            if (!album || !artist) {
                showToast("Renseignez d'abord l'album et l'artiste dans l'éditeur.", "warning");
                return;
            }

            mbLookupBtn.disabled = true;
            const origText = mbLookupBtn.innerHTML;
            mbLookupBtn.textContent = "MusicBrainz...";

            try {
                const res = await fetch("/api/musicbrainz/lookup", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ album, artist })
                });
                const data = await res.json();

                if (!data.success) {
                    showToast(data.message || "Aucun résultat MusicBrainz.", "warning");
                    return;
                }

                // Appliquer les crédits aux champs Artiste des pistes du tableau
                const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
                let updatedCount = 0;
                rows.forEach((row, idx) => {
                    const position = String(idx + 1);
                    const mbArtist = data.track_credits[position];
                    if (!mbArtist) return;

                    const artistInput = row.querySelector(".track-artist-input");
                    if (artistInput && artistInput.value.trim() !== mbArtist) {
                        artistInput.value = mbArtist;
                        artistInput.classList.add("input-highlight");
                        setTimeout(() => artistInput.classList.remove("input-highlight"), 1200);
                        updatedCount++;
                    }
                });

                if (updatedCount > 0) {
                    markEditorDirty();
                    showToast(`MusicBrainz : ${updatedCount} artiste(s) de piste mis à jour.`, "success");
                } else {
                    showToast(`MusicBrainz : album trouvé (${data.release_title}), aucun artiste différent détecté.`, "info");
                }
            } catch (err) {
                showToast("Erreur lors de la recherche MusicBrainz : " + err.message, "danger");
            } finally {
                mbLookupBtn.disabled = false;
                mbLookupBtn.innerHTML = origText;
            }
        });
    }


    const detectGenreBtn = document.getElementById("detect-genre-btn");
    if (detectGenreBtn) {
        detectGenreBtn.addEventListener("click", async () => {
            const album = document.getElementById("edit-album-name")?.value.trim() || "";
            let artist = document.getElementById("edit-album-artist")?.value.trim() || "";

            // Si l'artiste est générique (Various Artists / Playlist), chercher avec le premier artiste de piste
            if (!artist || artist === "Various Artists" || artist === "Artiste inconnu") {
                const firstTrackArtist = document.querySelector("#tracks-table-body .track-artist-input")?.value.trim();
                if (firstTrackArtist) artist = firstTrackArtist;
            }

            if (!artist && !album) {
                showToast("Renseignez au moins l'artiste ou l'album pour rechercher le genre.", "warning");
                return;
            }

            detectGenreBtn.disabled = true;
            const origHtml = detectGenreBtn.innerHTML;
            detectGenreBtn.innerHTML = `<span class="spinner" style="display:inline-block;width:13px;height:13px;border-width:2px;"></span>`;

            try {
                const isAlbum = album && !album.toLowerCase().includes("[playlist]") && album !== "Singles & Rips";
                const searchTitle = isAlbum ? album : (document.querySelector("#tracks-table-body .track-title-input")?.value.trim() || album);
                const res = await fetch(`/api/genre/detect?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(searchTitle)}&is_album=${isAlbum}`);
                const data = await res.json();

                if (data.success && data.genre) {
                    const genreInput = document.getElementById("edit-album-genre");
                    if (genreInput) {
                        genreInput.value = data.genre;
                        if (typeof propagateEditorGlobalGenreToTracks === "function") {
                            propagateEditorGlobalGenreToTracks(data.genre);
                        }
                        genreInput.classList.add("input-highlight");
                        setTimeout(() => genreInput.classList.remove("input-highlight"), 1200);
                        markEditorDirty();
                    }
                    showToast(`Genre officiel détecté : « ${data.genre} »`, "success");
                } else {
                    showToast("Aucun genre officiel trouvé via iTunes / MusicBrainz pour cet artiste/album.", "info");
                }
            } catch (err) {
                showToast("Erreur détection de genre : " + err.message, "danger");
            } finally {
                detectGenreBtn.disabled = false;
                detectGenreBtn.innerHTML = origHtml;
            }
        });
    }

    const applyGenreToAllBtn = document.getElementById("apply-genre-to-all-btn");
    if (applyGenreToAllBtn) {
        applyGenreToAllBtn.addEventListener("click", () => {
            const genEl = document.getElementById("edit-album-genre");
            const globalGenre = genEl ? genEl.value.trim() : "";
            if (!globalGenre) {
                showToast("Veuillez d'abord renseigner un genre global.", "warning");
                return;
            }
            const trackGenreInputs = document.querySelectorAll("#tracks-table-body .track-genre-input");
            if (trackGenreInputs.length === 0) {
                showToast("Aucune piste chargée dans le tableau.", "warning");
                return;
            }
            trackGenreInputs.forEach(input => {
                input.value = globalGenre;
                input.dataset.customGenre = "0";
                input.classList.add("input-highlight");
                setTimeout(() => input.classList.remove("input-highlight"), 600);
            });
            if (genEl) genEl.dataset.prevGlobalGenre = globalGenre;
            markEditorDirty();
            showToast(`Genre « ${globalGenre} » appliqué aux ${trackGenreInputs.length} pistes !`, "success");
        });
    }

}

function setupEditorExportActions() {
    const openExportModalBtn = document.getElementById("open-export-modal-btn");
    const directVideoExportBtn = document.getElementById("direct-video-export-btn");
    const confirmExportBtn = document.getElementById("confirm-export-btn");
    const cancelExportBtn = document.getElementById("cancel-export-btn");
    const exportPanel = document.getElementById("export-panel");
    const browseExportBtn = document.getElementById("browse-export-btn");

    if (browseExportBtn) {
        browseExportBtn.addEventListener("click", () => browseFolder("export-dir-input"));
    }

    if (directVideoExportBtn) {
        directVideoExportBtn.addEventListener("click", async () => {
            if (window.editorSourceMode !== "temp") {
                return;
            }
            if (!currentAlbumPath) {
                await showModalAlert("Aucun élément sélectionné", "Veuillez d'abord sélectionner ou télécharger une vidéo.", "warning");
                return;
            }

            releaseMediaHandlesForPath(currentAlbumPath);

            const albumArtist = document.getElementById("edit-album-artist").value.trim() || "Artiste Inconnu";
            const albumName = "Vidéos";

            // Récupérer les pistes avec titres nettoyés (sans préfixe de numérotation)
            const customTracks = [];
            document.querySelectorAll("#tracks-table-body tr[data-filename]").forEach(row => {
                const filename = row.getAttribute("data-filename");
                const titleInput = row.querySelector(".track-title-input");
                const artistInput = row.querySelector(".track-artist-input");
                if (filename) {
                    let titleVal = (titleInput ? titleInput.value.trim() : "") || filename.replace(/\.[^/.]+$/, "");
                    titleVal = cleanVideoTitleFromArtist(titleVal, albumArtist);
                    customTracks.push({
                        filename: filename,
                        title: titleVal,
                        artist: albumArtist, // Toujours l'artiste du champ unique en haut
                        track_number: "" // Strictement aucun numéro de piste pour les vidéos
                    });
                }
            });

            const targetBase = currentConfig.video_export_dir || currentConfig.video_library_dir || "";
            if (!targetBase) {
                await showModalAlert(
                    "Dossier Vidéothèque introuvable",
                    "Le dossier de votre Vidéothèque n'est pas configuré. Veuillez vérifier les Paramètres.",
                    "warning"
                );
                return;
            }

            const originalBtnHtml = directVideoExportBtn.innerHTML;
            directVideoExportBtn.disabled = true;
            directVideoExportBtn.textContent = "Rangement dans la Vidéothèque...";

            const targetVideoType = currentAlbumManualType || null;
            const clearVideoTypeOverride = Boolean(window.editorAlbumTypeTouched && !currentAlbumManualType);

            try {
                // Étape 1 : Sauvegarde transparente des tags (sans numérotation) et renommage propre
                let videoRetagSucceeded = false;
                const retagRes = await fetch("/api/album/retag", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        album_dir: currentAlbumPath,
                        custom_album: albumName,
                        custom_artist: albumArtist,
                        custom_tracks: customTracks,
                        custom_album_type: targetVideoType,
                        clear_type_override: clearVideoTypeOverride
                    })
                });
                try {
                    const retagData = await retagRes.json();
                    if (retagRes.ok && retagData && retagData.success) {
                        videoRetagSucceeded = true;
                        if (retagData.album_dir) {
                            currentAlbumPath = retagData.album_dir;
                        }
                    }
                } catch (_) {}

                // Étape 2 : Exportation directe dans la Vidéothèque (sans relancer kid3-cli si retag vient de réussir)
                const res = await fetch("/api/album/export", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        album_dir: currentAlbumPath,
                        target_base_dir: targetBase,
                        delete_temp: true,
                        custom_album: albumName,
                        custom_artist: albumArtist,
                        custom_tracks: customTracks,
                        custom_album_type: targetVideoType,
                        is_concert: currentAlbumIsConcert,
                        is_spectacle: Boolean(window.currentAlbumIsSpectacle),
                        conflict_policy: "overwrite",
                        skip_uniformize: videoRetagSucceeded
                    })
                });

                let result;
                try {
                    result = await res.json();
                } catch (e) {
                    throw new Error(`Erreur serveur (${res.status} ${res.statusText})`);
                }

                if (res.ok && result.success) {
                    delete editorDirtyState[currentAlbumPath];

                    if (typeof loadLibrary === "function") loadLibrary();
                    if (typeof refreshAlbumNavList === "function") await refreshAlbumNavList();
                    if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();
                    if (window.CdRipperUI && typeof window.CdRipperUI.syncActiveStatus === "function") {
                        window.CdRipperUI.syncActiveStatus().catch(() => {});
                    }

                    if (window.AudioPlayer) {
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

                    if (tempAlbumsList.length > 0) {
                        currentAlbumIndex = Math.min(currentAlbumIndex, tempAlbumsList.length - 1);
                        await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path, false);
                    } else {
                        resetEditorState("Sas temporaire vide", "Toutes les vidéos et albums temporaires ont été intégrés.");
                    }

                    showToast(`Vidéo intégrée dans la Vidéothèque (${albumArtist})`, "success");
                } else {
                    await showModalAlert("Erreur d'exportation vidéo", result.message || "Erreur lors du rangement de la vidéo.", "danger");
                }
            } catch (err) {
                await showModalAlert("Erreur", err.message, "danger");
            } finally {
                directVideoExportBtn.disabled = false;
                directVideoExportBtn.innerHTML = originalBtnHtml;
            }
        });
    }

    let currentSmartDestInfo = null;

    function _collectEditorCustomTracksForExport() {
        const customTracks = [];
        const globalGenre = (document.getElementById("edit-album-genre")?.value || "").trim();
        const expertColsHidden = Boolean(document.getElementById("editor-tracks-table")?.classList.contains("hide-expert-cols"));
        const isMultiDisc = Boolean(document.getElementById("editor-multidisc-toggle")?.checked);
        const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
        rows.forEach((row, idx) => {
            const filename = row.getAttribute("data-filename");
            const numInput = row.querySelector(".editor-trk-num-input");
            const discInput = row.querySelector(".editor-trk-disc-input");
            const trackNum = (numInput && numInput.value.trim()) || row.getAttribute("data-track-num") || (idx + 1);
            const discNum = isMultiDisc
                ? Math.max(1, parseInt((discInput && discInput.value) || row.getAttribute("data-disc-num") || "1", 10) || 1)
                : 1;
            const titleInput = row.querySelector(".track-title-input");
            const artistInput = row.querySelector(".track-artist-input");
            const genreInput = row.querySelector(".track-genre-input");
            if (filename) {
                const isCustomGenre = Boolean(!expertColsHidden && genreInput && genreInput.dataset.customGenre === "1");
                customTracks.push({
                    filename: filename,
                    title: titleInput ? titleInput.value.trim() : "",
                    artist: artistInput ? artistInput.value.trim() : "",
                    genre: isCustomGenre ? genreInput.value.trim() : globalGenre,
                    track_genre_custom: isCustomGenre,
                    track_number: trackNum,
                    disc_number: discNum
                });
            }
        });
        return customTracks;
    }

    let _isIntegratingTempAlbum = false;

    async function integrateCurrentTempAlbumOneClick() {
        if (_isIntegratingTempAlbum) return;
        if (!currentAlbumPath) {
            showToast("Veuillez d'abord sélectionner un album dans le sas temporaire.", "warning");
            return;
        }

        const albumName = (document.getElementById("edit-album-name")?.value || "").trim();
        const albumArtist = (document.getElementById("edit-album-artist")?.value || "").trim();
        const year = (document.getElementById("edit-album-year")?.value || "").trim();
        const genre = (document.getElementById("edit-album-genre")?.value || "").trim();
        const isMultiDiscActive = Boolean(document.getElementById("editor-multidisc-toggle")?.checked);

        const invalidArt = !albumArtist || ["artiste inconnu", "unknown artist", "unknown"].includes(albumArtist.toLowerCase());
        const invalidAlb = !albumName || ["album inconnu", "unknown album", "unknown"].includes(albumName.toLowerCase());
        if (invalidArt || invalidAlb) {
            showToast("Renseignez un Artiste et un Nom d'Album valides avant d'intégrer dans Ma Collection.", "warning");
            const focusEl = invalidArt ? document.getElementById("edit-album-artist") : document.getElementById("edit-album-name");
            if (focusEl) focusEl.focus();
            return;
        }

        const customTracks = _collectEditorCustomTracksForExport();
        const hasUnsaved = typeof window.hasUnsavedEditorChanges === "function"
            ? window.hasUnsavedEditorChanges(currentAlbumPath)
            : Boolean(editorDirtyState[currentAlbumPath]);

        let exportWithCustomTags = true;
        let saveBeforeIntegrate = false;

        if (hasUnsaved) {
            const choice = await showModalChoice3(
                "Tags modifiés non sauvegardés",
                "Des tags de cet album ont été modifiés sans être enregistrés.\n\nSouhaitez-vous sauvegarder vos modifications avant d'intégrer cet album dans Ma Collection ?",
                "Sauvegarder et intégrer",
                "Annuler",
                "Intégrer sans sauvegarder",
                false
            );
            if (choice === "cancel") {
                return;
            }
            if (choice === "confirm") {
                saveBeforeIntegrate = true;
                exportWithCustomTags = true;
            } else if (choice === "extra") {
                saveBeforeIntegrate = false;
                exportWithCustomTags = false;
            }
        }

        _isIntegratingTempAlbum = true;
        const originalBtnHtml = openExportModalBtn.innerHTML;
        openExportModalBtn.disabled = true;
        openExportModalBtn.textContent = saveBeforeIntegrate ? "Sauvegarde des tags..." : "Intégration...";

        try {
            releaseMediaHandlesForPath(currentAlbumPath);

            let justRetagged = Boolean(
                !exportWithCustomTags ||
                (window._lastRetaggedAlbumPath &&
                window._lastRetaggedAlbumPath === currentAlbumPath &&
                !hasUnsaved)
            );

            if (saveBeforeIntegrate) {
                const saveRes = await fetch("/api/album/retag", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        album_dir: currentAlbumPath,
                        custom_album: albumName,
                        custom_artist: albumArtist,
                        custom_year: year,
                        custom_genre: genre,
                        rename_files: true,
                        clean_titles: true,
                        custom_tracks: customTracks.length > 0 ? customTracks : undefined,
                        is_playlist: currentAlbumIsPlaylist,
                        custom_album_type: currentAlbumManualType || (currentAlbumDetectedType === "video" ? "video" : "auto"),
                        multi_disc: isMultiDiscActive
                    })
                });
                let saveResult = null;
                try {
                    saveResult = await saveRes.json();
                } catch (_) {
                    saveResult = null;
                }
                if (!saveRes.ok || !saveResult || !saveResult.success) {
                    const errMsg = (saveResult && (saveResult.message || saveResult.detail))
                        || `Échec de la sauvegarde des tags (HTTP ${saveRes.status}).`;
                    await showModalAlert(
                        "Sauvegarde impossible",
                        `${errMsg}\n\nL'intégration a été annulée pour préserver vos modifications.`,
                        "danger"
                    );
                    return;
                }

                const oldP = currentAlbumPath;
                clearCurrentEditorDraft(oldP);
                if (saveResult.album_dir) {
                    currentAlbumPath = saveResult.album_dir;
                    clearCurrentEditorDraft(currentAlbumPath);
                }
                delete editorDraftsByAlbum[oldP];
                delete editorDraftsByAlbum[currentAlbumPath];
                delete editorDirtyState[oldP];
                delete editorDirtyState[currentAlbumPath];
                clearEditorDirty();
                if (typeof setEditorBaselineSnapshot === "function") {
                    setEditorBaselineSnapshot(currentAlbumPath);
                }
                window._lastRetaggedAlbumPath = currentAlbumPath;
                justRetagged = true;
                openExportModalBtn.textContent = "Intégration...";
            }

            let conflictPolicy = (currentConfig && currentConfig.smart_export_conflict_policy) || "merge";
            const explicitCdStrategy = String(window.currentAlbumConflictStrategy || "merge");
            const hasExplicitReplace = (explicitCdStrategy === "replace_album" || explicitCdStrategy === "replace_disc");
            if (!hasExplicitReplace) {
                const resolveRes = await fetch("/api/library/resolve-export-destination", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ album_dir: currentAlbumPath })
                });
                if (resolveRes.ok) {
                    const destInfo = await resolveRes.json();
                    if (destInfo && destInfo.conflict) {
                        const conflictAlb = exportWithCustomTags ? albumName : (currentAlbumInfo ? currentAlbumInfo.album_name : albumName);
                        const conflictArt = exportWithCustomTags ? albumArtist : (currentAlbumInfo ? currentAlbumInfo.album_artist : albumArtist);
                        const chosenPolicy = await showExportConflictModal(
                            conflictAlb,
                            conflictArt,
                            destInfo.existing_tracks_count || 0,
                            conflictPolicy
                        );
                        if (!chosenPolicy) {
                            return;
                        }
                        conflictPolicy = chosenPolicy;
                    }
                }
            }

            const deleteTemp = currentConfig.delete_temp_after_export !== false;
            const effectiveAlbumType = currentAlbumManualType || (currentAlbumDetectedType === "video" ? "video" : undefined);
            const exportedSourcePath = currentAlbumPath;
            const prevIdx = Math.max(0, currentAlbumIndex);

            const res = await fetch("/api/album/export", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    album_dir: exportedSourcePath,
                    target_base_dir: currentConfig.library_dir,
                    delete_temp: deleteTemp,
                    custom_album: exportWithCustomTags ? albumName : undefined,
                    custom_artist: exportWithCustomTags ? albumArtist : undefined,
                    custom_year: exportWithCustomTags ? year : undefined,
                    custom_genre: exportWithCustomTags ? genre : undefined,
                    custom_tracks: (exportWithCustomTags && customTracks.length > 0) ? customTracks : undefined,
                    is_playlist: currentAlbumIsPlaylist,
                    is_concert: currentAlbumIsConcert,
                    is_spectacle: Boolean(window.currentAlbumIsSpectacle),
                    conflict_policy: conflictPolicy,
                    conflict_strategy: hasExplicitReplace ? explicitCdStrategy : "merge",
                    replace_target: hasExplicitReplace ? (window.currentAlbumReplaceTarget || null) : null,
                    custom_album_type: effectiveAlbumType,
                    skip_uniformize: justRetagged
                })
            });

            let result;
            try {
                result = await res.json();
            } catch (e) {
                throw new Error(`Erreur serveur (${res.status} ${res.statusText})`);
            }

            if (res.ok && result && result.success) {
                if (exportPanel) exportPanel.style.display = "none";
                delete editorDirtyState[exportedSourcePath];
                if (window._lastRetaggedAlbumPath === exportedSourcePath) {
                    window._lastRetaggedAlbumPath = null;
                }

                if (deleteTemp && Array.isArray(tempAlbumsList)) {
                    tempAlbumsList = tempAlbumsList.filter(a => !isPathEqualOrDescendant(exportedSourcePath, a.path));
                    window.tempAlbumsList = tempAlbumsList;
                }

                if (typeof refreshAlbumNavList === "function") await refreshAlbumNavList();
                if (typeof loadLibrary === "function") loadLibrary();
                if (window.CdRipperUI && typeof window.CdRipperUI.syncActiveStatus === "function") {
                    window.CdRipperUI.syncActiveStatus().catch(() => {});
                }
                if (typeof window.refreshSearchBadges === "function") {
                    window.refreshSearchBadges();
                } else if (typeof enrichItemsWithLibraryStatus === "function") {
                    enrichItemsWithLibraryStatus();
                }
                if (window.AudioPlayer) {
                    if (typeof window.AudioPlayer.loadLibraryData === "function") {
                        window.AudioPlayer.loadLibraryData(true);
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

                if (deleteTemp) {
                    if (tempAlbumsList && tempAlbumsList.length > 0) {
                        currentAlbumIndex = Math.min(prevIdx, tempAlbumsList.length - 1);
                        await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path, false);
                    } else {
                        resetEditorState("Sas temporaire vide", "Aucun album en attente");
                    }
                }

                const exportedDir = result.export_dir || "";
                const displayAlb = albumName || result.album || "Album";
                const displayArt = albumArtist || result.artist || "Ma Collection";
                showToast(
                    `"${displayAlb}" intégré dans ${displayArt}`,
                    "success",
                    "Écouter",
                    () => {
                        if (window.AudioPlayer && typeof window.AudioPlayer.loadAlbum === "function" && exportedDir) {
                            window.AudioPlayer.loadAlbum(exportedDir, 0, true);
                            if (typeof closeWorkshopDrawer === "function") closeWorkshopDrawer();
                        }
                    }
                );
            } else {
                await showModalAlert("Erreur d'intégration", (result && result.message) || "Erreur lors de l'intégration.", "danger");
            }
        } catch (err) {
            await showModalAlert("Erreur", err.message, "danger");
        } finally {
            _isIntegratingTempAlbum = false;
            openExportModalBtn.disabled = !Boolean(currentAlbumPath);
            openExportModalBtn.innerHTML = originalBtnHtml;
        }
    }
    window.integrateCurrentTempAlbumOneClick = integrateCurrentTempAlbumOneClick;

    openExportModalBtn.addEventListener("click", async () => {
        if (!currentAlbumPath) {
            await showModalAlert("Aucun album sélectionné", "Veuillez d'abord sélectionner ou télécharger un album.", "warning");
            return;
        }

        const isVideo = currentAlbumManualType === "video" || currentAlbumDetectedType === "video" ||
            (currentAlbumPath && (currentAlbumPath.includes("[Vidéo]") || currentAlbumPath.includes("[Video]"))) ||
            document.querySelectorAll('#tracks-table-body td[title$=".mp4"], #tracks-table-body td[title$=".mkv"], #tracks-table-body td[title$=".webm"]').length > 0;

        const canOneClickSmart = Boolean(
            !isVideo &&
            window.editorSourceMode === "temp" &&
            currentConfig &&
            currentConfig.smart_export !== false &&
            currentConfig.library_dir &&
            String(currentConfig.library_dir).trim()
        );
        if (canOneClickSmart) {
            await integrateCurrentTempAlbumOneClick();
            return;
        }

        exportPanel.style.display = exportPanel.style.display === "none" ? "block" : "none";
        currentSmartDestInfo = null;

        const targetInput = document.getElementById("export-dir-input");
        const titleEl = document.getElementById("export-panel-title");
        const descEl = document.getElementById("export-panel-desc");
        const smartCard = document.getElementById("smart-export-preview-card");

        if (isVideo) {
            targetInput.value = currentConfig.video_export_dir || currentConfig.video_library_dir || "";
            if (currentAlbumIsConcert) {
                if (titleEl) titleEl.innerHTML = `Export Concert / Live : <code>Artiste / Concerts / [Titre].mp4</code>`;
                if (descEl) descEl.textContent = "Le concert sera intégré dans votre Vidéothèque sous le sous-dossier Concerts de l'artiste.";
            } else {
                if (titleEl) titleEl.innerHTML = `Export Vidéo Clip : <code>Artiste / [Titre].mp4</code>`;
                if (descEl) descEl.textContent = "Le clip sera intégré dans votre Vidéothèque sous le sous-dossier de l'artiste.";
            }
            if (smartCard) smartCard.style.display = "none";
        } else if (currentAlbumIsPlaylist) {
            targetInput.value = currentConfig.export_dir || "";
            if (titleEl) titleEl.innerHTML = `Intégration Playlist : <code>Various Artists / Playlist / Pistes</code>`;
            if (descEl) descEl.textContent = "La playlist sera isolée dans son propre dossier et ses morceaux numérotés sans polluer vos albums studio.";
            if (smartCard) smartCard.style.display = "none";
        } else {
            targetInput.value = currentConfig.export_dir || "";
            if (titleEl) titleEl.innerHTML = `Destination manuelle : <code>Artiste / Album / Pistes</code>`;
            if (descEl) descEl.textContent = "Configurez un dossier Ma Collection dans Paramètres pour activer l'intégration en 1 clic, ou choisissez un dossier ci-dessous.";
            if (smartCard) smartCard.style.display = "none";
        }

        document.getElementById("delete-temp-checkbox").checked = currentConfig.delete_temp_after_export !== false;
        updateQuickDestButtons("export-dir-input");
        updateEditorExportUIState();
    });

    const editorExportCartBtn = document.getElementById("btn-editor-export-cart");
    if (editorExportCartBtn) {
        editorExportCartBtn.addEventListener("click", () => {
            if (!currentAlbumPath) {
                showToast("Veuillez d'abord sélectionner un album ou une vidéo dans l'éditeur.", "warning");
                return;
            }
            const isVideo = isCurrentEditorItemVideo();
            const artist = (document.getElementById("edit-album-artist")?.value || "").trim() || "Artiste";
            const albumName = (document.getElementById("edit-album-name")?.value || "").trim() || "Album";
            const trackRows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");

            if (typeof window.addToExportCart === "function") {
                window.addToExportCart({
                    type: isVideo ? "video" : "album",
                    path: currentAlbumPath,
                    title: isVideo ? (trackRows[0]?.querySelector(".track-title-input")?.value || albumName) : albumName,
                    artist: artist,
                    album: albumName,
                    year: document.getElementById("edit-album-year")?.value || "",
                    genre: document.getElementById("edit-album-genre")?.value || "",
                    tracks_count: trackRows.length || 1
                });
            }
        });
    }

    cancelExportBtn.addEventListener("click", () => {
        exportPanel.style.display = "none";
        // Réinitialiser le bouton de confirmation s'il était bloqué
        // (ex: l'utilisateur ferme le panneau pendant un export en cours)
        if (confirmExportBtn.disabled) {
            confirmExportBtn.disabled = false;
            confirmExportBtn.textContent = "Confirmer l'Exportation";
        }
    });

    confirmExportBtn.addEventListener("click", async () => {
        if (!currentAlbumPath) return;
        releaseMediaHandlesForPath(currentAlbumPath);

        const albumName = document.getElementById("edit-album-name").value.trim();
        const albumArtist = document.getElementById("edit-album-artist").value.trim();
        const year = document.getElementById("edit-album-year").value.trim();
        const genre = document.getElementById("edit-album-genre").value.trim();

        // Récupérer les pistes personnalisées
        const customTracks = [];
        const rows = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
        rows.forEach((row, idx) => {
            const filename = row.getAttribute("data-filename");
            const trackNum = row.getAttribute("data-track-num") || (idx + 1);
            const titleInput = row.querySelector(".track-title-input");
            const artistInput = row.querySelector(".track-artist-input");
            const genreInput = row.querySelector(".track-genre-input");
            if (filename) {
                customTracks.push({
                    filename: filename,
                    title: titleInput ? titleInput.value.trim() : "",
                    artist: artistInput ? artistInput.value.trim() : "",
                    genre: genreInput ? genreInput.value.trim() : "",
                    track_number: trackNum
                });
            }
        });

        const hasUnsavedForManualExport = typeof window.hasUnsavedEditorChanges === "function"
            ? window.hasUnsavedEditorChanges(currentAlbumPath)
            : Boolean(editorDirtyState[currentAlbumPath]);

        let exportWithCustomTags = true;
        let justRetaggedForExport = Boolean(
            window._lastRetaggedAlbumPath &&
            window._lastRetaggedAlbumPath === currentAlbumPath &&
            !hasUnsavedForManualExport
        );
        // Vérifier si des modifications de tags n'ont pas été sauvegardées
        if (hasUnsavedForManualExport) {
            const choice = await showModalChoice3(
                "Tags modifiés non sauvegardés",
                "Des tags de cet album ont été modifiés sans être enregistrés.\n\nSouhaitez-vous sauvegarder vos modifications avant d'intégrer cet album ?",
                "Sauvegarder et intégrer",
                "Annuler",
                "Intégrer sans sauvegarder",
                false
            );
            if (choice === "cancel") return;
            if (choice === "confirm") {
                confirmExportBtn.disabled = true;
                confirmExportBtn.textContent = "Sauvegarde des tags...";
                try {
                    const isMultiDiscManual = Boolean(document.getElementById("editor-multidisc-toggle")?.checked);
                    const saveRes = await fetch("/api/album/retag", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            album_dir: currentAlbumPath,
                            custom_album: albumName,
                            custom_artist: albumArtist,
                            custom_year: year,
                            custom_genre: genre,
                            rename_files: true,
                            clean_titles: true,
                            custom_tracks: customTracks.length > 0 ? customTracks : undefined,
                            is_playlist: currentAlbumIsPlaylist,
                            custom_album_type: currentAlbumManualType || (currentAlbumDetectedType === "video" ? "video" : "auto"),
                            multi_disc: isMultiDiscManual
                        })
                    });
                    let saveResult = null;
                    try {
                        saveResult = await saveRes.json();
                    } catch (_) {
                        saveResult = null;
                    }
                    if (!saveRes.ok || !saveResult || !saveResult.success) {
                        const errMsg = (saveResult && (saveResult.message || saveResult.detail))
                            || `Échec de la sauvegarde des tags (HTTP ${saveRes.status}).`;
                        confirmExportBtn.disabled = false;
                        confirmExportBtn.textContent = "Confirmer l'Exportation";
                        await showModalAlert(
                            "Sauvegarde impossible",
                            `${errMsg}\n\nL'intégration a été annulée pour préserver vos modifications.`,
                            "danger"
                        );
                        return;
                    }
                    const oldP = currentAlbumPath;
                    clearCurrentEditorDraft(oldP);
                    if (saveResult.album_dir) {
                        currentAlbumPath = saveResult.album_dir;
                        clearCurrentEditorDraft(currentAlbumPath);
                    }
                    delete editorDraftsByAlbum[oldP];
                    delete editorDraftsByAlbum[currentAlbumPath];
                    delete editorDirtyState[oldP];
                    delete editorDirtyState[currentAlbumPath];
                    clearEditorDirty();
                    if (typeof setEditorBaselineSnapshot === "function") {
                        setEditorBaselineSnapshot(currentAlbumPath);
                    }
                    window._lastRetaggedAlbumPath = currentAlbumPath;
                    justRetaggedForExport = true;
                } catch (e) {
                    confirmExportBtn.disabled = false;
                    confirmExportBtn.textContent = "Confirmer l'Exportation";
                    await showModalAlert(
                        "Sauvegarde impossible",
                        `${e.message}\n\nL'intégration a été annulée pour préserver vos modifications.`,
                        "danger"
                    );
                    return;
                }
                exportWithCustomTags = true;
            } else if (choice === "extra") {
                exportWithCustomTags = false;
                justRetaggedForExport = true;
            }
        }

        const targetBase = document.getElementById("export-dir-input").value.trim();
        const deleteTemp = document.getElementById("delete-temp-checkbox").checked;

        let conflictPolicy = currentConfig.smart_export_conflict_policy || "merge";
        const selectedRadio = document.querySelector('input[name="export-conflict-choice"]:checked');
        if (selectedRadio) {
            conflictPolicy = selectedRadio.value;
        }

        const explicitCdStrategy2 = String(window.currentAlbumConflictStrategy || "merge");
        const hasExplicitReplace2 = (explicitCdStrategy2 === "replace_album" || explicitCdStrategy2 === "replace_disc");

        // Si l'album existe déjà dans la collection, ouvrir la modale dédiée d'arbitrage (sauf remplacement CD deja choisi)
        if (!hasExplicitReplace2 && currentSmartDestInfo && currentSmartDestInfo.conflict) {
            const albumDisplayName = exportWithCustomTags ? albumName : (currentAlbumInfo ? currentAlbumInfo.album_name : (currentAlbumPath ? currentAlbumPath.split(/[/\\]/).pop() : "Album"));
            const artistDisplayName = exportWithCustomTags ? albumArtist : (currentAlbumInfo ? currentAlbumInfo.album_artist : "Artiste");
            const chosenPolicy = await showExportConflictModal(
                albumDisplayName,
                artistDisplayName,
                currentSmartDestInfo.existing_tracks_count || 0,
                conflictPolicy
            );
            if (!chosenPolicy) {
                // Annulé par l'utilisateur : restaurer l'état du bouton s'il avait été grisé par la sauvegarde préalable
                confirmExportBtn.disabled = false;
                confirmExportBtn.textContent = "Exporter l'Album";
                return;
            }
            conflictPolicy = chosenPolicy;
            const radio = document.querySelector(`input[name="export-conflict-choice"][value="${conflictPolicy}"]`);
            if (radio) radio.checked = true;
        }

        confirmExportBtn.disabled = true;
        confirmExportBtn.textContent = "Exportation en cours...";

        try {
            const effectiveAlbumType = currentAlbumManualType || (currentAlbumDetectedType === "video" ? "video" : undefined);
            const res = await fetch("/api/album/export", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    album_dir: currentAlbumPath,
                    target_base_dir: targetBase,
                    delete_temp: deleteTemp,
                    custom_album: exportWithCustomTags ? albumName : undefined,
                    custom_artist: exportWithCustomTags ? albumArtist : undefined,
                    custom_year: exportWithCustomTags ? year : undefined,
                    custom_genre: exportWithCustomTags ? genre : undefined,
                    custom_tracks: (exportWithCustomTags && customTracks.length > 0) ? customTracks : undefined,
                    is_playlist: currentAlbumIsPlaylist,
                    is_concert: currentAlbumIsConcert,
                    is_spectacle: Boolean(window.currentAlbumIsSpectacle),
                    conflict_policy: conflictPolicy,
                    conflict_strategy: hasExplicitReplace2 ? explicitCdStrategy2 : "merge",
                    replace_target: hasExplicitReplace2 ? (window.currentAlbumReplaceTarget || null) : null,
                    custom_album_type: effectiveAlbumType,
                    skip_uniformize: justRetaggedForExport
                })
            });

            let result;
            try {
                result = await res.json();
            } catch (e) {
                throw new Error(`Erreur serveur (${res.status} ${res.statusText})`);
            }

            if (res.ok && result.success) {
                const isVideoExport = !!(result.album === "Vidéos" || result.album === "Concerts" || result.album === "Spectacles" || effectiveAlbumType === "video" || effectiveAlbumType === "spectacle" || currentAlbumIsConcert || window.currentAlbumIsSpectacle);

                let successMsg = "";
                if (isVideoExport) {
                    const isSpectacle = result.album === "Spectacles" || effectiveAlbumType === "spectacle" || Boolean(window.currentAlbumIsSpectacle);
                    const isConcert = !isSpectacle && (result.album === "Concerts" || currentAlbumIsConcert);
                    const kindLabel = isSpectacle ? "Spectacle" : (isConcert ? "Concert" : "Clip Vidéo");
                    const tabLabel = isSpectacle ? "Spectacles" : (isConcert ? "Concerts" : "Clips");
                    successMsg = `${kindLabel} exporté avec succès !\n\nDestination : ${result.export_dir}\nFichiers exportés : ${result.files_count}\n\nRetrouvez votre vidéo dans le Lecteur > Onglet « ${tabLabel} » !${deleteTemp ? "\n\nLe dossier temporaire a été nettoyé." : ""}`;
                } else {
                    successMsg = `Album exporté avec succès !\n\nDestination : ${result.export_dir}\nFichiers exportés : ${result.files_count}${result.is_smart ? "\n\nIntégré directement dans votre collection musicale !" : ""}${deleteTemp ? "\n\nLe dossier temporaire a été intégralement vidé." : ""}`;
                }
                if (result.conflict) {
                    successMsg += `\n\nℹ️ Cet élément existait déjà : fusion effectuée (${result.conflict_policy === 'overwrite' ? 'fichiers remplacés' : 'fichiers existants préservés sans doublon'}).`;
                }

                exportPanel.style.display = "none";
                // Nettoyer immédiatement le dirty state de cet album
                delete editorDirtyState[currentAlbumPath];

                // Synchronisation instantanée : Bibliothèque locale + Atelier + Navigation
                if (typeof loadLibrary === "function") {
                    loadLibrary();
                }
                if (typeof refreshAlbumNavList === "function") {
                    await refreshAlbumNavList();
                }
                if (window.CdRipperUI && typeof window.CdRipperUI.syncActiveStatus === "function") {
                    window.CdRipperUI.syncActiveStatus().catch(() => {});
                }
                if (typeof loadExternalTempAlbums === "function") {
                    loadExternalTempAlbums();
                }
                if (typeof window.refreshSearchBadges === "function") {
                    window.refreshSearchBadges();
                } else if (typeof enrichItemsWithLibraryStatus === "function") {
                    enrichItemsWithLibraryStatus();
                }
                // Auto-sync immédiate du Lecteur Audio (Collection & Temporaire)
                if (window.AudioPlayer) {
                    if (typeof window.AudioPlayer.loadLibraryData === "function") {
                        window.AudioPlayer.loadLibraryData(true);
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

                if (deleteTemp) {
                    // Rafraîchir la navigation et charger l'album suivant s'il y en a
                    if (tempAlbumsList.length > 0) {
                        currentAlbumIndex = Math.min(currentAlbumIndex, tempAlbumsList.length - 1);
                        await loadAlbumInEditor(tempAlbumsList[currentAlbumIndex].path);
                    } else {
                        resetEditorState("Dossier temporaire vide", "Tous les albums temporaires ont été exportés.");
                    }
                    if (!currentAlbumPath) {
                        const wb = document.getElementById("editor-warning-banner");
                        if (wb) wb.style.display = "none";
                        
                        // Réinitialiser le formulaire de téléchargement (sans masquer un téléchargement encore actif)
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
                    }
                }

                await showModalAlert(
                    isVideoExport ? "Exportation Vidéo Réussie" : "Exportation réussie",
                    successMsg,
                    "success"
                );
            } else {
                await showModalAlert("Erreur d'exportation", result.message || "Erreur lors de l'export.", "danger");
            }
        } catch (err) {
            await showModalAlert("Erreur", err.message, "danger");
        } finally {
            confirmExportBtn.disabled = false;
            confirmExportBtn.textContent = "Confirmer l'Exportation";
        }
    });

    // Bouton "Tout exporter"
    const exportAllEditorBtn = document.getElementById("export-all-editor-btn");
    if (exportAllEditorBtn) {
        exportAllEditorBtn.addEventListener("click", async () => {
            if (!tempAlbumsList || tempAlbumsList.length === 0) {
                showToast("Le dossier temporaire est vide. Aucun album à exporter.", "warning");
                return;
            }

            // Vérifier si au moins un album a des modifications non sauvegardées
            const dirtyAlbums = Object.entries(editorDirtyState).filter(([_, dirty]) => dirty);
            if (dirtyAlbums.length > 0) {
                const choice = await showModalChoice3(
                    "Tags non sauvegardés",
                    `${dirtyAlbums.length} album(s) comportent des modifications de tags non sauvegardées.\n\nQue souhaitez-vous faire pour ces albums avant l'exportation groupée ?\n\n• Sauvegarder tout & Exporter : enregistre tous vos brouillons modifiés avant de tout exporter.\n• Exporter les originaux : ignore les modifications non sauvegardées et exporte les anciens tags.\n• Annuler : interrompt l'exportation groupée.`,
                    "Sauvegarder tout & Exporter",
                    "Annuler",
                    "Exporter les originaux",
                    false
                );
                if (choice === "cancel") return;
                if (choice === "confirm") {
                    if (currentAlbumPath && editorDirtyState[currentAlbumPath]) {
                        saveCurrentEditorDraft();
                    }
                    exportAllEditorBtn.disabled = true;
                    const exportAllLbl = document.getElementById("export-all-editor-label");
                    if (exportAllLbl) exportAllLbl.textContent = "Sauvegarde des brouillons...";
                    for (const [albPath] of dirtyAlbums) {
                        const draft = editorDraftsByAlbum[albPath];
                        if (draft) {
                            try {
                                const retagRes = await fetch("/api/album/retag", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        album_dir: albPath,
                                        custom_album: draft.album_name,
                                        custom_artist: draft.album_artist,
                                        custom_year: draft.year,
                                        custom_genre: draft.genre,
                                        rename_files: true,
                                        clean_titles: true,
                                        custom_tracks: (draft.tracks && draft.tracks.length > 0) ? draft.tracks : undefined,
                                        is_playlist: draft.is_playlist,
                                        custom_album_type: draft.manual_type || "auto"
                                    })
                                });
                                const retagData = await retagRes.json();
                                clearCurrentEditorDraft(albPath);
                                if (retagData && retagData.album_dir) {
                                    clearCurrentEditorDraft(retagData.album_dir);
                                    delete editorDraftsByAlbum[retagData.album_dir];
                                    delete editorDirtyState[retagData.album_dir];
                                }
                                delete editorDraftsByAlbum[albPath];
                                delete editorDirtyState[albPath];
                            } catch (e) {
                                console.warn("Erreur sauvegarde draft:", e);
                            }
                        }
                    }
                }
            }

            const isSmartActive = Boolean(currentConfig && currentConfig.smart_export !== false && currentConfig.library_dir);
            const targetDir = isSmartActive ? currentConfig.library_dir : (currentConfig.export_dir || "Dossier de destination par défaut");

            const confirmed = await showModalConfirm(
                isSmartActive ? "Tout intégrer dans Ma Collection" : "Tout intégrer",
                isSmartActive
                    ? `Voulez-vous intégrer les ${tempAlbumsList.length} album(s) du sas temporaire directement dans votre collection musicale ?\n\nDestination : ${targetDir}\n\nChaque album sera automatiquement classé sous son artiste (avec gestion intelligente des doublons).`
                    : `Intégrer les ${tempAlbumsList.length} album(s) du sas temporaire vers votre dossier de destination ?\n\nDestination : ${targetDir}`,
                isSmartActive ? "Tout intégrer" : "Confirmer"
            );
            if (!confirmed) {
                exportAllEditorBtn.disabled = false;
                updateEditorInteractiveState();
                return;
            }
            if (Array.isArray(tempAlbumsList)) {
                tempAlbumsList.forEach(a => releaseMediaHandlesForPath(a.path));
            }

            exportAllEditorBtn.disabled = true;
            const exportAllLabelEl = document.getElementById("export-all-editor-label");
            if (exportAllLabelEl) exportAllLabelEl.textContent = "Intégration...";

            try {
                const res = await fetch("/api/temp/export-all", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        target_base_dir: isSmartActive ? currentConfig.library_dir : (currentConfig.export_dir || null),
                        delete_temp: true,
                        conflict_policy: currentConfig.smart_export_conflict_policy || "merge"
                    })
                });
                const result = await res.json();
                if (result.success) {
                    tempAlbumsList = [];
                    currentAlbumIndex = -1;
                    resetEditorState("Sas temporaire vide", "");
                    if (typeof loadLibrary === "function") loadLibrary();
                    if (typeof refreshAlbumNavList === "function") refreshAlbumNavList();
                    if (window.CdRipperUI && typeof window.CdRipperUI.syncActiveStatus === "function") {
                        window.CdRipperUI.syncActiveStatus().catch(() => {});
                    }
                    if (window.AudioPlayer && typeof window.AudioPlayer.loadLibraryData === "function") {
                        window.AudioPlayer.loadLibraryData(true);
                    }
                    if (typeof window.refreshSearchBadges === "function") {
                        window.refreshSearchBadges();
                    } else if (typeof enrichItemsWithLibraryStatus === "function") {
                        enrichItemsWithLibraryStatus();
                    }
                    showToast(
                        `${result.exported_albums_count || 0} album(s) intégré(s) dans Ma Collection.`,
                        "success"
                    );
                } else {
                    await showModalAlert("Erreur", result.message || "Erreur lors de l'intégration groupée.", "danger");
                }
            } catch (err) {
                await showModalAlert("Erreur", err.message, "danger");
            } finally {
                updateEditorInteractiveState();
            }
        });
    }
}

window.setupEditorMusicBrainzAndGenre = setupEditorMusicBrainzAndGenre;
window.setupEditorExportActions = setupEditorExportActions;
