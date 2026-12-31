// =========================================================
// SoundStash - Module Workshop / Download
// Téléchargement de flux, import local & file d'attente
// =========================================================

// =========================================================
// Téléchargement Direct depuis la Recherche
// =========================================================
async function downloadItemFromSearch(url, title, formatParam, btnEl = null, originalHtml = null, item = null) {
    if (btnEl) {
        btnEl.disabled = true;
        btnEl.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 13) : ""} Ajout...`;
    }
    try {
        const defaultQuality = currentConfig.default_quality || (document.getElementById("quality-select") ? document.getElementById("quality-select").value : "auto");
        const videoQuality = document.getElementById("video-quality-select") ? document.getElementById("video-quality-select").value : (currentConfig.default_video_quality || "1080p");
        const autoRetag = currentConfig.auto_retag !== false;
        const namingPattern = currentConfig.naming_pattern || "{track:02d} {title}";
        const cleanTitles = currentConfig.clean_titles !== false;

        const isPlaylist = isPlaylistUrlOrItem(item, url);
        const itemType = (item && item.type) ? String(item.type).toLowerCase() : "";
        const isAlbumRelease = itemType === "album" || itemType === "ep" || itemType === "single" || url.includes("OLAK") || url.includes("MPREb_");

        const effectiveTitle = (item && item.title) ? item.title : title;
        const rawArtist = (item && item.artist) ? item.artist.trim() : "";
        const effectiveArtist = (rawArtist && rawArtist.toLowerCase() !== "artiste inconnu") ? rawArtist : null;
        const effectiveAlbum = (isPlaylist || isAlbumRelease) ? effectiveTitle : null;
        const effectiveYear = (item && item.year) ? String(item.year).trim() : null;

        const dlRes = await fetch("/api/download", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: url,
                title: effectiveTitle,
                format: formatParam,
                quality: defaultQuality,
                video_quality: videoQuality,
                auto_retag: autoRetag,
                naming_pattern: namingPattern,
                clean_titles: cleanTitles,
                is_playlist: isPlaylist,
                custom_album: effectiveAlbum,
                custom_artist: effectiveArtist,
                custom_year: effectiveYear,
                origin_album: (item && item.type === "track" && item.album) ? item.album : null,
                thumbnail_url: item && item.thumbnail ? item.thumbnail : null
            })
        });

        const dlData = await dlRes.json();
        if (dlData.success) {
            const isPlayerBtn = btnEl && (btnEl.id === "player-btn-download-online" || btnEl.id === "player-btn-download-album" || btnEl.id === "mini-player-download-btn");
            if (btnEl && !isPlayerBtn) {
                btnEl.innerHTML = `✓ Ajouté`;
            }
            const startedImmediately = (dlData.queue_count === 0);
            const successLabel = startedImmediately
                ? (formatParam === "mp4" ? `Clip vidéo "${title}" en cours de téléchargement (MP4) !` : `"${title}" en cours de téléchargement !`)
                : (formatParam === "mp4" ? `Clip vidéo "${title}" ajouté à la file d'attente (MP4) !` : `"${title}" ajouté à la file d'attente !`);
            const successAction = startedImmediately ? "Voir la progression" : "Voir la file";
            showToast(successLabel, successAction, () => {
                switchTab("tab-download");
            });

            if (item) {
                item.status = startedImmediately ? "downloading" : "queued";
                item.statusLabel = startedImmediately ? "En cours" : "En file";
                item.statusBadgeClass = startedImmediately ? "badge-status-downloading" : "badge-status-queued";
                if (typeof window.updateCardStatusBadge === "function") {
                    window.updateCardStatusBadge(item);
                }
            }
            if (btnEl && originalHtml && !isPlayerBtn) {
                setTimeout(() => {
                    btnEl.disabled = false;
                    btnEl.innerHTML = originalHtml;
                }, 2500);
            }
            if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
                AudioPlayer.updateOnlineDownloadButtons();
            }
        } else {
            if (btnEl && originalHtml) {
                btnEl.disabled = false;
                btnEl.innerHTML = originalHtml;
            }
            if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
                AudioPlayer.updateOnlineDownloadButtons();
            }
            await showModalAlert("Erreur", dlData.detail || "Impossible d'ajouter à la file d'attente.", "danger");
        }
    } catch (err) {
        if (btnEl && originalHtml) {
            btnEl.disabled = false;
            btnEl.innerHTML = originalHtml;
        }
        if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
            AudioPlayer.updateOnlineDownloadButtons();
        }
        await showModalAlert("Erreur réseau", err.message, "danger");
    }
}

function isYouTubeUrl(rawUrl) {
    if (!rawUrl) return false;
    try {
        const parsed = new URL(rawUrl.startsWith("http") ? rawUrl : ("https://" + rawUrl));
        const host = parsed.hostname.toLowerCase();
        return (
            host === "youtube.com" ||
            host.endsWith(".youtube.com") ||
            host === "youtu.be" ||
            host.endsWith(".youtu.be")
        );
    } catch (e) {
        return false;
    }
}

function setupDownloadForm() {
    const form = document.getElementById("download-form");
    const pasteBtn = document.getElementById("paste-btn");
    const urlInput = document.getElementById("url-input");
    const cancelBtn = document.getElementById("cancel-download-btn");
    const clearLogsBtn = document.getElementById("clear-logs-btn");
    const startBtn = document.getElementById("start-download-btn");
    const clearQueueBtn = document.getElementById("clear-queue-btn");

    // Bascule dynamique qualité audio / vidéo selon le format sélectionné
    const formatSelect = document.getElementById("format-select");
    const audioQualityGroup = document.getElementById("audio-quality-group");
    const videoQualityGroup = document.getElementById("video-quality-group");

    function updateFormatQualityVisibility() {
        if (!formatSelect) return;
        const isMp4 = formatSelect.value === "mp4";
        if (audioQualityGroup) audioQualityGroup.style.display = isMp4 ? "none" : "";
        if (videoQualityGroup) videoQualityGroup.style.display = isMp4 ? "" : "none";
    }

    if (formatSelect) {
        formatSelect.addEventListener("change", updateFormatQualityVisibility);
        updateFormatQualityVisibility();
    }


    function updateUrlSourceBadge() {
        const badge = document.getElementById("url-source-badge");
        if (!badge || !urlInput) return;
        const val = urlInput.value.trim();
        if (!val) {
            badge.style.display = "none";
            return;
        }
        badge.style.display = "inline-flex";
        if (isYouTubeUrl(val)) {
            badge.className = "badge-source-yt";
            badge.textContent = "Flux Web";
        } else {
            badge.className = "badge-source-ext";
            badge.textContent = "Source Externe";
        }
    }

    // Persistance du texte saisi dans l'URL et actualisation du badge de source
    if (urlInput) {
        urlInput.addEventListener("input", () => {
            const val = urlInput.value;
            updateUrlSourceBadge();
            try {
                if (val.trim()) {
                    localStorage.setItem("ytm_download_url", val);
                } else {
                    localStorage.removeItem("ytm_download_url");
                }
            } catch (e) {}
        });
    }

    pasteBtn.addEventListener("click", async () => {
        let pasted = false;

        // 0. Essai via l'API native Electron si disponible
        if (window.electronAPI && typeof window.electronAPI.readClipboard === "function") {
            try {
                const text = await window.electronAPI.readClipboard();
                if (text && text.trim()) {
                    urlInput.value = text.trim();
                    try { localStorage.setItem("ytm_download_url", urlInput.value); } catch (e) {}
                    pasted = true;
                }
            } catch (err) {
                console.warn("window.electronAPI.readClipboard error:", err);
            }
        }

        // 1. Essai via l'API Clipboard standard
        if (!pasted && navigator.clipboard && navigator.clipboard.readText) {
            try {
                const text = await navigator.clipboard.readText();
                if (text && text.trim()) {
                    urlInput.value = text.trim();
                    try { localStorage.setItem("ytm_download_url", urlInput.value); } catch (e) {}
                    pasted = true;
                }
            } catch (err) {
                console.warn("navigator.clipboard.readText inaccessible ou refusé:", err);
            }
        }

        // 2. Si non collé, donner le focus et tenter execCommand
        if (!pasted) {
            urlInput.focus();
            urlInput.select();
            try {
                if (document.execCommand("paste")) {
                    pasted = true;
                    try { localStorage.setItem("ytm_download_url", urlInput.value); } catch (e) {}
                }
            } catch (_) {}
        }

        updateUrlSourceBadge();

        // 3. Si toujours vide, afficher un message d'aide clair
        if (!pasted && !urlInput.value.trim()) {
            await showModalAlert(
                "Accès au Presse-papiers Bloqué",
                "L'accès direct au presse-papiers a été restreint par votre navigateur.\n\nVeuillez coller directement avec le raccourci Clavier Ctrl+V (ou clic droit > Coller) dans le champ de saisie.",
                "info"
            );
            urlInput.focus();
        }
    });

    clearLogsBtn.addEventListener("click", () => {
        document.getElementById("console-output").innerHTML = "";
    });

    cancelBtn.addEventListener("click", async () => {
        const confirmed = await showModalConfirm(
            "Annuler le téléchargement",
            "Voulez-vous vraiment annuler le téléchargement en cours ?",
            "Oui, Annuler",
            true
        );
        if (confirmed) {
            await fetch("/api/queue/cancel-current", { method: "POST" });
        }
    });

    if (clearQueueBtn) {
        clearQueueBtn.addEventListener("click", async () => {
            const confirmed = await showModalConfirm(
                "Vider la file d'attente",
                "Voulez-vous vraiment annuler tous les téléchargements en attente dans la file ?",
                "Tout annuler",
                true
            );
            if (confirmed) {
                await fetch("/api/queue/cancel-all", { method: "POST" });
            }
        });
    }

    async function handleDownloadSubmit(e) {
        if (e) e.preventDefault();
        
        let url = urlInput.value.trim();
        url = url.replace(/^["']|["']$/g, "").trim();

        if (!url) {
            await showModalAlert(
                "URL requise",
                "Veuillez renseigner ou coller une URL.",
                "warning"
            );
            urlInput.focus();
            return;
        }

        // Ajouter https:// si omis
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = "https://" + url;
        }

        const isExternal = !isYouTubeUrl(url);

        // Vider immédiatement la barre d'adresse et lui redonner le focus
        urlInput.value = "";
        updateUrlSourceBadge();
        urlInput.focus();
        try {
            localStorage.removeItem("ytm_download_url");
        } catch (e) {}

        const format = document.getElementById("format-select").value;
        const quality = document.getElementById("quality-select").value;
        const videoQuality = document.getElementById("video-quality-select") ? document.getElementById("video-quality-select").value : (currentConfig.default_video_quality || "1080p");
        const autoRetag = document.getElementById("auto-retag-checkbox").checked;
        const cleanTitles = document.getElementById("clean-titles-checkbox").checked;

        document.getElementById("progress-container").style.display = "block";

        const isPlaylist = isPlaylistUrlOrItem(null, url);
        const isAlbum = url.includes("OLAK") || url.includes("MPREb_") || url.includes("/album");
        currentTaskIsPlaylist = isPlaylist;
        currentTaskIsSingle = !isPlaylist && !isAlbum && (url.includes("watch?v=") || url.includes("/watch") || url.includes("/shorts/") || url.includes("youtu.be/"));
        const itemCountEl = document.getElementById("progress-item-count");
        if (itemCountEl) {
            itemCountEl.textContent = isPlaylist ? "Playlist" : (currentTaskIsSingle ? "Titre unique" : (isExternal ? "Source externe" : "Piste -- / --"));
        }

        try {
            const res = await fetch("/api/download", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    url: url,
                    format: format,
                    quality: quality,
                    video_quality: videoQuality,
                    auto_retag: autoRetag,
                    clean_titles: cleanTitles,
                    is_playlist: isPlaylist,
                    is_external: isExternal
                })
            });

            const result = await res.json();
            if (!res.ok) {
                await showModalAlert("Erreur", result.detail || "Erreur lors du démarrage du téléchargement.", "danger");
            }
        } catch (err) {
            await showModalAlert("Erreur réseau", err.message, "danger");
        }
    }

    form.addEventListener("submit", handleDownloadSubmit);

    function _sasDropTk(key, fallback, vars = null) {
        let out = fallback;
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key, vars);
            if (val && val !== key) return val;
        }
        if (vars && typeof vars === "object") {
            out = String(out).replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (
                Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m
            ));
        }
        return out;
    }

    function _extractDropPaths(dt) {
        if (!dt || !dt.files || dt.files.length === 0) return [];
        const paths = [];
        for (let i = 0; i < dt.files.length; i++) {
            const f = dt.files[i];
            let p = f.path;
            if (!p && window.electronAPI && typeof window.electronAPI.getPathForFile === "function") {
                try {
                    p = window.electronAPI.getPathForFile(f);
                } catch (err) {
                    console.warn("getPathForFile error:", err);
                }
            }
            if (p) paths.push(p);
        }
        return paths;
    }

    // Câblage de l'import local de médias et dépôt vers le Sas temporaire (temp_downloads/_external)
    async function handleLocalImport(paths) {
        if (!paths || paths.length === 0) return;
        showToast(_sasDropTk("sasDrop.toastCopying", "Copie vers le Sas temporaire..."), "info");
        try {
            const res = await fetch("/api/library/import-local", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ paths: Array.isArray(paths) ? paths : [paths] })
            });
            const data = await res.json();
            if (data.success) {
                const count = Number(data.imported_count || 0);
                const msg = _sasDropTk(
                    "sasDrop.toastSuccess",
                    "{count} élément(s) copié(s) dans le Sas temporaire (prêts à vérifier).",
                    { count }
                );
                showToast(msg, "success");
                if (typeof loadLibrary === "function") loadLibrary();
            } else {
                showToast(data.message || _sasDropTk("sasDrop.toastEmpty", "Aucun fichier audio ou vidéo compatible trouvé."), "warning");
            }
        } catch (e) {
            showToast(_sasDropTk("sasDrop.toastError", "Erreur import local : {error}", { error: e.message }), "danger");
        }
    }

    const btnImportFolder = document.getElementById("btn-import-folder");
    if (btnImportFolder) {
        btnImportFolder.addEventListener("click", async () => {
            let selected = "";
            if (window.electronAPI && typeof window.electronAPI.selectFolder === "function") {
                selected = await window.electronAPI.selectFolder();
            } else {
                const res = await fetch("/api/browse-folder", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({})
                });
                const bData = await res.json();
                selected = bData.path || "";
            }
            if (selected) {
                await handleLocalImport([selected]);
            }
        });
    }

    const btnImportFiles = document.getElementById("btn-import-files");
    if (btnImportFiles) {
        btnImportFiles.addEventListener("click", async () => {
            let files = [];
            if (window.electronAPI && typeof window.electronAPI.selectFiles === "function") {
                files = await window.electronAPI.selectFiles();
            } else {
                const input = document.createElement("input");
                input.type = "file";
                input.multiple = true;
                input.accept = "audio/*,video/*";
                input.onchange = () => {
                    const paths = Array.from(input.files).map(f => {
                        if (window.electronAPI && typeof window.electronAPI.getPathForFile === "function") {
                            const p = window.electronAPI.getPathForFile(f);
                            if (p) return p;
                        }
                        return f.path || f.name;
                    }).filter(Boolean);
                    if (paths.length > 0) handleLocalImport(paths);
                };
                input.click();
                return;
            }
            if (files && files.length > 0) {
                await handleLocalImport(files);
            }
        });
    }

    const dropZone = document.getElementById("import-drop-zone");
    if (dropZone) {
        dropZone.addEventListener("click", () => {
            if (btnImportFiles) btnImportFiles.click();
        });
        dropZone.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropZone.classList.add("drag-over");
        });
        dropZone.addEventListener("dragleave", (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropZone.classList.remove("drag-over");
        });
        dropZone.addEventListener("drop", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropZone.classList.remove("drag-over");
            const paths = _extractDropPaths(e.dataTransfer);
            if (paths.length > 0) {
                await handleLocalImport(paths);
            } else {
                showToast(_sasDropTk("sasDrop.toastNoPath", "Fichiers déposés sans chemin d'accès absolu accessible."), "warning");
            }
        });
    }

    // Glisser-déposer global Windows vers le Sas temporaire (hors Mode Soirée, hors drag interne, hors zones dédiées)
    const SPECIALIZED_DROP_SELECTOR = "#import-drop-zone, #cover-local-dropzone, .cover-dropzone, .album-cover-box, #cover-search-modal-backdrop";
    const globalOverlay = document.getElementById("global-sas-drop-overlay");
    let globalDragDepth = 0;

    function _isExternalFilesDrag(e) {
        const dt = e && e.dataTransfer;
        if (!dt || !dt.types) return false;
        const types = Array.from(dt.types);
        return types.includes("Files");
    }

    function _isTargetInSpecializedDropZone(target) {
        return Boolean(target && typeof target.closest === "function" && target.closest(SPECIALIZED_DROP_SELECTOR));
    }

    function _setGlobalDropOverlayVisible(visible) {
        if (!globalOverlay) return;
        globalOverlay.classList.toggle("is-visible", Boolean(visible));
        globalOverlay.setAttribute("aria-hidden", visible ? "false" : "true");
    }

    function _resetGlobalDropOverlay() {
        globalDragDepth = 0;
        _setGlobalDropOverlayVisible(false);
    }

    window.addEventListener("dragenter", (e) => {
        if (!_isExternalFilesDrag(e) || window.isPartyLockActive) return;
        if (_isTargetInSpecializedDropZone(e.target)) {
            _setGlobalDropOverlayVisible(false);
            return;
        }
        e.preventDefault();
        globalDragDepth++;
        _setGlobalDropOverlayVisible(true);
    });

    window.addEventListener("dragover", (e) => {
        if (!_isExternalFilesDrag(e)) return;
        if (_isTargetInSpecializedDropZone(e.target)) {
            _setGlobalDropOverlayVisible(false);
            return;
        }
        e.preventDefault();
        if (window.isPartyLockActive) {
            if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
            _setGlobalDropOverlayVisible(false);
            return;
        }
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        _setGlobalDropOverlayVisible(true);
    });

    window.addEventListener("dragleave", (e) => {
        if (!_isExternalFilesDrag(e)) return;
        globalDragDepth = Math.max(0, globalDragDepth - 1);
        if (globalDragDepth === 0) {
            _setGlobalDropOverlayVisible(false);
        }
    });

    window.addEventListener("drop", async (e) => {
        if (!_isExternalFilesDrag(e)) return;
        if (_isTargetInSpecializedDropZone(e.target)) {
            _resetGlobalDropOverlay();
            return;
        }
        e.preventDefault();
        _resetGlobalDropOverlay();
        if (window.isPartyLockActive) return;
        const paths = _extractDropPaths(e.dataTransfer);
        if (paths.length > 0) {
            await handleLocalImport(paths);
        } else {
            showToast(_sasDropTk("sasDrop.toastNoPath", "Fichiers déposés sans chemin d'accès absolu accessible."), "warning");
        }
    });

    window.addEventListener("blur", _resetGlobalDropOverlay);

    // Restauration de l'URL précédemment saisie
    try {
        const savedUrl = localStorage.getItem("ytm_download_url");
        if (savedUrl && urlInput) {
            urlInput.value = savedUrl;
            updateUrlSourceBadge();
        }
    } catch (e) {}
}


// Exports globaux
window.downloadItemFromSearch = downloadItemFromSearch;
window.setupDownloadForm = setupDownloadForm;
window.isYouTubeUrl = isYouTubeUrl;

