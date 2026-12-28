// =========================================================
// SoundStash - Module Player / Raccourcis Clavier & Optimisation GPU
// Contrôles rapides au bureau, molette du volume et suspension des animations
// =========================================================

// =========================================================
// Raccourcis Clavier Rapides & Réglage Volume à la Molette
// =========================================================
function setupPlayerShortcutsAndWheel() {
    function isTypingInField(el) {
        if (!el) return false;
        const tag = el.tagName ? el.tagName.toUpperCase() : "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        if (el.isContentEditable) return true;
        return false;
    }

    function getActiveVideoElement() {
        const vPlayer = document.getElementById("video-modal-player");
        const vBackdrop = document.getElementById("video-modal-backdrop");
        const hasVid = Boolean(
            vPlayer &&
            (vPlayer.src || vPlayer.srcObject) &&
            (window.currentModalVideoItem || (vBackdrop && vBackdrop.classList.contains("active")) || window.isVideoPlayingInBackground)
        );
        return hasVid ? vPlayer : null;
    }

    function syncVideoVolumeUI(vPlayer) {
        if (!vPlayer) return;
        const isSilent = Boolean(vPlayer.muted || vPlayer.volume === 0);
        const ambOn = document.getElementById("ambient-icon-vol-on");
        const ambOff = document.getElementById("ambient-icon-vol-off");
        const ambSlider = document.getElementById("ambient-volume-slider");
        if (ambOn) ambOn.style.display = isSilent ? "none" : "block";
        if (ambOff) ambOff.style.display = isSilent ? "block" : "none";
        if (ambSlider) ambSlider.value = isSilent ? 0 : vPlayer.volume;
    }

    // 1. Raccourcis Clavier Universels au Bureau
    window.addEventListener("keydown", (e) => {
        // Laisser passer si on tape dans un champ de formulaire ou recherche
        if (isTypingInField(e.target)) return;

        // Ne pas intercepter les raccourcis système Windows / navigateur (sauf Shift)
        if (e.ctrlKey || e.metaKey || e.altKey) return;

        // Touche Backspace (Retour arrière) : Revenir du lecteur vers l'onglet de contenu précédent
        if (e.key === "Backspace") {
            if (typeof triggerBackNavigation === "function" && triggerBackNavigation()) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
        }

        // Maj + W : Ouvrir / Replier le tiroir escamotable de l'Atelier
        if (e.shiftKey && (e.key === "W" || e.key === "w")) {
            e.preventDefault();
            e.stopPropagation();
            if (typeof toggleWorkshopDrawer === "function") {
                toggleWorkshopDrawer();
            }
            return;
        }

        // Touche Espace : Lecture / Pause universelle (Audio ou Vidéo)
        if (e.code === "Space" || e.key === " ") {
            if (typeof isCustomModalOpen === "function" && isCustomModalOpen()) return;
            const activeModal = document.querySelector(".modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active");
            if (activeModal && activeModal.id !== "video-modal-backdrop") return;

            e.preventDefault();
            const vPlayer = document.getElementById("video-modal-player");
            if (vPlayer && vPlayer.src && (!vPlayer.paused || document.getElementById("video-modal-backdrop")?.classList.contains("active") || window.isVideoPlayingInBackground)) {
                if (vPlayer.paused) {
                    if (window.AudioFader) AudioFader.fadeIn(vPlayer, vPlayer.dataset.normalVolume ? parseFloat(vPlayer.dataset.normalVolume) : 1, 500);
                    vPlayer.play().catch(err => console.warn(err));
                } else {
                    if (window.AudioFader && window.AudioFader.enabled) {
                        const targetVol = vPlayer.dataset.normalVolume ? parseFloat(vPlayer.dataset.normalVolume) : (vPlayer.volume || 1);
                        AudioFader.fadeOut(vPlayer, 400).then((completed) => {
                            if (completed === false) return;
                            vPlayer.pause();
                            vPlayer.volume = targetVol;
                        });
                    } else {
                        vPlayer.pause();
                    }
                }
                return;
            }

            if (window.AudioPlayer) {
                window.AudioPlayer.togglePlayPause();
            }
            return;
        }

        // Flèche Gauche : Reculer de 5s (ou Piste précédente si Shift)
        if (e.key === "ArrowLeft") {
            e.preventDefault();
            if (e.shiftKey) {
                if (window.AudioPlayer) window.AudioPlayer.playPrev();
            } else {
                const vPlayer = getActiveVideoElement();
                if (vPlayer && Number.isFinite(vPlayer.duration) && vPlayer.duration > 0) {
                    vPlayer.currentTime = Math.max(0, (vPlayer.currentTime || 0) - 5);
                } else if (window.AudioPlayer) {
                    window.AudioPlayer.seekRelative(-5);
                }
            }
            return;
        }

        // Flèche Droite : Avancer de 5s (ou Piste suivante si Shift)
        if (e.key === "ArrowRight") {
            e.preventDefault();
            if (e.shiftKey) {
                if (window.AudioPlayer) window.AudioPlayer.playNext();
            } else {
                const vPlayer = getActiveVideoElement();
                if (vPlayer && Number.isFinite(vPlayer.duration) && vPlayer.duration > 0) {
                    vPlayer.currentTime = Math.min(vPlayer.duration, (vPlayer.currentTime || 0) + 5);
                } else if (window.AudioPlayer) {
                    window.AudioPlayer.seekRelative(5);
                }
            }
            return;
        }

        // Flèche Haut : Volume +5%
        if (e.key === "ArrowUp") {
            e.preventDefault();
            const vPlayer = getActiveVideoElement();
            if (window.AudioPlayer) {
                const baseVol = vPlayer ? (vPlayer.muted ? 0 : vPlayer.volume) : (window.AudioPlayer.isMuted ? 0 : window.AudioPlayer.volume);
                const newVol = Math.min(1, parseFloat((baseVol + 0.05).toFixed(2)));
                if (window.AudioPlayer.isMuted && newVol > 0) window.AudioPlayer.isMuted = false;
                if (vPlayer) {
                    if (vPlayer.muted && newVol > 0) vPlayer.muted = false;
                    vPlayer.volume = newVol;
                    vPlayer.dataset.normalVolume = String(newVol);
                }
                window.AudioPlayer.setVolume(newVol);
            }
            return;
        }

        // Flèche Bas : Volume -5%
        if (e.key === "ArrowDown") {
            e.preventDefault();
            const vPlayer = getActiveVideoElement();
            if (window.AudioPlayer) {
                const baseVol = vPlayer ? (vPlayer.muted ? 0 : vPlayer.volume) : (window.AudioPlayer.isMuted ? 0 : window.AudioPlayer.volume);
                const newVol = Math.max(0, parseFloat((baseVol - 0.05).toFixed(2)));
                if (vPlayer) {
                    vPlayer.volume = newVol;
                    vPlayer.dataset.normalVolume = String(newVol);
                }
                window.AudioPlayer.setVolume(newVol);
            }
            return;
        }

        // Touche M : Couper / Rétablir le son (Mute)
        if (!e.shiftKey && (e.key === "m" || e.key === "M")) {
            e.preventDefault();
            const vPlayer = getActiveVideoElement();
            if (vPlayer) {
                vPlayer.muted = !vPlayer.muted;
                syncVideoVolumeUI(vPlayer);
            } else if (window.AudioPlayer) {
                window.AudioPlayer.toggleMute();
            }
            return;
        }

        // Touche N : Accès instantané à « En cours d'écoute » ou réouverture de la vidéo
        if (!e.shiftKey && (e.key === "n" || e.key === "N")) {
            e.preventDefault();
            if (document.activeElement && typeof document.activeElement.blur === "function" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
                document.activeElement.blur();
            }
            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) {
                window.AmbientVisualizer.exit();
            }
            if (typeof window.goToNowPlaying === "function") {
                window.goToNowPlaying();
            }
            return;
        }

        // Touche V : Alterner l'affichage de la vidéo (Mode standard et Mode ambiance)
        if (!e.shiftKey && (e.key === "v" || e.key === "V")) {
            e.preventDefault();
            if (typeof window.toggleVideoDisplay === "function") {
                window.toggleVideoDisplay();
            }
            return;
        }

        // Touche T (seule) : Activer / Quitter le Mode Ambiance
        if (!e.shiftKey && (e.key === "t" || e.key === "T")) {
            e.preventDefault();
            if (typeof closeWorkshopDrawer === "function") {
                closeWorkshopDrawer();
            }
            if (window.AmbientVisualizer) {
                if (window.AmbientVisualizer.isActive) {
                    window.AmbientVisualizer.exit();
                } else {
                    window.AmbientVisualizer.enter();
                }
            }
            return;
        }

        // Maj + T : Changer d'univers de thème d'ambiance
        if (e.shiftKey && (e.key === "t" || e.key === "T")) {
            e.preventDefault();
            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) {
                if (window.AmbientThemeManager) {
                    window.AmbientThemeManager.nextTheme();
                }
                if (typeof window.AmbientVisualizer.handleUserActivity === "function") {
                    window.AmbientVisualizer.handleUserActivity();
                }
            } else if (window.AmbientThemeManager) {
                window.AmbientThemeManager.nextTheme();
                if (typeof showToast === "function") {
                    const curT = window.AmbientThemeManager.getCurrentTheme ? window.AmbientThemeManager.getCurrentTheme() : null;
                    const name = curT ? curT.name : "Suivant";
                    showToast(`Thème d'ambiance sélectionné : ${name}`, "info");
                }
            }
            return;
        }

        // Maj + D : Basculer entre thème Sombre et Clair
        if (e.shiftKey && (e.key === "d" || e.key === "D")) {
            e.preventDefault();
            if (typeof window.toggleAppTheme === "function") {
                window.toggleAppTheme(true);
            }
            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && typeof window.AmbientVisualizer.handleUserActivity === "function") {
                window.AmbientVisualizer.handleUserActivity();
            }
            return;
        }

        // Touche E : Ouvrir / Fermer l'Égaliseur 10 Bandes DSP
        if (!e.shiftKey && (e.key === "e" || e.key === "E")) {
            e.preventDefault();
            if (window.isPartyLockActive && window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
                const msg = (window.I18n && typeof window.I18n.tk === "function")
                    ? window.I18n.tk("ambient.partyLockEqPrompt")
                    : "Entrez votre code PIN pour accéder à l'égaliseur DSP :";
                window.PartyLock.requestUnlock(msg, () => {
                    if (window.AudioPlayer && typeof window.AudioPlayer.toggleEqualizerModal === "function") {
                        window.AudioPlayer.toggleEqualizerModal();
                    }
                });
                return;
            }
            if (window.AudioPlayer && typeof window.AudioPlayer.toggleEqualizerModal === "function") {
                window.AudioPlayer.toggleEqualizerModal();
            }
            return;
        }

        // Touche L : Activer / Désactiver la bande de Paroles (mode normal ou Mode Ambiance)
        if (!e.shiftKey && (e.key === "l" || e.key === "L")) {
            if (isTypingInField(document.activeElement)) return;
            if (typeof isCustomModalOpen === "function" && isCustomModalOpen()) return;
            const openModal = document.querySelector(".modal-backdrop.active, #settings-modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active");
            if (openModal) return;
            e.preventDefault();
            if (window.LyricsViewer && typeof window.LyricsViewer.toggleForCurrentMode === "function") {
                window.LyricsViewer.toggleForCurrentMode(true);
            }
            return;
        }

        // Touche P : Activer / Désactiver le Mode Soirée (Party Lock)
        if (!e.shiftKey && (e.key === "p" || e.key === "P")) {
            e.preventDefault();
            if (window.PartyLock && typeof window.PartyLock.toggle === "function") {
                window.PartyLock.toggle();
            }
            return;
        }

        // Touche F12 : Réduire l'application (Minimiser dans la barre des tâches)
        if (e.key === "F12" || e.code === "F12") {
            e.preventDefault();
            e.stopPropagation();
            if (window.electronAPI && typeof window.electronAPI.minimize === "function") {
                window.electronAPI.minimize();
            } else if (window.electronAPI && typeof window.electronAPI.minimizeToTray === "function") {
                window.electronAPI.minimizeToTray();
            }
            return;
        }
    });

    // 2. Réglage du Volume à la Molette de la Souris (Scroll Wheel)
    const handleWheelVolume = (e) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.05 : -0.05;
        if (!window.AudioPlayer) return;
        const vPlayer = getActiveVideoElement();
        const curVol = vPlayer ? (vPlayer.muted ? 0 : vPlayer.volume) : (window.AudioPlayer.isMuted ? 0 : window.AudioPlayer.volume);
        const newVol = Math.max(0, Math.min(1, parseFloat((curVol + delta).toFixed(2))));
        if (window.AudioPlayer.isMuted && delta > 0) {
            window.AudioPlayer.isMuted = false;
        }
        if (vPlayer) {
            if (vPlayer.muted && delta > 0) vPlayer.muted = false;
            vPlayer.volume = newVol;
            vPlayer.dataset.normalVolume = String(newVol);
        }
        window.AudioPlayer.setVolume(newVol);
    };

    const mainVolRow = document.querySelector(".player-volume-row");
    if (mainVolRow) mainVolRow.addEventListener("wheel", handleWheelVolume, { passive: false });

    const miniVolSlider = document.getElementById("mini-player-volume-slider");
    if (miniVolSlider && miniVolSlider.parentElement) {
        miniVolSlider.parentElement.addEventListener("wheel", handleWheelVolume, { passive: false });
    }

    const ambientVolSlider = document.getElementById("ambient-volume-slider");
    if (ambientVolSlider && ambientVolSlider.parentElement) {
        ambientVolSlider.parentElement.addEventListener("wheel", handleWheelVolume, { passive: false });
    }

    FullscreenEdgeDrawers.init();
}

