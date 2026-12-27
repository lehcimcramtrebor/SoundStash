
        // 40. v8.0 Lot 2 — Normalisation ReplayGain/LUFS & Lecture Gapless
        {
            const ap = window.AudioPlayer;
            const ag = window.AudioGapless;

            // 40.1 Présence des modules, du GainNode LUFS et persistance des réglages LUFS / Gapless
            const origLufsEnabled = ap.lufsEnabled;
            const origLufsTarget = ap.lufsTarget;
            const origGaplessEnabled = ag ? ag.enabled : true;
            try {
                ap.setLufsSettings({ enabled: true, targetLufs: -16 });
                const lufsPersisted =
                    ap.lufsEnabled === true &&
                    ap.lufsTarget === -16 &&
                    localStorage.getItem("soundstash_lufs_enabled") === "true" &&
                    localStorage.getItem("soundstash_lufs_target") === "-16";

                ag.setEnabled(false);
                const gaplessOff = ag.enabled === false && localStorage.getItem("soundstash_gapless_enabled") === "false";
                ag.setEnabled(true);
                const gaplessOn = ag.enabled === true && localStorage.getItem("soundstash_gapless_enabled") === "true";

                assert(
                    "LUFS & Gapless — Modules présents et persistance localStorage fiable",
                    Boolean(ag) && lufsPersisted && gaplessOff && gaplessOn,
                    JSON.stringify({ hasAg: Boolean(ag), lufsPersisted, gaplessOff, gaplessOn })
                );

                // 40.2 Calcul du gain linéaire 10^(gain_db/20), recalcul dynamique de cible et borne anti-saturation
                ap.setLufsSettings({ enabled: true, targetLufs: -14 });
                const g0 = ap.computeLufsLinearGain(-14, null, -14); // 0 dB -> 1.0
                const gMinus6 = ap.computeLufsLinearGain(-8, null, -14); // -6 dB -> ~0.5012
                const gDynamic18 = ap.computeLufsLinearGain(-14, null, -18); // -4 dB -> ~0.6310
                const gClipHigh = ap.computeLufsLinearGain(-50, null, -14); // clamp +12 dB -> <= 3.9811
                const gClipLow = ap.computeLufsLinearGain(10, null, -18); // clamp -12 dB -> >= 0.2511
                ap.setLufsSettings({ enabled: false, targetLufs: -14 });
                const gDisabled = ap.computeLufsLinearGain(-22, 8.0, -14); // neutre 1.0

                const mathOk =
                    Math.abs(g0 - 1.0) < 0.001 &&
                    Math.abs(gMinus6 - Math.pow(10, -6 / 20)) < 0.005 &&
                    Math.abs(gDynamic18 - Math.pow(10, -4 / 20)) < 0.005 &&
                    gClipHigh <= 3.982 && gClipHigh >= 3.98 &&
                    gClipLow >= 0.251 && gClipLow <= 0.252 &&
                    gDisabled === 1.0;

                assert(
                    "LUFS — Gain linéaire 10^(dB/20), recalcul cible (-14/-16/-18) & bornes anti-saturation",
                    mathOk,
                    JSON.stringify({ g0, gMinus6, gDynamic18, gClipHigh, gClipLow, gDisabled })
                );
            } finally {
                ap.setLufsSettings({ enabled: origLufsEnabled, targetLufs: origLufsTarget });
                if (ag) ag.setEnabled(origGaplessEnabled);
            }

            // 40.3 Pré-chargement Gapless piste locale & annulation immédiate sur skip / radio / crossfade
            const origPlaylist = ap.playlist ? ap.playlist.slice() : [];
            const origActivePlaylist = ap.activePlaylist ? ap.activePlaylist.slice() : [];
            const origIndex = ap.currentIndex;
            const origTrack = ap.currentTrack;
            const origRadio = ap.isRadioPlaying;
            const origShuffle = ap.isShuffle;
            const origRepeat = ap.repeatMode;
            const origQueue = ap.userQueue ? ap.userQueue.slice() : [];
            const origCrossfade = ap.crossfadeEnabled;
            try {
                ag.setEnabled(true);
                ap.isRadioPlaying = false;
                ap.isShuffle = false;
                ap.repeatMode = "none";
                ap.crossfadeEnabled = false;
                ap.userQueue = [];
                ap.playlist = [
                    { title: "Track 1", filepath: "C:\\Fake\\Alb\\01.m4a", stream_url: "/api/audio/stream-local?path=C%3A%5CFake%5CAlb%5C01.m4a" },
                    { title: "Track 2", filepath: "C:\\Fake\\Alb\\02.m4a", stream_url: "/api/audio/stream-local?path=C%3A%5CFake%5CAlb%5C02.m4a" }
                ];
                ap.activePlaylist = ap.playlist.slice();
                ap.currentIndex = 0;
                ap.currentTrack = ap.playlist[0];

                // Force check de pré-chargement local
                const didPreload = ag.maybePreloadNext(ap, true);
                const preloadedMatches = Boolean(ag.preloaded && ag.preloaded.track && ag.preloaded.track.title === "Track 2" && ag.standbyDeck);

                // Annulation propre sur skip / changement manuel
                ag.cancel("manual_skip_test");
                const cancelledAfterSkip = ag.preloaded === null && (!ag.standbyDeck || !ag.standbyDeck.getAttribute("src"));

                // Refus strict si Radio Web active ou si Crossfade chevauchant actif ou piste distante
                ap.isRadioPlaying = true;
                const blockedOnRadio = !ag.canUseGapless(ap) && !ag.maybePreloadNext(ap, true);
                ap.isRadioPlaying = false;
                ap.crossfadeEnabled = true;
                const blockedOnCrossfade = !ag.canUseGapless(ap);
                ap.crossfadeEnabled = false;
                const remoteRejected = !ag.isLocalAudioTrack({ title: "Online", stream_url: "/api/stream?id=abc123" });
                const videoRejected = !ag.isLocalAudioTrack({ title: "Clip", filepath: "C:\\Fake\\clip.mp4", type: "video" });

                assert(
                    "Gapless — Pré-chargement local, annulation skip et blocage Radio/Crossfade/Distant/Vidéo",
                    didPreload && preloadedMatches && cancelledAfterSkip && blockedOnRadio && blockedOnCrossfade && remoteRejected && videoRejected,
                    JSON.stringify({ didPreload, preloadedMatches, cancelledAfterSkip, blockedOnRadio, blockedOnCrossfade, remoteRejected, videoRejected })
                );
            } finally {
                ag.cancel("test_cleanup");
                ap.playlist = origPlaylist;
                ap.activePlaylist = origActivePlaylist;
                ap.currentIndex = origIndex;
                ap.currentTrack = origTrack;
                ap.isRadioPlaying = origRadio;
                ap.isShuffle = origShuffle;
                ap.repeatMode = origRepeat;
                ap.userQueue = origQueue;
                ap.crossfadeEnabled = origCrossfade;
                ag.setEnabled(origGaplessEnabled);
            }

            // 40.4 Interface Paramètres Audio : contrôles présents, 0 emoji UI et icône SVG
            const gaplessEl = document.getElementById("cfg-audio-gapless");
            const lufsToggleEl = document.getElementById("cfg-audio-lufs-enabled");
            const lufsTargetEl = document.getElementById("cfg-audio-lufs-target");
            const scanBtnEl = document.getElementById("btn-lufs-scan-toggle");
            const progressTextEl = document.getElementById("lufs-scan-progress-text");
            const lufsPanelEl = document.querySelector(".settings-lufs-panel");
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
            const uiText = lufsPanelEl ? lufsPanelEl.textContent : "";
            const hasSvgIcon = Boolean(scanBtnEl && scanBtnEl.querySelector("svg"));
            const targetValues = lufsTargetEl ? Array.from(lufsTargetEl.options).map(o => o.value) : [];

            assert(
                "Paramètres Audio — Contrôles Gapless/LUFS présents, cibles -14/-16/-18, icône SVG & 0 emoji",
                Boolean(gaplessEl && lufsToggleEl && lufsTargetEl && scanBtnEl && progressTextEl) &&
                    targetValues.includes("-14") && targetValues.includes("-16") && targetValues.includes("-18") &&
                    hasSvgIcon && !emojiRe.test(uiText),
                JSON.stringify({ hasControls: Boolean(gaplessEl && lufsToggleEl && scanBtnEl), targetValues, hasSvgIcon, hasEmoji: emojiRe.test(uiText) })
            );

            // 40.5 Parité stricte i18n FR/EN des clés audio.lufs.* et audio.gapless.* (0 emoji)
            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const requiredKeys = [
                "audio.settings.cardTitle",
                "audio.gapless.label",
                "audio.gapless.hint",
                "audio.lufs.label",
                "audio.lufs.hint",
                "audio.lufs.targetLabel",
                "audio.lufs.target14",
                "audio.lufs.target16",
                "audio.lufs.target18",
                "audio.lufs.scanStart",
                "audio.lufs.scanStop",
                "audio.lufs.progressIdle",
                "audio.lufs.progressPattern",
                "audio.lufs.scanStartedToast",
                "audio.lufs.scanStoppedToast"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = requiredKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = requiredKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const emojiInLocales = requiredKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n LUFS & Gapless — Parité complète FR/EN (15 clés) & 0 emoji",
                missingFr.length === 0 && missingEn.length === 0 && !emojiInLocales,
                JSON.stringify({ missingFr, missingEn, emojiInLocales })
            );

            // 40.6 API backend GET /api/audio/loudness/status opérationnelle
            const lufsApiRes = await fetch("/api/audio/loudness/status");
            const lufsApiJson = lufsApiRes.ok ? await lufsApiRes.json() : null;
            const apiShapeOk = Boolean(
                lufsApiJson &&
                typeof lufsApiJson.running === "boolean" &&
                typeof lufsApiJson.total === "number" &&
                typeof lufsApiJson.analyzed === "number" &&
                typeof lufsApiJson.pending === "number" &&
                typeof lufsApiJson.target_lufs === "number"
            );
            assert(
                "API Backend — GET /api/audio/loudness/status répond avec le schéma attendu",
                lufsApiRes.ok && apiShapeOk,
                JSON.stringify(lufsApiJson)
            );
        }
