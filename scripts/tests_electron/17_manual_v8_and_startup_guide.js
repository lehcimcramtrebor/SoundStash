
        // 47. Manuel Utilisateur v8.0 & Modale de Découverte au Démarrage (6 cartes SVG, persistance show_startup_guide & scroll lock)
        {
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
            const startupBackdrop = document.getElementById("startup-guide-backdrop");
            const startupModal = document.getElementById("startup-guide-modal");
            const startupCheckbox = document.getElementById("startup-guide-open-checkbox");
            const startupPrevBtn = document.getElementById("startup-guide-prev-btn");
            const startupNextBtn = document.getElementById("startup-guide-next-btn");
            const startupNextLabel = document.getElementById("startup-guide-next-label");
            const startupCounter = document.getElementById("startup-guide-counter");
            const startupManualBtn = document.getElementById("startup-guide-open-manual-btn");
            const settingsReopenBtn = document.getElementById("btn-settings-open-startup-guide");
            const userGuideBackdrop = document.getElementById("user-guide-modal-backdrop");
            const userGuideModal = document.getElementById("user-guide-modal");
            const userGuideContent = document.getElementById("user-guide-content");

            // Nettoyer un éventuel assistant d'accueil ouvert en arrière-plan du sandbox
            if (typeof window.closeWelcomeWizard === "function") window.closeWelcomeWizard();
            const wizBackdrop = document.getElementById("welcome-wizard-backdrop");
            if (wizBackdrop) {
                wizBackdrop.classList.remove("active");
                wizBackdrop.style.display = "none";
            }
            if (typeof window.closeSettingsModal === "function") window.closeSettingsModal();
            if (typeof window.closeUserGuideModal === "function") window.closeUserGuideModal();
            if (typeof window.closeStartupGuideModal === "function") window.closeStartupGuideModal();
            await new Promise(r => setTimeout(r, 230));

            const origHideWizard = localStorage.getItem("ytm_hide_welcome_wizard");
            try {
                // 47.1 Priorité anti-collision (Dossier non configuré -> Assistant dossiers prioritaire) & Auto-ouverture quand configuré
                localStorage.removeItem("ytm_hide_welcome_wizard");
                const blockedByWizard = window.maybeAutoOpenStartupGuide({ library_dir: "", show_startup_guide: true });
                const notOpenedOnCollision = blockedByWizard.opened === false &&
                    blockedByWizard.reason === "welcome_wizard_priority" &&
                    !startupBackdrop.classList.contains("active");

                const autoOpened = window.maybeAutoOpenStartupGuide({ library_dir: "D:\\MockMusic", show_startup_guide: true });
                await new Promise(r => setTimeout(r, 40));
                const openedProperly = autoOpened.opened === true &&
                    autoOpened.reason === "auto_startup" &&
                    startupBackdrop.classList.contains("active") &&
                    startupCheckbox && startupCheckbox.checked === true &&
                    (startupCounter?.textContent || "").trim() === "1 / 7";

                assert(
                    "Guide de découverte v8 — Anti-collision Assistant Dossiers & ouverture automatique quand show_startup_guide === true",
                    notOpenedOnCollision && openedProperly,
                    JSON.stringify({ blockedByWizard, autoOpened, active: startupBackdrop?.classList.contains("active"), counter: startupCounter?.textContent })
                );

                // 47.2 Carrousel interactif 7 cartes (dont Rip CD & FLAC HD, clics, indicateurs, flèches clavier, bouton final « C'est parti ! », SVG & 0 emoji)
                const slides = Array.from(document.querySelectorAll("#startup-guide-slides .startup-guide-slide"));
                const stepBtns = Array.from(document.querySelectorAll("#startup-guide-steps .startup-guide-step-btn"));
                const allSlidesHaveRichSvg = slides.length === 7 && stepBtns.length === 7 && slides.every(sl => {
                    const svg = sl.querySelector("svg.startup-guide-svg");
                    const pathsCount = svg ? svg.querySelectorAll("path, rect, circle, polygon, polyline, ellipse, line").length : 0;
                    const hasBadge = Boolean((sl.querySelector(".startup-guide-badge")?.textContent || "").trim());
                    const hasTitle = Boolean((sl.querySelector(".startup-guide-card-title")?.textContent || "").trim());
                    const hasDesc = Boolean((sl.querySelector(".startup-guide-card-desc")?.textContent || "").trim());
                    const hasTip = Boolean((sl.querySelector(".startup-guide-tip")?.textContent || "").trim());
                    return Boolean(svg && pathsCount >= 8 && hasBadge && hasTitle && hasDesc && hasTip);
                });
                const slide3HasCdFlac = Boolean(slides[2] && /FLAC/i.test(slides[2].textContent || "") && /CD/i.test(slides[2].textContent || ""));
                const startupZeroEmoji = Boolean(startupModal && !emojiRe.test(startupModal.textContent || ""));
                const startupNoLegacyCyan = Boolean(startupModal && !startupModal.innerHTML.toLowerCase().includes("00f0ff"));

                // Navigation Suivant (1 -> 2), clic indicateur (2 -> 5), ArrowRight (5 -> 6 -> 7), ArrowLeft (7 -> 6), retour 7 & clic C'est parti !
                startupNextBtn.click();
                const atSlide2 = (startupCounter?.textContent || "").trim() === "2 / 7" && slides[1].classList.contains("active");

                stepBtns[4].click();
                const atSlide5 = (startupCounter?.textContent || "").trim() === "5 / 7" && slides[4].classList.contains("active");

                document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
                document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
                const atSlide7 = (startupCounter?.textContent || "").trim() === "7 / 7" &&
                    slides[6].classList.contains("active") &&
                    startupNextBtn.dataset.action === "finish" &&
                    ((startupNextLabel?.textContent || "").includes("parti") || (startupNextLabel?.textContent || "").includes("Let's go"));

                document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
                const backToSlide6 = (startupCounter?.textContent || "").trim() === "6 / 7" && slides[5].classList.contains("active");

                startupPrevBtn.click();
                const backToSlide5 = (startupCounter?.textContent || "").trim() === "5 / 7" && slides[4].classList.contains("active");

                stepBtns[6].click();
                startupNextBtn.click(); // Sur la carte 7 -> ferme la modale
                await new Promise(r => setTimeout(r, 230));
                const closedByFinishBtn = !startupBackdrop.classList.contains("active");

                assert(
                    "Guide de découverte v8 — Navigation 7 cartes (dont Rip CD & FLAC HD), 7 scènes SVG riches & 0 emoji",
                    allSlidesHaveRichSvg && slide3HasCdFlac && startupZeroEmoji && startupNoLegacyCyan &&
                        atSlide2 && atSlide5 && atSlide7 && backToSlide6 && backToSlide5 && closedByFinishBtn,
                    JSON.stringify({ allSlidesHaveRichSvg, slide3HasCdFlac, startupZeroEmoji, startupNoLegacyCyan, atSlide2, atSlide5, atSlide7, backToSlide6, backToSlide5, closedByFinishBtn })
                );

                // 47.3 Persistance du décochage « Ouvrir au démarrage » via API /api/config + réouverture depuis Paramètres → Maintenance + lien Manuel complet
                window.openStartupGuideModal(0);
                await new Promise(r => setTimeout(r, 30));
                startupCheckbox.checked = false;
                startupCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
                await new Promise(r => setTimeout(r, 120));

                const cfgAfterUncheck = await fetch("/api/config").then(r => r.json());
                const persistedFalseInApi = cfgAfterUncheck.show_startup_guide === false;
                const persistedFalseInLs = localStorage.getItem("soundstash_show_startup_guide") === "false";

                window.closeStartupGuideModal();
                await new Promise(r => setTimeout(r, 230));

                const skippedAfterOptOut = window.maybeAutoOpenStartupGuide({ ...cfgAfterUncheck, library_dir: "D:\\MockMusic" });
                const stayedClosed = skippedAfterOptOut.opened === false &&
                    skippedAfterOptOut.reason === "disabled_by_user" &&
                    !startupBackdrop.classList.contains("active");

                // 47.3b Réaffichage automatique une seule fois après mise à jour de version (même si case décochée)
                localStorage.setItem("soundstash_startup_guide_last_seen_version", "8.1.1");
                const reopenedOnUpdate = window.maybeAutoOpenStartupGuide({ ...cfgAfterUncheck, library_dir: "D:\\MockMusic", app_version: "8.3.4", show_startup_guide: false });
                await new Promise(r => setTimeout(r, 40));
                const openedOnceAfterUpdate = reopenedOnUpdate.opened === true &&
                    reopenedOnUpdate.reason === "version_updated" &&
                    startupBackdrop.classList.contains("active") &&
                    startupCheckbox && startupCheckbox.checked === false &&
                    localStorage.getItem("soundstash_startup_guide_last_seen_version") === "8.3.4";
                window.closeStartupGuideModal();
                await new Promise(r => setTimeout(r, 230));
                const skippedSameVersionAfter = window.maybeAutoOpenStartupGuide({ ...cfgAfterUncheck, library_dir: "D:\\MockMusic", app_version: "8.3.4", show_startup_guide: false });
                const stayedClosedOnSameVer = skippedSameVersionAfter.opened === false &&
                    skippedSameVersionAfter.reason === "disabled_by_user" &&
                    !startupBackdrop.classList.contains("active");

                assert(
                    "Guide de découverte v8 — Réaffichage unique post-MAJ (case décochée préservée) puis silence sur même version",
                    openedOnceAfterUpdate && stayedClosedOnSameVer,
                    JSON.stringify({ reopenedOnUpdate, openedOnceAfterUpdate, skippedSameVersionAfter, stayedClosedOnSameVer })
                );

                // Réouverture à la demande depuis Paramètres -> Diagnostic & Maintenance
                window.openSettingsModal("maintenance");
                await new Promise(r => setTimeout(r, 40));
                const btnInMaintenancePane = Boolean(
                    settingsReopenBtn &&
                    document.getElementById("pane-subtab-maintenance")?.contains(settingsReopenBtn)
                );
                settingsReopenBtn.click();
                await new Promise(r => setTimeout(r, 60));
                const reopenedWithUncheckedState = startupBackdrop.classList.contains("active") && startupCheckbox.checked === false;

                // Réactiver show_startup_guide = true pour laisser la config propre
                startupCheckbox.checked = true;
                startupCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
                await new Promise(r => setTimeout(r, 100));
                const cfgAfterRecheck = await fetch("/api/config").then(r => r.json());
                const persistedTrueAgain = cfgAfterRecheck.show_startup_guide === true;

                // Lien « Manuel complet » depuis le pied de page du Guide de découverte
                startupManualBtn.click();
                await new Promise(r => setTimeout(r, 60));
                const switchedToFullManual = !startupBackdrop.classList.contains("active") && userGuideBackdrop.classList.contains("active");
                window.closeUserGuideModal();
                await new Promise(r => setTimeout(r, 230));

                assert(
                    "Guide de découverte v8 — Persistance API/localStorage « Ouvrir au démarrage », réouverture depuis Maintenance & bascule Manuel complet",
                    persistedFalseInApi && persistedFalseInLs && stayedClosed &&
                        btnInMaintenancePane && reopenedWithUncheckedState && persistedTrueAgain && switchedToFullManual,
                    JSON.stringify({ persistedFalseInApi, persistedFalseInLs, skippedAfterOptOut, btnInMaintenancePane, reopenedWithUncheckedState, persistedTrueAgain, switchedToFullManual })
                );

                // 47.4 Contenu v8.0 du Manuel complet (FR & EN) + parité des clés i18n manual.* / startupGuide.*
                const [frRes, enRes] = await Promise.all([
                    fetch("/static/locales/fr.json").then(r => r.json()),
                    fetch("/static/locales/en.json").then(r => r.json())
                ]);
                const frKeys = frRes.keys || {};
                const enKeys = enRes.keys || {};
                const docI18nKeys = Object.keys(frKeys).filter(k => k.startsWith("manual.") || k.startsWith("startupGuide."));
                const parityKeysOk = docI18nKeys.length >= 44 && docI18nKeys.every(k =>
                    typeof frKeys[k] === "string" && frKeys[k].trim().length > 0 &&
                    typeof enKeys[k] === "string" && enKeys[k].trim().length > 0 &&
                    !emojiRe.test(frKeys[k]) && !emojiRe.test(enKeys[k])
                );

                const prevLang = window.I18n.getPreference();
                await window.I18n.setLanguage("fr", false);
                const frManualText = userGuideContent?.textContent || "";
                const frCoversV8 = ["Gapless", "LUFS", ".soundstash/playlists/", "Artiste / Album", "Dossier Playlist", "Jukebox", "Docteur de bibliothèque", ".zip", "Rip CD", "FLAC", "badge HD", "CD 1/", "Gestion multi-disques"]
                    .every(term => frManualText.includes(term));
                const frManualZeroEmoji = !emojiRe.test(userGuideModal?.textContent || "");

                await window.I18n.setLanguage("en", false);
                const enManualText = userGuideContent?.textContent || "";
                const enCoversV8 = ["Gapless", "LUFS", ".soundstash/playlists/", "Artist / Album", "Playlist Folder", "Jukebox", "Library Doctor", ".zip", "CD Rip", "FLAC", "HD badge", "CD 1/", "Multi-disc management"]
                    .every(term => enManualText.includes(term));
                const enManualZeroEmoji = !emojiRe.test(userGuideModal?.textContent || "");
                await window.I18n.setLanguage(prevLang, false);

                assert(
                    "Manuel Utilisateur v8.0 — Couverture complète des nouveautés v8.0 en FR & EN, 44 clés i18n alignées & 0 emoji",
                    parityKeysOk && frCoversV8 && enCoversV8 && frManualZeroEmoji && enManualZeroEmoji,
                    JSON.stringify({ keyCount: docI18nKeys.length, parityKeysOk, frCoversV8, enCoversV8, frManualZeroEmoji, enManualZeroEmoji })
                );

                // 47.5 Verrouillage strict du scroll arrière-plan sur les DEUX modales (Guide de découverte & Manuel v8.0)
                const activePlayerPane = document.querySelector("#player-content-card .player-view-pane:not([style*='display: none'])") || document.getElementById("player-content-card") || document.body;
                const spacer = document.createElement("div");
                spacer.style.cssText = "height: 2600px; width: 1px; pointer-events: none;";
                activePlayerPane.appendChild(spacer);
                try {
                    const dispatchCancelableWheel = (target, deltaY) => {
                        const ev = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
                        target.dispatchEvent(ev);
                        return ev.defaultPrevented;
                    };

                    if (typeof window.setAppScrollY === "function") window.setAppScrollY(64);
                    else window.scrollTo(0, 64);
                    const scrollRootGuide = document.getElementById("app-scroll-root");

                    // A. Guide de découverte ouvert
                    window.openStartupGuideModal(0);
                    await new Promise(r => setTimeout(r, 40));
                    const sgBgBefore = Math.round(typeof window.getAppScrollY === "function" ? window.getAppScrollY() : (window.scrollY || 0));
                    const sgHasClass = document.documentElement.classList.contains("startup-guide-modal-open") &&
                        document.body.classList.contains("startup-guide-modal-open") &&
                        (!scrollRootGuide || getComputedStyle(scrollRootGuide).overflowY === "hidden");
                    const sgBlockedBackdrop = dispatchCancelableWheel(startupBackdrop, 120);
                    const sgBlockedHeader = dispatchCancelableWheel(startupModal.querySelector(".startup-guide-header"), 120);
                    const sgBlockedFooter = dispatchCancelableWheel(startupModal.querySelector(".startup-guide-footer"), 120);
                    const sgBody = document.getElementById("startup-guide-body");
                    sgBody.scrollTop = 0;
                    const sgBlockedTopBoundary = dispatchCancelableWheel(sgBody, -100);
                    const sgBgUnchanged = Math.round(typeof window.getAppScrollY === "function" ? window.getAppScrollY() : (window.scrollY || 0)) === sgBgBefore;
                    window.closeStartupGuideModal();
                    await new Promise(r => setTimeout(r, 230));
                    const sgUnlockedAfterClose = !document.documentElement.classList.contains("startup-guide-modal-open") &&
                        !dispatchCancelableWheel(document.body, 120);

                    // B. Manuel Utilisateur v8.0 ouvert
                    if (typeof window.setAppScrollY === "function") window.setAppScrollY(64);
                    else window.scrollTo(0, 64);
                    window.openUserGuideModal();
                    await new Promise(r => setTimeout(r, 40));
                    const ugBgBefore = Math.round(typeof window.getAppScrollY === "function" ? window.getAppScrollY() : (window.scrollY || 0));
                    const ugHasClass = document.documentElement.classList.contains("user-guide-modal-open") &&
                        document.body.classList.contains("user-guide-modal-open") &&
                        (!scrollRootGuide || getComputedStyle(scrollRootGuide).overflowY === "hidden");
                    const ugBlockedBackdrop = dispatchCancelableWheel(userGuideBackdrop, 120);
                    const ugBlockedHeader = dispatchCancelableWheel(userGuideModal.querySelector(".user-guide-header"), 120);
                    const ugBlockedFooter = dispatchCancelableWheel(userGuideModal.querySelector(".user-guide-footer"), 120);
                    userGuideContent.scrollTop = 0;
                    const ugBlockedTopBoundary = dispatchCancelableWheel(userGuideContent, -100);
                    const ugAllowsInnerDown = (userGuideContent.scrollHeight > userGuideContent.clientHeight + 5)
                        ? !dispatchCancelableWheel(userGuideContent, 120)
                        : true;
                    const ugBgUnchanged = Math.round(typeof window.getAppScrollY === "function" ? window.getAppScrollY() : (window.scrollY || 0)) === ugBgBefore;
                    window.closeUserGuideModal();
                    await new Promise(r => setTimeout(r, 230));
                    const ugUnlockedAfterClose = !document.documentElement.classList.contains("user-guide-modal-open") &&
                        !dispatchCancelableWheel(document.body, 120);

                    assert(
                        "Manuel v8.0 & Guide de découverte — Verrouillage strict du scroll arrière-plan (backdrop, en-tête, pied, butées & libération fermeture)",
                        sgHasClass && sgBlockedBackdrop && sgBlockedHeader && sgBlockedFooter && sgBlockedTopBoundary && sgBgUnchanged && sgUnlockedAfterClose &&
                            ugHasClass && ugBlockedBackdrop && ugBlockedHeader && ugBlockedFooter && ugBlockedTopBoundary && ugAllowsInnerDown &&
                            ugBgUnchanged && ugUnlockedAfterClose,
                        JSON.stringify({
                            sgHasClass, sgBlockedBackdrop, sgBlockedHeader, sgBlockedFooter, sgBlockedTopBoundary, sgBgUnchanged, sgUnlockedAfterClose,
                            ugHasClass, ugBlockedBackdrop, ugBlockedHeader, ugBlockedFooter, ugBlockedTopBoundary, ugAllowsInnerDown,
                            ugBgUnchanged, ugUnlockedAfterClose
                        })
                    );
                } finally {
                    window.scrollTo(0, 0);
                    spacer.remove();
                }
            } finally {
                if (origHideWizard === null) localStorage.removeItem("ytm_hide_welcome_wizard");
                else localStorage.setItem("ytm_hide_welcome_wizard", origHideWizard);
                if (typeof window.closeStartupGuideModal === "function") window.closeStartupGuideModal();
                if (typeof window.closeUserGuideModal === "function") window.closeUserGuideModal();
            }
        }