// =========================================================
// Ouverture éphémère des tiroirs par forçage souris sur les bords (Plein Écran uniquement)
// =========================================================
const FullscreenEdgeDrawers = {
    EDGE_ZONE_PX: 3,
    VERTICAL_MIN_RATIO: 0.15,
    VERTICAL_MAX_RATIO: 0.85,
    EDGE_HOLD_MS: 150,
    EXIT_MARGIN_PX: 60,
    EXIT_GRACE_MS: 250,

    _initialized: false,
    _electronFs: false,
    _pendingSide: null,
    _edgeHoldTimer: null,
    _autoCloseTimer: null,
    _autoCloseSide: null,
    _isPointerButtonDown: false,
    _activeNativeSelect: null,
    _lastClientX: null,
    _lastClientY: null,

    isFullscreen() {
        return Boolean(this._electronFs || document.fullscreenElement || window.isAppFullscreen);
    },

    syncFullscreen(isFs) {
        if (typeof isFs === "boolean" && !isFs && !document.fullscreenElement) {
            this._electronFs = false;
            window.isAppFullscreen = false;
        }
        if (!this.isFullscreen()) {
            this.clearEdgeHoldTimer();
            this.clearAutoCloseTimer();
        }
    },

    clearEdgeHoldTimer() {
        if (this._edgeHoldTimer !== null) {
            clearTimeout(this._edgeHoldTimer);
            this._edgeHoldTimer = null;
        }
        this._pendingSide = null;
    },

    clearAutoCloseTimer() {
        if (this._autoCloseTimer !== null) {
            clearTimeout(this._autoCloseTimer);
            this._autoCloseTimer = null;
        }
        this._autoCloseSide = null;
    },

    isTriggerBlocked() {
        if (window.RemoteDrawer && typeof window.RemoteDrawer.isOpen === "function" && window.RemoteDrawer.isOpen()) {
            return true;
        }
        if (window.AudioPlayer && window.AudioPlayer.isQueueDrawerOpen) {
            return true;
        }
        const b = document.body;
        if (!b) return true;
        if (
            b.classList.contains("remote-drawer-open") ||
            b.classList.contains("queue-drawer-open") ||
            b.classList.contains("settings-modal-open") ||
            b.classList.contains("workshop-drawer-open") ||
            b.classList.contains("video-playback-active")
        ) {
            return true;
        }
        if (typeof window.isCustomModalOpen === "function" && window.isCustomModalOpen()) {
            return true;
        }
        return Boolean(
            document.querySelector(
                ".modal-backdrop.active, #settings-modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active"
            )
        );
    },

    getActiveEdgeDrawer() {
        if (
            window.RemoteDrawer &&
            typeof window.RemoteDrawer.isOpen === "function" &&
            window.RemoteDrawer.isOpen() &&
            window.RemoteDrawer.openedByEdge === true
        ) {
            return {
                side: "left",
                el: document.getElementById("remote-drawer"),
                close: () => window.RemoteDrawer.close()
            };
        }
        if (
            window.AudioPlayer &&
            window.AudioPlayer.isQueueDrawerOpen &&
            window.AudioPlayer.queueDrawerOpenedByEdge === true
        ) {
            return {
                side: "right",
                el: document.getElementById("player-queue-drawer"),
                close: () => window.AudioPlayer.closeQueueDrawer()
            };
        }
        return null;
    },

    isInteractionProtected(drawerEl, buttonsMask) {
        const btnDown = typeof buttonsMask === "number" ? buttonsMask !== 0 : this._isPointerButtonDown;
        if (btnDown) return true;
        if (this._activeNativeSelect && drawerEl && drawerEl.contains(this._activeNativeSelect)) {
            return true;
        }
        return false;
    },

    isCursorOutsideMargin(side, drawerEl, clientX) {
        if (!drawerEl || !Number.isFinite(clientX)) return false;
        const w = window.innerWidth || document.documentElement.clientWidth || 0;
        const rect = drawerEl.getBoundingClientRect();
        const drawerW = Math.max(rect.width || 0, drawerEl.offsetWidth || 440);
        if (side === "left") {
            if (clientX <= 0) return false;
            const effRight = Math.max(rect.right, drawerW);
            return clientX > (effRight + this.EXIT_MARGIN_PX);
        }
        if (side === "right") {
            if (clientX >= w - 1) return false;
            const effLeft = Math.min(rect.left, w - drawerW);
            return clientX < (effLeft - this.EXIT_MARGIN_PX);
        }
        return false;
    },

    evaluateAutoClose(clientX, buttonsMask) {
        const active = this.getActiveEdgeDrawer();
        if (!active || !active.el) {
            this.clearAutoCloseTimer();
            return;
        }
        if (this.isInteractionProtected(active.el, buttonsMask)) {
            this.clearAutoCloseTimer();
            return;
        }
        if (this.isCursorOutsideMargin(active.side, active.el, clientX)) {
            if (this._autoCloseTimer === null || this._autoCloseSide !== active.side) {
                this.clearAutoCloseTimer();
                this._autoCloseSide = active.side;
                const expectedSide = active.side;
                this._autoCloseTimer = setTimeout(() => {
                    this._autoCloseTimer = null;
                    this._autoCloseSide = null;
                    const cur = this.getActiveEdgeDrawer();
                    if (!cur || cur.side !== expectedSide || !cur.el) return;
                    if (this.isInteractionProtected(cur.el)) return;
                    if (this._lastClientX !== null && !this.isCursorOutsideMargin(cur.side, cur.el, this._lastClientX)) {
                        return;
                    }
                    cur.close();
                }, this.EXIT_GRACE_MS);
            }
        } else {
            this.clearAutoCloseTimer();
        }
    },

    onDrawerOpened(_side, _openedByEdge) {
        this.clearEdgeHoldTimer();
        this.clearAutoCloseTimer();
        this._activeNativeSelect = null;
    },

    onDrawerClosed(_side) {
        this.clearAutoCloseTimer();
        this._activeNativeSelect = null;
    },

    _detectEdgeZone(clientX, clientY) {
        const w = window.innerWidth || document.documentElement.clientWidth || 0;
        const h = window.innerHeight || document.documentElement.clientHeight || 0;
        if (w <= 0 || h <= 0) return null;
        if (clientY < h * this.VERTICAL_MIN_RATIO || clientY > h * this.VERTICAL_MAX_RATIO) {
            return null;
        }
        if (clientX <= this.EDGE_ZONE_PX) return "left";
        if (clientX >= w - this.EDGE_ZONE_PX) return "right";
        return null;
    },

    _handleMouseMove(e) {
        const x = e.clientX;
        const y = e.clientY;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        this._lastClientX = x;
        this._lastClientY = y;
        const buttons = typeof e.buttons === "number" ? e.buttons : (this._isPointerButtonDown ? 1 : 0);
        this._isPointerButtonDown = buttons !== 0;

        // 1. Si un tiroir ouvert par le bord est actif : gérer sa fermeture auto à la sortie (+60 px)
        const activeEdgeDrawer = this.getActiveEdgeDrawer();
        if (activeEdgeDrawer) {
            this.clearEdgeHoldTimer();
            this.evaluateAutoClose(x, buttons);
            return;
        }

        this.clearAutoCloseTimer();

        // 2. Déclenchement par forçage au bord : strictement réservé au plein écran, sans bouton enfoncé ni overlay bloquant
        if (!this.isFullscreen() || buttons !== 0 || this.isTriggerBlocked()) {
            this.clearEdgeHoldTimer();
            return;
        }

        const side = this._detectEdgeZone(x, y);
        if (!side) {
            this.clearEdgeHoldTimer();
            return;
        }

        if (this._pendingSide !== side || this._edgeHoldTimer === null) {
            this.clearEdgeHoldTimer();
            this._pendingSide = side;
            this._edgeHoldTimer = setTimeout(() => {
                const targetSide = this._pendingSide;
                this._edgeHoldTimer = null;
                this._pendingSide = null;
                if (!targetSide || !this.isFullscreen() || this._isPointerButtonDown || this.isTriggerBlocked()) {
                    return;
                }
                if (this._lastClientX !== null && this._lastClientY !== null) {
                    if (this._detectEdgeZone(this._lastClientX, this._lastClientY) !== targetSide) {
                        return;
                    }
                }
                if (targetSide === "left") {
                    if (window.RemoteDrawer && typeof window.RemoteDrawer.open === "function") {
                        window.RemoteDrawer.open({ openedByEdge: true });
                    }
                } else if (targetSide === "right") {
                    if (window.AudioPlayer && typeof window.AudioPlayer.openQueueDrawer === "function") {
                        window.AudioPlayer.openQueueDrawer({ openedByEdge: true });
                    }
                }
            }, this.EDGE_HOLD_MS);
        }
    },

    init() {
        if (this._initialized) return;
        this._initialized = true;

        if (window.electronAPI && typeof window.electronAPI.isFullscreen === "function") {
            window.electronAPI.isFullscreen().then((isFs) => {
                this._electronFs = Boolean(isFs);
                this.syncFullscreen();
            }).catch(() => {});
        }
        if (window.electronAPI && typeof window.electronAPI.onFullscreenChanged === "function") {
            window.electronAPI.onFullscreenChanged((isFs) => {
                this._electronFs = Boolean(isFs);
                window.isAppFullscreen = Boolean(this._electronFs || document.fullscreenElement);
                this.syncFullscreen();
            });
        }
        document.addEventListener("fullscreenchange", () => {
            window.isAppFullscreen = Boolean(this._electronFs || document.fullscreenElement);
            this.syncFullscreen();
        });

        window.addEventListener("mousemove", (e) => this._handleMouseMove(e), { passive: true });

        window.addEventListener("mousedown", (e) => {
            this._isPointerButtonDown = true;
            if (Number.isFinite(e.clientX)) {
                this._lastClientX = e.clientX;
                this._lastClientY = e.clientY;
            }
            this.clearEdgeHoldTimer();

            const sel = e.target && e.target.closest ? e.target.closest("select") : null;
            const active = this.getActiveEdgeDrawer();
            if (sel && active && active.el && active.el.contains(sel)) {
                this._activeNativeSelect = (this._activeNativeSelect === sel) ? null : sel;
                this.clearAutoCloseTimer();
            } else if (this._activeNativeSelect) {
                this._activeNativeSelect = null;
            }
        }, true);

        window.addEventListener("mouseup", (e) => {
            this._isPointerButtonDown = false;
            if (Number.isFinite(e.clientX)) {
                this._lastClientX = e.clientX;
                this._lastClientY = e.clientY;
            }
            if (this._lastClientX !== null) {
                this.evaluateAutoClose(this._lastClientX, typeof e.buttons === "number" ? e.buttons : 0);
            }
        }, true);

        document.addEventListener("change", (e) => {
            if (this._activeNativeSelect && e.target === this._activeNativeSelect) {
                this._activeNativeSelect = null;
                if (this._lastClientX !== null) {
                    this.evaluateAutoClose(this._lastClientX, 0);
                }
            }
        }, true);

        document.addEventListener("focusout", (e) => {
            if (this._activeNativeSelect && e.target === this._activeNativeSelect) {
                this._activeNativeSelect = null;
                if (this._lastClientX !== null) {
                    this.evaluateAutoClose(this._lastClientX, 0);
                }
            }
        }, true);

        window.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && this._activeNativeSelect) {
                this._activeNativeSelect = null;
            }
        }, true);

        document.addEventListener("mouseleave", (e) => {
            this.clearEdgeHoldTimer();
            const active = this.getActiveEdgeDrawer();
            if (!active || !active.el) return;
            const x = Number.isFinite(e.clientX) ? e.clientX : this._lastClientX;
            if (x === null) return;
            this._lastClientX = x;
            const w = window.innerWidth || document.documentElement.clientWidth || 0;
            // Ne jamais fermer si la souris sort par le bord extérieur auquel le tiroir est adossé (ex. multi-écran)
            if (active.side === "left" && x <= 4) {
                this.clearAutoCloseTimer();
                return;
            }
            if (active.side === "right" && x >= w - 4) {
                this.clearAutoCloseTimer();
                return;
            }
            this.evaluateAutoClose(x, 0);
        });
    }
};
window.FullscreenEdgeDrawers = FullscreenEdgeDrawers;


