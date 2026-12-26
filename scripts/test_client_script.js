(async () => {
    try {
        const results = [];
        function assert(name, condition, details = "") {
            results.push({ name, pass: Boolean(condition), details });
        }

        // ==========================================
        // 1. Tests ICONS_SVG & Core Socle
        // ==========================================
        assert("ICONS_SVG présent", typeof window.ICONS_SVG === "object" && window.ICONS_SVG !== null);
        assert("ICONS_SVG info/success/warning/danger", 
            window.ICONS_SVG && 
            Boolean(window.ICONS_SVG.info) && 
            Boolean(window.ICONS_SVG.success) && 
            Boolean(window.ICONS_SVG.warning) && 
            Boolean(window.ICONS_SVG.danger)
        );

        // ==========================================
        // 2. Tests Utils
        // ==========================================
        assert("escapeHtml", typeof window.escapeHtml === "function");
        const escaped = window.escapeHtml ? window.escapeHtml("<b>\"Hello\" & 'World'</b>") : "";
        assert("escapeHtml résultat correct", escaped === "&lt;b&gt;&quot;Hello&quot; &amp; &#039;World&#039;&lt;/b&gt;", escaped);

        assert("cleanArtistName", typeof window.cleanArtistName === "function");
        const cleaned = window.cleanArtistName ? window.cleanArtistName("Daft Punk - Topic") : "";
        assert("cleanArtistName résultat correct", cleaned === "Daft Punk", cleaned);

        assert("formatTime", typeof window.formatTime === "function");
        const formatted = window.formatTime ? window.formatTime(135) : "";
        assert("formatTime résultat correct", formatted === "2:15", formatted);

        assert("isPlaylistUrlOrItem", typeof window.isPlaylistUrlOrItem === "function");
        const isPl = window.isPlaylistUrlOrItem ? window.isPlaylistUrlOrItem(null, "https://music.youtube.com/playlist?list=PLtest") : false;
        const isOlak = window.isPlaylistUrlOrItem ? window.isPlaylistUrlOrItem(null, "https://music.youtube.com/playlist?list=OLAK5uy_test") : true;
        assert("isPlaylistUrlOrItem playlist standard", isPl === true);
        assert("isPlaylistUrlOrItem album officiel OLAK", isOlak === false);

        assert("triggerBackNavigation", typeof window.triggerBackNavigation === "function");
        assert("syncPlayerControlsHeight", typeof window.syncPlayerControlsHeight === "function");
        assert("handleCoverError", typeof window.handleCoverError === "function");
        assert("browseFolder", typeof window.browseFolder === "function");
        assert("updateEditorTypeToggleUI", typeof window.updateEditorTypeToggleUI === "function");

        // ==========================================
        // 3. Tests Modals & Toasts
        // ==========================================
        assert("showModalAlert", typeof window.showModalAlert === "function");
        assert("showModalConfirm", typeof window.showModalConfirm === "function");
        assert("showModalPrompt", typeof window.showModalPrompt === "function");
        assert("showModalChoice3", typeof window.showModalChoice3 === "function");
        assert("isCustomModalOpen", typeof window.isCustomModalOpen === "function");
        assert("showToast", typeof window.showToast === "function");
        assert("showSyncToast", typeof window.showSyncToast === "function");

        // Test d'émission Toast
        window.showToast("Test Toast Etape 3", "info", 3000);
        const toastContainer = document.getElementById("toast-container");
        const toastEl = toastContainer ? toastContainer.querySelector(".toast") : null;
        assert("Toast injecté dans le DOM", Boolean(toastEl));

        // ==========================================
        // 4. Tests WebSocket & Sync Watch
        // ==========================================
        assert("setupWebSocket", typeof window.setupWebSocket === "function");
        assert("handleWsEvent", typeof window.handleWsEvent === "function");
        assert("renderQueue", typeof window.renderQueue === "function");
        assert("appendLogLine", typeof window.appendLogLine === "function");
        assert("updateProgress", typeof window.updateProgress === "function");
        assert("triggerLibrarySync", typeof window.triggerLibrarySync === "function");
        assert("setDownloadTabWorking", typeof window.setDownloadTabWorking === "function");
        assert("updateTempTabBadge", typeof window.updateTempTabBadge === "function");
        assert("updateSyncWatchIndicator", typeof window.updateSyncWatchIndicator === "function");
        assert("setupSyncWatchIndicator", typeof window.setupSyncWatchIndicator === "function");

        // ==========================================
        // 5. Tests Ambient (Synthwave & AmbientManager)
        // ==========================================
        assert("AmbientThemeManager présent", typeof window.AmbientThemeManager === "object" && window.AmbientThemeManager !== null);
        assert("SynthwaveVisualizer alias présent", window.SynthwaveVisualizer === window.AmbientThemeManager);
        assert("AmbientThemeManager themes disponibles", Array.isArray(window.AmbientThemeManager?.themes) && window.AmbientThemeManager.themes.length > 0);
        assert("setupSynthwaveVisualizer", typeof window.setupSynthwaveVisualizer === "function");
        assert("ScreenWakeLockManager présent", typeof window.ScreenWakeLockManager === "object" && window.ScreenWakeLockManager !== null);
        assert("AmbientVisualizer présent", typeof window.AmbientVisualizer === "object" && window.AmbientVisualizer !== null);
        assert("setupAmbientMode", typeof window.setupAmbientMode === "function");

        // ==========================================
        // 6. Tests Playlists (UserPlaylists)
        // ==========================================
        assert("UserPlaylists présent", typeof window.UserPlaylists === "object" && window.UserPlaylists !== null);
        assert("UserPlaylists.loadAndRenderPlaylists", typeof window.UserPlaylists?.loadAndRenderPlaylists === "function");
        assert("UserPlaylists.renderGrid", typeof window.UserPlaylists?.renderGrid === "function");
        assert("UserPlaylists.openDetail", typeof window.UserPlaylists?.openDetail === "function");
        assert("UserPlaylists.closeDetail", typeof window.UserPlaylists?.closeDetail === "function");
        assert("openAddToPlaylistModal", typeof window.openAddToPlaylistModal === "function");
        assert("setupUserPlaylists", typeof window.setupUserPlaylists === "function");

        // ==========================================
        // 7. Tests Extras: Settings & Modales Système
        // ==========================================
        assert("openSettingsModal", typeof window.openSettingsModal === "function");
        assert("closeSettingsModal", typeof window.closeSettingsModal === "function");
        assert("switchSettingsSubtab", typeof window.switchSettingsSubtab === "function");
        assert("loadConfiguration", typeof window.loadConfiguration === "function");
        assert("setupSettings", typeof window.setupSettings === "function");
        assert("setupAppReset", typeof window.setupAppReset === "function");
        assert("setupTrayNoticeModal", typeof window.setupTrayNoticeModal === "function");
        assert("setupCloseConfirmModal", typeof window.setupCloseConfirmModal === "function");
        assert("setupFloatingFullscreen", typeof window.setupFloatingFullscreen === "function");

        // ==========================================
        // 8. Tests Extras: SleepTimer
        // ==========================================
        assert("SleepTimer présent", typeof window.SleepTimer === "object" && window.SleepTimer !== null);
        assert("SleepTimer.start", typeof window.SleepTimer?.start === "function");
        assert("SleepTimer.clear", typeof window.SleepTimer?.clear === "function");
        assert("openSleepTimerModal", typeof window.openSleepTimerModal === "function");
        assert("closeSleepTimerModal", typeof window.closeSleepTimerModal === "function");
        assert("setupSleepTimerModal", typeof window.setupSleepTimerModal === "function");

        // ==========================================
        // 9. Tests Extras: PartyLock
        // ==========================================
        assert("PartyLock présent", typeof window.PartyLock === "object" && window.PartyLock !== null);
        assert("PartyLock.requestUnlock", typeof window.PartyLock?.requestUnlock === "function");
        assert("PartyLock.init", typeof window.PartyLock?.init === "function");

        // ==========================================
        // 10. Tests Extras: UserGuide & WelcomeWizard
        // ==========================================
        assert("setupUserGuideModal", typeof window.setupUserGuideModal === "function");
        assert("openWelcomeWizard", typeof window.openWelcomeWizard === "function");
        assert("closeWelcomeWizard", typeof window.closeWelcomeWizard === "function");
        assert("setupWelcomeWizard", typeof window.setupWelcomeWizard === "function");

        // ==========================================
        // 11. Tests Workshop: Workbench (Canopy Drawer & Navigation)
        // ==========================================
        assert("openWorkshopDrawer", typeof window.openWorkshopDrawer === "function");
        assert("closeWorkshopDrawer", typeof window.closeWorkshopDrawer === "function");
        assert("toggleWorkshopDrawer", typeof window.toggleWorkshopDrawer === "function");
        assert("switchWorkflowTab", typeof window.switchWorkflowTab === "function");
        assert("enterPlayerMode", typeof window.enterPlayerMode === "function");
        assert("exitPlayerMode", typeof window.exitPlayerMode === "function");
        assert("setupTabs", typeof window.setupTabs === "function");
        assert("switchTab", typeof window.switchTab === "function");
        assert("isWorkshopDrawerOpen défini", typeof window.isWorkshopDrawerOpen === "boolean");

        // ==========================================
        // 12. Tests Workshop: Search & Preview
        // ==========================================
        assert("setupSearch", typeof window.setupSearch === "function");
        assert("setupAlbumPreview", typeof window.setupAlbumPreview === "function");
        assert("openAlbumPreview", typeof window.openAlbumPreview === "function");

        // ==========================================
        // 13. Tests Workshop: Download & File d'attente
        // ==========================================
        assert("downloadItemFromSearch", typeof window.downloadItemFromSearch === "function");
        assert("setupDownloadForm", typeof window.setupDownloadForm === "function");
        assert("isYouTubeUrl", typeof window.isYouTubeUrl === "function");
        assert("isYouTubeUrl test valid", window.isYouTubeUrl("https://music.youtube.com/watch?v=dQw4w9WgXcQ") === true);

        // ==========================================
        // 14. Tests Editor: Reconstitution d'Album
        // ==========================================
        assert("isReconstituteModalOpen", typeof window.isReconstituteModalOpen === "function");
        assert("enqueuePendingMissingAlbum", typeof window.enqueuePendingMissingAlbum === "function");
        assert("processNextPendingMissingAlbum", typeof window.processNextPendingMissingAlbum === "function");
        assert("setupReconstituteModal", typeof window.setupReconstituteModal === "function");
        assert("openReconstituteModal", typeof window.openReconstituteModal === "function");
        assert("submitReconstitution", typeof window.submitReconstitution === "function");

        // ==========================================
        // 15. Tests Editor: Tag Editor (Kid3 & Métadonnées)
        // ==========================================
        assert("loadCollectionAlbumsForEditor", typeof window.loadCollectionAlbumsForEditor === "function");
        assert("setupEditorActions", typeof window.setupEditorActions === "function");
        assert("refreshAlbumNavList", typeof window.refreshAlbumNavList === "function");
        assert("updateAlbumNavUI", typeof window.updateAlbumNavUI === "function");
        assert("captureCurrentEditorDraft", typeof window.captureCurrentEditorDraft === "function");
        assert("saveCurrentEditorDraft", typeof window.saveCurrentEditorDraft === "function");
        assert("clearCurrentEditorDraft", typeof window.clearCurrentEditorDraft === "function");
        assert("updateEditorDirtyUI", typeof window.updateEditorDirtyUI === "function");
        assert("markEditorDirty", typeof window.markEditorDirty === "function");
        assert("clearEditorDirty", typeof window.clearEditorDirty === "function");
        assert("navPrevAlbum", typeof window.navPrevAlbum === "function");
        assert("navNextAlbum", typeof window.navNextAlbum === "function");
        assert("resetEditorState", typeof window.resetEditorState === "function");
        assert("updateEditorInteractiveState", typeof window.updateEditorInteractiveState === "function");
        assert("verifyAndValidateEditorActiveAlbum", typeof window.verifyAndValidateEditorActiveAlbum === "function");
        assert("ensureLibraryTagSuggestions", typeof window.ensureLibraryTagSuggestions === "function");
        assert("populateTagSuggestionsDatalists", typeof window.populateTagSuggestionsDatalists === "function");
        assert("updateEditorAlbumsDatalist", typeof window.updateEditorAlbumsDatalist === "function");
        assert("updateCollectionMatchBadges", typeof window.updateCollectionMatchBadges === "function");
        assert("setupEditorDirtyTracking", typeof window.setupEditorDirtyTracking === "function");
        assert("loadAlbumInEditor", typeof window.loadAlbumInEditor === "function");
        assert("updateEditorSourceModeUI", typeof window.updateEditorSourceModeUI === "function");
        assert("updateEditorVideoModeUI", typeof window.updateEditorVideoModeUI === "function");
        assert("releaseMediaHandlesForPath", typeof window.releaseMediaHandlesForPath === "function");
        assert("setupEditorMusicBrainzAndGenre", typeof window.setupEditorMusicBrainzAndGenre === "function");
        assert("setupEditorExportActions", typeof window.setupEditorExportActions === "function");
        assert("updateEditorBadgePreview", typeof window.updateEditorBadgePreview === "function");
        assert("initGenreBatchUI", typeof window.initGenreBatchUI === "function");
        assert("setGenreBatchScope", typeof window.setGenreBatchScope === "function");
        assert("loadGenreBatchAlbums", typeof window.loadGenreBatchAlbums === "function");
        assert("applyGenreBatch", typeof window.applyGenreBatch === "function");
        assert("applyBatchTags", typeof window.applyBatchTags === "function");
        assert("batchDetectOfficialYears", typeof window.batchDetectOfficialYears === "function");
        assert("initCoversGalleryUI", typeof window.initCoversGalleryUI === "function");
        assert("loadCoversGalleryAlbums", typeof window.loadCoversGalleryAlbums === "function");
        assert("renderCoversGallery", typeof window.renderCoversGallery === "function");
        assert("openCoverSearchModalForAlbum", typeof window.openCoverSearchModalForAlbum === "function");

        // ==========================================
        // 16. Tests Library: Library Manager & Corbeille
        // ==========================================
        assert("setupLibrary", typeof window.setupLibrary === "function");
        assert("loadLibrary", typeof window.loadLibrary === "function");
        assert("loadExternalTempAlbums", typeof window.loadExternalTempAlbums === "function");
        assert("promptAndConfigureLibrary", typeof window.promptAndConfigureLibrary === "function");
        assert("autoConfigureAndScanLibrary", typeof window.autoConfigureAndScanLibrary === "function");
        assert("updateSmartExportUIState", typeof window.updateSmartExportUIState === "function");
        assert("updateEditorExportUIState", typeof window.updateEditorExportUIState === "function");
        assert("confirmDeleteCollectionItem", typeof window.confirmDeleteCollectionItem === "function");
        assert("setupCollectionTree", typeof window.setupCollectionTree === "function");
        assert("loadAndRenderCollectionTree", typeof window.loadAndRenderCollectionTree === "function");
        assert("renderCollectionTree", typeof window.renderCollectionTree === "function");

        // ==========================================
        // 17. Tests Player: AudioPlayer, Presets & DSP
        // ==========================================
        assert("AudioPlayer présent", typeof window.AudioPlayer === "object" && window.AudioPlayer !== null);
        assert("AudioPlayer.init", typeof window.AudioPlayer?.init === "function");
        assert("AudioPlayer.play", typeof window.AudioPlayer?.play === "function");
        assert("AudioPlayer.togglePlayPause", typeof window.AudioPlayer?.togglePlayPause === "function");
        assert("AudioPlayer.playNext", typeof window.AudioPlayer?.playNext === "function");
        assert("AudioPlayer.playPrev", typeof window.AudioPlayer?.playPrev === "function");
        assert("AudioPlayer.setVolume", typeof window.AudioPlayer?.setVolume === "function");
        assert("AudioPlayer.toggleMute", typeof window.AudioPlayer?.toggleMute === "function");
        assert("AudioPlayer.setupAudioContext", typeof window.AudioPlayer?.setupAudioContext === "function");
        assert("AudioPlayer.openEqualizerModal", typeof window.AudioPlayer?.openEqualizerModal === "function");
        assert("AudioPlayer.closeEqualizerModal", typeof window.AudioPlayer?.closeEqualizerModal === "function");
        assert("AudioPlayer.loadAndRenderVideosCatalog", typeof window.AudioPlayer?.loadAndRenderVideosCatalog === "function");
        assert("AudioPlayer.loadAndRenderAllCatalog", typeof window.AudioPlayer?.loadAndRenderAllCatalog === "function");
        assert("setupAudioPlayer", typeof window.setupAudioPlayer === "function");
        assert("playTrack", typeof window.playTrack === "function");
        assert("playOnlineAlbumFromItem", typeof window.playOnlineAlbumFromItem === "function");
        assert("EQ_PRESETS présent", typeof window.EQ_PRESETS === "object" && window.EQ_PRESETS !== null);
        assert("EQ_PRESETS.flat", typeof window.EQ_PRESETS?.flat === "object");
        assert("AudioFader présent", typeof window.AudioFader === "object" && window.AudioFader !== null);
        assert("AudioFader.fadeIn", typeof window.AudioFader?.fadeIn === "function");
        assert("AudioPlayer.setLoudness", typeof window.AudioPlayer?.setLoudness === "function");
        assert("AudioPlayer.initAudioOutputDevices", typeof window.AudioPlayer?.initAudioOutputDevices === "function");
        assert("AudioPlayer.setAudioOutputDevice", typeof window.AudioPlayer?.setAudioOutputDevice === "function");
        assert("AudioPlayer.savePlaybackSession", typeof window.AudioPlayer?.savePlaybackSession === "function");
        assert("AudioPlayer.restoreSavedPlaybackSession", typeof window.AudioPlayer?.restoreSavedPlaybackSession === "function");
        assert("AudioPlayer.playQueueTrack", typeof window.AudioPlayer?.playQueueTrack === "function");
        assert("AudioPlayer.enqueueTrack", typeof window.AudioPlayer?.enqueueTrack === "function");
        assert("AudioPlayer.setView", typeof window.AudioPlayer?.setView === "function");
        assert("AudioPlayer.navigateToCurrentlyPlaying", typeof window.AudioPlayer?.navigateToCurrentlyPlaying === "function");
        assert("AudioPlayer.loadLibraryData", typeof window.AudioPlayer?.loadLibraryData === "function");
        assert("AudioPlayer.renderAlbumsGrid", typeof window.AudioPlayer?.renderAlbumsGrid === "function");
        assert("AudioPlayer.openAlbumDetail", typeof window.AudioPlayer?.openAlbumDetail === "function");
        assert("AudioPlayer.renderAllView", typeof window.AudioPlayer?.renderAllView === "function");
        assert("AudioPlayer.playTrackInAllCollection", typeof window.AudioPlayer?.playTrackInAllCollection === "function");
        assert("AudioPlayer.performUnifiedSearch", typeof window.AudioPlayer?.performUnifiedSearch === "function");
        assert("AudioPlayer.globalSearchQuery string", typeof window.AudioPlayer?.globalSearchQuery === "string");
        assert("AudioPlayer.renderVideosGrid", typeof window.AudioPlayer?.renderVideosGrid === "function");
        assert("AudioPlayer.loadAndRenderConcertsCatalog", typeof window.AudioPlayer?.loadAndRenderConcertsCatalog === "function");
        assert("AudioPlayer.renderPlayerTab", typeof window.AudioPlayer?.renderPlayerTab === "function");
        assert("AudioPlayer.releaseAlbumHandle", typeof window.AudioPlayer?.releaseAlbumHandle === "function");
        assert("AudioPlayer.playEntireCollection", typeof window.AudioPlayer?.playEntireCollection === "function");
        assert("AudioPlayer.playUserPlaylist", typeof window.AudioPlayer?.playUserPlaylist === "function");
        assert("AudioPlayer.getEffectiveCurrentTrack", typeof window.AudioPlayer?.getEffectiveCurrentTrack === "function");
        assert("AudioPlayer.isTrackCurrentlyPlaying", typeof window.AudioPlayer?.isTrackCurrentlyPlaying === "function");

        // ==========================================
        // 18. Tests Video: Lecteur Vidéo Clip & Moteur Audio
        // ==========================================
        assert("VideoAudioManager présent", typeof window.VideoAudioManager === "object" && window.VideoAudioManager !== null);
        assert("VideoAudioManager.init", typeof window.VideoAudioManager?.init === "function");
        assert("setupVideoModal", typeof window.setupVideoModal === "function");
        assert("closeVideoModal", typeof window.closeVideoModal === "function");
        assert("reopenVideoModal", typeof window.reopenVideoModal === "function");
        assert("syncAudioPlayerWithVideo", typeof window.syncAudioPlayerWithVideo === "function");
        assert("openVideoModal", typeof window.openVideoModal === "function");
        assert("openLocalVideoModal", typeof window.openLocalVideoModal === "function");

        // ==========================================
        // 19. Tests Player: Raccourcis Clavier & Molette
        // ==========================================
        assert("setupPlayerShortcutsAndWheel", typeof window.setupPlayerShortcutsAndWheel === "function");

        // ==========================================
        // 20. Tests Core: I18n & Locales JSON (FR / EN)
        // ==========================================
        assert("window.I18n présent", typeof window.I18n === "object" && window.I18n !== null);
        assert("window.t présent", typeof window.t === "function");
        assert("window.I18n.loadLocale présent", typeof window.I18n?.loadLocale === "function");
        const enLoc = await window.I18n.loadLocale("en");
        assert("en.json exact entries >= 1700", Boolean(enLoc && enLoc.exact && Object.keys(enLoc.exact).length >= 1700), String(enLoc && enLoc.exact ? Object.keys(enLoc.exact).length : 0));
        assert("en.json patterns >= 160", Boolean(enLoc && Array.isArray(enLoc.patterns) && enLoc.patterns.length >= 160), String(enLoc && enLoc.patterns ? enLoc.patterns.length : 0));
        assert("en.json substrings >= 50", Boolean(enLoc && Array.isArray(enLoc.substrings) && enLoc.substrings.length >= 50), String(enLoc && enLoc.substrings ? enLoc.substrings.length : 0));
        assert("en.json userGuideHtml chargé", typeof enLoc?.userGuideHtml === "string" && enLoc.userGuideHtml.length > 10000);

        const prevLangPref = localStorage.getItem("soundstash_language");
        try {
            await window.I18n.setLanguage("en", false);
            assert("I18n EN exact", window.t("Radios Web") === "Web Radios", window.t("Radios Web"));
            assert("I18n EN regex dynamique", window.t("3 déclinaisons") === "3 declinations", window.t("3 déclinaisons"));
            assert("I18n EN substring composite", window.t("📂 Emplacement : C:\\Music") === "📂 Location: C:\\Music", window.t("📂 Emplacement : C:\\Music"));
            assert("I18n EN Guide Utilisateur actif", document.getElementById("user-guide-content")?.dataset.langActive === "en");

            await window.I18n.setLanguage("fr", false);
            assert("I18n FR restauration exacte", window.t("Radios Web") === "Radios Web", window.t("Radios Web"));
            assert("I18n FR Guide Utilisateur restauré", document.getElementById("user-guide-content")?.dataset.langActive === "fr");
        } finally {
            if (prevLangPref === null) {
                localStorage.removeItem("soundstash_language");
            } else {
                localStorage.setItem("soundstash_language", prevLangPref);
            }
            window.I18n.applyLanguageToDOM();
        }

        // ==========================================
        // 21. Tests DOM: Fragments HTML Partials Assemblés
        // ==========================================
        const partialWitnessIds = [
            "tab-search",
            "tab-editor",
            "settings-modal-backdrop",
            "video-modal-backdrop",
            "player-equalizer-modal",
            "ambient-mode-overlay",
            "user-guide-modal-backdrop",
            "collection-edit-modal-backdrop"
        ];
        partialWitnessIds.forEach((id) => {
            assert(`DOM partial #${id} présent`, Boolean(document.getElementById(id)));
        });
        assert("Aucun @include résiduel dans le HTML", !document.documentElement.innerHTML.includes("@include partials/"));

        // ==========================================
        // 22. Tests Player: Mode Mix Local (Offline Auto-Queue & I18n)
        // ==========================================
        assert("LocalMixManager présent", typeof window.LocalMixManager === "object" && window.LocalMixManager !== null);
        assert("LocalMix DOM panneau tiroir présent", Boolean(document.getElementById("queue-local-mix-panel")));
        assert("LocalMix DOM boutons présent", Boolean(document.getElementById("mini-player-mix-btn") && document.getElementById("btn-local-mix-toggle") && document.getElementById("cfg-local-mix-profile")));
        assert("LocalMix état initial OFF", window.LocalMixManager.state.enabled === false);

        const profRes = await fetch("/api/mix/profiles");
        const profData = await profRes.json();
        assert("API /api/mix/profiles retourne 3 profils", profRes.ok && Array.isArray(profData.profiles) && profData.profiles.length === 3, String(profData?.profiles?.length));

        const nextRes = await fetch("/api/mix/next", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ profile: "balanced", count: 2, seed_track: { title: "Test", artist: "Artist" } })
        });
        const nextData = await nextRes.json();
        assert("API /api/mix/next répond proprement", nextRes.ok && nextData && nextData.success === true && Array.isArray(nextData.tracks));

        const savedQueue = (window.AudioPlayer.userQueue || []).slice();
        const savedRepeat = window.AudioPlayer.repeatMode;
        const savedRadio = window.AudioPlayer.isRadioPlaying;
        const savedDrawer = window.AudioPlayer.isQueueDrawerOpen;
        const savedMixState = Object.assign({}, window.LocalMixManager.state);
        try {
            window.LocalMixManager.setEnabled(true, { silent: true, keepRepeat: true });
            window.AudioPlayer.repeatMode = "one";
            assert("LocalMix suspendu si repeat-one", window.LocalMixManager.getSuspensionReason() === "repeat");
            window.AudioPlayer.repeatMode = "none";
            window.AudioPlayer.isRadioPlaying = true;
            assert("LocalMix suspendu si radio active", window.LocalMixManager.getSuspensionReason() === "radio");
            window.AudioPlayer.isRadioPlaying = false;

            window.LocalMixManager.setProfile("rediscovery", { skipBackend: true, noRegenerate: true });
            assert("LocalMix changement de profil", window.LocalMixManager.state.profile === "rediscovery");

            window.AudioPlayer.userQueue = [
                { title: "Manual Track", artist: "Manual Artist", album: "Manual Album", filepath: "C:\\M\\m1.mp3", autoMix: false },
                {
                    title: "Auto Track",
                    artist: "Auto Artist",
                    album: "Auto Album",
                    filepath: "C:\\M\\a1.mp3",
                    autoMix: true,
                    autoMixReason: { code: "rediscovery_unplayed", genre_match: "exact", genre: "Rock", year: 2005, year_diff: 2, play_signal: "unplayed", play_count: 0, days_since_last_play: null, fallback_tier: 0, score: 91.2 }
                }
            ];
            window.AudioPlayer.isQueueDrawerOpen = true;
            window.AudioPlayer.renderQueueDrawer();
            const badgeEl = document.querySelector("#queue-priority-list .queue-automix-badge");
            const reasonEl = document.querySelector("#queue-priority-list .queue-item-mix-reason");
            assert("LocalMix badge rendu dans le tiroir", Boolean(badgeEl));
            assert("LocalMix motif traduit FR", Boolean(reasonEl && reasonEl.textContent.includes("Jamais écouté")), reasonEl ? reasonEl.textContent : "");

            await window.I18n.setLanguage("en", false);
            const reasonEn = document.querySelector("#queue-priority-list .queue-item-mix-reason");
            assert("LocalMix motif traduit EN à chaud", Boolean(reasonEn && reasonEn.textContent.includes("Never played")), reasonEn ? reasonEn.textContent : "");
            await window.I18n.setLanguage("fr", false);

            assert("LocalMix promotion manuelle", window.LocalMixManager.promoteToManual(1) === true && window.AudioPlayer.userQueue[1].autoMix === false);
            window.AudioPlayer.userQueue[1].autoMix = true;
            const removed = window.LocalMixManager.clearAutoTracks({ silent: true });
            assert("LocalMix purge auto préserve les pistes manuelles", removed === 1 && window.AudioPlayer.userQueue.length === 1 && window.AudioPlayer.userQueue[0].title === "Manual Track");

            // Vérification absence totale du menu contextuel clic droit
            assert("LocalMix sans menu contextuel DOM", !document.getElementById("local-mix-context-menu"));
            assert("LocalMix sans _bindContextMenu", typeof window.LocalMixManager._bindContextMenu === "undefined");
            const btnHtml = window.LocalMixManager.buildStartMixButtonHtml("test-cls");
            assert("LocalMix buildStartMixButtonHtml icône SVG", btnHtml.includes("btn-track-start-mix") && btnHtml.includes("<svg") && btnHtml.includes("Démarrer un mix depuis ce titre"), btnHtml);

            // Vérification bouton icône dans la carte En cours du tiroir de file
            const prevCurTrack = window.AudioPlayer.currentQueueTrack;
            const prevFromQueue = window.AudioPlayer.currentTrackIsFromQueue;
            window.AudioPlayer.currentTrackIsFromQueue = true;
            window.AudioPlayer.currentQueueTrack = { title: "Local Seed", artist: "Seed Artist", album: "Seed Album", filepath: "C:\\M\\seed.mp3", type: "audio" };
            window.AudioPlayer.renderQueueDrawer();
            assert("LocalMix bouton icône sur #queue-current-card", Boolean(document.querySelector("#queue-current-card .btn-queue-current-mix.btn-track-start-mix")));
            window.AudioPlayer.currentQueueTrack = prevCurTrack;
            window.AudioPlayer.currentTrackIsFromQueue = prevFromQueue;

            // Vérification respect strict de PartyLock (Mode Soirée)
            const prevLock = window.isPartyLockActive;
            const prevRequestUnlock = window.PartyLock ? window.PartyLock.requestUnlock : null;
            let lockPrompts = 0;
            try {
                window.isPartyLockActive = true;
                window.AudioPlayer.currentTrackIsFromQueue = true;
                window.AudioPlayer.currentQueueTrack = { title: "Local Seed", artist: "Seed Artist", album: "Seed Album", filepath: "C:\\M\\seed.mp3", type: "audio" };
                if (window.PartyLock) {
                    window.PartyLock.requestUnlock = () => { lockPrompts++; };
                }
                const enabledBefore = window.LocalMixManager.state.enabled;
                const profileBefore = window.LocalMixManager.state.profile;
                window.AudioPlayer.userQueue = [
                    { title: "Auto Locked", artist: "Art", album: "Alb", filepath: "C:\\M\\al.mp3", autoMix: true }
                ];
                window.LocalMixManager.toggleEnabled();
                window.LocalMixManager.setProfile("faithful");
                window.LocalMixManager.clearAutoTracks();
                window.LocalMixManager.promoteToManual(0);
                await window.LocalMixManager.startMixFromTrack({ title: "Seed", artist: "A", filepath: "C:\\M\\s.mp3" });
                assert(
                    "LocalMix bloqué sous PartyLock",
                    lockPrompts === 5
                        && window.LocalMixManager.state.enabled === enabledBefore
                        && window.LocalMixManager.state.profile === profileBefore
                        && window.AudioPlayer.userQueue.length === 1
                        && window.AudioPlayer.userQueue[0].autoMix === true,
                    `prompts=${lockPrompts}`
                );
            } finally {
                window.isPartyLockActive = prevLock;
                window.AudioPlayer.currentQueueTrack = prevCurTrack;
                window.AudioPlayer.currentTrackIsFromQueue = prevFromQueue;
                if (window.PartyLock && prevRequestUnlock) {
                    window.PartyLock.requestUnlock = prevRequestUnlock;
                }
            }

            // 22.b — Synchronisation automatique de « En cours d'écoute » lors du passage à un autre album
            const prevAlbum = window.AudioPlayer.currentAlbum;
            const prevPlaylist = (window.AudioPlayer.playlist || []).slice();
            const prevActivePlaylist = (window.AudioPlayer.activePlaylist || []).slice();
            const prevActiveAlbumPath = window.AudioPlayer.activeAlbumPath;
            const prevCtx = window.AudioPlayer.playbackContext;
            const prevView = window.AudioPlayer.currentView;
            const prevSingleSeed = window.AudioPlayer._localMixSingleSeed;
            const prevCurIndex = window.AudioPlayer.currentIndex;
            const prevIsPlaying = window.AudioPlayer.isPlaying;
            const prevIsUserPl = window.AudioPlayer.isUserPlaylistActive;
            const prevCache = window.AudioPlayer.albumInfoCache;
            try {
                if (!window.AudioPlayer.albumInfoCache) window.AudioPlayer.albumInfoCache = new Map();
                const albAPath = "C:\\FakeLib\\ACDC\\Back In Black";
                const albBPath = "C:\\FakeLib\\Queen\\A Night at the Opera";
                window.AudioPlayer.albumInfoCache.set(albBPath, {
                    album_name: "A Night at the Opera",
                    album_artist: "Queen",
                    year: "1975",
                    genre: "Rock",
                    tracks: [
                        { title: "Death on Two Legs", artist: "Queen", track_number: 1, duration: "3:43", filepath: albBPath + "\\01.m4a", format: "M4A" },
                        { title: "Bohemian Rhapsody", artist: "Queen", track_number: 11, duration: "5:55", filepath: albBPath + "\\11.m4a", format: "M4A" }
                    ]
                });
                window.AudioPlayer.currentAlbum = { title: "Back In Black", artist: "AC/DC", year: "1980", genre: "Hard Rock", path: albAPath, is_collection: true };
                window.AudioPlayer.playlist = [{ title: "Hells Bells", artist: "AC/DC", album: "Back In Black", album_path: albAPath, filepath: albAPath + "\\01.m4a", path: albAPath + "\\01.m4a", format: "M4A" }];
                window.AudioPlayer.activePlaylist = window.AudioPlayer.playlist.slice();
                window.AudioPlayer.activeAlbumPath = albAPath;
                window.AudioPlayer.currentIndex = 0;
                window.AudioPlayer.currentView = "albums";
                window.AudioPlayer.isUserPlaylistActive = false;

                const mixTrackB = {
                    title: "Bohemian Rhapsody",
                    artist: "Queen",
                    album: "A Night at the Opera",
                    album_path: albBPath,
                    year: "1975",
                    genre: "Rock",
                    filepath: albBPath + "\\11.m4a",
                    path: albBPath + "\\11.m4a",
                    format: "M4A",
                    stream_url: "/api/audio/stream-local?path=fake",
                    autoMix: true
                };
                window.AudioPlayer.currentTrackIsFromQueue = true;
                window.AudioPlayer.currentQueueTrack = mixTrackB;
                window.AudioPlayer.syncNowPlayingAlbumForTrack(mixTrackB);

                const npTitle = document.getElementById("player-track-title")?.textContent || "";
                const npArtist = document.getElementById("player-track-artist")?.textContent || "";
                const npRows = document.querySelectorAll("#player-tracklist-container .player-track-item");
                const npActiveRow = document.querySelector("#player-tracklist-container .player-track-item.active .player-track-item-title");
                assert(
                    "NowPlaying synchronisé sur le nouvel album sans changer d'onglet ni écraser la playlist",
                    window.AudioPlayer.currentView === "albums"
                        && window.AudioPlayer.nowPlayingDisplayAlbum?.title === "A Night at the Opera"
                        && window.AudioPlayer.currentAlbum?.title === "Back In Black"
                        && npTitle === "A Night at the Opera"
                        && npArtist === "Queen"
                        && npRows.length === 2
                        && npActiveRow?.textContent === "Bohemian Rhapsody",
                    `view=${window.AudioPlayer.currentView}, disp=${window.AudioPlayer.nowPlayingDisplayAlbum?.title}, cur=${window.AudioPlayer.currentAlbum?.title}, alb=${npTitle}, rows=${npRows.length}, active=${npActiveRow?.textContent}`
                );

                // 22.b2 — Séparation affichage Now Playing vs playlist multi-albums (playNext continue la playlist sans rester coincé)
                const albCPath = "C:\\FakeLib\\DaftPunk\\Discovery";
                window.AudioPlayer.albumInfoCache.set(albAPath, {
                    album_name: "Back In Black",
                    album_artist: "AC/DC",
                    year: "1980",
                    genre: "Hard Rock",
                    tracks: [
                        { title: "Hells Bells", artist: "AC/DC", track_number: 1, duration: "5:12", filepath: albAPath + "\\01.m4a", format: "M4A" },
                        { title: "Shoot to Thrill", artist: "AC/DC", track_number: 2, duration: "5:17", filepath: albAPath + "\\02.m4a", format: "M4A" }
                    ]
                });
                window.AudioPlayer.albumInfoCache.set(albCPath, {
                    album_name: "Discovery",
                    album_artist: "Daft Punk",
                    year: "2001",
                    genre: "Electronic",
                    tracks: [
                        { title: "One More Time", artist: "Daft Punk", track_number: 1, duration: "5:20", filepath: albCPath + "\\01.m4a", format: "M4A" }
                    ]
                });
                const prevAudioPlay = window.AudioPlayer.audio ? window.AudioPlayer.audio.play : null;
                const prevAudioLoad = window.AudioPlayer.audio ? window.AudioPlayer.audio.load : null;
                const prevShuffle = window.AudioPlayer.isShuffle;
                const prevDispAlb = window.AudioPlayer.nowPlayingDisplayAlbum;
                const prevDispTrks = window.AudioPlayer.nowPlayingDisplayTracks;
                try {
                    if (window.AudioPlayer.audio) {
                        window.AudioPlayer.audio.play = () => Promise.resolve();
                        window.AudioPlayer.audio.load = () => {};
                    }
                    window.LocalMixManager.setEnabled(false, { silent: true });
                    window.AudioPlayer.userQueue = [];
                    window.AudioPlayer._localMixSingleSeed = false;
                    window.AudioPlayer.isShuffle = false;
                    window.AudioPlayer.isUserPlaylistActive = true;
                    window.AudioPlayer.currentView = "all";
                    window.AudioPlayer.currentAlbum = { title: "Ma Playlist Test", artist: "Playlist Mixte", path: "playlist:test-multi", is_playlist: true, is_collection: true };
                    window.AudioPlayer.activeAlbumPath = "playlist:test-multi";
                    window.AudioPlayer.playlist = [
                        { title: "Hells Bells", artist: "AC/DC", album: "Back In Black", album_path: albAPath, filepath: albAPath + "\\01.m4a", path: albAPath + "\\01.m4a", format: "M4A", stream_url: "/api/audio/stream-local?path=a1" },
                        { title: "Bohemian Rhapsody", artist: "Queen", album: "A Night at the Opera", album_path: albBPath, filepath: albBPath + "\\11.m4a", path: albBPath + "\\11.m4a", format: "M4A", stream_url: "/api/audio/stream-local?path=b11" },
                        { title: "One More Time", artist: "Daft Punk", album: "Discovery", album_path: albCPath, filepath: albCPath + "\\01.m4a", path: albCPath + "\\01.m4a", format: "M4A", stream_url: "/api/audio/stream-local?path=c1" }
                    ];
                    window.AudioPlayer.activePlaylist = window.AudioPlayer.playlist.slice();
                    window.AudioPlayer.playbackContext = { album: window.AudioPlayer.currentAlbum, playlist: window.AudioPlayer.playlist.slice(), currentIndex: 0 };

                    window.AudioPlayer.playTrackAtIndex(0);
                    const step0Ok = window.AudioPlayer.nowPlayingDisplayAlbum?.title === "Back In Black"
                        && window.AudioPlayer.playlist.length === 3
                        && window.AudioPlayer.currentView === "all";

                    window.AudioPlayer.playNext();
                    const step1Ok = window.AudioPlayer.currentIndex === 1
                        && window.AudioPlayer.nowPlayingDisplayAlbum?.title === "A Night at the Opera"
                        && document.getElementById("player-track-title")?.textContent === "A Night at the Opera"
                        && window.AudioPlayer.playlist.length === 3
                        && window.AudioPlayer.currentAlbum?.path === "playlist:test-multi"
                        && window.AudioPlayer.currentView === "all";

                    window.AudioPlayer.playNext();
                    const step2Ok = window.AudioPlayer.currentIndex === 2
                        && window.AudioPlayer.nowPlayingDisplayAlbum?.title === "Discovery"
                        && document.getElementById("player-track-title")?.textContent === "Discovery"
                        && window.AudioPlayer.playlist.length === 3;

                    assert(
                        "playNext en playlist multi-albums rafraîchit NowPlaying à chaque piste sans casser la suite",
                        step0Ok && step1Ok && step2Ok,
                        `s0=${step0Ok}, s1=${step1Ok}, s2=${step2Ok}, idx=${window.AudioPlayer.currentIndex}, disp=${window.AudioPlayer.nowPlayingDisplayAlbum?.title}`
                    );

                    // 22.b3 — Bascule vers « En cours d'écoute » hors onglet « Tout », maintien sur « Tout » depuis « Tout »
                    const prevCatReady = window.AudioPlayer.isCatalogReady;
                    const prevPlayerMode = typeof isPlayerModeActive !== "undefined" ? isPlayerModeActive : false;
                    if (typeof enterPlayerMode === "function") enterPlayerMode();
                    window.AudioPlayer.isUserPlaylistActive = false;
                    window.AudioPlayer.setView("albums");
                    await window.AudioPlayer.loadAlbum(albAPath, { autoPlay: true, startTrackIndex: 0, isCollection: true, switchView: false });
                    assert(
                        "Lecture audio depuis onglet Albums bascule vers En cours d'écoute",
                        window.AudioPlayer.currentView === "now-playing",
                        `view=${window.AudioPlayer.currentView}`
                    );

                    // 22.b4 — Barre « Catalogue Intégral » sticky dans l'onglet « Tout » + maintien sur « Tout »
                    const prevCatalog = window.AudioPlayer.allCatalog;
                    const allPane = document.getElementById("player-view-all");
                    const allCont = document.getElementById("player-all-container");
                    try {
                        const fakeAlbums = [];
                        for (let k = 0; k < 14; k++) {
                            fakeAlbums.push({
                                title: `Sticky Album ${k}`,
                                artist: `Artist ${k}`,
                                year: "2000",
                                genre: "Rock",
                                path: `C:\\FakeSticky\\A${k}`,
                                cover_url: "/static/placeholder-cover.svg",
                                tracks: [
                                    { title: `Track ${k}-1`, artist: `Artist ${k}`, track_number: 1, duration: "3:30", filepath: `C:\\FakeSticky\\A${k}\\01.m4a`, format: "M4A" },
                                    { title: `Track ${k}-2`, artist: `Artist ${k}`, track_number: 2, duration: "3:45", filepath: `C:\\FakeSticky\\A${k}\\02.m4a`, format: "M4A" }
                                ]
                            });
                        }
                        window.AudioPlayer.allCatalog = { albums: fakeAlbums, total_albums: fakeAlbums.length, total_tracks: fakeAlbums.length * 2 };
                        window.AudioPlayer.isCatalogReady = true;
                        window.AudioPlayer.setView("all");
                        window.AudioPlayer.renderAllView(true);

                        await window.AudioPlayer.loadAlbum(albBPath, { autoPlay: true, startTrackIndex: 0, isCollection: true, switchView: false });
                        assert(
                            "Lecture audio depuis onglet Tout reste sur Tout",
                            window.AudioPlayer.currentView === "all",
                            `view=${window.AudioPlayer.currentView}`
                        );

                        const bannerEl = document.querySelector("#player-view-all .player-all-catalog-banner");
                        const cs = bannerEl ? window.getComputedStyle(bannerEl) : null;
                        window.scrollTo(0, 500);
                        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                        const bRect = bannerEl ? bannerEl.getBoundingClientRect() : null;
                        assert(
                            "Barre Catalogue Intégral est position: sticky et reste visible après scroll",
                            Boolean(bannerEl && cs && cs.position === "sticky" && bRect && bRect.height > 0 && bRect.top >= 0 && bRect.bottom <= window.innerHeight),
                            `pos=${cs?.position}, h=${bRect?.height}, top=${bRect?.top}, bottom=${bRect?.bottom}, vh=${window.innerHeight}`
                        );
                        window.scrollTo(0, 0);
                    } finally {
                        window.AudioPlayer.allCatalog = prevCatalog;
                        window.AudioPlayer.isCatalogReady = prevCatReady;
                        if (allCont) allCont.innerHTML = "";
                        if (allPane) allPane.style.display = "none";
                        if (window.AudioPlayer.audio) {
                            try { window.AudioPlayer.audio.removeAttribute("src"); window.AudioPlayer.audio.load(); } catch (_) {}
                        }
                        if (!prevPlayerMode && typeof exitPlayerMode === "function") exitPlayerMode();
                    }
                } finally {
                    if (window.AudioPlayer.audio && prevAudioPlay) window.AudioPlayer.audio.play = prevAudioPlay;
                    if (window.AudioPlayer.audio && prevAudioLoad) window.AudioPlayer.audio.load = prevAudioLoad;
                    window.AudioPlayer.isShuffle = prevShuffle;
                    window.AudioPlayer.nowPlayingDisplayAlbum = prevDispAlb;
                    window.AudioPlayer.nowPlayingDisplayTracks = prevDispTrks;
                    window.AudioPlayer.currentTrackIsFromQueue = true;
                    window.AudioPlayer.currentQueueTrack = mixTrackB;
                    window.AudioPlayer.syncNowPlayingAlbumForTrack(mixTrackB);
                }

                // 22.c — Modale de confirmation non-disruptive lors d'une tentative d'interruption du Mix local
                window.LocalMixManager.setEnabled(true, { silent: true, keepRepeat: true });
                window.AudioPlayer._localMixSingleSeed = true;
                window.AudioPlayer.isPlaying = true;
                window.AudioPlayer.userQueue = [
                    { title: "Auto Next 1", artist: "Art 1", album: "Alb 1", filepath: "C:\\M\\an1.m4a", autoMix: true },
                    { title: "Manual Queued", artist: "Art 2", album: "Alb 2", filepath: "C:\\M\\mq1.m4a", autoMix: false }
                ];

                assert("LocalMix isActiveMixSession détecte la session active", window.LocalMixManager.isActiveMixSession() === true);

                let actionExecuted = 0;
                const modalBackdrop = document.getElementById("custom-modal-backdrop");
                const modalConfirmBtn = document.getElementById("modal-btn-confirm");
                const modalCancelBtn = document.getElementById("modal-btn-cancel");

                // 1) Déclenchement → modale ouverte, lecture et mix intactes, double déclenchement ignoré
                const pCancel = window.LocalMixManager.confirmInterruptIfNeeded(() => { actionExecuted++; });
                const pDup = window.LocalMixManager.confirmInterruptIfNeeded(() => { actionExecuted += 10; });
                assert(
                    "Modale Mix ouverte sans couper la lecture ni modifier la file",
                    modalBackdrop?.classList.contains("active") === true
                        && window.AudioPlayer.isPlaying === true
                        && window.AudioPlayer.currentQueueTrack?.title === "Bohemian Rhapsody"
                        && window.LocalMixManager.state.enabled === true
                        && window.AudioPlayer.userQueue.length === 2
                        && actionExecuted === 0
                );
                assert("Double clic ignoré pendant modale ouverte", (await pDup) === false);

                // 2) Annulation → mix et lecture inchangés
                modalCancelBtn.click();
                const cancelRes = await pCancel;
                await new Promise(r => setTimeout(r, 230));
                assert(
                    "Annulation modale conserve Mix actif et piste inchangée",
                    cancelRes === false
                        && actionExecuted === 0
                        && window.LocalMixManager.state.enabled === true
                        && window.AudioPlayer.userQueue.length === 2
                        && window.AudioPlayer.currentQueueTrack?.title === "Bohemian Rhapsody"
                );

                // 3) Fermeture via clic extérieur (backdrop) → annule aussi proprement
                const pBackdrop = window.LocalMixManager.confirmInterruptIfNeeded(() => { actionExecuted++; });
                assert("Modale réouverte pour test clic backdrop", modalBackdrop?.classList.contains("active") === true);
                modalBackdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                const backdropRes = await pBackdrop;
                await new Promise(r => setTimeout(r, 230));
                assert("Clic extérieur annule la modale Mix", backdropRes === false && actionExecuted === 0 && window.LocalMixManager.state.enabled === true);

                // 4) Action non-destructive (+ File) et navigation interne (playNext) ne déclenchent PAS la modale
                const qLenBefore = window.AudioPlayer.userQueue.length;
                window.AudioPlayer.enqueueTrack({ title: "Added Track", artist: "A", filepath: "C:\\M\\add.m4a", path: "C:\\M\\add.m4a" }, { title: "Alb", artist: "A", path: "C:\\M" }, false);
                assert(
                    "+ File n'ouvre pas la modale et ajoute directement à la file",
                    !modalBackdrop?.classList.contains("active")
                        && window.AudioPlayer.userQueue.length === qLenBefore + 1
                        && window.LocalMixManager.state.enabled === true
                );

                // Navigation interne dans la file (playNext) ne déclenche pas la modale
                const origPlayQueueTrack = window.AudioPlayer.playQueueTrack;
                let advancedTrack = null;
                window.AudioPlayer.playQueueTrack = (t) => { advancedTrack = t; };
                try {
                    window.AudioPlayer.playNext();
                } finally {
                    window.AudioPlayer.playQueueTrack = origPlayQueueTrack;
                }
                assert(
                    "playNext (navigation file) n'ouvre pas la modale",
                    !modalBackdrop?.classList.contains("active") && advancedTrack?.title === "Added Track",
                    `advanced=${advancedTrack?.title}`
                );
                // Remettre une piste auto dans la file pour la suite des assertions
                window.AudioPlayer.userQueue.unshift({ title: "Auto Next 1", artist: "Art 1", album: "Alb 1", filepath: "C:\\M\\an1.m4a", autoMix: true });

                // Point d'entrée réel loadAlbum(autoPlay: true) ouvre la modale sans changer d'album tant que non confirmé
                window.AudioPlayer.loadAlbum(albAPath, { autoPlay: true, switchView: false });
                assert(
                    "loadAlbum(autoPlay) déclenche la modale sans couper le mix",
                    modalBackdrop?.classList.contains("active") === true
                        && window.AudioPlayer.nowPlayingDisplayAlbum?.title === "A Night at the Opera"
                        && window.LocalMixManager.state.enabled === true
                );
                modalCancelBtn.click();
                await new Promise(r => setTimeout(r, 230));
                assert("loadAlbum annulé laisse l'album actif inchangé", window.AudioPlayer.nowPlayingDisplayAlbum?.title === "A Night at the Opera");

                // 5) Confirmation « Remplacer le mix » garde Mix ON
                let replaceRan = 0;
                const pReplace = window.LocalMixManager.confirmInterruptIfNeeded(() => { replaceRan++; }, { isStartNewMix: true });
                assert("Modale remplacement affiche libellé Remplacer", modalConfirmBtn?.textContent === "Remplacer le mix", modalConfirmBtn?.textContent);
                modalConfirmBtn.click();
                const replaceRes = await pReplace;
                await new Promise(r => setTimeout(r, 230));
                assert("Confirmation remplacement garde LocalMix ON", replaceRes === true && replaceRan === 1 && window.LocalMixManager.state.enabled === true);

                // 6) Confirmation « Couper le mix et lire » passe Mix OFF, purge autoMix (garde manuelles) et exécute l'action
                const pConfirm = window.LocalMixManager.confirmInterruptIfNeeded(() => { actionExecuted++; });
                assert("Modale coupure affiche libellé Couper le mix et lire", modalConfirmBtn?.textContent === "Couper le mix et lire", modalConfirmBtn?.textContent);
                modalConfirmBtn.click();
                const confirmRes = await pConfirm;
                await new Promise(r => setTimeout(r, 230));
                assert(
                    "Confirmation coupe Mix, purge autoMix et lance la nouvelle action",
                    confirmRes === true
                        && actionExecuted === 1
                        && window.LocalMixManager.state.enabled === false
                        && window.LocalMixManager.getAutoTrackCount() === 0
                        && window.AudioPlayer.userQueue.some(t => t.title === "Manual Queued"),
                    `res=${confirmRes}, act=${actionExecuted}, en=${window.LocalMixManager.state.enabled}, auto=${window.LocalMixManager.getAutoTrackCount()}, q=${window.AudioPlayer.userQueue.length}`
                );

                // 22.d — Affinage boutons Mix : état grisé sans piste, zéro redémarrage sur piste en cours, confirmation désactivation + reprise album
                const origFetchBatch = window.LocalMixManager._fetchMixBatch;
                const origPlayTrkAtIdx = window.AudioPlayer.playTrackAtIndex;
                const origAudioLoad2 = window.AudioPlayer.audio ? window.AudioPlayer.audio.load : null;
                let loadCalled = 0;
                let playedIndexAfterReanchor = -1;
                try {
                    // 1) État inactif / grisé quand aucune piste locale n'est chargée (et en mode radio)
                    window.AudioPlayer.currentAlbum = null;
                    window.AudioPlayer.playlist = [];
                    window.AudioPlayer.activePlaylist = [];
                    window.AudioPlayer.currentTrackIsFromQueue = false;
                    window.AudioPlayer.currentQueueTrack = null;
                    window.AudioPlayer.isRadioPlaying = false;
                    window.LocalMixManager.setEnabled(false, { silent: true });
                    window.LocalMixManager.syncUI();

                    const miniMixBtn = document.getElementById("mini-player-mix-btn");
                    const mainMixBtn = document.getElementById("player-btn-local-mix");
                    const drawerToggleBtn = document.getElementById("btn-local-mix-toggle");
                    window.LocalMixManager.toggleEnabled();
                    assert(
                        "Boutons Mix grisés/disabled sans piste locale active et clic sans effet",
                        Boolean(miniMixBtn?.disabled && mainMixBtn?.disabled && drawerToggleBtn?.disabled)
                            && miniMixBtn.classList.contains("is-disabled-no-track")
                            && window.LocalMixManager.state.enabled === false
                    );

                    // En mode radio : également désactivés même si une piste locale existait
                    window.AudioPlayer.isRadioPlaying = true;
                    window.LocalMixManager.syncUI();
                    assert(
                        "Boutons Mix grisés/disabled en mode radio",
                        Boolean(miniMixBtn?.disabled && mainMixBtn?.disabled && drawerToggleBtn?.disabled)
                    );
                    window.AudioPlayer.isRadioPlaying = false;

                    // 2) Clic Mix sur la piste DÉJÀ en lecture (zéro redémarrage, currentTime préservé, file autoMix remplie)
                    const albReanchorPath = "C:\\FakeLib\\ReanchorBand\\GreatAlbum";
                    const albReanchorTracks = [
                        { title: "Track One", artist: "ReanchorBand", album: "GreatAlbum", album_path: albReanchorPath, track_number: 1, duration: "3:20", filepath: albReanchorPath + "\\01.m4a", path: albReanchorPath + "\\01.m4a", format: "M4A", stream_url: "/api/audio/stream-local?path=r1" },
                        { title: "Track Two", artist: "ReanchorBand", album: "GreatAlbum", album_path: albReanchorPath, track_number: 2, duration: "4:10", filepath: albReanchorPath + "\\02.m4a", path: albReanchorPath + "\\02.m4a", format: "M4A", stream_url: "/api/audio/stream-local?path=r2" },
                        { title: "Track Three", artist: "ReanchorBand", album: "GreatAlbum", album_path: albReanchorPath, track_number: 3, duration: "3:50", filepath: albReanchorPath + "\\03.m4a", path: albReanchorPath + "\\03.m4a", format: "M4A", stream_url: "/api/audio/stream-local?path=r3" }
                    ];
                    window.AudioPlayer.albumInfoCache.set(albReanchorPath, {
                        album_name: "GreatAlbum",
                        album_artist: "ReanchorBand",
                        year: "1998",
                        genre: "Rock",
                        tracks: albReanchorTracks
                    });
                    window.AudioPlayer.currentAlbum = { title: "GreatAlbum", artist: "ReanchorBand", year: "1998", genre: "Rock", path: albReanchorPath, is_collection: true };
                    window.AudioPlayer.activeAlbumPath = albReanchorPath;
                    window.AudioPlayer.playlist = albReanchorTracks.slice();
                    window.AudioPlayer.activePlaylist = albReanchorTracks.slice();
                    window.AudioPlayer.currentIndex = 1; // Track Two en cours
                    window.AudioPlayer.currentTrack = albReanchorTracks[1];
                    window.AudioPlayer.currentTrackIsFromQueue = false;
                    window.AudioPlayer.currentQueueTrack = null;
                    window.AudioPlayer.isPlaying = true;
                    window.AudioPlayer.isShuffle = false;
                    window.AudioPlayer.userQueue = [
                        { title: "Manual Keep", artist: "M", album: "MA", filepath: "C:\\M\\mk.m4a", autoMix: false }
                    ];
                    if (window.AudioPlayer.audio) {
                        window.AudioPlayer.audio.load = () => { loadCalled++; };
                    }
                    let fakeTime = 42.5;
                    const origDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
                    if (window.AudioPlayer.audio) {
                        Object.defineProperty(window.AudioPlayer.audio, "currentTime", {
                            configurable: true,
                            get: () => fakeTime,
                            set: (v) => { fakeTime = v; }
                        });
                    }
                    window.LocalMixManager._fetchMixBatch = async () => {
                        const batch = [
                            { title: "Mix Auto 1", artist: "Other 1", album: "OA1", filepath: "C:\\M\\ma1.m4a", autoMix: true },
                            { title: "Mix Auto 2", artist: "Other 2", album: "OA2", filepath: "C:\\M\\ma2.m4a", autoMix: true }
                        ];
                        window.AudioPlayer.userQueue.push(...batch);
                        window.AudioPlayer.updateQueueBadges();
                        return batch;
                    };

                    window.LocalMixManager.syncUI();
                    assert("Boutons Mix réactivés dès qu'une piste locale est active", !miniMixBtn?.disabled && !mainMixBtn?.disabled && !drawerToggleBtn?.disabled);

                    await window.LocalMixManager.startMixFromTrack(albReanchorTracks[1], window.AudioPlayer.currentAlbum, { silentSwitchView: true });
                    assert(
                        "Mix sur la piste déjà en cours : zéro redémarrage, currentTime préservé et file autoMix remplie",
                        loadCalled === 0
                            && fakeTime === 42.5
                            && window.LocalMixManager.state.enabled === true
                            && window.LocalMixManager.getAutoTrackCount() === 2
                            && window.AudioPlayer.userQueue.some(t => t.title === "Manual Keep"),
                        `loadCalled=${loadCalled}, t=${fakeTime}, en=${window.LocalMixManager.state.enabled}, auto=${window.LocalMixManager.getAutoTrackCount()}`
                    );

                    // 3) Clic centre de contrôle Mix ON → OFF : modale de confirmation sans coupure
                    window.AudioPlayer.currentView = "albums";
                    const pDisableCancel = window.LocalMixManager.requestDisableWithConfirm();
                    assert(
                        "Désactivation Mix ouvre la modale sans couper ni désactiver avant validation",
                        modalBackdrop?.classList.contains("active") === true
                            && modalConfirmBtn?.textContent === "Désactiver le mix"
                            && window.LocalMixManager.state.enabled === true
                            && fakeTime === 42.5
                            && loadCalled === 0
                    );
                    modalCancelBtn.click();
                    await pDisableCancel;
                    await new Promise(r => setTimeout(r, 230));
                    assert("Annulation désactivation laisse Mix ON et file intacte", window.LocalMixManager.state.enabled === true && window.LocalMixManager.getAutoTrackCount() === 2);

                    // 4) Confirmation désactivation : passe Mix OFF, purge autoMix, garde manuelles, ré-ancre sur l'album en cours (index 1 = Track Two)
                    // Simuler que la piste courante provenait de la file Mix (autoMix) pour valider le ré-ancrage complet
                    window.AudioPlayer.currentTrackIsFromQueue = true;
                    window.AudioPlayer.currentQueueTrack = Object.assign({}, albReanchorTracks[1], { autoMix: true });
                    window.AudioPlayer.currentAlbum = { title: "Autre Album Initial", artist: "Old", path: "C:\\Old\\Alb", is_collection: true };
                    window.AudioPlayer.playlist = [];
                    window.AudioPlayer.syncNowPlayingAlbumForTrack(window.AudioPlayer.currentQueueTrack);

                    const pDisableConfirm = window.LocalMixManager.requestDisableWithConfirm();
                    modalConfirmBtn.click();
                    await pDisableConfirm;
                    await new Promise(r => setTimeout(r, 230));
                    assert(
                        "Confirmation désactivation coupe Mix sans coupure audio, purge autoMix, garde manuelles et ré-ancre sur l'album",
                        window.LocalMixManager.state.enabled === false
                            && window.LocalMixManager.getAutoTrackCount() === 0
                            && window.AudioPlayer.userQueue.length === 1
                            && window.AudioPlayer.userQueue[0].title === "Manual Keep"
                            && loadCalled === 0
                            && fakeTime === 42.5
                            && window.AudioPlayer.currentTrackIsFromQueue === false
                            && window.AudioPlayer.currentAlbum?.title === "GreatAlbum"
                            && window.AudioPlayer.currentIndex === 1
                            && window.AudioPlayer.playlist.length === 3,
                        `en=${window.LocalMixManager.state.enabled}, auto=${window.LocalMixManager.getAutoTrackCount()}, alb=${window.AudioPlayer.currentAlbum?.title}, idx=${window.AudioPlayer.currentIndex}`
                    );

                    // 5) Reprise après désactivation : piste manuelle d'abord, puis piste suivante de l'album (index 2 = Track Three)
                    window.AudioPlayer.userQueue = [];
                    window.AudioPlayer.playTrackAtIndex = (idx) => { playedIndexAfterReanchor = idx; };
                    window.AudioPlayer.playNext();
                    assert(
                        "playNext après désactivation du Mix enchaîne sur la piste suivante de l'album en cours",
                        playedIndexAfterReanchor === 2,
                        `nextIdx=${playedIndexAfterReanchor}`
                    );

                    // 6) Clic centre de contrôle Mix OFF → ON sur piste active : même logique sans coupure et sans changer d'onglet
                    window.AudioPlayer.currentView = "albums";
                    window.LocalMixManager.toggleEnabled();
                    await new Promise(r => setTimeout(r, 40));
                    assert(
                        "Centre de contrôle Mix OFF -> ON active sans coupure, sans changer d'onglet et remplit autoMix",
                        window.LocalMixManager.state.enabled === true
                            && window.AudioPlayer.currentView === "albums"
                            && loadCalled === 0
                            && fakeTime === 42.5
                            && window.LocalMixManager.getAutoTrackCount() === 2,
                        `en=${window.LocalMixManager.state.enabled}, view=${window.AudioPlayer.currentView}, load=${loadCalled}, auto=${window.LocalMixManager.getAutoTrackCount()}`
                    );

                    if (window.AudioPlayer.audio && origDesc) {
                        delete window.AudioPlayer.audio.currentTime;
                    }
                } finally {
                    window.LocalMixManager._fetchMixBatch = origFetchBatch;
                    window.AudioPlayer.playTrackAtIndex = origPlayTrkAtIdx;
                    if (window.AudioPlayer.audio && origAudioLoad2) window.AudioPlayer.audio.load = origAudioLoad2;
                    if (window.AudioPlayer.audio) delete window.AudioPlayer.audio.currentTime;
                }
            } finally {
                window.AudioPlayer.currentAlbum = prevAlbum;
                window.AudioPlayer.playlist = prevPlaylist;
                window.AudioPlayer.activePlaylist = prevActivePlaylist;
                window.AudioPlayer.activeAlbumPath = prevActiveAlbumPath;
                window.AudioPlayer.playbackContext = prevCtx;
                window.AudioPlayer.currentView = prevView;
                window.AudioPlayer._localMixSingleSeed = prevSingleSeed;
                window.AudioPlayer.currentIndex = prevCurIndex;
                window.AudioPlayer.isPlaying = prevIsPlaying;
                window.AudioPlayer.isUserPlaylistActive = prevIsUserPl;
                window.AudioPlayer.currentTrackIsFromQueue = prevFromQueue;
                window.AudioPlayer.currentQueueTrack = prevCurTrack;
                if (prevCache) window.AudioPlayer.albumInfoCache = prevCache;
                window.AudioPlayer.renderPlayerTab();
            }
        } finally {
            window.AudioPlayer.userQueue = savedQueue;
            window.AudioPlayer.repeatMode = savedRepeat;
            window.AudioPlayer.isRadioPlaying = savedRadio;
            window.AudioPlayer.isQueueDrawerOpen = savedDrawer;
            Object.assign(window.LocalMixManager.state, savedMixState);
            window.LocalMixManager._savePrefs();
            window.LocalMixManager.syncUI();
            window.AudioPlayer.updateQueueBadges();
        }

        // ===================================================
        // 23. ISOLATION DES PLAYLISTS, EXPORT PLAYLIST & SUPPRESSION API PROPRE
        // ===================================================
        let tempPlId = null;
        try {
            const createPlRes = await fetch("/api/playlists", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: "__Sandbox_Test_Playlist__", description: "Temporary sandbox test" })
            });
            const createPlData = await createPlRes.json();
            tempPlId = createPlData?.playlist?.id || createPlData?.id || null;
            assert("API POST /api/playlists (sandbox) crée une playlist", Boolean(createPlRes.ok && tempPlId), JSON.stringify(createPlData));

            // 23.b — Source Playlists dans « Ajouter du contenu » (modale d'export) + API resolve-playlist
            assert("window.Exporter.addPlaylistToExport exposé", Boolean(window.Exporter && typeof window.Exporter.addPlaylistToExport === "function"));
            const plTabBtn = document.querySelector('#export-picker-source-tabs .export-picker-source-tab[data-source="playlists"]');
            assert("Onglet source Playlists présent dans la modale Export", Boolean(plTabBtn));

            if (tempPlId) {
                const resolveRes = await fetch(`/api/export/resolve-playlist/${encodeURIComponent(tempPlId)}`);
                const resolveData = await resolveRes.json();
                assert(
                    "API GET /api/export/resolve-playlist/{id} répond proprement pour playlist vide",
                    resolveRes.ok && resolveData.playlist_id === tempPlId && resolveData.total_items === 0
                );

                // Ouvrir le picker et vérifier la présence de la playlist dans l'onglet Playlists
                await window.openExportItemPicker();
                plTabBtn.click();
                const plCard = document.querySelector(`#export-picker-modal-list .export-picker-playlist-card[data-playlist-id="${tempPlId}"]`);
                const plCardBtn = plCard ? plCard.querySelector(".btn-add-playlist") : null;
                assert("Playlist visible dans le sélecteur Export (désactivée si vide)", Boolean(plCard && plCardBtn && plCardBtn.disabled === true));
                const pickerClose = document.getElementById("export-picker-modal-close-btn");
                if (pickerClose) pickerClose.click();
                await new Promise(r => setTimeout(r, 220));
            }

            // 23.c — Bouton « Exporter » dans la fiche détail d'une playlist (vide vs non vide + PartyLock)
            const exportDetailBtn = document.getElementById("btn-export-playlist");
            assert("Bouton #btn-export-playlist présent dans la fiche détail playlist", Boolean(exportDetailBtn));

            if (window.UserPlaylists && exportDetailBtn) {
                const savedDetailPl = window.UserPlaylists.currentDetailPlaylist;
                const savedCart = window.Exporter.getCart();
                try {
                    // Cas 1 : Playlist vide -> bouton désactivé
                    window.UserPlaylists.renderDetail({
                        id: tempPlId || "pl_empty",
                        name: "Playlist Vide",
                        description: "",
                        items: [],
                        items_count: 0,
                        audio_count: 0,
                        video_count: 0,
                        total_duration_str: "0:00",
                        is_smart: false
                    });
                    assert("Bouton Exporter désactivé sur playlist vide", exportDetailBtn.disabled === true);

                    // Cas 2 : Playlist non vide -> bouton actif
                    window.UserPlaylists.renderDetail({
                        id: tempPlId || "pl_nonempty",
                        name: "Playlist Exportable",
                        description: "",
                        items: [{ id: "i1", type: "audio", title: "Track 1", artist: "Artist 1", path: "C:\\Fake\\01.m4a", duration_str: "3:00" }],
                        items_count: 1,
                        audio_count: 1,
                        video_count: 0,
                        total_duration_str: "3:00",
                        is_smart: false
                    });
                    assert("Bouton Exporter actif sur playlist non vide", exportDetailBtn.disabled === false);

                    // Cas 3 : Respect strict de PartyLock lors de addPlaylistToExport
                    const prevPLock = window.isPartyLockActive;
                    const prevUnlockFn = window.PartyLock ? window.PartyLock.requestUnlock : null;
                    let exportLockPrompts = 0;
                    try {
                        window.isPartyLockActive = true;
                        if (window.PartyLock) window.PartyLock.requestUnlock = () => { exportLockPrompts++; };
                        const lockRes = await window.Exporter.addPlaylistToExport(tempPlId || "pl_nonempty", { openExportTab: true });
                        assert("addPlaylistToExport bloqué sous PartyLock", lockRes?.blockedByPartyLock === true && exportLockPrompts === 1);
                    } finally {
                        window.isPartyLockActive = prevPLock;
                        if (window.PartyLock && prevUnlockFn) window.PartyLock.requestUnlock = prevUnlockFn;
                    }

                    // Cas 4 : Ajout au panier + bascule vers l'onglet Exportation (via mock fetch resolve-playlist)
                    const origFetch = window.fetch;
                    const origOpenWorkshop = window.openWorkshopDrawer;
                    let openedTab = null;
                    window.openWorkshopDrawer = (tabId) => { openedTab = tabId; };
                    window.fetch = async (url, init) => {
                        if (typeof url === "string" && url.includes("/api/export/resolve-playlist/mock_pl_export")) {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    playlist_id: "mock_pl_export",
                                    name: "Playlist Hybride",
                                    is_smart: false,
                                    cover_url: "",
                                    total_items: 3,
                                    audio_count: 2,
                                    video_count: 1,
                                    missing_count: 0,
                                    duplicates_skipped: 0,
                                    estimated_size_bytes: 123456,
                                    estimated_size_mb: 0.1,
                                    items: []
                                })
                            };
                        }
                        return origFetch(url, init);
                    };
                    try {
                        window.clearExportCart();
                        const addRes = await window.Exporter.addPlaylistToExport("mock_pl_export", { openExportTab: true });
                        const cartNow = window.Exporter.getCart();
                        assert(
                            "addPlaylistToExport ajoute la playlist au panier et bascule vers tab-export",
                            addRes?.success === true
                                && addRes?.added === true
                                && openedTab === "tab-export"
                                && cartNow.length === 1
                                && cartNow[0].type === "playlist"
                                && cartNow[0].playlist_id === "mock_pl_export",
                            `res=${JSON.stringify(addRes)}, tab=${openedTab}, cartLen=${cartNow.length}`
                        );
                        // Dédoublonnage panier : deuxième appel n'ajoute pas de doublon
                        const addRes2 = await window.Exporter.addPlaylistToExport("mock_pl_export", { openExportTab: false });
                        assert("addPlaylistToExport dédoublonne si playlist déjà dans le panier", addRes2?.success === true && addRes2?.added === false && window.Exporter.getCart().length === 1);
                    } finally {
                        window.fetch = origFetch;
                        window.openWorkshopDrawer = origOpenWorkshop;
                        window.clearExportCart();
                        if (savedCart.length > 0) window.addToExportCart(savedCart, { silent: true });
                    }
                } finally {
                    window.UserPlaylists.currentDetailPlaylist = savedDetailPl;
                }
            }
        } finally {
            if (tempPlId) {
                const delRes = await fetch(`/api/playlists/${encodeURIComponent(tempPlId)}`, { method: "DELETE" });
                const checkRes = await fetch(`/api/playlists/${encodeURIComponent(tempPlId)}`);
                assert("API DELETE /api/playlists/{id} supprime proprement sans résidu", delRes.ok && checkRes.status === 404);
            }
        }

        // 24. Vérification Authentification YouTube intégrée Electron (bridge preload, UI, PartyLock, i18n)
        const hasAuthBridge = Boolean(
            window.soundstashAuth
            && typeof window.soundstashAuth.openYouTubeLogin === "function"
            && typeof window.soundstashAuth.refreshYouTubeCookies === "function"
            && typeof window.soundstashAuth.clearYouTubeSession === "function"
        );
        assert("Bridge IPC preload window.soundstashAuth exposé (3 méthodes)", hasAuthBridge);

        const btnYtLogin = document.getElementById("btn-cfg-yt-login");
        const btnYtRefresh = document.getElementById("btn-cfg-yt-refresh");
        const manualAccordion = document.getElementById("cfg-cookies-manual-accordion");
        const btnManualImport = document.getElementById("btn-cfg-cookies-import");
        const btnManualTest = document.getElementById("btn-cfg-cookies-test");
        const btnManualFolder = document.getElementById("btn-cfg-cookies-open-folder");
        const btnManualRemove = document.getElementById("btn-cfg-cookies-remove");
        assert("Boutons connexion/rafraîchissement YouTube présents dans le DOM", Boolean(btnYtLogin && btnYtRefresh));
        assert(
            "Accordéon méthode manuelle et boutons secours cookies.txt préservés",
            Boolean(manualAccordion && btnManualImport && btnManualTest && btnManualFolder && btnManualRemove)
        );

        if (typeof window.syncElectronYouTubeAuthVisibility === "function" && btnYtLogin && btnYtRefresh) {
            window.syncElectronYouTubeAuthVisibility(false);
            assert(
                "Visibilité Electron sans session : login affiché, refresh masqué",
                btnYtLogin.style.display === "inline-flex" && btnYtRefresh.style.display === "none"
            );
            window.syncElectronYouTubeAuthVisibility(true);
            assert(
                "Visibilité Electron avec session : login et refresh affichés",
                btnYtLogin.style.display === "inline-flex" && btnYtRefresh.style.display === "inline-flex"
            );
            window.syncElectronYouTubeAuthVisibility(false);
        }

        if (typeof window.handleYouTubeElectronLogin === "function" && typeof window.handleYouTubeElectronRefresh === "function") {
            const origPartyActive = window.isPartyLockActive;
            const origPartyReq = window.PartyLock ? window.PartyLock.requestUnlock : null;
            let partyLockCalls = 0;
            try {
                window.isPartyLockActive = true;
                if (window.PartyLock) {
                    window.PartyLock.requestUnlock = () => { partyLockCalls++; };
                }
                const r1 = await window.handleYouTubeElectronLogin();
                const r2 = await window.handleYouTubeElectronRefresh();
                assert(
                    "Auth YouTube bloquée sous PartyLock (login + refresh)",
                    r1?.blockedByPartyLock === true && r2?.blockedByPartyLock === true && partyLockCalls === 2,
                    `r1=${JSON.stringify(r1)}, r2=${JSON.stringify(r2)}, calls=${partyLockCalls}`
                );
            } finally {
                window.isPartyLockActive = origPartyActive;
                if (window.PartyLock && origPartyReq) {
                    window.PartyLock.requestUnlock = origPartyReq;
                }
            }
        }

        if (hasAuthBridge) {
            const refNoSession = await window.soundstashAuth.refreshYouTubeCookies();
            assert(
                "IPC refreshYouTubeCookies renvoie not_logged_in sans session",
                refNoSession && refNoSession.ok === false && refNoSession.reason === "not_logged_in",
                JSON.stringify(refNoSession)
            );
            const clearRes = await window.soundstashAuth.clearYouTubeSession();
            assert("IPC clearYouTubeSession répond ok:true dans le sandbox", clearRes && clearRes.ok === true);
        }

        if (window.I18n && typeof window.I18n.tk === "function") {
            const frLogin = window.I18n.tk("ytAuth.btnLogin");
            await window.I18n.setLanguage("en");
            const enLogin = window.I18n.tk("ytAuth.btnLogin");
            await window.I18n.setLanguage("fr");
            assert(
                "i18n ytAuth.btnLogin traduit FR/EN à chaud",
                frLogin.includes("Se connecter") && enLogin.includes("Sign in"),
                `fr=${frLogin}, en=${enLogin}`
            );
        }

        // 25. Vérification Auto-Refresh silencieux des cookies YouTube sur cookie_expired (4 cas critiques)
        assert("window.triggerAutoRefreshYouTubeCookies exposé", typeof window.triggerAutoRefreshYouTubeCookies === "function");
        if (typeof window.triggerAutoRefreshYouTubeCookies === "function" && typeof window._resetAutoRefreshYouTubeCookiesState === "function") {
            const origFetch = window.fetch;
            const origVerify = window.verifyCookiesSession;
            const origSessionState = window.youtubeSessionState;
            const origStoredStatus = localStorage.getItem("soundstash_yt_session_status");

            try {
                // Cas 1 : Succès (cookie_refresh_request -> 1 refresh -> upload -> refresh-result:true)
                window._resetAutoRefreshYouTubeCookiesState();
                let refreshCalls = 0;
                let uploadCalls = 0;
                let resultPayloads = [];
                const mockAuthOk = {
                    openYouTubeLogin: async () => ({ ok: false, cancelled: true }),
                    clearYouTubeSession: async () => ({ ok: true }),
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        await new Promise((r) => setTimeout(r, 30));
                        return {
                            ok: true,
                            authenticated: true,
                            cookieCount: 5,
                            netscapeContent: "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tmock_sid\n"
                        };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/upload")) {
                        uploadCalls++;
                        return { ok: true, status: 200, json: async () => ({ success: true, verification: { status: "valid", valid: true } }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "valid", valid: true }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, verified_status: "valid", formatted_size: "120 o" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/refresh-result")) {
                        try { resultPayloads.push(JSON.parse(init.body)); } catch (_) {}
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetch(url, init);
                };

                const rOk = await window.triggerAutoRefreshYouTubeCookies({ task_id: "t_ok", _authBridge: mockAuthOk });
                assert(
                    "Auto-refresh Cas 1 (Succès) : 1 refresh + upload + refresh-result:true",
                    rOk?.ok === true && rOk?.refreshed === true && refreshCalls === 1 && uploadCalls === 1
                        && resultPayloads.some((p) => p.refreshed === true),
                    `rOk=${JSON.stringify(rOk)}, refreshCalls=${refreshCalls}, uploadCalls=${uploadCalls}, payloads=${JSON.stringify(resultPayloads)}`
                );

                // Cas 2 : Mutex single-flight (2 signaux simultanés -> 1 seul appel refreshYouTubeCookies)
                window._resetAutoRefreshYouTubeCookiesState();
                refreshCalls = 0;
                uploadCalls = 0;
                resultPayloads = [];
                const [rA, rB] = await Promise.all([
                    window.triggerAutoRefreshYouTubeCookies({ task_id: "t_m1", _authBridge: mockAuthOk }),
                    window.triggerAutoRefreshYouTubeCookies({ task_id: "t_m2", _authBridge: mockAuthOk })
                ]);
                assert(
                    "Auto-refresh Cas 2 (Mutex) : 2 signaux simultanés -> 1 seul appel refreshYouTubeCookies",
                    refreshCalls === 1 && rA?.refreshed === true && rB?.refreshed === true,
                    `refreshCalls=${refreshCalls}, rA=${JSON.stringify(rA)}, rB=${JSON.stringify(rB)}`
                );

                // Cas 3 : Anti-boucle & cooldown (échec not_logged_in -> statut expired + 2e appel bloqué sans Chrome)
                window._resetAutoRefreshYouTubeCookiesState();
                refreshCalls = 0;
                resultPayloads = [];
                const mockAuthFail = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        return { ok: false, authenticated: false, reason: "not_logged_in", netscapeContent: "", cookieCount: 0 };
                    }
                };
                const rFail1 = await window.triggerAutoRefreshYouTubeCookies({ task_id: "t_f1", _authBridge: mockAuthFail });
                const rFail2 = await window.triggerAutoRefreshYouTubeCookies({ task_id: "t_f2", _authBridge: mockAuthFail });
                assert(
                    "Auto-refresh Cas 3 (Anti-boucle) : échec not_logged_in -> expired + 2e appel bloqué par cooldown",
                    rFail1?.refreshed === false && rFail1?.reason === "not_logged_in"
                        && rFail2?.refreshed === false && rFail2?.reason === "cooldown"
                        && refreshCalls === 1
                        && window.youtubeSessionState?.status === "expired"
                        && resultPayloads.some((p) => p.refreshed === false && p.reason === "not_logged_in"),
                    `refreshCalls=${refreshCalls}, rFail1=${JSON.stringify(rFail1)}, rFail2=${JSON.stringify(rFail2)}`
                );

                // Cas 4 : Hors Electron (window.soundstashAuth absent) -> aucune erreur JS, repli propre
                window._resetAutoRefreshYouTubeCookiesState();
                resultPayloads = [];
                const rNoEl = await window.triggerAutoRefreshYouTubeCookies({ task_id: "t_browser", _authBridge: null });
                assert(
                    "Auto-refresh Cas 4 (Hors Electron) : repli propre sans erreur JS",
                    rNoEl?.ok === false && rNoEl?.reason === "no_electron_bridge"
                        && resultPayloads.some((p) => p.refreshed === false && p.reason === "no_electron_bridge"),
                    `rNoEl=${JSON.stringify(rNoEl)}, payloads=${JSON.stringify(resultPayloads)}`
                );
            } finally {
                window._resetAutoRefreshYouTubeCookiesState();
                window.fetch = origFetch;
                window.verifyCookiesSession = origVerify;
                window.youtubeSessionState = origSessionState;
                if (origStoredStatus === null) localStorage.removeItem("soundstash_yt_session_status");
                else localStorage.setItem("soundstash_yt_session_status", origStoredStatus);
                if (typeof window.updateSessionBadgesUI === "function") {
                    window.updateSessionBadgesUI("no_cookies", {});
                }
            }
        }

        // 26. Vérification Lot 1 Esthétique (tokens unifiés sombre/clair, plein cadre, filtres contextuels, SVG icons.js)
        assert(
            "Registre SVG UI_ICONS_SVG et getUiIconSvg exposés (ICONS_SVG intact)",
            Boolean(window.ICONS_SVG && window.UI_ICONS_SVG && typeof window.getUiIconSvg === "function" && window.getUiIconSvg("albums", 15).includes('stroke="currentColor"'))
        );

        const navSvgIds = [
            "player-source-col-btn",
            "player-source-temp-btn",
            "player-subtab-all",
            "player-subtab-albums",
            "player-subtab-artists",
            "player-subtab-genres",
            "player-subtab-videos",
            "player-subtab-concerts",
            "player-subtab-playlists",
            "player-subtab-radios",
            "player-subtab-now-playing"
        ];
        const missingSvgIds = navSvgIds.filter((id) => {
            const el = document.getElementById(id);
            return !(el && el.querySelector("svg"));
        });
        assert("Boutons source et onglets de navigation utilisent des icônes SVG", missingSvgIds.length === 0, `missing=${JSON.stringify(missingSvgIds)}`);

        const contentCard = document.getElementById("player-content-card");
        if (contentCard) {
            const cardStyle = window.getComputedStyle(contentCard);
            const ctrlH = window.getComputedStyle(document.documentElement).getPropertyValue("--player-controls-height").trim();
            assert(
                "Conteneur principal #player-content-card en hauteur plein cadre (flex + min-height)",
                cardStyle.display === "flex" && parseFloat(cardStyle.minHeight) > 200,
                `display=${cardStyle.display}, minHeight=${cardStyle.minHeight}, rectH=${Math.round(contentCard.getBoundingClientRect().height)}, ctrlH=${ctrlH}, bodyCls=${document.body.className}`
            );
        }

        if (window.AudioPlayer && typeof window.AudioPlayer.updateSortSelectForView === "function") {
            const toolbar = document.getElementById("player-toolbar-row");
            const sortWrap = toolbar ? toolbar.querySelector(".player-sort-wrapper") : null;
            const statsWrap = toolbar ? toolbar.querySelector(".player-stats-badge") : null;
            const typeFilt = document.getElementById("player-type-filters");
            const densityTog = document.getElementById("player-artists-density-toggle");
            const prevView = window.AudioPlayer.currentView || "albums";
            try {
                window.AudioPlayer.updateSortSelectForView("videos");
                const hideOnVideos = sortWrap?.style.display === "none" && statsWrap?.style.display === "none" && typeFilt?.style.display === "none";
                window.AudioPlayer.updateSortSelectForView("concerts");
                const hideOnConcerts = sortWrap?.style.display === "none" && statsWrap?.style.display === "none" && typeFilt?.style.display === "none";
                window.AudioPlayer.updateSortSelectForView("playlists");
                const hideOnPlaylists = sortWrap?.style.display === "none" && statsWrap?.style.display === "none" && typeFilt?.style.display === "none";
                assert(
                    "Filtres albums masqués sur Clips, Concerts et Playlists",
                    hideOnVideos && hideOnConcerts && hideOnPlaylists,
                    `videos=${hideOnVideos}, concerts=${hideOnConcerts}, playlists=${hideOnPlaylists}`
                );

                window.AudioPlayer.updateSortSelectForView("albums");
                const showOnAlbums = sortWrap?.style.display === "flex" && statsWrap?.style.display === "flex" && typeFilt?.style.display === "flex";
                window.AudioPlayer.updateSortSelectForView("artists");
                const showOnArtists = sortWrap?.style.display === "flex" && statsWrap?.style.display === "flex" && densityTog?.style.display === "inline-flex";
                assert(
                    "Filtres et tris réapparaissent sur Albums et Artistes",
                    showOnAlbums && showOnArtists,
                    `albums=${showOnAlbums}, artists=${showOnArtists}`
                );
            } finally {
                window.AudioPlayer.updateSortSelectForView(prevView);
            }
        }

        // Vérification bascule data-theme dark <-> light et alignement --primary === --accent (zéro cyan néon)
        const origTheme = document.documentElement.getAttribute("data-theme") || "dark";
        try {
            document.documentElement.setAttribute("data-theme", "dark");
            const darkCs = window.getComputedStyle(document.documentElement);
            const darkAccent = darkCs.getPropertyValue("--accent").trim().toLowerCase();
            const darkPrimary = darkCs.getPropertyValue("--primary").trim().toLowerCase();
            const darkSoft = darkCs.getPropertyValue("--accent-soft").trim();

            document.documentElement.setAttribute("data-theme", "light");
            const lightCs = window.getComputedStyle(document.documentElement);
            const lightAccent = lightCs.getPropertyValue("--accent").trim().toLowerCase();
            const lightPrimary = lightCs.getPropertyValue("--primary").trim().toLowerCase();
            const lightBg = lightCs.getPropertyValue("--bg-base").trim().toLowerCase();
            const lightSoft = lightCs.getPropertyValue("--accent-soft").trim();

            assert(
                "Bascule data-theme dark <-> light et accent unique unifié (--primary == --accent)",
                darkPrimary === darkAccent && darkPrimary !== "#00f0ff"
                    && lightPrimary === lightAccent && lightPrimary !== "#0891b2"
                    && lightBg === "#f0f3f8"
                    && Boolean(darkSoft && lightSoft),
                `dark=${darkPrimary}/${darkAccent}, light=${lightPrimary}/${lightAccent}, lightBg=${lightBg}`
            );

            // 27. Vérification Lot 2 Esthétique (Collection : Albums, Artistes/Genres mosaïques, Playlists, Selects, Radios light)
            // 27.1 Sélecteurs <select> sans emojis résiduels
            const sortSelectIds = ["player-sort-select", "player-videos-sort-select", "player-concerts-sort-select"];
            const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
            const badSelectOptions = [];
            sortSelectIds.forEach((id) => {
                const sel = document.getElementById(id);
                if (!sel) return;
                Array.from(sel.options).forEach((opt) => {
                    if (emojiRegex.test(opt.textContent || "")) {
                        badSelectOptions.push(`${id}:${opt.textContent}`);
                    }
                });
            });
            assert(
                "Menus <select> de tri (Albums, Clips, Concerts) sans emojis résiduels",
                badSelectOptions.length === 0,
                `bad=${JSON.stringify(badSelectOptions)}`
            );

            // 27.2 Mosaïques Artistes & Genres (_buildEntityCoverThumbHtml)
            if (window.AudioPlayer && typeof window.AudioPlayer._buildEntityCoverThumbHtml === "function") {
                const m4 = window.AudioPlayer._buildEntityCoverThumbHtml(["/a.jpg", "/b.jpg", "/c.jpg", "/d.jpg"], "AB", "player-artist-avatar", "Test");
                const m2 = window.AudioPlayer._buildEntityCoverThumbHtml(["/a.jpg", "/b.jpg"], "AB", "player-artist-avatar", "Test");
                const m1 = window.AudioPlayer._buildEntityCoverThumbHtml(["/a.jpg"], "AB", "player-artist-avatar", "Test");
                const m0 = window.AudioPlayer._buildEntityCoverThumbHtml([], "AB", "player-artist-avatar", "Test");
                assert(
                    "Vignettes Artistes/Genres : mosaïque 2x2, 2 cols, pochette simple et fallback + lazy/async",
                    m4.includes("mosaic-4") && m4.includes('loading="lazy"') && m4.includes('decoding="async"')
                        && m2.includes("mosaic-2")
                        && m1.includes("mosaic-1")
                        && m0.includes("is-fallback"),
                    `m4=${m4.includes("mosaic-4")}, m2=${m2.includes("mosaic-2")}, m1=${m1.includes("mosaic-1")}, m0=${m0.includes("is-fallback")}`
                );
            }

            // 27.3 Vue Albums : badge ALBUM masqué sur les albums standards
            const albumCards = Array.from(document.querySelectorAll("#player-albums-grid .player-album-card"));
            const visibleAlbumBadge = albumCards.some((card) => {
                const b = card.querySelector(".player-card-type-badge.badge-album");
                return Boolean(b && window.getComputedStyle(b).display !== "none");
            });
            assert("Badge ALBUM masqué sur les jaquettes d'albums standards", !visibleAlbumBadge);

            // 27.4 Vue Playlists : suppression des badges compteurs redondants en bas de carte
            const redundantPlBadges = document.querySelectorAll("#playlists-grid .playlist-card .playlist-card-badges");
            assert("Cartes Playlists sans badges compteurs redondants (.playlist-card-badges)", redundantPlBadges.length === 0, `count=${redundantPlBadges.length}`);

            // 27.5 Vue Radios : icônes SVG sur toolbar/pilules + surfaces claires en mode light
            const radiosTitleSvg = Boolean(document.querySelector("#player-view-radios .radios-title svg"));
            const radiosAddSvg = Boolean(document.querySelector("#btn-add-custom-radio svg"));
            const radiosFavSvg = Boolean(document.querySelector('#radios-filter-pills [data-radio-filter="favorites"] svg'));
            const radiosToolbarEl = document.querySelector("#player-view-radios .radios-toolbar");
            document.documentElement.setAttribute("data-theme", "light");
            const radiosToolbarBgLight = radiosToolbarEl ? window.getComputedStyle(radiosToolbarEl).backgroundColor : "";
            assert(
                "Vue Radios : icônes SVG sur header/filtres et rendu mode clair actif",
                radiosTitleSvg && radiosAddSvg && radiosFavSvg && radiosToolbarBgLight !== "rgb(30, 30, 46)",
                `titleSvg=${radiosTitleSvg}, addSvg=${radiosAddSvg}, favSvg=${radiosFavSvg}, lightBg=${radiosToolbarBgLight}`
            );

            // 28. Vérification Lot 3 Esthétique (Atelier sans néon cyan, Éditeur structuré, Paramètres/Export SVG + Mode Clair)
            document.documentElement.setAttribute("data-theme", "dark");
            const drawerEl = document.getElementById("workshop-drawer");
            const drawerTitleEl = document.querySelector(".workshop-drawer-title-group");
            const drawerBorderColor = drawerEl ? window.getComputedStyle(drawerEl).borderBottomColor : "";
            const drawerTitleColor = drawerTitleEl ? window.getComputedStyle(drawerTitleEl).color : "";
            assert(
                "Atelier : suppression du cyan néon sur cadre et titre (#workshop-drawer)",
                drawerBorderColor !== "rgb(0, 240, 255)" && drawerTitleColor !== "rgb(0, 240, 255)",
                `border=${drawerBorderColor}, title=${drawerTitleColor}`
            );

            const editorSingle = document.getElementById("editor-single-view");
            const editorMaxW = editorSingle ? parseFloat(window.getComputedStyle(editorSingle).maxWidth) : 0;
            const editorTypeCompact = document.querySelector(".editor-title-row #editor-type-toggle.editor-type-dropdown #editor-type-selector-btn");
            assert(
                "Éditeur : largeur cadrée pour 21:9 et sélecteur de type compact dans l'en-tête",
                editorMaxW > 0 && editorMaxW <= 1400 && Boolean(editorTypeCompact),
                `maxW=${editorMaxW}, typeCompact=${Boolean(editorTypeCompact)}`
            );

            const manualBtn = document.getElementById("btn-settings-header-manual");
            const manualBtnColor = manualBtn ? window.getComputedStyle(manualBtn).color : "";
            const manualBtnSvg = Boolean(manualBtn && manualBtn.querySelector("svg"));
            const ytLoginSvg = Boolean(document.querySelector("#btn-cfg-yt-login svg"));
            const exportCartSvg = Boolean(document.querySelector("#export-open-picker-btn svg"));
            assert(
                "Modales Paramètres & Export : bouton Manuel sobre (zéro cyan) + icônes SVG hydratées",
                manualBtnColor !== "rgb(0, 240, 255)" && manualBtnSvg && ytLoginSvg && exportCartSvg,
                `manualColor=${manualBtnColor}, manualSvg=${manualBtnSvg}, ytLoginSvg=${ytLoginSvg}, exportCartSvg=${exportCartSvg}`
            );
        } finally {
            document.documentElement.setAttribute("data-theme", origTheme);
        }

        // 29. Vérification Auto-vérification & Auto-refresh YouTube au démarrage + Version 7.4.0
        assert(
            "Version applicative alignée sur 7.4.0 (AppUpdater + DOM #app-installed-version)",
            window.AppUpdater?.currentVersion === "7.4.0"
                && (document.getElementById("app-installed-version")?.textContent || "").includes("7.4.0"),
            `updater=${window.AppUpdater?.currentVersion}, dom=${document.getElementById("app-installed-version")?.textContent}`
        );

        assert(
            "window.checkYouTubeSessionOnStartup et _resetStartupCookieCheckState exposés",
            typeof window.checkYouTubeSessionOnStartup === "function" && typeof window._resetStartupCookieCheckState === "function"
        );

        if (typeof window.checkYouTubeSessionOnStartup === "function"
            && typeof window._resetStartupCookieCheckState === "function"
            && typeof window._resetAutoRefreshYouTubeCookiesState === "function") {
            const origFetch = window.fetch;
            const origShowToast = window.showToast;
            const origSessionState = window.youtubeSessionState;
            const origStoredStatus = localStorage.getItem("soundstash_yt_session_status");
            const origPartyLock = window.isPartyLockActive;

            try {
                let toasts = [];
                window.showToast = (msg, type, duration) => {
                    toasts.push({ msg: String(msg || ""), type, duration });
                };

                // Scénario 1 : Session déjà valide au démarrage -> refreshYouTubeCookies() NON appelé, aucun toast
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                let refreshCalls = 0;
                const mockAuthValid = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        return { ok: true, authenticated: true, cookieCount: 4, netscapeContent: "# Netscape\n" };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, verified_status: "valid", formatted_size: "120 o" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "valid", valid: true }) };
                    }
                    return origFetch(url, init);
                };
                const s1 = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });
                const s1Second = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });
                assert(
                    "Startup Auto-refresh Cas 1 (Déjà valide) : refreshYouTubeCookies non appelé, aucun toast, garde-fou 1x",
                    s1?.ok === true && s1?.status === "valid" && s1?.refreshed === false
                        && s1Second?.skipped === true && s1Second?.reason === "already_done"
                        && refreshCalls === 0 && toasts.length === 0,
                    `s1=${JSON.stringify(s1)}, s1Second=${JSON.stringify(s1Second)}, refreshCalls=${refreshCalls}, toasts=${JSON.stringify(toasts)}`
                );

                // Scénario 2 : Session expirée au démarrage (has_cookies: true, PartyLock actif) -> 1 refresh + upload + badge vert + toast discret + partage mutex
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                refreshCalls = 0;
                let uploadCalls = 0;
                let verifyCalls = 0;
                window.isPartyLockActive = true;
                const mockAuthRefreshOk = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        await new Promise((r) => setTimeout(r, 40));
                        return {
                            ok: true,
                            authenticated: true,
                            cookieCount: 6,
                            netscapeContent: "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\trefreshed_sid\n"
                        };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        const st = uploadCalls > 0 ? "valid" : "expired";
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: st === "expired", verified_status: st, formatted_size: "140 o" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        verifyCalls++;
                        const st = uploadCalls > 0 ? "valid" : "expired";
                        return { ok: true, status: 200, json: async () => ({ status: st, valid: st === "valid" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/upload")) {
                        uploadCalls++;
                        return { ok: true, status: 200, json: async () => ({ success: true, verification: { status: "valid", valid: true } }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/refresh-result")) {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetch(url, init);
                };
                const startupPromise = window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthRefreshOk });
                // Simule un téléchargement déclenchant cookie_refresh_request pendant le startup refresh (partage mutex)
                await new Promise((r) => setTimeout(r, 15));
                const concurrentDlPromise = window.triggerAutoRefreshYouTubeCookies({ task_id: "t_startup_mutex", _authBridge: mockAuthRefreshOk });
                const [s2, dlRes] = await Promise.all([startupPromise, concurrentDlPromise]);
                const cfgBadgeGreen = document.getElementById("cfg-cookies-status-badge")?.classList.contains("badge-success");
                const searchBadgeGreen = document.getElementById("search-session-status-badge")?.classList.contains("badge-success");
                const hasDiscreetToast = toasts.some((t) => t.type === "success" && (t.msg.includes("renouvelée automatiquement") || t.msg.includes("refreshed automatically")));
                const hasWarningOrExpiredToast = toasts.some((t) => t.type === "warning" || t.type === "danger" || /expir/i.test(t.msg));
                assert(
                    "Startup Auto-refresh Cas 2 (Expirée + PartyLock + Mutex) : 1 refresh, upload, badges verts, toast discret, 0 alerte expiré",
                    s2?.ok === true && s2?.refreshed === true && dlRes?.refreshed === true
                        && refreshCalls === 1 && uploadCalls === 1 && verifyCalls === 2
                        && cfgBadgeGreen && searchBadgeGreen && hasDiscreetToast && !hasWarningOrExpiredToast,
                    `s2=${JSON.stringify(s2)}, refreshCalls=${refreshCalls}, uploadCalls=${uploadCalls}, verifyCalls=${verifyCalls}, cfgGreen=${cfgBadgeGreen}, searchGreen=${searchBadgeGreen}, toasts=${JSON.stringify(toasts)}`
                );
                window.isPartyLockActive = origPartyLock;

                // Scénario 3a : Aucun cookie configuré (has_cookies: false) -> refreshYouTubeCookies() NON appelé
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                refreshCalls = 0;
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: false, verified_status: "no_cookies" }) };
                    }
                    return origFetch(url, init);
                };
                const s3a = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });

                // Scénario 3b : Hors Electron (_authBridge: null) même avec cookies expirés -> refreshYouTubeCookies() NON appelé
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: true, verified_status: "expired" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "expired", valid: false }) };
                    }
                    return origFetch(url, init);
                };
                const s3b = await window.checkYouTubeSessionOnStartup({ _authBridge: null });
                assert(
                    "Startup Auto-refresh Cas 3 (Anonyme ou Hors Electron) : refreshYouTubeCookies jamais appelé",
                    s3a?.status === "no_cookies" && s3a?.refreshed === false
                        && s3b?.status === "expired" && s3b?.refreshed === false && s3b?.reason === "no_electron_bridge"
                        && refreshCalls === 0,
                    `s3a=${JSON.stringify(s3a)}, s3b=${JSON.stringify(s3b)}, refreshCalls=${refreshCalls}`
                );

                // Scénario 4 : Échec au démarrage (not_logged_in) -> pas de boucle, badge expiré, toast warning clair
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                refreshCalls = 0;
                const mockAuthNotLogged = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        return { ok: false, authenticated: false, reason: "not_logged_in", netscapeContent: "", cookieCount: 0 };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: true, verified_status: "expired" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "expired", valid: false }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/refresh-result")) {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetch(url, init);
                };
                const s4 = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthNotLogged });
                const s4Retry = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthNotLogged });
                const hasFailToast = toasts.some((t) => t.type === "warning" && (t.msg.includes("Paramètres → Système") || t.msg.includes("Settings → System")));
                assert(
                    "Startup Auto-refresh Cas 4 (Échec not_logged_in) : pas de boucle, badge expiré, toast warning clair",
                    s4?.refreshed === false && s4?.reason === "not_logged_in"
                        && s4Retry?.skipped === true
                        && refreshCalls === 1
                        && window.youtubeSessionState?.status === "expired"
                        && hasFailToast,
                    `s4=${JSON.stringify(s4)}, s4Retry=${JSON.stringify(s4Retry)}, refreshCalls=${refreshCalls}, status=${window.youtubeSessionState?.status}, toasts=${JSON.stringify(toasts)}`
                );

                // Scénario 5 : Erreur réseau / hors-ligne sur /api/cookies/verify -> Chrome NON lancé, statut neutre (non expiré), 0 toast
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                localStorage.removeItem("soundstash_yt_session_status");
                toasts = [];
                refreshCalls = 0;
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: false, verified_status: "valid" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        throw new Error("Network offline");
                    }
                    return origFetch(url, init);
                };
                const s5 = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });
                const cfgBadgeIdle = document.getElementById("cfg-cookies-status-badge")?.classList.contains("badge-idle");
                assert(
                    "Startup Auto-refresh Cas 5 (Hors-ligne / Erreur réseau) : Chrome non lancé, statut neutre, non marqué expiré, 0 toast",
                    s5?.status === "unknown" && s5?.refreshed === false && s5?.reason === "network_or_offline"
                        && refreshCalls === 0
                        && window.youtubeSessionState?.status === "unknown"
                        && localStorage.getItem("soundstash_yt_session_status") !== "expired"
                        && cfgBadgeIdle
                        && toasts.length === 0,
                    `s5=${JSON.stringify(s5)}, refreshCalls=${refreshCalls}, state=${window.youtubeSessionState?.status}, ls=${localStorage.getItem("soundstash_yt_session_status")}, idle=${cfgBadgeIdle}, toasts=${JSON.stringify(toasts)}`
                );
            } finally {
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                window.fetch = origFetch;
                window.showToast = origShowToast;
                window.youtubeSessionState = origSessionState;
                window.isPartyLockActive = origPartyLock;
                if (origStoredStatus === null) localStorage.removeItem("soundstash_yt_session_status");
                else localStorage.setItem("soundstash_yt_session_status", origStoredStatus);
                if (typeof window.updateSessionBadgesUI === "function") {
                    window.updateSessionBadgesUI("no_cookies", {});
                }
            }
        }

        // 30. Vérification Stockage Portable (.soundstash) : API /api/config + indicateur UI Paramètres + i18n FR/EN
        const cfgCheckRes = await fetch("/api/config");
        const cfgCheckData = await cfgCheckRes.json();
        assert(
            "API GET /api/config expose portable_storage_active et portable_storage_dir",
            typeof cfgCheckData.portable_storage_active === "boolean" && typeof cfgCheckData.portable_storage_dir === "string",
            `active=${cfgCheckData.portable_storage_active}, dir=${cfgCheckData.portable_storage_dir}`
        );

        const portableInd = document.getElementById("cfg-portable-storage-indicator");
        const portableBadge = document.getElementById("cfg-portable-storage-badge");
        const portableDesc = document.getElementById("cfg-portable-storage-desc");
        assert(
            "Indicateur UI #cfg-portable-storage-indicator présent dans Paramètres → Collection Musique",
            Boolean(portableInd && portableBadge && portableDesc && typeof window.updatePortableStorageIndicatorUI === "function")
        );

        if (portableInd && typeof window.updatePortableStorageIndicatorUI === "function") {
            const prevLangPref = window.I18n && typeof window.I18n.getPreference === "function" ? window.I18n.getPreference() : "fr";
            try {
                window.updatePortableStorageIndicatorUI({ portable_storage_active: false, portable_storage_dir: "" });
                const hiddenWhenInactive = portableInd.style.display === "none";

                if (window.I18n && typeof window.I18n.setLanguage === "function") {
                    await window.I18n.setLanguage("fr", false);
                }
                window.updatePortableStorageIndicatorUI({
                    portable_storage_active: true,
                    portable_storage_dir: "D:\\Musique\\.soundstash"
                });
                const visibleWhenActive = portableInd.style.display === "inline-flex";
                const hasSvgIcon = Boolean(portableInd.querySelector(".ui-icon svg"));
                const frBadgeText = portableBadge.textContent || "";
                const frTitleText = portableInd.title || "";

                if (window.I18n && typeof window.I18n.setLanguage === "function") {
                    await window.I18n.setLanguage("en", false);
                }
                window.updatePortableStorageIndicatorUI({
                    portable_storage_active: true,
                    portable_storage_dir: "D:\\Musique\\.soundstash"
                });
                const enBadgeText = portableBadge.textContent || "";
                const enTitleText = portableInd.title || "";

                assert(
                    "Indicateur stockage portable (.soundstash) : affichage conditionnel, SVG et traduction FR/EN",
                    hiddenWhenInactive && visibleWhenActive && hasSvgIcon
                        && frBadgeText.includes(".soundstash") && frTitleText.includes("D:\\Musique\\.soundstash")
                        && enBadgeText.includes("Portable") && enTitleText.includes("Active portable folder"),
                    `hidden=${hiddenWhenInactive}, visible=${visibleWhenActive}, svg=${hasSvgIcon}, fr=${frBadgeText}, en=${enBadgeText}`
                );
            } finally {
                if (window.I18n && typeof window.I18n.setLanguage === "function") {
                    await window.I18n.setLanguage(prevLangPref, false);
                }
                window.updatePortableStorageIndicatorUI(cfgCheckData);
            }
        }

        // 31. Vérification Manuel Utilisateur & Assistant d'accueil (9 sections alignées FR/EN, 0 #00f0ff, SVG hydratés)
        const guideModal = document.getElementById("user-guide-modal-backdrop");
        const wizardModal = document.getElementById("welcome-wizard-backdrop");
        const guideContent = document.getElementById("user-guide-content");
        const guideNavBtns = Array.from(document.querySelectorAll("#user-guide-modal-backdrop .guide-nav-item[data-guide-target]"));

        const expectedGuideIds = [
            "guide-sec-principles",
            "guide-sec-sync",
            "guide-sec-downloads",
            "guide-sec-workshop",
            "guide-sec-playlists",
            "guide-sec-radios",
            "guide-sec-ambient",
            "guide-sec-partylock",
            "guide-sec-shortcuts"
        ];
        const actualNavTargets = guideNavBtns.map((b) => b.getAttribute("data-guide-target"));
        assert(
            "Manuel Utilisateur : barre latérale alignée sur les 9 sections attendues",
            actualNavTargets.length === 9 && expectedGuideIds.every((id, idx) => actualNavTargets[idx] === id),
            `targets=${JSON.stringify(actualNavTargets)}`
        );

        if (guideModal && wizardModal && guideContent && window.I18n && typeof window.I18n.setLanguage === "function") {
            const prevLangGuide = typeof window.I18n.getPreference === "function" ? window.I18n.getPreference() : "fr";
            try {
                // Vérification FR
                await window.I18n.setLanguage("fr", false);
                const frAllTargetsExist = actualNavTargets.every((id) => Boolean(guideContent.querySelector("#" + id)));
                const frGuideIcons = Array.from(guideModal.querySelectorAll(".ui-icon[data-ui-icon]"));
                const frWizardIcons = Array.from(wizardModal.querySelectorAll(".ui-icon[data-ui-icon]"));
                const frIconsHydrated = frGuideIcons.length > 0 && frGuideIcons.every((el) => Boolean(el.querySelector("svg")))
                    && frWizardIcons.length > 0 && frWizardIcons.every((el) => Boolean(el.querySelector("svg")));

                // Vérification EN (userGuideHtml + hydratation SVG post-injection + traduction sidebar)
                await window.I18n.setLanguage("en", false);
                const enAllTargetsExist = actualNavTargets.every((id) => Boolean(guideContent.querySelector("#" + id)));
                const enContentIcons = Array.from(guideContent.querySelectorAll(".ui-icon[data-ui-icon]"));
                const enIconsHydrated = enContentIcons.length > 0 && enContentIcons.every((el) => Boolean(el.querySelector("svg")));
                const enFirstNavText = (guideNavBtns[0]?.textContent || "").trim();
                const enHtmlNoCyan = !guideModal.innerHTML.toLowerCase().includes("00f0ff") && !guideModal.innerHTML.includes("0, 240, 255");

                // Retour FR (vérifie la ré-hydratation SVG sur _originalUserGuideHtml)
                await window.I18n.setLanguage("fr", false);
                const backFrIcons = Array.from(guideContent.querySelectorAll(".ui-icon[data-ui-icon]"));
                const backFrHydrated = backFrIcons.length > 0 && backFrIcons.every((el) => Boolean(el.querySelector("svg")));

                assert(
                    "Manuel Utilisateur : ancres guide-sec-* et icônes SVG 100 % synchronisées en FR et en EN",
                    frAllTargetsExist && enAllTargetsExist && frIconsHydrated && enIconsHydrated && backFrHydrated
                        && enFirstNavText.includes("Principles"),
                    `frTargets=${frAllTargetsExist}, enTargets=${enAllTargetsExist}, frSvg=${frIconsHydrated}, enSvg=${enIconsHydrated}, backFrSvg=${backFrHydrated}, enNav0=${enFirstNavText}`
                );

                const frHtmlNoCyan = !guideModal.innerHTML.toLowerCase().includes("00f0ff")
                    && !guideModal.innerHTML.includes("0, 240, 255")
                    && !wizardModal.innerHTML.toLowerCase().includes("00f0ff")
                    && !wizardModal.innerHTML.includes("0, 240, 255");
                const wizardSaveBtn = document.getElementById("btn-wizard-save-dirs");
                const wizardSaveColor = wizardSaveBtn ? window.getComputedStyle(wizardSaveBtn).color : "";
                assert(
                    "Manuel & Assistant d'accueil : 0 résidu #00f0ff (markup FR/EN + styles calculés)",
                    frHtmlNoCyan && enHtmlNoCyan && wizardSaveColor !== "rgb(0, 240, 255)" && Boolean(wizardSaveBtn),
                    `frNoCyan=${frHtmlNoCyan}, enNoCyan=${enHtmlNoCyan}, btnColor=${wizardSaveColor}`
                );
            } finally {
                await window.I18n.setLanguage(prevLangGuide, false);
            }
        }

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
                    "Lot 3 — 4 onglets Atelier, pastille #temp-count-badge sur Sas & Éditeur, redirection tab-library, ruban & état vide guidé",
                    tabIds.length === 4 &&
                    tabIds.join(",") === "tab-search,tab-download,tab-editor,tab-export" &&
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

        // 34. Fast Online Stream Prefetch (debounce survol 150ms, cache 30min, spinner discret, N+1)
        {
            const waitMsPf = (ms) => new Promise(r => setTimeout(r, ms));
            const origFetchPf = window.fetch;
            const origPlaylistPf = window.AudioPlayer ? window.AudioPlayer.playlist : null;
            const origIdxPf = window.AudioPlayer ? window.AudioPlayer.currentIndex : 0;
            const origCurTrkPf = window.AudioPlayer ? window.AudioPlayer.currentTrack : null;
            const origUserQueuePf = window.AudioPlayer ? window.AudioPlayer.userQueue : null;
            const origRadioPf = window.AudioPlayer ? window.AudioPlayer.isRadioPlaying : false;
            const prefetchCalls = [];
            try {
                if (typeof window._resetOnlinePrefetchCache === "function") window._resetOnlinePrefetchCache();
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/stream/prefetch")) {
                        prefetchCalls.push(JSON.parse((init && init.body) || "{}").video_id);
                        return { ok: true, status: 202, json: async () => ({ status: "queued" }) };
                    }
                    return origFetchPf(url, init);
                };

                // 34.1 Déclenchement direct + cache TTL + rejet ID invalide
                const badPf = await window.prefetchOnlineTrack("bad");
                const okPf1 = await window.prefetchOnlineTrack("PfTrack0001");
                const okPf2 = await window.prefetchOnlineTrack("PfTrack0001");
                assert(
                    "Stream Prefetch — validation ID, appel POST /api/stream/prefetch et cache anti-spam",
                    badPf === false && okPf1 === true && okPf2 === true && prefetchCalls.length === 1 && prefetchCalls[0] === "PfTrack0001",
                    `calls=${JSON.stringify(prefetchCalls)}`
                );

                // 34.2 Debounce survol 150 ms (annulé si mouseleave avant 150 ms)
                const hoverBtn = document.createElement("button");
                hoverBtn.className = "btn-track-play";
                hoverBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14"><path d="M8 5v14l11-7z"/></svg>`;
                document.body.appendChild(hoverBtn);
                window.bindOnlinePrefetchHover(hoverBtn, "HoverTrk123", 150);

                hoverBtn.dispatchEvent(new Event("mouseenter"));
                await waitMsPf(70);
                hoverBtn.dispatchEvent(new Event("mouseleave"));
                await waitMsPf(130);
                const cancelledBeforeDelay = !prefetchCalls.includes("HoverTrk123");

                hoverBtn.dispatchEvent(new Event("mouseenter"));
                await waitMsPf(200);
                const firedAfterDelay = prefetchCalls.filter(id => id === "HoverTrk123").length === 1;

                // 34.3 Spinner discret (.is-loading-stream) posé au clic et retiré sur canplay
                window.setOnlinePlayBtnLoading(hoverBtn);
                const spinnerAdded = hoverBtn.classList.contains("is-loading-stream") && hoverBtn.getAttribute("aria-busy") === "true";
                window.AudioPlayer.audio.dispatchEvent(new Event("canplay"));
                const spinnerCleared = !hoverBtn.classList.contains("is-loading-stream") && !hoverBtn.hasAttribute("aria-busy");
                hoverBtn.remove();

                // 34.4 Pré-chauffage automatique de la piste en ligne N+1
                if (window.AudioPlayer) {
                    window.AudioPlayer.isRadioPlaying = false;
                    window.AudioPlayer.userQueue = [];
                    window.AudioPlayer.playlist = [
                        { title: "T1", video_id: "CurTrack001", is_online: true, stream_url: "/api/stream?id=CurTrack001" },
                        { title: "T2", video_id: "NextTrack02", is_online: true, stream_url: "/api/stream?id=NextTrack02" }
                    ];
                    window.AudioPlayer.currentIndex = 0;
                    window.AudioPlayer.currentTrack = window.AudioPlayer.playlist[0];
                    window.AudioPlayer._prefetchNextOnlineTrack();
                    await waitMsPf(30);
                }
                const nextPrefetched = prefetchCalls.includes("NextTrack02");

                assert(
                    "Stream Prefetch — debounce 150ms, spinner discret canplay & auto-prefetch N+1",
                    cancelledBeforeDelay && firedAfterDelay && spinnerAdded && spinnerCleared && nextPrefetched,
                    `cancelled=${cancelledBeforeDelay}, fired=${firedAfterDelay}, spinAdd=${spinnerAdded}, spinClr=${spinnerCleared}, next=${nextPrefetched}, calls=${JSON.stringify(prefetchCalls)}`
                );
            } finally {
                window.fetch = origFetchPf;
                if (typeof window._resetOnlinePrefetchCache === "function") window._resetOnlinePrefetchCache();
                if (window.AudioPlayer) {
                    if (origPlaylistPf !== null) window.AudioPlayer.playlist = origPlaylistPf;
                    window.AudioPlayer.currentIndex = origIdxPf;
                    window.AudioPlayer.currentTrack = origCurTrkPf;
                    if (origUserQueuePf !== null) window.AudioPlayer.userQueue = origUserQueuePf;
                    window.AudioPlayer.isRadioPlaying = origRadioPf;
                }
            }
        }

        // 35. Indicateur animé de piste en cours dans la modale « Pistes » & toggle play/pause
        {
            const origPlaylistInd = window.AudioPlayer ? window.AudioPlayer.playlist : null;
            const origIdxInd = window.AudioPlayer ? window.AudioPlayer.currentIndex : 0;
            const origCurTrkInd = window.AudioPlayer ? window.AudioPlayer.currentTrack : null;
            const origIsPlayingInd = window.AudioPlayer ? window.AudioPlayer.isPlaying : false;
            const origRadioInd = window.AudioPlayer ? window.AudioPlayer.isRadioPlaying : false;
            const origToggleInd = window.AudioPlayer ? window.AudioPlayer.togglePlayPause : null;
            const origPlayAlbInd = window.AudioPlayer ? window.AudioPlayer.playOnlineAlbum : null;
            const origSrcInd = window.AudioPlayer && window.AudioPlayer.audio ? window.AudioPlayer.audio.getAttribute("src") : null;
            const container = document.createElement("div");
            try {
                container.innerHTML = `
                    <div class="preview-track-item" data-video-id="VidActive01">
                        <div class="track-item-left">
                            <span class="track-item-num-slot">
                                <span class="track-item-num">01</span>
                                <span class="preview-eq-bars" aria-hidden="true"><span></span><span></span><span></span></span>
                            </span>
                            <span class="track-item-title">Track 1</span>
                        </div>
                        <div class="track-item-right">
                            <button type="button" class="btn-track-play is-loading-stream" data-video-id="VidActive01"></button>
                        </div>
                    </div>
                    <div class="preview-track-item" data-video-id="VidOther002">
                        <div class="track-item-left">
                            <span class="track-item-num-slot">
                                <span class="track-item-num">02</span>
                                <span class="preview-eq-bars" aria-hidden="true"><span></span><span></span><span></span></span>
                            </span>
                            <span class="track-item-title">Track 2</span>
                        </div>
                        <div class="track-item-right">
                            <button type="button" class="btn-track-play" data-video-id="VidOther002"></button>
                        </div>
                    </div>
                    <button type="button" class="search-card-play-btn" data-video-id="VidActive01"><span>Écouter</span></button>
                    <button type="button" class="btn-send-to-player" data-video-id="VidActive01"></button>
                `;
                document.body.appendChild(container);

                const row1 = container.querySelector('.preview-track-item[data-video-id="VidActive01"]');
                const row2 = container.querySelector('.preview-track-item[data-video-id="VidOther002"]');
                const btn1 = row1.querySelector(".btn-track-play");
                const btn2 = row2.querySelector(".btn-track-play");
                const cardPlayBtn = container.querySelector(".search-card-play-btn");
                const cardListenBtn = container.querySelector(".btn-send-to-player");

                // 35.1 Playing -> .is-playing-track + spinner retiré + icône pause (<rect) sur row1, rien sur row2
                window.AudioPlayer.isRadioPlaying = false;
                window.AudioPlayer.currentTrack = { title: "Track 1", video_id: "VidActive01", is_online: true, stream_url: "/api/stream?id=VidActive01" };
                window.AudioPlayer.isPlaying = true;
                window.AudioPlayer.audio.setAttribute("src", "/api/stream?id=VidActive01");
                window.syncPreviewPlayingState("playing");

                const playingRowOk = row1.classList.contains("is-playing-track") && !row1.classList.contains("is-paused-track") && !row2.classList.contains("is-playing-track");
                const playingIconOk = !btn1.classList.contains("is-loading-stream") && Boolean(btn1.querySelector("rect")) && Boolean(btn2.querySelector("polygon"));
                const cardPlayingOk = cardPlayBtn.classList.contains("is-playing-track") && cardPlayBtn.textContent.includes("Pause") && cardListenBtn.classList.contains("is-playing-track") && Boolean(cardListenBtn.querySelector("rect"));

                // 35.2 Pause -> .is-paused-track + icône play (<polygon)
                window.AudioPlayer.isPlaying = false;
                window.syncPreviewPlayingState("paused");

                const pausedRowOk = row1.classList.contains("is-paused-track") && !row1.classList.contains("is-playing-track");
                const pausedIconOk = Boolean(btn1.querySelector("polygon")) && cardPlayBtn.classList.contains("is-paused-track") && cardPlayBtn.textContent.includes("Reprendre");

                // 35.3 Piste locale -> nettoyage complet des classes actives
                window.AudioPlayer.currentTrack = { title: "Local Song", filepath: "C:\\Music\\a.m4a", is_online: false };
                window.AudioPlayer.isPlaying = true;
                window.syncPreviewPlayingState();
                const localClearsOk = !row1.classList.contains("is-playing-track") && !row1.classList.contains("is-paused-track") && !cardPlayBtn.classList.contains("is-paused-track");

                // 35.4 Toggle Play/Pause au second clic dans la modale sans relancer playOnlineAlbum
                let toggleCalls = 0;
                let reloadCalls = 0;
                const origFetchPrev = window.fetch;
                window.AudioPlayer.togglePlayPause = () => { toggleCalls++; };
                window.AudioPlayer.playOnlineAlbum = () => { reloadCalls++; };
                window.AudioPlayer.currentTrack = { title: "Track 1", video_id: "VidActive01", is_online: true, stream_url: "/api/stream?id=VidActive01" };
                window.AudioPlayer.audio.setAttribute("src", "/api/stream?id=VidActive01");
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/album/preview")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                success: true,
                                title: "Test Alb",
                                artist: "Test Art",
                                available_count: 1,
                                unavailable_count: 0,
                                tracks: [{ track_number: 1, title: "Track 1", video_id: "VidActive01", is_available: true, duration: "3:20" }]
                            })
                        };
                    }
                    if (typeof url === "string" && url.includes("/api/stream/prefetch")) {
                        return { ok: true, status: 202, json: async () => ({ status: "cached" }) };
                    }
                    return origFetchPrev(url, init);
                };
                try {
                    await window.openAlbumPreview({ title: "Test Alb", artist: "Test Art", url: "https://music.youtube.com/browse/MPREb_test", thumbnail: "" });
                    const modalBtn = document.querySelector('#preview-tracks-list .btn-track-play[data-video-id="VidActive01"]');
                    if (modalBtn) modalBtn.click();
                } finally {
                    window.fetch = origFetchPrev;
                }
                const toggleNoReloadOk = toggleCalls === 1 && reloadCalls === 0;

                assert(
                    "Modale Pistes — égaliseur/icône play-pause synchronisés, reset sur piste locale et toggle sans rechargement",
                    playingRowOk && playingIconOk && cardPlayingOk && pausedRowOk && pausedIconOk && localClearsOk && toggleNoReloadOk,
                    `playRow=${playingRowOk}, playIcon=${playingIconOk}, card=${cardPlayingOk}, pausedRow=${pausedRowOk}, pausedIcon=${pausedIconOk}, localClr=${localClearsOk}, toggleNoReload=${toggleNoReloadOk} (toggle=${toggleCalls}, reload=${reloadCalls})`
                );
            } finally {
                container.remove();
                if (window.AudioPlayer) {
                    if (origPlaylistInd !== null) window.AudioPlayer.playlist = origPlaylistInd;
                    window.AudioPlayer.currentIndex = origIdxInd;
                    window.AudioPlayer.currentTrack = origCurTrkInd;
                    window.AudioPlayer.isPlaying = origIsPlayingInd;
                    window.AudioPlayer.isRadioPlaying = origRadioInd;
                    if (origToggleInd) window.AudioPlayer.togglePlayPause = origToggleInd;
                    if (origPlayAlbInd) window.AudioPlayer.playOnlineAlbum = origPlayAlbInd;
                    if (window.AudioPlayer.audio) {
                        if (origSrcInd === null) window.AudioPlayer.audio.removeAttribute("src");
                        else window.AudioPlayer.audio.setAttribute("src", origSrcInd);
                    }
                }
                const backdrop = document.getElementById("preview-modal-backdrop");
                if (backdrop) {
                    backdrop.classList.remove("active");
                    backdrop.style.display = "none";
                }
                if (typeof window.syncPreviewPlayingState === "function") window.syncPreviewPlayingState();
            }
        }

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
                    await new Promise((r) => setTimeout(r, 40));
                }
                if (destInp) destInp.value = prevDestVal;
                const openFolderWiredOk = Boolean(openFolderBtn && openedFolderPayload && openedFolderPayload.folder_path === "E:\\");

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

        return results;
    } catch (e) {
        return [{ name: "EXEC_ERROR", pass: false, details: e.stack || e.message }];
    }
})()


