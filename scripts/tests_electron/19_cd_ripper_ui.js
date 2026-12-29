
        // 48. Rip CD Audio (Lot 6) : 5e onglet dedie, etats disque, MusicBrainz/offline, formats, WS, PartyLock & filtre Sas
        {
            const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const origFetchCd = window.fetch;
            const origLoadAlbumInEditorCd = window.loadAlbumInEditor;
            const origPartyLockActive = window.isPartyLockActive;
            const origPartyLock = window.PartyLock;
            const origTheme = document.documentElement.getAttribute("data-theme");
            const origSasFilter = window.tempSasSourceFilter;

            try {
                window.loadAlbumInEditor = async () => {};
                // 48.1 Presence du 5e onglet Rip CD et non-pollution de #tab-download
                const navTabs = Array.from(document.querySelectorAll("#main-nav-tabs .nav-tab")).map((b) => b.getAttribute("data-tab"));
                const tabDownload = document.getElementById("tab-download");
                const tabCdRip = document.getElementById("tab-cd-rip");
                const downloadClean = Boolean(tabDownload && !tabDownload.querySelector("#cd-drive-select") && !tabDownload.querySelector("#cd-start-rip-btn"));
                const cdFormatSel = document.getElementById("cd-format-select");
                const cdModeSel = document.getElementById("cd-mode-select");
                const cdSpeedSel = document.getElementById("cd-speed-select");
                const formatOptions = cdFormatSel ? Array.from(cdFormatSel.options).map((o) => o.value) : [];
                const speedOptions = cdSpeedSel ? Array.from(cdSpeedSel.options).map((o) => o.value) : [];
                const expectedFormats = ["aac_256", "flac", "alac", "mp3_320", "opus_192", "wav"];
                const hasAll6Formats = expectedFormats.every((f) => formatOptions.includes(f)) && formatOptions.length === 6;

                assert(
                    "Rip CD — 5e onglet dedie, #tab-download non pollue, 6 formats + defauts aac_256 / standard / vitesse max",
                    navTabs.join(",") === "tab-search,tab-download,tab-cd-rip,tab-editor,tab-export" &&
                    Boolean(tabCdRip) &&
                    downloadClean &&
                    hasAll6Formats &&
                    Boolean(cdFormatSel && cdFormatSel.value === "aac_256") &&
                    Boolean(cdModeSel && cdModeSel.value === "standard") &&
                    Boolean(cdSpeedSel && cdSpeedSel.value === "0" && speedOptions.join(",") === "0,16,8,4,2"),
                    `tabs=${navTabs.join(",")}, clean=${downloadClean}, fmts=${formatOptions.join(",")}, defFmt=${cdFormatSel ? cdFormatSel.value : ""}, defMode=${cdModeSel ? cdModeSel.value : ""}, speeds=${speedOptions.join(",")}`
                );

                // Mock programmable pour tous les etats disque
                let mockScenario = "no_drive";
                let startRipCalled = 0;
                window.fetch = async (url, init) => {
                    const u = String(url || "");
                    if (u.startsWith("/api/cd/drives")) {
                        if (mockScenario === "no_drive") {
                            return { ok: true, status: 200, json: async () => ({ drives: [] }) };
                        }
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                drives: [{ letter: "E:", device_path: "\\\\.\\E:", root_path: "E:\\", has_media: mockScenario !== "empty_drive", busy: false }]
                            })
                        };
                    }
                    if (u.startsWith("/api/cd/inspect")) {
                        if (mockScenario === "empty_drive") {
                            return { ok: true, status: 200, json: async () => ({ drive_letter: "E:", has_media: false, disc_type: null, tracks: [] }) };
                        }
                        if (mockScenario === "data_disc") {
                            return { ok: true, status: 200, json: async () => ({ drive_letter: "E:", has_media: true, disc_type: "data_disc_only", tracks: [] }) };
                        }
                        if (mockScenario === "enhanced_mb") {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    drive_letter: "E:",
                                    has_media: true,
                                    disc_type: "enhanced_cd",
                                    discid: "49HHV7Eb8UKF3aQiNmu1GR8vKTY-",
                                    total_audio_seconds: 360,
                                    audio_track_count: 2,
                                    data_track_count: 1,
                                    tracks: [
                                        { number: 1, duration_seconds: 180, title: "Track 01", artist: "" },
                                        { number: 2, duration_seconds: 180, title: "Track 02", artist: "" }
                                    ],
                                    cd_text: null,
                                    musicbrainz: {
                                        found: true,
                                        match_type: "exact",
                                        offline: false,
                                        releases: [
                                            {
                                                release_mbid: "rel-1",
                                                release_group_mbid: "rg-1",
                                                title: "Edition Standard",
                                                artist: "Daft Punk",
                                                year: "2001",
                                                country: "FR",
                                                disc_number: 1,
                                                total_discs: 1,
                                                cover_url: "/static/placeholder-cover.svg",
                                                tracks: [
                                                    { number: 1, title: "One More Time", artist: "Daft Punk" },
                                                    { number: 2, title: "Aerodynamic", artist: "Daft Punk" }
                                                ]
                                            },
                                            {
                                                release_mbid: "rel-2",
                                                release_group_mbid: "rg-1",
                                                title: "Edition Collector",
                                                artist: "Daft Punk",
                                                year: "2002",
                                                country: "JP",
                                                disc_number: 2,
                                                total_discs: 2,
                                                cover_url: "/static/placeholder-cover.svg",
                                                tracks: [
                                                    { number: 1, title: "One More Time (JP)", artist: "Daft Punk" },
                                                    { number: 2, title: "Aerodynamic (JP)", artist: "Daft Punk" }
                                                ]
                                            }
                                        ]
                                    }
                                })
                            };
                        }
                        // offline_manual
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                drive_letter: "E:",
                                has_media: true,
                                disc_type: "audio_cd",
                                discid: "offline-id",
                                total_audio_seconds: 200,
                                audio_track_count: 1,
                                data_track_count: 0,
                                tracks: [{ number: 1, duration_seconds: 200, title: "Track 01", artist: "" }],
                                cd_text: { album_title: "CD Text Album", album_artist: "CD Text Artist", genre: "Jazz" },
                                musicbrainz: { found: false, match_type: "offline", offline: true, releases: [] }
                            })
                        };
                    }
                    if (u.startsWith("/api/library/tag-suggestions")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                genres: ["Rock", "Electronic", "Jazz"],
                                artists: ["Daft Punk", "Bryan Adams", "Michael Jackson"],
                                albums: ["Discovery", "So Far So Good", "Thriller"]
                            })
                        };
                    }
                    if (u.startsWith("/api/cd/rip/status")) {
                        return { ok: true, status: 200, json: async () => ({ active: false, jobs: [] }) };
                    }
                    if (u.startsWith("/api/cd/rip/start")) {
                        startRipCalled++;
                        return { ok: true, status: 200, json: async () => ({ success: true, task_id: "mock-rip-1" }) };
                    }
                    if (u.startsWith("/api/cd/rip/report")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                found: true,
                                report: {
                                    status: "corrected",
                                    audio_format: "flac",
                                    rip_mode: "paranoid",
                                    sectors_clean: 149,
                                    sectors_corrected: 1,
                                    sectors_unreadable: 0,
                                    tracks: [{ track_number: 1, status: "corrected", sectors_clean: 149, sectors_corrected: 1, sectors_unreadable: 0 }]
                                }
                            })
                        };
                    }
                    if (u.includes("/api/albums") && !u.includes("/external")) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({
                                temp_albums: [
                                    {
                                        name: "Web Artist - Web Album",
                                        title: "Web Album",
                                        artist: "Web Artist",
                                        path: "C:\\MockTemp\\Web Album",
                                        track_count: 8,
                                        is_cd_rip: false,
                                        is_flac: false,
                                        cd_rip_report: null
                                    },
                                    {
                                        name: "CD Artist - CD Album",
                                        title: "CD Album",
                                        artist: "CD Artist",
                                        path: "C:\\MockTemp\\CD Album",
                                        track_count: 10,
                                        is_cd_rip: true,
                                        is_flac: true,
                                        cd_rip_report: {
                                            status: "corrected",
                                            sectors_clean: 149,
                                            sectors_corrected: 1,
                                            sectors_unreadable: 0,
                                            audio_format: "flac",
                                            rip_mode: "paranoid",
                                            tracks_count: 10
                                        }
                                    }
                                ]
                            })
                        };
                    }
                    return origFetchCd(url, init);
                };

                // Ouvrir l'Atelier sur tab-cd-rip
                if (typeof window.openWorkshopDrawer === "function") {
                    window.openWorkshopDrawer("tab-cd-rip");
                }
                await waitMs(80);

                // 48.2 Etats visuels : 0 lecteur -> lecteur vide -> disque donnees
                mockScenario = "no_drive";
                await window.CdRipperUI.refreshDrives();
                const noDriveVisible = document.getElementById("cd-empty-state")?.style.display === "flex";

                mockScenario = "empty_drive";
                await window.CdRipperUI.refreshDrives();
                const emptyDriveVisible = document.getElementById("cd-empty-state")?.style.display === "flex" &&
                    document.getElementById("cd-data-disc-go-local-btn")?.style.display === "none";

                mockScenario = "data_disc";
                await window.CdRipperUI.scanDisc();
                const dataDiscGoLocalVisible = document.getElementById("cd-data-disc-go-local-btn")?.style.display === "inline-flex";

                assert(
                    "Rip CD — Etats visuels 0 lecteur, lecteur vide et CD donnees pur (avec redirection import local)",
                    noDriveVisible && emptyDriveVisible && dataDiscGoLocalVisible,
                    `noDrive=${noDriveVisible}, empty=${emptyDriveVisible}, dataDiscBtn=${dataDiscGoLocalVisible}`
                );

                // 48.3 CD-Extra + MusicBrainz (selecteur de pressage + piste data grisee non cochable) + repli hors-ligne
                mockScenario = "enhanced_mb";
                await window.CdRipperUI.scanDisc();
                const enhancedNoticeVis = document.getElementById("cd-enhanced-notice")?.style.display === "inline-flex";
                const dataRowDisabled = Boolean(document.querySelector("#cd-tracks-tbody tr.cd-track-row-data input[type='checkbox'][disabled]"));
                const relSel = document.getElementById("cd-mb-release-select");
                const albumField = document.getElementById("cd-field-album");
                const discNumField = document.getElementById("cd-field-disc-num");
                const rel1Ok = Boolean(albumField && albumField.value === "Edition Standard");
                if (relSel) {
                    relSel.value = "1";
                    relSel.dispatchEvent(new Event("change"));
                }
                const rel2Ok = Boolean(albumField && albumField.value === "Edition Collector" && discNumField && discNumField.value === "2");

                mockScenario = "offline_manual";
                await window.CdRipperUI.scanDisc();
                const offlineCdTextOk = Boolean(albumField && albumField.value === "CD Text Album");

                assert(
                    "Rip CD — CD-Extra (piste data grisee), switch pressage MusicBrainz et repli hors-ligne CD-Text",
                    enhancedNoticeVis && dataRowDisabled && rel1Ok && rel2Ok && offlineCdTextOk,
                    `enhanced=${enhancedNoticeVis}, dataDisabled=${dataRowDisabled}, rel1=${rel1Ok}, rel2=${rel2Ok}, offline=${offlineCdTextOk}`
                );

                // 48.4 Garde-fou PartyLock bloquant startRip + simulation WS progress & completed
                let partyLockPrompted = 0;
                window.isPartyLockActive = true;
                window.PartyLock = {
                    requestUnlock: () => { partyLockPrompted++; },
                    updateUI: () => {}
                };
                startRipCalled = 0;
                await window.CdRipperUI.startRip();
                const blockedByPartyLock = partyLockPrompted === 1 && startRipCalled === 0;
                window.isPartyLockActive = false;

                const tBaseMs = Date.now();
                window.handleWsEvent({
                    type: "cd_rip_status",
                    state: "ripping",
                    artist: "Daft Punk",
                    album: "Discovery",
                    current_track: 1,
                    total_tracks: 2,
                    current_track_title: "One More Time",
                    overall_percent: 10,
                    sectors_clean: 30,
                    sectors_corrected: 0,
                    sectors_unreadable: 0,
                    _testNowMs: tBaseMs
                });
                window.handleWsEvent({
                    type: "cd_rip_progress",
                    state: "ripping",
                    artist: "Daft Punk",
                    album: "Discovery",
                    current_track: 1,
                    total_tracks: 2,
                    current_track_title: "One More Time",
                    overall_percent: 45,
                    sectors_clean: 120,
                    sectors_corrected: 1,
                    sectors_unreadable: 0,
                    _testNowMs: tBaseMs + 2500
                });
                const progressVisible = document.getElementById("cd-progress-card")?.style.display === "block";
                const pctText = document.getElementById("cd-progress-percent")?.textContent || "";
                const secText = document.getElementById("cd-metric-sectors")?.textContent || "";
                const speedText = document.getElementById("cd-metric-speed")?.textContent || "";
                const dualSpeedOk = /^x\d+\.\d+\s+\((?:moy\.|avg\.)\s+x\d+\.\d+\)$/.test(speedText);
                const liveSasPhaseTxt = document.querySelector("#temp-live-download-card .temp-live-dl-phase-label")?.textContent || "";
                const liveSasCdLabelOk = liveSasPhaseTxt.toLowerCase().includes("cd") && !liveSasPhaseTxt.toLowerCase().includes("téléchargement");

                window.handleWsEvent({
                    type: "cd_rip_status",
                    state: "completed",
                    artist: "Daft Punk",
                    album: "Discovery",
                    output_album_dir: "C:\\MockTemp\\CD Album",
                    report_summary: {
                        status: "corrected",
                        sectors_clean: 149,
                        sectors_corrected: 1,
                        sectors_unreadable: 0,
                        audio_format: "flac",
                        rip_mode: "paranoid",
                        tracks_count: 2
                    }
                });
                const resultVisible = document.getElementById("cd-result-card")?.style.display === "block";

                assert(
                    "Rip CD — Garde-fou PartyLock + WS live compteurs (120/1/0), double vitesse (inst + moy) & tuile live Sas CD",
                    blockedByPartyLock && progressVisible && pctText === "45%" && secText === "120 / 1 / 0" && dualSpeedOk && liveSasCdLabelOk && resultVisible,
                    `partyBlocked=${blockedByPartyLock}, progVis=${progressVisible}, pct=${pctText}, sec=${secText}, speed=${speedText}, liveSas=${liveSasPhaseTxt}, resVis=${resultVisible}`
                );

                // 48.5 Switch Sas Tous / Web / CD + badge HD FLAC + pastille qualite CD cliquable -> modale rapport
                if (typeof window.switchWorkflowTab === "function") {
                    window.switchWorkflowTab("tab-editor");
                }
                window.setTempSasSourceFilter("all");
                await waitMs(120);
                const allCards = Array.from(document.querySelectorAll("#temp-albums-grid .album-card-temp"));
                const countAll = allCards.length;
                const webCard = allCards.find((c) => c.dataset.path === "C:\\MockTemp\\Web Album");
                const cdCardInAll = allCards.find((c) => c.dataset.path === "C:\\MockTemp\\CD Album");
                const hdOnFlac = Boolean(cdCardInAll && cdCardInAll.querySelector(".hd-flac-badge"));
                const noHdOnNonFlac = Boolean(webCard && !webCard.querySelector(".hd-flac-badge"));

                window.setTempSasSourceFilter("web");
                await waitMs(120);
                const countWeb = document.querySelectorAll("#temp-albums-grid .album-card-temp").length;

                window.setTempSasSourceFilter("cd");
                await waitMs(120);
                const cdCards = document.querySelectorAll("#temp-albums-grid .album-card-temp");
                const countCd = cdCards.length;
                const cdQualityPill = cdCards[0] ? cdCards[0].querySelector(".sas-cd-quality-pill") : null;
                if (cdQualityPill) cdQualityPill.click();
                await waitMs(100);
                const reportModalOpen = document.getElementById("cd-rip-report-modal")?.style.display === "flex";
                const reportHasBody = Boolean((document.getElementById("cd-report-modal-body")?.textContent || "").includes("149"));
                window.CdRipperUI.closeReportModal();

                assert(
                    "Rip CD — Filtre Sas Tous/Web/CD (2/1/1), badge HD FLAC uniquement sur FLAC et modale rapport",
                    countAll === 2 && countWeb === 1 && countCd === 1 && hdOnFlac && noHdOnNonFlac && Boolean(cdQualityPill) && reportModalOpen && reportHasBody,
                    `all=${countAll}, web=${countWeb}, cd=${countCd}, hdFlac=${hdOnFlac}, noHdWeb=${noHdOnNonFlac}, pill=${Boolean(cdQualityPill)}, modal=${reportModalOpen}, body=${reportHasBody}`
                );

                // 48.5b Autocompletion bibliotheque + rafraichissement live depuis le Sas (sans rechargement)
                await window.CdRipperUI.loadAutocompleteSuggestions(true);
                window.tempAlbumsList = [
                    ...(Array.isArray(window.tempAlbumsList) ? window.tempAlbumsList : []),
                    { artist: "Sas Only Artist", title: "Sas Exclusive LP", genre: "Synthpop", path: "C:\\MockTemp\\SasOnly" }
                ];
                window.CdRipperUI.refreshAutocompleteFromSas();

                const genreIn = document.getElementById("cd-field-genre");
                const artistIn = document.getElementById("cd-field-artist");
                const albumIn = document.getElementById("cd-field-album");
                let acGenreOk = false, acArtistOk = false, acAlbumOk = false, acTrackArtistOk = false;
                let acSasGenreOk = false, acSasArtistOk = false, acSasAlbumOk = false;
                if (genreIn) {
                    genreIn.value = "roc";
                    genreIn.dispatchEvent(new Event("input"));
                    acGenreOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Rock");
                    genreIn.value = "synth";
                    genreIn.dispatchEvent(new Event("input"));
                    acSasGenreOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Synthpop");
                }
                if (artistIn) {
                    artistIn.value = "bryan";
                    artistIn.dispatchEvent(new Event("input"));
                    acArtistOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Bryan Adams");
                    artistIn.value = "sas only";
                    artistIn.dispatchEvent(new Event("input"));
                    acSasArtistOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Sas Only Artist");
                }
                if (albumIn) {
                    albumIn.value = "thrill";
                    albumIn.dispatchEvent(new Event("input"));
                    acAlbumOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Thriller");
                    albumIn.value = "sas excl";
                    albumIn.dispatchEvent(new Event("input"));
                    acSasAlbumOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Sas Exclusive LP");
                }
                const trArtIn = document.querySelector("#cd-tracks-tbody .cd-track-artist-input");
                if (trArtIn) {
                    trArtIn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
                    trArtIn.value = "michael";
                    trArtIn.dispatchEvent(new Event("input"));
                    acTrackArtistOk = (document.getElementById("cd-ac-dropdown")?.textContent || "").includes("Michael Jackson");
                }
                assert(
                    "Rip CD — Autocompletion bibliotheque + Sas live (Genre, Artiste album/piste, Album) sans rechargement",
                    acGenreOk && acArtistOk && acAlbumOk && acTrackArtistOk && acSasGenreOk && acSasArtistOk && acSasAlbumOk,
                    `genre=${acGenreOk}, artist=${acArtistOk}, album=${acAlbumOk}, trackArtist=${acTrackArtistOk}, sasG=${acSasGenreOk}, sasA=${acSasArtistOk}, sasAlb=${acSasAlbumOk}`
                );

                // 48.6 Themes Sombre / Clair & zero debordement des 5 onglets
                document.documentElement.setAttribute("data-theme", "light");
                await waitMs(30);
                const navEl = document.getElementById("main-nav-tabs");
                const lightNoOverflow = Boolean(navEl && navEl.scrollWidth <= navEl.clientWidth + 4);
                document.documentElement.removeAttribute("data-theme");
                await waitMs(30);
                const darkNoOverflow = Boolean(navEl && navEl.scrollWidth <= navEl.clientWidth + 4);

                assert(
                    "Rip CD — Themes Sombre/Clair et absence de debordement des 5 onglets",
                    lightNoOverflow && darkNoOverflow,
                    `lightOk=${lightNoOverflow}, darkOk=${darkNoOverflow}`
                );

                // 48.7 Persistance localStorage des 4 reglages Rip CD & masquage CSS spin-buttons
                const fmtSelPref = document.getElementById("cd-format-select");
                const modeSelPref = document.getElementById("cd-mode-select");
                const speedSelPref = document.getElementById("cd-speed-select");
                const ejectChkPref = document.getElementById("cd-eject-when-done");
                const prevPrefsRaw = localStorage.getItem("soundstash_cd_rip_prefs_v1");
                if (fmtSelPref && modeSelPref && speedSelPref && ejectChkPref) {
                    fmtSelPref.value = "flac";
                    fmtSelPref.dispatchEvent(new Event("change"));
                    modeSelPref.value = "paranoid";
                    modeSelPref.dispatchEvent(new Event("change"));
                    speedSelPref.value = "4";
                    speedSelPref.dispatchEvent(new Event("change"));
                    ejectChkPref.checked = true;
                    ejectChkPref.dispatchEvent(new Event("change"));
                }
                const savedPrefs = JSON.parse(localStorage.getItem("soundstash_cd_rip_prefs_v1") || "{}");
                // Verifier qu'un scanDisc (2 pistes + MusicBrainz) ne reinitialise pas les 4 choix
                mockScenario = "enhanced_mb";
                await window.CdRipperUI.scanDisc();
                const prefsKeptAfterScan = Boolean(
                    fmtSelPref && fmtSelPref.value === "flac" &&
                    modeSelPref && modeSelPref.value === "paranoid" &&
                    speedSelPref && speedSelPref.value === "4" &&
                    ejectChkPref && ejectChkPref.checked === true
                );
                if (prevPrefsRaw === null) localStorage.removeItem("soundstash_cd_rip_prefs_v1");
                else localStorage.setItem("soundstash_cd_rip_prefs_v1", prevPrefsRaw);

                const discNumIn = document.getElementById("cd-field-disc-num");
                const discApp = discNumIn ? getComputedStyle(discNumIn).appearance : "";
                const spinHidden = discApp === "textfield" || discApp === "none";
                assert(
                    "Rip CD — Persistance localStorage des 4 reglages (conserves apres scan) et spin-buttons masques",
                    savedPrefs.audio_format === "flac" && savedPrefs.rip_mode === "paranoid" && savedPrefs.read_speed === "4" && savedPrefs.eject_when_done === true && prefsKeptAfterScan && spinHidden,
                    `saved=${JSON.stringify(savedPrefs)}, kept=${prefsKeptAfterScan}, appearance=${discApp}`
                );

                // 48.8 Cycle pre-ecoute CD (Play pause lecteur principal, bascule piste le garde en pause, Stop le relance)
                const origAp = window.AudioPlayer;
                const origAudioPlay = window.HTMLMediaElement && window.HTMLMediaElement.prototype.play;
                const mockMainAudio = new EventTarget();
                mockMainAudio.paused = false;
                mockMainAudio.volume = 0.7;
                mockMainAudio.muted = false;
                let mainPauseCalls = 0;
                let mainPlayCalls = 0;
                const mockAp = {
                    isPlaying: true,
                    volume: 0.7,
                    isMuted: false,
                    audio: mockMainAudio,
                    pause() {
                        mainPauseCalls += 1;
                        this.isPlaying = false;
                        mockMainAudio.paused = true;
                        return Promise.resolve();
                    },
                    play() {
                        mainPlayCalls += 1;
                        this.isPlaying = true;
                        mockMainAudio.paused = false;
                        return Promise.resolve();
                    }
                };
                try {
                    if (origAudioPlay) {
                        window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
                    }
                    window.AudioPlayer = mockAp;
                    const prevBtns = document.querySelectorAll("#cd-tracks-tbody .cd-preview-btn");
                    let p1Playing = false, p2Playing = false, p1PausedMain = false, p2KeptPaused = false, stopResumedMain = false;
                    if (prevBtns.length >= 2) {
                        prevBtns[0].click();
                        p1Playing = prevBtns[0].classList.contains("is-playing");
                        p1PausedMain = (mainPauseCalls === 1 && !mockAp.isPlaying && mainPlayCalls === 0);

                        prevBtns[1].click();
                        p2Playing = prevBtns[1].classList.contains("is-playing") && !prevBtns[0].classList.contains("is-playing");
                        p2KeptPaused = (mainPlayCalls === 0 && !mockAp.isPlaying);

                        prevBtns[1].click();
                        stopResumedMain = (!prevBtns[1].classList.contains("is-playing") && mainPlayCalls === 1 && mockAp.isPlaying);
                    }
                    assert(
                        "Rip CD — Pre-ecoute WAV met en pause le lecteur principal, bascule sans reprise et relance au Stop",
                        p1Playing && p1PausedMain && p2Playing && p2KeptPaused && stopResumedMain,
                        `p1=${p1Playing}, paused=${p1PausedMain}, p2=${p2Playing}, keptPaused=${p2KeptPaused}, resumed=${stopResumedMain}`
                    );
                } finally {
                    window.CdRipperUI.stopPreview(false);
                    window.AudioPlayer = origAp;
                    if (origAudioPlay) window.HTMLMediaElement.prototype.play = origAudioPlay;
                }

                // 48.9 Separateurs Disque 1 / Disque 2 en Collection (absents sur mono) & index exact sur piste 1 du Disque 2
                if (window.AudioPlayer && typeof window.AudioPlayer.openAlbumDetail === "function") {
                    const origLoadAlbum = window.AudioPlayer.loadAlbum;
                    let capturedLoadOpts = null;
                    window.AudioPlayer.loadAlbum = function (p, opts) { capturedLoadOpts = { p, opts }; };
                    window.fetch = async (input, init) => {
                        const url = typeof input === "string" ? input : (input && input.url) || "";
                        if (url.includes("/api/album/info") && url.includes("MockMultiDisc")) {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    album_name: "The Wall",
                                    album_artist: "Pink Floyd",
                                    year: "1979",
                                    genre: "Rock",
                                    is_multi_disc: true,
                                    tracks: [
                                        { title: "Hey You", track_number: "01", disc_number: 2, filepath: "C:\\MockMultiDisc\\CD 2\\01 Hey You.flac", format: "FLAC", duration: "4:40" },
                                        { title: "In The Flesh", track_number: "01", disc_number: 1, filepath: "C:\\MockMultiDisc\\CD 1\\01 In The Flesh.flac", format: "FLAC", duration: "3:19" },
                                        { title: "The Thin Ice", track_number: "02", disc_number: 1, filepath: "C:\\MockMultiDisc\\CD 1\\02 The Thin Ice.flac", format: "FLAC", duration: "2:28" },
                                        { title: "Run Like Hell", track_number: "02", disc_number: 2, filepath: "C:\\MockMultiDisc\\CD 2\\02 Run Like Hell.flac", format: "FLAC", duration: "4:22" }
                                    ]
                                })
                            };
                        }
                        if (url.includes("/api/album/info") && url.includes("MockMonoDisc")) {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    album_name: "Single LP",
                                    album_artist: "Solo Artist",
                                    year: "2020",
                                    genre: "Pop",
                                    is_multi_disc: false,
                                    tracks: [
                                        { title: "Track One", track_number: "01", disc_number: 1, filepath: "C:\\MockMonoDisc\\01 Track One.m4a", format: "M4A", duration: "3:10" },
                                        { title: "Track Two", track_number: "02", disc_number: 1, filepath: "C:\\MockMonoDisc\\02 Track Two.m4a", format: "M4A", duration: "3:20" }
                                    ]
                                })
                            };
                        }
                        return origFetchCd(input, init);
                    };
                    try {
                        await window.AudioPlayer.openAlbumDetail("C:\\MockMultiDisc");
                        const seps = Array.from(document.querySelectorAll("#player-album-detail-block .player-disc-separator"));
                        const sepTexts = seps.map(s => s.textContent.trim());
                        const trkItems = Array.from(document.querySelectorAll("#player-album-detail-block .player-track-item"));
                        const d2t1Item = trkItems[2];
                        const d2t1IdxAttr = d2t1Item ? d2t1Item.getAttribute("data-trk-idx") : null;
                        const d2t1Title = d2t1Item ? (d2t1Item.querySelector(".player-track-item-title")?.textContent || "") : "";
                        const d2t1PlayBtn = d2t1Item ? d2t1Item.querySelector(".btn-detail-trk-play") : null;
                        if (d2t1PlayBtn) d2t1PlayBtn.click();
                        const submetaTxt = document.querySelector("#player-album-detail-block .all-album-submeta")?.textContent || "";

                        await window.AudioPlayer.openAlbumDetail("C:\\MockMonoDisc");
                        const monoSeps = document.querySelectorAll("#player-album-detail-block .player-disc-separator").length;
                        if (typeof window.AudioPlayer.closeAlbumDetail === "function") {
                            window.AudioPlayer.closeAlbumDetail(false);
                        }
                        assert(
                            "Collection — Separateurs Disque 1/2 (0 sur mono), tri strict et clic piste 1 Disque 2 sans decalage",
                            seps.length === 2 && /1/.test(sepTexts[0] || "") && /2/.test(sepTexts[1] || "") && d2t1IdxAttr === "2" && d2t1Title === "Hey You" && capturedLoadOpts && capturedLoadOpts.opts && capturedLoadOpts.opts.startTrackIndex === 2 && /2\s*(disques|discs)/i.test(submetaTxt) && monoSeps === 0,
                            `seps=${JSON.stringify(sepTexts)}, idx=${d2t1IdxAttr}, title=${d2t1Title}, startIdx=${capturedLoadOpts && capturedLoadOpts.opts && capturedLoadOpts.opts.startTrackIndex}, submeta=${submetaTxt}, monoSeps=${monoSeps}`
                        );
                    } finally {
                        window.AudioPlayer.loadAlbum = origLoadAlbum;
                    }
                }

                // 48.10 Option Gestion multi-disques dans Mode Edition & Sas & Editeur (auto multi, off mono, renumerotation par disque)
                if (typeof origLoadAlbumInEditorCd === "function") {
                    window.loadAlbumInEditor = origLoadAlbumInEditorCd;
                    window.fetch = async (input, init) => {
                        const url = typeof input === "string" ? input : (input && input.url) || "";
                        if (url.includes("/api/album/info") && url.includes("MockEditorMulti")) {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    album_dir: "C:\\MockEditorMulti",
                                    album_name: "Double Sas",
                                    album_artist: "Band",
                                    year: "2000",
                                    genre: "Rock",
                                    is_multi_disc: true,
                                    tracks: [
                                        { filename: "01 A.flac", filepath: "C:\\MockEditorMulti\\CD 1\\01 A.flac", title: "A", artist: "Band", track_number: "01", disc_number: 1 },
                                        { filename: "01 B.flac", filepath: "C:\\MockEditorMulti\\CD 2\\01 B.flac", title: "B", artist: "Band", track_number: "01", disc_number: 2 }
                                    ]
                                })
                            };
                        }
                        if (url.includes("/api/album/info") && url.includes("MockEditorMono")) {
                            return {
                                ok: true,
                                status: 200,
                                json: async () => ({
                                    album_dir: "C:\\MockEditorMono",
                                    album_name: "YouTube Mono",
                                    album_artist: "YT Artist",
                                    year: "2023",
                                    genre: "Pop",
                                    is_multi_disc: false,
                                    tracks: [
                                        { filename: "01 One.m4a", filepath: "C:\\MockEditorMono\\01 One.m4a", title: "One", artist: "YT Artist", track_number: "01", disc_number: 1 },
                                        { filename: "02 Two.m4a", filepath: "C:\\MockEditorMono\\02 Two.m4a", title: "Two", artist: "YT Artist", track_number: "02", disc_number: 1 },
                                        { filename: "03 Three.m4a", filepath: "C:\\MockEditorMono\\03 Three.m4a", title: "Three", artist: "YT Artist", track_number: "03", disc_number: 1 }
                                    ]
                                })
                            };
                        }
                        return origFetchCd(input, init);
                    };

                    await window.loadAlbumInEditor("C:\\MockEditorMulti", false);
                    const edToggle = document.getElementById("editor-multidisc-toggle");
                    const edAutoOn = Boolean(edToggle && edToggle.checked && document.getElementById("editor-tracks-table")?.classList.contains("show-multidisc-col"));

                    await window.loadAlbumInEditor("C:\\MockEditorMono", false);
                    const edAutoOff = Boolean(edToggle && !edToggle.checked);
                    let edPerDiscNums = [];
                    if (edToggle) {
                        edToggle.checked = true;
                        edToggle.dispatchEvent(new Event("change"));
                        const discInputs = document.querySelectorAll("#tracks-table-body .editor-trk-disc-input");
                        if (discInputs.length >= 3) {
                            discInputs[2].value = "2";
                        }
                        const edRenum = document.getElementById("editor-renumber-tracks-btn");
                        if (edRenum) edRenum.click();
                        edPerDiscNums = Array.from(document.querySelectorAll("#tracks-table-body .track-num-badge")).map(b => b.textContent.trim());
                    }

                    // Mode Edition Collection
                    let colAutoOff = false, colPerDiscNums = [];
                    if (window.CollectionEditMode && typeof window.CollectionEditMode.openEditAlbumModal === "function") {
                        const origCanMutate = window.CollectionEditMode.canMutate;
                        window.CollectionEditMode.canMutate = () => true;
                        try {
                            await window.CollectionEditMode.openEditAlbumModal("C:\\MockEditorMono");
                            const colMd = document.getElementById("col-edit-multidisc-toggle");
                            colAutoOff = Boolean(colMd && !colMd.checked);
                            if (colMd) {
                                colMd.checked = true;
                                colMd.dispatchEvent(new Event("change"));
                                const colDiscIns = document.querySelectorAll("#col-edit-tracks-list .col-edit-trk-disc");
                                if (colDiscIns.length >= 3) {
                                    colDiscIns[2].value = "2";
                                    colDiscIns[2].dispatchEvent(new Event("input"));
                                }
                                const colRenum = document.getElementById("col-edit-renumber-btn");
                                if (colRenum) colRenum.click();
                                colPerDiscNums = Array.from(document.querySelectorAll("#col-edit-tracks-list .col-edit-trk-num")).map(i => i.value);
                            }
                            if (typeof window.CollectionEditMode.closeEditModal === "function") {
                                window.CollectionEditMode.closeEditModal();
                            }
                        } finally {
                            window.CollectionEditMode.canMutate = origCanMutate;
                        }
                    }

                    assert(
                        "Editeurs (Sas & Mode Edition) — Gestion multi-disques auto/off + renumerotation 01..N par disque",
                        edAutoOn && edAutoOff && JSON.stringify(edPerDiscNums) === JSON.stringify(["01", "02", "01"]) && colAutoOff && JSON.stringify(colPerDiscNums) === JSON.stringify(["01", "02", "01"]),
                        `edOn=${edAutoOn}, edOff=${edAutoOff}, edNums=${JSON.stringify(edPerDiscNums)}, colOff=${colAutoOff}, colNums=${JSON.stringify(colPerDiscNums)}`
                    );
                }
            } finally {
                window.fetch = origFetchCd;
                window.loadAlbumInEditor = origLoadAlbumInEditorCd;
                window.isPartyLockActive = origPartyLockActive;
                window.PartyLock = origPartyLock;
                window.tempSasSourceFilter = origSasFilter || "all";
                if (origTheme) document.documentElement.setAttribute("data-theme", origTheme);
                else document.documentElement.removeAttribute("data-theme");
                if (window.CdRipperUI && typeof window.CdRipperUI.closeReportModal === "function") {
                    window.CdRipperUI.closeReportModal();
                }
                if (typeof window.closeWorkshopDrawer === "function") {
                    window.closeWorkshopDrawer();
                }
            }
        }
