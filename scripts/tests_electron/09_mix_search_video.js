
        // 39. Audit Mix Local, Recherche Unifiée & Hub/Lecteur Vidéo
        {
            const ap = window.AudioPlayer;
            const lm = window.LocalMixManager;

            // 39.1 Recherche Unifiée : accents + caractères spéciaux Regex ([ ( * ? \) sans crash + anti-race
            const origLibAlbums = ap.libraryAlbums;
            const origAllCat = ap.allCatalog;
            const origVidsCat = ap.videosCatalog;
            const origView = ap.currentView;
            try {
                ap.libraryAlbums = [{
                    title: "Roadtrip Été [Live] (2026)?*",
                    artist: "Matthieu Chédid",
                    genre: "Électro",
                    path: "C:\\Fake\\Ete",
                    tracks: [{ title: "Café d'Été (Remix)*[1]\\?", artist: "Matthieu Chédid", filename: "01.m4a" }]
                }];
                ap.allCatalog = { albums: ap.libraryAlbums };
                ap.videosCatalog = [];

                // Accent insensitive match: "ete" -> "Été" & "chedid" -> "Chédid"
                ap.performUnifiedSearch("ete");
                const accentMatched = Boolean(
                    ap.unifiedSearchResults &&
                    ap.unifiedSearchResults.albums.length === 1 &&
                    ap.unifiedSearchResults.tracks.length === 1
                );
                const hlAccent = ap.highlightMatch("Roadtrip Été", "ete");
                const accentHighlighted = hlAccent.includes("<mark class=\"search-highlight\">Été</mark>");

                // Special regex metacharacters must NEVER throw
                let regexNoCrash = true;
                try {
                    ap.performUnifiedSearch("[Live] (2026)?*");
                    const hlSpecial = ap.highlightMatch("Roadtrip Été [Live] (2026)?*", "[Live] (2026)?*");
                    regexNoCrash = ap.unifiedSearchResults.albums.length === 1 && hlSpecial.includes("<mark");
                    ap.performUnifiedSearch("\\?*([");
                } catch (_) {
                    regexNoCrash = false;
                }

                // Anti-race : une requête avec seq obsolète est ignorée
                ap.performUnifiedSearch("chedid");
                const staleSeq = ap._unifiedSearchSeq - 1;
                ap.performUnifiedSearch("zzz_no_match", staleSeq);
                const antiRaceOk = Boolean(ap.unifiedSearchResults && ap.unifiedSearchResults.artists.length === 1);

                // Nettoyage debounce timer sur clearGlobalSearch
                ap._unifiedSearchDebounceTimer = setTimeout(() => {}, 5000);
                ap.clearGlobalSearch();
                const debounceCleaned = ap._unifiedSearchDebounceTimer === null;

                assert(
                    "Recherche Unifiée — Accents normalisés (ete -> Été) & surlignage sûr",
                    accentMatched && accentHighlighted,
                    JSON.stringify({ accentMatched, accentHighlighted, hlAccent })
                );
                assert(
                    "Recherche Unifiée — 0 crash sur métacaractères Regex ([ ( * ? \\), anti-race & cleanup debounce",
                    regexNoCrash && antiRaceOk && debounceCleaned,
                    JSON.stringify({ regexNoCrash, antiRaceOk, debounceCleaned })
                );
            } finally {
                ap.libraryAlbums = origLibAlbums;
                ap.allCatalog = origAllCat;
                ap.videosCatalog = origVidsCat;
                ap.unifiedSearchResults = null;
                ap.unifiedSearchQuery = "";
                ap.currentView = origView;
            }

            // 39.2 LocalMix : déduplication stricte (piste active + signatures identiques) & timer prefetch nettoyé
            const origQueue = ap.userQueue ? ap.userQueue.slice() : [];
            const origFetchMix = window.fetch;
            const origMixEnabled = lm.state.enabled;
            try {
                lm.state.enabled = true;
                ap.userQueue = [{ path: "C:\\Fake\\a.m4a", filepath: "C:\\Fake\\a.m4a", title: "Alpha", artist: "Art" }];
                window.fetch = async (url, opts) => {
                    if (String(url).includes("/api/mix/next")) {
                        return {
                            ok: true,
                            json: async () => ({
                                success: true,
                                exhausted: false,
                                tracks: [
                                    { path: "C:\\Fake\\a.m4a", filepath: "C:\\Fake\\a.m4a", title: "Alpha", artist: "Art" },
                                    { path: "C:\\Fake\\b.m4a", filepath: "C:\\Fake\\b.m4a", title: "Alpha", artist: "Art" },
                                    { path: "C:\\Fake\\c.m4a", filepath: "C:\\Fake\\c.m4a", title: "Beta", artist: "Art2" }
                                ]
                            })
                        };
                    }
                    return origFetchMix(url, opts);
                };
                const added = await lm._fetchMixBatch({
                    count: 3,
                    seedTrack: { path: "C:\\Fake\\seed.m4a", filepath: "C:\\Fake\\seed.m4a", title: "Seed", artist: "SeedArt", type: "audio" },
                    silent: true
                });
                lm.onTrackStarted({ path: "C:\\Fake\\seed.m4a", filepath: "C:\\Fake\\seed.m4a", title: "Seed", artist: "SeedArt", type: "audio" });
                lm.clearAutoTracks({ silent: true });
                const timerCleaned = lm._prefetchTimerId === null;
                assert(
                    "LocalMix — Dédoublonnage strict file (chemin + signature) & nettoyage timer prefetch",
                    added.length === 1 && added[0].title === "Beta" && timerCleaned,
                    JSON.stringify({ addedLen: added.length, timerCleaned })
                );
            } finally {
                window.fetch = origFetchMix;
                ap.userQueue = origQueue;
                lm.state.enabled = origMixEnabled;
                lm._inFlight = false;
            }

            // 39.3 Vidéo : arrêt Radio Web sur openLocalVideoModal, nettoyage listeners et fallback erreur sans blocage
            const vPlayer = document.getElementById("video-modal-player");
            const vBackdrop = document.getElementById("video-modal-backdrop");
            const origFetchVid = window.fetch;
            const origToastVid = window.showToast;
            const origIsRadioVid = ap.isRadioPlaying;
            const origRmPlayingVid = window.RadioManager && window.RadioManager.state ? window.RadioManager.state.isPlaying : false;
            let radioStoppedOnLocalVideo = false;
            let errorToastShown = false;
            try {
                window.fetch = async (url, opts) => {
                    if (String(url).includes("/api/radio/stop")) {
                        radioStoppedOnLocalVideo = true;
                        return { ok: true, json: async () => ({ status: "ok" }) };
                    }
                    return origFetchVid(url, opts);
                };
                window.showToast = (msg) => {
                    if (String(msg || "").includes("Impossible de lire")) errorToastShown = true;
                };
                ap.isRadioPlaying = true;
                if (window.RadioManager && window.RadioManager.state) window.RadioManager.state.isPlaying = true;

                window.openLocalVideoModal({
                    title: "Clip Introuvable",
                    artist: "Test Artist",
                    rel_path: "missing/clip.mp4",
                    path: "missing/clip.mp4"
                });
                const radioStoppedNow = radioStoppedOnLocalVideo && !ap.isRadioPlaying;

                // Simuler erreur lecture (clip absent/illisible) -> toast + fermeture propre sans écran bloqué + listeners retirés
                vPlayer.dispatchEvent(new Event("error"));
                const closedCleanly = Boolean(
                    errorToastShown &&
                    !vBackdrop.classList.contains("active") &&
                    !vPlayer._resumeLoadedMetaHandler &&
                    !vPlayer._resumeTimeUpdateHandler
                );

                assert(
                    "Lecteur Vidéo — Stoppe la Radio Web sur openLocalVideoModal (0 double lecture)",
                    radioStoppedNow,
                    JSON.stringify({ radioStoppedOnLocalVideo, isRadioPlaying: ap.isRadioPlaying })
                );
                assert(
                    "Lecteur Vidéo — Clip absent/illisible affiche un toast, ferme proprement & nettoie ses listeners",
                    closedCleanly,
                    JSON.stringify({ errorToastShown, active: vBackdrop.classList.contains("active"), meta: Boolean(vPlayer._resumeLoadedMetaHandler), time: Boolean(vPlayer._resumeTimeUpdateHandler) })
                );
            } finally {
                window.fetch = origFetchVid;
                window.showToast = origToastVid;
                ap.isRadioPlaying = origIsRadioVid;
                if (window.RadioManager && window.RadioManager.state) window.RadioManager.state.isPlaying = origRmPlayingVid;
                if (typeof window.closeVideoModal === "function") window.closeVideoModal(true);
            }
        }
