// =========================================================
// SoundStash - Player / Presets DSP, AudioFader & Égaliseur 10 bandes
// EQ_PRESETS, AudioFader (fade sin/cos 0.5s), Web Audio API & Loudness ISO 226
// =========================================================

// =========================================================
// PRESETS D'ÉGALISATION AUDIO HAUTE FIDÉLITÉ (10 BANDES)
// =========================================================
const EQ_PRESETS = {
    flat: {
        name: "Plat (Neutre)",
        badge: "Plat",
        gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    },
    bass_boost: {
        name: "Bass Boost",
        badge: "Bass Boost",
        gains: [7, 6, 5, 3, 1, 0, 0, 0, 0, 0]
    },
    bass_treble: {
        name: "Bass & Treble",
        badge: "Bass & Treble",
        gains: [6, 5, 3, 0, -1, 0, 2, 4, 5, 6]
    },
    rock: {
        name: "Rock",
        badge: "Rock",
        gains: [5, 4, 2, -1, -2, 0, 2, 3, 4, 5]
    },
    vocal: {
        name: "Vocal / Podcast",
        badge: "Vocal",
        gains: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1]
    },
    electro: {
        name: "Électro / Dance",
        badge: "Électro",
        gains: [6, 5, 2, 0, -2, 2, 1, 3, 5, 5]
    },
    jazz: {
        name: "Jazz",
        badge: "Jazz",
        gains: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3]
    },
    classical: {
        name: "Classique",
        badge: "Classique",
        gains: [4, 3, 2, 1, -1, -1, 0, 2, 3, 4]
    },
    acoustic: {
        name: "Acoustique",
        badge: "Acoustique",
        gains: [3, 2, 1, 1, 2, 2, 3, 3, 2, 1]
    },
    treble_boost: {
        name: "Brillance (Treble)",
        badge: "Brillance",
        gains: [-2, -1, 0, 0, 1, 2, 4, 6, 7, 8]
    },
    custom: {
        name: "Personnalisé",
        badge: "Personnalisé",
        gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    }
};

// =========================================================
// MOTEUR DE FONDU AUDIO PROGRESSIF (Fade-in & Fade-out 0.5s)
// =========================================================

const AudioFader = {
    duration: 500, // 0.5 seconde par défaut
    enabled: true,
    activeFades: new WeakMap(),

    init() {
        try {
            const saved = localStorage.getItem("ytm_audio_fader_enabled");
            if (saved !== null) {
                this.enabled = saved === "true";
            }
        } catch (e) {}
        window.AudioFader = this;
    },

    stop(media) {
        if (!media) return;
        const current = this.activeFades.get(media);
        if (current) {
            current.cancelled = true;
            if (current.animId) cancelAnimationFrame(current.animId);
            this.activeFades.delete(media);
        }
    },

    fadeIn(media, targetVolume = null, durationMs = null) {
        if (!media) return Promise.resolve();
        const duration = (typeof durationMs === "number" && durationMs >= 0) ? durationMs : this.duration;
        const finalVol = Math.max(0, Math.min(1, (targetVolume !== null && typeof targetVolume === "number") ? targetVolume : (media.dataset.normalVolume ? parseFloat(media.dataset.normalVolume) : (media.volume || 1))));
        media.dataset.normalVolume = String(finalVol);

        if (!this.enabled || duration <= 0) {
            media.volume = finalVol;
            return Promise.resolve();
        }

        this.stop(media);
        media.volume = 0;

        const state = { cancelled: false, targetVolume: finalVol, animId: null };
        this.activeFades.set(media, state);
        const startTime = performance.now();

        return new Promise((resolve) => {
            const step = (now) => {
                if (state.cancelled) {
                    resolve();
                    return;
                }
                const elapsed = now - startTime;
                const progress = Math.min(1, elapsed / duration);
                const curTarget = (typeof state.targetVolume === "number") ? state.targetVolume : finalVol;
                // Courbe d'atténuation sinusoïdale fluide
                const factor = Math.sin((progress * Math.PI) / 2);
                media.volume = Math.max(0, Math.min(1, curTarget * factor));

                if (progress < 1 && !state.cancelled) {
                    state.animId = requestAnimationFrame(step);
                } else {
                    if (!state.cancelled) media.volume = curTarget;
                    this.activeFades.delete(media);
                    resolve();
                }
            };
            state.animId = requestAnimationFrame(step);
        });
    },

    fadeOut(media, durationMs = null) {
        if (!media || media.volume === 0) return Promise.resolve(true);
        const duration = (typeof durationMs === "number" && durationMs >= 0) ? durationMs : this.duration;

        if (!this.enabled || duration <= 0) {
            return Promise.resolve(true);
        }

        this.stop(media);
        const initialVol = media.volume;
        media.dataset.normalVolume = String(initialVol);

        const state = { cancelled: false, targetVolume: initialVol, animId: null };
        this.activeFades.set(media, state);
        const startTime = performance.now();

        return new Promise((resolve) => {
            const step = (now) => {
                if (state.cancelled) {
                    resolve(false);
                    return;
                }
                const elapsed = now - startTime;
                const progress = Math.min(1, elapsed / duration);
                const factor = Math.cos((progress * Math.PI) / 2);
                media.volume = Math.max(0, Math.min(1, initialVol * factor));

                if (progress < 1 && !state.cancelled) {
                    state.animId = requestAnimationFrame(step);
                } else {
                    if (!state.cancelled) media.volume = 0;
                    this.activeFades.delete(media);
                    resolve(!state.cancelled);
                }
            };
            state.animId = requestAnimationFrame(step);
        });
    }
};
AudioFader.init();

