
        // 41. Paroles Synchronisées Unifiées (Mode Normal & Ambiance, Paramètres dédiés, Offset & Cache)
        {
            const lv = window.LyricsViewer;
            const ap = window.AudioPlayer;
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

            // 41.1 Bandeau unifié horizontal (#lyrics-subtitle-bar), 0 surcharge dans le centre de contrôle, contrôles au survol SVG & 0 emoji
            const legacyBtn = document.getElementById("mini-player-lyrics-btn");
            const bar = document.getElementById("lyrics-subtitle-bar");
            const viewport = document.getElementById("lyrics-lines-viewport");
            const hoverCtrls = document.getElementById("lyrics-hover-controls");
            const btnMinus = document.getElementById("btn-lyrics-offset-minus");
            const btnPlus = document.getElementById("btn-lyrics-offset-plus");
            const offsetPill = document.getElementById("lyrics-offset-value");
            const sizeBtns = bar ? bar.querySelectorAll(".lyrics-quick-size-btn") : [];

            assert(
                "Paroles Unifiées — Bandeau horizontal #lyrics-subtitle-bar (0 surcharge centre de contrôle, contrôles survol SVG & 0 emoji)",
                Boolean(lv && !legacyBtn && bar && viewport && hoverCtrls && btnMinus && btnPlus && offsetPill) &&
                    sizeBtns.length === 3 &&
                    Boolean(hoverCtrls.querySelector("svg")) &&
                    !emojiRe.test(bar.textContent || ""),
                JSON.stringify({ hasLv: Boolean(lv), legacyBtnRemoved: !legacyBtn, hasBar: Boolean(bar), sizeBtns: sizeBtns.length })
            );

            // 41.2 Synchronisation temps réel (.active / .past), offset individuel (-/+/reset), clic pour seeker & taille synchronisée
            const origSize = lv.fontSize;
            try {
                lv.applySettings({ enabled: true, ambientEnabled: true, fontSize: "medium" });
                lv.setLyricsDataForTesting(
                    { title: "Digital Love", artist: "Daft Punk", filepath: "C:\\Fake\\01.m4a" },
                    {
                        found: true,
                        synced: true,
                        source: "lrclib",
                        offset_ms: 0,
                        track_key: "file:c:\\fake\\01.m4a",
                        lines: [
                            { time: 0.0, text: "Last night I had a dream about you" },
                            { time: 12.5, text: "In this dream I'm dancing right beside you" },
                            { time: 25.0, text: "And it looked like everyone was having fun" }
                        ],
                        plain_text: "Last night I had a dream about you"
                    }
                );

                const lineBtns = viewport.querySelectorAll(".lyrics-line");
                const idxAt14 = lv.syncTime(14.0, true);
                const activeMatch =
                    bar.classList.contains("visible") &&
                    lineBtns.length === 3 &&
                    idxAt14 === 1 &&
                    lineBtns[1].classList.contains("active") &&
                    lineBtns[0].classList.contains("past") &&
                    !lineBtns[2].classList.contains("active");

                // Ajustement d'offset (+2000 ms -> à t=11.0s effective=13.0s -> ligne 1 active !)
                lv.setOffsetMs(2000, false);
                const idxWithOffset = lv.findActiveLineIndex(11.0);
                const offsetPillOk = offsetPill.textContent === "+2000 ms";
                lv.setOffsetMs(0, false);

                // Taille de police synchronisée entre raccourci bandeau et onglet Paramètres
                lv.setFontSize("large", false);
                const sizeSyncedOk = bar.getAttribute("data-size") === "large" &&
                    document.getElementById("cfg-lyrics-font-size")?.value === "large";

                // Clic sur la 3e ligne -> seek vers 25.0s
                const origAudio = ap.audio;
                const fakeAudio = { currentTime: 0, duration: 200 };
                ap.audio = fakeAudio;
                let seekedOk = false;
                try {
                    lineBtns[2].click();
                    seekedOk = Math.abs(fakeAudio.currentTime - 25.0) < 0.01 && lv.activeLineIndex === 2 && lineBtns[2].classList.contains("active");
                } finally {
                    ap.audio = origAudio;
                }

                assert(
                    "Paroles Unifiées — Synchro temps réel, offset (+ms), taille synchronisée & seek au clic",
                    activeMatch && idxWithOffset === 1 && offsetPillOk && sizeSyncedOk && seekedOk,
                    JSON.stringify({ activeMatch, idxWithOffset, offsetPillOk, sizeSyncedOk, seekedOk })
                );

                // 41.3 Mode texte brut + masquage automatique propre après reset()
                lv.setLyricsDataForTesting(
                    { title: "Static Song", artist: "Artist", filepath: "C:\\Fake\\02.m4a" },
                    {
                        found: true,
                        synced: false,
                        source: "embedded_uslt",
                        offset_ms: 0,
                        lines: [],
                        plain_text: "Ligne statique 1\nLigne statique 2"
                    }
                );
                const plainEl = viewport.querySelector(".lyrics-plain-text");
                const plainOk = Boolean(plainEl && plainEl.textContent.includes("Ligne statique 1") && bar.classList.contains("visible"));

                lv.reset();
                const hiddenAfterReset = !bar.classList.contains("visible") && lv.offsetMs === 0;

                assert(
                    "Paroles Unifiées — Rendu texte brut & masquage propre après reset()",
                    plainOk && hiddenAfterReset,
                    JSON.stringify({ plainOk, hiddenAfterReset })
                );
            } finally {
                lv.reset();
                lv.setFontSize(origSize || "medium", false);
            }

            // 41.4 Onglet Paramètres « Paroles » dédié + parité i18n FR/EN (0 emoji)
            const lyricsTabPane = document.getElementById("pane-subtab-lyrics");
            const hasSettingsControls = Boolean(
                lyricsTabPane &&
                document.getElementById("cfg-lyrics-enabled") &&
                document.getElementById("cfg-lyrics-ambient-enabled") &&
                document.getElementById("cfg-lyrics-online-enabled") &&
                document.getElementById("cfg-lyrics-font-size") &&
                document.getElementById("lyrics-cache-count") &&
                document.getElementById("btn-lyrics-refresh-current") &&
                document.getElementById("btn-lyrics-clear-cache") &&
                document.getElementById("btn-lyrics-reset-offsets") &&
                !emojiRe.test(lyricsTabPane.textContent || "")
            );

            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const lyricsKeys = [
                "settings.tabs.lyrics",
                "lyrics.panelTitle",
                "lyrics.size.small",
                "lyrics.size.medium",
                "lyrics.size.large",
                "lyrics.settings.displayTitle",
                "lyrics.settings.enableNormal",
                "lyrics.settings.enableAmbient",
                "lyrics.settings.onlineTitle",
                "lyrics.settings.enableOnline",
                "lyrics.settings.fontSizeLabel",
                "lyrics.settings.shortcutHint",
                "lyrics.settings.maintenanceTitle",
                "lyrics.settings.cacheCountLabel",
                "lyrics.settings.refreshCurrentBtn",
                "lyrics.settings.clearCacheBtn",
                "lyrics.settings.resetOffsetsBtn"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = lyricsKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = lyricsKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasEmoji = lyricsKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n & Paramètres Paroles — Onglet dédié complet, parité FR/EN (16 clés) & 0 emoji",
                hasSettingsControls && missingFr.length === 0 && missingEn.length === 0 && !hasEmoji,
                JSON.stringify({ hasSettingsControls, missingFr, missingEn, hasEmoji })
            );

            // 41.5 API Backend GET /api/audio/lyrics : confinement sécurité (400 vide, 403 hors dossier autorisé) & stats cache 200
            const resEmpty = await fetch("/api/audio/lyrics?path=");
            const resOutside = await fetch("/api/audio/lyrics?path=" + encodeURIComponent("C:\\Windows\\System32\\drivers\\etc\\hosts"));
            const resStats = await fetch("/api/audio/lyrics/cache/stats");
            assert(
                "API Backend — GET /api/audio/lyrics applique le confinement chemin (400/403) & stats cache (200)",
                resEmpty.status === 400 && resOutside.status === 403 && resStats.status === 200,
                JSON.stringify({ emptyStatus: resEmpty.status, outsideStatus: resOutside.status, statsStatus: resStats.status })
            );

            // 41.6 Seek slider (#mini-player-seek-bar) après swap de deck Gapless + garde anti-snap-back + resynchro paroles
            {
                const miniSeek = document.getElementById("mini-player-seek-bar");
                const origAudio = ap.audio;
                const origRadio = ap.isRadioPlaying;
                const origGuardUntil = ap._seekGuardUntilMs;
                const origGuardTarget = ap._seekGuardTargetSec;
                const origSeeking = ap.isSeeking;
                const origFetch = window.fetch;
                let seekOk = false;
                let seekDiag = {};
                try {
                    window.fetch = async (url, opts) => {
                        if (String(url).includes("/api/config")) {
                            return { ok: true, json: async () => ({ success: true }) };
                        }
                        return origFetch(url, opts);
                    };
                    ap.isRadioPlaying = false;
                    ap.isSeeking = false;
                    ap._seekGuardUntilMs = 0;
                    ap._seekGuardTargetSec = null;
                    // Simuler un nouveau deck audio après transition Gapless
                    const swappedDeck = { currentTime: 5, duration: 100, paused: false };
                    ap.audio = swappedDeck;

                    lv.applySettings({ enabled: true, ambientEnabled: true });
                    lv.setLyricsDataForTesting(
                        { title: "Seek Test", artist: "Tester", filepath: "C:\\Fake\\seek.m4a" },
                        {
                            found: true,
                            synced: true,
                            source: "lrclib",
                            offset_ms: 0,
                            track_key: "file:c:\\fake\\seek.m4a",
                            lines: [
                                { time: 0.0, text: "Start line" },
                                { time: 20.0, text: "Middle line" },
                                { time: 50.0, text: "Late line" }
                            ],
                            plain_text: "Start line\nMiddle line\nLate line"
                        }
                    );
                    lv.syncTime(5.0, true);

                    miniSeek.dispatchEvent(new Event("pointerdown", { bubbles: true }));
                    miniSeek.value = "55";
                    miniSeek.dispatchEvent(new Event("input", { bubbles: true }));
                    const lockedDuringDrag = Boolean(ap.isSeeking);
                    ap.updateProgressUI(); // ne doit PAS écraser pendant le drag
                    const keptDuringDrag = parseFloat(miniSeek.value) === 55;

                    miniSeek.dispatchEvent(new Event("change", { bubbles: true }));
                    const audioMovedTo55 = Math.abs(swappedDeck.currentTime - 55) < 0.01;
                    const lyricsSyncedToLate = lv.activeLineIndex === 2;

                    // Simuler un updateProgressUI parasite alors que currentTime est encore à 5 (latence HTTP Range)
                    swappedDeck.currentTime = 5;
                    ap.updateProgressUI();
                    const noSnapBackDuringGuard = parseFloat(miniSeek.value) === 55;
                    swappedDeck.currentTime = 55;

                    seekOk = Boolean(lockedDuringDrag && keptDuringDrag && audioMovedTo55 && lyricsSyncedToLate && noSnapBackDuringGuard);
                    seekDiag = { lockedDuringDrag, keptDuringDrag, audioMovedTo55, lyricsSyncedToLate, noSnapBackDuringGuard, activeLine: lv.activeLineIndex, sliderVal: miniSeek.value };
                } finally {
                    window.fetch = origFetch;
                    ap.audio = origAudio;
                    ap.isRadioPlaying = origRadio;
                    ap.isSeeking = origSeeking;
                    ap._seekGuardUntilMs = origGuardUntil;
                    ap._seekGuardTargetSec = origGuardTarget;
                    lv.reset();
                }

                assert(
                    "Paroles & Lecteur — Seek slider (#mini-player-seek-bar) fonctionne après swap Gapless, anti-snap-back & recale les paroles",
                    seekOk,
                    JSON.stringify(seekDiag)
                );
            }

            // 41.7 Raccourci clavier L : bascule Normal/Ambiance + synchro Paramètres + blocage saisie/modale + indication #lyrics-shortcut-hint
            {
                const normChk = document.getElementById("cfg-lyrics-enabled");
                const ambChk = document.getElementById("cfg-lyrics-ambient-enabled");
                const hintEl = document.getElementById("lyrics-shortcut-hint");
                const origEnabled = lv.enabled;
                const origAmbEnabled = lv.ambientEnabled;
                const origAmbClass = document.body.classList.contains("ambient-mode-active");
                const origFetch = window.fetch;
                const savedActiveModals = Array.from(document.querySelectorAll(".modal-backdrop.active, #settings-modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active"));
                let shortcutOk = false;
                let diag = {};
                try {
                    savedActiveModals.forEach((el) => el.classList.remove("active"));
                    window.fetch = async (url, opts) => {
                        if (String(url).includes("/api/config")) {
                            return { ok: true, json: async () => ({ success: true }) };
                        }
                        return origFetch(url, opts);
                    };
                    document.body.classList.remove("ambient-mode-active");
                    lv.applySettings({ enabled: true, ambientEnabled: true });
                    if (normChk) normChk.checked = true;
                    if (ambChk) ambChk.checked = true;

                    // 1) Normal mode : L désactive puis réactive lyrics_enabled + synchro checkbox
                    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", bubbles: true, cancelable: true }));
                    const normOffOk = lv.enabled === false && Boolean(normChk && normChk.checked === false);
                    window.dispatchEvent(new KeyboardEvent("keydown", { key: "L", code: "KeyL", bubbles: true, cancelable: true }));
                    const normOnOk = lv.enabled === true && Boolean(normChk && normChk.checked === true);

                    // 2) Mode Ambiance : L bascule lyrics_ambient_enabled sans toucher lyrics_enabled
                    document.body.classList.add("ambient-mode-active");
                    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", bubbles: true, cancelable: true }));
                    const ambOffOk = lv.ambientEnabled === false && lv.enabled === true && Boolean(ambChk && ambChk.checked === false);
                    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", bubbles: true, cancelable: true }));
                    const ambOnOk = lv.ambientEnabled === true && Boolean(ambChk && ambChk.checked === true);
                    document.body.classList.remove("ambient-mode-active");

                    // 3) Bloqué quand un champ input a le focus
                    const tmpInput = document.createElement("input");
                    document.body.appendChild(tmpInput);
                    tmpInput.focus();
                    tmpInput.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", bubbles: true, cancelable: true }));
                    const blockedInInput = lv.enabled === true;
                    tmpInput.remove();

                    // 4) Bloqué quand une modale active est ouverte
                    const tmpModal = document.createElement("div");
                    tmpModal.className = "modal-backdrop active";
                    document.body.appendChild(tmpModal);
                    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", bubbles: true, cancelable: true }));
                    const blockedInModal = lv.enabled === true;
                    tmpModal.remove();

                    const hasHint = Boolean(hintEl && /\bL\b/.test(hintEl.textContent || ""));

                    // 5) Badge discret (L) dans #lyrics-subtitle-bar : présent, traduit FR/EN et cliquable
                    const badgeEl = document.getElementById("lyrics-shortcut-badge");
                    const badgeTextOk = Boolean(badgeEl && badgeEl.textContent.trim() === "L");
                    const prevLang = window.I18n && typeof window.I18n.getPreference === "function" ? window.I18n.getPreference() : "fr";
                    await window.I18n.setLanguage("en", false);
                    const badgeEnTitle = badgeEl ? badgeEl.getAttribute("title") : "";
                    await window.I18n.setLanguage("fr", false);
                    const badgeFrTitle = badgeEl ? badgeEl.getAttribute("title") : "";
                    if (prevLang !== "fr") await window.I18n.setLanguage(prevLang, false);
                    const badgeI18nOk = Boolean(badgeFrTitle && badgeEnTitle && badgeFrTitle !== badgeEnTitle && badgeFrTitle.includes("(L)") && badgeEnTitle.includes("(L)"));

                    lv.applySettings({ enabled: true });
                    if (badgeEl) badgeEl.click();
                    const badgeClickOffOk = lv.enabled === false;
                    const toastAfterOff = document.getElementById("lyrics-toggle-toast");
                    const toastOffOk = Boolean(toastAfterOff && toastAfterOff.classList.contains("visible") && toastAfterOff.textContent.includes("(L)"));
                    if (badgeEl) badgeEl.click();
                    const badgeClickOnOk = lv.enabled === true;
                    const toastOnText = toastAfterOff ? toastAfterOff.textContent : "";
                    const toastOnOk = Boolean(toastAfterOff && toastAfterOff.classList.contains("visible") && toastOnText.includes("(L)"));

                    // Vérification largeur max <= 960px & dégagement vertical en Mode Ambiance
                    const barEl = document.getElementById("lyrics-subtitle-bar");
                    const prevBarVisible = barEl ? barEl.classList.contains("visible") : false;
                    if (barEl) barEl.classList.add("visible");
                    const barMaxWidthOk = Boolean(barEl && barEl.getBoundingClientRect().width <= 961);

                    let ambientClearanceOk = true;
                    let ambientGapPx = null;
                    document.body.classList.add("ambient-mode-active");
                    document.body.classList.remove("ambient-idle");
                    const ambOverlay = document.getElementById("ambient-mode-overlay");
                    const ambBar = document.querySelector(".ambient-controls-bar");
                    const prevAmbOverlayDisplay = ambOverlay ? ambOverlay.style.display : "";
                    if (ambOverlay && ambBar && barEl) {
                        const prevBarTransition = barEl.style.transition;
                        barEl.style.transition = "none";
                        ambOverlay.style.display = "flex";
                        void barEl.offsetHeight;
                        const barBottom = barEl.getBoundingClientRect().bottom;
                        const ambTop = ambBar.getBoundingClientRect().top;
                        ambientGapPx = Math.round(ambTop - barBottom);
                        ambientClearanceOk = ambientGapPx >= 20;
                        barEl.style.transition = prevBarTransition;
                        ambOverlay.style.display = prevAmbOverlayDisplay;
                    }
                    document.body.classList.remove("ambient-mode-active");
                    if (barEl && !prevBarVisible) barEl.classList.remove("visible");

                    // Vérification apparition puis disparition automatique des contrôles après inactivité du curseur
                    let autoHideOk = false;
                    if (barEl) {
                        barEl.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
                        const shownOnMove = barEl.classList.contains("controls-visible");
                        lv.showControlsTemporarily(200);
                        await new Promise((r) => setTimeout(r, 270));
                        const hiddenAfterIdle = !barEl.classList.contains("controls-visible");
                        barEl.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
                        const reshownOnMove = barEl.classList.contains("controls-visible");
                        barEl.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
                        const hiddenOnLeave = !barEl.classList.contains("controls-visible");
                        autoHideOk = Boolean(shownOnMove && hiddenAfterIdle && reshownOnMove && hiddenOnLeave);
                    }

                    shortcutOk = Boolean(
                        normOffOk && normOnOk && ambOffOk && ambOnOk
                        && blockedInInput && blockedInModal && hasHint
                        && badgeTextOk && badgeI18nOk && badgeClickOffOk && badgeClickOnOk
                        && toastOffOk && toastOnOk && barMaxWidthOk && ambientClearanceOk && autoHideOk
                    );
                    diag = {
                        normOffOk, normOnOk, ambOffOk, ambOnOk,
                        blockedInInput, blockedInModal, hasHint,
                        badgeTextOk, badgeI18nOk, badgeClickOffOk, badgeClickOnOk,
                        toastOffOk, toastOnOk, barMaxWidthOk, ambientClearanceOk, ambientGapPx, autoHideOk
                    };
                } finally {
                    window.fetch = origFetch;
                    savedActiveModals.forEach((el) => el.classList.add("active"));
                    if (origAmbClass) document.body.classList.add("ambient-mode-active");
                    else document.body.classList.remove("ambient-mode-active");
                    lv.applySettings({ enabled: origEnabled, ambientEnabled: origAmbEnabled });
                    if (normChk) normChk.checked = origEnabled;
                    if (ambChk) ambChk.checked = origAmbEnabled;
                }

                assert(
                    "Paroles — Raccourci clavier L (Normal/Ambiance, synchro Paramètres, blocage saisie/modale & indication discrète)",
                    shortcutOk,
                    JSON.stringify(diag)
                );
            }
        }
