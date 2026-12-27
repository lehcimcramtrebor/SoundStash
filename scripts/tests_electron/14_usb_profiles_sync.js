
        // 44. v8.0 Lot 6 — Export USB v2 (Profils nommés SQLite & Prévisualisation Diff)
        {
            const ui = window.UsbProfilesUI;
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

            // 44.1 Présence du bloc Profils USB, contrôles SVG, delete_orphans décoché par défaut & 0 emoji
            const cardEl = document.getElementById("usb-profiles-section-card");
            const selEl = document.getElementById("usb-profile-select");
            const saveBtn = document.getElementById("usb-profile-save-btn");
            const diffBtn = document.getElementById("usb-profile-diff-btn");
            const syncBtn = document.getElementById("usb-profile-sync-btn");
            const delBtn = document.getElementById("usb-profile-delete-btn");
            const orphansCb = document.getElementById("usb-profile-delete-orphans");
            const cardText = cardEl ? cardEl.textContent : "";

            assert(
                "Profils USB v2 — Bloc présent dans Export USB, delete_orphans décoché par défaut, SVG & 0 emoji",
                Boolean(ui && cardEl && selEl && saveBtn && diffBtn && syncBtn && delBtn && orphansCb) &&
                    orphansCb.checked === false &&
                    Boolean(cardEl.querySelector("svg")) &&
                    !emojiRe.test(cardText),
                JSON.stringify({
                    hasUi: Boolean(ui),
                    hasControls: Boolean(selEl && saveBtn && diffBtn && syncBtn && orphansCb),
                    orphansChecked: orphansCb ? orphansCb.checked : null,
                    hasEmoji: emojiRe.test(cardText)
                })
            );

            // 44.2 CRUD API Profils USB (/api/export/profiles : POST, GET, POST diff, DELETE)
            let createdId = "";
            let crudOk = false;
            try {
                const createRes = await fetch("/api/export/profiles", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        name: "Test Profile Autoradio",
                        config: {
                            profile: "autoradio",
                            target_path: "",
                            delete_orphans: false,
                            items: []
                        }
                    })
                });
                const createJson = createRes.ok ? await createRes.json() : null;
                createdId = createJson && createJson.profile ? createJson.profile.id : "";

                const listRes = await fetch("/api/export/profiles");
                const listJson = listRes.ok ? await listRes.json() : null;
                const foundInList = Boolean(listJson && Array.isArray(listJson.profiles) && listJson.profiles.some(p => p.id === createdId));

                const diffRes = await fetch(`/api/export/profiles/${encodeURIComponent(createdId)}/diff`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({})
                });
                const diffJson = diffRes.ok ? await diffRes.json() : null;
                const diffOk = Boolean(diffJson && diffJson.counts && typeof diffJson.counts.to_add === "number");

                crudOk = Boolean(createdId && foundInList && diffOk);
            } finally {
                if (createdId) {
                    await fetch(`/api/export/profiles/${encodeURIComponent(createdId)}`, { method: "DELETE" }).catch(() => {});
                }
            }
            assert(
                "Profils USB v2 — CRUD API SQLite (POST / GET / diff / DELETE) opérationnel",
                crudOk,
                JSON.stringify({ createdId, crudOk })
            );

            // 44.3 Rendu de l'encart prévisualisation Diff (+ / ~ / = / -) & avertissement cible débranchée
            const diffBox = document.getElementById("usb-diff-preview-box");
            const badgesEl = document.getElementById("usb-diff-badges");
            const warnEl = document.getElementById("usb-diff-warning");
            ui.renderDiffSummary({
                target_path: "Z:\\DisconnectedDrive",
                target_exists: false,
                enough_space: true,
                estimated_write_bytes: 12 * 1024 * 1024,
                estimated_freed_bytes: 4 * 1024 * 1024,
                free_space_bytes: 0,
                counts: { to_add: 3, to_update: 1, unchanged: 10, to_delete: 2, total_expected: 14 }
            });
            const diffText = badgesEl ? badgesEl.textContent : "";
            const renderedOk = Boolean(
                diffBox && diffBox.style.display !== "none" &&
                diffText.includes("+3") &&
                diffText.includes("~1") &&
                diffText.includes("=10") &&
                diffText.includes("-2") &&
                warnEl && warnEl.style.display !== "none" &&
                !emojiRe.test(diffBox.textContent || "")
            );
            ui.renderDiffSummary(null);

            assert(
                "Profils USB v2 — Rendu prévisualisation Diff (+3 / ~1 / =10 / -2), alerte cible & 0 emoji",
                renderedOk,
                JSON.stringify({ diffText, warnVisible: warnEl ? warnEl.style.display : null })
            );

            // 44.4 Parité stricte i18n FR/EN des clés usbProfiles.* (0 emoji)
            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const usbProfKeys = [
                "usbProfiles.barTitle",
                "usbProfiles.selectPlaceholder",
                "usbProfiles.saveBtn",
                "usbProfiles.diffBtn",
                "usbProfiles.syncBtn",
                "usbProfiles.deleteBtn",
                "usbProfiles.deleteOrphansLabel",
                "usbProfiles.launchSyncBtn",
                "usbProfiles.neverSynced",
                "usbProfiles.lastSyncLabel",
                "usbProfiles.diffAdd",
                "usbProfiles.diffUpdate",
                "usbProfiles.diffUnchanged",
                "usbProfiles.diffDelete",
                "usbProfiles.diffStorage",
                "usbProfiles.diffFreed",
                "usbProfiles.warnNoTarget",
                "usbProfiles.warnTargetOffline",
                "usbProfiles.warnNotEnoughSpace",
                "usbProfiles.warnManifestCorrupt",
                "usbProfiles.promptSaveTitle",
                "usbProfiles.promptSaveMsg",
                "usbProfiles.savedToast",
                "usbProfiles.deleteConfirmTitle",
                "usbProfiles.deleteConfirmMsg",
                "usbProfiles.deletedToast",
                "usbProfiles.upToDateToast",
                "usbProfiles.syncStartedToast"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = usbProfKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = usbProfKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasEmoji = usbProfKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n Profils USB v2 — Parité complète FR/EN (28 clés) & 0 emoji",
                missingFr.length === 0 && missingEn.length === 0 && !hasEmoji,
                JSON.stringify({ missingFr, missingEn, hasEmoji })
            );

            // 44.5 Sélecteur de mode d'export par playlist (Artiste / Album vs Dossier Playlist, SVG, 0 emoji)
            const exp = window.Exporter;
            const prevCart = exp && typeof exp.getCart === "function" ? exp.getCart() : [];
            let plSelectorOk = false;
            try {
                if (exp) {
                    exp.clearExportCart();
                    exp.addToExportCart({
                        type: "playlist",
                        id: "pl_ui_test_1",
                        playlist_id: "pl_ui_test_1",
                        path: "playlist:pl_ui_test_1",
                        title: "Soirée Test UI",
                        tracks_count: 5,
                        audio_count: 5,
                        video_count: 0
                    }, { silent: true });

                    const cartList = document.getElementById("export-cart-items-list");
                    const toggleEl = cartList ? cartList.querySelector('.export-pl-mode-toggle[data-playlist-id="pl_ui_test_1"]') : null;
                    const btnAA = toggleEl ? toggleEl.querySelector('.export-pl-mode-btn[data-pl-mode="artist_album"]') : null;
                    const btnPF = toggleEl ? toggleEl.querySelector('.export-pl-mode-btn[data-pl-mode="playlist_folder"]') : null;
                    const toggleText = toggleEl ? toggleEl.textContent : "";

                    const defaultMode = exp.getPlaylistExportMode("pl_ui_test_1");
                    if (btnAA) btnAA.click();
                    const afterClickAA = exp.getPlaylistExportMode("pl_ui_test_1");
                    const inSettings = exp.getSettings().playlist_export_modes || {};

                    // Vérifie la restauration via applySavedProfileConfig (avec puis sans playlist_export_modes legacy)
                    exp.applySavedProfileConfig({
                        profile: "original",
                        items: exp.getCart(),
                        playlist_export_modes: { pl_ui_test_1: "playlist_folder" }
                    }, "Test Mode Restore");
                    const afterRestorePF = exp.getPlaylistExportMode("pl_ui_test_1");

                    exp.applySavedProfileConfig({
                        profile: "original",
                        items: exp.getCart()
                    }, "Legacy Profile Without Modes");
                    const afterLegacy = exp.getPlaylistExportMode("pl_ui_test_1");

                    plSelectorOk = Boolean(
                        toggleEl && btnAA && btnPF &&
                        toggleEl.querySelectorAll("svg").length >= 2 &&
                        !emojiRe.test(toggleText) &&
                        defaultMode === "playlist_folder" &&
                        afterClickAA === "artist_album" &&
                        inSettings["pl_ui_test_1"] === "artist_album" &&
                        afterRestorePF === "playlist_folder" &&
                        afterLegacy === "playlist_folder"
                    );
                }
            } finally {
                if (exp) {
                    exp.clearExportCart();
                    if (prevCart.length > 0) exp.addToExportCart(prevCart, { silent: true });
                }
            }
            assert(
                "Export USB v2 — Sélecteur par playlist (Artiste/Album vs Dossier Playlist), persistance profil & 0 emoji",
                plSelectorOk,
                JSON.stringify({ plSelectorOk })
            );

            // 44.6 Bouton « Ouvrir le dossier » de la modale de fin d'export USB -> passe par le vrai bridge IPC open-folder avec chemin normalisé non vide
            const resultModal = document.getElementById("export-result-modal-backdrop");
            const openFolderBtn = document.getElementById("export-result-open-folder-btn");
            let openFolderRes = null;
            let openFolderTestOk = false;
            try {
                if (exp && resultModal && openFolderBtn) {
                    exp.showExportSuccessModal({
                        destination_dir: "D:/FakeUsb/SoundStash_Export",
                        audio_exported_count: 3,
                        video_exported_count: 0,
                        skipped_count: 0,
                        removed_obsolete_count: 0,
                        errors_count: 0,
                        elapsed_sec: 1.2
                    });

                    openFolderBtn.click();
                    await new Promise(r => setTimeout(r, 80));

                    openFolderRes = typeof exp.getLastOpenFolderResult === "function" ? exp.getLastOpenFolderResult() : null;
                    const expectedPath = "D:\\FakeUsb\\SoundStash_Export";
                    openFolderTestOk = Boolean(
                        openFolderRes &&
                        openFolderRes.ok === true &&
                        openFolderRes.via === "electronAPI.openFolder" &&
                        openFolderRes.invokedPath === expectedPath &&
                        openFolderRes.path === expectedPath &&
                        resultModal.dataset.exportDir === expectedPath
                    );
                }
            } finally {
                if (resultModal) {
                    resultModal.classList.remove("active");
                    resultModal.style.display = "none";
                }
            }
            assert(
                "Export USB v2 — Clic sur « Ouvrir le dossier » déclenche IPC open-folder avec le chemin exact normalisé",
                openFolderTestOk,
                JSON.stringify({ openFolderRes, openFolderTestOk })
            );

            // 44.7 Parité stricte FR/EN des nouvelles clés mode playlist & openFolder (0 emoji)
            const newModeKeys = [
                "exportPlaylist.modeArtistAlbum",
                "exportPlaylist.modePlaylistFolder",
                "exportPlaylist.modeArtistAlbumTip",
                "exportPlaylist.modePlaylistFolderTip",
                "exportPlaylist.modeHint",
                "usbExport.openFolderMissing"
            ];
            const missingModeFr = newModeKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingModeEn = newModeKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasModeEmoji = newModeKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));
            assert(
                "i18n Export USB v2 — Parité FR/EN des clés mode playlist & dossier (6 clés) & 0 emoji",
                missingModeFr.length === 0 && missingModeEn.length === 0 && !hasModeEmoji,
                JSON.stringify({ missingModeFr, missingModeEn, hasModeEmoji })
            );
        }
