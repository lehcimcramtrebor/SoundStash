
        // 46. Refonte Paramètres v8.0 — Barre latérale 6 rubriques, alias rétrocompatibles, dédoublonnage Systray & verrouillage strict du scroll arrière-plan
        {
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
            const settingsModal = document.getElementById("settings-modal");
            const settingsBackdrop = document.getElementById("settings-modal-backdrop");
            const navEl = document.getElementById("settings-subtabs-nav");
            const bodyEl = document.getElementById("settings-modal-body");

            // 46.1 Présence des 7 rubriques SVG (dont Paroles), 0 emoji dans toute la modale, i18n FR/EN & mapping d'alias rétrocompatible
            const expectedTabs = [
                "subtab-libraries",
                "subtab-audio",
                "subtab-lyrics",
                "subtab-downloads",
                "subtab-remote",
                "subtab-appearance",
                "subtab-maintenance"
            ];
            const navBtns = navEl ? Array.from(navEl.querySelectorAll(".settings-subtab-btn")) : [];
            const renderedTabs = navBtns.map(b => b.getAttribute("data-subtab"));
            const allPanesExist = expectedTabs.every(id => Boolean(document.getElementById(`pane-${id}`)));
            if (typeof window.hydrateUiIcons === "function" && settingsModal) {
                window.hydrateUiIcons(settingsModal);
            }
            const allBtnsHaveSvg = navBtns.length === 7 && navBtns.every(b => Boolean(b.querySelector("svg")));
            const modalHasZeroEmoji = Boolean(settingsModal && !emojiRe.test(settingsModal.textContent || ""));

            // Vérification des alias historiques & reset scrollTop au changement de rubrique
            const aliasChecks = [
                ["music", "subtab-libraries"],
                ["subtab-music", "subtab-libraries"],
                ["video", "subtab-libraries"],
                ["subtab-video", "subtab-libraries"],
                ["audio", "subtab-audio"],
                ["lyrics", "subtab-lyrics"],
                ["subtab-lyrics", "subtab-lyrics"],
                ["downloads", "subtab-downloads"],
                ["youtube", "subtab-downloads"],
                ["cookies", "subtab-downloads"],
                ["remote", "subtab-remote"],
                ["subtab-remote", "subtab-remote"],
                ["system", "subtab-appearance"],
                ["subtab-system", "subtab-appearance"],
                ["appearance", "subtab-appearance"],
                ["maintenance", "subtab-maintenance"],
                ["subtab-maintenance", "subtab-maintenance"],
                ["unknown-legacy-tab", "subtab-libraries"]
            ];
            const aliasesOk = typeof window.switchSettingsSubtab === "function" &&
                typeof window.switchSettingsTab === "function" &&
                aliasChecks.every(([input, expected]) => {
                    const resolved = window.switchSettingsSubtab(input);
                    const pane = document.getElementById(`pane-${expected}`);
                    const btn = navEl ? navEl.querySelector(`.settings-subtab-btn[data-subtab="${expected}"]`) : null;
                    return resolved === expected &&
                        Boolean(pane && pane.classList.contains("active")) &&
                        Boolean(btn && btn.classList.contains("active"));
                });

            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const settingsI18nKeys = [
                "settings.modal.title",
                "settings.modal.subtitle",
                "settings.tabs.libraries",
                "settings.tabs.audio",
                "settings.tabs.lyrics",
                "settings.tabs.downloads",
                "settings.tabs.remote",
                "settings.tabs.appearance",
                "settings.tabs.maintenance"
            ];
            const missingFr = settingsI18nKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = settingsI18nKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const i18nEmoji = settingsI18nKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "Paramètres v8 — 6 rubriques barre latérale SVG, alias rétrocompatibles (music/video/system/remote/maintenance), parité FR/EN & 0 emoji",
                JSON.stringify(renderedTabs) === JSON.stringify(expectedTabs) &&
                    allPanesExist &&
                    allBtnsHaveSvg &&
                    modalHasZeroEmoji &&
                    aliasesOk &&
                    missingFr.length === 0 &&
                    missingEn.length === 0 &&
                    !i18nEmoji,
                JSON.stringify({ renderedTabs, allPanesExist, allBtnsHaveSvg, modalHasZeroEmoji, aliasesOk, missingFr, missingEn, i18nEmoji })
            );

            // 46.2 Suppression du doublon Systray (#cfg-minimize-to-tray retiré, #cfg-minimize-to-tray-direct unique dans Apparence)
            const legacyDupTray = document.getElementById("cfg-minimize-to-tray");
            const activeTrayCb = document.getElementById("cfg-minimize-to-tray-direct");
            const appearancePane = document.getElementById("pane-subtab-appearance");
            const trayInAppearance = Boolean(appearancePane && activeTrayCb && appearancePane.contains(activeTrayCb));

            assert(
                "Paramètres v8 — Doublon Systray éliminé (1 seule case active #cfg-minimize-to-tray-direct dans Apparence)",
                legacyDupTray === null && Boolean(activeTrayCb) && trayInAppearance,
                JSON.stringify({ hasLegacyDup: Boolean(legacyDupTray), hasActiveTrayCb: Boolean(activeTrayCb), trayInAppearance })
            );

            // 46.3 Verrouillage strict du scroll arrière-plan (classe settings-modal-open + blocage WheelEvent hors zone / en butée + nettoyage fermeture)
            const activePlayerPane = document.querySelector("#player-content-card .player-view-pane:not([style*='display: none'])") || document.getElementById("player-content-card") || document.body;
            const spacer = document.createElement("div");
            spacer.id = "__test_bg_scroll_spacer__";
            spacer.style.cssText = "height: 2600px; width: 1px; pointer-events: none;";
            activePlayerPane.appendChild(spacer);

            let scrollLockReport = {};
            try {
                if (typeof window.setAppScrollY === "function") window.setAppScrollY(72);
                else window.scrollTo(0, 72);
                const initialBgScroll = Math.round(typeof window.getAppScrollY === "function" ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0));

                window.openSettingsModal("libraries");
                await new Promise(r => setTimeout(r, 40));

                const scrollRootEl = document.getElementById("app-scroll-root");
                const scrollRootLocked = !scrollRootEl || getComputedStyle(scrollRootEl).overflowY === "hidden";
                const hasLockClassOpen = document.documentElement.classList.contains("settings-modal-open") &&
                    document.body.classList.contains("settings-modal-open") &&
                    scrollRootLocked;

                const headerEl = settingsModal ? settingsModal.querySelector(".settings-modal-header") : null;
                const footerEl = settingsModal ? settingsModal.querySelector(".settings-modal-footer") : null;

                const dispatchWheel = (el, deltaY) => {
                    if (!el) return false;
                    const ev = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
                    el.dispatchEvent(ev);
                    return ev.defaultPrevented;
                };

                const blockedOnBackdrop = dispatchWheel(settingsBackdrop, 140);
                const blockedOnHeader = dispatchWheel(headerEl, 140);
                const blockedOnFooter = dispatchWheel(footerEl, 140);
                const sidebarOverflows = navEl ? (navEl.scrollHeight > navEl.clientHeight + 1) : false;
                if (navEl) navEl.scrollTop = 0;
                const blockedOnSidebarTopOrStatic = dispatchWheel(navEl, sidebarOverflows ? -140 : 140);

                // Dans le panneau droit scrollable : bloqué en butée haute (-140), autorisé vers le bas si contenu déborde, bloqué en butée basse (+140)
                let blockedAtBodyTop = false;
                let allowedInsideBody = true;
                let blockedAtBodyBottom = false;
                if (bodyEl) {
                    bodyEl.scrollTop = 0;
                    blockedAtBodyTop = dispatchWheel(bodyEl, -140);
                    if (bodyEl.scrollHeight > bodyEl.clientHeight + 10) {
                        allowedInsideBody = !dispatchWheel(bodyEl, 120);
                        bodyEl.scrollTop = bodyEl.scrollHeight;
                        blockedAtBodyBottom = dispatchWheel(bodyEl, 140);
                        bodyEl.scrollTop = 0;
                    } else {
                        blockedAtBodyBottom = dispatchWheel(bodyEl, 140);
                    }
                }

                const bgScrollWhileOpen = Math.round(typeof window.getAppScrollY === "function" ? window.getAppScrollY() : (window.scrollY || document.documentElement.scrollTop || 0));
                const bgUnchanged = bgScrollWhileOpen === initialBgScroll;

                window.closeSettingsModal();
                await new Promise(r => setTimeout(r, 230));

                const lockCleanedAfterClose = !document.documentElement.classList.contains("settings-modal-open") &&
                    !document.body.classList.contains("settings-modal-open") &&
                    !dispatchWheel(document.body, 120);

                scrollLockReport = {
                    initialBgScroll,
                    bgScrollWhileOpen,
                    bgUnchanged,
                    hasLockClassOpen,
                    blockedOnBackdrop,
                    blockedOnHeader,
                    blockedOnFooter,
                    blockedOnSidebarTopOrStatic,
                    blockedAtBodyTop,
                    allowedInsideBody,
                    blockedAtBodyBottom,
                    lockCleanedAfterClose
                };
            } finally {
                window.closeSettingsModal();
                spacer.remove();
                if (typeof window.setAppScrollY === "function") window.setAppScrollY(0);
                else window.scrollTo(0, 0);
            }

            assert(
                "Paramètres v8 — Verrouillage strict du scroll arrière-plan (backdrop, en-tête, barre latérale, butées & nettoyage fermeture)",
                Boolean(
                    scrollLockReport.hasLockClassOpen &&
                    scrollLockReport.blockedOnBackdrop &&
                    scrollLockReport.blockedOnHeader &&
                    scrollLockReport.blockedOnFooter &&
                    scrollLockReport.blockedOnSidebarTopOrStatic &&
                    scrollLockReport.blockedAtBodyTop &&
                    scrollLockReport.allowedInsideBody &&
                    scrollLockReport.blockedAtBodyBottom &&
                    scrollLockReport.bgUnchanged &&
                    scrollLockReport.lockCleanedAfterClose
                ),
                JSON.stringify(scrollLockReport)
            );
        }
