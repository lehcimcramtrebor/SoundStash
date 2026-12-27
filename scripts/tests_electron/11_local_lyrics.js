
        // 41. v8.0 Lot 3 — Paroles Locales (.lrc & tags embarqués) dans le Lecteur Principal
        {
            const lv = window.LyricsViewer;
            const ap = window.AudioPlayer;
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

            // 41.1 Présence du module, bouton lecteur principal, tiroir paroles, icônes SVG & 0 emoji
            const lyricsBtn = document.getElementById("mini-player-lyrics-btn");
            const lyricsPanel = document.getElementById("lyrics-drawer-panel");
            const lyricsBody = document.getElementById("lyrics-drawer-body");
            const hasSvgBtn = Boolean(lyricsBtn && lyricsBtn.querySelector("svg"));

            assert(
                "Paroles Locales — Module LyricsViewer, bouton lecteur principal, tiroir & icône SVG (0 emoji)",
                Boolean(lv && lyricsBtn && lyricsPanel && lyricsBody) && hasSvgBtn && !emojiRe.test(lyricsPanel.textContent || ""),
                JSON.stringify({ hasLv: Boolean(lv), hasBtn: Boolean(lyricsBtn), hasPanel: Boolean(lyricsPanel), hasSvgBtn })
            );

            // 41.2 Synchronisation temps réel (.active / .past) & clic sur ligne pour seeker
            try {
                lv.open();
                lv.setLyricsDataForTesting(
                    { title: "Digital Love", artist: "Daft Punk", filepath: "C:\\Fake\\01.m4a" },
                    {
                        found: true,
                        synced: true,
                        source: "lrc_file",
                        lines: [
                            { time: 0.0, text: "Last night I had a dream about you" },
                            { time: 12.5, text: "In this dream I'm dancing right beside you" },
                            { time: 25.0, text: "And it looked like everyone was having fun" }
                        ],
                        plain_text: "Last night I had a dream about you"
                    }
                );

                const lineBtns = lyricsBody.querySelectorAll(".lyrics-line");
                const idxAt14 = lv.syncTime(14.0, true);
                const activeMatch =
                    lineBtns.length === 3 &&
                    idxAt14 === 1 &&
                    lineBtns[1].classList.contains("active") &&
                    lineBtns[0].classList.contains("past") &&
                    !lineBtns[2].classList.contains("active");

                // Clic sur la 3e ligne -> seek vers 25.0s et mise à jour de l'état actif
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
                    "Paroles Locales — Surlignage synchronisé temps réel & clic sur ligne pour seeker",
                    activeMatch && seekedOk,
                    JSON.stringify({ count: lineBtns.length, idxAt14, activeMatch, seekedOk })
                );

                // 41.3 Mode texte statique + état vide propre après reset()
                lv.setLyricsDataForTesting(
                    { title: "Static Song", artist: "Artist", filepath: "C:\\Fake\\02.m4a" },
                    {
                        found: true,
                        synced: false,
                        source: "embedded_uslt",
                        lines: [],
                        plain_text: "Ligne statique 1\nLigne statique 2"
                    }
                );
                const plainEl = lyricsBody.querySelector(".lyrics-plain-text");
                const plainOk = Boolean(plainEl && plainEl.textContent.includes("Ligne statique 1"));

                lv.reset();
                const emptyEl = lyricsBody.querySelector(".lyrics-empty-state");
                const dotEl = document.getElementById("mini-player-lyrics-dot");
                const emptyOk = Boolean(emptyEl && dotEl && dotEl.style.display === "none" && !emojiRe.test(emptyEl.textContent || ""));

                assert(
                    "Paroles Locales — Rendu texte statique, reset() & état vide SVG (0 emoji)",
                    plainOk && emptyOk,
                    JSON.stringify({ plainOk, emptyOk })
                );
            } finally {
                lv.reset();
                lv.close();
            }

            // 41.4 Parité stricte i18n FR/EN des clés lyrics.* (0 emoji)
            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const lyricsKeys = [
                "lyrics.panelTitle",
                "lyrics.localSubtitle",
                "lyrics.toggleBtnTitle",
                "lyrics.closeBtnTitle",
                "lyrics.badgeSynced",
                "lyrics.badgeStatic",
                "lyrics.emptyTitle",
                "lyrics.emptyHint"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = lyricsKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = lyricsKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasEmoji = lyricsKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n Paroles Locales — Parité complète FR/EN (8 clés) & 0 emoji",
                missingFr.length === 0 && missingEn.length === 0 && !hasEmoji,
                JSON.stringify({ missingFr, missingEn, hasEmoji })
            );

            // 41.5 API Backend GET /api/audio/lyrics : confinement sécurité (400 vide, 403 hors dossier autorisé)
            const resEmpty = await fetch("/api/audio/lyrics?path=");
            const resOutside = await fetch("/api/audio/lyrics?path=" + encodeURIComponent("C:\\Windows\\System32\\drivers\\etc\\hosts"));
            assert(
                "API Backend — GET /api/audio/lyrics applique le confinement chemin (400/403)",
                resEmpty.status === 400 && resOutside.status === 403,
                JSON.stringify({ emptyStatus: resEmpty.status, outsideStatus: resOutside.status })
            );
        }
