
        // 38. Fiabilisation SleepTimer & PartyLock (v7.5.0)
        {
            const sleepOk = {
                audioPaused: false,
                audioVolRestored: false,
                radioStopped: false,
                videoPaused: false,
                videoVolRestored: false,
                noOrphanTimer: false,
                endOfAlbumOk: false
            };

            const origAP = window.AudioPlayer;
            const origFader = window.AudioFader;
            const origRM = window.RadioManager;
            const origFetchSleep = window.fetch;
            const origShowToastSleep = window.showToast;
            const vPlayer = document.getElementById("video-modal-player");
            const origAudioPausedDesc = origAP && origAP.audio ? Object.getOwnPropertyDescriptor(origAP.audio, "paused") : null;
            const origVideoPausedDesc = vPlayer ? Object.getOwnPropertyDescriptor(vPlayer, "paused") : null;
            const origAudioPause = origAP && origAP.audio ? origAP.audio.pause : null;
            const origVideoPause = vPlayer ? vPlayer.pause : null;
            const origAudioVol = origAP && origAP.audio ? origAP.audio.volume : 1;
            const origVideoVol = vPlayer ? vPlayer.volume : 1;
            const origIsPlaying = origAP ? origAP.isPlaying : false;
            const origIsRadio = origAP ? origAP.isRadioPlaying : false;
            const origCurRadio = origAP ? origAP.currentRadio : null;
            const origRmPlaying = origRM && origRM.state ? origRM.state.isPlaying : false;
            const origToastMessages = [];

            try {
                window.showToast = (msg) => { origToastMessages.push(String(msg || "")); };
                window.fetch = async (url, opts) => {
                    if (String(url).includes("/api/radio/stop")) {
                        sleepOk.radioStopped = true;
                        return { ok: true, json: async () => ({ status: "ok" }) };
                    }
                    return origFetchSleep(url, opts);
                };
                if (window.AudioFader) {
                    window.AudioFader = {
                        enabled: true,
                        fadeOut: async (el) => { el.volume = 0; return true; }
                    };
                }
                if (origAP && origAP.audio) {
                    origAP.audio.volume = 0.72;
                    Object.defineProperty(origAP.audio, "paused", { configurable: true, get: () => false });
                    origAP.audio.pause = () => { sleepOk.audioPaused = true; };
                    origAP.isPlaying = true;
                    origAP.isRadioPlaying = false;
                }
                if (origRM && origRM.state) {
                    origRM.state.isPlaying = true;
                }
                if (vPlayer) {
                    vPlayer.volume = 0.65;
                    vPlayer.dataset.normalVolume = "0.65";
                    Object.defineProperty(vPlayer, "paused", { configurable: true, get: () => false });
                    vPlayer.pause = () => { sleepOk.videoPaused = true; };
                }

                await window.SleepTimer.triggerSleep();
                sleepOk.audioVolRestored = origAP && origAP.audio ? Math.abs(origAP.audio.volume - 0.72) < 0.001 : false;
                sleepOk.videoVolRestored = vPlayer ? Math.abs(vPlayer.volume - 0.65) < 0.001 : true;

                window.SleepTimer.start(15);
                const hadTimer = window.SleepTimer.timerId !== null;
                window.SleepTimer.cancel();
                sleepOk.noOrphanTimer = hadTimer && window.SleepTimer.timerId === null && !window.SleepTimer.active;

                window.SleepTimer.setEndOfAlbum();
                sleepOk.endOfAlbumOk = window.SleepTimer.onAlbumEnded() === true && !window.SleepTimer.active;
                // Wait for microtasks from triggerSleep invoked by onAlbumEnded
                await new Promise(r => setTimeout(r, 20));
            } finally {
                window.AudioFader = origFader;
                window.fetch = origFetchSleep;
                window.showToast = origShowToastSleep;
                if (origAP && origAP.audio) {
                    if (origAudioPausedDesc) Object.defineProperty(origAP.audio, "paused", origAudioPausedDesc);
                    else delete origAP.audio.paused;
                    if (origAudioPause) origAP.audio.pause = origAudioPause;
                    origAP.audio.volume = origAudioVol;
                    origAP.isPlaying = origIsPlaying;
                    origAP.isRadioPlaying = origIsRadio;
                    origAP.currentRadio = origCurRadio;
                }
                if (origRM && origRM.state) origRM.state.isPlaying = origRmPlaying;
                if (vPlayer) {
                    if (origVideoPausedDesc) Object.defineProperty(vPlayer, "paused", origVideoPausedDesc);
                    else delete vPlayer.paused;
                    if (origVideoPause) vPlayer.pause = origVideoPause;
                    vPlayer.volume = origVideoVol;
                }
                window.SleepTimer.clear();
            }

            assert(
                "SleepTimer — Arrêt Audio + restauration volume après fade-out",
                sleepOk.audioPaused && sleepOk.audioVolRestored,
                JSON.stringify(sleepOk)
            );
            assert(
                "SleepTimer — Arrêt Radio Web (/api/radio/stop) + Clip vidéo + restauration volume",
                sleepOk.radioStopped && sleepOk.videoPaused && sleepOk.videoVolRestored,
                JSON.stringify(sleepOk)
            );
            assert(
                "SleepTimer — Aucun timer orphelin sur cancel() & mode Fin d'album fonctionnel",
                sleepOk.noOrphanTimer && sleepOk.endOfAlbumOk,
                JSON.stringify(sleepOk)
            );

            // PartyLock — Protection switchWorkflowTab (Sas & Éditeur / Export USB) + raccourci Maj+W / E
            const prevLockActive = window.isPartyLockActive;
            const prevPin = window.PartyLock.getPin();
            const prevLastTab = window.lastWorkflowTab;
            const unlockModal = document.getElementById("party-lock-unlock-modal");
            const prevShowToastPL = window.showToast;
            const plToasts = [];
            try {
                window.showToast = (msg) => { plToasts.push(String(msg || "")); };
                window.PartyLock.setPin("1234");
                window.PartyLock.lock();
                window.lastWorkflowTab = "tab-search";

                window.switchWorkflowTab("tab-editor");
                const editorBlocked = window.lastWorkflowTab === "tab-search" && unlockModal && unlockModal.classList.contains("active");
                window.PartyLock.closeUnlockModal();

                window.switchWorkflowTab("tab-export");
                const exportBlocked = window.lastWorkflowTab === "tab-search" && unlockModal && unlockModal.classList.contains("active");
                window.PartyLock.closeUnlockModal();

                window.dispatchEvent(new KeyboardEvent("keydown", { key: "W", shiftKey: true, bubbles: true, cancelable: true }));
                const shortcutWBlocked = !window.isWorkshopDrawerOpen && unlockModal && unlockModal.classList.contains("active");
                window.PartyLock.closeUnlockModal();

                assert(
                    "PartyLock — Bloque switchWorkflowTab(tab-editor/tab-export) et le raccourci Maj+W",
                    Boolean(editorBlocked && exportBlocked && shortcutWBlocked),
                    JSON.stringify({ editorBlocked, exportBlocked, shortcutWBlocked })
                );

                window.PartyLock.unlock(true);
                const emojiRe = /[\u{1F300}-\u{1FAFF}\u{23F3}]/u;
                const noEmojiToasts = [...origToastMessages, ...plToasts].every(m => !emojiRe.test(m));
                const modalsHtml = [
                    document.getElementById("sleep-timer-modal-backdrop")?.innerHTML || "",
                    document.getElementById("collection-delete-modal-backdrop")?.innerHTML || "",
                    document.getElementById("collection-edit-modal-backdrop")?.innerHTML || ""
                ].join(" ");
                const noEmojiModals = !emojiRe.test(modalsHtml);
                assert(
                    "SleepTimer & PartyLock — Zéro emoji texte résiduel dans les toasts et modales (SVG icons.js)",
                    noEmojiToasts && noEmojiModals,
                    JSON.stringify({ noEmojiToasts, noEmojiModals })
                );
            } finally {
                window.showToast = prevShowToastPL;
                if (prevPin) window.PartyLock.setPin(prevPin);
                else try { localStorage.removeItem(window.PartyLock.PIN_STORAGE_KEY); } catch (_) {}
                if (prevLockActive) window.PartyLock.lock();
                else window.PartyLock.unlock(false);
                window.lastWorkflowTab = prevLastTab;
                window.PartyLock.updateSettingsUI();
            }
        }
