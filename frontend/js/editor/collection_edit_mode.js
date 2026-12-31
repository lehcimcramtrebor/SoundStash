/**
 * SoundStash - Mode Édition de Collection (Activé depuis l'Atelier)
 * Permet de renommer, déplacer, réorganiser et supprimer (Corbeille ou Définitif)
 * des artistes, genres, albums et titres depuis l'interface principale avec
 * synchronisation atomique sur les fichiers, dossiers, tags Kid3, index, playlists et stats.
 */

window.isCollectionEditModeActive = false;

const CollectionEditMode = {
    isActive: false,
    _initialized: false,
    _modalEscUnbind: null,
    _delEscUnbind: null,
    _dragSrcIndex: -1,

    init() {
        if (this._initialized) return;
        this._initialized = true;

        // Sécurité absolue : toujours désactivé au démarrage
        this.isActive = false;
        window.isCollectionEditModeActive = false;
        document.body.classList.remove("collection-edit-mode-active");

        const btnWorkshopToggle = document.getElementById("btn-workshop-edit-mode");
        if (btnWorkshopToggle) {
            btnWorkshopToggle.addEventListener("click", () => this.toggle());
        }

        const btnExitPill = document.getElementById("btn-exit-collection-edit-mode");
        if (btnExitPill) {
            btnExitPill.addEventListener("click", () => this.disable(true));
        }

        const filterEditBtn = document.getElementById("player-filter-edit-entity-btn");
        if (filterEditBtn) {
            filterEditBtn.addEventListener("click", () => {
                if (!this.canMutate()) return;
                const ap = window.AudioPlayer;
                if (!ap) return;
                if (ap.selectedArtistFilter) {
                    this.openRenameArtistModal(ap.selectedArtistFilter);
                } else if (ap.selectedGenreFilter) {
                    this.openRenameGenreModal(ap.selectedGenreFilter);
                }
            });
        }

        const filterDelBtn = document.getElementById("player-filter-delete-entity-btn");
        if (filterDelBtn) {
            filterDelBtn.addEventListener("click", () => {
                if (!this.canMutate()) return;
                const ap = window.AudioPlayer;
                if (!ap || !ap.selectedArtistFilter) return;
                this.confirmAndDelete({
                    type: "artist",
                    artistName: ap.selectedArtistFilter,
                    name: ap.selectedArtistFilter
                });
            });
        }

        this.updateUI();
    },

    canMutate(bypassModeCheck = false) {
        if (window.isPartyLockActive) {
            if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                window.PartyLock.requestUnlock("Le Mode Soirée est actif. Entrez votre PIN pour modifier la collection.");
            }
            return false;
        }
        if (!bypassModeCheck && !this.isActive) {
            if (typeof showToast === "function") {
                showToast("Activez le Mode Édition depuis l'Atelier pour effectuer cette action.", "info");
            }
            return false;
        }
        return true;
    },

    enable(notify = true) {
        if (window.isPartyLockActive) {
            if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                window.PartyLock.requestUnlock("Déverrouillez le Mode Soirée pour activer le Mode Édition.");
            }
            return false;
        }
        this.isActive = true;
        window.isCollectionEditModeActive = true;
        document.body.classList.add("collection-edit-mode-active");
        this.updateUI();
        if (notify && typeof showToast === "function") {
            showToast("Mode Édition activé : vous pouvez renommer, réorganiser ou supprimer.", "warning", 3500);
        }
        return true;
    },

    disable(notify = true) {
        const wasActive = this.isActive;
        this.isActive = false;
        window.isCollectionEditModeActive = false;
        document.body.classList.remove("collection-edit-mode-active");
        this.closeEditModal();
        this.updateUI();
        if (wasActive && notify && typeof showToast === "function") {
            showToast("Mode Édition désactivé.", "info", 2000);
        }
    },

    toggle() {
        if (this.isActive) this.disable(true);
        else this.enable(true);
    },

    updateUI() {
        const btn = document.getElementById("btn-workshop-edit-mode");
        const label = document.getElementById("btn-workshop-edit-mode-label");
        const pill = document.getElementById("player-edit-mode-pill");

        if (btn) {
            btn.classList.toggle("is-active", this.isActive);
            btn.setAttribute("aria-pressed", this.isActive ? "true" : "false");
        }
        if (label) {
            label.textContent = this.isActive ? "Mode Édition : ACTIF" : "Mode Édition";
        }
        if (pill) {
            pill.style.display = (this.isActive && !window.isPartyLockActive) ? "inline-flex" : "none";
        }

        const filterDelBtn = document.getElementById("player-filter-delete-entity-btn");
        if (filterDelBtn && window.AudioPlayer) {
            // La suppression d'entité depuis le bandeau filtre concerne uniquement les artistes (pas les genres)
            filterDelBtn.style.visibility = window.AudioPlayer.selectedArtistFilter ? "visible" : "hidden";
            filterDelBtn.style.position = window.AudioPlayer.selectedArtistFilter ? "" : "absolute";
            filterDelBtn.style.pointerEvents = window.AudioPlayer.selectedArtistFilter ? "" : "none";
        }
    },

    _tr(s) {
        return (typeof window.t === "function" && typeof s === "string") ? window.t(s) : s;
    },

    _sanitizePreviewSegment(name) {
        const invalid = /[<>:"/\\|?*]/g;
        let s = String(name || "").replace(invalid, "").replace(/\.+$/, "").trim();
        return s || "Inconnu";
    },

    _getLibraryRootDisplay() {
        const cfg = window.currentConfig || {};
        return cfg.library_dir || "Collection";
    },

    populateDatalists() {
        const ap = window.AudioPlayer;
        const albums = (ap && Array.isArray(ap.libraryAlbums)) ? ap.libraryAlbums : [];
        const artistsSet = new Set();
        const albumsSet = new Set();
        const genresSet = new Set();

        albums.forEach(a => {
            if (a.artist) artistsSet.add(String(a.artist).trim());
            if (a.title) albumsSet.add(String(a.title).trim());
            if (a.genre) genresSet.add(String(a.genre).trim());
        });

        const fill = (id, set) => {
            const dl = document.getElementById(id);
            if (!dl) return;
            dl.innerHTML = Array.from(set)
                .sort((a, b) => a.localeCompare(b))
                .map(v => `<option value="${escapeHtml(v)}"></option>`)
                .join("");
        };
        fill("col-edit-artists-datalist", artistsSet);
        fill("col-edit-albums-datalist", albumsSet);
        fill("col-edit-genres-datalist", genresSet);
    },

    // =========================================================
    // Suppression Sécurisée avec Prévisualisation & Cascade
    // =========================================================
    async confirmAndDelete({ path = "", type = "album", name = "", artistName = "", bypassModeCheck = false } = {}) {
        if (!this.canMutate(bypassModeCheck)) return false;
        if (type === "artist" && !artistName) return false;
        if (type !== "artist" && !path) return false;

        let info = {
            name: name || (type === "artist" ? artistName : path.split(/[\\/]/).pop()),
            path: path || "",
            size_str: "—",
            size_formatted: "—",
            files_count: 1,
            file_count: 1,
            type,
            albums_count: 0,
            cascade_album_delete: false,
            cascade_artist_cleanup: false
        };

        try {
            const q = new URLSearchParams();
            q.set("type", type);
            if (path) q.set("path", path);
            if (artistName) q.set("artist_name", artistName);
            const res = await fetch(`/api/collection/edit/delete-preview?${q.toString()}`);
            if (res.ok) {
                info = await res.json();
            }
        } catch (err) {
            console.warn("Erreur prévisualisation suppression:", err);
        }

        const decision = await this._openDeleteModal(info, name || info.name);
        if (!decision || !decision.confirmed) return false;

        const permanent = Boolean(decision.permanent);
        const targetPathsToRelease = type === "artist" && Array.isArray(info.paths) && info.paths.length > 0
            ? info.paths
            : (path ? [path] : []);

        // Libérer les handles audio/vidéo Chromium (même si le lecteur principal est en pause) pour éviter les verrous NTFS Windows
        const _normPath = (val) => String(val || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        const normTargets = targetPathsToRelease.map(_normPath).filter(Boolean);
        let releasedActivePlayerHandle = false;

        const ap = window.AudioPlayer;
        if (ap && normTargets.length > 0) {
            const curTrack = (Array.isArray(ap.playlist) && ap.currentIndex >= 0) ? ap.playlist[ap.currentIndex] : null;
            const curTrackPath = _normPath((curTrack && (curTrack.filepath || curTrack.path)) || "");
            const curAlbumPath = _normPath((ap.currentAlbum && ap.currentAlbum.path) || "");
            const matchesTarget = normTargets.some(t =>
                (curTrackPath && (curTrackPath === t || curTrackPath.startsWith(`${t}/`))) ||
                (curAlbumPath && (curAlbumPath === t || curAlbumPath.startsWith(`${t}/`)))
            );
            if (matchesTarget && ap.audio) {
                if (window.AudioGapless && typeof window.AudioGapless.cancel === "function") {
                    window.AudioGapless.cancel("delete");
                }
                try { ap.audio.pause(); } catch (_) {}
                try {
                    ap.audio.removeAttribute("src");
                    ap.audio.src = "";
                    ap.audio.load();
                } catch (_) {}
                ap.isPlaying = false;
                if (typeof ap.updatePlayStateUI === "function") ap.updatePlayStateUI();
                releasedActivePlayerHandle = true;
            }
        }

        targetPathsToRelease.forEach(tp => {
            if (typeof releaseMediaHandlesForPath === "function") {
                releaseMediaHandlesForPath(tp);
                releasedActivePlayerHandle = true;
            } else if (window.AudioPlayer && typeof window.AudioPlayer.releaseAlbumHandle === "function") {
                window.AudioPlayer.releaseAlbumHandle(tp);
                releasedActivePlayerHandle = true;
            }
        });

        if (releasedActivePlayerHandle) {
            await new Promise((resolve) => setTimeout(resolve, 150));
        }

        try {
            let alreadyTrashed = false;
            if (!permanent && type !== "artist" && path && window.electronAPI && typeof window.electronAPI.trashItem === "function") {
                const elRes = await window.electronAPI.trashItem(path);
                if (elRes && elRes.success) {
                    alreadyTrashed = true;
                }
            }

            const res = await fetch("/api/collection/edit/delete", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    path: path || null,
                    type: type,
                    artist_name: artistName || null,
                    permanent: permanent,
                    already_trashed: alreadyTrashed
                })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                throw new Error(data.detail || data.message || "Échec de la suppression.");
            }

            const deletedPaths = data.deleted_paths || targetPathsToRelease;
            if (window.AudioPlayer && typeof window.AudioPlayer.cleanupAfterPathDelete === "function") {
                window.AudioPlayer.cleanupAfterPathDelete(deletedPaths, data.cleaned_albums || []);
            }

            if (type === "artist" && window.AudioPlayer && window.AudioPlayer.selectedArtistFilter) {
                if (window.AudioPlayer.selectedArtistFilter.toLowerCase() === String(artistName || name).toLowerCase()) {
                    window.AudioPlayer.selectedArtistFilter = null;
                }
            }

            if (type === "video") {
                if (window.AudioPlayer) {
                    window.AudioPlayer.videosCatalog = (window.AudioPlayer.videosCatalog || []).filter(v =>
                        v.filepath !== path && v.path !== path && v.rel_path !== path
                    );
                    if (window.AudioPlayer.currentView === "videos") window.AudioPlayer.renderVideosGrid();
                    if (window.AudioPlayer.currentView === "concerts") window.AudioPlayer.renderConcertsGrid();
                    if (typeof window.AudioPlayer.loadAndRenderVideosCatalog === "function") window.AudioPlayer.loadAndRenderVideosCatalog(true);
                    if (typeof window.AudioPlayer.loadAndRenderConcertsCatalog === "function") window.AudioPlayer.loadAndRenderConcertsCatalog(true);
                    if (typeof window.AudioPlayer.loadAndRenderSpectaclesCatalog === "function") window.AudioPlayer.loadAndRenderSpectaclesCatalog(true);
                }
                if (typeof loadVideoLibraryForEditor === "function") {
                    await loadVideoLibraryForEditor(true);
                }
            } else {
                if (window.AudioPlayer && typeof window.AudioPlayer.refreshAfterCollectionMutation === "function") {
                    await window.AudioPlayer.refreshAfterCollectionMutation({ forceAllRebuild: true });
                }
                if (typeof loadCollectionAlbumsForEditor === "function") {
                    await loadCollectionAlbumsForEditor();
                }
                if (typeof ensureLibraryTagSuggestions === "function") {
                    ensureLibraryTagSuggestions(true);
                }
            }

            if (typeof isPathEqualOrDescendant === "function" && window.currentAlbumPath && path && isPathEqualOrDescendant(window.currentAlbumPath, path)) {
                if (typeof resetEditorState === "function") resetEditorState("Élément supprimé", "Choisissez un autre élément");
            }

            const label = permanent ? "supprimé définitivement" : "déplacé dans la Corbeille Windows";
            if (typeof showToast === "function") {
                showToast(`« ${name || info.name} » ${label}.`, "success");
            }
            return true;
        } catch (err) {
            if (typeof showToast === "function") {
                showToast("Erreur lors de la suppression : " + err.message, "danger");
            }
            return false;
        }
    },

    _openDeleteModal(info, displayName) {
        return new Promise((resolve) => {
            const backdrop = document.getElementById("collection-delete-modal-backdrop");
            if (!backdrop) return resolve({ confirmed: false });

            const titleEl = document.getElementById("col-del-modal-title");
            const iconEl = document.getElementById("col-del-icon");
            const nameEl = document.getElementById("col-del-name");
            const typeBadge = document.getElementById("col-del-type-badge");
            const pathEl = document.getElementById("col-del-path");
            const statsEl = document.getElementById("col-del-stats");
            const cascadeEl = document.getElementById("col-del-cascade-alert");
            const permCheck = document.getElementById("col-del-permanent-checkbox");
            const btnClose = document.getElementById("col-del-modal-close-btn");
            const btnCancel = document.getElementById("col-del-cancel-btn");
            const btnConfirm = document.getElementById("col-del-confirm-btn");

            const typeMap = {
                album: { label: "Album", icon: "albums", title: "Supprimer cet album" },
                track: { label: "Titre audio", icon: "music", title: "Supprimer ce titre" },
                artist: { label: "Artiste complet", icon: "artists", title: "Supprimer cet artiste" },
                video: { label: "Vidéo / Concert", icon: "clips", title: "Supprimer cette vidéo" }
            };
            const meta = typeMap[info.type] || typeMap.album;
            if (titleEl) titleEl.textContent = meta.title;
            if (iconEl) iconEl.innerHTML = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg(meta.icon, 18) : "";
            if (nameEl) nameEl.textContent = displayName || info.name || "Élément";
            if (typeBadge) typeBadge.textContent = meta.label;
            if (pathEl) pathEl.textContent = info.path || "—";

            const fileCount = info.files_count ?? info.file_count ?? 1;
            const sizeStr = info.size_str || info.size_formatted || "—";
            let statsText = `${sizeStr} • ${fileCount} fichier${fileCount > 1 ? "s" : ""}`;
            if (info.type === "artist") {
                statsText = `${info.albums_count || 0} album${(info.albums_count || 0) > 1 ? "s" : ""} • ${statsText}`;
            }
            if (statsEl) statsEl.textContent = statsText;

            const warnings = [];
            if (info.type === "track" && info.cascade_album_delete) {
                warnings.push("Il s'agit du dernier titre de cet album : le dossier album vide (et sa pochette) sera également nettoyé.");
            }
            if (info.type === "artist") {
                warnings.push(`Tous les albums (${info.albums_count || 0}) et fichiers associés à cet artiste seront supprimés et son dossier sera nettoyé.`);
            } else if (info.cascade_artist_cleanup) {
                warnings.push("Le dossier parent de l'artiste deviendra vide et sera automatiquement supprimé.");
            }
            if (cascadeEl) {
                if (warnings.length > 0) {
                    cascadeEl.style.display = "block";
                    cascadeEl.textContent = warnings.join(" ");
                } else {
                    cascadeEl.style.display = "none";
                }
            }

            if (permCheck) permCheck.checked = false;
            const updateConfirmText = () => {
                if (btnConfirm) {
                    btnConfirm.textContent = (permCheck && permCheck.checked)
                        ? "Supprimer définitivement"
                        : "Mettre à la corbeille";
                }
            };
            updateConfirmText();

            const finish = (confirmed) => {
                if (permCheck) permCheck.removeEventListener("change", updateConfirmText);
                if (btnClose) btnClose.removeEventListener("click", onCancel);
                if (btnCancel) btnCancel.removeEventListener("click", onCancel);
                if (btnConfirm) btnConfirm.removeEventListener("click", onConfirm);
                backdrop.removeEventListener("click", onBackdrop);
                if (this._delEscUnbind) {
                    this._delEscUnbind();
                    this._delEscUnbind = null;
                }
                backdrop.classList.remove("active");
                setTimeout(() => { backdrop.style.display = "none"; }, 180);
                resolve({ confirmed, permanent: Boolean(permCheck && permCheck.checked) });
            };
            const onConfirm = () => finish(true);
            const onCancel = () => finish(false);
            const onBackdrop = (e) => { if (e.target === backdrop) finish(false); };
            const onKey = (e) => {
                if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    finish(false);
                }
            };

            if (permCheck) permCheck.addEventListener("change", updateConfirmText);
            if (btnClose) btnClose.addEventListener("click", onCancel);
            if (btnCancel) btnCancel.addEventListener("click", onCancel);
            if (btnConfirm) btnConfirm.addEventListener("click", onConfirm);
            backdrop.addEventListener("click", onBackdrop);
            window.addEventListener("keydown", onKey, true);
            this._delEscUnbind = () => window.removeEventListener("keydown", onKey, true);

            backdrop.style.display = "flex";
            void backdrop.offsetWidth;
            backdrop.classList.add("active");
            if (btnConfirm) btnConfirm.focus();
        });
    },

    _syncMiniPlayerState() {
        if (window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
            try {
                window.MiniPlayerBridge.pushState(true);
            } catch (_) {}
        }
    },

    async openFolderInExplorer(targetPath) {
        const cleanPath = String(targetPath || "").trim();
        if (!cleanPath) return false;
        try {
            const res = await fetch("/api/album/open-folder", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: cleanPath })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) {
                throw new Error(data.detail || data.message || `Erreur HTTP ${res.status}`);
            }
            return true;
        } catch (err) {
            if (typeof showToast === "function") {
                showToast(`Impossible d'ouvrir le dossier : ${err.message}`, "danger");
            }
            return false;
        }
    },

    // =========================================================
    // Modale Générique d'Édition (Artiste / Genre / Album / Titre)
    // =========================================================
    closeEditModal() {
        const backdrop = document.getElementById("collection-edit-modal-backdrop");
        if (!backdrop) return;
        if (this._modalEscUnbind) {
            this._modalEscUnbind();
            this._modalEscUnbind = null;
        }
        if (this._modalBackdropClickUnbind) {
            this._modalBackdropClickUnbind();
            this._modalBackdropClickUnbind = null;
        }
        backdrop.classList.remove("active");
        setTimeout(() => {
            if (!backdrop.classList.contains("active")) {
                backdrop.style.display = "none";
            }
        }, 180);
    },

    _showEditModal({ title, compact = true, formHtml, tracksSectionVisible = false, onOpen, onSave, hasUnsavedChanges = null }) {
        const backdrop = document.getElementById("collection-edit-modal-backdrop");
        const card = document.getElementById("col-edit-modal-card");
        const titleEl = document.getElementById("col-edit-modal-title");
        const formGrid = document.getElementById("col-edit-form-grid");
        const pathPreview = document.getElementById("col-edit-path-preview");
        const tracksSection = document.getElementById("col-edit-tracks-section");
        const btnClose = document.getElementById("col-edit-modal-close-btn");
        const btnCancel = document.getElementById("col-edit-cancel-btn");
        const btnSave = document.getElementById("col-edit-save-btn");
        if (!backdrop || !formGrid || !btnSave) return;

        this.populateDatalists();
        if (card) card.classList.toggle("is-compact", compact);
        if (titleEl) titleEl.textContent = title;
        formGrid.innerHTML = formHtml;
        if (tracksSection) tracksSection.style.display = tracksSectionVisible ? "flex" : "none";
        if (pathPreview) {
            pathPreview.style.display = "none";
            pathPreview.classList.remove("is-moving");
            pathPreview.textContent = "";
        }

        // Cloner les boutons pour supprimer d'anciens listeners
        const freshSave = btnSave.cloneNode(true);
        freshSave.disabled = false;
        freshSave.textContent = "Enregistrer & Synchroniser";
        btnSave.replaceWith(freshSave);
        const freshCancel = btnCancel.cloneNode(true);
        btnCancel.replaceWith(freshCancel);
        const freshClose = btnClose.cloneNode(true);
        btnClose.replaceWith(freshClose);

        let isPromptingUnsaved = false;
        const closeImmediately = () => this.closeEditModal();
        const attemptClose = async () => {
            if (isPromptingUnsaved) return;
            if (typeof hasUnsavedChanges === "function") {
                let dirty = false;
                try {
                    dirty = Boolean(hasUnsavedChanges());
                } catch (_) {
                    dirty = false;
                }
                if (dirty && typeof window.showModalConfirm === "function") {
                    isPromptingUnsaved = true;
                    try {
                        const leave = await window.showModalConfirm(
                            "Modifications non sauvegardées",
                            "Vous avez des modifications non enregistrées. Voulez-vous vraiment quitter sans sauvegarder ?",
                            "Quitter sans sauvegarder",
                            true,
                            "Continuer l'édition"
                        );
                        if (!leave) return;
                    } finally {
                        isPromptingUnsaved = false;
                    }
                }
            }
            closeImmediately();
        };

        freshCancel.addEventListener("click", () => { attemptClose(); });
        freshClose.addEventListener("click", () => { attemptClose(); });
        freshSave.addEventListener("click", async () => {
            freshSave.disabled = true;
            const prevLabel = freshSave.textContent;
            freshSave.textContent = "Synchronisation...";
            try {
                const ok = await onSave(freshSave);
                if (ok) closeImmediately();
            } catch (err) {
                if (typeof showToast === "function") {
                    showToast("Erreur : " + err.message, "danger");
                }
            } finally {
                freshSave.disabled = false;
                freshSave.textContent = prevLabel;
            }
        });

        if (this._modalEscUnbind) this._modalEscUnbind();
        const onKey = (e) => {
            if (e.key === "Escape") {
                if (isPromptingUnsaved) return;
                const customModal = document.getElementById("custom-modal-backdrop");
                if (customModal && customModal.classList.contains("active")) return;
                e.preventDefault();
                e.stopPropagation();
                attemptClose();
            }
        };
        window.addEventListener("keydown", onKey, true);
        this._modalEscUnbind = () => window.removeEventListener("keydown", onKey, true);

        if (this._modalBackdropClickUnbind) this._modalBackdropClickUnbind();
        const onBackdropClick = (e) => {
            if (e.target === backdrop) {
                attemptClose();
            }
        };
        backdrop.addEventListener("click", onBackdropClick);
        this._modalBackdropClickUnbind = () => backdrop.removeEventListener("click", onBackdropClick);

        if (typeof onOpen === "function") onOpen(pathPreview);

        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");
    },

    openRenameArtistModal(artistName) {
        if (!this.canMutate() || !artistName) return;
        const libRoot = this._getLibraryRootDisplay();

        this._showEditModal({
            title: `Renommer l'artiste « ${artistName} »`,
            compact: true,
            formHtml: `
                <div class="col-edit-field full-width">
                    <label for="col-edit-artist-input">Nouveau nom d'artiste (répercuté sur tous ses albums, tags Kid3 et dossiers)</label>
                    <input type="text" id="col-edit-artist-input" list="col-edit-artists-datalist" value="${escapeHtml(artistName)}" autocomplete="off">
                </div>
            `,
            onOpen: (previewEl) => {
                const inp = document.getElementById("col-edit-artist-input");
                const updatePrev = () => {
                    if (!previewEl || !inp) return;
                    const v = this._sanitizePreviewSegment(inp.value);
                    previewEl.style.display = "block";
                    previewEl.classList.toggle("is-moving", v !== artistName);
                    previewEl.textContent = `Dossier cible : ${libRoot}\\${v}\\<Albums>`;
                };
                if (inp) {
                    inp.addEventListener("input", updatePrev);
                    setTimeout(() => { inp.focus(); inp.select(); }, 60);
                }
                updatePrev();
            },
            onSave: async () => {
                const inp = document.getElementById("col-edit-artist-input");
                const newArtist = inp ? inp.value.trim() : "";
                if (!newArtist) throw new Error("Le nom d'artiste ne peut pas être vide.");
                if (newArtist === artistName) return true;

                const ap = window.AudioPlayer;
                const oldPaths = (ap && Array.isArray(ap.libraryAlbums))
                    ? ap.libraryAlbums.filter(a => (a.artist || "").trim().toLowerCase() === artistName.trim().toLowerCase()).map(a => a.path)
                    : [];
                let snap = null;
                if (ap && typeof ap.suspendPlaybackIfMatching === "function") {
                    for (const op of oldPaths) {
                        const s = ap.suspendPlaybackIfMatching(op);
                        if (s && s.suspended) { snap = s; break; }
                    }
                }
                if (snap && snap.suspended) {
                    if (ap && typeof ap.waitForPlaybackRelease === "function") {
                        await ap.waitForPlaybackRelease(snap, 140);
                    } else {
                        await new Promise((resolve) => setTimeout(resolve, 140));
                    }
                }

                const res = await fetch("/api/collection/edit/rename-artist", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ old_artist: artistName, new_artist: newArtist })
                });
                const data = await res.json();
                if (!res.ok || !data.success) {
                    if (ap && snap && typeof ap.resumeAfterPathRemap === "function") {
                        ap.resumeAfterPathRemap(snap, {}, {}, null);
                    }
                    throw new Error(data.detail || data.message || "Échec du renommage artiste.");
                }

                if (ap) {
                    if (ap.selectedArtistFilter && ap.selectedArtistFilter.toLowerCase() === artistName.toLowerCase()) {
                        ap.selectedArtistFilter = data.new_artist;
                    }
                    if (typeof ap.resumeAfterPathRemap === "function") {
                        ap.resumeAfterPathRemap(snap, data.file_mappings || {}, data.album_mappings || {}, { artist: data.new_artist });
                    }
                    if (typeof ap.refreshAfterCollectionMutation === "function") {
                        await ap.refreshAfterCollectionMutation({ forceAllRebuild: true });
                    }
                }
                this._syncMiniPlayerState();
                if (typeof loadCollectionAlbumsForEditor === "function") loadCollectionAlbumsForEditor();
                if (typeof ensureLibraryTagSuggestions === "function") ensureLibraryTagSuggestions(true);
                if (typeof showToast === "function") {
                    showToast(data.message || `Artiste renommé en « ${data.new_artist} ».`, "success");
                }
                return true;
            }
        });
    },

    openRenameGenreModal(genreName) {
        if (!this.canMutate() || !genreName) return;
        const isUnclassified = genreName.toLowerCase() === "non classé" || genreName.toLowerCase() === "unclassified";

        this._showEditModal({
            title: isUnclassified ? "Attribuer un genre aux albums non classés" : `Renommer le genre « ${genreName} »`,
            compact: true,
            formHtml: `
                <div class="col-edit-field full-width">
                    <label for="col-edit-genre-input">Nouveau nom de genre (écrit dans les tags Kid3 de tous les albums concernés)</label>
                    <input type="text" id="col-edit-genre-input" list="col-edit-genres-datalist" value="${escapeHtml(isUnclassified ? "" : genreName)}" placeholder="Ex: Rock, Jazz, Synthwave..." autocomplete="off">
                </div>
            `,
            onOpen: () => {
                const inp = document.getElementById("col-edit-genre-input");
                if (inp) setTimeout(() => { inp.focus(); inp.select(); }, 60);
            },
            onSave: async () => {
                const inp = document.getElementById("col-edit-genre-input");
                const newGenre = inp ? inp.value.trim() : "";
                if (!newGenre) throw new Error("Le genre ne peut pas être vide.");

                const res = await fetch("/api/collection/edit/rename-genre", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ old_genre: genreName, new_genre: newGenre })
                });
                const data = await res.json();
                if (!res.ok || !data.success) {
                    throw new Error(data.detail || data.message || "Échec du renommage de genre.");
                }

                const ap = window.AudioPlayer;
                if (ap) {
                    if (ap.selectedGenreFilter && ap.selectedGenreFilter.toLowerCase() === genreName.toLowerCase()) {
                        ap.selectedGenreFilter = data.new_genre;
                    }
                    if (typeof ap.refreshAfterCollectionMutation === "function") {
                        await ap.refreshAfterCollectionMutation({ forceAllRebuild: true });
                    }
                }
                this._syncMiniPlayerState();
                if (typeof ensureLibraryTagSuggestions === "function") ensureLibraryTagSuggestions(true);
                if (typeof showToast === "function") {
                    showToast(data.message || `Genre mis à jour : « ${data.new_genre} ».`, "success");
                }
                return true;
            }
        });
    },

    async openEditAlbumModal(albumPath) {
        if (!this.canMutate() || !albumPath) return;
        let info;
        try {
            const res = await fetch(`/api/album/info?path=${encodeURIComponent(albumPath)}&force=true`);
            if (!res.ok) throw new Error("Impossible de charger les détails de l'album.");
            info = await res.json();
        } catch (err) {
            if (typeof showToast === "function") showToast(err.message, "danger");
            return;
        }

        const libRoot = this._getLibraryRootDisplay();
        const curType = info.manual_type || info.album_type || "album";
        const discFolderRe = /(?:^|[\\/])(?:cd|disc|disque|disk)\s*(\d+)(?:[\\/]|$)/i;
        let workingTracks = (info.tracks || []).map((t, i) => {
            const fp = t.filepath || t.path || (t.filename ? `${albumPath}\\${t.filename}` : "");
            let dNum = parseInt(t.disc_number, 10) || 0;
            if (!dNum && fp) {
                const dm = fp.match(discFolderRe);
                if (dm) dNum = parseInt(dm[1], 10) || 1;
            }
            const rawTn = parseInt(String(t.track_number || "").split("/")[0], 10);
            return {
                filepath: fp,
                filename: t.filename || "",
                title: t.title || t.filename || `Piste ${i + 1}`,
                artist: t.artist || info.album_artist || "",
                track_number: (rawTn > 0 ? String(rawTn) : String(i + 1)),
                disc_number: Math.max(1, dNum || 1),
                disc_total: Math.max(1, parseInt(t.disc_total, 10) || 1)
            };
        });

        const distinctInitDiscs = new Set(workingTracks.map(t => t.disc_number));
        let isMultiDiscEnabled = Boolean(
            info.is_multi_disc
            || distinctInitDiscs.size > 1
            || workingTracks.some(t => t.disc_number > 1 || t.disc_total > 1 || discFolderRe.test(t.filepath))
        );

        const computeDisplayNumbers = () => {
            if (!isMultiDiscEnabled) {
                return workingTracks.map((t, i) => {
                    const n = parseInt(String(t.track_number || "").split("/")[0], 10);
                    return n > 0 ? n : (i + 1);
                });
            }
            const perDisc = {};
            return workingTracks.map((t) => {
                const d = Math.max(1, parseInt(t.disc_number, 10) || 1);
                perDisc[d] = (perDisc[d] || 0) + 1;
                const n = parseInt(String(t.track_number || "").split("/")[0], 10);
                return n > 0 ? n : perDisc[d];
            });
        };

        const renderTracksList = () => {
            const listEl = document.getElementById("col-edit-tracks-list");
            const headerEl = document.getElementById("col-edit-tracks-header");
            if (headerEl) {
                headerEl.classList.toggle("has-multidisc", isMultiDiscEnabled);
                const discHdr = headerEl.querySelector(".col-edit-hdr-disc");
                if (discHdr && window.I18n && typeof window.I18n.tk === "function") {
                    const tip = window.I18n.tk("editor.discColTooltip");
                    if (tip && tip !== "editor.discColTooltip") discHdr.title = tip;
                }
            }
            if (!listEl) return;
            const displayNums = computeDisplayNumbers();
            listEl.innerHTML = workingTracks.map((t, i) => `
                <div class="col-edit-track-row${isMultiDiscEnabled ? " has-multidisc" : ""}" draggable="true" data-idx="${i}">
                    <span class="col-edit-drag-handle" title="Glisser pour réorganiser">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("queue", 13) : ""}</span>
                    ${isMultiDiscEnabled ? `<input type="number" min="1" max="99" class="col-edit-trk-disc" data-idx="${i}" value="${Math.max(1, parseInt(t.disc_number, 10) || 1)}" title="Numéro de disque">` : ""}
                    <input type="text" class="col-edit-trk-num" value="${String(displayNums[i]).padStart(2, "0")}" readonly title="Position de piste">
                    <input type="text" class="col-edit-trk-title" data-idx="${i}" value="${escapeHtml(t.title)}" placeholder="Titre">
                    <input type="text" class="col-edit-trk-artist" data-idx="${i}" list="col-edit-artists-datalist" value="${escapeHtml(t.artist)}" placeholder="Artiste">
                    <div class="col-edit-row-btns">
                        <button type="button" class="btn-row-up" data-idx="${i}" title="Monter" ${i === 0 ? "disabled" : ""}>▲</button>
                        <button type="button" class="btn-row-down" data-idx="${i}" title="Descendre" ${i === workingTracks.length - 1 ? "disabled" : ""}>▼</button>
                        <button type="button" class="btn-row-del is-del" data-idx="${i}" title="Supprimer ce titre">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("trash", 13) : ""}</button>
                    </div>
                </div>
            `).join("");

            listEl.querySelectorAll(".col-edit-trk-disc").forEach(inp => {
                inp.addEventListener("input", () => {
                    const idx = parseInt(inp.getAttribute("data-idx"), 10);
                    const val = Math.max(1, parseInt(inp.value, 10) || 1);
                    if (workingTracks[idx]) workingTracks[idx].disc_number = val;
                });
            });

            listEl.querySelectorAll(".col-edit-trk-title").forEach(inp => {
                inp.addEventListener("input", () => {
                    const idx = parseInt(inp.getAttribute("data-idx"), 10);
                    if (workingTracks[idx]) workingTracks[idx].title = inp.value;
                });
            });
            listEl.querySelectorAll(".col-edit-trk-artist").forEach(inp => {
                inp.addEventListener("input", () => {
                    const idx = parseInt(inp.getAttribute("data-idx"), 10);
                    if (workingTracks[idx]) workingTracks[idx].artist = inp.value;
                });
            });
            listEl.querySelectorAll(".btn-row-up").forEach(btn => {
                btn.addEventListener("click", () => {
                    const idx = parseInt(btn.getAttribute("data-idx"), 10);
                    if (idx > 0) {
                        const tmp = workingTracks[idx - 1];
                        workingTracks[idx - 1] = workingTracks[idx];
                        workingTracks[idx] = tmp;
                        renderTracksList();
                    }
                });
            });
            listEl.querySelectorAll(".btn-row-down").forEach(btn => {
                btn.addEventListener("click", () => {
                    const idx = parseInt(btn.getAttribute("data-idx"), 10);
                    if (idx < workingTracks.length - 1) {
                        const tmp = workingTracks[idx + 1];
                        workingTracks[idx + 1] = workingTracks[idx];
                        workingTracks[idx] = tmp;
                        renderTracksList();
                    }
                });
            });
            listEl.querySelectorAll(".btn-row-del").forEach(btn => {
                btn.addEventListener("click", async () => {
                    const idx = parseInt(btn.getAttribute("data-idx"), 10);
                    const trk = workingTracks[idx];
                    if (!trk) return;
                    const ok = await this.confirmAndDelete({
                        path: trk.filepath,
                        type: "track",
                        name: trk.title
                    });
                    if (ok) {
                        workingTracks.splice(idx, 1);
                        if (workingTracks.length === 0) {
                            this.closeEditModal();
                        } else {
                            renderTracksList();
                        }
                    }
                });
            });

            // Drag & Drop réorganisation
            listEl.querySelectorAll(".col-edit-track-row").forEach(row => {
                row.addEventListener("dragstart", (e) => {
                    this._dragSrcIndex = parseInt(row.getAttribute("data-idx"), 10);
                    row.classList.add("is-dragging");
                    e.dataTransfer.effectAllowed = "move";
                });
                row.addEventListener("dragend", () => {
                    row.classList.remove("is-dragging");
                    listEl.querySelectorAll(".drag-over").forEach(el => el.classList.remove("drag-over"));
                });
                row.addEventListener("dragover", (e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    row.classList.add("drag-over");
                });
                row.addEventListener("dragleave", () => {
                    row.classList.remove("drag-over");
                });
                row.addEventListener("drop", (e) => {
                    e.preventDefault();
                    row.classList.remove("drag-over");
                    const targetIdx = parseInt(row.getAttribute("data-idx"), 10);
                    if (this._dragSrcIndex >= 0 && targetIdx >= 0 && this._dragSrcIndex !== targetIdx) {
                        const moved = workingTracks.splice(this._dragSrcIndex, 1)[0];
                        workingTracks.splice(targetIdx, 0, moved);
                        renderTracksList();
                    }
                    this._dragSrcIndex = -1;
                });
            });
        };

        const initialAlbumType = info.manual_type ? curType : "auto";
        let initialSnapshot = "";
        const buildAlbumSnapshot = () => {
            const titleVal = (document.getElementById("col-edit-alb-title")?.value || "").trim();
            const artistVal = (document.getElementById("col-edit-alb-artist")?.value || "").trim();
            const yearVal = (document.getElementById("col-edit-alb-year")?.value || "").trim();
            const genreVal = (document.getElementById("col-edit-alb-genre")?.value || "").trim();
            const typeVal = (document.getElementById("col-edit-alb-type")?.value || "auto").trim();
            const tracksSnap = workingTracks.map((t) => ({
                fp: t.filepath || t.filename || "",
                t: (t.title || "").trim(),
                a: (t.artist || "").trim(),
                n: String(t.track_number || "").trim(),
                d: Math.max(1, parseInt(t.disc_number, 10) || 1)
            }));
            return JSON.stringify({
                title: titleVal,
                artist: artistVal,
                year: yearVal,
                genre: genreVal,
                type: typeVal,
                multiDisc: Boolean(isMultiDiscEnabled),
                tracks: tracksSnap
            });
        };

        this._showEditModal({
            title: `Éditer & Réorganiser « ${info.album_name || "Album"} »`,
            compact: false,
            tracksSectionVisible: true,
            hasUnsavedChanges: () => Boolean(initialSnapshot) && buildAlbumSnapshot() !== initialSnapshot,
            formHtml: `
                <div class="col-edit-field">
                    <label for="col-edit-alb-title">Titre de l'album</label>
                    <input type="text" id="col-edit-alb-title" list="col-edit-albums-datalist" value="${escapeHtml(info.album_name || "")}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-alb-artist">Artiste de l'album (déplace le dossier si modifié)</label>
                    <input type="text" id="col-edit-alb-artist" list="col-edit-artists-datalist" value="${escapeHtml(info.album_artist || "")}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-alb-year">Année</label>
                    <div class="col-edit-input-with-btn">
                        <input type="text" id="col-edit-alb-year" value="${escapeHtml(info.year || "")}" placeholder="Ex: 2013">
                        <button type="button" id="col-edit-detect-year-btn" class="btn-col-edit-detect" title="Rechercher l'année officielle de sortie">Année officielle</button>
                    </div>
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-alb-genre">Genre</label>
                    <div class="col-edit-input-with-btn">
                        <input type="text" id="col-edit-alb-genre" list="col-edit-genres-datalist" value="${escapeHtml(info.genre || "")}" placeholder="Ex: Rock, Pop...">
                        <button type="button" id="col-edit-detect-genre-btn" class="btn-col-edit-detect" title="Détecter automatiquement le genre">Détecter genre</button>
                    </div>
                </div>
                <div class="col-edit-field full-width">
                    <label for="col-edit-alb-type">Type de dossier</label>
                    <select id="col-edit-alb-type">
                        <option value="auto" ${initialAlbumType === "auto" ? "selected" : ""}>Auto</option>
                        <option value="album" ${initialAlbumType === "album" ? "selected" : ""}>Album</option>
                        <option value="single" ${initialAlbumType === "single" ? "selected" : ""}>Single</option>
                        <option value="rip" ${initialAlbumType === "rip" ? "selected" : ""}>Rip</option>
                        <option value="concert" ${initialAlbumType === "concert" ? "selected" : ""}>Concert</option>
                        <option value="playlist" ${initialAlbumType === "playlist" ? "selected" : ""}>Playlist (suffixe [Playlist] conservé)</option>
                    </select>
                </div>
            `,
            onOpen: (previewEl) => {
                const tInp = document.getElementById("col-edit-alb-title");
                const aInp = document.getElementById("col-edit-alb-artist");
                const yInp = document.getElementById("col-edit-alb-year");
                const gInp = document.getElementById("col-edit-alb-genre");
                const typeSel = document.getElementById("col-edit-alb-type");
                const renumBtn = document.getElementById("col-edit-renumber-btn");
                const mdToggle = document.getElementById("col-edit-multidisc-toggle");
                const btnDetectYear = document.getElementById("col-edit-detect-year-btn");
                const btnDetectGenre = document.getElementById("col-edit-detect-genre-btn");

                if (btnDetectYear) {
                    btnDetectYear.addEventListener("click", async () => {
                        const albQ = (tInp?.value || "").trim();
                        const artQ = (aInp?.value || "").trim();
                        if (!albQ) {
                            if (typeof showToast === "function") showToast("Veuillez renseigner le titre de l'album.", "warning");
                            return;
                        }
                        btnDetectYear.disabled = true;
                        const prevTxt = btnDetectYear.textContent;
                        btnDetectYear.textContent = "Recherche...";
                        try {
                            const res = await fetch("/api/album/detect-year", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ album: albQ, artist: artQ })
                            });
                            const data = await res.json().catch(() => ({}));
                            if (res.ok && data.success && data.year) {
                                if (yInp) yInp.value = String(data.year);
                                if (typeof showToast === "function") showToast(`Année officielle détectée : ${data.year}.`, "success");
                            } else if (typeof showToast === "function") {
                                showToast(data.message || "Aucune année officielle trouvée.", "info");
                            }
                        } catch (err) {
                            if (typeof showToast === "function") showToast(`Erreur détection année : ${err.message}`, "danger");
                        } finally {
                            btnDetectYear.disabled = false;
                            btnDetectYear.textContent = prevTxt;
                        }
                    });
                }

                if (btnDetectGenre) {
                    btnDetectGenre.addEventListener("click", async () => {
                        const albQ = (tInp?.value || "").trim();
                        const artQ = (aInp?.value || "").trim();
                        if (!artQ || !albQ) {
                            if (typeof showToast === "function") showToast("Veuillez renseigner l'artiste et le titre de l'album.", "warning");
                            return;
                        }
                        btnDetectGenre.disabled = true;
                        const prevTxt = btnDetectGenre.textContent;
                        btnDetectGenre.textContent = "Détection...";
                        try {
                            const qs = new URLSearchParams({ artist: artQ, title: albQ, is_album: "true" });
                            const res = await fetch(`/api/genre/detect?${qs.toString()}`);
                            const data = await res.json().catch(() => ({}));
                            if (res.ok && data.success && data.genre) {
                                if (gInp) gInp.value = String(data.genre);
                                if (typeof showToast === "function") showToast(`Genre détecté : ${data.genre}.`, "success");
                            } else if (typeof showToast === "function") {
                                showToast("Aucun genre trouvé pour cet album.", "info");
                            }
                        } catch (err) {
                            if (typeof showToast === "function") showToast(`Erreur détection genre : ${err.message}`, "danger");
                        } finally {
                            btnDetectGenre.disabled = false;
                            btnDetectGenre.textContent = prevTxt;
                        }
                    });
                }

                const updatePrev = () => {
                    if (!previewEl || !tInp || !aInp) return;
                    let albName = tInp.value.trim() || "Album";
                    const selType = typeSel ? typeSel.value : curType;
                    if (selType === "playlist" && !/\s*\[playlist\]\s*$/i.test(albName)) {
                        albName = `${albName} [Playlist]`;
                    }
                    const artName = this._sanitizePreviewSegment(aInp.value);
                    const safeAlb = this._sanitizePreviewSegment(albName);
                    const nextPath = `${libRoot}\\${artName}\\${safeAlb}`;
                    const moving = nextPath.replace(/\\/g, "/").toLowerCase() !== albumPath.replace(/\\/g, "/").toLowerCase();
                    previewEl.style.display = "block";
                    previewEl.classList.toggle("is-moving", moving);
                    previewEl.textContent = moving
                        ? `Déplacement / Renommage : ${nextPath}`
                        : `Dossier : ${nextPath}`;
                };

                if (tInp) tInp.addEventListener("input", updatePrev);
                if (aInp) aInp.addEventListener("input", updatePrev);
                if (typeSel) typeSel.addEventListener("change", updatePrev);
                if (mdToggle) {
                    mdToggle.checked = isMultiDiscEnabled;
                    mdToggle.onchange = () => {
                        isMultiDiscEnabled = Boolean(mdToggle.checked);
                        if (isMultiDiscEnabled) {
                            workingTracks.forEach((t) => {
                                t.disc_number = Math.max(1, parseInt(t.disc_number, 10) || 1);
                            });
                        }
                        renderTracksList();
                    };
                }
                if (renumBtn) {
                    renumBtn.onclick = () => {
                        if (isMultiDiscEnabled) {
                            const perDisc = {};
                            workingTracks.forEach((t) => {
                                const d = Math.max(1, parseInt(t.disc_number, 10) || 1);
                                perDisc[d] = (perDisc[d] || 0) + 1;
                                t.track_number = String(perDisc[d]);
                            });
                        } else {
                            workingTracks.forEach((t, i) => { t.track_number = String(i + 1); });
                        }
                        renderTracksList();
                    };
                }
                updatePrev();
                renderTracksList();
                initialSnapshot = buildAlbumSnapshot();
            },
            onSave: async () => {
                const title = document.getElementById("col-edit-alb-title")?.value.trim() || "";
                const artist = document.getElementById("col-edit-alb-artist")?.value.trim() || "";
                const year = document.getElementById("col-edit-alb-year")?.value.trim() || "";
                const genre = document.getElementById("col-edit-alb-genre")?.value.trim() || "";
                const albumType = document.getElementById("col-edit-alb-type")?.value || "auto";
                if (!title) throw new Error("Le titre de l'album est requis.");
                if (!artist) throw new Error("L'artiste est requis.");

                const ap = window.AudioPlayer;
                const snap = (ap && typeof ap.suspendPlaybackIfMatching === "function")
                    ? ap.suspendPlaybackIfMatching(albumPath)
                    : null;
                if (snap && snap.suspended) {
                    if (ap && typeof ap.waitForPlaybackRelease === "function") {
                        await ap.waitForPlaybackRelease(snap, 140);
                    } else {
                        await new Promise((resolve) => setTimeout(resolve, 140));
                    }
                }

                const sendReq = async (allowMerge = false) => {
                    const perDiscSeq = {};
                    const serializedTracks = workingTracks.map((t, i) => {
                        const dNum = isMultiDiscEnabled ? Math.max(1, parseInt(t.disc_number, 10) || 1) : 1;
                        perDiscSeq[dNum] = (perDiscSeq[dNum] || 0) + 1;
                        const parsedNum = parseInt(String(t.track_number || "").split("/")[0], 10);
                        const tNum = isMultiDiscEnabled
                            ? (parsedNum > 0 ? parsedNum : perDiscSeq[dNum])
                            : (i + 1);
                        return {
                            filepath: t.filepath,
                            filename: t.filename,
                            title: t.title,
                            artist: t.artist,
                            track_number: tNum,
                            disc_number: dNum
                        };
                    });
                    const res = await fetch("/api/collection/edit/update-album", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            album_dir: albumPath,
                            title,
                            artist,
                            year: year || null,
                            genre: genre || null,
                            album_type: albumType,
                            multi_disc: isMultiDiscEnabled,
                            tracks: serializedTracks,
                            allow_merge: allowMerge
                        })
                    });
                    return { res, data: await res.json() };
                };

                let { res, data } = await sendReq(false);
                if (data && data.conflict === "album_exists") {
                    const confirmed = await showModalConfirm(
                        "Album déjà existant",
                        data.message || "Un album portant ce nom existe déjà sous cet artiste. Fusionner ?",
                        "Fusionner",
                        false
                    );
                    if (!confirmed) {
                        if (ap && snap && typeof ap.resumeAfterPathRemap === "function") {
                            ap.resumeAfterPathRemap(snap, {}, {}, null);
                        }
                        return false;
                    }
                    ({ res, data } = await sendReq(true));
                }

                if (!res.ok || !data.success) {
                    if (ap && snap && typeof ap.resumeAfterPathRemap === "function") {
                        ap.resumeAfterPathRemap(snap, {}, {}, null);
                    }
                    throw new Error(data.detail || data.message || "Échec de la mise à jour de l'album.");
                }

                // Appliquer le type d'album (.album_type) uniquement s'il a réellement changé
                if (albumType !== initialAlbumType) {
                    const finalAlbumDir = data.new_album_dir || data.album_dir || (data.album_mappings && data.album_mappings[albumPath]) || albumPath;
                    const typeRes = await fetch("/api/album/set-type", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            album_dir: finalAlbumDir,
                            album_type: albumType
                        })
                    });
                    const typeData = await typeRes.json().catch(() => ({}));
                    if (!typeRes.ok || !typeData.success) {
                        throw new Error(typeData.detail || typeData.message || "Échec de la mise à jour du type d'album.");
                    }
                }

                if (ap) {
                    if (typeof ap.resumeAfterPathRemap === "function") {
                        ap.resumeAfterPathRemap(
                            snap,
                            data.file_mappings || {},
                            data.album_mappings || {},
                            { artist: data.artist, album: data.album, album_title: data.album, genre: data.genre, year: data.year }
                        );
                    }
                    if (typeof ap.refreshAfterCollectionMutation === "function") {
                        await ap.refreshAfterCollectionMutation({ forceAllRebuild: true });
                    }
                }
                this._syncMiniPlayerState();
                if (typeof loadCollectionAlbumsForEditor === "function") loadCollectionAlbumsForEditor();
                if (typeof ensureLibraryTagSuggestions === "function") ensureLibraryTagSuggestions(true);
                if (typeof showToast === "function") {
                    showToast(data.message || "Album mis à jour et synchronisé.", "success");
                }
                return true;
            }
        });
    },

    openEditTrackModal(trackObj, albumObj = null) {
        if (!this.canMutate() || !trackObj) return;
        const trackPath = trackObj.filepath || trackObj.path || (albumObj && albumObj.path && trackObj.filename ? `${albumObj.path}\\${trackObj.filename}` : "");
        if (!trackPath) return;

        const libRoot = this._getLibraryRootDisplay();
        const curTitle = trackObj.title || trackObj.filename || "";
        const curArtist = trackObj.artist || (albumObj && albumObj.artist) || "";
        const curAlbArtist = (albumObj && albumObj.artist) || trackObj.album_artist || curArtist;
        const curAlbum = (albumObj && albumObj.title) || trackObj.album || "";
        const curNum = String(trackObj.track_number || "").split("/")[0].trim();
        const curYear = (albumObj && albumObj.year) || trackObj.year || "";
        const curGenre = trackObj.genre || (albumObj && albumObj.genre) || "";

        this._showEditModal({
            title: `Éditer / Déplacer le titre « ${curTitle} »`,
            compact: true,
            tracksSectionVisible: false,
            formHtml: `
                <div class="col-edit-field full-width">
                    <label for="col-edit-t-title">Titre</label>
                    <input type="text" id="col-edit-t-title" value="${escapeHtml(curTitle)}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-t-artist">Artiste de la piste</label>
                    <input type="text" id="col-edit-t-artist" list="col-edit-artists-datalist" value="${escapeHtml(curArtist)}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-t-alb-artist">Artiste de l'album (dossier parent)</label>
                    <input type="text" id="col-edit-t-alb-artist" list="col-edit-artists-datalist" value="${escapeHtml(curAlbArtist)}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-t-album">Album cible (déplace le fichier si modifié)</label>
                    <input type="text" id="col-edit-t-album" list="col-edit-albums-datalist" value="${escapeHtml(curAlbum)}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-t-num">N° de piste</label>
                    <input type="number" min="1" id="col-edit-t-num" value="${escapeHtml(curNum)}">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-t-year">Année</label>
                    <input type="text" id="col-edit-t-year" value="${escapeHtml(curYear)}" placeholder="Ex: 2013">
                </div>
                <div class="col-edit-field">
                    <label for="col-edit-t-genre">Genre</label>
                    <input type="text" id="col-edit-t-genre" list="col-edit-genres-datalist" value="${escapeHtml(curGenre)}">
                </div>
            `,
            onOpen: (previewEl) => {
                const tInp = document.getElementById("col-edit-t-title");
                const aaInp = document.getElementById("col-edit-t-alb-artist");
                const albInp = document.getElementById("col-edit-t-album");
                const numInp = document.getElementById("col-edit-t-num");
                const extMatch = trackPath.match(/\.[^.\\/]+$/);
                const ext = extMatch ? extMatch[0].toLowerCase() : ".m4a";

                const updatePrev = () => {
                    if (!previewEl) return;
                    const artDir = this._sanitizePreviewSegment(aaInp?.value || curAlbArtist);
                    const albDir = this._sanitizePreviewSegment(albInp?.value || curAlbum);
                    const tit = this._sanitizePreviewSegment(tInp?.value || curTitle);
                    const num = numInp && numInp.value ? String(parseInt(numInp.value, 10) || 1).padStart(2, "0") + " - " : "";
                    const target = `${libRoot}\\${artDir}\\${albDir}\\${num}${tit}${ext}`;
                    const movingAlbum = (
                        artDir.toLowerCase() !== this._sanitizePreviewSegment(curAlbArtist).toLowerCase() ||
                        albDir.toLowerCase() !== this._sanitizePreviewSegment(curAlbum).toLowerCase()
                    );
                    previewEl.style.display = "block";
                    previewEl.classList.toggle("is-moving", movingAlbum);
                    previewEl.textContent = movingAlbum
                        ? `Déplacement vers : ${target}`
                        : `Fichier cible : ${target}`;
                };

                [tInp, aaInp, albInp, numInp].forEach(el => {
                    if (el) el.addEventListener("input", updatePrev);
                });
                updatePrev();
                if (tInp) setTimeout(() => { tInp.focus(); tInp.select(); }, 60);
            },
            onSave: async () => {
                const title = document.getElementById("col-edit-t-title")?.value.trim() || "";
                const artist = document.getElementById("col-edit-t-artist")?.value.trim() || "";
                const albumArtist = document.getElementById("col-edit-t-alb-artist")?.value.trim() || "";
                const album = document.getElementById("col-edit-t-album")?.value.trim() || "";
                const numRaw = document.getElementById("col-edit-t-num")?.value.trim() || "";
                const year = document.getElementById("col-edit-t-year")?.value.trim() || "";
                const genre = document.getElementById("col-edit-t-genre")?.value.trim() || "";
                if (!title) throw new Error("Le titre est requis.");

                const ap = window.AudioPlayer;
                const snap = (ap && typeof ap.suspendPlaybackIfMatching === "function")
                    ? ap.suspendPlaybackIfMatching(trackPath)
                    : null;
                if (snap && snap.suspended) {
                    if (ap && typeof ap.waitForPlaybackRelease === "function") {
                        await ap.waitForPlaybackRelease(snap, 140);
                    } else {
                        await new Promise((resolve) => setTimeout(resolve, 140));
                    }
                }

                const res = await fetch("/api/collection/edit/update-track", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        track_path: trackPath,
                        title,
                        artist: artist || null,
                        album_artist: albumArtist || null,
                        album: album || null,
                        track_number: numRaw ? parseInt(numRaw, 10) : null,
                        year: year || null,
                        genre: genre || null
                    })
                });
                const data = await res.json();
                if (!res.ok || !data.success) {
                    if (ap && snap && typeof ap.resumeAfterPathRemap === "function") {
                        ap.resumeAfterPathRemap(snap, {}, {}, null);
                    }
                    throw new Error(data.detail || data.message || "Échec de la modification du titre.");
                }

                if (ap) {
                    if (data.source_album_deleted && ap.isAlbumDetailOpen && ap.detailAlbumPath &&
                        ap._normTrackPath(ap.detailAlbumPath) === ap._normTrackPath(data.old_album_dir)) {
                        ap.closeAlbumDetail(false);
                    }
                    if (typeof ap.resumeAfterPathRemap === "function") {
                        ap.resumeAfterPathRemap(
                            snap,
                            data.file_mappings || {},
                            {},
                            { track_title: data.title, title: data.title, artist: data.artist, album: data.album, genre: data.genre, year: data.year }
                        );
                    }
                    if (typeof ap.refreshAfterCollectionMutation === "function") {
                        await ap.refreshAfterCollectionMutation({ forceAllRebuild: true });
                    }
                }
                this._syncMiniPlayerState();
                if (typeof loadCollectionAlbumsForEditor === "function") loadCollectionAlbumsForEditor();
                if (typeof ensureLibraryTagSuggestions === "function") ensureLibraryTagSuggestions(true);
                if (typeof showToast === "function") {
                    showToast(data.message || "Titre mis à jour.", "success");
                }
                return true;
            }
        });
    },

    async moveTrackOrderQuick(albumPath, trackIndex, direction) {
        if (!this.canMutate() || !albumPath) return;
        const delta = direction < 0 ? -1 : 1;
        try {
            const resInfo = await fetch(`/api/album/info?path=${encodeURIComponent(albumPath)}&force=true`);
            if (!resInfo.ok) throw new Error("Impossible de charger l'album.");
            const info = await resInfo.json();
            const tracks = (info.tracks || []).slice().sort((a, b) => (parseInt(a.track_number, 10) || 0) - (parseInt(b.track_number, 10) || 0));
            const targetIdx = trackIndex + delta;
            if (trackIndex < 0 || trackIndex >= tracks.length || targetIdx < 0 || targetIdx >= tracks.length) return;

            const tmp = tracks[targetIdx];
            tracks[targetIdx] = tracks[trackIndex];
            tracks[trackIndex] = tmp;

            const ap = window.AudioPlayer;
            const snap = (ap && typeof ap.suspendPlaybackIfMatching === "function")
                ? ap.suspendPlaybackIfMatching(albumPath)
                : null;
            if (snap && snap.suspended) {
                if (ap && typeof ap.waitForPlaybackRelease === "function") {
                    await ap.waitForPlaybackRelease(snap, 140);
                } else {
                    await new Promise((resolve) => setTimeout(resolve, 140));
                }
            }

            const res = await fetch("/api/collection/edit/reorder-tracks", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    album_dir: albumPath,
                    ordered_filepaths: tracks.map(t => t.filepath || t.path || `${albumPath}\\${t.filename}`)
                })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                if (ap && snap && typeof ap.resumeAfterPathRemap === "function") {
                    ap.resumeAfterPathRemap(snap, {}, {}, null);
                }
                throw new Error(data.detail || data.message || "Échec du réordonnancement.");
            }

            if (ap) {
                if (typeof ap.resumeAfterPathRemap === "function") {
                    ap.resumeAfterPathRemap(snap, data.file_mappings || {}, {}, null);
                }
                if (typeof ap.refreshAfterCollectionMutation === "function") {
                    await ap.refreshAfterCollectionMutation({ forceAllRebuild: true });
                }
            }
            if (typeof showToast === "function") {
                showToast("Ordre des pistes mis à jour.", "success", 1800);
            }
        } catch (err) {
            if (typeof showToast === "function") {
                showToast("Erreur réordonnancement : " + err.message, "danger");
            }
        }
    },

    /**
     * Ouvre le sélecteur de jaquette du Sas pour un album de la bibliothèque
     * sans toucher au brouillon ni à la sélection ouverte dans le Sas & Éditeur.
     */
    openChangeAlbumCoverModal(albumPath, albumMeta = null) {
        const cleanPath = String(albumPath || "").trim();
        if (!cleanPath) return;
        if (typeof window.openCoverSearchModal !== "function") {
            if (typeof showToast === "function") {
                showToast("Le sélecteur de jaquette n'est pas encore prêt.", "warning");
            }
            return;
        }

        const normPath = (p) => String(p || "").replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "").trim();
        const targetNorm = normPath(cleanPath);
        const ap = window.AudioPlayer;

        let resolved = albumMeta && typeof albumMeta === "object" ? { ...albumMeta } : null;
        if (!resolved && ap && Array.isArray(ap.libraryAlbums)) {
            resolved = ap.libraryAlbums.find(a => normPath(a.path) === targetNorm) || null;
        }
        if (!resolved && ap && ap.allCatalog && Array.isArray(ap.allCatalog.albums)) {
            resolved = ap.allCatalog.albums.find(a => normPath(a.path) === targetNorm) || null;
        }

        const fallbackTitle = cleanPath.split(/[\\/]/).filter(Boolean).pop() || "Album";
        const overrideAlbum = {
            path: cleanPath,
            title: (resolved && (resolved.title || resolved.album_name)) || fallbackTitle,
            artist: (resolved && (resolved.artist || resolved.album_artist)) || "",
            cover_url: (resolved && resolved.cover_url) || `/api/audio/cover?path=${encodeURIComponent(cleanPath)}`,
            fromCollectionEditMode: true
        };

        window.openCoverSearchModal(null, overrideAlbum, "Fichier local", {
            onCoverUpdated: ({ albumPath: updatedPath, coverUrl }) => {
                // Rafraîchir la vue détaillée si cet album est actuellement ouvert
                if (ap && ap.openedDetailAlbumPath && normPath(ap.openedDetailAlbumPath) === normPath(updatedPath)) {
                    const detailImg = document.querySelector("#player-album-detail-block .all-album-cover-img");
                    if (detailImg && coverUrl) {
                        detailImg.src = coverUrl;
                    }
                }
            }
        });
    }
};

window.CollectionEditMode = CollectionEditMode;
window.openFolderInExplorer = (targetPath) => CollectionEditMode.openFolderInExplorer(targetPath);
