
        // 34. Persistance des tags dans l'Éditeur (« Sauvegarder les tags » #apply-uniform-btn : payload complet, vignette du Sas, bascule multi-albums & erreur fichier verrouillé)
        {
            const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

            const origFetchTagTest = window.fetch;
            const origShowToastTagTest = window.showToast;
            const origTempAlbumsList = Array.isArray(window.tempAlbumsList) ? window.tempAlbumsList.slice() : [];
            const origCurrentAlbumPath = window.currentAlbumPath;
            const origCurrentAlbumIdx = window.currentAlbumIndex;
            const origEditorSourceMode = window.editorSourceMode;
            const origEditorWorkMode = window.editorWorkMode;
            const origIsColMode = window.isCollectionEditorMode;
            const origDirtyState = window.editorDirtyState ? { ...window.editorDirtyState } : {};
            const origDrafts = window.editorDraftsByAlbum ? { ...window.editorDraftsByAlbum } : {};

            try {
                const toastsCaptured = [];
                window.showToast = (msg, level) => {
                    toastsCaptured.push({ msg: String(msg || ""), level: String(level || "info") });
                };

                // État simulé du backend pour 2 albums dans temp_downloads (Ska-P - Eurosis & Ska-P - Planeta Eskoria)
                const mockDiskState = {
                    alb1: {
                        path: "C:\\MockTemp\\Ska P - Old Eurosis",
                        name: "Ska P - Old Eurosis",
                        album_name: "Old Eurosis",
                        album_artist: "Ska P",
                        year: "2024",
                        genre: "Alternative et rock latino",
                        album_type: "album",
                        is_manual_type: false,
                        manual_type: null,
                        tracks: [
                            { filename: "01 Circo Iberico.m4a", title: "Circo Iberico", artist: "Ska P", genre: "Alternative et rock latino", track_number: "01" },
                            { filename: "02 Villancico.m4a", title: "Villancico", artist: "Ska P", genre: "Alternative et rock latino", track_number: "02" }
                        ]
                    },
                    alb2: {
                        path: "C:\\MockTemp\\Ska-P - Planeta Eskoria",
                        name: "Ska-P - Planeta Eskoria",
                        album_name: "Planeta Eskoria",
                        album_artist: "Ska-P",
                        year: "2000",
                        genre: "Alternative et rock latino",
                        album_type: "album",
                        is_manual_type: false,
                        manual_type: null,
                        tracks: [
                            { filename: "01 Planeta Eskoria.m4a", title: "Planeta Eskoria", artist: "Ska-P", genre: "Alternative et rock latino", track_number: "01" },
                            { filename: "02 Verguenza.m4a", title: "Vergüenza", artist: "Ska-P", genre: "Alternative et rock latino", track_number: "02" }
                        ]
                    }
                };

                let lastRetagPayload = null;
                let simulateLockedFailure = false;

                window.fetch = async (url, init) => {
                    const u = String(url || "");
                    if (u.includes("/api/albums") && !u.includes("/external") && !u.includes("/batch")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                temp_albums: [mockDiskState.alb1, mockDiskState.alb2].map((a) => ({
                                    name: a.name,
                                    title: a.album_name,
                                    artist: a.album_artist,
                                    year: a.year,
                                    genre: a.genre,
                                    album_type: a.album_type,
                                    path: a.path,
                                    track_count: a.tracks.length,
                                    has_missing_tracks: false,
                                    is_ready_for_library: true
                                })),
                                external_count: 0,
                                hors_analyse_count: 0
                            })
                        };
                    }
                    if (u.includes("/api/album/info")) {
                        const qMatch = u.match(/[?&]path=([^&]+)/);
                        const reqPath = qMatch ? decodeURIComponent(qMatch[1]) : "";
                        const found = [mockDiskState.alb1, mockDiskState.alb2].find(
                            (a) => a.path.toLowerCase() === reqPath.toLowerCase()
                        );
                        if (!found) {
                            return { ok: false, status: 404, json: async () => ({ detail: "Introuvable" }) };
                        }
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                album_dir: found.path,
                                album_name: found.album_name,
                                album_artist: found.album_artist,
                                year: found.year,
                                genre: found.genre,
                                album_type: found.album_type,
                                is_manual_type: found.is_manual_type,
                                manual_type: found.manual_type,
                                total_tracks: found.tracks.length,
                                tracks: found.tracks.map((t) => ({ ...t }))
                            })
                        };
                    }
                    if (u.includes("/api/album/retag")) {
                        lastRetagPayload = JSON.parse((init && init.body) || "{}");
                        if (simulateLockedFailure) {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    success: false,
                                    error_code: "FILE_LOCKED",
                                    locked: true,
                                    message: "Impossible d'enregistrer les tags : le fichier « 01 Circo Ibérico.m4a » est temporairement verrouillé par la pré-écoute Windows."
                                })
                            };
                        }
                        const target = [mockDiskState.alb1, mockDiskState.alb2].find(
                            (a) => a.path.toLowerCase() === String(lastRetagPayload.album_dir || "").toLowerCase()
                        );
                        if (target) {
                            const oldP = target.path;
                            target.album_name = lastRetagPayload.custom_album || target.album_name;
                            target.album_artist = lastRetagPayload.custom_artist || target.album_artist;
                            target.year = lastRetagPayload.custom_year !== undefined ? lastRetagPayload.custom_year : target.year;
                            target.genre = lastRetagPayload.custom_genre !== undefined ? lastRetagPayload.custom_genre : target.genre;
                            if (lastRetagPayload.custom_album_type && lastRetagPayload.custom_album_type !== "auto") {
                                target.album_type = lastRetagPayload.custom_album_type;
                                target.manual_type = lastRetagPayload.custom_album_type;
                                target.is_manual_type = true;
                            }
                            target.name = `${target.album_artist} - ${target.album_name}`;
                            target.path = `C:\\MockTemp\\${target.name}`;
                            if (Array.isArray(lastRetagPayload.custom_tracks)) {
                                target.tracks = lastRetagPayload.custom_tracks.map((ct, idx) => ({
                                    filename: `${String(idx + 1).padStart(2, "0")} ${ct.title}.m4a`,
                                    title: ct.title,
                                    artist: ct.artist || target.album_artist,
                                    genre: ct.genre || target.genre,
                                    track_number: String(idx + 1).padStart(2, "0")
                                }));
                            }
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    success: true,
                                    album: target.album_name,
                                    album_artist: target.album_artist,
                                    year: target.year,
                                    genre: target.genre,
                                    album_type: target.album_type,
                                    album_dir: target.path,
                                    album_mappings: oldP !== target.path ? { [oldP]: target.path } : {},
                                    tracks: target.tracks
                                })
                            };
                        }
                    }
                    if (u.includes("/api/album/save-draft") || u.includes("/api/album/clear-draft")) {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetchTagTest(url, init);
                };

                // S'assurer que les colonnes expertes sont masquées par défaut (cas nominal utilisateur)
                const tracksTableEl = document.getElementById("editor-tracks-table");
                if (tracksTableEl && !tracksTableEl.classList.contains("hide-expert-cols")) {
                    tracksTableEl.classList.add("hide-expert-cols");
                }

                window.openWorkshopDrawer("tab-editor");
                window.editorSourceMode = "temp";
                window.editorWorkMode = "single";
                window.isCollectionEditorMode = false;
                await window.loadLibrary();
                await window.loadAlbumInEditor(mockDiskState.alb1.path, "temp", true);

                // Modifier tous les champs de l'éditeur (Album, Artiste, Année, Genre, Type, Titre & Artiste de piste)
                const nameInp = document.getElementById("edit-album-name");
                const artInp = document.getElementById("edit-album-artist");
                const yearInp = document.getElementById("edit-album-year");
                const genreInp = document.getElementById("edit-album-genre");
                const typeAlbumBtn = document.getElementById("toggle-type-album-btn");

                if (typeAlbumBtn) typeAlbumBtn.click();
                nameInp.value = "Eurosis";
                nameInp.dispatchEvent(new Event("input", { bubbles: true }));
                artInp.value = "Ska-P";
                artInp.dispatchEvent(new Event("input", { bubbles: true }));
                yearInp.value = "1998";
                yearInp.dispatchEvent(new Event("input", { bubbles: true }));
                genreInp.value = "Ska Punk";
                genreInp.dispatchEvent(new Event("input", { bubbles: true }));

                const rowsBefore = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
                const t1TitleInp = rowsBefore[0]?.querySelector(".track-title-input");
                const t2ArtistInp = rowsBefore[1]?.querySelector(".track-artist-input");
                if (t1TitleInp) {
                    t1TitleInp.value = "Circo Ibérico";
                    t1TitleInp.dispatchEvent(new Event("input", { bubbles: true }));
                }
                if (t2ArtistInp) {
                    t2ArtistInp.value = "Ska-P feat. Invité";
                    t2ArtistInp.dispatchEvent(new Event("input", { bubbles: true }));
                }

                toastsCaptured.length = 0;
                const saveBtn = document.getElementById("apply-uniform-btn");
                saveBtn.click();
                await waitMs(180);

                const payloadComplete = Boolean(
                    lastRetagPayload &&
                    lastRetagPayload.custom_album === "Eurosis" &&
                    lastRetagPayload.custom_artist === "Ska-P" &&
                    lastRetagPayload.custom_year === "1998" &&
                    lastRetagPayload.custom_genre === "Ska Punk" &&
                    lastRetagPayload.custom_album_type === "album" &&
                    Array.isArray(lastRetagPayload.custom_tracks) &&
                    lastRetagPayload.custom_tracks.length === 2 &&
                    lastRetagPayload.custom_tracks[0].title === "Circo Ibérico" &&
                    lastRetagPayload.custom_tracks[0].artist === "Ska-P" &&
                    lastRetagPayload.custom_tracks[0].genre === "Ska Punk" &&
                    lastRetagPayload.custom_tracks[1].artist === "Ska-P feat. Invité" &&
                    lastRetagPayload.custom_tracks[1].genre === "Ska Punk"
                );
                const noBlockingAlertModal = typeof window.isCustomModalOpen === "function" ? !window.isCustomModalOpen() : true;
                const successToastShown = toastsCaptured.some((t) => t.level === "success" && t.msg.includes("Eurosis"));
                const ribbonCardUpdated = Array.from(document.querySelectorAll("#temp-albums-grid .temp-ribbon-card")).some(
                    (c) =>
                        (c.getAttribute("data-path") === "C:\\MockTemp\\Ska-P - Eurosis") &&
                        (c.querySelector(".temp-ribbon-title")?.textContent === "Eurosis") &&
                        (c.querySelector(".temp-ribbon-meta")?.textContent || "").includes("Ska-P")
                );
                const dirtyClearedAfterSave = document.getElementById("editor-dirty-indicator")?.style.display === "none";

                assert(
                    "Éditeur v8.0.2 — Clic « Sauvegarder les tags » : payload complet (genre global propagé), vignette du Sas à jour & toast succès",
                    payloadComplete && noBlockingAlertModal && successToastShown && ribbonCardUpdated && dirtyClearedAfterSave,
                    `payload=${JSON.stringify(lastRetagPayload)}, modalFree=${noBlockingAlertModal}, toasts=${JSON.stringify(toastsCaptured)}, ribbonOk=${ribbonCardUpdated}, dirtyCleared=${dirtyClearedAfterSave}`
                );

                // Bascule vers le 2e album du Sas (Planeta Eskoria), puis retour sur Eurosis -> 100 % des valeurs conservées
                const secondCard = Array.from(document.querySelectorAll("#temp-albums-grid .temp-ribbon-card")).find(
                    (c) => (c.getAttribute("data-path") || "").includes("Planeta Eskoria")
                );
                if (secondCard) secondCard.click();
                await waitMs(100);
                const switchedToSecond = (document.getElementById("edit-album-name")?.value === "Planeta Eskoria");

                const firstCard = Array.from(document.querySelectorAll("#temp-albums-grid .temp-ribbon-card")).find(
                    (c) => c.getAttribute("data-path") === "C:\\MockTemp\\Ska-P - Eurosis"
                );
                if (firstCard) firstCard.click();
                await waitMs(100);

                const rowsAfterReturn = document.querySelectorAll("#tracks-table-body tr:not(.missing-track-row)");
                const preservedAfterSwitch = Boolean(
                    switchedToSecond &&
                    document.getElementById("edit-album-name")?.value === "Eurosis" &&
                    document.getElementById("edit-album-artist")?.value === "Ska-P" &&
                    document.getElementById("edit-album-year")?.value === "1998" &&
                    document.getElementById("edit-album-genre")?.value === "Ska Punk" &&
                    rowsAfterReturn[0]?.querySelector(".track-title-input")?.value === "Circo Ibérico" &&
                    rowsAfterReturn[1]?.querySelector(".track-artist-input")?.value === "Ska-P feat. Invité" &&
                    document.getElementById("editor-dirty-indicator")?.style.display === "none"
                );

                // Simuler un fichier temporairement verrouillé par la pré-écoute Windows -> toast d'erreur explicite jamais silencieux
                simulateLockedFailure = true;
                toastsCaptured.length = 0;
                genreInp.value = "Punk Rock";
                genreInp.dispatchEvent(new Event("input", { bubbles: true }));
                saveBtn.click();
                await waitMs(120);

                const errorToastOnLock = toastsCaptured.some(
                    (t) => t.level === "danger" && t.msg.includes("verrouillé")
                );

                assert(
                    "Éditeur v8.0.2 — Conservation des tags après changement d'album dans le Sas & toast d'erreur explicite sur fichier verrouillé",
                    preservedAfterSwitch && errorToastOnLock,
                    `preserved=${preservedAfterSwitch}, switched=${switchedToSecond}, errToasts=${JSON.stringify(toastsCaptured)}`
                );
            } finally {
                window.fetch = origFetchTagTest;
                window.showToast = origShowToastTagTest;
                window.tempAlbumsList = origTempAlbumsList;
                tempAlbumsList = origTempAlbumsList;
                window.currentAlbumPath = origCurrentAlbumPath;
                currentAlbumPath = origCurrentAlbumPath;
                window.currentAlbumIndex = origCurrentAlbumIdx;
                currentAlbumIndex = origCurrentAlbumIdx;
                window.editorSourceMode = origEditorSourceMode;
                window.editorWorkMode = origEditorWorkMode;
                window.isCollectionEditorMode = origIsColMode;
                isCollectionEditorMode = origIsColMode;
                window.editorDirtyState = origDirtyState;
                editorDirtyState = origDirtyState;
                window.editorDraftsByAlbum = origDrafts;
                editorDraftsByAlbum = origDrafts;
                try {
                    localStorage.removeItem("ytm_editor_draft_C:\\MockTemp\\Ska P - Old Eurosis");
                    localStorage.removeItem("ytm_editor_draft_C:\\MockTemp\\Ska-P - Eurosis");
                    localStorage.removeItem("ytm_editor_draft_C:\\MockTemp\\Ska-P - Planeta Eskoria");
                } catch (_) {}
                if (typeof window.closeWorkshopDrawer === "function") window.closeWorkshopDrawer();
                await waitMs(80);
            }
        }
