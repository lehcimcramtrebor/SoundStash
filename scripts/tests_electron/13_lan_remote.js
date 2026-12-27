
        // 43. v8.0 Lot 5 — Télécommande Mobile LAN (opt-in, PIN, QR SVG, PartyLock)
        {
            const rb = window.RemoteBridge;
            const ap = window.AudioPlayer;
            const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

            // 43.1 Présence de RemoteBridge (désactivé par défaut) & section Paramètres LAN SVG (0 emoji)
            const cardEl = document.getElementById("settings-card-lan-remote");
            const toggleEl = document.getElementById("cfg-remote-enabled");
            const portEl = document.getElementById("cfg-remote-port");
            const qrEl = document.getElementById("remote-qr-container");
            const regenBtn = document.getElementById("btn-remote-regen-pin");
            const discBtn = document.getElementById("btn-remote-disconnect-all");
            const cardText = cardEl ? cardEl.textContent : "";

            assert(
                "Télécommande LAN — RemoteBridge présent (opt-in off), contrôles Paramètres SVG & 0 emoji",
                Boolean(rb && cardEl && toggleEl && portEl && qrEl && regenBtn && discBtn) &&
                    rb.enabled === false &&
                    toggleEl.checked === false &&
                    Boolean(cardEl.querySelector("svg")) &&
                    !emojiRe.test(cardText),
                JSON.stringify({
                    hasRb: Boolean(rb),
                    rbEnabled: rb ? rb.enabled : null,
                    checked: toggleEl ? toggleEl.checked : null,
                    hasEmoji: emojiRe.test(cardText)
                })
            );

            // 43.2 Statut API backend /api/remote/status strictement désactivé par défaut
            const stRes = await fetch("/api/remote/status");
            const stJson = stRes.ok ? await stRes.json() : null;
            assert(
                "Télécommande LAN — API GET /api/remote/status confirme enabled=false & running=false par défaut",
                Boolean(stRes.ok && stJson && stJson.enabled === false && stJson.running === false && typeof stJson.pin === "string" && stJson.pin.length === 6),
                JSON.stringify(stJson)
            );

            // 43.3 Routage remote_command via handleWsEvent & respect strict de PartyLock
            const origToggle = ap.togglePlayPause;
            const origNext = ap.playNext;
            const origSetVol = ap.setVolume;
            const origParty = window.isPartyLockActive;
            const origRadio = ap.isRadioPlaying;
            const seen = [];
            try {
                ap.isRadioPlaying = false;
                ap.togglePlayPause = () => seen.push("play-pause");
                ap.playNext = () => seen.push("next");
                ap.setVolume = (v) => seen.push(`vol:${v}`);

                window.isPartyLockActive = false;
                handleWsEvent({ type: "remote_command", cmd: "play-pause", payload: null });
                handleWsEvent({ type: "remote_command", cmd: "next", payload: null });
                handleWsEvent({ type: "remote_command", cmd: "volume", payload: 0.5 });

                // Sous PartyLock actif : toute commande LAN est bloquée
                window.isPartyLockActive = true;
                const blockedRes = rb.handleCommand("play-pause");
                handleWsEvent({ type: "remote_command", cmd: "next", payload: null });

                assert(
                    "Télécommande LAN — Routage remote_command (play-pause/next/volume) & blocage strict PartyLock",
                    seen.join(",") === "play-pause,next,vol:0.5" && blockedRes === false,
                    JSON.stringify({ seen, blockedRes })
                );
            } finally {
                ap.togglePlayPause = origToggle;
                ap.playNext = origNext;
                ap.setVolume = origSetVol;
                ap.isRadioPlaying = origRadio;
                window.isPartyLockActive = origParty;
            }

            // 43.4 Interface mobile remote.html autonome : 0 emoji, 0 CDN/Google Fonts externe
            const remoteHtmlRes = await fetch("/static/remote.html?v=7.6.0");
            const remoteHtmlText = remoteHtmlRes.ok ? await remoteHtmlRes.text() : "";
            const noExternalCdn = !/https?:\/\/(?:fonts\.googleapis|cdn\.|unpkg\.com|cdnjs\.)/i.test(remoteHtmlText);
            assert(
                "Télécommande LAN — remote.html servi, 100 % autonome (0 CDN/Google Fonts) & 0 emoji",
                remoteHtmlRes.ok && remoteHtmlText.includes("screen-pin") && remoteHtmlText.includes("rm-btn-ambient") && noExternalCdn && !emojiRe.test(remoteHtmlText),
                JSON.stringify({ status: remoteHtmlRes.status, noExternalCdn, hasEmoji: emojiRe.test(remoteHtmlText) })
            );

            // 43.5 Parité stricte i18n FR/EN des 12 clés remote.settings.* (0 emoji)
            const [frRes, enRes] = await Promise.all([
                fetch("/static/locales/fr.json").then(r => r.json()),
                fetch("/static/locales/en.json").then(r => r.json())
            ]);
            const remoteKeys = [
                "remote.settings.cardTitle",
                "remote.settings.enableLabel",
                "remote.settings.portLabel",
                "remote.settings.hint",
                "remote.settings.urlLabel",
                "remote.settings.pinLabel",
                "remote.settings.connectedLabel",
                "remote.settings.regenPinBtn",
                "remote.settings.disconnectAllBtn",
                "remote.settings.firewallHint",
                "remote.settings.pinRegenToast",
                "remote.settings.disconnectToast"
            ];
            const frDict = frRes.keys || frRes;
            const enDict = enRes.keys || enRes;
            const missingFr = remoteKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const missingEn = remoteKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const hasEmoji = remoteKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")));

            assert(
                "i18n Télécommande LAN — Parité complète FR/EN (12 clés) & 0 emoji",
                missingFr.length === 0 && missingEn.length === 0 && !hasEmoji,
                JSON.stringify({ missingFr, missingEn, hasEmoji })
            );
        }
