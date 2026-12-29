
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
            const remoteHtmlRes = await fetch("/static/remote.html?v=8.1.1");
            const remoteHtmlText = remoteHtmlRes.ok ? await remoteHtmlRes.text() : "";
            const noExternalCdn = !/https?:\/\/(?:fonts\.googleapis|cdn\.|unpkg\.com|cdnjs\.)/i.test(remoteHtmlText);
            assert(
                "Télécommande LAN — remote.html servi, 100 % autonome (0 CDN/Google Fonts) & 0 emoji",
                remoteHtmlRes.ok && remoteHtmlText.includes("screen-pin") && remoteHtmlText.includes("rm-btn-ambient") && noExternalCdn && !emojiRe.test(remoteHtmlText),
                JSON.stringify({ status: remoteHtmlRes.status, noExternalCdn, hasEmoji: emojiRe.test(remoteHtmlText) })
            );

            // 43.4b Vérification structurelle DOM remote.html : #online-pending-card hors #pane-online (enfant de .top-banners-stack)
            const remoteDoc = new DOMParser().parseFromString(remoteHtmlText, "text/html");
            const pendingCardEl = remoteDoc.getElementById("online-pending-card");
            const topBannersStackEl = remoteDoc.querySelector(".top-banners-stack");
            const paneOnlineEl = remoteDoc.getElementById("pane-online");
            const inTopStack = Boolean(pendingCardEl && topBannersStackEl && pendingCardEl.parentElement === topBannersStackEl);
            const outsidePaneOnline = Boolean(pendingCardEl && (!paneOnlineEl || !paneOnlineEl.contains(pendingCardEl)));
            assert(
                "Télécommande LAN — #online-pending-card placé dans .top-banners-stack hors #pane-online",
                inTopStack && outsidePaneOnline,
                JSON.stringify({ hasCard: Boolean(pendingCardEl), inTopStack, outsidePaneOnline })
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

            // 43.6 Mode Ambiance depuis la télécommande LAN — entrée ET sortie (enter / exit) + état ambientActive exact
            const origAmbient = window.AmbientVisualizer;
            const origParty2 = window.isPartyLockActive;
            const origFetch2 = window.fetch;
            try {
                let ambCalls = [];
                window.isPartyLockActive = false;
                window.AmbientVisualizer = {
                    isActive: false,
                    enter() { this.isActive = true; ambCalls.push("enter"); },
                    exit() { this.isActive = false; ambCalls.push("exit"); }
                };
                const postedPayloads = [];
                window.fetch = async (url, opts) => {
                    if (String(url).includes("/api/remote/state") && opts && opts.body) {
                        postedPayloads.push(JSON.parse(opts.body));
                        return { ok: true, json: async () => ({ ok: true }) };
                    }
                    return origFetch2(url, opts);
                };

                rb.setEnabled(true);
                rb.setConnectedClients(0);
                postedPayloads.length = 0;

                // 1er toggle -> entrée Mode Ambiance
                const rEnter = rb.handleCommand("toggle-ambient");
                const snapAfterEnter = rb.buildStateSnapshot();
                // 2e toggle -> sortie Mode Ambiance
                const rExit = rb.handleCommand("toggle-ambient");
                const snapAfterExit = rb.buildStateSnapshot();

                // Perf tick : 0 client connecté -> pushState(false) ne poste RIEN
                const countBeforeIdleTick = postedPayloads.length;
                rb._lastPushMs = 0;
                const pushedIdle = rb.pushState(false);
                const zeroClientNoSpam = (!pushedIdle && postedPayloads.length === countBeforeIdleTick);

                // Perf tick : 1 client connecté -> pushState(false) poste un tick léger (tick_only: true, sans queue/radios)
                rb.setConnectedClients(1);
                rb._lastPushMs = 0;
                postedPayloads.length = 0;
                const pushedTick = rb.pushState(false);
                const tickPayload = postedPayloads[0] || null;
                const lightTickOk = Boolean(pushedTick && tickPayload && tickPayload.tick_only === true && !("queue" in tickPayload) && !("radios" in tickPayload));

                assert(
                    "Télécommande LAN — Toggle Mode Ambiance bidirectionnel (enter/exit) & ticks légers (0 spam sans client)",
                    rEnter && rExit && ambCalls.join(",") === "enter,exit" &&
                    snapAfterEnter.ambientActive === true && snapAfterExit.ambientActive === false &&
                    zeroClientNoSpam && lightTickOk,
                    JSON.stringify({ rEnter, rExit, ambCalls, snapEnter: snapAfterEnter.ambientActive, snapExit: snapAfterExit.ambientActive, zeroClientNoSpam, lightTickOk, tickPayload })
                );
            } finally {
                rb.setEnabled(false);
                window.AmbientVisualizer = origAmbient;
                window.isPartyLockActive = origParty2;
                window.fetch = origFetch2;
            }

            // 43.7 Diagnostic réseau & Pare-feu Windows dans Paramètres (DOM, rendu dynamique, 0 emoji, parité FR/EN)
            const fwBox = document.getElementById("remote-firewall-box");
            const fwProf = document.getElementById("remote-fw-profile-badge");
            const fwRule = document.getElementById("remote-fw-rule-badge");
            const fwWarn = document.getElementById("remote-fw-public-warning");
            const fwExe = document.getElementById("remote-fw-python-exe");
            const fwCopy = document.getElementById("btn-remote-fw-copy-exe");
            const fwAllow = document.getElementById("btn-remote-fw-allow");
            const fwAllowLbl = document.getElementById("label-remote-fw-allow");
            const fwRemove = document.getElementById("btn-remote-fw-remove");
            const fwRefresh = document.getElementById("btn-remote-fw-refresh");

            let fwRenderOk = false;
            if (typeof window.renderRemoteFirewallUI === "function" && fwBox) {
                window.renderRemoteFirewallUI({
                    supported: true,
                    port: 8766,
                    network_profile: "Public",
                    rule_exists: true,
                    rule_enabled: true,
                    rule_matches_port: false,
                    rule_port: "9000",
                    python_exe: "C:\\SoundStash\\python_runtime\\python.exe"
                });
                const warnShown = fwWarn && fwWarn.style.display !== "none";
                const removeShown = fwRemove && fwRemove.style.display !== "none";
                const exeShown = fwExe && fwExe.textContent.includes("python.exe");

                window.renderRemoteFirewallUI({
                    supported: true,
                    port: 8766,
                    network_profile: "Private",
                    rule_exists: false,
                    rule_enabled: false,
                    rule_matches_port: false,
                    rule_port: null,
                    python_exe: "C:\\SoundStash\\python_runtime\\python.exe"
                });
                const warnHidden = fwWarn && fwWarn.style.display === "none";
                const removeHidden = fwRemove && fwRemove.style.display === "none";

                // Lot 6 (A6) : program_blocked=true -> badge orange + texte blocage python.exe
                window.renderRemoteFirewallUI({
                    supported: true,
                    port: 8766,
                    network_profile: "Private",
                    rule_exists: true,
                    rule_enabled: true,
                    rule_matches_port: true,
                    rule_profile_matches: true,
                    program_blocked: true,
                    rule_port: "8766",
                    python_exe: "C:\\SoundStash\\python_runtime\\python.exe"
                });
                const progBlockedOrange = Boolean(
                    fwRule &&
                    /245,\s*158,\s*11|#f59e0b/i.test(fwRule.style.color || "") &&
                    /python\.exe/i.test(fwRule.textContent || "")
                );

                // Lot 6 (A6) : rule_profile_matches=false -> badge orange + CTA "Mettre à jour la règle"
                window.renderRemoteFirewallUI({
                    supported: true,
                    port: 8766,
                    network_profile: "Domain",
                    rule_exists: true,
                    rule_enabled: true,
                    rule_matches_port: true,
                    rule_profile_matches: false,
                    program_blocked: false,
                    rule_port: "8766",
                    python_exe: "C:\\SoundStash\\python_runtime\\python.exe"
                });
                const profMismatchOrange = Boolean(
                    fwRule &&
                    /245,\s*158,\s*11|#f59e0b/i.test(fwRule.style.color || "") &&
                    fwAllowLbl && /Mettre à jour|Update rule/i.test(fwAllowLbl.textContent || "")
                );

                fwRenderOk = Boolean(warnShown && removeShown && exeShown && warnHidden && removeHidden && progBlockedOrange && profMismatchOrange);
            }

            const fwKeys = [
                "remote.firewall.title",
                "remote.firewall.refreshBtn",
                "remote.firewall.profileLabel",
                "remote.firewall.ruleLabel",
                "remote.firewall.profilePrivate",
                "remote.firewall.profilePublic",
                "remote.firewall.profileDomain",
                "remote.firewall.profileUnknown",
                "remote.firewall.publicWarning",
                "remote.firewall.ruleAllowed",
                "remote.firewall.ruleMismatch",
                "remote.firewall.ruleMissing",
                "remote.firewall.programBlocked",
                "remote.firewall.profileMismatch",
                "remote.firewall.pythonExeLabel",
                "remote.firewall.copyBtn",
                "remote.firewall.copiedToast",
                "remote.firewall.allowBtn",
                "remote.firewall.updateBtn",
                "remote.firewall.removeBtn",
                "remote.firewall.unsupported",
                "remote.firewall.uacPending",
                "remote.firewall.uacCancelled",
                "remote.firewall.allowSuccess",
                "remote.firewall.removeSuccess",
                "remote.firewall.configError"
            ];
            const fwMissingFr = fwKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const fwMissingEn = fwKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const fwHasEmoji = fwKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")))
                || emojiRe.test(fwBox ? fwBox.textContent : "");

            assert(
                "Télécommande LAN — Diagnostic Pare-feu Windows (DOM SVG, rendu dynamique, 24 clés FR/EN & 0 emoji)",
                Boolean(fwBox && fwProf && fwRule && fwExe && fwCopy && fwAllow && fwAllowLbl && fwRemove && fwRefresh) &&
                    Boolean(fwBox.querySelector("svg")) &&
                    fwRenderOk &&
                    fwMissingFr.length === 0 &&
                    fwMissingEn.length === 0 &&
                    !fwHasEmoji,
                JSON.stringify({ fwRenderOk, fwMissingFr, fwMissingEn, fwHasEmoji })
            );

            // 43.8 Accès propriétaire permanent (DOM Paramètres, parité FR/EN, PWA remote.html & contournement PartyLock pour owner)
            const ownerBox = document.getElementById("remote-owner-pin-box");
            const ownerInput = document.getElementById("cfg-remote-owner-pin");
            const ownerEye = document.getElementById("btn-remote-owner-pin-eye");
            const ownerSave = document.getElementById("btn-remote-owner-pin-save");
            const ownerRevoke = document.getElementById("btn-remote-owner-revoke");
            const ownerClear = document.getElementById("btn-remote-owner-clear");

            let ownerUiOk = false;
            if (typeof window.renderRemoteOwnerUI === "function" && ownerBox) {
                window.renderRemoteOwnerUI({ owner_pin_configured: true, owner_tokens_count: 2 });
                const shownWhenSet = ownerRevoke && ownerRevoke.style.display !== "none" && ownerClear && ownerClear.style.display !== "none";
                window.renderRemoteOwnerUI({ owner_pin_configured: false, owner_tokens_count: 0 });
                const hiddenWhenUnset = ownerRevoke && ownerRevoke.style.display === "none" && ownerClear && ownerClear.style.display === "none";
                ownerUiOk = Boolean(shownWhenSet && hiddenWhenUnset);
            }

            const ownerKeys = [
                "remote.owner.title",
                "remote.owner.statusUnset",
                "remote.owner.statusConfigured",
                "remote.owner.hint",
                "remote.owner.pinPlaceholder",
                "remote.owner.toggleVisibility",
                "remote.owner.saveBtn",
                "remote.owner.updateBtn",
                "remote.owner.revokeBtn",
                "remote.owner.clearBtn",
                "remote.owner.invalidPin",
                "remote.owner.saveError",
                "remote.owner.savedToast",
                "remote.owner.revokedToast",
                "remote.owner.clearedToast"
            ];
            const ownerMissingFr = ownerKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const ownerMissingEn = ownerKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const ownerHasEmoji = ownerKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")))
                || emojiRe.test(ownerBox ? ownerBox.textContent : "");

            // Contournement PartyLock : guest bloqué, owner autorisé
            const origToggle3 = ap.togglePlayPause;
            const origParty3 = window.isPartyLockActive;
            let ownerPartyBypassOk = false;
            try {
                let ownerToggled = 0;
                ap.togglePlayPause = () => { ownerToggled += 1; };
                window.isPartyLockActive = true;
                const guestRes = rb.handleCommand("play-pause", null, "guest");
                const ownerRes = rb.handleCommand("play-pause", null, "owner");
                ownerPartyBypassOk = (guestRes === false && ownerRes === true && ownerToggled === 1);
            } finally {
                ap.togglePlayPause = origToggle3;
                window.isPartyLockActive = origParty3;
            }

            const pwaMetaOk = remoteHtmlText.includes("/manifest.webmanifest") &&
                remoteHtmlText.includes("/apple-touch-icon.png") &&
                remoteHtmlText.includes("owner-badge");

            assert(
                "Télécommande LAN — Accès propriétaire permanent (UI SVG, 15 clés FR/EN, 0 emoji, PWA & bypass PartyLock)",
                Boolean(ownerBox && ownerInput && ownerInput.type === "password" && ownerEye && ownerSave && ownerRevoke && ownerClear) &&
                    Boolean(ownerBox.querySelector("svg")) &&
                    ownerUiOk &&
                    ownerMissingFr.length === 0 &&
                    ownerMissingEn.length === 0 &&
                    !ownerHasEmoji &&
                    ownerPartyBypassOk &&
                    pwaMetaOk,
                JSON.stringify({ ownerUiOk, ownerMissingFr, ownerMissingEn, ownerHasEmoji, ownerPartyBypassOk, pwaMetaOk })
            );

            // 43.9 Lot 1 Jukebox — Onglet Paramètres Télécommande dédié, Overlay QR touche Q, Bibliothèque & pseudo remote.html, queue-track/play-track
            const remoteTabBtn = document.querySelector('.settings-subtab-btn[data-subtab="subtab-remote"]');
            const remotePane = document.getElementById("pane-subtab-remote");
            const cardInRemotePane = Boolean(remotePane && cardEl && remotePane.contains(cardEl));
            if (typeof window.switchSettingsSubtab === "function") {
                window.switchSettingsSubtab("subtab-remote");
            }
            const tabSwitchOk = Boolean(remoteTabBtn && remoteTabBtn.classList.contains("active") && remotePane && remotePane.classList.contains("active"));
            if (typeof window.switchSettingsSubtab === "function") {
                window.switchSettingsSubtab("subtab-music");
            }

            // Overlay QR sur touche Q : ouvre/ferme sur Q, ferme sur Échap sans fermer le Mode Ambiance, ignoré dans <input>
            const qrOverlay = document.getElementById("remote-qr-overlay");
            const qrCtrl = window.RemoteQrOverlay;
            let qrShortcutOk = false;
            if (qrOverlay && qrCtrl) {
                qrCtrl.close();
                // Dans un <input> : Q ne doit PAS ouvrir l'overlay
                const tempInp = document.createElement("input");
                document.body.appendChild(tempInp);
                tempInp.dispatchEvent(new KeyboardEvent("keydown", { key: "q", code: "KeyQ", bubbles: true, cancelable: true }));
                const ignoredInInput = !qrCtrl.isOpen();
                tempInp.remove();

                // Sur document.body : Q ouvre l'overlay
                document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "q", code: "KeyQ", bubbles: true, cancelable: true }));
                const openedByQ = qrCtrl.isOpen();

                // Échap ferme l'overlay en stoppant la propagation (ne doit pas fermer un listener parent)
                let escLeaked = false;
                const escSpy = () => { escLeaked = true; };
                window.addEventListener("keydown", escSpy, false);
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
                window.removeEventListener("keydown", escSpy, false);
                const closedByEscNoLeak = (!qrCtrl.isOpen() && !escLeaked);

                // Réouverture + fermeture par seconde touche Q
                document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "q", code: "KeyQ", bubbles: true, cancelable: true }));
                const reopenedByQ = qrCtrl.isOpen();
                document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "q", code: "KeyQ", bubbles: true, cancelable: true }));
                const closedBySecondQ = !qrCtrl.isOpen();

                qrShortcutOk = Boolean(ignoredInInput && openedByQ && closedByEscNoLeak && reopenedByQ && closedBySecondQ);
            }

            // Commandes queue-track & play-track dans RemoteBridge
            let trackCmdsOk = false;
            const origQueue = Array.isArray(ap.userQueue) ? ap.userQueue.slice() : [];
            const origPlayQ = ap.playQueueTrack;
            const origParty4 = window.isPartyLockActive;
            try {
                ap.userQueue = [];
                let playedTrack = null;
                ap.playQueueTrack = (t) => { playedTrack = t; };
                window.isPartyLockActive = false;
                const qRes = rb.handleCommand("queue-track", { track_id: 7, path: "D:\\Music\\Song.flac", title: "Song", artist: "Artist", album: "Alb", duration: 180 }, "guest");
                const pRes = rb.handleCommand("play-track", { track_id: 8, path: "D:\\Music\\Hit.flac", title: "Hit", artist: "Artist", album: "Alb", duration: 200 }, "owner");
                trackCmdsOk = Boolean(
                    qRes && pRes &&
                    ap.userQueue.length === 1 &&
                    ap.userQueue[0].stream_url.includes("/api/audio/stream-local") &&
                    playedTrack && playedTrack.title === "Hit"
                );
            } finally {
                ap.userQueue = origQueue;
                ap.playQueueTrack = origPlayQ;
                window.isPartyLockActive = origParty4;
            }

            // remote.html contient champ pseudo + 4e onglet Bibliothèque + 0 emoji
            const remoteLibHtmlOk = remoteHtmlText.includes('id="nickname-input"') &&
                remoteHtmlText.includes('data-tab="library"') &&
                remoteHtmlText.includes('id="pane-library"') &&
                remoteHtmlText.includes("/api/library/search") &&
                !emojiRe.test(remoteHtmlText);

            const jukeboxKeys = [
                "remote.settings.tabLabel",
                "remote.settings.qrShortcutHint",
                "remote.qrOverlay.title",
                "remote.qrOverlay.closeTitle",
                "remote.qrOverlay.scanHint",
                "remote.qrOverlay.pinLabel",
                "remote.qrOverlay.inactiveMsg",
                "remote.qrOverlay.enableNowBtn",
                "remote.qrOverlay.dismissHint",
                "remote.qrOverlay.guestSingular",
                "remote.qrOverlay.guestPlural"
            ];
            const jbMissingFr = jukeboxKeys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const jbMissingEn = jukeboxKeys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const jbHasEmoji = jukeboxKeys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")))
                || emojiRe.test(qrOverlay ? qrOverlay.textContent : "");

            assert(
                "Télécommande Jukebox Lot 1 — Onglet dédié, Overlay QR (Q/Échap), Bibliothèque/Pseudo mobile, queue-track & 11 clés FR/EN",
                Boolean(remoteTabBtn && remotePane && cardInRemotePane && tabSwitchOk && qrOverlay && qrShortcutOk && trackCmdsOk && remoteLibHtmlOk) &&
                    jbMissingFr.length === 0 &&
                    jbMissingEn.length === 0 &&
                    !jbHasEmoji,
                JSON.stringify({ cardInRemotePane, tabSwitchOk, qrShortcutOk, trackCmdsOk, remoteLibHtmlOk, jbMissingFr, jbMissingEn, jbHasEmoji })
            );

            // 43.10 Lot 2 Jukebox — Paramètres Jukebox/Invités, FIFO strict avant autoMix, nettoyage requested_by, bannière PC & remote.html admin
            const jbBox = document.getElementById("remote-jukebox-box");
            const jbOnlyChk = document.getElementById("cfg-remote-jukebox-only");
            const jbMaxInp = document.getElementById("cfg-remote-max-queue");
            const jbGuestsList = document.getElementById("remote-guests-list");
            const reqBanner = document.getElementById("remote-request-banner");
            const miniReqBadge = document.getElementById("mini-player-requested-by");

            let jbSettingsUiOk = false;
            if (typeof window.renderRemoteJukeboxUI === "function" && jbBox && jbGuestsList) {
                window.renderRemoteJukeboxUI({
                    remote_guest_jukebox_only: true,
                    remote_guest_max_queue: 4,
                    guests: [{ session_id: "sess_demo", nickname: "Camille", queued_count: 2 }]
                });
                const hasGuestRow = jbGuestsList.textContent.includes("Camille") && Boolean(jbGuestsList.querySelector('.btn-remote-kick-guest[data-session-id="sess_demo"]'));
                window.renderRemoteJukeboxUI({ remote_guest_jukebox_only: false, remote_guest_max_queue: 3, guests: [] });
                jbSettingsUiOk = Boolean(hasGuestRow && jbGuestsList.children.length === 0);
            }

            // FIFO strict dans userQueue (demandes dans l'ordre exact d'arrivée AVANT autoMix) + nettoyage requested_by
            let fifoAndBadgeOk = false;
            const origQueue2 = Array.isArray(ap.userQueue) ? ap.userQueue.slice() : [];
            const origParty5 = window.isPartyLockActive;
            try {
                window.isPartyLockActive = false;
                ap.userQueue = [{ title: "AutoMix Track", artist: "Mix", autoMix: true }];
                rb.handleCommand("queue-track", { request_id: "r1", track_id: 11, path: "D:\\A.flac", title: "First", artist: "Art", requested_by: "Alice", requested_by_session_id: "s1" }, "guest");
                rb.handleCommand("queue-track", { request_id: "r2", track_id: 12, path: "D:\\B.flac", title: "Second", artist: "Art", requested_by: "Bob", requested_by_session_id: "s2" }, "guest");
                const orderOk = ap.userQueue.length === 3 &&
                    ap.userQueue[0].title === "First" && ap.userQueue[0].requested_by === "Alice" &&
                    ap.userQueue[1].title === "Second" && ap.userQueue[1].requested_by === "Bob" &&
                    ap.userQueue[2].autoMix === true;

                // Suppression ciblée d'une demande + remove-guest-queue
                rb.handleCommand("remove-queue-request", { request_id: "r1" }, "owner");
                const removedOneOk = ap.userQueue.length === 2 && ap.userQueue[0].title === "Second";
                rb.handleCommand("remove-guest-queue", { session_id: "s2" }, "owner");
                const removedGuestOk = ap.userQueue.length === 1 && ap.userQueue[0].autoMix === true;

                // Badge requested_by affiché sur piste Jukebox, masqué sur piste normale
                let badgeToggleOk = false;
                if (typeof ap.updateCurrentTrackUI === "function" && miniReqBadge) {
                    ap.isRadioPlaying = false;
                    ap.updateCurrentTrackUI({ title: "First", artist: "Art", album: "Alb", requested_by: "Alice" });
                    const shownForGuest = miniReqBadge.style.display !== "none" && miniReqBadge.textContent.includes("Alice");
                    ap.updateCurrentTrackUI({ title: "Normal", artist: "Art", album: "Alb" });
                    const hiddenForNormal = miniReqBadge.style.display === "none";
                    badgeToggleOk = shownForGuest && hiddenForNormal;
                }
                fifoAndBadgeOk = Boolean(orderOk && removedOneOk && removedGuestOk && badgeToggleOk);
            } finally {
                ap.userQueue = origQueue2;
                window.isPartyLockActive = origParty5;
            }

            // Bannière PC #remote-request-banner via handleWsEvent
            let bannerOk = false;
            if (reqBanner && window.RemoteRequestBanner) {
                handleWsEvent({
                    type: "play_now_request",
                    data: { request_id: "pn_test_1", track_id: 42, title: "Supermassive", artist: "Muse", nickname: "Alex", expires_in: 30 }
                });
                const shown = reqBanner.style.display !== "none" && reqBanner.textContent.includes("Alex") && reqBanner.textContent.includes("Supermassive");
                handleWsEvent({ type: "play_now_resolved", data: { request_id: "pn_test_1", status: "accepted" } });
                const hidden = reqBanner.style.display === "none";
                bannerOk = Boolean(shown && hidden);
            }

            const remoteLot2HtmlOk = remoteHtmlText.includes('id="jukebox-banner"') &&
                remoteHtmlText.includes('id="owner-request-banner"') &&
                remoteHtmlText.includes('id="owner-guests-drawer"') &&
                remoteHtmlText.includes("/api/library/play-now") &&
                remoteHtmlText.includes("/api/queue/remove") &&
                remoteHtmlText.includes("/api/guests/") &&
                !emojiRe.test(remoteHtmlText);

            const lot2Keys = [
                "remote.jukebox.boxTitle",
                "remote.jukebox.onlyLabel",
                "remote.jukebox.onlyHint",
                "remote.jukebox.maxQueueLabel",
                "remote.jukebox.guestsListTitle",
                "remote.jukebox.noGuests",
                "remote.jukebox.guestCountSingular",
                "remote.jukebox.guestCountPlural",
                "remote.jukebox.guestQueuedCount",
                "remote.jukebox.kickBtn",
                "remote.jukebox.kickedToast",
                "remote.jukebox.requestedBy",
                "remote.request.wantsToPlay",
                "remote.request.acceptBtn",
                "remote.request.queueBtn",
                "remote.request.declineBtn"
            ];
            const l2MissingFr = lot2Keys.filter(k => typeof frDict[k] !== "string" || !frDict[k].trim());
            const l2MissingEn = lot2Keys.filter(k => typeof enDict[k] !== "string" || !enDict[k].trim());
            const l2HasEmoji = lot2Keys.some(k => emojiRe.test(String(frDict[k] || "")) || emojiRe.test(String(enDict[k] || "")))
                || emojiRe.test(jbBox ? jbBox.textContent : "")
                || emojiRe.test(reqBanner ? reqBanner.textContent : "");

            assert(
                "Télécommande Jukebox Lot 2 — Mode Jukebox, FIFO strict, badge requested_by, bannière PC, admin mobile & 16 clés FR/EN",
                Boolean(jbBox && jbOnlyChk && jbMaxInp && jbGuestsList && reqBanner && miniReqBadge && jbSettingsUiOk && fifoAndBadgeOk && bannerOk && remoteLot2HtmlOk) &&
                    l2MissingFr.length === 0 &&
                    l2MissingEn.length === 0 &&
                    !l2HasEmoji,
                JSON.stringify({ jbSettingsUiOk, fifoAndBadgeOk, bannerOk, remoteLot2HtmlOk, l2MissingFr, l2MissingEn, l2HasEmoji })
            );

            // 43.11 PWA installable (/sw.js + beforeinstallprompt) & synchro complète de « L'écoute en cours » PC sur commandes remote
            const pwaSwHtmlOk = remoteHtmlText.includes('serviceWorker.register("/sw.js"') &&
                remoteHtmlText.includes("beforeinstallprompt") &&
                remoteHtmlText.includes('id="btn-pwa-install"') &&
                !emojiRe.test(remoteHtmlText);

            let pcSyncOk = false;
            const origState43 = {
                userQueue: Array.isArray(ap.userQueue) ? ap.userQueue.slice() : [],
                currentTrack: ap.currentTrack,
                currentQueueTrack: ap.currentQueueTrack,
                currentTrackIsFromQueue: ap.currentTrackIsFromQueue,
                currentAlbum: ap.currentAlbum,
                nowPlayingDisplayAlbum: ap.nowPlayingDisplayAlbum,
                nowPlayingDisplayTracks: ap.nowPlayingDisplayTracks,
                playlist: Array.isArray(ap.playlist) ? ap.playlist.slice() : [],
                activePlaylist: Array.isArray(ap.activePlaylist) ? ap.activePlaylist.slice() : [],
                isRadioPlaying: ap.isRadioPlaying,
                currentRadio: ap.currentRadio,
                isQueueDrawerOpen: ap.isQueueDrawerOpen,
                party: window.isPartyLockActive
            };
            const origAudioPlay = ap.audio ? ap.audio.play : null;
            const origAudioLoad = ap.audio ? ap.audio.load : null;
            try {
                window.isPartyLockActive = false;
                if (ap.audio) {
                    ap.audio.play = () => Promise.resolve();
                    ap.audio.load = () => {};
                }
                // Simuler démarrage à froid ou sortie de Radio Web + ouverture tiroir file
                ap.isRadioPlaying = true;
                ap.currentRadio = { name: "Radio Test", id: "r_test" };
                ap.currentAlbum = null;
                ap.nowPlayingDisplayAlbum = null;
                ap.nowPlayingDisplayTracks = null;
                ap.playlist = [];
                ap.activePlaylist = [];
                ap.userQueue = [];
                ap.isQueueDrawerOpen = true;

                // 1) queue-track -> met à jour la file et le DOM du tiroir file
                rb.handleCommand("queue-track", {
                    request_id: "req_sync_1",
                    track_id: 91,
                    path: "D:\\Music\\ArtistA\\AlbumA\\01 Queued Song.flac",
                    title: "Queued Song",
                    artist: "ArtistA",
                    album: "AlbumA",
                    requested_by: "Sophie",
                    requested_by_session_id: "s_sophie"
                }, "guest");
                const prioListEl = document.getElementById("queue-priority-list");
                const queueDomUpdated = Boolean(
                    ap.userQueue.length === 1 &&
                    prioListEl && prioListEl.textContent.includes("Queued Song") && prioListEl.textContent.includes("Sophie")
                );

                // 2) play-track -> stoppe la radio, met à jour barre lecteur + vue Écoute en cours (#player-main-layout / #player-track-title) + badge Demandé par
                rb.handleCommand("play-track", {
                    track_id: 92,
                    path: "D:\\Music\\ArtistB\\AlbumB\\01 Instant Hit.flac",
                    title: "Instant Hit",
                    artist: "ArtistB",
                    album: "AlbumB",
                    requested_by: "Marc",
                    requested_by_session_id: "s_marc"
                }, "owner");

                const mainLayoutEl = document.getElementById("player-main-layout");
                const pTitleEl = document.getElementById("player-track-title");
                const miniTitleEl = document.getElementById("mini-player-title");
                const playTrackDomOk = Boolean(
                    ap.isRadioPlaying === false &&
                    ap.currentTrack && ap.currentTrack.title === "Instant Hit" &&
                    miniTitleEl && miniTitleEl.textContent === "Instant Hit" &&
                    miniReqBadge && miniReqBadge.style.display !== "none" && miniReqBadge.textContent.includes("Marc") &&
                    mainLayoutEl && mainLayoutEl.style.display !== "none" &&
                    pTitleEl && pTitleEl.textContent.includes("AlbumB")
                );

                // 3) play-queue-index (depuis userQueue) -> bascule sur Queued Song et vide userQueue
                rb.handleCommand("play-queue-index", { index: 0, fromUserQueue: true }, "owner");
                const playQueueDomOk = Boolean(
                    ap.userQueue.length === 0 &&
                    ap.currentTrack && ap.currentTrack.title === "Queued Song" &&
                    miniTitleEl && miniTitleEl.textContent === "Queued Song" &&
                    miniReqBadge && miniReqBadge.textContent.includes("Sophie")
                );

                pcSyncOk = Boolean(queueDomUpdated && playTrackDomOk && playQueueDomOk);
            } finally {
                if (ap.audio) {
                    if (origAudioPlay) ap.audio.play = origAudioPlay;
                    if (origAudioLoad) ap.audio.load = origAudioLoad;
                }
                ap.userQueue = origState43.userQueue;
                ap.currentTrack = origState43.currentTrack;
                ap.currentQueueTrack = origState43.currentQueueTrack;
                ap.currentTrackIsFromQueue = origState43.currentTrackIsFromQueue;
                ap.currentAlbum = origState43.currentAlbum;
                ap.nowPlayingDisplayAlbum = origState43.nowPlayingDisplayAlbum;
                ap.nowPlayingDisplayTracks = origState43.nowPlayingDisplayTracks;
                ap.playlist = origState43.playlist;
                ap.activePlaylist = origState43.activePlaylist;
                ap.isRadioPlaying = origState43.isRadioPlaying;
                ap.currentRadio = origState43.currentRadio;
                ap.isQueueDrawerOpen = origState43.isQueueDrawerOpen;
                window.isPartyLockActive = origState43.party;
                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
            }

            assert(
                "Télécommande LAN — PWA installable (/sw.js + beforeinstallprompt) & synchro complète Écoute en cours / File PC",
                pwaSwHtmlOk && pcSyncOk,
                JSON.stringify({ pwaSwHtmlOk, pcSyncOk })
            );

            // 43.12 Rafraîchissement live « L'écoute en cours » (sans changer d'onglet), reorder/remove/clear PC & ergonomie mobile 3 onglets + Vidéos
            let liveNpRefreshOk = false;
            let pcReorderRemoveClearOk = false;
            const orig4312 = {
                currentView: ap.currentView,
                userQueue: Array.isArray(ap.userQueue) ? ap.userQueue.slice() : [],
                playlist: Array.isArray(ap.playlist) ? ap.playlist.slice() : [],
                activePlaylist: Array.isArray(ap.activePlaylist) ? ap.activePlaylist.slice() : [],
                playbackContext: ap.playbackContext,
                currentIndex: ap.currentIndex,
                currentTrack: ap.currentTrack,
                currentQueueTrack: ap.currentQueueTrack,
                currentTrackIsFromQueue: ap.currentTrackIsFromQueue,
                currentAlbum: ap.currentAlbum,
                nowPlayingDisplayAlbum: ap.nowPlayingDisplayAlbum,
                nowPlayingDisplayTracks: ap.nowPlayingDisplayTracks,
                isRadioPlaying: ap.isRadioPlaying,
                party: window.isPartyLockActive
            };
            const origPlay12 = ap.audio ? ap.audio.play : null;
            const origLoad12 = ap.audio ? ap.audio.load : null;
            try {
                window.isPartyLockActive = false;
                if (ap.audio) {
                    ap.audio.play = () => Promise.resolve();
                    ap.audio.load = () => {};
                }
                // Rester SUR l'onglet "now-playing" sans en sortir
                ap.isRadioPlaying = false;
                ap.currentView = "now-playing";
                const npPane = document.getElementById("player-view-now-playing");
                if (npPane) npPane.style.display = "block";

                // 1) Changement de piste via remote alors que now-playing est déjà ouvert (y compris sur fallback 1 piste du même album)
                rb.handleCommand("play-track", {
                    track_id: 201,
                    path: "D:\\Lib\\BandX\\AlbX\\01 First Live.flac",
                    title: "First Live",
                    artist: "BandX",
                    album: "AlbX"
                }, "owner");
                const tracklistEl = document.getElementById("player-tracklist-container");
                const firstRendered = Boolean(tracklistEl && tracklistEl.textContent.includes("First Live"));

                // Deuxième piste du MÊME album (vérifie que la mémoïsation _isImmediateFallback ne bloque PAS le re-render)
                rb.handleCommand("play-track", {
                    track_id: 202,
                    path: "D:\\Lib\\BandX\\AlbX\\02 Second Live.flac",
                    title: "Second Live",
                    artist: "BandX",
                    album: "AlbX"
                }, "owner");
                const secondRendered = Boolean(
                    tracklistEl && tracklistEl.textContent.includes("Second Live") &&
                    document.getElementById("mini-player-title")?.textContent === "Second Live"
                );
                liveNpRefreshOk = Boolean(firstRendered && secondRendered);

                // 2) Réordonnancement, suppression par index & clear sur file unifiée (userQueue + playlist à venir)
                ap.currentAlbum = { title: "AlbX", artist: "BandX", path: "D:\\Lib\\BandX\\AlbX" };
                ap.playlist = [
                    { title: "Playing Now", artist: "BandX", filepath: "D:\\Lib\\BandX\\AlbX\\00.flac" },
                    { title: "Pl Next 1", artist: "BandX", filepath: "D:\\Lib\\BandX\\AlbX\\01.flac" },
                    { title: "Pl Next 2", artist: "BandX", filepath: "D:\\Lib\\BandX\\AlbX\\02.flac" }
                ];
                ap.activePlaylist = ap.playlist.slice();
                ap.playbackContext = { album: ap.currentAlbum, playlist: ap.playlist.slice(), currentIndex: 0 };
                ap.currentIndex = 0;
                ap.userQueue = [
                    { title: "UQ A", artist: "BandX", request_id: "ra", requested_by: "Léa" },
                    { title: "UQ B", artist: "BandX", request_id: "rb", requested_by: "Tom" }
                ];
                // File unifiée attendue : [UQ A (0), UQ B (1), Pl Next 1 (2), Pl Next 2 (3)]
                rb.reorderQueueItem(2, 0); // Monte Pl Next 1 en tête de userQueue
                const crossMoveOk = ap.userQueue.length === 3 && ap.userQueue[0].title === "Pl Next 1" && ap.userQueue[1].title === "UQ A";
                rb.removeQueueItemByIndex(3); // Retire Pl Next 2 de la playlist à venir
                const removePlOk = ap.playbackContext.playlist.length === 1;
                rb.clearUpcomingQueue();
                const clearOk = ap.userQueue.length === 0 && ap.playbackContext.playlist.length === 1;
                pcReorderRemoveClearOk = Boolean(crossMoveOk && removePlOk && clearOk);
            } finally {
                if (ap.audio) {
                    if (origPlay12) ap.audio.play = origPlay12;
                    if (origLoad12) ap.audio.load = origLoad12;
                }
                ap.currentView = orig4312.currentView;
                ap.userQueue = orig4312.userQueue;
                ap.playlist = orig4312.playlist;
                ap.activePlaylist = orig4312.activePlaylist;
                ap.playbackContext = orig4312.playbackContext;
                ap.currentIndex = orig4312.currentIndex;
                ap.currentTrack = orig4312.currentTrack;
                ap.currentQueueTrack = orig4312.currentQueueTrack;
                ap.currentTrackIsFromQueue = orig4312.currentTrackIsFromQueue;
                ap.currentAlbum = orig4312.currentAlbum;
                ap.nowPlayingDisplayAlbum = orig4312.nowPlayingDisplayAlbum;
                ap.nowPlayingDisplayTracks = orig4312.nowPlayingDisplayTracks;
                ap.isRadioPlaying = orig4312.isRadioPlaying;
                window.isPartyLockActive = orig4312.party;
                if (typeof ap.updateQueueBadges === "function") ap.updateQueueBadges();
            }

            // Vérifications ergonomie mobile remote.html
            const mobileUxHtmlOk = remoteHtmlText.includes("user-select: none") &&
                remoteHtmlText.includes("-webkit-touch-callout: none") &&
                remoteHtmlText.includes("user-select: text") &&
                remoteHtmlText.includes("position: fixed") &&
                remoteHtmlText.includes("env(safe-area-inset-bottom") &&
                !remoteHtmlText.includes('data-tab="queue"') &&
                remoteHtmlText.includes('id="rm-queue-section"') &&
                remoteHtmlText.includes("queue-drag-handle") &&
                remoteHtmlText.includes("touch-action: none") &&
                remoteHtmlText.includes("setPointerCapture") &&
                remoteHtmlText.includes('data-libview="videos"') &&
                remoteHtmlText.includes("/api/library/videos") &&
                !emojiRe.test(remoteHtmlText);

            assert(
                "Télécommande LAN — Live Now-Playing PC, reorder/remove/clear file, UX mobile 3 onglets fixe, drag tactile & Vidéos",
                liveNpRefreshOk && pcReorderRemoveClearOk && mobileUxHtmlOk,
                JSON.stringify({ liveNpRefreshOk, pcReorderRemoveClearOk, mobileUxHtmlOk })
            );

            // ------------------------------------------------------------------
            // 43.13 Multi-PC, Vrai clic « En cours » live refresh, Géométrie File PC, Micro-barre mobile & Permissions granulaires
            // ------------------------------------------------------------------
            const ap13 = window.AudioPlayer;
            const rb13 = window.RemoteBridge;

            // A. Test RÉEL du clic « En cours » (#player-subtab-now-playing) -> changement d'album SANS recliquer
            let realNowPlayingLiveOk = false;
            const orig13 = {
                currentView: ap13.currentView,
                isAlbumDetailOpen: ap13.isAlbumDetailOpen,
                detailAlbumPath: ap13.detailAlbumPath,
                following: ap13._followingNowPlayingDetail,
                lastAlbNorm: ap13._lastPlayedAlbumNorm,
                allCatalog: ap13.allCatalog,
                albumInfoCache: ap13.albumInfoCache,
                currentAlbum: ap13.currentAlbum,
                currentTrack: ap13.currentTrack,
                currentQueueTrack: ap13.currentQueueTrack,
                currentTrackIsFromQueue: ap13.currentTrackIsFromQueue,
                currentIndex: ap13.currentIndex,
                playlist: ap13.playlist,
                activePlaylist: ap13.activePlaylist,
                playbackContext: ap13.playbackContext,
                playbackOrigin: ap13.playbackOrigin,
                userQueue: Array.isArray(ap13.userQueue) ? ap13.userQueue.slice() : [],
                isRadioPlaying: ap13.isRadioPlaying,
                nowPlayingDisplayAlbum: ap13.nowPlayingDisplayAlbum,
                nowPlayingDisplayTracks: ap13.nowPlayingDisplayTracks,
                party: window.isPartyLockActive
            };
            const origPlay13 = ap13.audio ? ap13.audio.play : null;
            const origLoad13 = ap13.audio ? ap13.audio.load : null;
            const origSync13 = ap13.syncNowPlayingAlbumForTrack;
            try {
                if (ap13.audio) {
                    ap13.audio.play = () => Promise.resolve();
                    ap13.audio.load = () => {};
                }
                const albAPath = "D:\\MockLib\\ArtistAlpha\\AlbumAlpha";
                const albBPath = "D:\\MockLib\\ArtistBeta\\AlbumBeta";
                const trkA = {
                    title: "Track Alpha One",
                    artist: "Artist Alpha",
                    album: "Album Alpha",
                    album_path: albAPath,
                    filepath: `${albAPath}\\01 Track Alpha One.flac`,
                    duration: 185,
                    track_number: 1
                };
                const trkB = {
                    title: "Track Beta Two",
                    artist: "Artist Beta",
                    album: "Album Beta",
                    album_path: albBPath,
                    filepath: `${albBPath}\\01 Track Beta Two.flac`,
                    duration: 210,
                    track_number: 1
                };
                const fakeAlbA = { path: albAPath, title: "Album Alpha", artist: "Artist Alpha", year: "2024", is_collection: true, tracks: [trkA] };
                const fakeAlbB = { path: albBPath, title: "Album Beta", artist: "Artist Beta", year: "2025", is_collection: true, tracks: [trkB] };
                ap13.allCatalog = { albums: [fakeAlbA, fakeAlbB], artists: [], genres: [], tracks: [trkA, trkB] };
                ap13.albumInfoCache = new Map();
                ap13.isRadioPlaying = false;
                ap13.currentAlbum = fakeAlbA;
                ap13.playlist = [trkA];
                ap13.activePlaylist = [trkA];
                ap13.currentIndex = 0;
                ap13.currentTrack = trkA;
                ap13.currentTrackIsFromQueue = false;
                ap13.currentQueueTrack = null;
                const origActiveAlbPath13 = ap13.activeAlbumPath;
                ap13.activeAlbumPath = albAPath;
                ap13.playbackOrigin = { type: "album", view: "albums", path: albAPath };
                ap13.playbackContext = { album: fakeAlbA, playlist: [trkA], currentIndex: 0 };
                window.isPartyLockActive = false;

                // Simuler le VRAI clic utilisateur sur le bouton « En cours »
                const npSubtabBtn = document.querySelector('.player-subtab-btn[data-pview="now-playing"]');
                if (npSubtabBtn) npSubtabBtn.click();
                await new Promise((r) => setTimeout(r, 80));

                const detailBlock = document.getElementById("player-album-detail-block");
                const detailView = document.getElementById("player-album-detail-view");
                const openedAlphaOk = Boolean(
                    npSubtabBtn &&
                    ap13.isAlbumDetailOpen &&
                    ap13.detailAlbumPath === albAPath &&
                    detailView && detailView.style.display !== "none" &&
                    detailBlock && detailBlock.textContent.includes("Album Alpha")
                );

                // Déclencher un changement vers Album Beta depuis la télécommande SANS recliquer sur « En cours »
                rb13.handleCommand("play-track", {
                    track_id: 702,
                    path: trkB.filepath,
                    title: trkB.title,
                    artist: trkB.artist,
                    album: trkB.album,
                    duration: trkB.duration
                }, "owner");
                await new Promise((r) => setTimeout(r, 100));

                const switchedBetaOk = Boolean(
                    ap13.isAlbumDetailOpen &&
                    ap13.detailAlbumPath === albBPath &&
                    detailView && detailView.style.display !== "none" &&
                    detailBlock &&
                    detailBlock.textContent.includes("Album Beta") &&
                    detailBlock.textContent.includes("Track Beta Two")
                );
                realNowPlayingLiveOk = Boolean(openedAlphaOk && switchedBetaOk);
                ap13.activeAlbumPath = origActiveAlbPath13;
                const npDiag = {
                    openedAlphaOk,
                    switchedBetaOk,
                    curView: ap13.currentView,
                    isOpen: ap13.isAlbumDetailOpen,
                    detPath: ap13.detailAlbumPath,
                    following: ap13._followingNowPlayingDetail,
                    detDisp: detailView ? detailView.style.display : null
                };

                // B. Test géométrie réelle des cartes File d'attente PC (#player-queue-drawer)
                let queueCardLayoutOk = false;
                const drawer = document.getElementById("player-queue-drawer");
                const wasOpen = Boolean(ap13.isQueueDrawerOpen);
                ap13.userQueue = [{
                    title: "Super Long Track Title That Must Truncate Cleanly With Ellipsis Without Ever Clipping Left Or Right",
                    artist: "Very Long Artist Name Featuring Guest Performers",
                    album: "Special Deluxe Remastered Edition Album Name",
                    filepath: trkB.filepath,
                    request_id: "req_geom_1",
                    requested_by: "JeanChristopheDuNord",
                    requested_by_session_id: "sess_geom_1",
                    isJukeboxRequest: true
                }];
                if (typeof ap13.openQueueDrawer === "function") {
                    ap13.openQueueDrawer();
                } else if (drawer) {
                    ap13.isQueueDrawerOpen = true;
                    drawer.style.display = "flex";
                    drawer.classList.add("open");
                    if (typeof ap13.renderQueueDrawer === "function") ap13.renderQueueDrawer();
                }
                await new Promise((r) => setTimeout(r, 60));

                const cardEl = drawer ? drawer.querySelector(".queue-track-item") : null;
                const infoEl = cardEl ? cardEl.querySelector(".queue-item-info") : null;
                const titleElQ = cardEl ? cardEl.querySelector(".queue-item-title") : null;
                const badgeElQ = cardEl ? cardEl.querySelector(".queue-jukebox-badge") : null;
                const actionsElQ = cardEl ? cardEl.querySelector(".queue-item-actions") : null;

                if (cardEl && infoEl && titleElQ && badgeElQ && actionsElQ) {
                    const infoStyle = window.getComputedStyle(infoEl);
                    const infoRect = infoEl.getBoundingClientRect();
                    const titleRect = titleElQ.getBoundingClientRect();
                    const badgeRect = badgeElQ.getBoundingClientRect();
                    const actionsRect = actionsElQ.getBoundingClientRect();
                    queueCardLayoutOk = Boolean(
                        infoStyle.textAlign === "left" &&
                        infoRect.width > 60 &&
                        titleRect.height > 8 &&
                        badgeRect.height > 8 &&
                        badgeRect.top >= (titleRect.bottom - 1) &&
                        titleRect.left >= (infoRect.left - 1) &&
                        badgeRect.left >= (infoRect.left - 1) &&
                        badgeRect.right <= (actionsRect.left + 2)
                    );
                }
                if (!wasOpen && typeof ap13.closeQueueDrawer === "function") {
                    ap13.closeQueueDrawer();
                }

                // C. Multi-PC Paramètres, Overlay QR, Micro-barre mobile, Plein écran & Permissions granulaires
                const pcMultiPcDomOk = Boolean(
                    document.getElementById("cfg-remote-instance-name") &&
                    document.getElementById("btn-remote-instance-save") &&
                    document.getElementById("remote-instance-id-badge") &&
                    document.getElementById("btn-remote-jukebox-apply-all") &&
                    document.getElementById("remote-guests-ttl-hint") &&
                    document.getElementById("remote-qr-overlay-instance") &&
                    document.getElementById("remote-qr-overlay-instance-name") &&
                    document.getElementById("remote-qr-overlay-instance-id")
                );

                // Rendu PC des 9 permissions granulaires (dont direct_play, online=true et download=false) + TTL sur un invité simulé
                let pcGuestPermsRenderOk = false;
                if (typeof window.renderRemoteJukeboxUI === "function") {
                    window.renderRemoteJukeboxUI({
                        remote_guest_jukebox_only: false,
                        remote_guest_max_queue: 3,
                        guests: [{
                            session_id: "sess_test_13",
                            nickname: "Clara",
                            queued_count: 1,
                            remaining_sec: 41000,
                            permissions: { volume: true, playback: false, skip_seek: true, direct_play: true, radios: false, ambient: true, queue: true, download: false, online: true }
                        }]
                    });
                    const chips = document.querySelectorAll('#remote-guests-list .remote-perm-chip[data-session-id="sess_test_13"]');
                    const dpChip = document.querySelector('#remote-guests-list .remote-perm-chip[data-session-id="sess_test_13"][data-perm-key="direct_play"]');
                    const dlChip = document.querySelector('#remote-guests-list .remote-perm-chip[data-session-id="sess_test_13"][data-perm-key="download"]');
                    const onlineChip = document.querySelector('#remote-guests-list .remote-perm-chip[data-session-id="sess_test_13"][data-perm-key="online"]');
                    const ttlEl = document.querySelector("#remote-guests-list .remote-guest-ttl");
                    pcGuestPermsRenderOk = Boolean(
                        chips.length === 9 &&
                        dpChip && dpChip.getAttribute("data-perm-val") === "1" &&
                        dlChip && dlChip.getAttribute("data-perm-val") === "0" &&
                        onlineChip && onlineChip.getAttribute("data-perm-val") === "1" &&
                        ttlEl && ttlEl.textContent.includes("11h")
                    );
                    window.renderRemoteJukeboxUI({ remote_guest_jukebox_only: false, remote_guest_max_queue: 3, guests: [] });
                }

                const mobileFullscreenPermsOk = Boolean(
                    remoteHtmlText.includes('id="remote-microbar"') &&
                    remoteHtmlText.includes('class="remote-microbar"') &&
                    !remoteHtmlText.includes('class="remote-header"') &&
                    remoteHtmlText.includes('id="btn-fullscreen"') &&
                    remoteHtmlText.includes("requestFullscreen") &&
                    remoteHtmlText.includes('id="pin-instance-pill"') &&
                    remoteHtmlText.includes("/api/info") &&
                    remoteHtmlText.includes('id="owner-apply-all-btn"') &&
                    remoteHtmlText.includes("permissions_updated") &&
                    remoteHtmlText.includes("/permissions") &&
                    remoteHtmlText.includes('"online"') &&
                    remoteHtmlText.includes('id="owner-pending-section"') &&
                    remoteHtmlText.includes('id="owner-pending-badge"') &&
                    remoteHtmlText.includes("admin_request_created") &&
                    remoteHtmlText.includes("admin_request_resolved") &&
                    remoteHtmlText.includes("visibilitychange") &&
                    !remoteHtmlText.includes('id="btn-lib-download-mode"') &&
                    remoteHtmlText.includes('id="lib-crumb-play-album"') &&
                    remoteHtmlText.includes('id="lib-crumb-queue-album"') &&
                    remoteHtmlText.includes('id="lib-crumb-dl-album"') &&
                    remoteHtmlText.includes('id="btn-dl-fmt-original"') &&
                    remoteHtmlText.includes('id="btn-dl-fmt-mp3"') &&
                    remoteHtmlText.includes('id="lib-dl-ios-hint"') &&
                    remoteHtmlText.includes('playback_error') &&
                    remoteHtmlText.includes('id="dl-progress-card"') &&
                    remoteHtmlText.includes('id="dl-save-link"') &&
                    remoteHtmlText.includes("/api/library/download/prepare") &&
                    remoteHtmlText.includes("download_transcode_available") &&
                    !emojiRe.test(remoteHtmlText)
                );

                assert(
                    "Télécommande LAN — Live « En cours » réel, géométrie file PC, Multi-PC, micro-barre, permissions (9 clés) & Mode Téléchargement iOS",
                    realNowPlayingLiveOk && queueCardLayoutOk && pcMultiPcDomOk && pcGuestPermsRenderOk && mobileFullscreenPermsOk,
                    JSON.stringify({ realNowPlayingLiveOk, npDiag, queueCardLayoutOk, pcMultiPcDomOk, pcGuestPermsRenderOk, mobileFullscreenPermsOk })
                );
            } finally {
                if (ap13.audio) {
                    if (origPlay13) ap13.audio.play = origPlay13;
                    if (origLoad13) ap13.audio.load = origLoad13;
                }
                ap13.syncNowPlayingAlbumForTrack = origSync13;
                ap13.allCatalog = orig13.allCatalog;
                ap13.albumInfoCache = orig13.albumInfoCache;
                ap13.currentAlbum = orig13.currentAlbum;
                ap13.currentTrack = orig13.currentTrack;
                ap13.currentQueueTrack = orig13.currentQueueTrack;
                ap13.currentTrackIsFromQueue = orig13.currentTrackIsFromQueue;
                ap13.currentIndex = orig13.currentIndex;
                ap13.playlist = orig13.playlist;
                ap13.activePlaylist = orig13.activePlaylist;
                ap13.playbackContext = orig13.playbackContext;
                ap13.playbackOrigin = orig13.playbackOrigin;
                ap13.userQueue = orig13.userQueue;
                ap13.isRadioPlaying = orig13.isRadioPlaying;
                ap13.nowPlayingDisplayAlbum = orig13.nowPlayingDisplayAlbum;
                ap13.nowPlayingDisplayTracks = orig13.nowPlayingDisplayTracks;
                ap13.isAlbumDetailOpen = orig13.isAlbumDetailOpen;
                ap13.detailAlbumPath = orig13.detailAlbumPath;
                ap13._followingNowPlayingDetail = orig13.following;
                ap13._lastPlayedAlbumNorm = orig13.lastAlbNorm;
                ap13.currentView = orig13.currentView;
                window.isPartyLockActive = orig13.party;
                if (typeof ap13.closeAlbumDetail === "function" && !orig13.isAlbumDetailOpen) {
                    ap13.isAlbumDetailOpen = true;
                    ap13.closeAlbumDetail(false);
                }
                if (typeof ap13.setView === "function" && orig13.currentView) {
                    ap13.setView(orig13.currentView);
                }
                if (typeof ap13.updateQueueBadges === "function") ap13.updateQueueBadges();
            }

            // ------------------------------------------------------------------
            // 43.14 Notifications temps réel PC / par-dessus Mode Ambiance & Journal d'activité RAM
            // ------------------------------------------------------------------
            const toastCont = document.getElementById("remote-activity-toasts");
            const ambOv = document.getElementById("ambient-mode-overlay");
            const qrOv = document.getElementById("remote-qr-overlay");

            const zToast = toastCont ? parseInt(window.getComputedStyle(toastCont).zIndex, 10) : 0;
            const zAmb = ambOv ? parseInt(window.getComputedStyle(ambOv).zIndex, 10) : 0;
            const zQr = qrOv ? parseInt(window.getComputedStyle(qrOv).zIndex, 10) : 0;
            const zOrderAboveAmbientOk = Boolean(
                toastCont && ambOv && qrOv &&
                Number.isFinite(zToast) && Number.isFinite(zAmb) && Number.isFinite(zQr) &&
                zToast > zAmb && zToast < zQr &&
                window.getComputedStyle(toastCont).pointerEvents === "none"
            );

            const prevNotifFlag = window.remoteActivityNotificationsEnabled;
            window.remoteActivityNotificationsEnabled = true;
            if (window.RemoteActivityToast) window.RemoteActivityToast.clearAll();
            if (typeof window.renderRemoteActivityLogUI === "function") window.renderRemoteActivityLogUI([]);

            // A. Coalescence sur place sur 3 volumes successifs -> 1 seule carte avec la dernière valeur (82 %)
            const baseTs = Date.now() / 1000;
            [40, 62, 82].forEach((val, idx) => {
                window.handleWsEvent({
                    type: "remote_activity",
                    data: {
                        id: "act_vol_1",
                        timestamp: baseTs + idx * 0.1,
                        actor_name: "Camille",
                        actor_role: "guest",
                        session_id: "sid_cam",
                        category: "volume",
                        action: "volume",
                        detail: { value: val },
                        coalesce_key: "vol:sid_cam",
                        show_toast: true
                    }
                });
            });
            const cardsAfterVol = toastCont ? toastCont.querySelectorAll(".remote-activity-toast") : [];
            const volText = cardsAfterVol.length === 1 ? cardsAfterVol[0].textContent : "";
            const volCoalesceOk = Boolean(
                cardsAfterVol.length === 1 &&
                volText.includes("Camille") &&
                volText.includes("82") &&
                !emojiRe.test(volText)
            );

            // B. Plafond strict à 3 toasts simultanés sur 5 événements distincts
            if (window.RemoteActivityToast) window.RemoteActivityToast.clearAll();
            const distinctEvents = [
                { id: "e1", actor_name: "Hôte", actor_role: "owner", category: "playback", action: "pause", detail: {} },
                { id: "e2", actor_name: "Léo", actor_role: "guest", category: "queue", action: "queue_track", detail: { title: "Digital Love" } },
                { id: "e3", actor_name: "Hôte", actor_role: "owner", category: "download", action: "download_prepare", detail: { label: "Discovery", format: "mp3", is_album: true } },
                { id: "e4", actor_name: "Inès", actor_role: "guest", category: "radio", action: "play_radio", detail: { name: "FIP" } },
                { id: "e5", actor_name: "Hôte", actor_role: "owner", category: "download", action: "download_start", detail: { label: "One More Time", format: "original", is_album: false } }
            ];
            distinctEvents.forEach((ev, idx) => {
                window.handleWsEvent({
                    type: "remote_activity",
                    data: Object.assign({ timestamp: baseTs + idx, session_id: "s" + idx, show_toast: true }, ev)
                });
            });
            const cardsAfterBurst = toastCont ? toastCont.querySelectorAll(".remote-activity-toast") : [];
            const cap3Ok = cardsAfterBurst.length === 3 &&
                Array.from(cardsAfterBurst).every((el) => !emojiRe.test(el.textContent || ""));

            // C. Paramètres PC : interrupteur notifications + journal de session en direct + Effacer + parité FR/EN
            const actNotifCb = document.getElementById("cfg-remote-activity-notifs");
            const actLogList = document.getElementById("remote-activity-log-list");
            const actLogCount = document.getElementById("remote-activity-log-count");
            const actClearBtn = document.getElementById("btn-remote-activity-clear");
            const settingsLogRenderedOk = Boolean(
                actNotifCb && actLogList && actLogCount && actClearBtn &&
                actLogList.querySelectorAll(".remote-activity-log-row").length >= 5 &&
                Number(actLogCount.textContent) >= 5
            );
            if (typeof window.renderRemoteActivityLogUI === "function") window.renderRemoteActivityLogUI([]);
            const settingsLogClearOk = Boolean(
                actLogList && actLogList.querySelectorAll(".remote-activity-log-row").length === 0 &&
                actLogCount && actLogCount.textContent === "0"
            );

            // D. Pseudo personnalisé owner ("Michel") vs repli vide ("Hôte"/"Host") avec style admin préservé
            const fmtOwnerCustom = typeof window.formatRemoteActivityEntry === "function"
                ? window.formatRemoteActivityEntry({ actor_role: "owner", actor_name: "Michel", category: "playback", action: "pause", detail: {} })
                : null;
            const fmtOwnerEmpty = typeof window.formatRemoteActivityEntry === "function"
                ? window.formatRemoteActivityEntry({ actor_role: "owner", actor_name: "", category: "playback", action: "pause", detail: {} })
                : null;
            const ownerNickFormatOk = Boolean(
                fmtOwnerCustom && fmtOwnerCustom.actorLabel === "Michel" && fmtOwnerCustom.isOwner === true &&
                fmtOwnerEmpty && (fmtOwnerEmpty.actorLabel === "Hôte" || fmtOwnerEmpty.actorLabel === "Host") && fmtOwnerEmpty.isOwner === true
            );

            // Nettoyage toasts & restauration flag
            if (window.RemoteActivityToast) window.RemoteActivityToast.clearAll();
            window.remoteActivityNotificationsEnabled = prevNotifFlag;

            assert(
                "Télécommande LAN — Notifications PC au-dessus du Mode Ambiance, coalescence, plafond 3 toasts, pseudo owner & journal RAM",
                zOrderAboveAmbientOk && volCoalesceOk && cap3Ok && settingsLogRenderedOk && settingsLogClearOk && ownerNickFormatOk,
                JSON.stringify({ zOrderAboveAmbientOk, zToast, zAmb, zQr, volCoalesceOk, cap3Ok, settingsLogRenderedOk, settingsLogClearOk, ownerNickFormatOk })
            );
        }

        // 4.3.14 Synchronisation RadioManager.state <-> RemoteBridge (favoris, custom, browseResults, clé rapide & play-radio)
        {
            const rm = window.RadioManager;
            const ap = window.AudioPlayer;
            const rb = window.RemoteBridge;
            const origFavs = rm && rm.state ? rm.state.favorites : [];
            const origCustom = rm && rm.state ? rm.state.custom : [];
            const origBrowse = rm && rm.state ? rm.state.browseResults : [];
            const origCurStation = rm && rm.state ? rm.state.currentStation : null;
            const origPlayStation = rm ? rm.playStation : null;
            const origIsRadio = ap ? ap.isRadioPlaying : false;
            const origCurRadio = ap ? ap.currentRadio : null;
            const origParty = window.isPartyLockActive;

            let radiosSnapOk = false;
            let radiosDedupOk = false;
            let radiosKeyChangedOk = false;
            let radiosActiveFlagOk = false;
            let playRadioDispatchedOk = false;

            try {
                if (rm && rm.state && ap && rb) {
                    window.isPartyLockActive = false;
                    rm.state.favorites = [];
                    rm.state.custom = [];
                    rm.state.browseResults = [];
                    ap.isRadioPlaying = false;
                    ap.currentRadio = null;
                    const keyBefore = rb._computeFastStateKey();

                    const stFav1 = { id: "fip_paris", name: "FIP", url: "http://icecast.radiofrance.fr/fip-midfi.mp3", country: "France", tags: "eclectic, jazz" };
                    const stCustomDup = { id: "custom_dup", name: "FIP Doublon", url: "http://icecast.radiofrance.fr/fip-midfi.mp3", country: "France", tags: "dup" };
                    const stCustomOk = { id: "custom_synth", name: "Synth FM", url: "https://stream.example.org/synth.mp3", country: "Personnalisé", tags: "synthwave" };
                    const stBrowse = { stationuuid: "uuid_kexp", name: "KEXP", url: "https://kexp.example.org/live.mp3", country: "United States", tags: "indie" };

                    rm.state.favorites = [stFav1];
                    rm.state.custom = [stCustomDup, stCustomOk];
                    rm.state.browseResults = [stBrowse];
                    ap.isRadioPlaying = true;
                    ap.currentRadio = stFav1;
                    rm.state.currentStation = stFav1;

                    const keyAfter = rb._computeFastStateKey();
                    radiosKeyChangedOk = keyBefore !== keyAfter;

                    const snap = rb.buildStateSnapshot();
                    const list = Array.isArray(snap.radios) ? snap.radios : [];
                    radiosSnapOk = Boolean(
                        list.length === 3 &&
                        list[0].id === "fip_paris" &&
                        list[0].name === "FIP" &&
                        list[0].country === "France" &&
                        list[0].tags === "eclectic, jazz" &&
                        list[1].id === "custom_synth" &&
                        list[2].id === "uuid_kexp"
                    );
                    radiosDedupOk = !list.some((r) => r.id === "custom_dup");
                    radiosActiveFlagOk = Boolean(list[0] && list[0].isActive === true && list[1] && list[1].isActive === false);

                    let playedStation = null;
                    rm.playStation = (station) => { playedStation = station; };
                    const handled = rb.handleCommand("play-radio", { id: "fip_paris", name: "FIP" }, "owner");
                    playRadioDispatchedOk = Boolean(handled && playedStation && playedStation.id === "fip_paris");
                }
            } finally {
                if (rm && rm.state) {
                    rm.state.favorites = origFavs;
                    rm.state.custom = origCustom;
                    rm.state.browseResults = origBrowse;
                    rm.state.currentStation = origCurStation;
                }
                if (rm && origPlayStation) rm.playStation = origPlayStation;
                if (ap) {
                    ap.isRadioPlaying = origIsRadio;
                    ap.currentRadio = origCurRadio;
                }
                window.isPartyLockActive = origParty;
            }

            assert(
                "Télécommande LAN — Radios Web (RadioManager.state -> snapshot dédupliqué, clé rapide, isActive & play-radio)",
                radiosSnapOk && radiosDedupOk && radiosKeyChangedOk && radiosActiveFlagOk && playRadioDispatchedOk,
                JSON.stringify({ radiosSnapOk, radiosDedupOk, radiosKeyChangedOk, radiosActiveFlagOk, playRadioDispatchedOk })
            );
        }

        // 4.3.15 Lot 1 v8.1 — Bannière unifiée RemoteRequestBanner (play_now + guest_download, repli 12s en pastille, suppression immédiate, Paramètres)
        {
            const rrb = window.RemoteRequestBanner;
            const bannerEl = document.getElementById("remote-request-banner");
            const cardEl = document.getElementById("remote-request-card");
            const pillEl = document.getElementById("remote-request-pill");
            const pillCountEl = document.getElementById("remote-req-pill-count");
            const sourceBadgeEl = document.getElementById("remote-req-source-badge");
            const queueBadgeEl = document.getElementById("remote-req-queue-badge");
            const countdownEl = document.getElementById("remote-req-countdown");
            const btnQueueEl = document.getElementById("btn-remote-req-queue");
            const metaEl = document.getElementById("remote-req-meta");
            const settingsPendingSec = document.getElementById("remote-pending-requests-section");
            const settingsPendingList = document.getElementById("remote-pending-requests-list");

            const prevAutoCollapseMs = rrb ? rrb.autoCollapseMs : 12000;
            let playNowRenderOk = false;
            let autoCollapsePillOk = false;
            let guestDownloadRenderOk = false;
            let immediateDismissOk = false;
            let settingsPendingOk = false;
            let bannerAboveAmbientOk = false;

            try {
                if (rrb && bannerEl) {
                    const zBanner = parseInt(window.getComputedStyle(bannerEl).zIndex || "0", 10) || 0;
                    const ambEl = document.getElementById("ambient-overlay");
                    const zAmb = ambEl ? (parseInt(window.getComputedStyle(ambEl).zIndex || "0", 10) || 0) : 0;
                    bannerAboveAmbientOk = zBanner >= 340000 && zBanner > zAmb;

                    rrb.syncPendingList([]);
                    rrb.autoCollapseMs = 80;
                    const expSec = (Date.now() / 1000) + 595;

                    // 1. Demande play_now en ligne + 2e demande guest_download
                    const reqPlayNow = {
                        request_id: "req_e2e_pn_1",
                        kind: "play_now",
                        source: "online",
                        guest_session_id: "sess_e2e_1",
                        guest_name: "Lina",
                        title: "Veridis Quo",
                        artist: "Daft Punk",
                        album: "Discovery",
                        target_type: "track",
                        duration_sec: 344,
                        expires_at: expSec
                    };
                    const reqGuestDl = {
                        request_id: "req_e2e_dl_2",
                        kind: "guest_download",
                        source: "online",
                        guest_session_id: "sess_e2e_2",
                        guest_name: "Noah",
                        title: "Discovery",
                        artist: "Daft Punk",
                        album: "Discovery",
                        target_type: "album",
                        track_count: 14,
                        duration_sec: 3660,
                        format: "mp3",
                        expires_at: expSec
                    };

                    rrb.showRequest(reqPlayNow);
                    rrb.showRequest(reqGuestDl);

                    playNowRenderOk = Boolean(
                        bannerEl.style.display !== "none" &&
                        cardEl && cardEl.style.display === "flex" &&
                        !bannerEl.classList.contains("is-collapsed") &&
                        sourceBadgeEl && sourceBadgeEl.classList.contains("is-online") &&
                        queueBadgeEl && queueBadgeEl.style.display !== "none" && queueBadgeEl.textContent.includes("+1") &&
                        countdownEl && /^\d{2}:\d{2}$/.test(countdownEl.textContent.trim()) &&
                        btnQueueEl && btnQueueEl.style.display !== "none"
                    );

                    // 2. Repli automatique en pastille discrète avec compteur 2, puis réouverture au clic
                    await new Promise((r) => setTimeout(r, 150));
                    const collapsedNow = Boolean(
                        bannerEl.classList.contains("is-collapsed") &&
                        rrb.isCollapsed() &&
                        pillEl && pillCountEl && pillCountEl.textContent.trim() === "2"
                    );
                    if (pillEl) pillEl.click();
                    const expandedBack = Boolean(!bannerEl.classList.contains("is-collapsed") && !rrb.isCollapsed());
                    autoCollapsePillOk = collapsedNow && expandedBack;

                    // 3. Suppression immédiate de la 1re demande (admin_request_resolved) -> bascule propre sur guest_download
                    rrb.dismissRequest("req_e2e_pn_1");
                    guestDownloadRenderOk = Boolean(
                        bannerEl.style.display !== "none" &&
                        cardEl && cardEl.style.display === "flex" &&
                        rrb.getPendingCount() === 1 &&
                        btnQueueEl && btnQueueEl.style.display === "none" &&
                        metaEl && metaEl.textContent.includes("14") && metaEl.textContent.includes("MP3 320k")
                    );

                    // 4. Suppression immédiate de la 2e demande -> disparition complète sans fantôme
                    rrb.dismissRequest("req_e2e_dl_2");
                    immediateDismissOk = Boolean(
                        bannerEl.style.display === "none" &&
                        !bannerEl.classList.contains("is-collapsed") &&
                        rrb.getPendingCount() === 0
                    );

                    // 5. Section Paramètres « Demandes en attente »
                    if (typeof window.upsertRemotePendingRequestUI === "function" && typeof window.removeRemotePendingRequestUI === "function") {
                        window.upsertRemotePendingRequestUI(reqGuestDl);
                        const renderedInSettings = Boolean(
                            settingsPendingSec && settingsPendingSec.style.display !== "none" &&
                            settingsPendingList && settingsPendingList.querySelector('[data-request-id="req_e2e_dl_2"]')
                        );
                        window.removeRemotePendingRequestUI("req_e2e_dl_2");
                        const clearedInSettings = Boolean(
                            settingsPendingSec && settingsPendingSec.style.display === "none" &&
                            settingsPendingList && settingsPendingList.children.length === 0
                        );
                        settingsPendingOk = renderedInSettings && clearedInSettings;
                    }
                }
            } finally {
                if (rrb) {
                    rrb.autoCollapseMs = prevAutoCollapseMs;
                    rrb.syncPendingList([]);
                }
                if (typeof window.renderRemotePendingRequestsUI === "function") {
                    window.renderRemotePendingRequestsUI([]);
                }
            }

            assert(
                "Télécommande LAN — Bannière unifiée 10 min (play_now & guest_download, repli pastille, suppression immédiate & Paramètres)",
                bannerAboveAmbientOk && playNowRenderOk && autoCollapsePillOk && guestDownloadRenderOk && immediateDismissOk && settingsPendingOk,
                JSON.stringify({ bannerAboveAmbientOk, playNowRenderOk, autoCollapsePillOk, guestDownloadRenderOk, immediateDismissOk, settingsPendingOk })
            );
        }

        // 4.3.16 Lot 3 v8.1 — Écoute silencieuse en ligne via RemoteBridge (zéro bascule vue PC, zéro modale, prefetch & cover_remote_url)
        {
            const rb = window.RemoteBridge;
            const ap = window.AudioPlayer;
            const origView = ap ? ap.currentView : null;
            const origQueue = ap && Array.isArray(ap.userQueue) ? ap.userQueue.slice() : [];
            const origCurTrack = ap ? ap.currentTrack : null;
            const origCurQueueTrack = ap ? ap.currentQueueTrack : null;
            const origFromQueue = ap ? ap.currentTrackIsFromQueue : false;
            const origPlayQueueTrack = ap ? ap.playQueueTrack : null;
            const origPlayOnlineAlbum = ap ? ap.playOnlineAlbum : null;
            const origPlayOnlineTrack = ap ? ap.playOnlineTrack : null;
            const origEnterPlayerMode = window.enterPlayerMode;
            const origCloseWorkshop = window.closeWorkshopDrawer;
            const origPrefetch = window.prefetchOnlineTrack;
            const origParty = window.isPartyLockActive;

            let playOnlineTrackOk = false;
            let queueOnlineTrackOk = false;
            let playOnlineAlbumOk = false;
            let queueOnlineAlbumOk = false;
            let noForbiddenCallsOk = false;
            let coverRemoteUrlOk = false;

            const playedTracks = [];
            const prefetchedIds = [];
            const forbiddenCalls = [];

            try {
                if (rb && ap) {
                    window.isPartyLockActive = false;
                    ap.userQueue = [];
                    const startView = ap.currentView;

                    ap.playQueueTrack = (trk) => {
                        playedTracks.push(trk);
                        ap.currentTrack = trk;
                        ap.currentQueueTrack = trk;
                        ap.currentTrackIsFromQueue = true;
                    };
                    ap.playOnlineAlbum = () => { forbiddenCalls.push("playOnlineAlbum"); };
                    ap.playOnlineTrack = () => { forbiddenCalls.push("playOnlineTrack"); };
                    window.enterPlayerMode = () => { forbiddenCalls.push("enterPlayerMode"); };
                    window.closeWorkshopDrawer = () => { forbiddenCalls.push("closeWorkshopDrawer"); };
                    window.prefetchOnlineTrack = (vid) => { prefetchedIds.push(vid); };

                    // 1. play-online-track
                    const r1 = rb.handleCommand("play-online-track", {
                        video_id: "a5uQMwRMHcs",
                        title: "Instant Crush",
                        artist: "Daft Punk",
                        album: "Random Access Memories",
                        duration_sec: 337,
                        cover_url: "https://i.ytimg.com/vi/a5uQMwRMHcs/hqdefault.jpg",
                        requested_by: "Nora"
                    }, "guest");
                    const p1 = playedTracks[0];
                    playOnlineTrackOk = Boolean(
                        r1 && p1 && p1.is_online === true &&
                        p1.video_id === "a5uQMwRMHcs" &&
                        p1.filepath === "" &&
                        p1.stream_url === "/api/stream?id=a5uQMwRMHcs" &&
                        prefetchedIds.includes("a5uQMwRMHcs")
                    );

                    // Vérifier que buildStateSnapshot() expose cover_remote_url pour /api/remote/cover
                    const snap = rb.buildStateSnapshot();
                    coverRemoteUrlOk = Boolean(
                        snap && snap.cover_remote_url === "https://i.ytimg.com/vi/a5uQMwRMHcs/hqdefault.jpg"
                    );

                    // 2. queue-online-track
                    const r2 = rb.handleCommand("queue-online-track", {
                        video_id: "5NV6Rdv1a3I",
                        title: "Get Lucky",
                        artist: "Daft Punk",
                        requested_by: "Nora"
                    }, "guest");
                    queueOnlineTrackOk = Boolean(
                        r2 && ap.userQueue.length === 1 &&
                        ap.userQueue[0].is_online === true &&
                        ap.userQueue[0].video_id === "5NV6Rdv1a3I"
                    );

                    // 3. play-online-album (piste 1 en lecture, pistes 2..N en tête de userQueue)
                    ap.userQueue = [];
                    playedTracks.length = 0;
                    const r3 = rb.handleCommand("play-online-album", {
                        title: "Discovery",
                        artist: "Daft Punk",
                        tracks: [
                            { video_id: "FGBhQbmPwH8", title: "One More Time" },
                            { video_id: "L93-7vRfxNs", title: "Aerodynamic" },
                            { video_id: "4whD6uAryMs", title: "Digital Love" }
                        ]
                    }, "owner");
                    playOnlineAlbumOk = Boolean(
                        r3 && playedTracks.length === 1 &&
                        playedTracks[0].video_id === "FGBhQbmPwH8" &&
                        ap.userQueue.length === 2 &&
                        ap.userQueue[0].video_id === "L93-7vRfxNs" &&
                        ap.userQueue[1].video_id === "4whD6uAryMs"
                    );

                    // 4. queue-online-album
                    ap.userQueue = [];
                    const r4 = rb.handleCommand("queue-online-album", {
                        title: "Homework",
                        artist: "Daft Punk",
                        tracks: [
                            { video_id: "yca6UsllwYs", title: "Around the World" },
                            { video_id: "mmi60Bd4jSs", title: "Da Funk" }
                        ]
                    }, "guest");
                    queueOnlineAlbumOk = Boolean(
                        r4 && ap.userQueue.length === 2 &&
                        ap.userQueue[0].video_id === "yca6UsllwYs" &&
                        ap.userQueue[1].video_id === "mmi60Bd4jSs"
                    );

                    noForbiddenCallsOk = Boolean(forbiddenCalls.length === 0 && ap.currentView === startView);
                }
            } finally {
                if (ap) {
                    ap.userQueue = origQueue;
                    ap.currentTrack = origCurTrack;
                    ap.currentQueueTrack = origCurQueueTrack;
                    ap.currentTrackIsFromQueue = origFromQueue;
                    if (origPlayQueueTrack) ap.playQueueTrack = origPlayQueueTrack;
                    if (origPlayOnlineAlbum) ap.playOnlineAlbum = origPlayOnlineAlbum;
                    if (origPlayOnlineTrack) ap.playOnlineTrack = origPlayOnlineTrack;
                    if (origView !== null) ap.currentView = origView;
                }
                window.enterPlayerMode = origEnterPlayerMode;
                window.closeWorkshopDrawer = origCloseWorkshop;
                window.prefetchOnlineTrack = origPrefetch;
                window.isPartyLockActive = origParty;
            }

            assert(
                "Télécommande LAN — Écoute silencieuse en ligne (play/queue track & album, zéro bascule UI PC, prefetch & cover_remote_url)",
                playOnlineTrackOk && queueOnlineTrackOk && playOnlineAlbumOk && queueOnlineAlbumOk && noForbiddenCallsOk && coverRemoteUrlOk,
                JSON.stringify({ playOnlineTrackOk, queueOnlineTrackOk, playOnlineAlbumOk, queueOnlineAlbumOk, noForbiddenCallsOk, coverRemoteUrlOk, forbiddenCalls })
            );
        }

        // 4.3.17 Lot 4 v8.1.0 — remote.html : 4 onglets (.bottom-nav), #pane-online, filtrage invité vs Owner, Sas PC & 0 emoji
        {
            const remoteHtmlRes4 = await fetch("/static/remote.html?v=8.1.1");
            const rHtml4 = remoteHtmlRes4.ok ? await remoteHtmlRes4.text() : "";
            const emojiRe4 = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u;

            const fourTabsOk = Boolean(
                rHtml4.includes("grid-template-columns: repeat(4, 1fr)") &&
                rHtml4.includes('data-tab="player"') &&
                rHtml4.includes('data-tab="library"') &&
                rHtml4.includes('data-tab="online"') &&
                rHtml4.includes('data-tab="radios"')
            );
            const onlinePaneOk = Boolean(
                rHtml4.includes('id="pane-online"') &&
                rHtml4.includes('id="online-search-input"') &&
                rHtml4.includes('id="online-filter-videos"') &&
                rHtml4.includes('class="online-filter-btn owner-only"') &&
                rHtml4.includes('id="online-pending-card"') &&
                rHtml4.includes("/api/online/search") &&
                rHtml4.includes("/api/online/album") &&
                rHtml4.includes("/api/online/queue") &&
                rHtml4.includes("/api/online/play-now") &&
                rHtml4.includes("/api/online/download")
            );
            const ownerSasUiOk = Boolean(
                rHtml4.includes('id="online-owner-subtabs"') &&
                rHtml4.includes('id="online-sas-view"') &&
                rHtml4.includes('id="owner-sas-edit-modal"') &&
                rHtml4.includes('id="btn-sas-save-tags"') &&
                rHtml4.includes('id="btn-sas-integrate"') &&
                rHtml4.includes('id="btn-sas-delete"') &&
                rHtml4.includes("/api/owner/online/download") &&
                rHtml4.includes("/api/owner/sas")
            );
            const noEmoji4 = !emojiRe4.test(rHtml4);

            assert(
                "Télécommande LAN v8.1.0 — remote.html 4 onglets, #pane-online (filtrage invité vs Owner), Sas PC Propriétaire & 0 emoji",
                fourTabsOk && onlinePaneOk && ownerSasUiOk && noEmoji4,
                JSON.stringify({ fourTabsOk, onlinePaneOk, ownerSasUiOk, noEmoji4 })
            );

            // 4.3.18 Finition v8.1.0 — Détection extinction PC & perte réseau (#session-ended-overlay, #reconnecting-banner, ping/pong, FR/EN & 0 emoji)
            const shutdownUiOk = Boolean(
                rHtml4.includes('id="session-ended-overlay"') &&
                rHtml4.includes('id="btn-session-reconnect"') &&
                rHtml4.includes('id="reconnecting-banner"') &&
                rHtml4.includes('type === "server_shutdown"') &&
                rHtml4.includes('type === "pong"') &&
                rHtml4.includes('ev.code === 1001') &&
                rHtml4.includes('window.addEventListener("offline"') &&
                rHtml4.includes("SESSION_I18N") &&
                rHtml4.includes("SoundStash a été fermé sur le PC.") &&
                rHtml4.includes("SoundStash was closed on the PC.") &&
                noEmoji4
            );
            assert(
                "Télécommande LAN v8.1.0 — Détection extinction PC & perte réseau (#session-ended-overlay, ping/pong, FR/EN & 0 emoji)",
                shutdownUiOk,
                JSON.stringify({ shutdownUiOk, noEmoji4 })
            );
        }

        // 4.3.19 Finition v8.1.0 — Refonte #remote-drawer (jumeau #queue-drawer, carte pilote, accordéons QR/sections/invités, toggles & pied fixe)
        {
            const rb = window.RemoteBridge;
            const trigger = document.getElementById("remote-edge-trigger");
            const handle = document.getElementById("remote-edge-handle");
            const dotEl = document.getElementById("remote-edge-dot");
            const countEl = document.getElementById("remote-edge-count");
            const drawer = document.getElementById("remote-drawer");
            const prevEnabled = rb ? rb.enabled : false;
            const prevClients = rb ? rb.connectedClients : 0;
            const origFetch4319 = window.fetch;
            let mockServerRunning = false;
            let lastSavedMaxQueue = 3;
            let toggleCalls = [];

            const buildMockStatus = () => ({
                enabled: mockServerRunning,
                running: mockServerRunning,
                pin: "654321",
                port: 8766,
                url: "http://192.168.1.42:8766/",
                qr_svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="#000"/></svg>',
                connected_clients: mockServerRunning ? (rb ? rb.connectedClients : 0) : 0,
                remote_guest_jukebox_only: false,
                remote_guest_max_queue: lastSavedMaxQueue,
                remote_activity_notifications: true,
                guests: mockServerRunning ? [{
                    session_id: "sess_drawer_1",
                    nickname: "Lucas",
                    queued_count: 0,
                    remaining_sec: 3600,
                    permissions: { volume: true, playback: true, skip_seek: true, direct_play: false, radios: false, ambient: true, queue: true, download: false, online: true }
                }] : [],
                pending_requests: []
            });

            window.fetch = async (url, opts) => {
                const s = String(url || "");
                if (s.includes("/api/remote/toggle")) {
                    const body = opts && opts.body ? JSON.parse(opts.body) : {};
                    mockServerRunning = Boolean(body.enabled);
                    toggleCalls.push(mockServerRunning);
                    return new Response(JSON.stringify(buildMockStatus()), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (s.includes("/api/remote/jukebox-settings")) {
                    const body = opts && opts.body ? JSON.parse(opts.body) : {};
                    if (body.guest_max_queue != null) lastSavedMaxQueue = Number(body.guest_max_queue);
                    return new Response(JSON.stringify(buildMockStatus()), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (s.includes("/api/remote/status")) {
                    return new Response(JSON.stringify(buildMockStatus()), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (s.includes("/api/remote/activity-log")) {
                    return new Response(JSON.stringify({ ok: true, entries: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (s.includes("/api/remote/firewall/status")) {
                    return new Response(JSON.stringify({ profile: "Private", rule_exists: true }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return origFetch4319.call(window, url, opts);
            };

            const savedActiveModals = Array.from(document.querySelectorAll(".modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active"));
            const savedBodyClasses = [
                "remote-drawer-open",
                "queue-drawer-open",
                "settings-modal-open",
                "workshop-drawer-open",
                "video-playback-active"
            ].filter((c) => document.body.classList.contains(c));

            const prevTriggerTransition = trigger ? trigger.style.transition : "";
            try {
                savedActiveModals.forEach((el) => el.classList.remove("active"));
                savedBodyClasses.forEach((c) => document.body.classList.remove(c));
                if (trigger) {
                    trigger.style.transition = "none";
                    void trigger.offsetHeight;
                }

                // S'assurer que les 3 sections démarrent ouvertes pour le test
                ["connected", "settings", "activity"].forEach((secId) => {
                    const btn = document.querySelector(`.remote-section-toggle[data-drawer-section="${secId}"]`);
                    if (btn && btn.getAttribute("aria-expanded") === "false") btn.click();
                });

                // 1) État OFF : poignée TOUJOURS visible et cliquable, témoin gris (.is-off), sans compteur
                mockServerRunning = false;
                if (rb) {
                    rb.setEnabled(false);
                    rb.setConnectedClients(0);
                }
                const visibleWhenOff = Boolean(
                    trigger && handle && dotEl && countEl &&
                    !trigger.hasAttribute("hidden") &&
                    getComputedStyle(trigger).display !== "none" &&
                    getComputedStyle(trigger).visibility === "visible" &&
                    handle.disabled === false &&
                    dotEl.classList.contains("is-off") &&
                    countEl.hasAttribute("hidden")
                );

                // Ouverture alors que la Remote est éteinte -> en-tête épuré (sans #btn-remote-drawer-qr), carte pilote ARRÊT, pied fixe
                if (handle) handle.click();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const headerBadge = document.getElementById("remote-drawer-connected-badge");
                const pilotCard = document.getElementById("remote-drawer-pilot-card");
                const pilotSwitch = document.getElementById("btn-drawer-pilot-switch");
                const stoppedBanner = document.getElementById("remote-drawer-stopped-banner");
                const toggleBtn = document.getElementById("btn-drawer-toggle-remote");
                const footerEl = drawer ? drawer.querySelector(".remote-drawer-footer") : null;
                const qrCard = document.getElementById("remote-drawer-qr-card");
                const qrToggleBtn = document.getElementById("btn-drawer-qr-toggle");
                const pinBtn = document.getElementById("remote-drawer-pin");
                const drawerWhenOffOk = Boolean(
                    drawer && drawer.classList.contains("open") &&
                    document.getElementById("btn-remote-drawer-qr") === null &&
                    headerBadge && headerBadge.classList.contains("is-off") && /Arrêtée|Stopped/i.test(headerBadge.textContent || "") &&
                    pilotCard && !pilotCard.classList.contains("is-active") &&
                    pilotSwitch && !pilotSwitch.classList.contains("active") && pilotSwitch.getAttribute("aria-pressed") === "false" &&
                    stoppedBanner && getComputedStyle(stoppedBanner).display !== "none" &&
                    footerEl && getComputedStyle(footerEl).flexShrink === "0" &&
                    toggleBtn && toggleBtn.dataset.remoteActive === "0" &&
                    /Activer|Enable/i.test(toggleBtn.textContent || "") &&
                    pinBtn && pinBtn.disabled === true
                );

                // Activation directe depuis le tiroir -> démarre la Remote, auto-ouvre le QR (0 client connecté), affiche PIN copiable
                if (toggleBtn) toggleBtn.click();
                await new Promise((r) => setTimeout(r, 40));
                const activatedFromDrawerOk = Boolean(
                    toggleCalls.length === 1 && toggleCalls[0] === true &&
                    rb && rb.enabled === true &&
                    headerBadge && headerBadge.classList.contains("is-ready") && /Prête|Ready/i.test(headerBadge.textContent || "") &&
                    pilotCard && pilotCard.classList.contains("is-active") &&
                    pilotSwitch && pilotSwitch.classList.contains("active") && pilotSwitch.getAttribute("aria-pressed") === "true" &&
                    stoppedBanner && getComputedStyle(stoppedBanner).display === "none" &&
                    qrToggleBtn && qrToggleBtn.getAttribute("aria-expanded") === "true" &&
                    qrCard && qrCard.hidden === false && getComputedStyle(qrCard).display !== "none" &&
                    toggleBtn && toggleBtn.dataset.remoteActive === "1" &&
                    /Désactiver|Disable/i.test(toggleBtn.textContent || "") &&
                    pinBtn && !pinBtn.disabled && pinBtn.textContent === "654321"
                );

                // Accordéon Code QR : repli puis réouverture au clic avec aria-expanded + triangle SVG
                if (qrToggleBtn) qrToggleBtn.click();
                const qrCollapsedOk = Boolean(
                    qrToggleBtn && qrToggleBtn.getAttribute("aria-expanded") === "false" &&
                    qrToggleBtn.querySelector("svg.remote-triangle-icon") &&
                    qrCard && qrCard.hidden === true && getComputedStyle(qrCard).display === "none"
                );
                if (qrToggleBtn) qrToggleBtn.click();
                const qrAccordionOk = Boolean(
                    qrCollapsedOk &&
                    qrToggleBtn && qrToggleBtn.getAttribute("aria-expanded") === "true" &&
                    qrCard && qrCard.hidden === false && getComputedStyle(qrCard).display !== "none"
                );

                // Clic sur le code PIN -> feedback visuel .is-copied
                if (pinBtn) pinBtn.click();
                await new Promise((r) => setTimeout(r, 30));
                const pinCopyFeedbackOk = Boolean(pinBtn && pinBtn.classList.contains("is-copied"));

                // Fermer avec Échap pour tester les états du témoin sur la poignée
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const closedByEscOk = Boolean(drawer && !drawer.classList.contains("open") && !document.body.classList.contains("remote-drawer-open"));

                // 2) État PRÊT (ON, 0 client) -> témoin .is-ready ; puis CONNECTÉS (2) -> .is-connected + compteur "2" + pill en-tête ; puis DEMANDE -> .has-pending
                if (rb) rb.setConnectedClients(0);
                const readyZeroClientsOk = Boolean(
                    trigger && handle && dotEl && countEl &&
                    !trigger.hasAttribute("hidden") &&
                    handle.disabled === false &&
                    dotEl.classList.contains("is-ready") &&
                    countEl.hasAttribute("hidden")
                );

                if (rb) rb.setConnectedClients(2);
                const connectedStateOk = Boolean(
                    dotEl && countEl && headerBadge &&
                    dotEl.classList.contains("is-connected") &&
                    !countEl.hasAttribute("hidden") &&
                    countEl.textContent === "2" &&
                    headerBadge.classList.contains("is-connected") &&
                    /2\s+connect/i.test(headerBadge.textContent || "")
                );

                if (typeof window.upsertRemotePendingRequestUI === "function") {
                    window.upsertRemotePendingRequestUI({ request_id: "req_test_dot", kind: "play_now", title: "Test Song", guest_name: "Lucas" });
                }
                const pendingSectionEl = document.getElementById("remote-drawer-pending-section");
                const pendingDotOk = Boolean(
                    dotEl && dotEl.classList.contains("has-pending") &&
                    pendingSectionEl && getComputedStyle(pendingSectionEl).display !== "none"
                );
                if (typeof window.removeRemotePendingRequestUI === "function") {
                    window.removeRemotePendingRequestUI("req_test_dot");
                }

                const hRect = handle ? handle.getBoundingClientRect() : null;
                const appContainer = document.querySelector(".app-container");
                const appRect = appContainer ? appContainer.getBoundingClientRect() : null;
                const leftGutterOk = Boolean(
                    hRect && hRect.width > 0 && hRect.width <= 25 && hRect.left <= 2 &&
                    (!appRect || hRect.right <= appRect.left + 1)
                );

                // 3) Blocage sous modale active
                const tempModal = document.createElement("div");
                tempModal.className = "modal-backdrop active";
                tempModal.style.display = "none";
                document.body.appendChild(tempModal);
                let modalBlocksOk = false;
                try {
                    const peWithModal = trigger ? getComputedStyle(trigger).pointerEvents : "";
                    if (handle) handle.click();
                    modalBlocksOk = Boolean(peWithModal === "none" && window.RemoteDrawer && !window.RemoteDrawer.isOpen());
                } finally {
                    tempModal.remove();
                }

                // 4) Accordéons sections, accordéon par carte invité (avec préservation d'état), toggles switches & stepper − / +
                if (handle) handle.click();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                await new Promise((r) => setTimeout(r, 35));

                // 4.a) Accordéon par carte invité : replié par défaut -> déplié au clic -> préservé après rafraîchissement
                let guestAccBtn = document.querySelector('#remote-drawer-guests-list .remote-guest-accordion-toggle[data-session-id="sess_drawer_1"]');
                let guestAccBody = document.querySelector('#remote-drawer-guests-list .remote-drawer-guest-accordion[data-session-id="sess_drawer_1"] .remote-guest-accordion-body');
                const guestSummaryEl = document.querySelector('#remote-drawer-guests-list .remote-guest-perms-summary[data-session-id="sess_drawer_1"]');
                const guestCollapsedByDefaultOk = Boolean(
                    guestAccBtn && guestAccBody && guestSummaryEl &&
                    guestAccBtn.querySelector("svg.remote-triangle-icon") &&
                    guestAccBtn.getAttribute("aria-expanded") === "false" &&
                    guestAccBody.hidden === true &&
                    getComputedStyle(guestAccBody).display === "none" &&
                    /6\/9/.test(guestSummaryEl.textContent || "")
                );

                if (guestAccBtn) guestAccBtn.click();
                const permsGrid = document.querySelector("#remote-drawer-guests-list .remote-guest-perms-grid");
                const chipsInDrawer = Array.from(document.querySelectorAll('#remote-drawer-guests-list .remote-perm-chip[data-session-id="sess_drawer_1"]'));
                const guestExpandedOnClickOk = Boolean(
                    guestAccBtn && guestAccBody &&
                    guestAccBtn.getAttribute("aria-expanded") === "true" &&
                    guestAccBody.hidden === false &&
                    permsGrid && getComputedStyle(permsGrid).display === "grid" &&
                    chipsInDrawer.length === 9 &&
                    chipsInDrawer.every((c) => c.querySelectorAll("svg").length === 0)
                );

                // Simuler un rafraîchissement live WebSocket / statut -> la fiche invité ouverte ne doit PAS se refermer
                window.renderRemoteJukeboxUI(buildMockStatus());
                guestAccBtn = document.querySelector('#remote-drawer-guests-list .remote-guest-accordion-toggle[data-session-id="sess_drawer_1"]');
                guestAccBody = document.querySelector('#remote-drawer-guests-list .remote-drawer-guest-accordion[data-session-id="sess_drawer_1"] .remote-guest-accordion-body');
                const guestPreservedAfterRefreshOk = Boolean(
                    guestAccBtn && guestAccBody &&
                    guestAccBtn.getAttribute("aria-expanded") === "true" &&
                    guestAccBody.hidden === false
                );
                const guestAccordionOk = Boolean(guestCollapsedByDefaultOk && guestExpandedOnClickOk && guestPreservedAfterRefreshOk);

                // 4.b) Accordéons des 3 sections plates (connected, settings, activity) + libération flex sur activity replié
                const actSection = document.getElementById("remote-drawer-section-activity");
                const sectionChecks = ["connected", "settings", "activity"].every((secId) => {
                    const secToggle = document.querySelector(`.remote-section-toggle[data-drawer-section="${secId}"]`);
                    const secBody = document.getElementById(`remote-drawer-body-${secId}`);
                    if (!secToggle || !secBody || !secToggle.querySelector("svg.remote-triangle-icon")) return false;
                    if (secToggle.getAttribute("aria-expanded") !== "true" || secBody.hidden !== false) return false;
                    secToggle.click();
                    const closedOk = secToggle.getAttribute("aria-expanded") === "false" &&
                        secBody.hidden === true &&
                        getComputedStyle(secBody).display === "none" &&
                        (secId !== "activity" || (actSection && actSection.classList.contains("is-collapsed") && getComputedStyle(actSection).flexGrow === "0"));
                    secToggle.click();
                    const reopenedOk = secToggle.getAttribute("aria-expanded") === "true" &&
                        secBody.hidden === false &&
                        (secId !== "activity" || (actSection && !actSection.classList.contains("is-collapsed") && getComputedStyle(actSection).flexGrow === "1"));
                    return closedOk && reopenedOk;
                });

                // 4.c) Toggle switches CSS & Stepper − / + sans flèches natives
                const drawerStepperInc = document.querySelector('.remote-stepper-btn[data-stepper-target="drawer-remote-max-queue"][data-stepper-delta="1"]');
                const drawerStepperDec = document.querySelector('.remote-stepper-btn[data-stepper-target="drawer-remote-max-queue"][data-stepper-delta="-1"]');
                const settingsSteppers = document.querySelectorAll('.remote-stepper-btn[data-stepper-target="cfg-remote-max-queue"]');
                const drawerMaxInp = document.getElementById("drawer-remote-max-queue");
                const cfgMaxInp = document.getElementById("cfg-remote-max-queue");
                if (drawerMaxInp) drawerMaxInp.value = "3";
                if (cfgMaxInp) cfgMaxInp.value = "3";
                if (drawerStepperInc) drawerStepperInc.click();
                await new Promise((r) => setTimeout(r, 30));
                const afterIncOk = Boolean(drawerMaxInp && cfgMaxInp && drawerMaxInp.value === "4" && cfgMaxInp.value === "4" && lastSavedMaxQueue === 4);
                if (drawerStepperDec) drawerStepperDec.click();
                await new Promise((r) => setTimeout(r, 30));
                const stepperOk = Boolean(
                    afterIncOk &&
                    settingsSteppers.length === 2 &&
                    drawerMaxInp && cfgMaxInp &&
                    drawerMaxInp.value === "3" && cfgMaxInp.value === "3" &&
                    getComputedStyle(drawerMaxInp).appearance === "textfield"
                );

                const jbToggleLabel = document.getElementById("drawer-remote-jukebox-only")
                    ? document.getElementById("drawer-remote-jukebox-only").closest("label.toggle-switch")
                    : null;
                const notifToggleLabel = document.getElementById("drawer-remote-activity-notifs")
                    ? document.getElementById("drawer-remote-activity-notifs").closest("label.toggle-switch")
                    : null;
                const jbApplyBtn = document.getElementById("btn-drawer-jukebox-apply-all");
                const discGuestsBtn = document.getElementById("btn-drawer-disconnect-guests");
                const uiPolishOk = Boolean(
                    jbToggleLabel && jbToggleLabel.querySelector(".toggle-switch-slider") &&
                    notifToggleLabel && notifToggleLabel.querySelector(".toggle-switch-slider") &&
                    jbApplyBtn && Math.abs(jbToggleLabel.getBoundingClientRect().top - jbApplyBtn.getBoundingClientRect().top) < 16 &&
                    footerEl && discGuestsBtn && footerEl.contains(discGuestsBtn) && getComputedStyle(discGuestsBtn).display !== "none" &&
                    actSection && getComputedStyle(actSection).flexGrow === "1"
                );

                window.RemoteDrawer.close();

                // 5) Forçage souris bord gauche en plein écran uniquement + fermeture auto éphémère (#remote-drawer)
                const fed = window.FullscreenEdgeDrawers;
                const prevAppFs = Boolean(window.isAppFullscreen);
                const prevElecFs = fed ? Boolean(fed._electronFs) : false;
                const origHoldMs = fed ? fed.EDGE_HOLD_MS : 150;
                const origGraceMs = fed ? fed.EXIT_GRACE_MS : 250;
                const hadStartupGuideBefore = Boolean(document.querySelector("#startup-guide-modal-backdrop.active"));
                let edgeFullscreenRemoteOk = false;
                let edgeDiag = {};
                try {
                    if (fed) {
                        fed.EDGE_HOLD_MS = 18;
                        fed.EXIT_GRACE_MS = 24;
                    }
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

                    // 5.a) Hors plein écran : bord gauche inactif
                    if (fed) {
                        fed._electronFs = false;
                        window.isAppFullscreen = false;
                        fed.syncFullscreen(false);
                    }
                    fireMove(1, midY, 0);
                    await new Promise((r) => setTimeout(r, 32));
                    const offOutsideFsOk = !window.RemoteDrawer.isOpen();
                    fireMove(Math.round(w * 0.5), midY, 0);

                    // 5.b) En plein écran : maintien bord gauche ouvre #remote-drawer en mode éphémère (openedByEdge === true)
                    window.isAppFullscreen = true;
                    if (fed) fed.syncFullscreen(true);
                    fireMove(1, midY, 0);
                    await new Promise((r) => setTimeout(r, 32));
                    const openedLeftEdgeOk = Boolean(
                        window.RemoteDrawer.isOpen() === true &&
                        window.RemoteDrawer.openedByEdge === true
                    );

                    // 5.c) Clic sur un accordéon à l'intérieur du tiroir -> reste éphémère (jamais épinglé)
                    const settingsSecBtn = document.querySelector('.remote-section-toggle[data-drawer-section="settings"]');
                    if (settingsSecBtn) {
                        settingsSecBtn.click();
                        settingsSecBtn.click();
                    }
                    const notPinnedAfterInnerClickOk = window.RemoteDrawer.openedByEdge === true;

                    // Bord extérieur gauche (clientX <= 0) -> ne ferme pas
                    fireMove(0, midY, 0);
                    await new Promise((r) => setTimeout(r, 38));
                    const outerEdgeSafeOk = window.RemoteDrawer.isOpen() === true;

                    // Sortie au-delà de +60px suivie d'un retour rapide avant la fin de la grâce -> fermeture annulée
                    const rWidth = Math.max(drawer ? drawer.offsetWidth : 440, 300);
                    const farRightX = Math.min(w - 8, rWidth + 110);
                    fireMove(farRightX, midY, 0);
                    await new Promise((r) => setTimeout(r, 8));
                    fireMove(120, midY, 0);
                    await new Promise((r) => setTimeout(r, 32));
                    const graceReturnCancelledOk = window.RemoteDrawer.isOpen() === true;

                    // Sortie franche au-delà de +60px -> fermeture auto
                    fireMove(farRightX, midY, 0);
                    await new Promise((r) => setTimeout(r, 42));
                    const autoClosedLeftOk = Boolean(
                        window.RemoteDrawer.isOpen() === false &&
                        window.RemoteDrawer.openedByEdge === false
                    );

                    // 5.d) Ouverture manuelle au clic sur #remote-edge-handle -> ne se referme jamais seule + sortie plein écran coupe le timer de bord
                    if (handle) handle.click();
                    const manualNotEdgeOk = Boolean(
                        window.RemoteDrawer.isOpen() === true &&
                        window.RemoteDrawer.openedByEdge === false
                    );
                    fireMove(farRightX, midY, 0);
                    await new Promise((r) => setTimeout(r, 42));
                    const manualKeptOpenOk = Boolean(manualNotEdgeOk && window.RemoteDrawer.isOpen() === true);
                    window.RemoteDrawer.close();

                    // Début de poussée au bord gauche puis sortie immédiate du plein écran -> timer coupé
                    fireMove(1, midY, 0);
                    await new Promise((r) => setTimeout(r, 7));
                    if (fed) {
                        fed._electronFs = false;
                        window.isAppFullscreen = false;
                        fed.syncFullscreen(false);
                    }
                    await new Promise((r) => setTimeout(r, 28));
                    const exitFsCancelsTimerOk = window.RemoteDrawer.isOpen() === false;

                    edgeDiag = {
                        offOutsideFsOk, openedLeftEdgeOk, notPinnedAfterInnerClickOk,
                        outerEdgeSafeOk, graceReturnCancelledOk, autoClosedLeftOk,
                        manualKeptOpenOk, exitFsCancelsTimerOk
                    };
                    edgeFullscreenRemoteOk = Boolean(
                        offOutsideFsOk && openedLeftEdgeOk && notPinnedAfterInnerClickOk &&
                        outerEdgeSafeOk && graceReturnCancelledOk && autoClosedLeftOk &&
                        manualKeptOpenOk && exitFsCancelsTimerOk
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

                assert(
                    "Télécommande LAN v8.1.0 — Tiroir #remote-drawer harmonisé (#queue-drawer), carte pilote, accordéons, toggles, pied fixe & forçage bord plein écran",
                    visibleWhenOff && drawerWhenOffOk && activatedFromDrawerOk && qrAccordionOk && pinCopyFeedbackOk && closedByEscOk &&
                        readyZeroClientsOk && connectedStateOk && pendingDotOk && leftGutterOk && modalBlocksOk &&
                        guestAccordionOk && sectionChecks && stepperOk && uiPolishOk && edgeFullscreenRemoteOk,
                    JSON.stringify({
                        visibleWhenOff, drawerWhenOffOk, activatedFromDrawerOk, qrAccordionOk, pinCopyFeedbackOk, closedByEscOk,
                        readyZeroClientsOk, connectedStateOk, pendingDotOk, leftGutterOk, modalBlocksOk,
                        guestAccordionOk, guestCollapsedByDefaultOk, guestExpandedOnClickOk, guestPreservedAfterRefreshOk,
                        sectionChecks, stepperOk, uiPolishOk, edgeFullscreenRemoteOk, edgeDiag
                    })
                );
            } finally {
                try { localStorage.removeItem("soundstash_remote_drawer_sections_v1"); } catch (_) {}
                if (trigger) trigger.style.transition = prevTriggerTransition;
                savedActiveModals.forEach((el) => el.classList.add("active"));
                savedBodyClasses.forEach((c) => document.body.classList.add(c));
                window.fetch = origFetch4319;
                if (typeof window.renderRemotePendingRequestsUI === "function") {
                    window.renderRemotePendingRequestsUI([]);
                }
                if (typeof window.renderRemoteJukeboxUI === "function") {
                    window.renderRemoteJukeboxUI({ remote_guest_jukebox_only: false, remote_guest_max_queue: 3, guests: [] });
                }
                if (window.RemoteDrawer && typeof window.RemoteDrawer.close === "function" && window.RemoteDrawer.isOpen()) {
                    window.RemoteDrawer.close();
                }
                if (rb) {
                    rb.setEnabled(prevEnabled);
                    rb.setConnectedClients(prevClients);
                }
            }

            // 43.20 Lot 1 (A1 & A8) : Synchro temps réel PartyLock à l'arrêt/pause + verrou anti-double-clic RemoteRequestBanner
            const apLot1 = window.AudioPlayer;
            const origFetchLot1 = window.fetch;
            const prevRbEnabledLot1 = rb.enabled;
            const prevPartyLot1 = Boolean(window.isPartyLockActive);
            const prevPlayingLot1 = Boolean(apLot1 && apLot1.isPlaying);
            const pinKeyLot1 = (window.PartyLock && window.PartyLock.PIN_STORAGE_KEY) || "soundstash_party_pin_hash";
            const prevPinValLot1 = localStorage.getItem(pinKeyLot1);
            try {
                // 1) PartyLock.lock() / unlock(false) avec lecteur en pause -> 2 snapshots immédiats (partyLocked: true puis false)
                if (!window.PartyLock.hasPin()) {
                    localStorage.setItem(pinKeyLot1, "1234");
                }
                const postedStates = [];
                window.fetch = async (url, opts) => {
                    const u = String(url || "");
                    if (u.includes("/api/remote/state") && opts && opts.body) {
                        try { postedStates.push(JSON.parse(opts.body)); } catch (_) {}
                        return { ok: true, status: 200, json: async () => ({ ok: true }) };
                    }
                    return origFetchLot1(url, opts);
                };
                if (apLot1) apLot1.isPlaying = false;
                rb.setEnabled(true);
                postedStates.length = 0;

                window.PartyLock.lock();
                await new Promise((r) => setTimeout(r, 20));
                window.PartyLock.unlock(false);
                await new Promise((r) => setTimeout(r, 20));

                const hasTrueSnap = postedStates.some((s) => s && s.partyLocked === true);
                const hasFalseSnap = postedStates.some((s) => s && s.partyLocked === false);
                const firstTrueIdx = postedStates.findIndex((s) => s && s.partyLocked === true);
                const lastFalseIdx = postedStates.map((s) => Boolean(s && s.partyLocked)).lastIndexOf(false);

                assert(
                    "Lot 1 (A1) — PartyLock.lock()/unlock() en pause pousse immédiatement partyLocked: true puis false",
                    hasTrueSnap && hasFalseSnap && firstTrueIdx >= 0 && lastFalseIdx > firstTrueIdx,
                    JSON.stringify({ count: postedStates.length, states: postedStates.map((s) => s.partyLocked) })
                );

                // 2) Verrou anti-double-clic sur RemoteRequestBanner.resolveActive + résilience sur rejet réseau
                const rrb = window.RemoteRequestBanner;
                let resolveCalls = 0;
                window.fetch = async (url, opts) => {
                    const u = String(url || "");
                    if (u.includes("/api/remote/requests/") && u.endsWith("/resolve")) {
                        resolveCalls += 1;
                        await new Promise((r) => setTimeout(r, 30));
                        return { ok: true, status: 200, json: async () => ({ ok: true }) };
                    }
                    return origFetchLot1(url, opts);
                };
                rrb.showRequest({
                    request_id: "lot1-dedup-req",
                    kind: "play_now",
                    title: "Dedup Track",
                    artist: "Artist",
                    guest_name: "Alice",
                    expires_at: Date.now() / 1000 + 600
                });
                await Promise.all([
                    rrb.resolveActive("accept"),
                    rrb.resolveActive("accept")
                ]);
                const dedupOk = resolveCalls === 1 && !rrb._active;

                // Cas rejet réseau : la bannière reste affichée et les boutons sont réactivés
                window.fetch = async (url, opts) => {
                    const u = String(url || "");
                    if (u.includes("/api/remote/requests/") && u.endsWith("/resolve")) {
                        return Promise.reject(new Error("Network down"));
                    }
                    return origFetchLot1(url, opts);
                };
                rrb.showRequest({
                    request_id: "lot1-neterr-req",
                    kind: "play_now",
                    title: "NetErr Track",
                    artist: "Artist",
                    guest_name: "Bob",
                    expires_at: Date.now() / 1000 + 600
                });
                await rrb.resolveActive("accept");
                const btnAcc = document.getElementById("remote-req-accept");
                const btnQ = document.getElementById("remote-req-queue");
                const btnDec = document.getElementById("remote-req-decline");
                const netErrKeptOk = Boolean(
                    rrb._active &&
                    rrb._active.request_id === "lot1-neterr-req" &&
                    (!btnAcc || !btnAcc.disabled) &&
                    (!btnQ || !btnQ.disabled) &&
                    (!btnDec || !btnDec.disabled)
                );
                rrb.dismissRequest("lot1-neterr-req");

                assert(
                    "Lot 1 (A8) — RemoteRequestBanner.resolveActive déduplique les doubles clics et préserve la bannière sur erreur réseau",
                    dedupOk && netErrKeptOk,
                    JSON.stringify({ resolveCalls, dedupOk, netErrKeptOk })
                );
            } finally {
                window.fetch = origFetchLot1;
                if (apLot1) apLot1.isPlaying = prevPlayingLot1;
                if (prevPartyLot1 && !window.isPartyLockActive) {
                    window.PartyLock.lock();
                } else if (!prevPartyLot1 && window.isPartyLockActive) {
                    window.PartyLock.unlock(false);
                }
                if (prevPinValLot1 === null) {
                    localStorage.removeItem(pinKeyLot1);
                } else {
                    localStorage.setItem(pinKeyLot1, prevPinValLot1);
                }
                rb.setEnabled(prevRbEnabledLot1);
            }
        }
