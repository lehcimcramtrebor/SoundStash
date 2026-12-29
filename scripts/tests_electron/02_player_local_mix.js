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

        // ==========================================
        // 22.c — Poignée de tiroir latérale (bord droit) pour la File d'attente
        // ==========================================
        {
            const trigger = document.getElementById("queue-edge-trigger");
            const handle = document.getElementById("queue-edge-handle");
            assert("QueueEdgeHandle DOM présent", Boolean(trigger && handle));

            const shapeSvg = handle ? handle.querySelector("svg.queue-edge-shape") : null;
            const iconSvg = handle ? handle.querySelector("svg.queue-edge-icon") : null;
            const remoteIconSvg = document.querySelector("#remote-edge-handle svg.remote-edge-icon");
            const gripLines = handle ? handle.querySelectorAll(".queue-edge-grip-line") : [];
            const allSvgs = handle ? handle.querySelectorAll("svg") : [];
            const oldBadge = document.getElementById("queue-edge-badge");
            const rawHandleText = handle ? `${handle.textContent || ""} ${handle.getAttribute("title") || ""} ${handle.getAttribute("aria-label") || ""}` : "";
            const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(rawHandleText);
            const iconSymmetryOk = Boolean(
                iconSvg && remoteIconSvg
                    && iconSvg.getAttribute("width") === remoteIconSvg.getAttribute("width")
                    && iconSvg.getAttribute("height") === remoteIconSvg.getAttribute("height")
                    && iconSvg.getAttribute("stroke") === "currentColor"
                    && iconSvg.getAttribute("stroke-width") === remoteIconSvg.getAttribute("stroke-width")
                    && getComputedStyle(iconSvg).opacity === getComputedStyle(remoteIconSvg).opacity
            );
            assert(
                "QueueEdgeHandle symétrique (silhouette SVG geometricPrecision + icône SVG discrète file d'attente, sans stries/badge, 0 emoji)",
                Boolean(shapeSvg)
                    && shapeSvg.getAttribute("shape-rendering") === "geometricPrecision"
                    && Boolean(iconSvg)
                    && shapeSvg !== iconSvg
                    && allSvgs.length === 2
                    && !oldBadge
                    && gripLines.length === 0
                    && iconSymmetryOk
                    && !hasEmoji,
                `shape=${Boolean(shapeSvg)}, icon=${Boolean(iconSvg)}, allSvgs=${allSvgs.length}, oldBadge=${Boolean(oldBadge)}, grips=${gripLines.length}, sym=${iconSymmetryOk}`
            );

            const prevLang = window.I18n && typeof window.I18n.getPreference === "function" ? window.I18n.getPreference() : "fr";
            const savedActiveModals = Array.from(document.querySelectorAll(".modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active"));
            const savedBodyClasses = [
                "queue-drawer-open",
                "settings-modal-open",
                "workshop-drawer-open",
                "video-playback-active"
            ].filter(c => document.body.classList.contains(c));
            const savedQueueForEdge = (window.AudioPlayer.userQueue || []).slice();
            const savedDrawerOpenForEdge = Boolean(window.AudioPlayer.isQueueDrawerOpen);
            try {
                // Désactiver temporairement les modales de démarrage pour tester l'état normal
                savedActiveModals.forEach(el => el.classList.remove("active"));
                savedBodyClasses.forEach(c => document.body.classList.remove(c));
                const prevTriggerTransition = trigger.style.transition;
                trigger.style.transition = "none";
                void trigger.offsetHeight;

                // Parité i18n FR / EN
                await window.I18n.setLanguage("en", false);
                const enTitle = window.I18n.tk("queue.edgeHandle.title");
                const enAria = window.I18n.tk("queue.edgeHandle.ariaLabel");
                const domEnTitle = handle.getAttribute("title");
                await window.I18n.setLanguage("fr", false);
                const frTitle = window.I18n.tk("queue.edgeHandle.title");
                const frAria = window.I18n.tk("queue.edgeHandle.ariaLabel");
                const domFrTitle = handle.getAttribute("title");
                assert(
                    "QueueEdgeHandle parité i18n FR/EN",
                    frTitle !== "queue.edgeHandle.title" && enTitle !== "queue.edgeHandle.title" && frTitle !== enTitle && frAria !== enAria && domEnTitle === enTitle && domFrTitle === frTitle,
                    `fr=${frTitle} | en=${enTitle} | domEn=${domEnTitle} | domFr=${domFrTitle}`
                );

                // Clic pour ouvrir / fermer la file d'attente
                window.AudioPlayer.closeQueueDrawer();
                const handleCs = getComputedStyle(handle);
                const handleRect = handle.getBoundingClientRect();
                assert("QueueEdgeHandle actif quand file fermée", getComputedStyle(trigger).pointerEvents === "auto");
                assert(
                    "QueueEdgeHandle permanent, profilé haut et fin (gouttière droite <= 28px)",
                    parseFloat(handleCs.opacity) >= 0.9 && handleCs.transform === "none" && handleRect.width > 0 && handleRect.width <= 28 && handleRect.height >= 170,
                    `opacity=${handleCs.opacity}, transform=${handleCs.transform}, width=${handleRect.width}, height=${handleRect.height}`
                );
                const flushRightDelta = Math.abs(window.innerWidth - handleRect.right);
                const probeX = Math.floor(handleRect.right - 2);
                const probeY = Math.floor(handleRect.top + handleRect.height / 2);
                const hitAtRightEdge = document.elementFromPoint(probeX, probeY);
                const stackAtEdge = document.elementsFromPoint(probeX, probeY).slice(0, 5).map(el => el.id || el.className || el.tagName);
                const isHandleOnTop = Boolean(hitAtRightEdge && (hitAtRightEdge === handle || handle.contains(hitAtRightEdge) || hitAtRightEdge === trigger));
                const scrollRootEl = document.getElementById("app-scroll-root");
                assert(
                    "QueueEdgeHandle collée au bord droit et au-dessus de la scrollbar (#app-scroll-root)",
                    Boolean(scrollRootEl) && flushRightDelta <= 2 && isHandleOnTop,
                    `scrollRoot=${Boolean(scrollRootEl)}, flushDelta=${flushRightDelta}, vis=${getComputedStyle(trigger).visibility}, op=${getComputedStyle(trigger).opacity}, z=${getComputedStyle(trigger).zIndex}, stack=${JSON.stringify(stackAtEdge)}`
                );

                handle.click();
                assert(
                    "QueueEdgeHandle clic ouvre la file d'attente et masque la poignée",
                    window.AudioPlayer.isQueueDrawerOpen === true
                        && document.body.classList.contains("queue-drawer-open")
                        && handle.getAttribute("aria-expanded") === "true"
                        && getComputedStyle(trigger).pointerEvents === "none"
                );

                window.AudioPlayer.closeQueueDrawer();
                assert(
                    "QueueEdgeHandle restauré après fermeture de la file",
                    window.AudioPlayer.isQueueDrawerOpen === false
                        && !document.body.classList.contains("queue-drawer-open")
                        && handle.getAttribute("aria-expanded") === "false"
                        && getComputedStyle(trigger).pointerEvents === "auto"
                );

                // Désactivation complète quand une modale est ouverte
                const tempModal = document.createElement("div");
                tempModal.className = "modal-backdrop active";
                tempModal.style.display = "none";
                document.body.appendChild(tempModal);
                try {
                    const peWithModal = getComputedStyle(trigger).pointerEvents;
                    handle.click();
                    assert(
                        "QueueEdgeHandle désactivé et bloqué quand une modale est ouverte",
                        peWithModal === "none" && window.AudioPlayer.isQueueDrawerOpen === false,
                        `pointerEvents=${peWithModal}, open=${window.AudioPlayer.isQueueDrawerOpen}`
                    );
                } finally {
                    tempModal.remove();
                }

                // 22.d — Forçage souris bord droit en plein écran uniquement + fermeture auto éphémère (#player-queue-drawer)
                const fed = window.FullscreenEdgeDrawers;
                const prevAppFs = Boolean(window.isAppFullscreen);
                const prevElecFs = fed ? Boolean(fed._electronFs) : false;
                const origHoldMs = fed ? fed.EDGE_HOLD_MS : 150;
                const origGraceMs = fed ? fed.EXIT_GRACE_MS : 250;
                const hadStartupGuideBefore = Boolean(document.querySelector("#startup-guide-modal-backdrop.active"));
                try {
                    const defaultTimingsOk = Boolean(
                        fed &&
                        fed.EDGE_HOLD_MS === 150 &&
                        fed.EXIT_MARGIN_PX === 60 &&
                        fed.EXIT_GRACE_MS === 250
                    );
                    if (fed) {
                        fed.EDGE_HOLD_MS = 18;
                        fed.EXIT_GRACE_MS = 24;
                    }
                    window.AudioPlayer.closeQueueDrawer();
                    if (window.RemoteDrawer && window.RemoteDrawer.isOpen()) window.RemoteDrawer.close();

                    const fireMove = (cx, cy, buttons = 0) => {
                        window.dispatchEvent(new MouseEvent("mousemove", {
                            bubbles: true,
                            cancelable: true,
                            clientX: Math.round(cx),
                            clientY: Math.round(cy),
                            buttons
                        }));
                    };

                    const w = window.innerWidth;
                    const h = window.innerHeight;
                    const midY = Math.round(h * 0.5);

                    // 1) Hors plein écran : maintien sur le bord droit -> zéro déclenchement
                    if (fed) {
                        fed._electronFs = false;
                        window.isAppFullscreen = false;
                        fed.syncFullscreen(false);
                    }
                    fireMove(w - 1, midY, 0);
                    await new Promise((r) => setTimeout(r, 32));
                    const inactiveOutsideFsOk = Boolean(defaultTimingsOk && window.AudioPlayer.isQueueDrawerOpen === false);
                    fireMove(Math.round(w * 0.5), midY, 0);

                    // 2) En plein écran : coins exclus (<15% / >85%), bouton enfoncé exclu, retrait avant délai annulé, maintien ouvre en mode éphémère
                    window.isAppFullscreen = true;
                    if (fed) fed.syncFullscreen(true);

                    fireMove(w - 1, Math.round(h * 0.06), 0); // Coin supérieur hors bande 15%-85%
                    await new Promise((r) => setTimeout(r, 30));
                    const cornerIgnoredOk = window.AudioPlayer.isQueueDrawerOpen === false;

                    fireMove(w - 1, midY, 1); // Bouton souris maintenu (drag/sélection)
                    await new Promise((r) => setTimeout(r, 30));
                    const dragIgnoredOk = window.AudioPlayer.isQueueDrawerOpen === false;
                    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: Math.round(w * 0.5), clientY: midY, buttons: 0 }));

                    fireMove(w - 1, midY, 0); // Passage bref puis retrait avant la fin du maintien
                    await new Promise((r) => setTimeout(r, 7));
                    fireMove(w - 80, midY, 0);
                    await new Promise((r) => setTimeout(r, 25));
                    const cancelledBeforeHoldOk = window.AudioPlayer.isQueueDrawerOpen === false;

                    fireMove(w - 1, midY, 0); // Maintien réel sur le bord droit
                    await new Promise((r) => setTimeout(r, 32));
                    const openedByRightEdgeOk = Boolean(
                        window.AudioPlayer.isQueueDrawerOpen === true &&
                        window.AudioPlayer.queueDrawerOpenedByEdge === true
                    );

                    // 3) Clic sur un contrôle interne -> ne s'épingle jamais ; tolérance <=60px & protection bouton maintenu ; fermeture auto >60px
                    const qDrawerEl = document.getElementById("player-queue-drawer");
                    const qWidth = Math.max(qDrawerEl ? qDrawerEl.offsetWidth : 440, 300);
                    const qLeft = Math.max(0, w - qWidth);
                    const mixSwitchBtn = document.getElementById("btn-local-mix-switch");
                    if (mixSwitchBtn && !mixSwitchBtn.disabled) {
                        mixSwitchBtn.click();
                        mixSwitchBtn.click();
                    } else if (qDrawerEl) {
                        qDrawerEl.click();
                    }
                    const stillEphemeralAfterClickOk = window.AudioPlayer.queueDrawerOpenedByEdge === true;

                    // Dans la marge de tolérance de 60 px (qLeft - 30) -> reste ouvert
                    if (qLeft > 40) {
                        fireMove(qLeft - 30, midY, 0);
                        await new Promise((r) => setTimeout(r, 38));
                    }
                    const keptInsideMarginOk = window.AudioPlayer.isQueueDrawerOpen === true;

                    // Au-delà de 60 px mais avec bouton souris maintenu -> suspendu tant que non relâché
                    const farLeftX = Math.max(10, qLeft - 110);
                    window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: farLeftX, clientY: midY, buttons: 1 }));
                    fireMove(farLeftX, midY, 1);
                    await new Promise((r) => setTimeout(r, 38));
                    const suspendedWhileButtonHeldOk = window.AudioPlayer.isQueueDrawerOpen === true;

                    // Relâchement hors marge -> fermeture automatique
                    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: farLeftX, clientY: midY, buttons: 0 }));
                    await new Promise((r) => setTimeout(r, 42));
                    const autoClosedAfterExitOk = Boolean(
                        window.AudioPlayer.isQueueDrawerOpen === false &&
                        window.AudioPlayer.queueDrawerOpenedByEdge === false
                    );

                    // 4) Ouverture manuelle au clic sur #queue-edge-handle -> ne se referme jamais seule à la sortie
                    handle.click();
                    const manualOpenFlagOk = Boolean(
                        window.AudioPlayer.isQueueDrawerOpen === true &&
                        window.AudioPlayer.queueDrawerOpenedByEdge === false
                    );
                    fireMove(farLeftX, midY, 0);
                    await new Promise((r) => setTimeout(r, 42));
                    const manualStaysOpenOk = Boolean(manualOpenFlagOk && window.AudioPlayer.isQueueDrawerOpen === true);
                    window.AudioPlayer.closeQueueDrawer();

                    assert(
                        "QueueDrawer — Forçage bord droit actif uniquement en plein écran (bande 15%-85%, 150ms) & fermeture auto éphémère (+60px / 250ms, jamais épinglé)",
                        inactiveOutsideFsOk && cornerIgnoredOk && dragIgnoredOk && cancelledBeforeHoldOk &&
                            openedByRightEdgeOk && stillEphemeralAfterClickOk && keptInsideMarginOk &&
                            suspendedWhileButtonHeldOk && autoClosedAfterExitOk && manualStaysOpenOk,
                        JSON.stringify({
                            inactiveOutsideFsOk, cornerIgnoredOk, dragIgnoredOk, cancelledBeforeHoldOk,
                            openedByRightEdgeOk, stillEphemeralAfterClickOk, keptInsideMarginOk,
                            suspendedWhileButtonHeldOk, autoClosedAfterExitOk, manualStaysOpenOk
                        })
                    );
                } finally {
                    if (fed) {
                        fed.EDGE_HOLD_MS = origHoldMs;
                        fed.EXIT_GRACE_MS = origGraceMs;
                        fed._electronFs = prevElecFs;
                        window.isAppFullscreen = prevAppFs;
                        fed.syncFullscreen(prevAppFs);
                    } else {
                        window.isAppFullscreen = prevAppFs;
                    }
                    if (!hadStartupGuideBefore && document.querySelector("#startup-guide-modal-backdrop.active")) {
                        if (typeof window.closeStartupGuideModal === "function") {
                            window.closeStartupGuideModal();
                        } else {
                            document.getElementById("startup-guide-modal-backdrop").classList.remove("active");
                        }
                    }
                }
            } finally {
                window.AudioPlayer.userQueue = savedQueueForEdge;
                window.AudioPlayer.updateQueueBadges();
                if (savedDrawerOpenForEdge) {
                    window.AudioPlayer.openQueueDrawer();
                } else {
                    window.AudioPlayer.closeQueueDrawer();
                }
                savedActiveModals.forEach(el => el.classList.add("active"));
                savedBodyClasses.forEach(c => document.body.classList.add(c));
                trigger.style.transition = "";
                if (window.I18n && prevLang && window.I18n.getPreference() !== prevLang) {
                    await window.I18n.setLanguage(prevLang, false);
                }
            }
        }