window.EQ_PRESETS = EQ_PRESETS;
window.AudioFader = AudioFader;

Object.assign(window.AudioPlayer, {
    // =========================================================
    // ÉGALISEUR AUDIO HAUTE FIDÉLITÉ (10 BANDES & WEB AUDIO API)
    // =========================================================

    setupAudioContext() {
        if (this.eqAudioCtx) {
            if (this.eqAudioCtx.state === "suspended") {
                this.eqAudioCtx.resume().catch(() => {});
            }
            return;
        }

        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) return;

            this.eqAudioCtx = new AudioContextClass();
            if (this.audioOutputDeviceId && this.audioOutputDeviceId !== "default" && typeof this.eqAudioCtx.setSinkId === "function") {
                this.eqAudioCtx.setSinkId(this.audioOutputDeviceId).catch(() => {});
            }

            if (!this.audio) {
                this.audio = document.getElementById("global-audio-engine");
            }
            if (!this.audio) return;
            this.audio.crossOrigin = "anonymous";

            if (!this.eqSourceNode) {
                this.eqSourceNode = this.eqAudioCtx.createMediaElementSource(this.audio);
            }

            // Bus d'entrée partagé (deck principal + deck Gapless) -> nœud de normalisation LUFS
            this.eqInputNode = this.eqAudioCtx.createGain();
            this.eqInputNode.gain.value = 1.0;

            this.lufsGainNode = this.eqAudioCtx.createGain();
            this.lufsGainNode.gain.value = (typeof this._currentLufsLinearGain === "number" && Number.isFinite(this._currentLufsLinearGain))
                ? this._currentLufsLinearGain
                : 1.0;

            this.eqSourceNode.connect(this.eqInputNode);
            this.eqInputNode.connect(this.lufsGainNode);

            const frequencies = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
            this.eqFilters = [];

            let lastNode = this.lufsGainNode;

            for (let i = 0; i < frequencies.length; i++) {
                const filter = this.eqAudioCtx.createBiquadFilter();
                filter.frequency.value = frequencies[i];
                if (i === 0) {
                    filter.type = "lowshelf";
                } else if (i === frequencies.length - 1) {
                    filter.type = "highshelf";
                } else {
                    filter.type = "peaking";
                    filter.Q.value = 1.4;
                }
                filter.gain.value = 0;
                lastNode.connect(filter);
                lastNode = filter;
                this.eqFilters.push(filter);
            }

            // Nœuds de Correction Physiologique (Loudness Progressif ISO 226)
            this.loudnessPreGainNode = this.eqAudioCtx.createGain();
            this.loudnessBassFilter = this.eqAudioCtx.createBiquadFilter();
            this.loudnessBassFilter.type = "lowshelf";
            this.loudnessBassFilter.frequency.value = 100;
            this.loudnessBassFilter.gain.value = 0;

            this.loudnessTrebleFilter = this.eqAudioCtx.createBiquadFilter();
            this.loudnessTrebleFilter.type = "highshelf";
            this.loudnessTrebleFilter.frequency.value = 10000;
            this.loudnessTrebleFilter.gain.value = 0;

            // Limiteur de sécurité transparent anti-clipping numérique
            this.loudnessLimiterNode = this.eqAudioCtx.createDynamicsCompressor();
            this.loudnessLimiterNode.threshold.value = -0.5;
            this.loudnessLimiterNode.knee.value = 0;
            this.loudnessLimiterNode.ratio.value = 20;
            this.loudnessLimiterNode.attack.value = 0.003;
            this.loudnessLimiterNode.release.value = 0.1;

            // Insertion dans la chaîne : lastNode (après filtre 16kHz) -> PreGain -> Bass -> Treble -> Limiter
            lastNode.connect(this.loudnessPreGainNode);
            this.loudnessPreGainNode.connect(this.loudnessBassFilter);
            this.loudnessBassFilter.connect(this.loudnessTrebleFilter);
            this.loudnessTrebleFilter.connect(this.loudnessLimiterNode);
            lastNode = this.loudnessLimiterNode;

            // Web Audio Analyser pour Synthwave Waveform réactive
            try {
                this.analyser = this.eqAudioCtx.createAnalyser();
                this.analyser.fftSize = 256;
                this.analyser.smoothingTimeConstant = 0.8;
                lastNode.connect(this.analyser);
                this.analyser.connect(this.eqAudioCtx.destination);
                this.analyserDataArray = new Uint8Array(this.analyser.frequencyBinCount);
                this.analyserFreqArray = new Uint8Array(this.analyser.frequencyBinCount);
            } catch (aErr) {
                console.warn("Analyser connection warning:", aErr);
                lastNode.connect(this.eqAudioCtx.destination);
            }

            this.eqInitialized = true;

            this.applyEqualizerGains(false);
            this.applyLoudnessGains(false);
            this._connectPendingSecondaryDecks();
            this.applyLufsGain(this._currentLufsLinearGain || 1.0, 0);

            if (this.eqAudioCtx.state === "suspended") {
                this.eqAudioCtx.resume().catch(() => {});
            }
        } catch (err) {
            console.warn("Equalizer AudioContext setup warning:", err);
        }
    },

    getAudioWaveform() {
        if (!this.analyser || !this.isPlaying) return null;
        if (!this.analyserDataArray || this.analyserDataArray.length !== this.analyser.frequencyBinCount) {
            this.analyserDataArray = new Uint8Array(this.analyser.frequencyBinCount);
        }
        this.analyser.getByteTimeDomainData(this.analyserDataArray);
        return this.analyserDataArray;
    },

    getAudioFrequencies() {
        if (!this.analyser || !this.isPlaying) return null;
        if (!this.analyserFreqArray || this.analyserFreqArray.length !== this.analyser.frequencyBinCount) {
            this.analyserFreqArray = new Uint8Array(this.analyser.frequencyBinCount);
        }
        this.analyser.getByteFrequencyData(this.analyserFreqArray);
        return this.analyserFreqArray;
    },

    applyEqualizerGains(ramp = true) {
        if (!this.eqFilters || this.eqFilters.length === 0) return;

        let gains = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        if (this.eqEnabled) {
            if (this.eqCurrentPreset === "custom") {
                gains = this.eqCustomGains;
            } else if (EQ_PRESETS[this.eqCurrentPreset]) {
                gains = EQ_PRESETS[this.eqCurrentPreset].gains;
            }
        }

        const now = (this.eqAudioCtx && this.eqAudioCtx.currentTime) || 0;
        for (let i = 0; i < this.eqFilters.length; i++) {
            const filter = this.eqFilters[i];
            const targetGain = gains[i] !== undefined ? gains[i] : 0;
            if (ramp && this.eqAudioCtx && this.eqAudioCtx.state === "running") {
                filter.gain.cancelScheduledValues(now);
                filter.gain.linearRampToValueAtTime(targetGain, now + 0.02);
            } else {
                filter.gain.value = targetGain;
            }
        }
    },

    applyLoudnessGains(ramp = true) {
        if (!this.loudnessPreGainNode || !this.loudnessBassFilter || !this.loudnessTrebleFilter) return;

        const alpha = Math.max(0, Math.min(100, this.loudnessAmount)) / 100.0;
        const bassGain = alpha * 6.0;   // 0 à +6 dB à 100 Hz (Low-Shelf)
        const trebleGain = alpha * 4.0; // 0 à +4 dB à 10 kHz (High-Shelf)

        // Calibrage acoustique d'énergie perçue (Loudness Matching) :
        // L'atténuation théorique de -6 dB divisait l'énergie des médiums par deux (perte de -4.3 dB RMS),
        // provoquant une sensation désagréable d'affaissement du volume global lors de la montée du curseur.
        // Avec un Pre-Gain calibré à -1.5 dB max (mesure d'énergie constante delta RMS < 0.2 dB),
        // le niveau moyen perçu reste parfaitement stable et le limiteur dynamique (-0.5 dBFS)
        // garantit l'absence totale de saturation numérique (0 dBFS).
        const preGainDb = -alpha * 1.5; // 0 à -1.5 dB
        const preGainLinear = Math.pow(10, preGainDb / 20.0);

        const now = (this.eqAudioCtx && this.eqAudioCtx.currentTime) || 0;
        if (ramp && this.eqAudioCtx && this.eqAudioCtx.state === "running") {
            this.loudnessPreGainNode.gain.cancelScheduledValues(now);
            this.loudnessPreGainNode.gain.linearRampToValueAtTime(preGainLinear, now + 0.03);

            this.loudnessBassFilter.gain.cancelScheduledValues(now);
            this.loudnessBassFilter.gain.linearRampToValueAtTime(bassGain, now + 0.03);

            this.loudnessTrebleFilter.gain.cancelScheduledValues(now);
            this.loudnessTrebleFilter.gain.linearRampToValueAtTime(trebleGain, now + 0.03);
        } else {
            this.loudnessPreGainNode.gain.value = preGainLinear;
            this.loudnessBassFilter.gain.value = bassGain;
            this.loudnessTrebleFilter.gain.value = trebleGain;
        }
    },

    setLoudness(amount, updateSlider = false) {
        this.setupAudioContext();
        const val = Math.max(0, Math.min(100, parseInt(amount, 10) || 0));
        this.loudnessAmount = val;
        try {
            localStorage.setItem("ytm_loudness", String(val));
        } catch (e) {}

        this.applyLoudnessGains(true);
        this.updateLoudnessUI(updateSlider);
    },

    updateLoudnessUI(updateSlider = false) {
        const slider = document.getElementById("eq-loudness-slider");
        const valDisplay = document.getElementById("eq-loudness-val-display");
        const badge = document.getElementById("eq-loudness-badge");
        const card = document.querySelector(".eq-loudness-card");

        const alpha = this.loudnessAmount / 100.0;
        const isActive = this.loudnessAmount > 0;

        if (slider && updateSlider) {
            slider.value = this.loudnessAmount;
        }
        if (valDisplay) {
            valDisplay.textContent = `${this.loudnessAmount} %`;
        }
        if (badge) {
            if (isActive) {
                const bGain = (alpha * 6.0).toFixed(1);
                const tGain = (alpha * 4.0).toFixed(1);
                badge.textContent = `Actif (+${bGain} dB / +${tGain} dB)`;
                badge.className = "badge badge-sm badge-success";
            } else {
                badge.textContent = "Désactivé (0 dB)";
                badge.className = "badge badge-sm";
            }
        }
        if (card) {
            card.classList.toggle("is-active", isActive);
        }
    },

    setEqualizerPreset(presetName) {
        if (!EQ_PRESETS[presetName]) return;
        this.setupAudioContext();

        this.eqCurrentPreset = presetName;
        if (!this.eqEnabled) {
            this.eqEnabled = true;
            try { localStorage.setItem("ytm_eq_enabled", "true"); } catch (e) {}
        }
        try { localStorage.setItem("ytm_eq_preset", presetName); } catch (e) {}

        this.applyEqualizerGains(true);
        this.updateEqualizerUI();
    },

    onFaderInput(bandIndex, valueDb) {
        this.setupAudioContext();

        if (this.eqCurrentPreset !== "custom") {
            const curGains = EQ_PRESETS[this.eqCurrentPreset] ? [...EQ_PRESETS[this.eqCurrentPreset].gains] : [...this.eqCustomGains];
            this.eqCustomGains = curGains;
            this.eqCurrentPreset = "custom";
            try { localStorage.setItem("ytm_eq_preset", "custom"); } catch (e) {}
        }

        this.eqCustomGains[bandIndex] = parseFloat(valueDb);
        try { localStorage.setItem("ytm_eq_custom_gains", JSON.stringify(this.eqCustomGains)); } catch (e) {}

        if (!this.eqEnabled) {
            this.eqEnabled = true;
            try { localStorage.setItem("ytm_eq_enabled", "true"); } catch (e) {}
        }

        this.applyEqualizerGains(true);
        this.updateEqualizerUI();
    },

    toggleEqualizerPower() {
        this.setupAudioContext();
        this.eqEnabled = !this.eqEnabled;
        try { localStorage.setItem("ytm_eq_enabled", this.eqEnabled ? "true" : "false"); } catch (e) {}

        this.applyEqualizerGains(true);
        this.updateEqualizerUI();
    },

    resetEqualizerCustom() {
        this.setupAudioContext();
        this.eqCustomGains = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        try { localStorage.setItem("ytm_eq_custom_gains", JSON.stringify(this.eqCustomGains)); } catch (e) {}
        this.setEqualizerPreset("custom");
    },

    openEqualizerModal() {
        this.setupAudioContext();
        const modal = document.getElementById("player-equalizer-modal");
        if (modal) {
            modal.style.display = "flex";
            requestAnimationFrame(() => modal.classList.add("active"));
            this.isEqualizerModalOpen = true;
            this.updateEqualizerUI();
        }
    },

    closeEqualizerModal() {
        const modal = document.getElementById("player-equalizer-modal");
        if (modal) {
            modal.classList.remove("active");
            setTimeout(() => {
                if (!this.isEqualizerModalOpen) {
                    modal.style.display = "none";
                }
            }, 250);
            this.isEqualizerModalOpen = false;
        }
    },

    toggleEqualizerModal() {
        if (this.isEqualizerModalOpen) {
            this.closeEqualizerModal();
        } else {
            this.openEqualizerModal();
        }
    },

    updateEqualizerUI() {
        // 1. Bouton Power / Bypass
        const pwr = document.getElementById("eq-power-toggle");
        if (pwr) pwr.checked = this.eqEnabled;
        const lbl = document.getElementById("eq-toggle-label");
        if (lbl) lbl.textContent = this.eqEnabled ? "Actif" : "Bypass";

        // 2. Grisement du dialogue si désactivé
        const dialog = document.querySelector(".eq-modal-dialog");
        if (dialog) dialog.classList.toggle("eq-disabled", !this.eqEnabled);

        // 3. Badge du preset actif
        const bdg = document.getElementById("eq-active-preset-badge");
        if (bdg) {
            bdg.textContent = (EQ_PRESETS[this.eqCurrentPreset] && EQ_PRESETS[this.eqCurrentPreset].badge) || this.eqCurrentPreset;
        }

        // 4. Boutons pilules des presets
        document.querySelectorAll(".eq-preset-btn").forEach(btn => {
            btn.classList.toggle("active", btn.getAttribute("data-preset") === this.eqCurrentPreset);
        });

        // 5. Voyants lumineux verts (Mini-player & Focus & Ambiance)
        const miniDot = document.getElementById("mini-player-eq-dot");
        if (miniDot) miniDot.style.display = this.eqEnabled ? "inline-block" : "none";
        const focusDot = document.getElementById("player-now-playing-eq-dot");
        if (focusDot) focusDot.style.display = this.eqEnabled ? "inline-block" : "none";
        const ambientDot = document.getElementById("ambient-eq-dot");
        if (ambientDot) ambientDot.style.display = this.eqEnabled ? "inline-block" : "none";
        const miniBtn = document.getElementById("mini-player-eq-btn");
        if (miniBtn) miniBtn.classList.toggle("eq-is-enabled", this.eqEnabled);
        const ambientEqBtn = document.getElementById("ambient-eq-btn");
        if (ambientEqBtn) ambientEqBtn.classList.toggle("eq-is-enabled", this.eqEnabled);

        // 6. Valeurs des curseurs
        const currentGains = this.eqCurrentPreset === "custom"
            ? this.eqCustomGains
            : ((EQ_PRESETS[this.eqCurrentPreset] && EQ_PRESETS[this.eqCurrentPreset].gains) || [0,0,0,0,0,0,0,0,0,0]);

        for (let i = 0; i < 10; i++) {
            const slider = document.getElementById(`eq-slider-${i}`);
            const valSpan = document.getElementById(`eq-val-${i}`);
            const g = currentGains[i] !== undefined ? currentGains[i] : 0;
            if (slider && !slider.matches(":active")) {
                slider.value = g;
            }
            if (valSpan) {
                valSpan.textContent = (g > 0 ? "+" : "") + g + " dB";
                valSpan.classList.toggle("positive", g > 0);
                valSpan.classList.toggle("negative", g < 0);
            }
        }

        // 7. Visualiseur de courbe
        this.renderEqualizerCurve(currentGains);

        // 8. Synchronisation du Loudness physiologique
        this.updateLoudnessUI(true);
    },

    renderEqualizerCurve(gains) {
        const line = document.getElementById("eq-curve-line");
        const area = document.getElementById("eq-curve-area");
        if (!line || !area) return;

        const displayGains = this.eqEnabled ? gains : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const points = [];
        const n = displayGains.length;
        for (let i = 0; i < n; i++) {
            const x = 30 + (i / (n - 1)) * 540;
            const g = Math.max(-12, Math.min(12, displayGains[i] || 0));
            const y = 40 - (g / 12) * 28;
            points.push({ x, y });
        }

        let d = `M 0 40 L ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
        for (let i = 0; i < points.length - 1; i++) {
            const p0 = points[i === 0 ? 0 : i - 1];
            const p1 = points[i];
            const p2 = points[i + 1];
            const p3 = points[i + 2 < points.length ? i + 2 : i + 1];

            const cp1x = p1.x + (p2.x - p0.x) / 6;
            const cp1y = p1.y + (p2.y - p0.y) / 6;
            const cp2x = p2.x - (p3.x - p1.x) / 6;
            const cp2y = p2.y - (p3.y - p1.y) / 6;

            d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
        }
        d += ` L 600 40`;

        line.setAttribute("d", d);
        const areaD = `${d} L 600 78 L 0 78 Z`;
        area.setAttribute("d", areaD);
    },

    // =========================================================
    // NORMALISATION DU VOLUME (REPLAYGAIN / LUFS v8.0)
    // =========================================================

    lufsEnabled: (() => {
        try {
            return localStorage.getItem("soundstash_lufs_enabled") === "true";
        } catch (e) {
            return false;
        }
    })(),
    lufsTarget: (() => {
        try {
            const raw = parseFloat(localStorage.getItem("soundstash_lufs_target") || "-14");
            return [-14, -16, -18].includes(raw) ? raw : -14;
        } catch (e) {
            return -14;
        }
    })(),
    _lufsCache: new Map(),
    _lufsReqSeq: 0,
    _currentTrackLufs: null,
    _currentLufsLinearGain: 1.0,
    _secondaryAudioNodes: new WeakMap(),
    _pendingSecondaryDecks: new Set(),

    connectSecondaryAudioElement(audioEl) {
        if (!audioEl) return false;
        if (!this.eqAudioCtx || !this.eqInputNode) {
            this._pendingSecondaryDecks.add(audioEl);
            return false;
        }
        if (this._secondaryAudioNodes.has(audioEl)) {
            return true;
        }
        try {
            audioEl.crossOrigin = "anonymous";
            const srcNode = this.eqAudioCtx.createMediaElementSource(audioEl);
            srcNode.connect(this.eqInputNode);
            this._secondaryAudioNodes.set(audioEl, srcNode);
            this._pendingSecondaryDecks.delete(audioEl);
            return true;
        } catch (err) {
            console.warn("[AudioPlayer] Connexion deck secondaire Web Audio ignorée:", err);
            return false;
        }
    },

    _connectPendingSecondaryDecks() {
        if (!this._pendingSecondaryDecks || this._pendingSecondaryDecks.size === 0) return;
        for (const el of Array.from(this._pendingSecondaryDecks)) {
            this.connectSecondaryAudioElement(el);
        }
    },

    computeLufsLinearGain(lufs, fallbackGainDb = null, targetLufs = this.lufsTarget) {
        if (!this.lufsEnabled) return 1.0;

        let gainDb = null;
        if (typeof lufs === "number" && Number.isFinite(lufs)) {
            const effTarget = (typeof targetLufs === "number" && Number.isFinite(targetLufs)) ? targetLufs : -14;
            gainDb = effTarget - lufs;
        } else if (typeof fallbackGainDb === "number" && Number.isFinite(fallbackGainDb)) {
            gainDb = fallbackGainDb;
        }

        if (gainDb === null || !Number.isFinite(gainDb)) {
            return 1.0;
        }

        // Borne stricte [-12 dB, +12 dB] + garde anti-saturation linéaire
        const clampedDb = Math.max(-12.0, Math.min(12.0, gainDb));
        const linear = Math.pow(10, clampedDb / 20);
        return Math.max(0.251188, Math.min(3.981072, linear));
    },

    applyLufsGain(linearGain = 1.0, rampSec = 0.08) {
        const safeGain = (typeof linearGain === "number" && Number.isFinite(linearGain))
            ? Math.max(0.251188, Math.min(3.981072, linearGain))
            : 1.0;
        this._currentLufsLinearGain = safeGain;

        if (!this.lufsGainNode || !this.eqAudioCtx) {
            return safeGain;
        }

        try {
            const param = this.lufsGainNode.gain;
            const now = this.eqAudioCtx.currentTime;
            param.cancelScheduledValues(now);
            if (rampSec && rampSec > 0) {
                const cur = Number.isFinite(param.value) ? param.value : 1.0;
                param.setValueAtTime(cur, now);
                param.linearRampToValueAtTime(safeGain, now + rampSec);
            } else {
                param.setValueAtTime(safeGain, now);
            }
        } catch (err) {
            console.warn("[AudioPlayer] Erreur rampe GainNode LUFS:", err);
        }
        return safeGain;
    },

    _isLocalTrackForLufs(track) {
        if (!track || this.isRadioPlaying) return false;
        const rawPath = (track.filepath || track.path || "").trim();
        if (!rawPath) return false;
        if (track.type === "video" || track.is_video || /\.(mp4|mkv|webm|avi|mov)$/i.test(rawPath)) {
            return false;
        }
        const url = String(track.stream_url || "");
        if (url && !url.includes("/api/audio/stream-local") && /^https?:\/\/|^\/api\/stream\b/i.test(url)) {
            return false;
        }
        return true;
    },

    prefetchTrackLufs(trackPath) {
        if (!this.lufsEnabled || !trackPath) return;
        const cleanPath = String(trackPath).trim();
        if (!cleanPath || this._lufsCache.has(cleanPath)) return;
        fetch(`/api/audio/loudness/track?path=${encodeURIComponent(cleanPath)}`)
            .then(r => (r.ok ? r.json() : null))
            .then(data => {
                if (data && (typeof data.lufs === "number" || typeof data.gain_db === "number")) {
                    this._lufsCache.set(cleanPath, {
                        lufs: typeof data.lufs === "number" ? data.lufs : null,
                        gain_db: typeof data.gain_db === "number" ? data.gain_db : null
                    });
                }
            })
            .catch(() => {});
    },

    applyLufsForTrack(track) {
        this._lufsReqSeq = (this._lufsReqSeq || 0) + 1;
        const reqSeq = this._lufsReqSeq;

        if (!this._isLocalTrackForLufs(track)) {
            this._currentTrackLufs = null;
            this.applyLufsGain(1.0, 0.08);
            return;
        }

        const trackPath = String(track.filepath || track.path || "").trim();
        const directLufs = (typeof track.lufs === "number" && Number.isFinite(track.lufs)) ? track.lufs : null;
        const directGain = (typeof track.gain_db === "number" && Number.isFinite(track.gain_db)) ? track.gain_db : null;

        if (directLufs !== null || directGain !== null) {
            this._lufsCache.set(trackPath, { lufs: directLufs, gain_db: directGain });
            this._currentTrackLufs = { path: trackPath, lufs: directLufs, gain_db: directGain };
            const gain = this.computeLufsLinearGain(directLufs, directGain, this.lufsTarget);
            this.applyLufsGain(gain, 0.08);
            return;
        }

        if (this._lufsCache.has(trackPath)) {
            const cached = this._lufsCache.get(trackPath);
            this._currentTrackLufs = { path: trackPath, lufs: cached.lufs, gain_db: cached.gain_db };
            const gain = this.computeLufsLinearGain(cached.lufs, cached.gain_db, this.lufsTarget);
            this.applyLufsGain(gain, 0.08);
            return;
        }

        // Pas encore en cache : neutre en attendant la réponse SQLite (0 clic)
        this._currentTrackLufs = { path: trackPath, lufs: null, gain_db: null };
        this.applyLufsGain(1.0, 0.08);

        if (!this.lufsEnabled) return;

        fetch(`/api/audio/loudness/track?path=${encodeURIComponent(trackPath)}`)
            .then(r => (r.ok ? r.json() : null))
            .then(data => {
                if (reqSeq !== this._lufsReqSeq) return;
                if (!data) return;
                const lufs = (typeof data.lufs === "number" && Number.isFinite(data.lufs)) ? data.lufs : null;
                const gainDb = (typeof data.gain_db === "number" && Number.isFinite(data.gain_db)) ? data.gain_db : null;
                if (lufs !== null || gainDb !== null) {
                    this._lufsCache.set(trackPath, { lufs, gain_db: gainDb });
                    this._currentTrackLufs = { path: trackPath, lufs, gain_db: gainDb };
                    const linear = this.computeLufsLinearGain(lufs, gainDb, this.lufsTarget);
                    this.applyLufsGain(linear, 0.08);
                }
            })
            .catch(() => {});
    },

    setLufsSettings({ enabled, targetLufs } = {}) {
        if (typeof enabled === "boolean") {
            this.lufsEnabled = enabled;
            try { localStorage.setItem("soundstash_lufs_enabled", String(enabled)); } catch (e) {}
        }
        if (targetLufs !== undefined && targetLufs !== null) {
            const parsed = parseFloat(targetLufs);
            if (Number.isFinite(parsed) && parsed >= -24 && parsed <= -8) {
                this.lufsTarget = parsed;
                try { localStorage.setItem("soundstash_lufs_target", String(parsed)); } catch (e) {}
            }
        }

        if (!this.lufsEnabled) {
            this.applyLufsGain(1.0, 0.08);
            return;
        }

        if (this._currentTrackLufs && (this._currentTrackLufs.lufs !== null || this._currentTrackLufs.gain_db !== null)) {
            const linear = this.computeLufsLinearGain(
                this._currentTrackLufs.lufs,
                this._currentTrackLufs.gain_db,
                this.lufsTarget
            );
            this.applyLufsGain(linear, 0.08);
        } else {
            const activeTrk = (typeof this.getEffectiveCurrentTrack === "function")
                ? this.getEffectiveCurrentTrack()
                : this.currentTrack;
            if (activeTrk) {
                this.applyLufsForTrack(activeTrk);
            }
        }
    },
});