// =========================================================
// PHASE 122 — Optimisation GPU : Suspension globale animations
// Page Visibility API + IPC Electron (hide/show tray)
// =========================================================
(function setupAppVisibilityOptimizer() {
    /**
     * Active/désactive le mode économie GPU :
     * - body.app-hidden  → toutes les animations CSS en pause
     * - AmbientThemeManager → RAF canvas stoppé (déjà géré en interne,
     *   mais on force la synchronisation ici pour le cas tray)
     */
    function setAppHidden(hidden) {
        if (hidden) {
            document.body.classList.add("app-hidden");
            // Sécurité : si AmbientThemeManager n'a pas déjà stoppé son RAF
            if (window.AmbientThemeManager && window.AmbientThemeManager.animationId) {
                cancelAnimationFrame(window.AmbientThemeManager.animationId);
                window.AmbientThemeManager.animationId = null;
            }
        } else {
            document.body.classList.remove("app-hidden");
            // Reprendre le RAF du canvas si nécessaire
            if (window.AmbientThemeManager && !window.AmbientThemeManager.animationId) {
                window.AmbientThemeManager.lastTime = performance.now();
                window.AmbientThemeManager.animate();
            }
        }
    }

    // 1. Page Visibility API (minimisation classique + envoi tray Chromium)
    document.addEventListener("visibilitychange", () => {
        setAppHidden(document.hidden);
    });

    // 2. IPC Electron : signal depuis main.js quand fenêtre cachée dans le tray
    //    (cas où visibilitychange ne se déclenche pas à temps)
    if (window.electronAPI && typeof window.electronAPI.onWindowHidden === "function") {
        window.electronAPI.onWindowHidden(() => setAppHidden(true));
    }
    if (window.electronAPI && typeof window.electronAPI.onWindowShown === "function") {
        window.electronAPI.onWindowShown(() => setAppHidden(false));
    }
    if (window.electronAPI && typeof window.electronAPI.onServerRecovered === "function") {
        window.electronAPI.onServerRecovered(() => {
            console.log("[Electron] Signal server-recovered reçu : reconnexion immédiate du WebSocket...");
            if (typeof setupWebSocket === "function") {
                setupWebSocket();
            }
        });
    }
})();


// Exports globaux
window.setupPlayerShortcutsAndWheel = setupPlayerShortcutsAndWheel;
