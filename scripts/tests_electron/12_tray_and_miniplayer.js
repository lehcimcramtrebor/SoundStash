
        // 42. v8.0 Lot 4 — System Tray Windows, Boutons Barre des Tâches & Mini-Lecteur Flottant
        {
            const api = window.electronAPI;
            const bridge = window.MiniPlayerBridge;
            const ap = window.AudioPlayer;
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

            // 42.1 Présence des API IPC dans preload.js & du pont MiniPlayerBridge
            const preloadApiOk = Boolean(
                api &&
                typeof api.updatePlaybackState === "function" &&
                typeof api.toggleMiniPlayer === "function" &&
                typeof api.closeMiniPlayer === "function" &&
                typeof api.showMainWindow === "function" &&
                typeof api.setTraySettings === "function" &&
                typeof api.onPlaybackCommand === "function" &&
                typeof api.sendMiniCommand === "function" &&
                typeof api.onMiniStateUpdate === "function"
            );
            const unsubTest = preloadApiOk ? api.onPlaybackCommand(() => {}) : null;
            const unsubIsFn = typeof unsubTest === "function";
            if (unsubIsFn) unsubTest();

            assert(
                "Tray & Mini-Lecteur — Pont IPC preload.js complet (avec désabonnement) & MiniPlayerBridge présent",
                preloadApiOk && unsubIsFn && Boolean(bridge && typeof bridge.handleCommand === "function"),
                JSON.stringify({ preloadApiOk, unsubIsFn, hasBridge: Boolean(bridge) })
            );

            // 42.2 Persistance backend du réglage minimize_to_tray (défaut false, round-trip POST/GET /api/config)
            const cfgBefore = await fetch("/api/config").then(r => r.json());
            const defaultIsFalse = cfgBefore && cfgBefore.minimize_to_tray === false;
            const postOn = await fetch("/api/config", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ minimize_to_tray: true })
            });
            const cfgAfterOn = await fetch("/api/config").then(r => r.json());
            // Restaurer à false pour ne jamais impacter la fermeture des tests
            await fetch("/api/config", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ minimize_to_tray: false })
            });
            const cfgRestored = await fetch("/api/config").then(r => r.json());

            assert(
                "System Tray — Persistance config minimize_to_tray (défaut false + round-trip API)",
                defaultIsFalse && postOn.ok && cfgAfterOn.minimize_to_tray === true && cfgRestored.minimize_to_tray === false,
                JSON.stringify({ before: cfgBefore?.minimize_to_tray, afterOn: cfgAfterOn?.minimize_to_tray, restored: cfgRestored?.minimize_to_tray })
            );

            // 42.3 Génération bitmaps RGBA 24x24 pour setThumbarButtons (sans erreur, 4 icônes valides)
            const tbCheck = window.__TEST_THUMBAR_CHECK__;
            assert(
                "Barre des tâches Windows — Bitmaps RGBA 24x24 générés sans erreur (play/pause/prev/next)",
                Boolean(tbCheck && tbCheck.ok),
                JSON.stringify(tbCheck)
            );

            // 42.4 Routage des commandes play-pause/next/prev/seek-percent + respect strict de PartyLock
            const origToggle = ap.togglePlayPause;
            const origNext = ap.playNext;
            const origPrev = ap.playPrev;
            const origParty = window.isPartyLockActive;
            const origRadio = ap.isRadioPlaying;
            const calls = [];
            try {
                ap.isRadioPlaying = false;
                ap.togglePlayPause = () => calls.push("play-pause");
                ap.playNext = () => calls.push("next");
                ap.playPrev = () => calls.push("prev");

                window.isPartyLockActive = false;
                const r1 = bridge.handleCommand("play-pause");
                const r2 = bridge.handleCommand("next");
                const r3 = bridge.handleCommand("prev");

                // Sous PartyLock actif, aucune commande ne doit passer
                window.isPartyLockActive = true;
                const blockedPlay = bridge.handleCommand("play-pause");
                const blockedNext = bridge.handleCommand("next");

                assert(
                    "MiniPlayerBridge — Routage play-pause/next/prev & protection PartyLock active",
                    r1 && r2 && r3 && calls.join(",") === "play-pause,next,prev" && blockedPlay === false && blockedNext === false,
                    JSON.stringify({ calls, r1, r2, r3, blockedPlay, blockedNext })
                );
            } finally {
                ap.togglePlayPause = origToggle;
                ap.playNext = origNext;
                ap.playPrev = origPrev;
                ap.isRadioPlaying = origRadio;
                window.isPartyLockActive = origParty;
            }

            // 42.5 Bouton Mini-lecteur, page mini_player.html accessible, SVG uniquement & 0 emoji UI
            const floatBtn = document.getElementById("mini-player-float-btn");
            const trayCheckbox = document.getElementById("cfg-minimize-to-tray-direct");
            const hasSvgFloatBtn = Boolean(floatBtn && floatBtn.querySelector("svg"));
            const miniHtmlRes = await fetch("/static/mini_player.html?v=8.1.1");
            const miniHtmlText = miniHtmlRes.ok ? await miniHtmlRes.text() : "";
            const miniHtmlClean = miniHtmlRes.ok && miniHtmlText.includes("mp-btn-play") && !emojiRe.test(miniHtmlText);

            assert(
                "Mini-Lecteur & UI — Bouton barre lecteur SVG, checkbox Tray, mini_player.html servi & 0 emoji",
                Boolean(floatBtn && trayCheckbox) && hasSvgFloatBtn && miniHtmlClean,
                JSON.stringify({ hasFloatBtn: Boolean(floatBtn), hasTrayCb: Boolean(trayCheckbox), hasSvgFloatBtn, miniHtmlStatus: miniHtmlRes.status, miniHtmlClean })
            );

            // 42.6 Parité stricte i18n FR/EN des clés miniPlayer.* & tray.* (0 emoji)
            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const trayMiniKeys = [
                "miniPlayer.toggleBtnTitle",
                "miniPlayer.restoreWindow",
                "miniPlayer.closeWindow",
                "miniPlayer.partyLockBlocked",
                "tray.minimizeToTrayDirect",
                "tray.minimizeToTrayDirectHint"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = trayMiniKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = trayMiniKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasEmoji = trayMiniKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n Tray & Mini-Lecteur — Parité complète FR/EN (6 clés) & 0 emoji",
                missingFr.length === 0 && missingEn.length === 0 && !hasEmoji,
                JSON.stringify({ missingFr, missingEn, hasEmoji })
            );

            // Vérification runtime : MiniPlayerBridge reflète la langue EN via window.I18n.currentLang
            if (window.I18n && window.MiniPlayerBridge && typeof window.MiniPlayerBridge.buildStateSnapshot === "function") {
                const prevLangMini = window.I18n.getPreference();
                await window.I18n.setLanguage("en", false);
                const snapEn = window.MiniPlayerBridge.buildStateSnapshot();
                await window.I18n.setLanguage(prevLangMini || "fr", false);
                assert(
                    "MiniPlayerBridge — Snapshot reflète dynamiquement la langue EN (I18n.currentLang)",
                    Boolean(snapEn && snapEn.lang === "en"),
                    JSON.stringify({ lang: snapEn && snapEn.lang })
                );
            }

            // 42.7 Garde anti-régression main.js : aucune référence orpheline vers les anciens symboles extraits au Lot 4
            const orphanCheck = window.__TEST_MAIN_ORPHAN_CHECK__ || {};
            assert(
                "main.js — Aucune référence orpheline (currentMediaState, THUMBAR_ICONS, etc.) après extraction Lot 4",
                Boolean(orphanCheck.parseOk && orphanCheck.ok && Array.isArray(orphanCheck.found) && orphanCheck.found.length === 0),
                JSON.stringify(orphanCheck)
            );

            // 42.8 Modale Quitter — Pas de double croix sur « Fermer l'application » & clic « Réduire près de l'horloge » appelle minimizeToTray(true) via IPC réel
            const quitTextEl = document.getElementById("close-confirm-quit-text");
            const quitIconEl = document.getElementById("close-confirm-quit-icon");
            const minBtnEl = document.getElementById("close-confirm-minimize-btn");
            const quitLabel = quitTextEl ? quitTextEl.textContent.trim() : "";
            const noDoubleCross = Boolean(quitTextEl && quitIconEl && quitLabel.length > 0 && !/[✕×✖]/.test(quitLabel));

            window.__TEST_MINIMIZE_IPC_PAYLOAD__ = null;
            if (minBtnEl) {
                minBtnEl.click();
                await new Promise(r => setTimeout(r, 120));
            }
            const minIpc = window.__TEST_MINIMIZE_IPC_PAYLOAD__;
            assert(
                "Modale Quitter — Bouton Fermer sans double croix (SVG seul) & bouton Réduire envoie IPC minimize-to-tray(skipNotice:true)",
                noDoubleCross && Boolean(minIpc && minIpc.skipNotice === true),
                JSON.stringify({ quitLabel, noDoubleCross, minIpc })
            );

            // 42.9 Bascule exclusive Fenêtre Principale <-> Mini-lecteur, réduction Tray & 0 régénération Win32 sur currentTime
            const beh = window.__TEST_TRAY_MINI_BEHAVIOR__ || {};
            let bridgeSkippedWhenClosed = false;
            if (bridge && window.electronAPI) {
                const origUpdate = window.electronAPI.updatePlaybackState;
                let ipcCount = 0;
                try {
                    window.electronAPI.updatePlaybackState = () => { ipcCount += 1; };
                    bridge._miniPlayerOpen = false;
                    bridge.pushState(true);
                    const baseCalls = ipcCount;
                    bridge._lastPushMs = 0;
                    const pushedWhileClosed = bridge.pushState(false);
                    bridgeSkippedWhenClosed = (!pushedWhileClosed && ipcCount === baseCalls);
                } finally {
                    window.electronAPI.updatePlaybackState = origUpdate;
                }
            }
            assert(
                "Tray & Mini-Lecteur — Bascule exclusive, réduction Tray, 0 regen Win32/IPC sur currentTime quand Mini fermé",
                Boolean(beh.ok) && bridgeSkippedWhenClosed,
                JSON.stringify({ beh, bridgeSkippedWhenClosed })
            );
        }
