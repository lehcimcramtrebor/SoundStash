/**
 * SoundStash v7.4+ - Module Export USB / Externe & Baladeur
 * Profils 1-clic (Autoradio FAT32/ID3v2.3, Qualité Originale, Personnalisé),
 * détection des clés USB amovibles, jauge d'occupation réelle, export incrémental & SVG purs.
 */

(function () {
    const CART_STORAGE_KEY = "soundstash_export_cart_v1";
    const PROFILE_STORAGE_KEY = "soundstash_export_profile_v2";
    const PLAYLIST_MODES_STORAGE_KEY = "soundstash_export_playlist_modes_v1";
    const DEFAULT_PLAYLIST_EXPORT_MODE = "playlist_folder";
    let exportCart = [];
    let playlistExportModes = {};
    let currentProfile = "autoradio"; // "autoradio" | "original" | "custom"
    let detectedUsbDrives = [];
    let isExportRunning = false;
    let pollTimer = null;
    let lastCompletedDestDir = "";
    let lastOpenFolderResult = null;
    let estimateReqSeq = 0;

    function normalizePlaylistExportMode(mode) {
        const m = String(mode || "").trim().toLowerCase();
        return m === "artist_album" ? "artist_album" : "playlist_folder";
    }

    function extractPlaylistIdFromItem(item) {
        if (!item) return "";
        if (item.playlist_id) return String(item.playlist_id).trim();
        if (item.id) return String(item.id).trim();
        const p = String(item.path || "").trim();
        return p.startsWith("playlist:") ? p.slice("playlist:".length).trim() : "";
    }

    function loadPlaylistExportModes() {
        try {
            const raw = localStorage.getItem(PLAYLIST_MODES_STORAGE_KEY);
            const parsed = raw ? JSON.parse(raw) : {};
            playlistExportModes = {};
            if (parsed && typeof parsed === "object") {
                Object.keys(parsed).forEach((k) => {
                    const id = String(k || "").replace(/^playlist:/, "").trim();
                    if (id) playlistExportModes[id] = normalizePlaylistExportMode(parsed[k]);
                });
            }
        } catch (e) {
            playlistExportModes = {};
        }
    }

    function savePlaylistExportModes() {
        try {
            localStorage.setItem(PLAYLIST_MODES_STORAGE_KEY, JSON.stringify(playlistExportModes));
        } catch (e) {}
    }

    function getPlaylistExportMode(plId) {
        const cleanId = String(plId || "").replace(/^playlist:/, "").trim();
        if (!cleanId) return DEFAULT_PLAYLIST_EXPORT_MODE;
        if (playlistExportModes[cleanId]) {
            return normalizePlaylistExportMode(playlistExportModes[cleanId]);
        }
        return DEFAULT_PLAYLIST_EXPORT_MODE;
    }

    function setPlaylistExportMode(plId, mode, { silent = false } = {}) {
        const cleanId = String(plId || "").replace(/^playlist:/, "").trim();
        if (!cleanId) return DEFAULT_PLAYLIST_EXPORT_MODE;
        const norm = normalizePlaylistExportMode(mode);
        playlistExportModes[cleanId] = norm;
        exportCart.forEach((it) => {
            if (it && it.type === "playlist" && extractPlaylistIdFromItem(it) === cleanId) {
                it.export_mode = norm;
            }
        });
        savePlaylistExportModes();
        try {
            localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(exportCart));
        } catch (e) {}

        // Synchroniser instantanément tous les sélecteurs visibles (panier + modale picker)
        document.querySelectorAll(`.export-pl-mode-toggle[data-playlist-id="${CSS.escape ? CSS.escape(cleanId) : cleanId}"]`).forEach((wrap) => {
            wrap.querySelectorAll(".export-pl-mode-btn").forEach((b) => {
                const isAct = b.getAttribute("data-pl-mode") === norm;
                b.classList.toggle("active", isAct);
                b.setAttribute("aria-pressed", isAct ? "true" : "false");
            });
        });

        if (!silent) {
            refreshEstimate();
        }
        return norm;
    }

    function getActivePlaylistExportModes() {
        const map = {};
        Object.keys(playlistExportModes).forEach((k) => {
            if (k) map[k] = normalizePlaylistExportMode(playlistExportModes[k]);
        });
        exportCart.forEach((it) => {
            if (it && it.type === "playlist") {
                const pid = extractPlaylistIdFromItem(it);
                if (pid) {
                    map[pid] = getPlaylistExportMode(pid);
                }
            }
        });
        return map;
    }

    function buildPlaylistModeSelectorHtml(plId, activeMode) {
        const mode = normalizePlaylistExportMode(activeMode);
        const lblArtistAlbum = tk("exportPlaylist.modeArtistAlbum", null, "Artiste / Album");
        const lblPlaylistFolder = tk("exportPlaylist.modePlaylistFolder", null, "Dossier Playlist");
        const tipArtistAlbum = tk("exportPlaylist.modeArtistAlbumTip", null, "Range chaque titre dans Artiste/Album/NN - Titre en conservant son vrai numéro de piste d'origine et la pochette.");
        const tipPlaylistFolder = tk("exportPlaylist.modePlaylistFolderTip", null, "Range tous les titres dans Playlists/<Nom>/ numérotés dans l'ordre exact de la playlist (01, 02...).");
        return `
            <div class="export-pl-mode-toggle" data-playlist-id="${escapeHtml(plId)}" role="group" aria-label="${escapeHtml(tk("exportPlaylist.modeHint", null, "Mode d'export de la playlist"))}">
                <button type="button" class="export-pl-mode-btn${mode === "artist_album" ? " active" : ""}" data-pl-mode="artist_album" aria-pressed="${mode === "artist_album" ? "true" : "false"}" title="${escapeHtml(tipArtistAlbum)}">
                    ${svgIcon("albums", 12)}
                    <span>${escapeHtml(lblArtistAlbum)}</span>
                </button>
                <button type="button" class="export-pl-mode-btn${mode === "playlist_folder" ? " active" : ""}" data-pl-mode="playlist_folder" aria-pressed="${mode === "playlist_folder" ? "true" : "false"}" title="${escapeHtml(tipPlaylistFolder)}">
                    ${svgIcon("folder", 12)}
                    <span>${escapeHtml(lblPlaylistFolder)}</span>
                </button>
            </div>
        `;
    }

    function bindPlaylistModeToggle(containerEl, plId) {
        if (!containerEl || !plId) return;
        containerEl.querySelectorAll(".export-pl-mode-btn").forEach((btn) => {
            btn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                const chosen = btn.getAttribute("data-pl-mode");
                setPlaylistExportMode(plId, chosen);
            });
        });
    }

    function normalizeExportFolderPath(rawPath) {
        const trimmed = String(rawPath || "").trim();
        if (!trimmed) return "";
        if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("\\\\")) {
            let winPath = trimmed.replace(/\//g, "\\");
            if (/^[a-zA-Z]:$/.test(winPath)) {
                winPath += "\\";
            }
            return winPath;
        }
        return trimmed;
    }

    async function openExportResultFolder(explicitPath = "") {
        const resultModal = document.getElementById("export-result-modal-backdrop");
        const destInput = document.getElementById("export-dest-input");
        const rawTarget =
            explicitPath ||
            (resultModal && resultModal.dataset ? resultModal.dataset.exportDir : "") ||
            lastCompletedDestDir ||
            (destInput ? destInput.value.trim() : "");
        const targetPath = normalizeExportFolderPath(rawTarget);
        if (!targetPath) {
            showToast(tk("usbExport.openFolderMissing", null, "Dossier d'exportation introuvable sur le disque."), "warning");
            return { success: false, error: "empty_path" };
        }

        // Voie prioritaire Electron (processus principal au premier plan -> Explorateur Windows visible devant)
        if (window.electronAPI && typeof window.electronAPI.openFolder === "function") {
            try {
                const res = await window.electronAPI.openFolder(targetPath);
                lastOpenFolderResult = Object.assign({ invokedPath: targetPath, via: "electronAPI.openFolder" }, res || {});
                if (res && (res.success || res.ok)) {
                    return res;
                }
                const errMsg = (res && res.error) ? res.error : tk("usbExport.openFolderError", null, "Impossible d'ouvrir le dossier d'exportation.");
                showToast(errMsg, "warning");
                return res || { success: false, error: errMsg };
            } catch (e) {
                lastOpenFolderResult = { invokedPath: targetPath, via: "electronAPI.openFolder", success: false, error: e.message || String(e) };
                showToast(tk("usbExport.openFolderError", null, "Impossible d'ouvrir le dossier d'exportation."), "warning");
                return { success: false, error: e.message || String(e) };
            }
        }
        if (window.electronAPI && typeof window.electronAPI.openPath === "function") {
            try {
                const res = await window.electronAPI.openPath(targetPath);
                if (res && (res.success || res.ok)) {
                    return res;
                }
                const errMsg = (res && res.error) ? res.error : tk("usbExport.openFolderError", null, "Impossible d'ouvrir le dossier d'exportation.");
                showToast(errMsg, "warning");
                return res || { success: false, error: errMsg };
            } catch (e) {
                showToast(tk("usbExport.openFolderError", null, "Impossible d'ouvrir le dossier d'exportation."), "warning");
                return { success: false, error: e.message || String(e) };
            }
        }

        // Repli navigateur hors Electron
        try {
            const res = await fetch("/api/export/open-folder", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ folder_path: targetPath }),
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                const msg = errData.detail || tk("usbExport.openFolderError", null, "Impossible d'ouvrir le dossier d'exportation.");
                showToast(msg, "warning");
                return { success: false, error: msg };
            }
            return { success: true, path: targetPath };
        } catch (e) {
            showToast(tk("usbExport.openFolderError", null, "Impossible d'ouvrir le dossier d'exportation."), "warning");
            return { success: false, error: e.message || String(e) };
        }
    }

    const escapeHtml = window.escapeHtml || function (str) {
        if (!str) return "";
        return String(str).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);
    };

    function tk(key, vars = null, fallback = "") {
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key, vars);
            if (val && val !== key) return val;
        }
        if (fallback) {
            let out = fallback;
            if (vars && typeof vars === "object") {
                Object.keys(vars).forEach((k) => {
                    out = out.replace(new RegExp(`\\{${k}\\}`, "g"), String(vars[k]));
                });
            }
            return out;
        }
        return key;
    }

    function svgIcon(name, size = 14) {
        if (typeof window.getUiIconSvg === "function") {
            return window.getUiIconSvg(name, size) || "";
        }
        return "";
    }

    function guardPartyLock(actionPrompt, callback) {
        if (window.isPartyLockActive) {
            if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                window.PartyLock.requestUnlock(actionPrompt, callback);
            }
            return true;
        }
        return false;
    }

    function formatBytesHuman(bytes) {
        const b = Number(bytes) || 0;
        if (b <= 0) return "0 Mo";
        const mb = b / (1024 * 1024);
        if (mb >= 1024) {
            return `${(b / (1024 * 1024 * 1024)).toFixed(2)} Go`;
        }
        return `${mb.toFixed(1)} Mo`;
    }

    function formatPlaylistCounts(audioCount, videoCount, totalCount) {
        const a = Number(audioCount) || 0;
        const v = Number(videoCount) || 0;
        const tot = Number(totalCount) || (a + v);
        if (a > 0 && v > 0) return tk("exportPlaylist.countsMixed", { audio: a, video: v }, "{audio} audio • {video} vidéo");
        if (a > 0) return tk("exportPlaylist.countsAudio", { count: a }, "{count} piste(s) audio");
        if (v > 0) return tk("exportPlaylist.countsVideo", { count: v }, "{count} vidéo(s)");
        return tk("exportPlaylist.countsTotal", { count: tot }, "{count} élément(s)");
    }

    function isWebSocketConnected() {
        return Boolean(window.ws && window.ws.readyState === WebSocket.OPEN);
    }

    // Lecture de la configuration courante du formulaire
    function readFormExportSettings() {
        const segAudioConvert = document.getElementById("export-audio-mode-convert");
        const formatSelect = document.getElementById("export-audio-format-select");
        const bitrateSelect = document.getElementById("export-audio-bitrate-select");
        const videoExtractRadio = document.getElementById("export-video-mode-extract");
        const structSelect = document.querySelector('input[name="export_folder_structure"]:checked');
        const carSafeCheck = document.getElementById("export-car-safe-checkbox");
        const coverCheck = document.getElementById("export-copy-cover-checkbox");
        const playlistCheck = document.getElementById("export-generate-playlist-checkbox");
        const incrementalCheck = document.getElementById("export-incremental-checkbox");
        const normalizeCheck = document.getElementById("export-normalize-volume-checkbox");
        const allLibCheck = document.getElementById("export-all-library-checkbox");
        const destInput = document.getElementById("export-dest-input");
        const nameInput = document.getElementById("export-name-input");

        const isConvert = Boolean(segAudioConvert && segAudioConvert.classList.contains("active"));
        const carSafe = carSafeCheck ? Boolean(carSafeCheck.checked) : (currentProfile === "autoradio");

        return {
            profile: currentProfile,
            export_name: (nameInput ? nameInput.value.trim() : "") || "Export SoundStash",
            destination_dir: destInput ? destInput.value.trim() : "",
            audio_mode: isConvert ? "convert" : "copy",
            audio_format: formatSelect ? formatSelect.value : "mp3",
            audio_bitrate: bitrateSelect ? bitrateSelect.value : "320k",
            video_mode: (videoExtractRadio && videoExtractRadio.checked) ? "extract_audio" : "copy",
            folder_structure: structSelect ? structSelect.value : "flat",
            car_safe: carSafe,
            copy_cover_art: coverCheck ? Boolean(coverCheck.checked) : true,
            generate_playlist: playlistCheck ? Boolean(playlistCheck.checked) : true,
            incremental: incrementalCheck ? Boolean(incrementalCheck.checked) : true,
            normalize_volume: normalizeCheck ? Boolean(normalizeCheck.checked) : false,
            export_all_library: allLibCheck ? Boolean(allLibCheck.checked) : false,
            playlist_export_modes: getActivePlaylistExportModes(),
        };
    }

    function updateAdvancedSummaryChip() {
        const chip = document.getElementById("export-advanced-summary-chip");
        if (!chip) return;
        const cfg = readFormExportSettings();
        const fmtPart = (cfg.audio_mode === "copy" && !cfg.car_safe)
            ? tk("usbExport.chipOriginal", null, "Fichiers originaux")
            : `${(cfg.audio_format === "aac" ? "AAC .m4a" : cfg.audio_format.toUpperCase())}${(cfg.audio_format === "flac") ? "" : " " + cfg.audio_bitrate}`;
        const structPart = cfg.folder_structure === "flat"
            ? (cfg.car_safe ? "Racine FAT32" : "Racine directe")
            : (cfg.folder_structure === "artist_album_combined" ? "Artiste - Album" : "Artiste / Album");
        const plPart = cfg.generate_playlist ? (cfg.car_safe ? ".m3u" : ".m3u8") : tk("usbExport.chipNoPlaylist", null, "Sans playlist");
        chip.textContent = `${fmtPart} • ${structPart} • ${plPart}`;
    }

    function setAdvancedPanelExpanded(expanded) {
        const toggleBtn = document.getElementById("export-advanced-toggle-btn");
        const panel = document.getElementById("export-advanced-panel");
        if (!toggleBtn || !panel) return;
        toggleBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
        panel.style.display = expanded ? "flex" : "none";
    }

    function applyExportProfile(profileName, { expandCustom = true, triggerEstimate = true } = {}) {
        const validProfile = ["autoradio", "original", "custom"].includes(profileName) ? profileName : "autoradio";
        currentProfile = validProfile;
        try {
            localStorage.setItem(PROFILE_STORAGE_KEY, validProfile);
        } catch (e) {}

        document.querySelectorAll("#export-profiles-grid .export-profile-card").forEach((card) => {
            const isMatch = card.getAttribute("data-profile") === validProfile;
            card.classList.toggle("active", isMatch);
            card.setAttribute("aria-checked", isMatch ? "true" : "false");
        });

        const segAudioCopy = document.getElementById("export-audio-mode-copy");
        const segAudioConvert = document.getElementById("export-audio-mode-convert");
        const convertOptionsWrap = document.getElementById("export-audio-convert-options");
        const formatSelect = document.getElementById("export-audio-format-select");
        const bitrateSelect = document.getElementById("export-audio-bitrate-select");
        const videoExtractRadio = document.getElementById("export-video-mode-extract");
        const videoCopyRadio = document.getElementById("export-video-mode-copy");
        const carSafeCheck = document.getElementById("export-car-safe-checkbox");
        const coverCheck = document.getElementById("export-copy-cover-checkbox");
        const playlistCheck = document.getElementById("export-generate-playlist-checkbox");

        if (validProfile === "autoradio") {
            if (segAudioConvert && segAudioCopy) {
                segAudioConvert.classList.add("active");
                segAudioCopy.classList.remove("active");
            }
            if (convertOptionsWrap) convertOptionsWrap.style.display = "flex";
            if (formatSelect) formatSelect.value = "mp3";
            if (bitrateSelect) bitrateSelect.value = "320k";
            if (videoExtractRadio) videoExtractRadio.checked = true;
            const flatRadio = document.querySelector('input[name="export_folder_structure"][value="flat"]');
            if (flatRadio) flatRadio.checked = true;
            if (carSafeCheck) carSafeCheck.checked = true;
            if (playlistCheck) playlistCheck.checked = true;
            if (coverCheck) coverCheck.checked = false;
            setAdvancedPanelExpanded(false);
        } else if (validProfile === "original") {
            if (segAudioCopy && segAudioConvert) {
                segAudioCopy.classList.add("active");
                segAudioConvert.classList.remove("active");
            }
            if (convertOptionsWrap) convertOptionsWrap.style.display = "none";
            if (videoCopyRadio) videoCopyRadio.checked = true;
            const treeRadio = document.querySelector('input[name="export_folder_structure"][value="artist_album_track"]');
            if (treeRadio) treeRadio.checked = true;
            if (carSafeCheck) carSafeCheck.checked = false;
            if (playlistCheck) playlistCheck.checked = true;
            if (coverCheck) coverCheck.checked = true;
            setAdvancedPanelExpanded(false);
        } else if (expandCustom) {
            setAdvancedPanelExpanded(true);
        }

        updateAdvancedSummaryChip();
        if (triggerEstimate) refreshEstimate();
    }

    function markProfileAsCustomFromManualEdit() {
        if (currentProfile !== "custom") {
            currentProfile = "custom";
            try {
                localStorage.setItem(PROFILE_STORAGE_KEY, "custom");
            } catch (e) {}
            document.querySelectorAll("#export-profiles-grid .export-profile-card").forEach((card) => {
                const isCustom = card.getAttribute("data-profile") === "custom";
                card.classList.toggle("active", isCustom);
                card.setAttribute("aria-checked", isCustom ? "true" : "false");
            });
        }
        updateAdvancedSummaryChip();
        refreshEstimate();
    }

    function syncScopeUI(isAllLibrary) {
        const allLibCheck = document.getElementById("export-all-library-checkbox");
        const scopeCartBtn = document.getElementById("export-scope-cart-btn");
        const scopeLibBtn = document.getElementById("export-scope-library-btn");
        const cartCard = document.getElementById("export-cart-section-card");
        const allLibBanner = document.getElementById("export-all-lib-banner");

        if (allLibCheck) allLibCheck.checked = Boolean(isAllLibrary);
        if (scopeCartBtn) scopeCartBtn.classList.toggle("active", !isAllLibrary);
        if (scopeLibBtn) scopeLibBtn.classList.toggle("active", Boolean(isAllLibrary));
        if (cartCard) {
            cartCard.style.display = isAllLibrary ? "none" : "flex";
            cartCard.style.opacity = "1";
            cartCard.style.pointerEvents = "auto";
        }
        if (allLibBanner) {
            allLibBanner.style.display = isAllLibrary ? "flex" : "none";
        }
    }

    // Charger le panier persistant
    function loadCart() {
        try {
            const raw = localStorage.getItem(CART_STORAGE_KEY);
            exportCart = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(exportCart)) exportCart = [];
        } catch (e) {
            exportCart = [];
        }
        updateCartBadge();
    }

    // Sauvegarder le panier persistant
    function saveCart() {
        try {
            localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(exportCart));
        } catch (e) {}
        updateCartBadge();
        renderCartUI();
        refreshEstimate();
    }

    // Mettre à jour le badge de l'onglet dans l'Atelier + compteur du sélecteur de portée
    function updateCartBadge() {
        const count = exportCart.length;
        const badge = document.getElementById("export-cart-badge");
        if (badge) {
            badge.textContent = count;
            badge.style.display = count > 0 ? "inline-flex" : "none";
        }
        const scopeCount = document.getElementById("export-scope-cart-count");
        if (scopeCount) {
            scopeCount.textContent = count;
        }
    }

    // Ajouter des éléments au panier
    function addToExportCart(items, opts = {}) {
        if (!items) return { addedCount: 0, skippedCount: 0 };
        const arr = Array.isArray(items) ? items : [items];
        let addedCount = 0;
        let skippedCount = 0;

        arr.forEach((it) => {
            if (!it || !it.path) return;
            const exists = exportCart.some((c) => c.path === it.path && c.type === it.type);
            if (!exists) {
                const entry = {
                    type: it.type || "album",
                    path: it.path,
                    title: it.title || "Titre",
                    artist: it.artist || "Artiste",
                    album: it.album || "",
                    year: it.year || "",
                    genre: it.genre || "",
                    tracks_count: it.tracks_count || 1,
                };
                if (entry.type === "playlist") {
                    entry.id = it.id || it.playlist_id || String(it.path).replace(/^playlist:/, "");
                    entry.playlist_id = entry.id;
                    entry.audio_count = Number(it.audio_count) || 0;
                    entry.video_count = Number(it.video_count) || 0;
                    entry.is_smart = Boolean(it.is_smart);
                    entry.cover_url = it.cover_url || "";
                }
                exportCart.push(entry);
                addedCount++;
            } else {
                skippedCount++;
            }
        });

        if (addedCount > 0) {
            saveCart();
            if (!opts.silent) {
                showToast(tk("usbExport.toastItemsAdded", { count: addedCount }, "{count} élément(s) ajouté(s) au panier d'export."), "success");
            }
        } else if (!opts.silent) {
            showToast(tk("usbExport.toastItemsAlreadyInCart", null, "Les éléments sélectionnés sont déjà dans le panier d'export."), "info");
        }
        return { addedCount, skippedCount };
    }

    function removeFromExportCart(index) {
        if (index >= 0 && index < exportCart.length) {
            exportCart.splice(index, 1);
            saveCart();
        }
    }

    function removePathFromExportCart(path, type) {
        if (!path) return false;
        const initialLen = exportCart.length;
        exportCart = exportCart.filter((c) => !(c.path === path && (!type || c.type === type)));
        if (exportCart.length !== initialLen) {
            saveCart();
            showToast(tk("usbExport.toastItemRemoved", null, "Élément retiré du panier d'export."), "info");
            return true;
        }
        return false;
    }

    function clearExportCart() {
        if (exportCart.length === 0) return;
        exportCart = [];
        saveCart();
        showToast(tk("usbExport.toastCartCleared", null, "Le panier d'export a été vidé."), "info");
    }

    // Rendu de l'interface du panier (100 % SVG, zéro emoji)
    function renderCartUI() {
        const listEl = document.getElementById("export-cart-items-list");
        const emptyEl = document.getElementById("export-cart-empty-state");
        const playlistsCountEl = document.getElementById("export-cart-playlists-count");
        const audioCountEl = document.getElementById("export-cart-audio-count");
        const videoCountEl = document.getElementById("export-cart-video-count");
        const albumsCountEl = document.getElementById("export-cart-albums-count");

        if (!listEl) return;

        let playlistsCount = 0;
        let totalAudioCount = 0;
        let videoCount = 0;
        let albumsCount = 0;

        exportCart.forEach((it) => {
            if (it.type === "album") {
                albumsCount++;
                totalAudioCount += Number(it.tracks_count) || 0;
            } else if (it.type === "playlist") {
                playlistsCount++;
                totalAudioCount += Number(it.audio_count) || 0;
                videoCount += Number(it.video_count) || 0;
            } else if (it.type === "video") {
                videoCount++;
            } else {
                totalAudioCount++;
            }
        });

        if (playlistsCountEl) playlistsCountEl.textContent = playlistsCount;
        if (audioCountEl) audioCountEl.textContent = totalAudioCount;
        if (videoCountEl) videoCountEl.textContent = videoCount;
        if (albumsCountEl) albumsCountEl.textContent = albumsCount;

        if (exportCart.length === 0) {
            listEl.innerHTML = "";
            if (emptyEl) emptyEl.style.display = "flex";
            return;
        }

        if (emptyEl) emptyEl.style.display = "none";
        listEl.innerHTML = "";

        const hasPlaylistInCart = exportCart.some((it) => it && it.type === "playlist");
        if (hasPlaylistInCart) {
            const hintEl = document.createElement("div");
            hintEl.className = "export-pl-mode-hint";
            hintEl.textContent = tk(
                "exportPlaylist.modeHint",
                null,
                "Rangement sur la clé USB par playlist : Artiste / Album (hiérarchie d'origine) ou Dossier Playlist (numéroté dans l'ordre)."
            );
            listEl.appendChild(hintEl);
        }

        exportCart.forEach((item, idx) => {
            const row = document.createElement("div");
            row.className = "export-cart-item-row";

            let iconName = "albums";
            let subDetails = "";
            let plModeHtml = "";
            let plIdForToggle = "";
            if (item.type === "playlist") {
                iconName = "playlists";
                const countsTxt = formatPlaylistCounts(item.audio_count, item.video_count, item.tracks_count);
                subDetails = `${escapeHtml(tk("exportPlaylist.cartPrefix", null, "Playlist"))} • ${escapeHtml(countsTxt)}`;
                plIdForToggle = extractPlaylistIdFromItem(item);
                if (plIdForToggle) {
                    const activeMode = getPlaylistExportMode(plIdForToggle);
                    plModeHtml = buildPlaylistModeSelectorHtml(plIdForToggle, activeMode);
                }
            } else if (item.type === "video") {
                iconName = "clips";
                subDetails = escapeHtml(item.artist || "Vidéo");
            } else if (item.type === "track") {
                iconName = "music";
                subDetails = `${escapeHtml(item.artist)}${item.album ? ` • ${escapeHtml(item.album)}` : ""}${item.track_num ? ` (Piste ${item.track_num})` : ""}`;
            } else {
                iconName = "albums";
                const countStr = item.tracks_count ? ` • Album complet (${item.tracks_count} pistes)` : " • Album complet";
                subDetails = `${escapeHtml(item.artist)}${countStr}`;
            }

            row.innerHTML = `
                <div class="export-cart-item-info">
                    <span class="export-cart-item-icon">${svgIcon(iconName, 15)}</span>
                    <div style="min-width: 0; flex: 1;">
                        <div class="export-cart-item-title">${escapeHtml(item.title)}</div>
                        <div class="export-cart-item-sub">${subDetails}</div>
                    </div>
                </div>
                <div class="export-cart-item-actions">
                    ${plModeHtml}
                    <button type="button" class="btn btn-sm btn-ghost btn-cart-remove" data-index="${idx}" title="Retirer de la sélection" style="padding: 4px 7px; color: var(--text-muted);">
                        ${svgIcon("x", 14)}
                    </button>
                </div>
            `;

            if (plIdForToggle) {
                bindPlaylistModeToggle(row, plIdForToggle);
            }

            row.querySelector(".btn-cart-remove").addEventListener("click", () => {
                removeFromExportCart(idx);
            });

            listEl.appendChild(row);
        });
    }

    // Détection et affichage des clés USB amovibles
    function renderRemovableDrivesUI() {
        const listEl = document.getElementById("export-usb-drives-list");
        const destInput = document.getElementById("export-dest-input");
        if (!listEl) return;

        const curDest = (destInput ? destInput.value.trim() : "").toLowerCase().replace(/\//g, "\\");

        if (!Array.isArray(detectedUsbDrives) || detectedUsbDrives.length === 0) {
            listEl.innerHTML = `
                <span class="export-usb-empty-hint">
                    ${svgIcon("usb", 13)}
                    <span>${escapeHtml(tk("usbExport.noUsbDetected", null, "Aucune clé USB amovible détectée — branchez une clé ou choisissez un dossier ci-dessous."))}</span>
                </span>
            `;
            return;
        }

        listEl.innerHTML = "";
        detectedUsbDrives.forEach((drv) => {
            const drvPath = String(drv.path || "");
            const drvNorm = drvPath.toLowerCase().replace(/\//g, "\\").replace(/\\+$/, "");
            const curNorm = curDest.replace(/\\+$/, "");
            const isSelected = Boolean(drvNorm && (curNorm === drvNorm || curNorm.startsWith(drvNorm + "\\")));
            const fsBadge = drv.filesystem ? ` (${drv.filesystem})` : "";

            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `export-usb-drive-pill${isSelected ? " active" : ""}`;
            btn.setAttribute("data-drive-path", drvPath);
            btn.innerHTML = `
                ${svgIcon("usb", 14)}
                <span>${escapeHtml(drv.drive_letter || drvPath)} ${escapeHtml(drv.label || "Clé USB")}</span>
                <span class="export-usb-drive-meta">• ${escapeHtml(String(drv.free_gb ?? 0))} Go libres${escapeHtml(fsBadge)}</span>
            `;
            btn.addEventListener("click", () => {
                if (destInput) {
                    destInput.value = drvPath;
                    destInput.dataset.manual = "true";
                }
                renderRemovableDrivesUI();
                refreshEstimate();
            });
            listEl.appendChild(btn);
        });
    }

    async function refreshRemovableDrives({ autoSelectFirstIfDefault = false } = {}) {
        try {
            const res = await fetch(`/api/export/removable-drives?_t=${Date.now()}`);
            if (!res.ok) return;
            const data = await res.json();
            detectedUsbDrives = Array.isArray(data.drives) ? data.drives : [];
            const destInput = document.getElementById("export-dest-input");
            if (
                autoSelectFirstIfDefault
                && detectedUsbDrives.length > 0
                && destInput
                && (!destInput.dataset.manual || destInput.dataset.manual === "false")
            ) {
                destInput.value = detectedUsbDrives[0].path;
                destInput.dataset.manual = "true";
                refreshEstimate();
            }
            renderRemovableDrivesUI();
        } catch (e) {
            detectedUsbDrives = [];
            renderRemovableDrivesUI();
        }
    }

    // Rafraîchir l'estimation réaliste (selon format/bitrate cible) et la jauge visuelle USB
    async function refreshEstimate() {
        const estText = document.getElementById("export-estimate-text");
        const capMeta = document.getElementById("export-storage-capacity-meta");
        const barFill = document.getElementById("export-storage-bar-fill");
        const launchBtn = document.getElementById("export-launch-btn");
        const audioCountEl = document.getElementById("export-cart-audio-count");
        const videoCountEl = document.getElementById("export-cart-video-count");

        const cfg = readFormExportSettings();
        const isAllLib = cfg.export_all_library;

        if (exportCart.length === 0 && !isAllLib) {
            if (estText) estText.textContent = tk("usbExport.estimateEmpty", null, "Sélection vide • 0 Mo");
            if (capMeta) capMeta.textContent = "";
            if (barFill) {
                barFill.style.width = "0%";
                barFill.className = "export-storage-bar-fill";
            }
            if (launchBtn) launchBtn.disabled = true;
            return;
        }

        const mySeq = ++estimateReqSeq;
        try {
            const payload = {
                items: exportCart,
                export_all_library: isAllLib,
                destination_dir: cfg.destination_dir,
                audio_mode: cfg.audio_mode,
                audio_format: cfg.audio_format,
                audio_bitrate: cfg.audio_bitrate,
                video_mode: cfg.video_mode,
                car_safe: cfg.car_safe,
                playlist_export_modes: cfg.playlist_export_modes,
            };
            const res = await fetch("/api/export/estimate", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            if (!res.ok || mySeq !== estimateReqSeq) return;
            const data = await res.json();
            if (mySeq !== estimateReqSeq) return;

            const estHuman = formatBytesHuman(data.estimated_size_bytes);
            const extras = [];
            if (data.duplicates_skipped > 0) extras.push(tk("exportPlaylist.estimateDups", { count: data.duplicates_skipped }, "{count} doublon(s) ignoré(s)"));
            if (data.missing_count > 0) extras.push(tk("exportPlaylist.estimateMissing", { count: data.missing_count }, "{count} fichier(s) manquant(s)"));

            if (data.destination_valid === false) {
                if (estText) {
                    estText.innerHTML = `<span style="color: var(--danger, #ef4444); font-weight: 600;">${escapeHtml(data.destination_error || tk("usbExport.destInvalid", null, "Support de destination inaccessible"))}</span>`;
                }
                if (capMeta) capMeta.textContent = `~${estHuman}`;
                if (barFill) {
                    barFill.style.width = "100%";
                    barFill.className = "export-storage-bar-fill is-insufficient";
                }
                if (launchBtn) launchBtn.disabled = true;
                return;
            }

            if (estText) {
                const extraHtml = extras.length > 0
                    ? ` • <span style="color: var(--warning, #f59e0b);">${escapeHtml(extras.join(" • "))}</span>`
                    : "";
                const spaceWarnHtml = !data.has_enough_space
                    ? ` • <span style="color: var(--danger, #ef4444); font-weight: 600;">${escapeHtml(tk("usbExport.notEnoughSpace", null, "Espace insuffisant sur le support"))}</span>`
                    : "";
                estText.innerHTML = `
                    <strong>${data.total_items}</strong> ${escapeHtml(tk("usbExport.itemsUnit", null, "fichier(s)"))}
                    (${data.audio_count} audio${data.video_count > 0 ? `, ${data.video_count} vidéo` : ""})
                    • ~<strong>${escapeHtml(estHuman)}</strong>${extraHtml}${spaceWarnHtml}
                `;
            }

            const freeBytes = Number(data.destination_free_bytes) || 0;
            const estBytes = Number(data.estimated_size_bytes) || 0;
            const freeHuman = formatBytesHuman(freeBytes);
            if (capMeta) {
                capMeta.textContent = `~${estHuman} / ${freeHuman} ${tk("usbExport.freeUnit", null, "libres")}`;
            }

            if (barFill) {
                let ratioPct = freeBytes > 0 ? (estBytes / freeBytes) * 100 : (estBytes > 0 ? 100 : 0);
                if (estBytes > 0 && ratioPct < 2) ratioPct = 2;
                barFill.style.width = `${Math.min(100, Math.max(0, ratioPct)).toFixed(1)}%`;
                barFill.className = "export-storage-bar-fill";
                if (!data.has_enough_space) {
                    barFill.classList.add("is-insufficient");
                } else if (ratioPct >= 82) {
                    barFill.classList.add("is-warning");
                }
            }

            if (audioCountEl && typeof data.audio_count === "number" && !isAllLib) {
                audioCountEl.textContent = data.audio_count;
            }
            if (videoCountEl && typeof data.video_count === "number" && !isAllLib) {
                videoCountEl.textContent = data.video_count;
            }

            if (launchBtn) {
                launchBtn.disabled = !data.destination_valid || !data.has_enough_space || data.total_items === 0;
            }
        } catch (e) {
            console.warn("Erreur calcul estimation export:", e);
        }
    }

    function setLaunchBtnIdleUI(launchBtn) {
        if (!launchBtn) return;
        launchBtn.innerHTML = `${svgIcon("export", 18)} <span>${escapeHtml(tk("usbExport.launchBtn", null, "Lancer l'exportation"))}</span>`;
    }

    // Initialisation complète de l'interface d'export
    function initExportUI() {
        loadPlaylistExportModes();
        loadCart();
        renderCartUI();

        let savedProfile = "autoradio";
        try {
            const sp = localStorage.getItem(PROFILE_STORAGE_KEY);
            if (sp && ["autoradio", "original", "custom"].includes(sp)) {
                savedProfile = sp;
            }
        } catch (e) {}
        applyExportProfile(savedProfile, { expandCustom: false, triggerEstimate: false });

        // 1. Sélecteur de portée (Mon panier vs Toute ma collection)
        const scopeCartBtn = document.getElementById("export-scope-cart-btn");
        const scopeLibBtn = document.getElementById("export-scope-library-btn");
        const allLibCheck = document.getElementById("export-all-library-checkbox");
        if (scopeCartBtn && scopeLibBtn) {
            scopeCartBtn.addEventListener("click", () => {
                syncScopeUI(false);
                refreshEstimate();
            });
            scopeLibBtn.addEventListener("click", () => {
                syncScopeUI(true);
                refreshEstimate();
            });
        }
        if (allLibCheck) {
            allLibCheck.addEventListener("change", () => {
                syncScopeUI(allLibCheck.checked);
                refreshEstimate();
            });
        }

        // 2. Cartes des 3 profils
        document.querySelectorAll("#export-profiles-grid .export-profile-card").forEach((card) => {
            card.addEventListener("click", () => {
                const prof = card.getAttribute("data-profile") || "autoradio";
                applyExportProfile(prof, { expandCustom: true, triggerEstimate: true });
            });
        });

        // 3. Accordéon Réglages avancés
        const advToggleBtn = document.getElementById("export-advanced-toggle-btn");
        if (advToggleBtn) {
            advToggleBtn.addEventListener("click", () => {
                const isOpen = advToggleBtn.getAttribute("aria-expanded") === "true";
                setAdvancedPanelExpanded(!isOpen);
            });
        }

        // 4. Contrôles experts dans Réglages avancés
        const segAudioCopy = document.getElementById("export-audio-mode-copy");
        const segAudioConvert = document.getElementById("export-audio-mode-convert");
        const convertOptionsWrap = document.getElementById("export-audio-convert-options");
        if (segAudioCopy && segAudioConvert) {
            segAudioCopy.addEventListener("click", () => {
                segAudioCopy.classList.add("active");
                segAudioConvert.classList.remove("active");
                if (convertOptionsWrap) convertOptionsWrap.style.display = "none";
                markProfileAsCustomFromManualEdit();
            });
            segAudioConvert.addEventListener("click", () => {
                segAudioConvert.classList.add("active");
                segAudioCopy.classList.remove("active");
                if (convertOptionsWrap) convertOptionsWrap.style.display = "flex";
                markProfileAsCustomFromManualEdit();
            });
        }

        ["export-audio-format-select", "export-audio-bitrate-select", "export-car-safe-checkbox", "export-copy-cover-checkbox", "export-generate-playlist-checkbox"].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener("change", () => markProfileAsCustomFromManualEdit());
            }
        });
        document.querySelectorAll('input[name="export_video_mode"], input[name="export_folder_structure"]').forEach((radio) => {
            radio.addEventListener("change", () => markProfileAsCustomFromManualEdit());
        });

        // 5. Bouton Vider le panier
        const clearBtn = document.getElementById("export-clear-cart-btn");
        if (clearBtn) {
            clearBtn.addEventListener("click", async () => {
                if (guardPartyLock(tk("exportPlaylist.partyLockPrompt", null, "Saisissez votre code PIN."), () => clearBtn.click())) return;
                const confirmed = await showModalConfirm(
                    tk("usbExport.clearConfirmTitle", null, "Vider la sélection"),
                    tk("usbExport.clearConfirmMsg", null, "Voulez-vous retirer tous les éléments sélectionnés pour l'export ?"),
                    tk("usbExport.clearCartBtn", null, "Vider"),
                    true
                );
                if (confirmed) {
                    clearExportCart();
                }
            });
        }

        // 6. Clés USB amovibles & Destination
        const refreshUsbBtn = document.getElementById("export-refresh-drives-btn");
        if (refreshUsbBtn) {
            refreshUsbBtn.addEventListener("click", () => {
                refreshRemovableDrives({ autoSelectFirstIfDefault: false });
            });
        }

        const navExportTab = document.getElementById("nav-tab-export");
        if (navExportTab) {
            navExportTab.addEventListener("click", () => {
                refreshRemovableDrives({ autoSelectFirstIfDefault: false });
                refreshEstimate();
            });
        }

        const browseBtn = document.getElementById("export-browse-dest-btn");
        const destInput = document.getElementById("export-dest-input");
        if (browseBtn) {
            browseBtn.addEventListener("click", async () => {
                if (typeof browseFolder === "function") {
                    await browseFolder("export-dest-input");
                    if (destInput) destInput.dataset.manual = "true";
                    renderRemovableDrivesUI();
                    refreshEstimate();
                }
            });
        }

        document.querySelectorAll(".export-quick-dest-btn").forEach((btn) => {
            btn.addEventListener("click", async () => {
                const destType = btn.getAttribute("data-dest");
                const nameInput = document.getElementById("export-name-input");
                const expName = nameInput ? nameInput.value.trim() : "Export SoundStash";
                try {
                    const res = await fetch(`/api/export/default-dest?name=${encodeURIComponent(expName)}`);
                    const d = await res.json();
                    if (destInput) {
                        destInput.value = (destType && d[destType]) ? d[destType] : (d.default_full_path || d.desktop);
                        destInput.dataset.manual = "true";
                        renderRemovableDrivesUI();
                        refreshEstimate();
                    }
                } catch (e) {}
            });
        });

        const nameInput = document.getElementById("export-name-input");
        if (nameInput) {
            nameInput.addEventListener("input", () => {
                if (destInput && (!destInput.dataset.manual || destInput.dataset.manual === "false")) {
                    const val = nameInput.value.trim() || "Export SoundStash";
                    fetch(`/api/export/default-dest?name=${encodeURIComponent(val)}`)
                        .then((r) => r.json())
                        .then((d) => {
                            if (destInput && (!destInput.dataset.manual || destInput.dataset.manual === "false")) {
                                destInput.value = d.default_full_path;
                            }
                        })
                        .catch(() => {});
                }
            });
        }

        if (destInput) {
            destInput.addEventListener("input", () => {
                destInput.dataset.manual = "true";
                renderRemovableDrivesUI();
                refreshEstimate();
            });
        }

        // 7. Bouton Ajouter du contenu
        const openPickerBtn = document.getElementById("export-open-picker-btn");
        if (openPickerBtn) {
            openPickerBtn.addEventListener("click", () => {
                if (guardPartyLock(tk("exportPlaylist.partyLockPrompt", null, "Saisissez votre code PIN."), () => openExportItemPicker())) return;
                openExportItemPicker();
            });
        }

        // 8. Boutons Lancer & Interrompre
        const launchBtn = document.getElementById("export-launch-btn");
        if (launchBtn) {
            launchBtn.addEventListener("click", () => {
                if (guardPartyLock(tk("exportPlaylist.partyLockPrompt", null, "Saisissez votre code PIN."), () => startExportProcess())) return;
                startExportProcess();
            });
        }

        const cancelBtn = document.getElementById("export-cancel-btn");
        if (cancelBtn) {
            cancelBtn.addEventListener("click", () => {
                cancelExportProcess();
            });
        }

        // 9. Modales Sélecteur & Résultat (+ bouton Ouvrir le dossier)
        const pickerModal = document.getElementById("export-picker-modal-backdrop");
        const pickerCloseBtn = document.getElementById("export-picker-modal-close-btn");
        const pickerCloseFooterBtn = document.getElementById("export-picker-modal-close-footer-btn");
        if (pickerCloseBtn) pickerCloseBtn.onclick = () => closeModalBackdrop(pickerModal);
        if (pickerCloseFooterBtn) pickerCloseFooterBtn.onclick = () => closeModalBackdrop(pickerModal);
        if (pickerModal) {
            pickerModal.onclick = (e) => {
                if (e.target === pickerModal) closeModalBackdrop(pickerModal);
            };
        }

        const resultModal = document.getElementById("export-result-modal-backdrop");
        const resultCloseBtn = document.getElementById("export-result-modal-close-btn");
        const resultOpenFolderBtn = document.getElementById("export-result-open-folder-btn");
        if (resultCloseBtn) resultCloseBtn.onclick = () => closeModalBackdrop(resultModal);
        if (resultModal) {
            resultModal.onclick = (e) => {
                if (e.target === resultModal) closeModalBackdrop(resultModal);
            };
        }
        if (resultOpenFolderBtn) {
            resultOpenFolderBtn.addEventListener("click", () => {
                openExportResultFolder();
            });
        }

        // Destination initiale : détecter d'abord une éventuelle clé USB, sinon dossier Bureau par défaut
        if (destInput && !destInput.value) {
            fetch("/api/export/default-dest")
                .then((r) => r.json())
                .then((d) => {
                    if (destInput && !destInput.value) {
                        destInput.value = d.default_full_path;
                    }
                    return refreshRemovableDrives({ autoSelectFirstIfDefault: true });
                })
                .then(() => refreshEstimate())
                .catch(() => refreshEstimate());
        } else {
            refreshRemovableDrives({ autoSelectFirstIfDefault: false });
            refreshEstimate();
        }
    }

    let pickerPlaylists = [];
    let pickerAlbums = [];
    let pickerVideos = [];
    let pickerSourceFilter = "all";

    function _renderPickerBtnContent(inCart, defaultLabel, isDangerHover = false) {
        if (inCart && isDangerHover) {
            return `${svgIcon("x", 12)} <span>${escapeHtml(tk("exportPlaylist.removeBtn", null, "Retirer"))}</span>`;
        }
        if (inCart) {
            return `${svgIcon("check", 12)} <span>${escapeHtml(tk("exportPlaylist.addedBtn", null, "Ajouté"))}</span>`;
        }
        return `${svgIcon("plus", 12)} <span>${escapeHtml(defaultLabel)}</span>`;
    }

    // Rendu filtré du sélecteur d'éléments (100 % SVG, zéro cyan néon, zéro emoji)
    function renderPickerList(filterText = "") {
        const listContainer = document.getElementById("export-picker-modal-list");
        if (!listContainer) return;

        const q = (filterText || "").trim().toLowerCase();
        listContainer.innerHTML = "";

        const showPlaylists = pickerSourceFilter === "all" || pickerSourceFilter === "playlists";
        const showAlbums = pickerSourceFilter === "all" || pickerSourceFilter === "albums";
        const showVideos = pickerSourceFilter === "all" || pickerSourceFilter === "videos";

        const filteredPlaylists = showPlaylists
            ? pickerPlaylists.filter((pl) => {
                  if (!q) return true;
                  return (pl.name && pl.name.toLowerCase().includes(q)) || (pl.description && pl.description.toLowerCase().includes(q));
              })
            : [];

        const filteredAlbums = showAlbums
            ? pickerAlbums.filter((a) => {
                  if (!q) return true;
                  return (
                      (a.title && a.title.toLowerCase().includes(q)) ||
                      (a.artist && a.artist.toLowerCase().includes(q)) ||
                      (a.path && a.path.toLowerCase().includes(q))
                  );
              })
            : [];

        const filteredVideos = showVideos
            ? pickerVideos.filter((v) => {
                  if (!q) return true;
                  return (
                      (v.title && v.title.toLowerCase().includes(q)) ||
                      (v.filename && v.filename.toLowerCase().includes(q)) ||
                      (v.artist && v.artist.toLowerCase().includes(q))
                  );
              })
            : [];

        if (filteredPlaylists.length === 0 && filteredAlbums.length === 0 && filteredVideos.length === 0) {
            listContainer.innerHTML = `<div style="text-align: center; padding: 24px; color: var(--text-muted);">${escapeHtml(q ? tk("exportPlaylist.noMatch", { query: filterText }, "Aucun résultat.") : tk("exportPlaylist.noItemsInSource", null, "Aucun élément disponible."))}</div>`;
            return;
        }

        // Section Playlists
        if (filteredPlaylists.length > 0) {
            const plHeader = document.createElement("div");
            plHeader.style.cssText = "font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: var(--accent-text, var(--accent)); margin: 6px 0 4px 4px;";
            plHeader.textContent = tk("exportPlaylist.sectionHeader", { count: filteredPlaylists.length }, `Playlists personnalisées (${filteredPlaylists.length})`);
            listContainer.appendChild(plHeader);

            const plHint = document.createElement("div");
            plHint.className = "export-pl-mode-hint";
            plHint.textContent = tk(
                "exportPlaylist.modeHint",
                null,
                "Rangement sur la clé USB par playlist : Artiste / Album (hiérarchie d'origine) ou Dossier Playlist (numéroté dans l'ordre)."
            );
            listContainer.appendChild(plHint);

            filteredPlaylists.forEach((pl) => {
                const plPath = `playlist:${pl.id}`;
                const totalCnt = Number(pl.items_count) || 0;
                const audCnt = Number(pl.audio_count) || 0;
                const vidCnt = Number(pl.video_count) || 0;
                const isEmpty = totalCnt === 0;
                const isInCart = exportCart.some((c) => c.path === plPath && c.type === "playlist");
                const coverSrc = pl.cover_url || pl.cover_collage || "/static/placeholder-cover.svg";
                const countsTxt = isEmpty ? tk("exportPlaylist.emptyBadge", null, "Playlist vide") : formatPlaylistCounts(audCnt, vidCnt, totalCnt);
                const addLbl = tk("exportPlaylist.addBtn", null, "Ajouter");
                const activePlMode = getPlaylistExportMode(pl.id);

                const row = document.createElement("div");
                row.className = "export-picker-playlist-card";
                row.setAttribute("data-playlist-id", pl.id);
                row.innerHTML = `
                    <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                        <img class="export-picker-playlist-cover" src="${escapeHtml(coverSrc)}" alt="" onerror="this.src='/static/placeholder-cover.svg';">
                        <div style="min-width: 0; flex: 1;">
                            <div style="font-weight: 600; color: var(--text-main); text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">
                                ${escapeHtml(pl.name || "Playlist")}${pl.is_smart ? `<span class="export-picker-playlist-smart">${svgIcon("sparkles", 11)} <span>Smart</span></span>` : ""}
                            </div>
                            <div style="font-size: 0.78rem; color: var(--text-muted);">${escapeHtml(countsTxt)}</div>
                        </div>
                    </div>
                    <div class="export-picker-playlist-actions">
                        ${isEmpty ? "" : buildPlaylistModeSelectorHtml(pl.id, activePlMode)}
                        <button type="button" class="btn btn-sm ${isInCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-playlist" style="display: inline-flex; align-items: center; gap: 5px;" ${isEmpty ? "disabled" : ""} title="${escapeHtml(isEmpty ? tk("exportPlaylist.emptyTooltip") : (isInCart ? tk("exportPlaylist.removeFromCart") : tk("exportPlaylist.addToCart")))}">
                            ${_renderPickerBtnContent(isInCart, addLbl)}
                        </button>
                    </div>
                `;
                if (!isEmpty) {
                    bindPlaylistModeToggle(row, pl.id);
                }

                const btn = row.querySelector(".btn-add-playlist");
                if (btn && !isEmpty) {
                    const syncPlBtnUI = () => {
                        const inCart = exportCart.some((c) => c.path === plPath && c.type === "playlist");
                        btn.className = `btn btn-sm ${inCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-playlist`;
                        btn.innerHTML = _renderPickerBtnContent(inCart, addLbl);
                        btn.title = inCart ? tk("exportPlaylist.removeFromCart") : tk("exportPlaylist.addToCart");
                    };
                    btn.addEventListener("mouseenter", () => {
                        if (exportCart.some((c) => c.path === plPath && c.type === "playlist")) {
                            btn.innerHTML = _renderPickerBtnContent(true, addLbl, true);
                            btn.classList.add("btn-danger-hover");
                        }
                    });
                    btn.addEventListener("mouseleave", () => {
                        if (exportCart.some((c) => c.path === plPath && c.type === "playlist")) {
                            btn.innerHTML = _renderPickerBtnContent(true, addLbl, false);
                            btn.classList.remove("btn-danger-hover");
                        }
                    });
                    btn.addEventListener("click", () => {
                        const inCart = exportCart.some((c) => c.path === plPath && c.type === "playlist");
                        if (inCart) {
                            removePathFromExportCart(plPath, "playlist");
                        } else {
                            addToExportCart({
                                type: "playlist",
                                id: pl.id,
                                playlist_id: pl.id,
                                path: plPath,
                                title: pl.name || "Playlist",
                                artist: "",
                                tracks_count: totalCnt,
                                audio_count: audCnt,
                                video_count: vidCnt,
                                is_smart: Boolean(pl.is_smart),
                                cover_url: coverSrc,
                            });
                        }
                        syncPlBtnUI();
                    });
                }

                listContainer.appendChild(row);
            });
        }

        // Section Albums
        if (filteredAlbums.length > 0) {
            const albHeader = document.createElement("div");
            albHeader.style.cssText = "font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: var(--accent-text, var(--accent)); margin: 12px 0 8px 4px;";
            albHeader.textContent = tk("usbExport.pickerAlbumsHeader", { count: filteredAlbums.length }, `Albums de la collection (${filteredAlbums.length})`);
            listContainer.appendChild(albHeader);

            filteredAlbums.forEach((alb) => {
                const itemBlock = document.createElement("div");
                itemBlock.className = "export-picker-album-card";
                const isAlbumInCart = exportCart.some((c) => c.path === alb.path && c.type === "album");
                const fullAlbLbl = tk("usbExport.addFullAlbumBtn", null, "Tout l'album");

                itemBlock.innerHTML = `
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px;">
                        <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                            <img src="${alb.cover_url || `/api/audio/cover?path=${encodeURIComponent(alb.path)}`}" style="width: 40px; height: 40px; border-radius: 6px; object-fit: cover; flex-shrink: 0;" onerror="this.src='/static/placeholder-cover.svg';">
                            <div style="min-width: 0; flex: 1;">
                                <div style="font-weight: 600; color: var(--text-main); text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHtml(alb.title)}</div>
                                <div style="font-size: 0.78rem; color: var(--text-muted);">${escapeHtml(alb.artist)}${alb.tracks_count ? ` • ${alb.tracks_count} pistes` : ""}</div>
                            </div>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">
                            <button type="button" class="btn btn-sm btn-ghost btn-toggle-album-tracks" style="font-size: 0.78rem; padding: 4px 8px; display: inline-flex; align-items: center; gap: 5px;" title="Afficher les pistes">
                                ${svgIcon("music", 13)}
                                <span>${escapeHtml(tk("usbExport.tracksToggleBtn", null, "Pistes"))}</span>
                                <span class="chevron-icon">${svgIcon("chevronDown", 12)}</span>
                            </button>
                            <button type="button" class="btn btn-sm ${isAlbumInCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-full-album" style="display: inline-flex; align-items: center; gap: 5px;">
                                ${_renderPickerBtnContent(isAlbumInCart, fullAlbLbl)}
                            </button>
                        </div>
                    </div>
                    <div class="export-picker-tracks-container" style="display: none;">
                        <div class="tracks-loading" style="font-size: 0.8rem; color: var(--text-muted); padding: 6px;">Chargement des pistes...</div>
                    </div>
                `;

                const addAlbBtn = itemBlock.querySelector(".btn-add-full-album");
                const syncAlbumBtnUI = () => {
                    const inCart = exportCart.some((c) => c.path === alb.path && c.type === "album");
                    addAlbBtn.className = `btn btn-sm ${inCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-full-album`;
                    addAlbBtn.innerHTML = _renderPickerBtnContent(inCart, fullAlbLbl);
                };

                addAlbBtn.addEventListener("mouseenter", () => {
                    if (exportCart.some((c) => c.path === alb.path && c.type === "album")) {
                        addAlbBtn.innerHTML = _renderPickerBtnContent(true, fullAlbLbl, true);
                        addAlbBtn.classList.add("btn-danger-hover");
                    }
                });
                addAlbBtn.addEventListener("mouseleave", () => {
                    if (exportCart.some((c) => c.path === alb.path && c.type === "album")) {
                        addAlbBtn.innerHTML = _renderPickerBtnContent(true, fullAlbLbl, false);
                        addAlbBtn.classList.remove("btn-danger-hover");
                    }
                });
                addAlbBtn.addEventListener("click", () => {
                    const inCart = exportCart.some((c) => c.path === alb.path && c.type === "album");
                    if (inCart) {
                        removePathFromExportCart(alb.path, "album");
                    } else {
                        addToExportCart({
                            type: "album",
                            path: alb.path,
                            title: alb.title,
                            artist: alb.artist,
                            tracks_count: alb.tracks_count,
                        });
                    }
                    syncAlbumBtnUI();
                });

                const toggleBtn = itemBlock.querySelector(".btn-toggle-album-tracks");
                const tracksContainer = itemBlock.querySelector(".export-picker-tracks-container");
                let tracksLoaded = false;

                toggleBtn.addEventListener("click", async () => {
                    const isOpening = tracksContainer.style.display === "none";
                    tracksContainer.style.display = isOpening ? "block" : "none";

                    if (isOpening && !tracksLoaded) {
                        try {
                            const res = await fetch(`/api/album/info?path=${encodeURIComponent(alb.path)}`);
                            if (!res.ok) throw new Error("Erreur lecture pistes");
                            const info = await res.json();
                            const tracks = info.tracks || [];

                            if (tracks.length === 0) {
                                tracksContainer.innerHTML = `<div style="font-size: 0.8rem; color: var(--text-muted); padding: 4px;">Aucune piste audio trouvée.</div>`;
                            } else {
                                tracksContainer.innerHTML = "";
                                const trkLbl = tk("usbExport.addTrackBtn", null, "Piste");
                                tracks.forEach((t, idx) => {
                                    const tPath = t.filepath || t.path;
                                    const isTrackInCart = exportCart.some((c) => c.path === tPath && c.type === "track");

                                    const tRow = document.createElement("div");
                                    tRow.style.cssText = "display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 6px; border-bottom: 1px solid var(--border-subtle, rgba(128,128,128,0.12)); font-size: 0.82rem;";
                                    tRow.innerHTML = `
                                        <div style="min-width: 0; flex: 1; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">
                                            <span style="font-weight: 600; color: var(--accent-text, var(--accent)); margin-right: 6px;">${String(t.track_number || idx + 1).padStart(2, "0")}</span>
                                            <span style="color: var(--text-main);">${escapeHtml(t.title || t.filename)}</span>
                                            <span style="color: var(--text-muted); font-size: 0.76rem; margin-left: 6px;">${escapeHtml(t.artist || alb.artist)}</span>
                                        </div>
                                        <button type="button" class="btn btn-sm ${isTrackInCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-single-track" style="padding: 2px 8px; font-size: 0.74rem; flex-shrink: 0; display: inline-flex; align-items: center; gap: 4px;">
                                            ${_renderPickerBtnContent(isTrackInCart, trkLbl)}
                                        </button>
                                    `;

                                    const addTrkBtn = tRow.querySelector(".btn-add-single-track");
                                    const syncTrackBtnUI = () => {
                                        const inCart = exportCart.some((c) => c.path === tPath && c.type === "track");
                                        addTrkBtn.className = `btn btn-sm ${inCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-single-track`;
                                        addTrkBtn.innerHTML = _renderPickerBtnContent(inCart, trkLbl);
                                    };
                                    addTrkBtn.addEventListener("mouseenter", () => {
                                        if (exportCart.some((c) => c.path === tPath && c.type === "track")) {
                                            addTrkBtn.innerHTML = _renderPickerBtnContent(true, trkLbl, true);
                                            addTrkBtn.classList.add("btn-danger-hover");
                                        }
                                    });
                                    addTrkBtn.addEventListener("mouseleave", () => {
                                        if (exportCart.some((c) => c.path === tPath && c.type === "track")) {
                                            addTrkBtn.innerHTML = _renderPickerBtnContent(true, trkLbl, false);
                                            addTrkBtn.classList.remove("btn-danger-hover");
                                        }
                                    });
                                    addTrkBtn.addEventListener("click", () => {
                                        const inCart = exportCart.some((c) => c.path === tPath && c.type === "track");
                                        if (inCart) {
                                            removePathFromExportCart(tPath, "track");
                                        } else {
                                            addToExportCart({
                                                type: "track",
                                                path: tPath,
                                                title: t.title || t.filename,
                                                artist: t.artist || alb.artist,
                                                album: alb.title,
                                                year: alb.year || "",
                                                genre: t.genre || alb.genre || "",
                                                track_num: t.track_number || idx + 1,
                                            });
                                        }
                                        syncTrackBtnUI();
                                    });

                                    tracksContainer.appendChild(tRow);
                                });
                            }
                            tracksLoaded = true;
                        } catch (err) {
                            tracksContainer.innerHTML = `<div style="font-size: 0.8rem; color: var(--danger); padding: 4px;">Impossible de charger les pistes : ${escapeHtml(err.message)}</div>`;
                        }
                    }
                });

                listContainer.appendChild(itemBlock);
            });
        }

        // Section Vidéos
        if (filteredVideos.length > 0) {
            const vidHeader = document.createElement("div");
            vidHeader.style.cssText = "font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: var(--accent-text, var(--accent)); margin: 14px 0 8px 4px;";
            vidHeader.textContent = tk("usbExport.pickerVideosHeader", { count: filteredVideos.length }, `Vidéos & Clips (${filteredVideos.length})`);
            listContainer.appendChild(vidHeader);

            const addVidLbl = tk("exportPlaylist.addBtn", null, "Ajouter");
            filteredVideos.forEach((vid) => {
                const row = document.createElement("div");
                row.className = "export-selector-row";
                const isAlreadyInCart = exportCart.some((c) => c.path === vid.filepath && c.type === "video");

                row.innerHTML = `
                    <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                        <span class="export-cart-item-icon">${svgIcon("clips", 15)}</span>
                        <div style="min-width: 0;">
                            <div style="font-weight: 600; color: var(--text-main);">${escapeHtml(vid.title || vid.filename)}</div>
                            <div style="font-size: 0.78rem; color: var(--text-muted);">${escapeHtml(vid.artist || "Artiste")} • ${escapeHtml(vid.duration_str || "Vidéo")}</div>
                        </div>
                    </div>
                    <button type="button" class="btn btn-sm ${isAlreadyInCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-video" style="display: inline-flex; align-items: center; gap: 5px;">
                        ${_renderPickerBtnContent(isAlreadyInCart, addVidLbl)}
                    </button>
                `;

                const btn = row.querySelector(".btn-add-video");
                const syncVideoBtnUI = () => {
                    const inCart = exportCart.some((c) => c.path === vid.filepath && c.type === "video");
                    btn.className = `btn btn-sm ${inCart ? "btn-secondary btn-in-cart" : "btn-primary"} btn-add-video`;
                    btn.innerHTML = _renderPickerBtnContent(inCart, addVidLbl);
                };

                btn.addEventListener("mouseenter", () => {
                    if (exportCart.some((c) => c.path === vid.filepath && c.type === "video")) {
                        btn.innerHTML = _renderPickerBtnContent(true, addVidLbl, true);
                        btn.classList.add("btn-danger-hover");
                    }
                });
                btn.addEventListener("mouseleave", () => {
                    if (exportCart.some((c) => c.path === vid.filepath && c.type === "video")) {
                        btn.innerHTML = _renderPickerBtnContent(true, addVidLbl, false);
                        btn.classList.remove("btn-danger-hover");
                    }
                });
                btn.addEventListener("click", () => {
                    const inCart = exportCart.some((c) => c.path === vid.filepath && c.type === "video");
                    if (inCart) {
                        removePathFromExportCart(vid.filepath, "video");
                    } else {
                        addToExportCart({
                            type: "video",
                            path: vid.filepath,
                            title: vid.title || vid.filename,
                            artist: vid.artist || "Artiste",
                        });
                    }
                    syncVideoBtnUI();
                });

                listContainer.appendChild(row);
            });
        }
    }

    function openModalBackdrop(modalEl) {
        if (!modalEl) return;
        modalEl.style.display = "flex";
        void modalEl.offsetWidth;
        modalEl.classList.add("active");
    }

    function closeModalBackdrop(modalEl) {
        if (!modalEl) return;
        modalEl.classList.remove("active");
        setTimeout(() => {
            modalEl.style.display = "none";
        }, 200);
    }

    async function openExportItemPicker() {
        const modalBackdrop = document.getElementById("export-picker-modal-backdrop");
        const listContainer = document.getElementById("export-picker-modal-list");
        const searchInput = document.getElementById("export-picker-search-input");
        const sourceTabs = document.getElementById("export-picker-source-tabs");
        if (!modalBackdrop || !listContainer) return;

        pickerSourceFilter = "all";
        if (sourceTabs) {
            sourceTabs.querySelectorAll(".export-picker-source-tab").forEach((btn) => {
                btn.classList.toggle("active", btn.getAttribute("data-source") === "all");
                if (!btn.dataset.listening) {
                    btn.dataset.listening = "true";
                    btn.addEventListener("click", () => {
                        pickerSourceFilter = btn.getAttribute("data-source") || "all";
                        sourceTabs.querySelectorAll(".export-picker-source-tab").forEach((b) => {
                            b.classList.toggle("active", b === btn);
                        });
                        renderPickerList(searchInput ? searchInput.value : "");
                    });
                }
            });
        }

        openModalBackdrop(modalBackdrop);
        listContainer.innerHTML = `<div style="text-align: center; padding: 24px; color: var(--text-muted);">${escapeHtml(tk("exportPlaylist.loadingSources", null, "Chargement..."))}</div>`;
        if (searchInput) searchInput.value = "";

        try {
            const [playlistsRes, albumsRes, videosRes] = await Promise.all([
                fetch(`/api/playlists?_t=${Date.now()}`).then((r) => r.json()).catch(() => ({ playlists: [] })),
                fetch(`/api/library/albums?source=all&_t=${Date.now()}`).then((r) => r.json()).catch(() => ({ albums: [] })),
                fetch(`/api/videos/catalog?_t=${Date.now()}`).then((r) => r.json()).catch(() => ({ catalog: [], videos: [] })),
            ]);

            pickerPlaylists = (playlistsRes.playlists || []).filter((p) => p && p.id && !String(p.id).startsWith("system:"));
            pickerAlbums = albumsRes.albums || [];
            pickerVideos = videosRes.videos || videosRes.catalog || [];

            renderPickerList("");

            if (searchInput && !searchInput.dataset.listening) {
                searchInput.dataset.listening = "true";
                searchInput.addEventListener("input", () => {
                    renderPickerList(searchInput.value);
                });
            }
        } catch (e) {
            listContainer.innerHTML = `<div style="color: var(--danger); padding: 16px;">Erreur lors du chargement : ${escapeHtml(e.message)}</div>`;
        }
    }

    async function addPlaylistToExport(playlistId, { openExportTab = true } = {}) {
        if (!playlistId) return { success: false };

        if (guardPartyLock(tk("exportPlaylist.partyLockPrompt", null, "Saisissez votre code PIN."), () => addPlaylistToExport(playlistId, { openExportTab }))) {
            return { success: false, blockedByPartyLock: true };
        }

        try {
            const res = await fetch(`/api/export/resolve-playlist/${encodeURIComponent(playlistId)}`);
            if (!res.ok) {
                showToast(tk("exportPlaylist.toastError", null, "Impossible de préparer cette playlist."), "danger");
                return { success: false };
            }
            const resolved = await res.json();
            const totalValid = Number(resolved.total_items) || 0;
            const missingCount = Number(resolved.missing_count) || 0;

            if (totalValid === 0) {
                showToast(
                    missingCount > 0
                        ? tk("exportPlaylist.toastAllMissing", { name: resolved.name || "Playlist", count: missingCount })
                        : tk("exportPlaylist.toastEmpty"),
                    "warning"
                );
                return { success: false, empty: missingCount === 0, allMissing: missingCount > 0 };
            }

            // Rebasculer automatiquement sur la portée « Mon panier »
            syncScopeUI(false);

            const plPath = `playlist:${resolved.playlist_id || playlistId}`;
            const { addedCount } = addToExportCart(
                {
                    type: "playlist",
                    id: resolved.playlist_id || playlistId,
                    playlist_id: resolved.playlist_id || playlistId,
                    path: plPath,
                    title: resolved.name || "Playlist",
                    artist: "",
                    tracks_count: totalValid,
                    audio_count: resolved.audio_count || 0,
                    video_count: resolved.video_count || 0,
                    is_smart: Boolean(resolved.is_smart),
                    cover_url: resolved.cover_url || "",
                },
                { silent: true }
            );

            if (openExportTab) {
                if (typeof window.openWorkshopDrawer === "function") {
                    window.openWorkshopDrawer("tab-export");
                } else if (typeof window.switchWorkflowTab === "function") {
                    window.switchWorkflowTab("tab-export");
                }
                refreshRemovableDrives({ autoSelectFirstIfDefault: false });
            }

            const notes = [];
            if (resolved.duplicates_skipped > 0) notes.push(tk("exportPlaylist.estimateDups", { count: resolved.duplicates_skipped }));
            if (missingCount > 0) notes.push(tk("exportPlaylist.estimateMissing", { count: missingCount }));
            const suffix = notes.length > 0 ? ` (${notes.join(" • ")})` : "";

            if (addedCount > 0) {
                showToast(tk("exportPlaylist.toastAdded", { name: resolved.name || "Playlist", count: totalValid }) + suffix, "success");
            } else {
                showToast(tk("exportPlaylist.toastAlreadyInCart", { name: resolved.name || "Playlist" }) + suffix, "info");
            }

            return { success: true, added: addedCount > 0, resolved };
        } catch (err) {
            console.warn("[Exporter] Erreur addPlaylistToExport:", err);
            showToast(tk("exportPlaylist.toastError", null, "Impossible de préparer cette playlist."), "danger");
            return { success: false, error: err.message };
        }
    }

    function _publishUsbExportHubStatus(mode, data = {}) {
        const hub = typeof window !== "undefined" ? window.AtelierStatusHub : null;
        if (!hub) return;
        if (mode === "clear") {
            if (typeof hub.remove === "function") hub.remove("usb_export");
            return;
        }
        if (typeof hub.upsert !== "function") return;
        if (mode === "active") {
            const pct = Math.max(0, Math.min(100, Math.round(Number((data && data.percent) || 0))));
            const detail = data && data.current_item_title
                ? `${data.current_item_artist ? data.current_item_artist + " — " : ""}${data.current_item_title}`
                : "";
            hub.upsert({
                id: "usb_export",
                tier: "active",
                severity: "working",
                labelKey: "atelierHub.usbPct",
                labelVars: { pct },
                labelFallback: "USB {pct}%",
                detailText: detail,
                targetRoute: { tab: "tab-export", scrollToId: "export-progress-panel" },
            });
            return;
        }
        if (mode === "completed") {
            hub.upsert({
                id: "usb_export",
                tier: "notice",
                severity: "success",
                labelKey: "atelierHub.usbDone",
                labelFallback: "Export USB prêt",
                detailText: tk("atelierHub.usbDoneDetail", null, "Exportation USB terminée"),
                targetRoute: { tab: "tab-export" },
                ttlMs: 5000,
                stickyUntilClick: true,
            });
            return;
        }
        if (mode === "error") {
            hub.upsert({
                id: "usb_export",
                tier: "critical",
                severity: "danger",
                labelKey: "atelierHub.usbError",
                labelFallback: "Erreur USB",
                detailText: String((data && data.last_error_message) || ""),
                targetRoute: { tab: "tab-export" },
                ttlMs: 15000,
                stickyUntilClick: true,
            });
        }
    }

    // Lancer l'exportation
    async function startExportProcess() {
        const cfg = readFormExportSettings();
        const payload = {
            export_name: cfg.export_name,
            destination_dir: cfg.destination_dir,
            profile: cfg.profile,
            audio_mode: cfg.audio_mode,
            audio_format: cfg.audio_format,
            audio_bitrate: cfg.audio_bitrate,
            video_mode: cfg.video_mode,
            folder_structure: cfg.folder_structure,
            car_safe: cfg.car_safe,
            copy_cover_art: cfg.copy_cover_art,
            generate_playlist: cfg.generate_playlist,
            incremental: cfg.incremental,
            normalize_volume: cfg.normalize_volume,
            items: exportCart,
            export_all_library: cfg.export_all_library,
            playlist_export_modes: cfg.playlist_export_modes,
        };

        try {
            const launchBtn = document.getElementById("export-launch-btn");
            if (launchBtn) {
                launchBtn.disabled = true;
                launchBtn.innerHTML = `<span class="spinner" style="display: inline-block; width: 15px; height: 15px; border-width: 2px;"></span> <span>${escapeHtml(tk("usbExport.startingBtn", null, "Démarrage de l'export..."))}</span>`;
            }

            const res = await fetch("/api/export/start", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.detail || "Erreur au lancement");

            isExportRunning = true;
            showProgressUI(true);
            _publishUsbExportHubStatus("active", { percent: 0 });
            ensureFallbackPollingIfNeeded();
            showToast(tk("usbExport.toastStarted", null, "Exportation lancée."), "success");
        } catch (err) {
            showToast(`Erreur export : ${err.message}`, "error");
            const launchBtn = document.getElementById("export-launch-btn");
            if (launchBtn) {
                launchBtn.disabled = false;
                setLaunchBtnIdleUI(launchBtn);
            }
        }
    }

    async function cancelExportProcess() {
        try {
            await fetch("/api/export/cancel", { method: "POST" });
            showToast(tk("usbExport.toastCancelling", null, "Interruption de l'export en cours..."), "warning");
        } catch (e) {}
    }

    function showProgressUI(visible) {
        const panel = document.getElementById("export-progress-panel");
        const formPanel = document.getElementById("export-settings-form-panel");
        if (panel) panel.style.display = visible ? "flex" : "none";
        // Correction v7.4+ : restaurer display: flex (et non block) pour conserver l'espacement gap: 16px
        if (formPanel) formPanel.style.display = visible ? "none" : "flex";
    }

    // Polling de secours UNIQUEMENT si le WebSocket est déconnecté
    function ensureFallbackPollingIfNeeded() {
        clearInterval(pollTimer);
        pollTimer = setInterval(async () => {
            if (!isExportRunning) {
                clearInterval(pollTimer);
                pollTimer = null;
                return;
            }
            if (isWebSocketConnected()) {
                return;
            }
            try {
                const res = await fetch("/api/export/status");
                if (!res.ok) return;
                const status = await res.json();
                handleExportProgressUpdate(status);
            } catch (e) {}
        }, 1200);
    }

    function handleExportProgressUpdate(data) {
        if (!data) return;

        const fill = document.getElementById("export-progress-fill");
        const pctLabel = document.getElementById("export-progress-percent");
        const curFileLabel = document.getElementById("export-progress-current-file");
        const countLabel = document.getElementById("export-progress-count-label");

        if (fill) fill.style.width = `${Math.min(100, Math.max(0, data.percent))}%`;
        if (pctLabel) pctLabel.textContent = `${Math.round(data.percent)}%`;
        if (countLabel) countLabel.textContent = `${data.processed_items} / ${data.total_items}`;
        if (curFileLabel) {
            curFileLabel.textContent = data.current_item_title
                ? `${data.current_item_artist ? data.current_item_artist + " — " : ""}${data.current_item_title}`
                : tk("usbExport.progressPreparing", null, "Préparation des fichiers...");
        }

        if (data.is_running) {
            _publishUsbExportHubStatus("active", data);
        }

        if (!data.is_running && isExportRunning) {
            isExportRunning = false;
            clearInterval(pollTimer);
            pollTimer = null;
            showProgressUI(false);

            const launchBtn = document.getElementById("export-launch-btn");
            if (launchBtn) {
                launchBtn.disabled = false;
                setLaunchBtnIdleUI(launchBtn);
            }

            if (data.status === "completed") {
                _publishUsbExportHubStatus("completed", data);
                showExportSuccessModal(data);
                refreshEstimate();
            } else if (data.status === "cancelled") {
                _publishUsbExportHubStatus("clear");
                showToast(tk("usbExport.toastCancelled", null, "L'exportation a été interrompue."), "warning");
                refreshEstimate();
            } else if (data.status === "error") {
                _publishUsbExportHubStatus("error", data);
                showToast(`Échec de l'exportation : ${data.last_error_message || "Erreur inconnue"}`, "error");
                refreshEstimate();
            } else {
                _publishUsbExportHubStatus("clear");
            }
        }
    }

    function showExportSuccessModal(data) {
        const modal = document.getElementById("export-result-modal-backdrop");
        const destLabel = document.getElementById("export-result-modal-dest");
        const summaryLabel = document.getElementById("export-result-modal-summary");

        if (!modal) return;
        const normalizedDest = normalizeExportFolderPath((data && data.destination_dir) || "");
        lastCompletedDestDir = normalizedDest;
        modal.dataset.exportDir = normalizedDest;
        if (destLabel) destLabel.textContent = normalizedDest;

        if (summaryLabel) {
            const parts = [];
            const audCnt = Number(data.audio_exported_count) || 0;
            const vidCnt = Number(data.video_exported_count) || 0;
            const skipCnt = Number(data.skipped_count) || 0;
            const obsCnt = Number(data.removed_obsolete_count) || 0;
            const errCnt = Number(data.errors_count) || 0;

            if (audCnt > 0) parts.push(`${audCnt} piste(s) audio`);
            if (vidCnt > 0) parts.push(`${vidCnt} vidéo(s)`);
            if (skipCnt > 0) parts.push(`${skipCnt} déjà à jour`);
            if (obsCnt > 0) parts.push(`${obsCnt} ancien(s) fichier(s) nettoyé(s)`);
            if (errCnt > 0) parts.push(`${errCnt} erreur(s)`);

            summaryLabel.textContent = `${parts.join(" • ")} (${data.elapsed_sec}s).`;
        }

        openModalBackdrop(modal);
    }

    window.addEventListener("ws_export_progress", (e) => {
        if (e.detail) {
            handleExportProgressUpdate(e.detail);
        }
    });

    window.addToExportCart = addToExportCart;
    window.removeFromExportCart = removeFromExportCart;
    window.clearExportCart = clearExportCart;
    window.initExportUI = initExportUI;
    window.refreshExportEstimate = refreshEstimate;
    window.openExportItemPicker = openExportItemPicker;
    window.addPlaylistToExport = addPlaylistToExport;
    function applySavedProfileConfig(cfg, profileName = "") {
        if (!cfg || typeof cfg !== "object") return;
        const profMode = ["autoradio", "original", "custom"].includes(cfg.profile) ? cfg.profile : "custom";
        applyExportProfile(profMode, { expandCustom: false, triggerEstimate: false });

        const destInput = document.getElementById("export-dest-input");
        const nameInput = document.getElementById("export-name-input");
        const segCopy = document.getElementById("export-audio-mode-copy");
        const segConvert = document.getElementById("export-audio-mode-convert");
        const formatSelect = document.getElementById("export-audio-format-select");
        const bitrateSelect = document.getElementById("export-audio-bitrate-select");
        const videoExtractRadio = document.getElementById("export-video-mode-extract");
        const videoCopyRadio = document.getElementById("export-video-mode-copy");
        const carSafeCheck = document.getElementById("export-car-safe-checkbox");
        const coverCheck = document.getElementById("export-copy-cover-checkbox");
        const playlistCheck = document.getElementById("export-generate-playlist-checkbox");
        const incrementalCheck = document.getElementById("export-incremental-checkbox");
        const normalizeCheck = document.getElementById("export-normalize-volume-checkbox");
        const allLibCheck = document.getElementById("export-all-library-checkbox");

        if (destInput && (cfg.target_path || cfg.destination_dir)) {
            destInput.value = cfg.target_path || cfg.destination_dir || "";
        }
        if (nameInput && (profileName || cfg.export_name)) {
            nameInput.value = profileName || cfg.export_name;
        }
        if (segCopy && segConvert) {
            const isConv = cfg.audio_mode !== "copy";
            segConvert.classList.toggle("active", isConv);
            segCopy.classList.toggle("active", !isConv);
        }
        if (formatSelect && cfg.audio_format) formatSelect.value = cfg.audio_format;
        if (bitrateSelect && cfg.audio_bitrate) bitrateSelect.value = cfg.audio_bitrate;
        if (videoExtractRadio && videoCopyRadio) {
            const isExt = cfg.video_mode !== "copy";
            videoExtractRadio.checked = isExt;
            videoCopyRadio.checked = !isExt;
        }
        if (cfg.folder_structure) {
            const radio = document.querySelector(`input[name="export_folder_structure"][value="${cfg.folder_structure}"]`);
            if (radio) radio.checked = true;
        }
        if (carSafeCheck && typeof cfg.car_safe === "boolean") carSafeCheck.checked = cfg.car_safe;
        if (coverCheck && typeof cfg.copy_cover_art === "boolean") coverCheck.checked = cfg.copy_cover_art;
        if (playlistCheck && typeof cfg.generate_playlist === "boolean") playlistCheck.checked = cfg.generate_playlist;
        if (incrementalCheck && typeof cfg.incremental === "boolean") incrementalCheck.checked = cfg.incremental;
        if (normalizeCheck && typeof cfg.normalize_volume === "boolean") normalizeCheck.checked = cfg.normalize_volume;
        if (allLibCheck && typeof cfg.export_all_library === "boolean") {
            allLibCheck.checked = cfg.export_all_library;
            syncScopeUI(cfg.export_all_library);
        }
        playlistExportModes = {};
        if (cfg.playlist_export_modes && typeof cfg.playlist_export_modes === "object") {
            Object.keys(cfg.playlist_export_modes).forEach((k) => {
                const pid = String(k || "").replace(/^playlist:/, "").trim();
                if (pid) playlistExportModes[pid] = normalizePlaylistExportMode(cfg.playlist_export_modes[k]);
            });
        }
        savePlaylistExportModes();
        if (Array.isArray(cfg.items)) {
            exportCart = cfg.items.slice();
            saveCart();
            renderCartUI();
        }
        updateAdvancedSummaryChip();
        refreshEstimate();
    }

    window.Exporter = {
        addPlaylistToExport,
        addToExportCart,
        removeFromExportCart,
        removePathFromExportCart,
        clearExportCart,
        getCart: () => exportCart.slice(),
        getSettings: () => readFormExportSettings(),
        getPlaylistExportMode,
        setPlaylistExportMode,
        getPlaylistExportModes: () => getActivePlaylistExportModes(),
        applySavedProfileConfig,
        showExportSuccessModal,
        openExportResultFolder,
        getLastOpenFolderResult: () => lastOpenFolderResult,
        attachProgressMonitor: () => {
            isExportRunning = true;
            showProgressUI(true);
            _publishUsbExportHubStatus("active", { percent: 0 });
            ensureFallbackPollingIfNeeded();
        },
        syncActiveExportStatus: (statusData) => {
            if (statusData) {
                handleExportProgressUpdate(statusData);
            }
        },
        getProfile: () => currentProfile,
        applyProfile: applyExportProfile,
        refreshRemovableDrives,
        openExportItemPicker,
        refreshEstimate,
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initExportUI);
    } else {
        initExportUI();
    }
})();
