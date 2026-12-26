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
