
        // 45. v8.0 Lot 7 — Docteur de bibliothèque & Sauvegarde/Restauration de profil (.zip)
        {
            const ui = window.DoctorAndBackupUI;
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

            // 45.1 Présence des sections Docteur & Sauvegarde .zip dans Maintenance, SVG & 0 emoji
            const doctorCard = document.getElementById("card-library-doctor");
            const backupCard = document.getElementById("card-profile-backup");
            const bitrateSel = document.getElementById("doctor-bitrate-select");
            const deepCb = document.getElementById("doctor-deep-check");
            const scanBtn = document.getElementById("btn-doctor-scan");
            const quarantineBtn = document.getElementById("btn-doctor-quarantine");
            const exportBtn = document.getElementById("btn-backup-export");
            const restoreBtn = document.getElementById("btn-backup-restore");
            const preserveCb = document.getElementById("backup-preserve-library-path");
            const includeLufsCb = document.getElementById("backup-include-lufs");
            if (ui && typeof ui.init === "function") ui.init();
            const cardsText = `${doctorCard ? doctorCard.textContent : ""} ${backupCard ? backupCard.textContent : ""}`;

            assert(
                "Docteur & Backup v8 — Sections présentes dans Maintenance, SVG & 0 emoji",
                Boolean(
                    ui && doctorCard && backupCard && bitrateSel && deepCb &&
                    scanBtn && quarantineBtn && exportBtn && restoreBtn &&
                    preserveCb && includeLufsCb &&
                    doctorCard.querySelector("svg") && backupCard.querySelector("svg") &&
                    !emojiRe.test(cardsText)
                ),
                JSON.stringify({
                    hasUi: Boolean(ui),
                    hasCards: Boolean(doctorCard && backupCard),
                    hasEmoji: emojiRe.test(cardsText)
                })
            );

            // 45.2 preserve_library_path coché par défaut & include_loudness_cache décoché par défaut
            assert(
                "Backup profil .zip — preserve_library_path coché par défaut & include_lufs décoché",
                Boolean(preserveCb && preserveCb.checked === true && includeLufsCb && includeLufsCb.checked === false),
                JSON.stringify({
                    preserveChecked: preserveCb ? preserveCb.checked : null,
                    includeLufsChecked: includeLufsCb ? includeLufsCb.checked : null
                })
            );

            // 45.3 Rendu d'un rapport Docteur simulé, sélection quarantaine & activation du bouton
            ui.renderDoctorReport({
                exact_duplicates: [{
                    group_id: "exact_abc",
                    hash: "a".repeat(64),
                    file_size: 4096000,
                    count: 2,
                    wasted_bytes: 4096000,
                    recommended_keep_path: "C:\\Music\\A\\01.mp3",
                    tracks: [
                        { path: "C:\\Music\\A\\01.mp3", title: "Track One", artist: "Artist", album: "Alb", ext: ".mp3", bitrate_kbps: 320, file_size: 4096000, recommended_keep: true },
                        { path: "C:\\Music\\B\\01_copy.mp3", title: "Track One", artist: "Artist", album: "Alb Copy", ext: ".mp3", bitrate_kbps: 320, file_size: 4096000, recommended_keep: false }
                    ]
                }],
                probable_duplicates: [],
                low_bitrate: [{
                    path: "C:\\Music\\Low\\02.mp3",
                    title: "Low Song",
                    artist: "Artist",
                    album: "Demo",
                    ext: ".mp3",
                    bitrate_kbps: 96,
                    threshold_kbps: 128,
                    file_size: 1024000
                }],
                corrupted: [{
                    path: "C:\\Music\\Bad\\03.mp3",
                    title: "Broken Song",
                    artist: "Artist",
                    album: "Bad",
                    ext: ".mp3",
                    file_size: 0,
                    reason: "empty_file"
                }],
                summary: { total_tracks_scanned: 10, reclaimable_bytes: 4096000 }
            });

            const cExact = document.getElementById("doctor-count-exact");
            const cLow = document.getElementById("doctor-count-low-bitrate");
            const cCorr = document.getElementById("doctor-count-corrupted");
            const resultsEl = document.getElementById("doctor-results-container");
            const firstCb = resultsEl ? resultsEl.querySelector('.doctor-track-cb[data-track-path="C:\\\\Music\\\\B\\\\01_copy.mp3"]') || resultsEl.querySelector(".doctor-track-cb") : null;
            const initiallyDisabled = Boolean(quarantineBtn && quarantineBtn.disabled === true);
            if (firstCb) {
                firstCb.checked = true;
                firstCb.dispatchEvent(new Event("change", { bubbles: true }));
            }
            const selectedAfter = ui.getSelectedPaths();
            const enabledAfter = Boolean(quarantineBtn && quarantineBtn.disabled === false);
            const renderedNoEmoji = !emojiRe.test(resultsEl ? resultsEl.textContent : "");
            ui.renderDoctorReport(null);

            assert(
                "Docteur de bibliothèque — Rendu rapport, compteurs, sélection quarantaine & 0 emoji",
                Boolean(
                    cExact && cExact.textContent === "1" &&
                    cLow && cLow.textContent === "1" &&
                    cCorr && cCorr.textContent === "1" &&
                    initiallyDisabled &&
                    selectedAfter.length === 1 &&
                    enabledAfter &&
                    renderedNoEmoji
                ),
                JSON.stringify({
                    exact: cExact ? cExact.textContent : null,
                    low: cLow ? cLow.textContent : null,
                    corr: cCorr ? cCorr.textContent : null,
                    initiallyDisabled,
                    selectedAfter,
                    enabledAfter
                })
            );

            // 45.4 Endpoint POST /api/doctor/scan accessible et structure JSON valide
            const scanRes = await fetch("/api/doctor/scan", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ low_bitrate_kbps: 128, deep_check: false })
            });
            const scanJson = scanRes.ok ? await scanRes.json() : null;
            assert(
                "Docteur API — POST /api/doctor/scan répond 200 avec structure complète",
                Boolean(
                    scanRes.ok && scanJson &&
                    Array.isArray(scanJson.exact_duplicates) &&
                    Array.isArray(scanJson.probable_duplicates) &&
                    Array.isArray(scanJson.low_bitrate) &&
                    Array.isArray(scanJson.corrupted) &&
                    scanJson.summary && typeof scanJson.summary.total_tracks_scanned === "number"
                ),
                JSON.stringify({ status: scanRes.status })
            );

            // 45.5 Parité stricte i18n FR/EN des clés doctor.* & backup.* (0 emoji)
            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const expectedKeys = [
                "doctor.cardTitle",
                "doctor.cardHint",
                "doctor.scanBtn",
                "doctor.bitrateThresholdLabel",
                "doctor.deepCheckLabel",
                "doctor.catExact",
                "doctor.catProbable",
                "doctor.catLowBitrate",
                "doctor.catCorrupted",
                "doctor.keepRecommended",
                "doctor.reclaimable",
                "doctor.selectedCount",
                "doctor.quarantineBtn",
                "doctor.scanning",
                "doctor.allClean",
                "doctor.scanError",
                "doctor.quarantineConfirmTitle",
                "doctor.quarantineConfirmMsg",
                "doctor.quarantineSuccess",
                "doctor.actionError",
                "backup.cardTitle",
                "backup.cardHint",
                "backup.includeLufsLabel",
                "backup.exportBtn",
                "backup.preserveLibraryPathLabel",
                "backup.restoreBtn",
                "backup.exporting",
                "backup.exportSuccess",
                "backup.exportToast",
                "backup.exportError",
                "backup.inspecting",
                "backup.restoreConfirmTitle",
                "backup.restoreConfirmMsg",
                "backup.restoreConfirmBtn",
                "backup.restoreCancelled",
                "backup.restoreSuccess",
                "backup.restoreToast",
                "backup.restoreError"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = expectedKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = expectedKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasEmoji = expectedKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n Docteur & Backup — Parité complète FR/EN (38 clés) & 0 emoji",
                missingFr.length === 0 && missingEn.length === 0 && !hasEmoji,
                JSON.stringify({ missingFr, missingEn, hasEmoji })
            );

            // Vérification runtime : traduction anglaise effective du bouton Docteur via window.I18n.tk
            if (window.I18n && typeof window.I18n.setLanguage === "function") {
                const prevLangDoc = window.I18n.getPreference();
                await window.I18n.setLanguage("en", false);
                const enScanText = (window.I18n.tk("doctor.scanBtn") || "").trim();
                await window.I18n.setLanguage(prevLangDoc || "fr", false);
                assert(
                    "Docteur & Backup — Traduction runtime EN effective via I18n.tk",
                    Boolean(enScanText && enScanText !== "doctor.scanBtn" && enScanText === (enDict["doctor.scanBtn"] || "").trim()),
                    JSON.stringify({ enScanText, expected: enDict["doctor.scanBtn"] })
                );
            }
        }
