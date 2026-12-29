// =========================================================
// SoundStash - Player / Sorties Audio Windows (setSinkId)
// Énumération, catégorisation, flyout multi-périphériques & persistance
// =========================================================

Object.assign(window.AudioPlayer, {
    // =========================================================
    // SÉLECTION DE LA SORTIE SON WINDOWS (MULTI-PÉRIPHÉRIQUES)
    // =========================================================

    initAudioOutputDevices() {
        try {
            const saved = localStorage.getItem("ytm_audio_output_device");
            if (saved) {
                this.audioOutputDeviceId = saved;
            }
        } catch (_) {}

        // Appliquer dès l'initialisation au moteur audio principal
        if (this.audio && this.audioOutputDeviceId && this.audioOutputDeviceId !== "default" && typeof this.audio.setSinkId === "function") {
            this.audio.setSinkId(this.audioOutputDeviceId).catch(() => {});
        }

        // Écouteur sur le bouton de la barre inférieure (Mini-Player)
        const miniBtn = document.getElementById("mini-player-audio-output-btn");
        if (miniBtn) {
            miniBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                this.toggleAudioOutputFlyout(miniBtn);
            });
        }

        // Écouteur sur le bouton de fermeture de la popover
        const closeBtn = document.getElementById("audio-output-flyout-close-btn");
        if (closeBtn) {
            closeBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                this.closeAudioOutputFlyout();
            });
        }

        // Fermeture automatique au clic à l'extérieur
        document.addEventListener("click", (e) => {
            if (!this.isAudioOutputFlyoutOpen) return;
            const flyout = document.getElementById("audio-output-flyout");
            const miniOutBtn = document.getElementById("mini-player-audio-output-btn");
            const ambientOutBtn = document.getElementById("ambient-audio-output-btn");
            if (flyout && !flyout.contains(e.target) && (!miniOutBtn || !miniOutBtn.contains(e.target)) && (!ambientOutBtn || !ambientOutBtn.contains(e.target))) {
                this.closeAudioOutputFlyout();
            }
        });

        // Fermeture automatique avec la touche Échap
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && this.isAudioOutputFlyoutOpen) {
                e.preventDefault();
                e.stopPropagation();
                this.closeAudioOutputFlyout();
            }
        });

        // Détection à chaud du branchement / débranchement de périphériques Windows
        if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === "function") {
            navigator.mediaDevices.addEventListener("devicechange", async () => {
                console.log("[AudioPlayer] Détection d'un changement matériel de périphérique audio Windows");
                const updatedList = await this.refreshAudioOutputDevices();
                
                // Si le périphérique actif a été débranché et n'est plus dans la liste
                if (this.audioOutputDeviceId !== "default") {
                    const stillExists = updatedList.some(d => d.deviceId === this.audioOutputDeviceId);
                    if (!stillExists) {
                        console.warn("[AudioPlayer] Périphérique actif déconnecté, repli sur la sortie par défaut");
                        await this.setAudioOutputDevice("default", true);
                        if (typeof showToast === "function") {
                            showToast("Périphérique audio déconnecté, bascule automatique sur la sortie par défaut", "info");
                        }
                    }
                }

                // Si le flyout est actuellement ouvert, rafraîchir la liste affichée
                if (this.isAudioOutputFlyoutOpen) {
                    this.renderAudioOutputDeviceList();
                }
            });
        }

        // Rafraîchir la liste et initialiser les icônes
        this.refreshAudioOutputDevices();
    },

    async refreshAudioOutputDevices() {
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== "function") {
            return [];
        }
        try {
            const allDevices = await navigator.mediaDevices.enumerateDevices();
            // Filtrer uniquement les sorties audio, exclure le doublon de canal de communication
            const outputs = allDevices.filter(d => d.kind === "audiooutput" && d.deviceId !== "communications");
            this.availableAudioOutputDevices = outputs;
            this.updateAudioOutputButtonsUI();
            return outputs;
        } catch (err) {
            console.warn("[AudioPlayer] Erreur enumerateDevices:", err);
            return [];
        }
    },

    getDeviceCategory(device) {
        const lbl = (device && device.label ? device.label : "").toLowerCase();
        if (/casque|headphone|headset|earphone|airpod|bud|dongle|void|wireless.*gaming/i.test(lbl)) {
            return "headphones";
        }
        if (/nvidia|amd|intel|hdmi|displayport|screen|moniteur|tv|24g4/i.test(lbl)) {
            return "screen";
        }
        return "speaker";
    },

    getDeviceSvgIcon(category, size = 18) {
        if (category === "headphones") {
            return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor"><path d="M12 3a9 9 0 0 0-9 9v7c0 1.1.9 2 2 2h4v-8H5v-1a7 7 0 0 1 14 0v1h-4v8h4c1.1 0 2-.9 2-2v-7a9 9 0 0 0-9-9z"/></svg>`;
        }
        if (category === "screen") {
            return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor"><path d="M21 2H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h7v2H8v2h8v-2h-2v-2h7c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H3V4h18v12z"/></svg>`;
        }
        return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>`;
    },

    getCleanDeviceLabel(device) {
        let label = (device && device.label ? device.label : "").trim();
        if (!label) {
            if (device && device.deviceId === "default") return "Sortie système par défaut";
            return `Périphérique audio (${(device.deviceId || "").slice(0, 6)}...)`;
        }
        // Éliminer préfixe "Default - "
        label = label.replace(/^Default\s*-\s*/i, "");
        // Éliminer suffixe d'ID matériel genre (1b1c:0a14)
        label = label.replace(/\s*\([0-9a-fA-F]{4}:[0-9a-fA-F]{4}\)$/, "");
        return label;
    },

    renderAudioOutputDeviceList() {
        const container = document.getElementById("audio-output-device-list");
        if (!container) return;

        const devices = this.availableAudioOutputDevices || [];
        const currentActiveId = this.audioOutputDeviceId || "default";

        // Détecter le label du périphérique actuellement configuré comme défaut de Windows
        const defaultDev = devices.find(d => d.deviceId === "default");
        const defaultSubName = defaultDev ? this.getCleanDeviceLabel(defaultDev) : "Configuration audio Windows";
        const defaultCategory = defaultDev ? this.getDeviceCategory(defaultDev) : "speaker";

        let html = "";

        // 1. Option "Sortie par défaut (Windows)"
        const isDefaultActive = (currentActiveId === "default" || currentActiveId === "");
        html += `
            <div class="audio-output-item ${isDefaultActive ? 'active' : ''}" data-device-id="default">
                <div class="audio-output-item-icon">
                    ${this.getDeviceSvgIcon(defaultCategory, 18)}
                </div>
                <div class="audio-output-item-text">
                    <div class="audio-output-item-label">Par défaut (Windows)</div>
                    <div class="audio-output-item-sub">${escapeHtml(defaultSubName)}</div>
                </div>
                ${isDefaultActive ? `
                    <div class="audio-output-item-check">
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                            <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                        </svg>
                    </div>
                ` : ''}
            </div>
        `;

        // 2. Périphériques physiques réels (en excluant 'default' et 'communications')
        const physicalDevices = devices.filter(d => d.deviceId !== "default" && d.deviceId !== "communications");

        physicalDevices.forEach(dev => {
            const isActive = (currentActiveId === dev.deviceId);
            const category = this.getDeviceCategory(dev);
            const cleanLabel = this.getCleanDeviceLabel(dev);

            let subDesc = "Sortie audio";
            if (category === "headphones") subDesc = "Casque / Écouteurs";
            else if (category === "screen") subDesc = "Écran / Sortie HDMI";
            else if (category === "speaker") subDesc = "Enceintes / Haut-parleurs";

            html += `
                <div class="audio-output-item ${isActive ? 'active' : ''}" data-device-id="${escapeHtml(dev.deviceId)}">
                    <div class="audio-output-item-icon">
                        ${this.getDeviceSvgIcon(category, 18)}
                    </div>
                    <div class="audio-output-item-text">
                        <div class="audio-output-item-label" title="${escapeHtml(cleanLabel)}">${escapeHtml(cleanLabel)}</div>
                        <div class="audio-output-item-sub">${escapeHtml(subDesc)}</div>
                    </div>
                    ${isActive ? `
                        <div class="audio-output-item-check">
                            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                                <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                            </svg>
                        </div>
                    ` : ''}
                </div>
            `;
        });

        if (physicalDevices.length === 0 && !defaultDev) {
            html += `
                <div style="padding: 16px; text-align: center; color: var(--text-muted); font-size: 0.82rem;">
                    Aucun périphérique de sortie audio détecté.
                </div>
            `;
        }

        container.innerHTML = html;

        // Délégation d'événement sur les éléments de la liste
        container.querySelectorAll(".audio-output-item").forEach(item => {
            item.addEventListener("click", (e) => {
                e.stopPropagation();
                const targetId = item.getAttribute("data-device-id");
                if (targetId) {
                    this.setAudioOutputDevice(targetId, true);
                    this.closeAudioOutputFlyout();
                }
            });
        });
    },

    toggleAudioOutputFlyout(triggerBtn) {
        if (this.isAudioOutputFlyoutOpen && this.currentAudioOutputTriggerBtn === triggerBtn) {
            this.closeAudioOutputFlyout();
        } else {
            this.openAudioOutputFlyout(triggerBtn);
        }
    },

    async openAudioOutputFlyout(triggerBtn) {
        const flyout = document.getElementById("audio-output-flyout");
        if (!flyout) return;

        this.currentAudioOutputTriggerBtn = triggerBtn;
        this.isAudioOutputFlyoutOpen = true;

        if (triggerBtn) triggerBtn.classList.add("active");

        // Récupérer la liste à jour
        await this.refreshAudioOutputDevices();
        this.renderAudioOutputDeviceList();

        flyout.style.display = "flex";

        // Positionnement dynamique au-dessus du bouton déclencheur
        if (triggerBtn) {
            const rect = triggerBtn.getBoundingClientRect();
            const flyoutWidth = 360;
            const bottom = window.innerHeight - rect.top + 8;
            let left = rect.left + (rect.width / 2) - (flyoutWidth / 2);

            // Ne jamais déborder de l'écran
            if (left < 10) left = 10;
            if (left + flyoutWidth > window.innerWidth - 10) {
                left = window.innerWidth - flyoutWidth - 10;
            }

            flyout.style.bottom = `${Math.round(bottom)}px`;
            flyout.style.left = `${Math.round(left)}px`;
        }

        requestAnimationFrame(() => {
            flyout.classList.add("active");
        });
    },

    closeAudioOutputFlyout() {
        const flyout = document.getElementById("audio-output-flyout");
        if (flyout) {
            flyout.classList.remove("active");
            setTimeout(() => {
                if (!this.isAudioOutputFlyoutOpen) {
                    flyout.style.display = "none";
                }
            }, 180);
        }

        if (this.currentAudioOutputTriggerBtn) {
            this.currentAudioOutputTriggerBtn.classList.remove("active");
            this.currentAudioOutputTriggerBtn = null;
        }
        const miniBtn = document.getElementById("mini-player-audio-output-btn");
        const ambientBtn = document.getElementById("ambient-audio-output-btn");
        if (miniBtn) miniBtn.classList.remove("active");
        if (ambientBtn) ambientBtn.classList.remove("active");

        this.isAudioOutputFlyoutOpen = false;
    },

    async setAudioOutputDevice(deviceId, save = true) {
        if (!deviceId) deviceId = "default";
        this.audioOutputDeviceId = deviceId;

        if (save) {
            try {
                localStorage.setItem("ytm_audio_output_device", deviceId);
            } catch (_) {}
        }

        const targetSinkId = (deviceId === "default" ? "" : deviceId);

        // 1. Appliquer à l'élément audio principal
        if (this.audio && typeof this.audio.setSinkId === "function") {
            try {
                await this.audio.setSinkId(targetSinkId);
            } catch (err) {
                console.warn("[AudioPlayer] audio.setSinkId error:", err);
            }
        }

        // 2. Appliquer au lecteur vidéo (si présent)
        const video = document.getElementById("video-modal-player");
        if (video && typeof video.setSinkId === "function") {
            try {
                await video.setSinkId(targetSinkId);
            } catch (err) {
                console.warn("[AudioPlayer] video.setSinkId error:", err);
            }
        }

        // 3. Appliquer à l'AudioContext (si supporté par Chromium)
        if (this.eqAudioCtx && typeof this.eqAudioCtx.setSinkId === "function") {
            try {
                await this.eqAudioCtx.setSinkId(targetSinkId);
            } catch (err) {
                console.warn("[AudioPlayer] eqAudioCtx.setSinkId error:", err);
            }
        }

        // 4. Appliquer à l'AudioContext du lecteur vidéo (VideoAudioManager)
        if (window.VideoAudioManager && typeof window.VideoAudioManager.applyOutputDevice === "function") {
            try {
                await window.VideoAudioManager.applyOutputDevice(deviceId);
            } catch (err) {
                console.warn("[AudioPlayer] VideoAudioManager.applyOutputDevice error:", err);
            }
        }

        // Trouver le libellé pour le toast
        let activeLabel = "Par défaut (Windows)";
        if (deviceId !== "default") {
            const found = (this.availableAudioOutputDevices || []).find(d => d.deviceId === deviceId);
            if (found) {
                activeLabel = this.getCleanDeviceLabel(found);
            }
        }

        this.updateAudioOutputButtonsUI();

        if (typeof showToast === "function") {
            showToast(`Sortie son : ${activeLabel}`, "info");
        }
    },

    updateAudioOutputButtonsUI() {
        const miniIcon = document.getElementById("mini-player-audio-output-icon");
        const ambientIcon = document.getElementById("ambient-audio-output-icon");
        const miniBtn = document.getElementById("mini-player-audio-output-btn");
        const ambientBtn = document.getElementById("ambient-audio-output-btn");

        let activeDev = null;
        let activeCategory = "speaker";
        const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
        let label = tk ? tk("ambient.audioOutDefault") : "Sortie par défaut";

        if (this.audioOutputDeviceId && this.audioOutputDeviceId !== "default") {
            activeDev = (this.availableAudioOutputDevices || []).find(d => d.deviceId === this.audioOutputDeviceId);
            if (activeDev) {
                activeCategory = this.getDeviceCategory(activeDev);
                label = this.getCleanDeviceLabel(activeDev);
            }
        } else {
            const defDev = (this.availableAudioOutputDevices || []).find(d => d.deviceId === "default");
            if (defDev) {
                activeCategory = this.getDeviceCategory(defDev);
                const defClean = this.getCleanDeviceLabel(defDev);
                label = tk ? tk("ambient.audioOutDefaultNamed", { device: defClean }) : `Par défaut (${defClean})`;
            }
        }

        const iconSvg = this.getDeviceSvgIcon(activeCategory, 17);
        const ambientIconSvg = this.getDeviceSvgIcon(activeCategory, 18);

        if (miniIcon) miniIcon.outerHTML = iconSvg.replace('<svg ', '<svg id="mini-player-audio-output-icon" ');
        if (ambientIcon) ambientIcon.outerHTML = ambientIconSvg.replace('<svg ', '<svg id="ambient-audio-output-icon" ');

        const titleText = tk
            ? tk("ambient.audioOutButtonTitle", { device: label })
            : `Sortie son : ${label} (Cliquer pour changer)`;
        if (miniBtn) miniBtn.title = titleText;
        if (ambientBtn) ambientBtn.title = titleText;
    },
});
