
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
        }
