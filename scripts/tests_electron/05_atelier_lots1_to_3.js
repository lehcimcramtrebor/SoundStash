
        // 32. Lot 1 Atelier : Stabilité Pastille Temp, Debounce WS, Protection Éditeur, Carte Live & Console Cap
        {
            const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const tempBadge = document.getElementById("temp-count-badge");
            const tempGrid = document.getElementById("temp-albums-grid");
            const consoleBody = document.getElementById("console-output");

            const origFetchLot1 = window.fetch;
            const origLoadLibrary = window.loadLibrary;
            const origLoadAlbumInEditor = window.loadAlbumInEditor;
            const origRefreshSearchBadges = window.refreshSearchBadges;
            const origLoadCollectionAlbums = window.loadCollectionAlbumsForEditor;
            const origLoadGenreBatch = window.loadGenreBatchAlbums;
            const origLoadCoversGallery = window.loadCoversGalleryAlbums;
            const origEnsureSuggestions = window.ensureLibraryTagSuggestions;
            const origShowToastLot1 = window.showToast;
            const origCurrentAlbumPath = window.currentAlbumPath;
            const origIsCollectionMode = window.isCollectionEditorMode;
            const origEditorSourceMode = window.editorSourceMode;
            const origEditorDirtyState = window.editorDirtyState ? { ...window.editorDirtyState } : {};
            const origPlayerInvalidate = window.AudioPlayer ? window.AudioPlayer.invalidateAlbumCache : null;
            const origPlayerLoadLib = window.AudioPlayer ? window.AudioPlayer.loadLibraryData : null;
            const origPlayerSource = window.AudioPlayer ? window.AudioPlayer.librarySource : "library";
            const origConsoleHtml = consoleBody ? consoleBody.innerHTML : "";
            const origBadgeDisplay = tempBadge ? tempBadge.style.display : "";
            const origBadgeText = tempBadge ? tempBadge.textContent : "";

            try {
                // 32.1 updateTempTabBadge() sans argument ne masque JAMAIS la pastille et déduplique /api/albums
                let albumsFetchCount = 0;
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/albums") && !url.includes("/external")) {
                        albumsFetchCount++;
                        await waitMs(40);
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                temp_albums: [
                                    { name: "Album A", path: "C:\\Temp\\Album A", track_count: 10 },
                                    { name: "Album B", path: "C:\\Temp\\Album B", track_count: 8 },
                                    { name: "Album C", path: "C:\\Temp\\Album C", track_count: 12 }
                                ]
                            })
                        };
                    }
                    return origFetchLot1(url, init);
                };

                window.updateTempTabBadge(3);
                const visibleAfterNumeric = Boolean(tempBadge && tempBadge.style.display !== "none" && tempBadge.textContent === "3");
                // Appels sans argument en rafale -> ne doit JAMAIS masquer la pastille et 1 seul fetch dédupliqué
                window.updateTempTabBadge();
                const stillVisibleSync = Boolean(tempBadge && tempBadge.style.display !== "none" && tempBadge.textContent === "3");
                window.updateTempTabBadge();
                await waitMs(100);
                const stillVisibleAfterFetch = Boolean(tempBadge && tempBadge.style.display !== "none" && tempBadge.textContent === "3");

                assert(
                    "Lot 1 — updateTempTabBadge() sans argument ne masque pas la pastille et déduplique /api/albums",
                    visibleAfterNumeric && stillVisibleSync && stillVisibleAfterFetch && albumsFetchCount === 1,
                    `afterNum=${visibleAfterNumeric}, syncVisible=${stillVisibleSync}, postFetch=${stillVisibleAfterFetch}, fetchCount=${albumsFetchCount}`
                );

                // 32.2 Debounce réel sur temp_updated (sans invalider Collection Maître) et library_updated
                let loadLibraryCalls = 0;
                let invalidateCacheCalls = 0;
                let playerLoadLibCalls = 0;
                window.loadLibrary = async () => { loadLibraryCalls++; };
                window.refreshSearchBadges = () => {};
                window.loadCollectionAlbumsForEditor = () => {};
                window.loadGenreBatchAlbums = () => {};
                window.loadCoversGalleryAlbums = () => {};
                window.ensureLibraryTagSuggestions = () => {};
                if (window.AudioPlayer) {
                    window.AudioPlayer.librarySource = "library";
                    window.AudioPlayer.invalidateAlbumCache = () => { invalidateCacheCalls++; };
                    window.AudioPlayer.loadLibraryData = () => { playerLoadLibCalls++; };
                }

                for (let i = 0; i < 5; i++) {
                    window.handleWsEvent({ type: "temp_updated", timestamp: Date.now() + i });
                }
                const zeroBeforeTempDebounce = loadLibraryCalls === 0;
                await waitMs(450);
                const singleTempDebounceCall = loadLibraryCalls === 1;
                const noMasterCacheInvalidation = invalidateCacheCalls === 0 && playerLoadLibCalls === 0;

                assert(
                    "Lot 1 — Debounce réel sur temp_updated : 5 rafales -> 1 seul refresh, 0 invalidation Collection Maître",
                    zeroBeforeTempDebounce && singleTempDebounceCall && noMasterCacheInvalidation,
                    `before=${zeroBeforeTempDebounce}, calls=${loadLibraryCalls}, invalidate=${invalidateCacheCalls}, playerLoad=${playerLoadLibCalls}`
                );

                loadLibraryCalls = 0;
                invalidateCacheCalls = 0;
                playerLoadLibCalls = 0;
                for (let i = 0; i < 5; i++) {
                    window.handleWsEvent({ type: "library_updated", timestamp: Date.now() + i });
                }
                const zeroBeforeLibDebounce = loadLibraryCalls === 0 && invalidateCacheCalls === 0;
                await waitMs(600);
                assert(
                    "Lot 1 — Debounce réel sur library_updated : 5 rafales regroupées en 1 seule exécution",
                    zeroBeforeLibDebounce && loadLibraryCalls === 1 && invalidateCacheCalls === 1 && playerLoadLibCalls === 1,
                    `before=${zeroBeforeLibDebounce}, loadLib=${loadLibraryCalls}, invalidate=${invalidateCacheCalls}, playerLoad=${playerLoadLibCalls}`
                );

                // 32.3 Non-écrasement d'un album déjà ouvert dans l'Éditeur lors d'un événement 'finished'
                let editorLoadCalls = [];
                window.loadAlbumInEditor = (dir) => { editorLoadCalls.push(dir); };
                window.showToast = () => {};
                window.isCollectionEditorMode = false;
                window.editorSourceMode = "temp";
                window.currentAlbumPath = "C:\\MockTemp\\OpenAlbum";
                currentAlbumPath = "C:\\MockTemp\\OpenAlbum";

                window.handleWsEvent({
                    type: "status",
                    status: "finished",
                    message: "Terminé",
                    remaining_in_queue: 0,
                    album: { album_dir: "C:\\MockTemp\\NewlyDownloaded", album_name: "NewlyDownloaded" }
                });
                const protectedOpenEditor = editorLoadCalls.length === 0;

                // En revanche, si aucun album n'est ouvert, auto-chargement autorisé
                window.currentAlbumPath = null;
                currentAlbumPath = null;
                window.handleWsEvent({
                    type: "status",
                    status: "finished",
                    message: "Terminé",
                    remaining_in_queue: 0,
                    album: { album_dir: "C:\\MockTemp\\AutoLoaded", album_name: "AutoLoaded" }
                });
                const autoLoadedWhenEmpty = editorLoadCalls.length === 1 && editorLoadCalls[0] === "C:\\MockTemp\\AutoLoaded";

                assert(
                    "Lot 1 — Éditeur protégé : 'finished' n'écrase jamais un album ouvert, auto-charge si vide",
                    protectedOpenEditor && autoLoadedWhenEmpty,
                    `protectedOpen=${protectedOpenEditor}, autoLoadedWhenEmpty=${autoLoadedWhenEmpty}, calls=${JSON.stringify(editorLoadCalls)}`
                );

                // 32.4 Carte live #temp-live-download-card (started -> progress -> cancelled) + Console in-place & cap 250
                window.handleWsEvent({
                    type: "queue_update",
                    is_downloading: true,
                    current: { id: "lot1t", title: "Live Album", custom_artist: "Live Artist", format: "m4a", quality: "auto" },
                    queue: []
                });
                window.handleWsEvent({
                    type: "status",
                    status: "started",
                    url: "https://music.youtube.com/playlist?list=OLAK5uy_live",
                    message: "Démarrage...",
                    remaining_in_queue: 0
                });
                window.handleWsEvent({
                    type: "log",
                    text: "[download] Downloading item 2 of 4",
                    is_progress: false,
                    progress: { item_current: 2, item_total: 4 }
                });
                window.handleWsEvent({
                    type: "log",
                    text: "[download]  50.0% of 4.00MiB at 2.00MiB/s ETA 00:01",
                    is_progress: true,
                    progress: { percent: 50.0, speed: "2.00MiB/s", eta: "00:01" }
                });

                const liveCardVisible = Boolean(tempGrid && tempGrid.querySelector("#temp-live-download-card"));
                const liveCardMeta = tempGrid?.querySelector("#temp-live-download-card .temp-live-dl-meta")?.textContent || "";
                const liveCardShowsTrackAndPct = liveCardMeta.includes("2/4") && liveCardMeta.includes("50%");

                window.handleWsEvent({
                    type: "status",
                    status: "cancelled",
                    message: "Téléchargement annulé.",
                    remaining_in_queue: 0
                });
                const liveCardRemovedOnCancel = Boolean(tempGrid && !tempGrid.querySelector("#temp-live-download-card"));

                let consoleCapOk = true;
                if (consoleBody) {
                    consoleBody.innerHTML = "";
                    for (let i = 0; i < 270; i++) {
                        window.appendLogLine(`[SoundStash] Ligne ${i}`, false);
                    }
                    const countAfterCap = consoleBody.childElementCount;
                    window.appendLogLine("[download]  10.0% of 5.00MiB", true);
                    window.appendLogLine("[download]  45.0% of 5.00MiB", true);
                    window.appendLogLine("[download]  90.0% of 5.00MiB", true);
                    const countAfterProgress = consoleBody.childElementCount;
                    const lastLineText = consoleBody.lastElementChild ? consoleBody.lastElementChild.textContent : "";
                    consoleCapOk = countAfterCap === 250 && countAfterProgress === 250 && lastLineText.includes("90.0%");
                }

                assert(
                    "Lot 1 — Carte live temporaire (Piste 2/4 • 50%, retrait sur cancelled) & console plafonnée à 250 lignes en place",
                    liveCardVisible && liveCardShowsTrackAndPct && liveCardRemovedOnCancel && consoleCapOk,
                    `visible=${liveCardVisible}, meta='${liveCardMeta}', removedOnCancel=${liveCardRemovedOnCancel}, consoleCapOk=${consoleCapOk}`
                );

                // 32.5 Lot 2 — skip_uniformize transmis à /api/album/export après /api/album/retag
                let capturedExportPayload = null;
                let retagCallCountLot2 = 0;
                const confirmExportBtnLot2 = document.getElementById("confirm-export-btn");
                const editAlbNameEl = document.getElementById("edit-album-name");
                const editAlbArtistEl = document.getElementById("edit-album-artist");
                const origNameVal = editAlbNameEl ? editAlbNameEl.value : "";
                const origArtistVal = editAlbArtistEl ? editAlbArtistEl.value : "";
                const origLastRetagged = window._lastRetaggedAlbumPath;
                const origShowModalAlertLot2 = window.showModalAlert;
                try {
                    window.showModalAlert = async () => {};
                    window.fetch = async (url, init) => {
                        if (typeof url === "string" && url.includes("/api/album/retag")) {
                            retagCallCountLot2++;
                            return { ok: true, status: 200, json: async () => ({ success: true, album_dir: "C:\\MockTemp\\RetaggedAlb" }) };
                        }
                        if (typeof url === "string" && url.includes("/api/album/export")) {
                            capturedExportPayload = JSON.parse((init && init.body) || "{}");
                            return { ok: true, status: 200, json: async () => ({ success: true, export_dir: "C:\\MockLib\\Artist\\Alb", files_count: 2 }) };
                        }
                        if (typeof url === "string" && url.includes("/api/album/clear-draft")) {
                            return { ok: true, status: 200, json: async () => ({ success: true }) };
                        }
                        return origFetchLot1(url, init);
                    };
                    if (editAlbNameEl) editAlbNameEl.value = "Alb";
                    if (editAlbArtistEl) editAlbArtistEl.value = "Artist";
                    window.currentAlbumPath = "C:\\MockTemp\\RetaggedAlb";
                    currentAlbumPath = "C:\\MockTemp\\RetaggedAlb";
                    window._lastRetaggedAlbumPath = "C:\\MockTemp\\RetaggedAlb";
                    window.editorDirtyState["C:\\MockTemp\\RetaggedAlb"] = false;

                    if (confirmExportBtnLot2) {
                        confirmExportBtnLot2.click();
                        await waitMs(120);
                    }
                    assert(
                        "Lot 2 — Export Éditeur transmet skip_uniformize:true après un retag récent (0 double passe Kid3)",
                        Boolean(capturedExportPayload && capturedExportPayload.skip_uniformize === true && retagCallCountLot2 === 0),
                        `payload=${JSON.stringify(capturedExportPayload)}, retagCalls=${retagCallCountLot2}`
                    );
                } finally {
                    window.showModalAlert = origShowModalAlertLot2;
                    window._lastRetaggedAlbumPath = origLastRetagged;
                    if (editAlbNameEl) editAlbNameEl.value = origNameVal;
                    if (editAlbArtistEl) editAlbArtistEl.value = origArtistVal;
                }
            } finally {
                window.fetch = origFetchLot1;
                window.loadLibrary = origLoadLibrary;
                window.loadAlbumInEditor = origLoadAlbumInEditor;
                window.refreshSearchBadges = origRefreshSearchBadges;
                window.loadCollectionAlbumsForEditor = origLoadCollectionAlbums;
                window.loadGenreBatchAlbums = origLoadGenreBatch;
                window.loadCoversGalleryAlbums = origLoadCoversGallery;
                window.ensureLibraryTagSuggestions = origEnsureSuggestions;
                window.showToast = origShowToastLot1;
                window.currentAlbumPath = origCurrentAlbumPath;
                currentAlbumPath = origCurrentAlbumPath;
                window.isCollectionEditorMode = origIsCollectionMode;
                window.editorSourceMode = origEditorSourceMode;
                window.editorDirtyState = origEditorDirtyState;
                if (window.AudioPlayer) {
                    window.AudioPlayer.librarySource = origPlayerSource;
                    if (origPlayerInvalidate) window.AudioPlayer.invalidateAlbumCache = origPlayerInvalidate;
                    if (origPlayerLoadLib) window.AudioPlayer.loadLibraryData = origPlayerLoadLib;
                }
                if (typeof window.updateTempLiveDownloadCard === "function") {
                    window.updateTempLiveDownloadCard({ active: false, queuedCount: 0, percent: 0, itemCurrent: null, itemTotal: null, subtitle: "" });
                }
                if (consoleBody) consoleBody.innerHTML = origConsoleHtml;
                if (tempBadge) {
                    tempBadge.style.display = origBadgeDisplay;
                    tempBadge.textContent = origBadgeText;
                }
                await waitMs(500);
            }
        }

        // 33. Lot 3 Atelier : 4 onglets, Sas & Éditeur (ruban, état vide guidé, Outils avancés, 1-clic, pré-écoute in-place)
        {
            const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

            // 33.1 Exactly 4 Workshop tabs + #temp-count-badge on #nav-tab-editor + legacy redirect switchTab("tab-library")
            const navTabs = Array.from(document.querySelectorAll("#main-nav-tabs .nav-tab"));
            const tabIds = navTabs.map(t => t.getAttribute("data-tab"));
            const editorTabBtn = document.getElementById("nav-tab-editor");
            const badgeInsideEditorTab = Boolean(editorTabBtn && editorTabBtn.querySelector("#temp-count-badge"));
            const legacyTabRemoved = !document.getElementById("nav-tab-library") && !document.getElementById("tab-library");
            const ribbonEl = document.getElementById("temp-albums-grid");
            const ribbonHasClass = Boolean(ribbonEl && ribbonEl.classList.contains("temp-albums-ribbon"));

            // Vérifier la redirection de compatibilité switchTab("tab-library") -> tab-editor (source Temporaire)
            const origAlbumsListLot3 = Array.isArray(window.tempAlbumsList) ? window.tempAlbumsList.slice() : [];
            const origCurrentAlbumPathLot3 = window.currentAlbumPath;
            const origSourceModeLot3 = window.editorSourceMode;
            const origWorkModeLot3 = window.editorWorkMode;
            const origFetchLot3 = window.fetch;
            const origShowToastLot3 = window.showToast;
            const origConfigLibDir = window.currentConfig ? window.currentConfig.library_dir : "";
            const origConfigSmart = window.currentConfig ? window.currentConfig.smart_export : true;
            const origPlayTrackAtIndex = window.AudioPlayer ? window.AudioPlayer.playTrackAtIndex : null;

            try {
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/albums") && !url.includes("/batch")) {
                        return { ok: true, status: 200, json: async () => ({ temp_albums: [], external_count: 0, hors_analyse_count: 0 }) };
                    }
                    return origFetchLot3(url, init);
                };
                window.tempAlbumsList = [];
                tempAlbumsList = [];
                window.currentAlbumPath = null;
                currentAlbumPath = null;
                window.openWorkshopDrawer("tab-library");
                await waitMs(120);

                const redirectedToEditor = Boolean(
                    document.getElementById("tab-editor")?.classList.contains("active") &&
                    window.editorSourceMode === "temp"
                );
                const emptyStateVisible = document.getElementById("editor-temp-empty-state")?.style.display === "flex";
                const singleViewHiddenWhenEmpty = document.getElementById("editor-single-view")?.style.display === "none";
                const emptyHas3Btns = Boolean(
                    document.getElementById("btn-empty-sas-go-search") &&
                    document.getElementById("btn-empty-sas-go-download") &&
                    document.getElementById("btn-empty-sas-go-collection")
                );

                assert(
                    "Lot 3 — 5 onglets Atelier (dont Rip CD), pastille #temp-count-badge sur Sas & Éditeur, redirection tab-library, ruban & état vide guidé",
                    tabIds.length === 5 &&
                    tabIds.join(",") === "tab-search,tab-download,tab-cd-rip,tab-editor,tab-export" &&
                    badgeInsideEditorTab &&
                    legacyTabRemoved &&
                    ribbonHasClass &&
                    redirectedToEditor &&
                    emptyStateVisible &&
                    singleViewHiddenWhenEmpty &&
                    emptyHas3Btns,
                    `tabs=${tabIds.join(",")}, badge=${badgeInsideEditorTab}, legacyRemoved=${legacyTabRemoved}, ribbon=${ribbonHasClass}, redir=${redirectedToEditor}, emptyVis=${emptyStateVisible}, singleHidden=${singleViewHiddenWhenEmpty}`
                );

                // 33.2 Sélecteur compact Type : Auto + Toggle Outils avancés (replié par défaut, déplie MusicBrainz & colonnes expertes)
                const advToggle = document.getElementById("editor-advanced-tools-toggle");
                const advPanel = document.getElementById("editor-advanced-tools-panel");
                const expertColsBtn = document.getElementById("toggle-expert-track-cols-btn");
                const tracksTable = document.getElementById("editor-tracks-table");
                const typeSelectorBtn = document.getElementById("editor-type-selector-btn");
                const typeDropdownMenu = document.getElementById("editor-type-dropdown-menu");

                // S'assurer de l'état initial replié
                if (advToggle && advToggle.getAttribute("aria-expanded") === "true") advToggle.click();
                if (tracksTable && !tracksTable.classList.contains("hide-expert-cols") && expertColsBtn) expertColsBtn.click();

                const advCollapsedByDefault = Boolean(advToggle && advPanel && advToggle.getAttribute("aria-expanded") === "false" && advPanel.style.display === "none");
                const expertColsHiddenByDefault = Boolean(tracksTable && tracksTable.classList.contains("hide-expert-cols"));

                if (advToggle) advToggle.click();
                const advExpandedAfterClick = Boolean(
                    advToggle && advPanel &&
                    advToggle.getAttribute("aria-expanded") === "true" &&
                    advPanel.style.display !== "none" &&
                    advPanel.querySelector("#musicbrainz-magic-tag-btn") &&
                    advPanel.querySelector("#toggle-expert-track-cols-btn")
                );
                if (expertColsBtn) expertColsBtn.click();
                const expertColsShownAfterToggle = Boolean(tracksTable && !tracksTable.classList.contains("hide-expert-cols"));
                // Refermer proprement pour restaurer l'état par défaut
                if (expertColsBtn) expertColsBtn.click();
                if (advToggle) advToggle.click();

                assert(
                    "Lot 3 — Sélecteur compact Type + Outils avancés repliés par défaut (MusicBrainz & colonnes expertes)",
                    Boolean(typeSelectorBtn && typeDropdownMenu) &&
                    advCollapsedByDefault &&
                    expertColsHiddenByDefault &&
                    advExpandedAfterClick &&
                    expertColsShownAfterToggle,
                    `typeSel=${Boolean(typeSelectorBtn)}, collapsed=${advCollapsedByDefault}, colsHidden=${expertColsHiddenByDefault}, expanded=${advExpandedAfterClick}, colsShown=${expertColsShownAfterToggle}`
                );

                // 33.3 Absence des boutons playlist & panier d'export sur pistes temporaires (présents en mode Collection)
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/album/info")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                album_dir: "C:\\MockTemp\\Daft Punk - Discovery",
                                album_name: "Discovery",
                                album_artist: "Daft Punk",
                                year: "2001",
                                genre: "Electronic",
                                album_type: "album",
                                tracks: [
                                    { filename: "01 One More Time.m4a", title: "One More Time", artist: "Daft Punk", genre: "Electronic", track_number: "01" }
                                ]
                            })
                        };
                    }
                    if (typeof url === "string" && url.includes("/api/albums")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                temp_albums: [{ name: "Daft Punk - Discovery", title: "Discovery", artist: "Daft Punk", path: "C:\\MockTemp\\Daft Punk - Discovery", track_count: 1 }]
                            })
                        };
                    }
                    return origFetchLot3(url, init);
                };

                await window.loadAlbumInEditor("C:\\MockTemp\\Daft Punk - Discovery", "temp");
                const tempRowHasPlaylistBtn = Boolean(document.querySelector("#tracks-table-body .btn-editor-track-add-playlist"));
                const tempRowHasExportCartBtn = Boolean(document.querySelector("#tracks-table-body .btn-editor-track-export"));
                const tempHeaderCartHidden = document.getElementById("btn-editor-export-cart")?.style.display === "none";

                await window.loadAlbumInEditor("C:\\MockLib\\Daft Punk\\Discovery", "collection");
                const colRowHasPlaylistBtn = Boolean(document.querySelector("#tracks-table-body .btn-editor-track-add-playlist"));
                const colRowHasExportCartBtn = Boolean(document.querySelector("#tracks-table-body .btn-editor-track-export"));

                assert(
                    "Lot 3 — Boutons pièges (Playlist & Panier d'export) masqués sur pistes temporaires, conservés en Collection",
                    !tempRowHasPlaylistBtn && !tempRowHasExportCartBtn && tempHeaderCartHidden && colRowHasPlaylistBtn && colRowHasExportCartBtn,
                    `tempPl=${tempRowHasPlaylistBtn}, tempCart=${tempRowHasExportCartBtn}, tempHdrCartHidden=${tempHeaderCartHidden}, colPl=${colRowHasPlaylistBtn}, colCart=${colRowHasExportCartBtn}`
                );

                // 33.4 Intégration 1 clic sans popup bloquante (sans conflit)
                let oneClickExportCalled = false;
                let oneClickRetagCalled = false;
                let oneClickToastMsg = "";
                window.showToast = (msg) => { oneClickToastMsg = String(msg || ""); };
                if (window.currentConfig) {
                    window.currentConfig.library_dir = "C:\\MockMasterLib";
                    window.currentConfig.smart_export = true;
                }
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/album/info")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                album_dir: "C:\\MockTemp\\OneClickAlb",
                                album_name: "Homework",
                                album_artist: "Daft Punk",
                                year: "1997",
                                genre: "Electronic",
                                album_type: "album",
                                tracks: [{ filename: "01 Daftendirekt.m4a", title: "Daftendirekt", artist: "Daft Punk", genre: "Electronic", track_number: "01" }]
                            })
                        };
                    }
                    if (typeof url === "string" && url.includes("/api/album/retag")) {
                        oneClickRetagCalled = true;
                        return { ok: true, status: 200, json: async () => ({ success: true, album_dir: "C:\\MockTemp\\OneClickAlb" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/library/resolve-export-destination")) {
                        return { ok: true, status: 200, json: async () => ({ conflict: false, dest_dir: "C:\\MockMasterLib\\Daft Punk\\Homework" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/album/export")) {
                        oneClickExportCalled = true;
                        return { ok: true, status: 200, json: async () => ({ success: true, export_dir: "C:\\MockMasterLib\\Daft Punk\\Homework", album: "Homework", artist: "Daft Punk", files_count: 1 }) };
                    }
                    if (typeof url === "string" && url.includes("/api/albums")) {
                        return { ok: true, status: 200, json: async () => ({ temp_albums: [] }) };
                    }
                    if (typeof url === "string" && url.includes("/api/album/clear-draft")) {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetchLot3(url, init);
                };

                window.tempAlbumsList = [{ name: "Daft Punk - Homework", path: "C:\\MockTemp\\OneClickAlb", track_count: 1 }];
                tempAlbumsList = window.tempAlbumsList;
                await window.loadAlbumInEditor("C:\\MockTemp\\OneClickAlb", "temp");
                window.editorDirtyState["C:\\MockTemp\\OneClickAlb"] = true;

                const integrateBtn = document.getElementById("open-export-modal-btn");
                if (integrateBtn) integrateBtn.click();
                await waitMs(220);

                const noBlockingModal = typeof window.isCustomModalOpen === "function" ? !window.isCustomModalOpen() : true;
                const exportPanelStayedHidden = document.getElementById("export-panel")?.style.display === "none";
                const toastConfirmedOneClick = oneClickToastMsg.includes("Homework") && oneClickToastMsg.includes("Daft Punk");
                const emptyAfterLastIntegrated = document.getElementById("editor-temp-empty-state")?.style.display === "flex";

                assert(
                    "Lot 3 — Intégration 1 clic sans popup bloquante (retag auto + export + toast + retour état vide guidé)",
                    oneClickRetagCalled && oneClickExportCalled && noBlockingModal && exportPanelStayedHidden && toastConfirmedOneClick && emptyAfterLastIntegrated,
                    `retag=${oneClickRetagCalled}, export=${oneClickExportCalled}, noModal=${noBlockingModal}, panelHidden=${exportPanelStayedHidden}, toast='${oneClickToastMsg}', emptyAfter=${emptyAfterLastIntegrated}`
                );

                // 33.5 Pré-écoute in-place (keepWorkshopOpen: true) ne ferme PAS le tiroir Atelier
                if (window.AudioPlayer) {
                    window.AudioPlayer.playTrackAtIndex = () => {};
                    window.openWorkshopDrawer("tab-search");
                    await waitMs(80);
                    window.AudioPlayer.playOnlineTrack(
                        "Preview Track",
                        "Preview Artist",
                        "/static/placeholder-cover.svg",
                        "vid_preview_123",
                        "Preview Album",
                        "https://music.youtube.com/watch?v=vid_preview_123",
                        null,
                        { keepWorkshopOpen: true }
                    );
                    const stillOpenAfterTrack = Boolean(window.isWorkshopDrawerOpen && document.body.classList.contains("workshop-drawer-open"));

                    window.AudioPlayer.playOnlineAlbum(
                        { title: "Preview Album", artist: "Preview Artist", url: "https://music.youtube.com/browse/MPREb_prev" },
                        [{ title: "T1", artist: "Preview Artist", video_id: "vid_p1", track_number: 1 }],
                        0,
                        { keepWorkshopOpen: true }
                    );
                    const stillOpenAfterAlbum = Boolean(window.isWorkshopDrawerOpen && document.body.classList.contains("workshop-drawer-open"));
                    const barZ = parseInt(window.getComputedStyle(document.getElementById("persistent-player-bar")).zIndex || "0", 10);

                    assert(
                        "Lot 3 — Pré-écoute in-place (keepWorkshopOpen: true) conserve le tiroir Atelier ouvert avec barre de lecture au premier plan",
                        stillOpenAfterTrack && stillOpenAfterAlbum && barZ >= 200100,
                        `afterTrack=${stillOpenAfterTrack}, afterAlbum=${stillOpenAfterAlbum}, playerBarZ=${barZ}`
                    );
                }
            } finally {
                window.fetch = origFetchLot3;
                window.showToast = origShowToastLot3;
                if (window.currentConfig) {
                    window.currentConfig.library_dir = origConfigLibDir;
                    window.currentConfig.smart_export = origConfigSmart;
                }
                if (window.AudioPlayer && origPlayTrackAtIndex) {
                    window.AudioPlayer.playTrackAtIndex = origPlayTrackAtIndex;
                }
                window.tempAlbumsList = origAlbumsListLot3;
                tempAlbumsList = origAlbumsListLot3;
                window.currentAlbumPath = origCurrentAlbumPathLot3;
                currentAlbumPath = origCurrentAlbumPathLot3;
                window.editorSourceMode = origSourceModeLot3;
                window.editorWorkMode = origWorkModeLot3;
                if (typeof window.closeWorkshopDrawer === "function") window.closeWorkshopDrawer();
                await waitMs(100);
            }
        }
