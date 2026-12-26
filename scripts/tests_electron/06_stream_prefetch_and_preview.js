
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
