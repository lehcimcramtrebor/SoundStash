
        // 36. Export USB / Externe v7.4+ : 3 profils, accordéon Réglages avancés, Ouvrir le dossier, 0 #00f0ff & 0 emoji
        {
            const origFetchUsb = window.fetch;
            const origProfileUsb = window.Exporter && typeof window.Exporter.getProfile === "function"
                ? window.Exporter.getProfile()
                : "autoradio";
            try {
                const cardCar = document.getElementById("export-profile-autoradio");
                const cardOrig = document.getElementById("export-profile-original");
                const cardCustom = document.getElementById("export-profile-custom");
                const advToggle = document.getElementById("export-advanced-toggle-btn");
                const advPanel = document.getElementById("export-advanced-panel");
                const incCheck = document.getElementById("export-incremental-checkbox");
                const normCheck = document.getElementById("export-normalize-volume-checkbox");
                const openFolderBtn = document.getElementById("export-result-open-folder-btn");
                const formPanel = document.getElementById("export-settings-form-panel");

                // 36.1 État initial : profil Autoradio actif, Réglages avancés repliés, incrémental coché, loudnorm décoché
                window.Exporter.applyProfile("autoradio", { expandCustom: false, triggerEstimate: false });
                const initCarActive = Boolean(cardCar && cardCar.classList.contains("active"));
                const initAdvCollapsed = Boolean(advToggle && advToggle.getAttribute("aria-expanded") === "false" && advPanel && advPanel.style.display === "none");
                const togglesDefaultOk = Boolean(incCheck && incCheck.checked === true && normCheck && normCheck.checked === false);

                // 36.2 Bascule Personnalisé -> déplie Réglages avancés ; Bascule Qualité Originale -> replie + mode copy
                cardCustom.click();
                const customExpandsOk = Boolean(
                    cardCustom.classList.contains("active")
                    && advToggle.getAttribute("aria-expanded") === "true"
                    && advPanel.style.display === "flex"
                );

                cardOrig.click();
                const origCollapsesAndCopyOk = Boolean(
                    cardOrig.classList.contains("active")
                    && advToggle.getAttribute("aria-expanded") === "false"
                    && advPanel.style.display === "none"
                    && document.getElementById("export-audio-mode-copy")?.classList.contains("active")
                    && document.getElementById("export-car-safe-checkbox")?.checked === false
                );

                cardCar.click();
                const backToCarOk = Boolean(
                    cardCar.classList.contains("active")
                    && document.getElementById("export-audio-mode-convert")?.classList.contains("active")
                    && document.getElementById("export-car-safe-checkbox")?.checked === true
                );

                assert(
                    "Export USB — 3 profils 1-clic (Autoradio par défaut, Original, Personnalisé) & repli/dépli Réglages avancés",
                    initCarActive && initAdvCollapsed && togglesDefaultOk && customExpandsOk && origCollapsesAndCopyOk && backToCarOk,
                    `initCar=${initCarActive}, initCollapsed=${initAdvCollapsed}, toggles=${togglesDefaultOk}, customExp=${customExpandsOk}, orig=${origCollapsesAndCopyOk}, backCar=${backToCarOk}`
                );

                // 36.3 Bouton Ouvrir le dossier dans la modale de fin + restauration display:flex + 0 #00f0ff / 0 emoji
                let openedFolderPayload = null;
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/export/open-folder")) {
                        openedFolderPayload = JSON.parse((init && init.body) || "{}");
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetchUsb(url, init);
                };

                window.dispatchEvent(new CustomEvent("ws_export_progress", {
                    detail: {
                        is_running: false,
                        status: "completed",
                        destination_dir: "E:\\",
                        audio_exported_count: 5,
                        video_exported_count: 0,
                        skipped_count: 2,
                        removed_obsolete_count: 1,
                        errors_count: 0,
                        elapsed_sec: 1.4
                    }
                }));
                // Simuler la fin alors qu'aucun run local n'était armé : vérifier l'affichage flex du formulaire et le bouton Ouvrir le dossier
                const formDisplayFlexOk = Boolean(formPanel && window.getComputedStyle(formPanel).display === "flex");

                // Tester le clic sur Ouvrir le dossier après remplissage de #export-dest-input
                const destInp = document.getElementById("export-dest-input");
                const prevDestVal = destInp ? destInp.value : "";
                if (destInp) destInp.value = "E:\\";
                if (openFolderBtn) {
                    openFolderBtn.click();
                    await new Promise((r) => setTimeout(r, 60));
                }
                if (destInp) destInp.value = prevDestVal;
                const ipcRes = window.Exporter && typeof window.Exporter.getLastOpenFolderResult === "function"
                    ? window.Exporter.getLastOpenFolderResult()
                    : null;
                const openFolderWiredOk = Boolean(
                    openFolderBtn && (
                        (ipcRes && (ipcRes.ok || ipcRes.success) && ipcRes.invokedPath === "E:\\")
                        || (openedFolderPayload && openedFolderPayload.folder_path === "E:\\")
                    )
                );

                // Zéro #00f0ff et zéro emoji texte dans #tab-export et #export-result-modal-backdrop
                const tabExportEl = document.getElementById("tab-export");
                const resModalEl = document.getElementById("export-result-modal-backdrop");
                const exportMarkup = `${tabExportEl ? tabExportEl.innerHTML : ""} ${resModalEl ? resModalEl.innerHTML : ""}`;
                const exportText = `${tabExportEl ? tabExportEl.textContent : ""} ${resModalEl ? resModalEl.textContent : ""}`;
                const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{23F0}-\u{23FF}]/u;
                const zeroCyanOk = !exportMarkup.toLowerCase().includes("#00f0ff");
                const zeroEmojiOk = !emojiRe.test(exportText);

                assert(
                    "Export USB — bouton Ouvrir le dossier branché, formulaire flex préservé, 0 #00f0ff et 0 emoji",
                    Boolean(openFolderBtn) && openFolderWiredOk && formDisplayFlexOk && zeroCyanOk && zeroEmojiOk,
                    `btn=${Boolean(openFolderBtn)}, wired=${openFolderWiredOk}, flex=${formDisplayFlexOk}, noCyan=${zeroCyanOk}, noEmoji=${zeroEmojiOk}`
                );
            } finally {
                window.fetch = origFetchUsb;
                if (window.Exporter && typeof window.Exporter.applyProfile === "function") {
                    window.Exporter.applyProfile(origProfileUsb, { expandCustom: false, triggerEstimate: false });
                }
            }
        }

        // 37. Refonte Mode Ambiance (feat/ambient-mode-overhaul) : stabilité, anti-veille, accents, Mode Cinéma, dock & PartyLock
        {
            const origThemeMode = document.documentElement.getAttribute("data-theme") || "dark";
            const origThemeIdx = window.AmbientThemeManager ? window.AmbientThemeManager.currentThemeIndex : 0;
            const origIsFs = window.isAppFullscreen;
            const origPartyActive = window.isPartyLockActive;
            const origRequestUnlock = window.PartyLock ? window.PartyLock.requestUnlock : null;
            const origClockEnabled = window.AmbientVisualizer ? window.AmbientVisualizer.isClockEnabled : true;
            const origIsPlaying = window.AudioPlayer ? window.AudioPlayer.isPlaying : false;
            const origIsRadio = window.AudioPlayer ? window.AudioPlayer.isRadioPlaying : false;
            const origCurrentRadio = window.AudioPlayer ? window.AudioPlayer.currentRadio : null;
            const origCurrentAlbum = window.AudioPlayer ? window.AudioPlayer.currentAlbum : null;
            const origPlaylist = window.AudioPlayer ? window.AudioPlayer.playlist : [];
            const origActivePlaylist = window.AudioPlayer ? window.AudioPlayer.activePlaylist : [];
            const origCurrentIndex = window.AudioPlayer ? window.AudioPlayer.currentIndex : 0;
            const origRepeatMode = window.AudioPlayer ? window.AudioPlayer.repeatMode : "all";
            const origUserQueue = window.AudioPlayer && Array.isArray(window.AudioPlayer.userQueue) ? window.AudioPlayer.userQueue.slice() : [];
            const origGetBouquet = window.RadioManager ? window.RadioManager.getBouquetForStation : null;

            try {
                // 37.1 formatTime(Infinity) -> "LIVE" (plus jamais "Infinity:NaN")
                const infAp = window.AudioPlayer ? window.AudioPlayer.formatTime(Infinity) : "";
                const infUtil = window.formatTime ? window.formatTime(Infinity) : "";
                const nanAp = window.AudioPlayer ? window.AudioPlayer.formatTime(NaN) : "";
                const negAp = window.AudioPlayer ? window.AudioPlayer.formatTime(-12) : "";
                assert(
                    "Mode Ambiance — formatTime(Infinity) retourne 'LIVE' (0 'Infinity:NaN') et garde NaN/négatif à '0:00'",
                    infAp === "LIVE" && infUtil === "LIVE" && nanAp === "0:00" && negAp === "0:00",
                    `infAp='${infAp}', infUtil='${infUtil}', nan='${nanAp}', neg='${negAp}'`
                );

                // Préparer un album synthétique de 2 pistes pour entrer en Mode Ambiance
                if (window.AudioPlayer) {
                    window.AudioPlayer.isRadioPlaying = false;
                    window.AudioPlayer.currentRadio = null;
                    window.AudioPlayer.isPlaying = true;
                    window.AudioPlayer.repeatMode = "all";
                    window.AudioPlayer.userQueue = [];
                    window.AudioPlayer.currentAlbum = { title: "Outrun", artist: "Kavinsky", path: "Kavinsky/Outrun", cover_url: "/static/placeholder-cover.svg" };
                    window.AudioPlayer.playlist = [
                        { title: "Testarossa Autodrive", artist: "Kavinsky", duration_seconds: 210 },
                        { title: "Nightcall", artist: "Kavinsky", duration_seconds: 258 }
                    ];
                    window.AudioPlayer.activePlaylist = window.AudioPlayer.playlist.slice();
                    window.AudioPlayer.currentIndex = 0;
                }

                window.AmbientVisualizer.enter();

                // 37.2 Absence de zone fantôme #video-modal-backdrop hors lecture vidéo
                const vBackdrop = document.getElementById("video-modal-backdrop");
                if (vBackdrop) vBackdrop.classList.remove("active");
                const hitX = Math.round(window.innerWidth / 2);
                const hitY = Math.max(80, window.innerHeight - 220);
                const hitEl = document.elementFromPoint(hitX, hitY);
                const hitIsPhantomVideo = Boolean(hitEl && hitEl.closest && hitEl.closest("#video-modal-backdrop"));
                const vBackdropHidden = Boolean(vBackdrop && window.getComputedStyle(vBackdrop).display === "none");
                assert(
                    "Mode Ambiance — Aucune zone morte fantôme #video-modal-backdrop au-dessus du dock hors lecture vidéo",
                    !hitIsPhantomVideo && vBackdropHidden,
                    `hitPhantom=${hitIsPhantomVideo}, backdropDisplay=${vBackdrop ? window.getComputedStyle(vBackdrop).display : 'null'}, hitTag=${hitEl ? (hitEl.id || hitEl.tagName) : 'null'}`
                );

                // 37.3 ScreenWakeLockManager : false en pause plein écran et quand document.hidden === true
                window.isAppFullscreen = true;
                window.AudioPlayer.isPlaying = false;
                const wakeWhenPausedFullscreen = window.ScreenWakeLockManager.shouldPreventSleep();

                let wakeWhenHidden = false;
                const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
                try {
                    window.AudioPlayer.isPlaying = true;
                    window.AudioPlayer.isRadioPlaying = true;
                    const wakeWhenActiveRadio = window.ScreenWakeLockManager.shouldPreventSleep();
                    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
                    wakeWhenHidden = window.ScreenWakeLockManager.shouldPreventSleep();
                    delete document.hidden;
                    window.AudioPlayer.isRadioPlaying = false;
                    assert(
                        "Mode Ambiance — Anti-veille relâchée en pause plein écran et fenêtre cachée (active uniquement en lecture)",
                        wakeWhenPausedFullscreen === false && wakeWhenActiveRadio === true && wakeWhenHidden === false,
                        `pausedFs=${wakeWhenPausedFullscreen}, activeRadio=${wakeWhenActiveRadio}, hidden=${wakeWhenHidden}`
                    );
                } finally {
                    if (Object.prototype.hasOwnProperty.call(document, "hidden")) delete document.hidden;
                    if (!origHiddenDesc) delete document.hidden;
                    window.AudioPlayer.isRadioPlaying = false;
                }

                // 37.4 Accents dynamiques des 5 univers (data-ambient-universe) + 5e fond subwoofer + 0 emoji
                document.documentElement.setAttribute("data-theme", "dark");
                window.AmbientThemeManager.theme = "dark";
                const overlayEl = document.getElementById("ambient-mode-overlay");
                window.AmbientThemeManager.setTheme(3, false); // vector_wireframe
                const univAttr3 = overlayEl ? overlayEl.getAttribute("data-ambient-universe") : "";
                const accent3 = overlayEl ? window.getComputedStyle(overlayEl).getPropertyValue("--ambient-accent").trim().toLowerCase() : "";

                window.AmbientThemeManager.setTheme(1, false); // subwoofer
                const univAttr1 = overlayEl ? overlayEl.getAttribute("data-ambient-universe") : "";
                const backdropBg = document.getElementById("ambient-backdrop-image")?.style.backgroundImage || "";
                const subwooferBackdropOk = backdropBg.includes("subwoofer_dark.webp");

                const emojiReAmb = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{23F0}-\u{23FF}]/u;
                const overlayHasNoEmoji = !emojiReAmb.test(overlayEl ? overlayEl.textContent : "");
                const themesHaveNoEmoji = window.AmbientThemeManager.themes.every(t => !emojiReAmb.test(`${t.name} ${t.icon || ""}`));

                assert(
                    "Mode Ambiance — 5 univers à accents dynamiques (data-ambient-universe), fond subwoofer_dark.webp et 0 emoji",
                    window.AmbientThemeManager.themes.length === 5 &&
                    univAttr3 === "vector_wireframe" &&
                    accent3 === "#00ff88" &&
                    univAttr1 === "subwoofer" &&
                    subwooferBackdropOk &&
                    overlayHasNoEmoji &&
                    themesHaveNoEmoji,
                    `len=${window.AmbientThemeManager.themes.length}, u3=${univAttr3} (${accent3}), u1=${univAttr1}, bg='${backdropBg}', noEmoji=${overlayHasNoEmoji && themesHaveNoEmoji}`
                );

                // 37.5 Contraste Mode Clair du popover Déclinaisons Radio
                document.documentElement.setAttribute("data-theme", "light");
                if (window.RadioManager) {
                    const mockSt = { stationuuid: "st-1", name: "FIP", sub_label: "Direct National", sub_label_type: "parent", bitrate: 192 };
                    const mockSt2 = { stationuuid: "st-2", name: "FIP Electro", sub_label: "Electro", sub_label_type: "theme", bitrate: 192 };
                    window.RadioManager.getBouquetForStation = async () => ({ brand: "FIP", mainStation: mockSt, variants: [mockSt, mockSt2] });
                    window.AudioPlayer.isRadioPlaying = true;
                    window.AudioPlayer.currentRadio = mockSt;
                    window.AudioPlayer.isPlaying = true;
                    window.AmbientVisualizer.syncState();
                    await new Promise(r => setTimeout(r, 50));
                }
                const varPop = document.getElementById("ambient-radio-variants-popover");
                if (varPop) varPop.style.display = "flex";
                const popTitleEl = document.querySelector(".ambient-variants-popover-title");
                const popItemNameEl = document.querySelector(".ambient-variants-popover-item:not(.is-active) .ambient-variants-item-name");
                const titleColorLight = popTitleEl ? window.getComputedStyle(popTitleEl).color : "";
                const itemColorLight = popItemNameEl ? window.getComputedStyle(popItemNameEl).color : "";
                if (varPop) varPop.style.display = "none";
                window.AudioPlayer.isRadioPlaying = false;
                window.AudioPlayer.currentRadio = null;
                window.AmbientVisualizer.syncState();

                assert(
                    "Mode Ambiance — Popover Déclinaisons Radio parfaitement lisible en Mode Clair (texte sombre non blanc)",
                    Boolean(titleColorLight && titleColorLight !== "rgb(255, 255, 255)" && itemColorLight && itemColorLight !== "rgb(255, 255, 255)"),
                    `titleColor='${titleColorLight}', itemColor='${itemColorLight}'`
                );

                // 37.6 Boutons Plein écran, Horloge, File d'attente (z-index > 10000) & Bandeau « À suivre » (8 dernières secondes)
                document.documentElement.setAttribute("data-theme", "dark");
                const fsBtnAmb = document.getElementById("ambient-fullscreen-btn");
                const clockBtnAmb = document.getElementById("ambient-clock-btn");
                const clockWidget = document.getElementById("ambient-clock-widget");
                const queueBtnAmb = document.getElementById("ambient-queue-btn");
                const queueDrawerEl = document.getElementById("player-queue-drawer");
                const queueZIndex = queueDrawerEl ? parseInt(window.getComputedStyle(queueDrawerEl).zIndex || "0", 10) : 0;

                const prevClockState = window.AmbientVisualizer.isClockEnabled;
                if (clockBtnAmb) clockBtnAmb.click();
                const toggledClockVis = clockWidget ? (clockWidget.style.display !== "none") : false;
                const clockToggleWorked = (toggledClockVis === !prevClockState);
                if (clockBtnAmb) clockBtnAmb.click(); // Restaurer

                // Test bandeau À suivre : caché à t=30/210, visible à t=205/210 (reste 5s <= 8s)
                window.AmbientVisualizer.updateUpNextBanner(30, 210);
                const upNextPill = document.getElementById("ambient-up-next-pill");
                const hiddenEarly = Boolean(upNextPill && !upNextPill.classList.contains("visible"));
                window.AmbientVisualizer.updateUpNextBanner(205, 210);
                const shownLast8s = Boolean(upNextPill && upNextPill.classList.contains("visible") && upNextPill.textContent.includes("Nightcall"));
                window.AmbientVisualizer.hideUpNextBanner(true);

                assert(
                    "Mode Ambiance — Boutons Plein écran / Horloge / File d'attente (z-index > 10000) & bandeau 'À suivre' (8s)",
                    Boolean(fsBtnAmb && clockBtnAmb && queueBtnAmb) &&
                    queueZIndex > 10000 &&
                    clockToggleWorked &&
                    hiddenEarly &&
                    shownLast8s,
                    `btns=${Boolean(fsBtnAmb && clockBtnAmb && queueBtnAmb)}, queueZ=${queueZIndex}, clockToggle=${clockToggleWorked}, earlyHidden=${hiddenEarly}, last8s=${shownLast8s}`
                );

                // 37.7 Protection PartyLock sur Sortie audio Windows & Égaliseur DSP dans le dock Ambiance
                let unlockPromptsCount = 0;
                window.isPartyLockActive = true;
                if (window.PartyLock) {
                    window.PartyLock.requestUnlock = () => { unlockPromptsCount++; };
                }
                document.getElementById("ambient-audio-output-btn")?.click();
                document.getElementById("ambient-eq-btn")?.click();
                const flyoutBlocked = !window.AudioPlayer.isAudioOutputFlyoutOpen;
                const eqBlocked = !window.AudioPlayer.isEqualizerModalOpen;

                assert(
                    "Mode Ambiance — Protection PartyLock active sur Sortie audio Windows et Égaliseur DSP",
                    unlockPromptsCount === 2 && flyoutBlocked && eqBlocked,
                    `prompts=${unlockPromptsCount}, flyoutBlocked=${flyoutBlocked}, eqBlocked=${eqBlocked}`
                );

                // 37.8 Mode Cinéma Vidéo : clic PiP (380px) <-> center (grand format > 600px + ambient-cinema-center + controls masqués)
                window.isPartyLockActive = false;
                const vDialog = document.getElementById("video-theater-dialog");
                const vPlayerEl = document.getElementById("video-modal-player");
                if (vBackdrop && vDialog && vPlayerEl) {
                    const prevCurrentVid = window.currentModalVideoItem;
                    window.currentModalVideoItem = { title: "Cinema Test", artist: "Daft Punk" };
                    vBackdrop.classList.add("active");
                    window.setVideoAmbientPosition("bottom-center", false);
                    const pipW = vDialog.getBoundingClientRect().width;
                    vDialog.click(); // Doit basculer en 'center' + Mode Cinéma
                    const centerHasClass = vDialog.classList.contains("ambient-pos-center") && document.body.classList.contains("ambient-cinema-center");
                    const controlsRemovedInAmbient = !vPlayerEl.hasAttribute("controls") && vPlayerEl.controls === false;
                    vDialog.style.setProperty("transition", "none", "important");
                    void vDialog.offsetWidth;
                    const centerW = vDialog.getBoundingClientRect().width;
                    vDialog.style.removeProperty("transition");
                    vDialog.click(); // Second clic -> retour PiP bottom-center
                    const backToPip = vDialog.classList.contains("ambient-pos-bottom-center") && !document.body.classList.contains("ambient-cinema-center");
                    vBackdrop.classList.remove("active");
                    window.currentModalVideoItem = prevCurrentVid;
                    window.syncVideoAmbientControls();

                    assert(
                        "Mode Ambiance — Mode Cinéma Vidéo : clic PiP (380px) <-> Grand Format center (> 600px), halo actif & controls natifs retirés",
                        Math.round(pipW) === 380 && centerW > 600 && centerHasClass && controlsRemovedInAmbient && backToPip,
                        `pipW=${Math.round(pipW)}, centerW=${Math.round(centerW)}, cinema=${centerHasClass}, noControls=${controlsRemovedInAmbient}, backToPip=${backToPip}`
                    );
                }
            } finally {
                window.isPartyLockActive = origPartyActive;
                if (window.PartyLock && origRequestUnlock) window.PartyLock.requestUnlock = origRequestUnlock;
                if (window.RadioManager && origGetBouquet) window.RadioManager.getBouquetForStation = origGetBouquet;
                window.isAppFullscreen = origIsFs;
                document.documentElement.setAttribute("data-theme", origThemeMode);
                if (window.AmbientThemeManager) {
                    window.AmbientThemeManager.theme = origThemeMode;
                    window.AmbientThemeManager.setTheme(origThemeIdx, false);
                }
                if (window.AmbientVisualizer) {
                    window.AmbientVisualizer.isClockEnabled = origClockEnabled;
                    try { localStorage.setItem("ytm_ambient_clock_enabled", String(origClockEnabled)); } catch (_) {}
                    if (window.AmbientVisualizer.isActive) window.AmbientVisualizer.exit();
                }
                if (window.AudioPlayer) {
                    window.AudioPlayer.isPlaying = origIsPlaying;
                    window.AudioPlayer.isRadioPlaying = origIsRadio;
                    window.AudioPlayer.currentRadio = origCurrentRadio;
                    window.AudioPlayer.currentAlbum = origCurrentAlbum;
                    window.AudioPlayer.playlist = origPlaylist;
                    window.AudioPlayer.activePlaylist = origActivePlaylist;
                    window.AudioPlayer.currentIndex = origCurrentIndex;
                    window.AudioPlayer.repeatMode = origRepeatMode;
                    window.AudioPlayer.userQueue = origUserQueue;
                }
            }
        }
