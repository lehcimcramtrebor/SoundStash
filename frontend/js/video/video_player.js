// =========================================================
// SoundStash - Module Video / Lecteur Vidéo Clip & Moteur Audio Vidéo
// Modale 16:9 in-app, VideoAudioManager & synchronisation de lecture
// =========================================================

// =========================================================
// Modale Lecteur Vidéo Clip In-App & Moteur Audio Vidéo
// =========================================================
function _getVideoKind(item) {
    if (!item || typeof item !== "object") return "clip";
    const rawPath = String(item.rel_path || item.path || item.filepath || "").toLowerCase();
    if (
        item.video_type === "spectacle"
        || item.is_spectacle
        || rawPath.includes("/spectacles/")
        || rawPath.includes("\\spectacles\\")
    ) {
        return "spectacle";
    }
    const dur = Number(item.duration ?? item.duration_seconds ?? 0) || 0;
    if (
        item.video_type === "concert"
        || item.is_concert
        || rawPath.includes("/concerts/")
        || rawPath.includes("\\concerts\\")
        || dur >= 1200
    ) {
        return "concert";
    }
    return "clip";
}

function isLongFormVideo(item) {
    const kind = _getVideoKind(item);
    return kind === "concert" || kind === "spectacle";
}

window._getVideoKind = _getVideoKind;
window.isLongFormVideo = isLongFormVideo;

const VideoAudioManager = {
    audioCtx: null,
    sourceNode: null,
    analyser: null,
    analyserDataArray: null,
    analyserFreqArray: null,
    initialized: false,

    init(videoElement) {
        if (!videoElement || this.initialized) return;
        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) return;
            this.audioCtx = new AudioContextClass();
            this.sourceNode = this.audioCtx.createMediaElementSource(videoElement);
            this.analyser = this.audioCtx.createAnalyser();
            this.analyser.fftSize = 256;
            this.analyser.smoothingTimeConstant = 0.8;
            this.sourceNode.connect(this.analyser);
            this.analyser.connect(this.audioCtx.destination);
            this.analyserDataArray = new Uint8Array(this.analyser.frequencyBinCount);
            this.analyserFreqArray = new Uint8Array(this.analyser.frequencyBinCount);
            this.initialized = true;

            const currentOutputDevice = (window.AudioPlayer && window.AudioPlayer.audioOutputDeviceId)
                ? window.AudioPlayer.audioOutputDeviceId
                : localStorage.getItem("ytm_audio_output_device");
            if (currentOutputDevice) {
                this.applyOutputDevice(currentOutputDevice);
            }
        } catch (e) {
            console.warn("Video Web Audio setup warning:", e);
        }
    },

    async applyOutputDevice(deviceId) {
        const targetSinkId = (deviceId === "default" || !deviceId ? "" : deviceId);
        if (this.audioCtx && typeof this.audioCtx.setSinkId === "function") {
            try {
                await this.audioCtx.setSinkId(targetSinkId);
            } catch (err) {
                console.warn("[VideoAudioManager] audioCtx.setSinkId error:", err);
            }
        }
    },

    resume() {
        if (this.audioCtx && this.audioCtx.state === "suspended") {
            this.audioCtx.resume().catch(() => {});
        }
    },

    isPlaying(videoElement) {
        return Boolean(videoElement && !videoElement.paused && !videoElement.ended && videoElement.readyState >= 2);
    },

    getWaveform(videoElement) {
        if (!this.analyser || !this.isPlaying(videoElement)) return null;
        this.resume();
        if (!this.analyserDataArray || this.analyserDataArray.length !== this.analyser.frequencyBinCount) {
            this.analyserDataArray = new Uint8Array(this.analyser.frequencyBinCount);
        }
        this.analyser.getByteTimeDomainData(this.analyserDataArray);
        return this.analyserDataArray;
    },

    getFrequencies(videoElement) {
        if (!this.analyser || !this.isPlaying(videoElement)) return null;
        this.resume();
        if (!this.analyserFreqArray || this.analyserFreqArray.length !== this.analyser.frequencyBinCount) {
            this.analyserFreqArray = new Uint8Array(this.analyser.frequencyBinCount);
        }
        this.analyser.getByteFrequencyData(this.analyserFreqArray);
        return this.analyserFreqArray;
    }
};
window.VideoAudioManager = VideoAudioManager;

let currentModalVideoItem = null;
let _videoCloseTimerId = null;
window.isVideoPlayingInBackground = false;
window._savedAudioStateBeforeVideo = null;
window._isPlayingRandomClipChain = false;

function stopRadioAndAudioForVideo() {
    if (window.globalAudio && !window.globalAudio.paused) {
        try { window.globalAudio.pause(); } catch (_) {}
    }
    const radioActive = Boolean(
        (window.AudioPlayer && window.AudioPlayer.isRadioPlaying) ||
        (window.RadioManager && window.RadioManager.state && window.RadioManager.state.isPlaying)
    );
    if (radioActive) {
        if (window.AudioPlayer) {
            window.AudioPlayer.isRadioPlaying = false;
            window.AudioPlayer.currentRadio = null;
        }
        if (typeof fetch === "function") {
            fetch("/api/radio/stop", { method: "POST" }).catch(() => {});
        }
        if (window.RadioManager) {
            if (window.RadioManager.state) window.RadioManager.state.isPlaying = false;
            if (typeof window.RadioManager.stopStatusPolling === "function") {
                window.RadioManager.stopStatusPolling();
            }
        }
    }
    if (window.AudioPlayer && window.AudioPlayer.audio && !window.AudioPlayer.audio.paused) {
        if (typeof window.AudioPlayer.pause === "function") {
            window.AudioPlayer.pause();
        } else {
            window.AudioPlayer.audio.pause();
        }
    }
}

function cleanupVideoTransientListeners(videoPlayer) {
    if (_videoCloseTimerId) {
        clearTimeout(_videoCloseTimerId);
        _videoCloseTimerId = null;
    }
    if (!videoPlayer) return;
    if (videoPlayer._resumeLoadedMetaHandler) {
        videoPlayer.removeEventListener("loadedmetadata", videoPlayer._resumeLoadedMetaHandler);
        videoPlayer._resumeLoadedMetaHandler = null;
    }
    if (videoPlayer._resumeTimeUpdateHandler) {
        videoPlayer.removeEventListener("timeupdate", videoPlayer._resumeTimeUpdateHandler);
        videoPlayer._resumeTimeUpdateHandler = null;
    }
}

function captureAudioStateBeforeVideo(forceSnapshot = false) {
    if (window._savedAudioStateBeforeVideo?.hadAudio && !forceSnapshot) {
        return;
    }
    if (window._isPlayingRandomClipChain) {
        return;
    }
    const ap = window.AudioPlayer;
    if (!ap) return;

    // Récupérer le morceau audio actuellement joué ou chargé
    const trk = (ap.currentTrackIsFromQueue && ap.currentQueueTrack)
        ? ap.currentQueueTrack
        : (ap.currentTrack || (ap.activePlaylist && ap.currentIndex >= 0 && ap.activePlaylist[ap.currentIndex]) || (ap.playlist && ap.currentIndex >= 0 && ap.playlist[ap.currentIndex]) || null);

    if (!trk) {
        return;
    }

    const isVideoTrack = Boolean(
        trk.is_video ||
        trk.type === "video" ||
        (trk.filepath && /\.(mp4|mkv|webm)$/i.test(trk.filepath)) ||
        (trk.path && /\.(mp4|mkv|webm)$/i.test(trk.path)) ||
        (trk.rel_path && /\.(mp4|mkv|webm)$/i.test(trk.rel_path)) ||
        (ap.currentAlbum && ap.currentAlbum.is_video)
    );

    if (isVideoTrack) {
        return;
    }

    const isAudioPlaying = Boolean(ap.isPlaying);
    const isEngineActive = Boolean(ap.audio && !ap.audio.paused);
    const hasAudioProgress = Boolean(ap.audio && ap.audio.currentTime > 0);
    const hasAudioSrc = Boolean(ap.audio && ap.audio.src);
    const hasActiveAlbum = Boolean(ap.currentAlbum && ap.playlist && ap.playlist.length > 0);

    if (isAudioPlaying || isEngineActive || (hasAudioProgress && hasAudioSrc) || hasActiveAlbum || forceSnapshot) {
        window._savedAudioStateBeforeVideo = {
            hadAudio: true,
            currentTrack: trk,
            currentAlbum: ap.currentAlbum ? { ...ap.currentAlbum } : null,
            playlist: ap.playlist ? ap.playlist.slice() : [],
            activePlaylist: ap.activePlaylist ? ap.activePlaylist.slice() : (ap.playlist ? ap.playlist.slice() : []),
            currentIndex: (typeof ap.currentIndex === "number" && ap.currentIndex >= 0) ? ap.currentIndex : 0,
            currentTime: (ap.audio && typeof ap.audio.currentTime === "number" && !isNaN(ap.audio.currentTime)) ? ap.audio.currentTime : 0,
            activeAlbumPath: ap.activeAlbumPath,
            playbackContext: ap.playbackContext ? { ...ap.playbackContext } : null,
            isUserPlaylistActive: !!ap.isUserPlaylistActive,
            currentTrackIsFromQueue: !!ap.currentTrackIsFromQueue,
            currentQueueTrack: ap.currentQueueTrack || null,
            audioSrc: (ap.audio && ap.audio.src) ? ap.audio.src : "",
            playbackOrigin: ap.playbackOrigin ? { ...ap.playbackOrigin } : null,
            _playbackOriginCtxRef: ap._playbackOriginCtxRef || ap.playbackContext || null,
            previousView: ap.previousView || null,
            currentView: ap.currentView || null,
            isAlbumDetailOpen: !!ap.isAlbumDetailOpen,
            detailAlbumPath: ap.detailAlbumPath || null,
            wasPlaying: Boolean(isAudioPlaying || isEngineActive)
        };
        console.log("[captureAudioStateBeforeVideo] Audio state successfully saved:", trk.title, "at", window._savedAudioStateBeforeVideo.currentTime, "seconds");
    }
}
window.captureAudioStateBeforeVideo = captureAudioStateBeforeVideo;

function setupVideoModal() {
    const backdrop = document.getElementById("video-modal-backdrop");
    const theaterDialog = document.getElementById("video-theater-dialog");
    const closeBtn = document.getElementById("video-modal-close-btn");
    const cancelBtn = document.getElementById("video-modal-cancel-btn");
    const videoPlayer = document.getElementById("video-modal-player");
    const spinner = document.getElementById("video-modal-spinner");
    const dlAudioBtn = document.getElementById("video-modal-dl-audio-btn");
    const dlVideoBtn = document.getElementById("video-modal-dl-video-btn");
    const extLink = document.getElementById("video-modal-external-link");
    const fsBtn = document.getElementById("video-theater-fullscreen-btn");
    const fsExpandIcon = document.getElementById("video-fs-expand");
    const fsCompressIcon = document.getElementById("video-fs-compress");
    const fsText = document.getElementById("video-fs-text");
    const ambientBtn = document.getElementById("video-ambient-mode-btn");

    if (!backdrop) return;

    if (videoPlayer) {
        videoPlayer.disablePictureInPicture = true;
        videoPlayer.addEventListener("contextmenu", (e) => e.preventDefault());
    }

    function resumeAudioAfterVideo() {
        const saved = window._savedAudioStateBeforeVideo;
        if (!saved || !saved.hadAudio) return false;
        window._savedAudioStateBeforeVideo = null;
        window._isPlayingRandomClipChain = false;

        const ap = window.AudioPlayer;
        if (!ap) return false;

        console.log("[resumeAudioAfterVideo] Restoring audio:", saved.currentTrack?.title, "at", saved.currentTime, "seconds");

        // 1. Fermer complètement le lecteur vidéo
        backdrop.classList.remove("active");
        backdrop.style.display = "none";
        document.body.classList.remove("video-playback-active");
        if (theaterDialog) theaterDialog.classList.remove("video-inwindow-fullscreen");
        window.isVideoPlayingInBackground = false;
        currentModalVideoItem = null;
        window.currentModalVideoItem = null;
        if (videoPlayer) {
            cleanupVideoTransientListeners(videoPlayer);
            AudioFader.stop(videoPlayer);
            videoPlayer.pause();
            videoPlayer.removeAttribute("src");
            videoPlayer.load();
        }
        if (spinner) spinner.style.display = "none";

        // 2. Restaurer le contexte complet d'AudioPlayer
        ap.currentAlbum = saved.currentAlbum;
        ap.playlist = saved.playlist;
        ap.activePlaylist = saved.activePlaylist || saved.playlist;
        ap.currentIndex = saved.currentIndex;
        ap.currentTrack = saved.currentTrack;
        ap.activeAlbumPath = saved.activeAlbumPath;
        ap.playbackContext = saved.playbackContext;
        ap.isUserPlaylistActive = !!saved.isUserPlaylistActive;
        ap.currentTrackIsFromQueue = !!saved.currentTrackIsFromQueue;
        ap.currentQueueTrack = saved.currentQueueTrack || null;
        if (saved.playbackOrigin) {
            ap.playbackOrigin = { ...saved.playbackOrigin };
            ap._playbackOriginCtxRef = saved._playbackOriginCtxRef || saved.playbackContext || null;
        } else if (typeof ap.recordPlaybackOrigin === "function") {
            ap.recordPlaybackOrigin();
        }
        if (saved.previousView) {
            ap.previousView = saved.previousView;
        }
        if (saved.isAlbumDetailOpen && saved.detailAlbumPath) {
            ap.isAlbumDetailOpen = true;
            ap.detailAlbumPath = saved.detailAlbumPath;
        }

        const trk = saved.currentTrack;
        if (saved.wasPlaying === false) {
            ap.isPlaying = false;
            ap.updateCurrentTrackUI(trk);
            ap.updatePlayStateUI();
            ap.updateDisplayedAlbumUI();
            ap.renderPlayerTab();
            ap.updateFloatingBarVisibility();
            if (typeof updateHeaderNowPlayingButton === "function") {
                updateHeaderNowPlayingButton();
            }
            return true;
        }
        if (trk && ap.audio) {
            const currentAudioSrc = ap.audio.src || "";
            const isSameSrc = Boolean(currentAudioSrc && saved.audioSrc && (currentAudioSrc === saved.audioSrc || currentAudioSrc.endsWith(saved.audioSrc) || saved.audioSrc.endsWith(currentAudioSrc)));

            const applyPlayback = () => {
                if (saved.currentTime > 0) {
                    try { ap.audio.currentTime = saved.currentTime; } catch (e) {}
                }
                AudioFader.fadeIn(ap.audio, ap.isMuted ? 0 : ap.volume, 500);
                ap.audio.play().catch(err => {
                    console.warn("[resumeAudioAfterVideo] Direct play failed, fallback to playTrackAtIndex:", err);
                    if (saved.currentIndex >= 0 && ap.playlist && ap.playlist[saved.currentIndex]) {
                        ap.playTrackAtIndex(saved.currentIndex, saved.currentTime);
                    }
                });
            };

            if (isSameSrc) {
                applyPlayback();
            } else {
                if (saved.currentIndex >= 0 && ap.playlist && ap.playlist[saved.currentIndex]) {
                    ap.playTrackAtIndex(saved.currentIndex, saved.currentTime);
                } else {
                    const trkPath = trk.filepath || trk.path || "";
                    let streamUrl = trk.stream_url || (trkPath ? `/api/audio/stream-local?path=${encodeURIComponent(trkPath)}` : (trk.videoId || trk.id ? `/api/stream?id=${encodeURIComponent(trk.videoId || trk.id)}` : ""));
                    if (streamUrl) {
                        ap.audio.src = streamUrl;
                        ap.audio.load();
                        if (saved.currentTime > 0) {
                            ap.audio.addEventListener("loadedmetadata", () => {
                                try { ap.audio.currentTime = saved.currentTime; } catch (e) {}
                            }, { once: true });
                        }
                        AudioFader.fadeIn(ap.audio, ap.isMuted ? 0 : ap.volume, 500);
                        ap.audio.play().catch(e => console.warn("Erreur reprise audio:", e));
                    }
                }
            }

            ap.isPlaying = true;
            ap.updateCurrentTrackUI(trk);
            ap.updatePlayStateUI();
            ap.updateDisplayedAlbumUI();
            ap.renderPlayerTab();
            ap.updateFloatingBarVisibility();

            if (typeof updateHeaderNowPlayingButton === "function") {
                updateHeaderNowPlayingButton();
            }

            if (typeof showToast === "function") {
                showToast(`Reprise de la musique : ${trk.title || "Titre"}`, "info", 3000);
            }
            return true;
        }
        return false;
    }
    window.resumeAudioAfterVideo = resumeAudioAfterVideo;

    async function playNextRandomVideoClip(excludePath = "") {
        let catalog = (window.AudioPlayer && window.AudioPlayer.videosCatalog) ? window.AudioPlayer.videosCatalog : [];
        if (!catalog || catalog.length === 0) {
            try {
                const res = await fetch("/api/videos/catalog");
                if (res.ok) {
                    const data = await res.json();
                    catalog = data.videos || [];
                    if (window.AudioPlayer) window.AudioPlayer.videosCatalog = catalog;
                }
            } catch (e) {
                console.warn("Erreur fetch catalog clips aléatoires:", e);
            }
        }

        const clips = (catalog || []).filter(v => !isLongFormVideo(v));

        if (!clips || clips.length === 0) {
            closeVideoModal(true);
            return;
        }

        const normExclude = String(excludePath || "").replace(/\\/g, "/").toLowerCase().trim();
        let candidates = clips.filter(c => {
            const cPath = String(c.rel_path || c.path || c.filepath || "").replace(/\\/g, "/").toLowerCase().trim();
            return cPath && (!normExclude || (cPath !== normExclude && !cPath.endsWith(normExclude) && !normExclude.endsWith(cPath)));
        });

        if (candidates.length === 0) {
            // Aucun autre clip différent disponible : fermer proprement la vidéo
            closeVideoModal(true);
            if (typeof showToast === "function") {
                showToast("Fin de la lecture vidéo.", "info");
            }
            return;
        }

        const randomIndex = Math.floor(Math.random() * candidates.length);
        const nextClip = candidates[randomIndex];

        window._isPlayingRandomClipChain = true;
        if (typeof showToast === "function") {
            showToast(`Enchaînement aléatoire : ${nextClip.title || "Clip"} (${nextClip.artist || ""})`, "info", 3000);
        }
        openLocalVideoModal(nextClip);
    }
    window.playNextRandomVideoClip = playNextRandomVideoClip;

    // Gestion du positionnement en Mode Ambiance (4 positions stylisées et persistantes) + Mode Cinéma Ambilight
    let currentAmbientPos = localStorage.getItem("ytm_ambient_video_pos") || "bottom-center";
    if (!["bottom-center", "bottom-left", "bottom-right", "center"].includes(currentAmbientPos)) {
        currentAmbientPos = "bottom-center";
    }
    let lastAmbientPipPos = (currentAmbientPos !== "center") ? currentAmbientPos : "bottom-center";
    let ambilightIntervalId = null;
    let ambilightCanvas = null;
    let ambilightCtx = null;

    function updateVideoZoomHintUI() {
        const hintEl = document.getElementById("video-ambient-zoom-hint");
        if (!hintEl) return;
        const isCenter = (currentAmbientPos === "center");
        const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
        const label = isCenter
            ? (tk ? tk("ambient.videoClickShrink") : "Cliquer pour réduire")
            : (tk ? tk("ambient.videoClickExpand") : "Cliquer pour agrandir");
        const iconSvg = window.getUiIconSvg
            ? window.getUiIconSvg(isCenter ? "fullscreenExit" : "fullscreen", 13)
            : "";
        hintEl.innerHTML = `${iconSvg}<span>${escapeHtml(label)}</span>`;
    }

    function stopCinemaAmbilight() {
        if (ambilightIntervalId) {
            clearInterval(ambilightIntervalId);
            ambilightIntervalId = null;
        }
    }

    function sampleCinemaAmbilightFrame() {
        if (!theaterDialog || !videoPlayer || videoPlayer.paused || document.hidden) return;
        if (!document.body.classList.contains("ambient-cinema-center")) return;
        if ((videoPlayer.readyState || 0) < 2 || !videoPlayer.videoWidth || !videoPlayer.videoHeight) return;

        try {
            if (!ambilightCanvas) {
                ambilightCanvas = document.createElement("canvas");
                ambilightCanvas.width = 16;
                ambilightCanvas.height = 9;
                ambilightCtx = ambilightCanvas.getContext("2d", { willReadFrequently: true });
            }
            if (!ambilightCtx) return;
            ambilightCtx.drawImage(videoPlayer, 0, 0, 16, 9);
            const data = ambilightCtx.getImageData(0, 0, 16, 9).data;
            let r1 = 0, g1 = 0, b1 = 0, w1 = 0;
            let r2 = 0, g2 = 0, b2 = 0, w2 = 0;

            for (let i = 0; i < data.length; i += 4) {
                const pxIdx = i >> 2;
                const x = pxIdx % 16;
                const r = data[i];
                const g = data[i + 1];
                const b = data[i + 2];
                const maxC = Math.max(r, g, b);
                const minC = Math.min(r, g, b);
                // Pondérer légèrement les pixels colorés/lumineux pour éviter un halo gris terne
                const weight = 0.35 + ((maxC - minC) / 255) * 1.4 + (maxC / 255) * 0.4;
                if (x < 8) {
                    r1 += r * weight; g1 += g * weight; b1 += b * weight; w1 += weight;
                } else {
                    r2 += r * weight; g2 += g * weight; b2 += b * weight; w2 += weight;
                }
            }

            if (w1 > 0 && w2 > 0) {
                const boost = (v) => Math.min(255, Math.max(28, Math.round(v * 1.15)));
                const c1 = `${boost(r1 / w1)}, ${boost(g1 / w1)}, ${boost(b1 / w1)}`;
                const c2 = `${boost(r2 / w2)}, ${boost(g2 / w2)}, ${boost(b2 / w2)}`;
                theaterDialog.style.setProperty("--ambilight-rgb", c1);
                theaterDialog.style.setProperty("--ambilight-rgb-2", c2);
            }
        } catch (_) {
            // Repli silencieux sur les couleurs par défaut si flux cross-origin non lisible
            stopCinemaAmbilight();
        }
    }

    function syncCinemaModeState() {
        const isAmbient = document.body.classList.contains("ambient-mode-active");
        const isBackdropActive = Boolean(backdrop && backdrop.classList.contains("active"));
        const isHidden = document.body.classList.contains("ambient-video-hidden");
        const shouldCinema = Boolean(isAmbient && isBackdropActive && !isHidden && currentAmbientPos === "center" && (window.currentModalVideoItem || currentModalVideoItem));

        document.body.classList.toggle("ambient-cinema-center", shouldCinema);
        updateVideoZoomHintUI();

        if (videoPlayer) {
            if (isAmbient) {
                videoPlayer.controls = false;
                videoPlayer.removeAttribute("controls");
            } else if (!videoPlayer.hasAttribute("controls")) {
                videoPlayer.controls = true;
                videoPlayer.setAttribute("controls", "");
            }
        }

        if (shouldCinema && videoPlayer && !videoPlayer.paused && !document.hidden) {
            if (!ambilightIntervalId) {
                sampleCinemaAmbilightFrame();
                ambilightIntervalId = setInterval(sampleCinemaAmbilightFrame, 250);
            }
        } else {
            stopCinemaAmbilight();
        }
    }
    window.syncVideoAmbientControls = syncCinemaModeState;

    function setAmbientPosition(newPos, save = true) {
        if (!theaterDialog) return;
        if (newPos !== "center") {
            lastAmbientPipPos = newPos;
        }
        theaterDialog.classList.remove(
            "ambient-pos-bottom-center",
            "ambient-pos-bottom-left",
            "ambient-pos-bottom-right",
            "ambient-pos-center"
        );
        currentAmbientPos = newPos;
        theaterDialog.classList.add(`ambient-pos-${newPos}`);
        if (save) {
            try {
                localStorage.setItem("ytm_ambient_video_pos", newPos);
            } catch (e) {}
        }
        syncCinemaModeState();
    }
    window.setVideoAmbientPosition = setAmbientPosition;
    setAmbientPosition(currentAmbientPos, false);

    const btnArrowLeft = document.getElementById("btn-ambient-move-left");
    const btnArrowRight = document.getElementById("btn-ambient-move-right");
    const btnArrowUp = document.getElementById("btn-ambient-move-up");
    const btnArrowDown = document.getElementById("btn-ambient-move-down");

    if (btnArrowLeft) {
        btnArrowLeft.addEventListener("click", (e) => {
            e.stopPropagation();
            if (currentAmbientPos === "bottom-center") {
                setAmbientPosition("bottom-left", true);
            } else if (currentAmbientPos === "bottom-right") {
                setAmbientPosition("bottom-center", true);
            }
        });
    }

    if (btnArrowRight) {
        btnArrowRight.addEventListener("click", (e) => {
            e.stopPropagation();
            if (currentAmbientPos === "bottom-center") {
                setAmbientPosition("bottom-right", true);
            } else if (currentAmbientPos === "bottom-left") {
                setAmbientPosition("bottom-center", true);
            }
        });
    }

    if (btnArrowUp) {
        btnArrowUp.addEventListener("click", (e) => {
            e.stopPropagation();
            if (currentAmbientPos === "bottom-center") {
                setAmbientPosition("center", true);
            }
        });
    }

    if (btnArrowDown) {
        btnArrowDown.addEventListener("click", (e) => {
            e.stopPropagation();
            if (currentAmbientPos === "center") {
                setAmbientPosition("bottom-center", true);
            }
        });
    }

    function closeVideoModal(stopCompletely = false) {
        if (window._isPlayingRandomClipChain) {
            window._isPlayingRandomClipChain = false;
            stopCompletely = true;
        }

        if (window._savedAudioStateBeforeVideo && window._savedAudioStateBeforeVideo.hadAudio) {
            resumeAudioAfterVideo();
            return;
        }

        const wasPlaying = videoPlayer && !videoPlayer.paused && videoPlayer.currentTime > 0;

        backdrop.classList.remove("active");
        document.body.classList.remove("video-playback-active", "ambient-cinema-center");
        stopCinemaAmbilight();
        if (theaterDialog) theaterDialog.classList.remove("video-inwindow-fullscreen");
        if (fsExpandIcon) fsExpandIcon.style.display = "inline";
        if (fsCompressIcon) fsCompressIcon.style.display = "none";
        if (fsText) fsText.textContent = "Plein écran";

        if (stopCompletely || !wasPlaying) {
            window.isVideoPlayingInBackground = false;
            currentModalVideoItem = null;
            window.currentModalVideoItem = null;
            cleanupVideoTransientListeners(videoPlayer);
            if (videoPlayer) {
                AudioFader.stop(videoPlayer);
                videoPlayer.pause();
                videoPlayer.removeAttribute("src");
                videoPlayer.load();
            }
            backdrop.style.display = "none";
            if (spinner) spinner.style.display = "none";
            if (window.AudioPlayer && !window.AudioPlayer.isUserPlaylistActive) {
                window.AudioPlayer.isPlaying = false;
                window.AudioPlayer.updatePlayStateUI();
            }
            if (window.AudioPlayer) {
                window.AudioPlayer.updateFloatingBarVisibility();
            }

            // Mettre à jour le bouton Mode Ambiance dans le header si plus d'audio en cours
            const ambHeaderBtn = document.getElementById("btn-ambient-mode");
            if (ambHeaderBtn && (!window.AudioPlayer || !window.AudioPlayer.isPlaying || !window.AudioPlayer.currentAlbum)) {
                ambHeaderBtn.style.display = "none";
            }

            if (typeof updateHeaderNowPlayingButton === "function") {
                updateHeaderNowPlayingButton();
            }

            if (typeof updateVideoToggleButtons === "function") {
                updateVideoToggleButtons();
            }

            _videoCloseTimerId = setTimeout(() => {
                _videoCloseTimerId = null;
                if (!backdrop.classList.contains("active")) {
                    backdrop.style.display = "none";
                }
                if (window.AmbientVisualizer && window.AmbientVisualizer.isActive) {
                    window.AmbientVisualizer.syncState();
                }
                if (dlAudioBtn) dlAudioBtn.style.display = "inline-flex";
                if (dlVideoBtn) dlVideoBtn.style.display = "inline-flex";
                if (extLink) extLink.style.display = "inline-flex";
            }, 200);
        } else {
            // Continuité audio en arrière-plan demandée par l'utilisateur !
            window.isVideoPlayingInBackground = true;
            window.currentModalVideoItem = currentModalVideoItem;
            backdrop.style.display = "none";

            // Afficher et mettre à jour la barre de contrôle flottante
            const bar = document.getElementById("persistent-player-bar");
            const miniTitle = document.getElementById("mini-player-title");
            const miniArtist = document.getElementById("mini-player-artist");
            const miniThumb = document.getElementById("mini-player-thumb");
            const miniPlayIcon = document.getElementById("mini-player-icon-play");
            const miniPauseIcon = document.getElementById("mini-player-icon-pause");

            if (bar) bar.style.display = "flex";
            if (miniTitle) miniTitle.textContent = currentModalVideoItem ? currentModalVideoItem.title : "Clip vidéo";
            if (miniArtist) miniArtist.textContent = `${(currentModalVideoItem && currentModalVideoItem.artist) || "Artiste"} • Clip Vidéo`;
            if (miniThumb) {
                miniThumb.src = (currentModalVideoItem && (currentModalVideoItem.cover_url || currentModalVideoItem.thumbnail_url || currentModalVideoItem.thumbnail)) || "/static/placeholder-cover.svg";
            }
            if (miniPlayIcon) miniPlayIcon.style.display = "none";
            if (miniPauseIcon) miniPauseIcon.style.display = "block";

            if (typeof updateVideoToggleButtons === "function") {
                updateVideoToggleButtons();
            }
            showToast("Lecture vidéo en arrière-plan (audio actif). Cliquez sur la barre pour rouvrir.", "info");
        }
    }

    function reopenVideoModal() {
        if (!currentModalVideoItem || !videoPlayer || !videoPlayer.src) return;
        window.isVideoPlayingInBackground = false;
        document.body.classList.add("video-playback-active");
        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");
        syncCinemaModeState();
        if (typeof updateVideoToggleButtons === "function") {
            updateVideoToggleButtons();
        }
    }

    window.closeVideoModal = closeVideoModal;
    window.reopenVideoModal = reopenVideoModal;

    if (closeBtn) closeBtn.addEventListener("click", () => closeVideoModal(false));
    if (cancelBtn) cancelBtn.addEventListener("click", () => closeVideoModal(true));

    // Plein écran dans la fenêtre (In-Window Fullscreen)
    if (fsBtn && theaterDialog) {
        fsBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const isFs = theaterDialog.classList.toggle("video-inwindow-fullscreen");
            if (fsExpandIcon) fsExpandIcon.style.display = isFs ? "none" : "inline";
            if (fsCompressIcon) fsCompressIcon.style.display = isFs ? "inline" : "none";
            if (fsText) fsText.textContent = isFs ? "Réduire" : "Plein écran";
            fsBtn.title = isFs ? "Quitter le plein écran fenêtre" : "Plein écran dans la fenêtre";
        });
    }

    // Bascule vers le Mode Ambiance
    if (ambientBtn) {
        ambientBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (theaterDialog) {
                theaterDialog.classList.remove("video-inwindow-fullscreen");
                if (fsExpandIcon) fsExpandIcon.style.display = "inline";
                if (fsCompressIcon) fsCompressIcon.style.display = "none";
                if (fsText) fsText.textContent = "Plein écran";
            }
            if (window.AmbientVisualizer) {
                window.AmbientVisualizer.enter();
            }
        });
    }

    // Clic sur le cadre vidéo en Mode Ambiance : bascule fluide Vignette (PiP) <-> Grand Format Cinéma (center)
    if (theaterDialog) {
        theaterDialog.addEventListener("click", (e) => {
            if (e.target.closest(".video-ambient-nav") || e.target.closest(".btn-ambient-arrow")) {
                return;
            }
            if (document.body.classList.contains("ambient-mode-active")) {
                e.stopPropagation();
                if (currentAmbientPos === "center") {
                    setAmbientPosition(lastAmbientPipPos || "bottom-center", true);
                } else {
                    lastAmbientPipPos = currentAmbientPos;
                    setAmbientPosition("center", true);
                }
                if (window.AmbientVisualizer && typeof window.AmbientVisualizer.handleUserActivity === "function") {
                    window.AmbientVisualizer.handleUserActivity();
                }
            }
        });
    }

    backdrop.addEventListener("click", (e) => {
        if (!document.body.classList.contains("ambient-mode-active") && e.target === backdrop) {
            closeVideoModal(false);
        }
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            if (theaterDialog && theaterDialog.classList.contains("video-inwindow-fullscreen")) {
                theaterDialog.classList.remove("video-inwindow-fullscreen");
                if (fsExpandIcon) fsExpandIcon.style.display = "inline";
                if (fsCompressIcon) fsCompressIcon.style.display = "none";
                if (fsText) fsText.textContent = "Plein écran";
                e.stopPropagation();
                return;
            }
            if (backdrop.classList.contains("active") && !document.body.classList.contains("ambient-mode-active")) {
                e.preventDefault();
                e.stopPropagation();
                closeVideoModal(false);
            }
        }
    });

    if (videoPlayer) {
        videoPlayer.addEventListener("canplay", () => {
            if (spinner) spinner.style.display = "none";
        });
        videoPlayer.addEventListener("playing", () => {
            if (spinner) spinner.style.display = "none";
        });
        videoPlayer.addEventListener("waiting", () => {
            if (spinner && backdrop.classList.contains("active")) {
                spinner.style.display = "flex";
            }
        });
        videoPlayer.addEventListener("error", () => {
            // Ignorer les erreurs fantômes déclenchées lors du nettoyage removeAttribute("src") + load()
            const activeSrc = videoPlayer.getAttribute("src");
            if (!activeSrc || (!currentModalVideoItem && !window.currentModalVideoItem)) {
                return;
            }
            const failedTitle = (currentModalVideoItem && currentModalVideoItem.title) || "Vidéo";
            if (spinner) spinner.style.display = "none";
            if (typeof showToast === "function") {
                showToast(`Impossible de lire « ${failedTitle} » (fichier absent ou illisible).`, "warning", 4500);
            }
            closeVideoModal(true);
        });
        // Enchaînement automatique : playlist mixte, reprise audio ou clips aléatoires
        videoPlayer.addEventListener("ended", () => {
            if (!window.currentVideoPlayLogged && currentModalVideoItem) {
                window.currentVideoPlayLogged = true;
                fetch("/api/stats/track-played", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        path: currentModalVideoItem.rel_path || currentModalVideoItem.path || "",
                        title: currentModalVideoItem.title || "",
                        artist: currentModalVideoItem.artist || "",
                        album: "Clip Vidéo",
                        genre: "Clip",
                        duration: videoPlayer.duration || currentModalVideoItem.duration || 0,
                        type: "video"
                    })
                }).catch(() => {});
            }

            if (typeof window.updateScreenWakeLock === "function") {
                window.updateScreenWakeLock();
            }

            // Priorité 1 : Nous écoutions de la musique avant le lancement du clip vidéo -> reprise automatique !
            if (window._savedAudioStateBeforeVideo && window._savedAudioStateBeforeVideo.hadAudio) {
                resumeAudioAfterVideo();
                return;
            }

            // Priorité 2 : Playlist utilisateur active, Album en cours ou File d'attente utilisateur
            const ap = window.AudioPlayer;
            if (ap && (ap.isUserPlaylistActive || (ap.playlist && ap.playlist.length > 1) || (ap.userQueue && ap.userQueue.length > 0) || ap.currentTrackIsFromQueue)) {
                backdrop.classList.remove("active");
                backdrop.style.display = "none";
                document.body.classList.remove("video-playback-active");
                if (theaterDialog) theaterDialog.classList.remove("video-inwindow-fullscreen");
                window.isVideoPlayingInBackground = false;
                currentModalVideoItem = null;
                window.currentModalVideoItem = null;
                if (videoPlayer) {
                    AudioFader.stop(videoPlayer);
                    videoPlayer.pause();
                    videoPlayer.removeAttribute("src");
                    videoPlayer.load();
                }
                if (spinner) spinner.style.display = "none";
                ap.playNext();
                return;
            }

            // Priorité 3 : Aucune lecture audio n'était en cours au lancement -> enchaîner les clips vidéo aléatoirement !
            const curItem = currentModalVideoItem;
            const curPath = (curItem && (curItem.rel_path || curItem.path || curItem.filepath)) || "";
            const isLongForm = isLongFormVideo(curItem);

            if (!isLongForm) {
                playNextRandomVideoClip(curPath);
            } else {
                closeVideoModal(true);
            }
        });
        // Synchronisation du scrubber en Mode Ambiance et barre flottante arrière-plan
        videoPlayer.addEventListener("timeupdate", () => {
            const cur = videoPlayer.currentTime || 0;
            const dur = videoPlayer.duration || 0;

            if (!window.currentVideoPlayLogged && currentModalVideoItem && !videoPlayer.paused && (cur >= 10 || (dur > 0 && cur / dur >= 0.5))) {
                window.currentVideoPlayLogged = true;
                fetch("/api/stats/track-played", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        path: currentModalVideoItem.rel_path || currentModalVideoItem.path || "",
                        title: currentModalVideoItem.title || "",
                        artist: currentModalVideoItem.artist || "",
                        album: "Clip Vidéo",
                        genre: "Clip",
                        duration: dur || currentModalVideoItem.duration || 0,
                        type: "video"
                    })
                }).catch(() => {});
            }

            if (window.isVideoPlayingInBackground) {
                const curTimeEl = document.getElementById("mini-player-time-current");
                const totalTimeEl = document.getElementById("mini-player-time-total");
                const seekBar = document.getElementById("mini-player-seek-bar");
                if (curTimeEl && window.AudioPlayer) curTimeEl.textContent = window.AudioPlayer.formatTime(cur);
                if (totalTimeEl && window.AudioPlayer) totalTimeEl.textContent = window.AudioPlayer.formatTime(dur);
                if (seekBar && dur > 0 && !seekBar.matches(":active")) {
                    seekBar.value = (cur / dur) * 100;
                }
            }

            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && currentModalVideoItem) {
                const curTimeEl = document.getElementById("ambient-time-current");
                const totalTimeEl = document.getElementById("ambient-time-total");
                const seekBar = document.getElementById("ambient-seek-bar");
                if (curTimeEl && window.AudioPlayer) curTimeEl.textContent = window.AudioPlayer.formatTime(cur);
                if (totalTimeEl && window.AudioPlayer) totalTimeEl.textContent = window.AudioPlayer.formatTime(dur);
                if (seekBar && dur > 0 && !seekBar.matches(":active")) {
                    seekBar.value = (cur / dur) * 100;
                }
            }
        });
        videoPlayer.addEventListener("play", () => {
            VideoAudioManager.init(videoPlayer);
            VideoAudioManager.resume();

            if (window.isVideoPlayingInBackground) {
                const playIcon = document.getElementById("mini-player-icon-play");
                const pauseIcon = document.getElementById("mini-player-icon-pause");
                if (playIcon) playIcon.style.display = "none";
                if (pauseIcon) pauseIcon.style.display = "block";
            }

            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && currentModalVideoItem) {
                const playIcon = document.getElementById("ambient-icon-play");
                const pauseIcon = document.getElementById("ambient-icon-pause");
                if (playIcon) playIcon.style.display = "none";
                if (pauseIcon) pauseIcon.style.display = "block";
            }

            if (typeof window.updateScreenWakeLock === "function") {
                window.updateScreenWakeLock();
            }
            syncCinemaModeState();
        });
        videoPlayer.addEventListener("pause", () => {
            if (window.isVideoPlayingInBackground) {
                const playIcon = document.getElementById("mini-player-icon-play");
                const pauseIcon = document.getElementById("mini-player-icon-pause");
                if (playIcon) playIcon.style.display = "block";
                if (pauseIcon) pauseIcon.style.display = "none";
            }

            if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && currentModalVideoItem) {
                const playIcon = document.getElementById("ambient-icon-play");
                const pauseIcon = document.getElementById("ambient-icon-pause");
                if (playIcon) playIcon.style.display = "block";
                if (pauseIcon) pauseIcon.style.display = "none";
            }

            if (typeof window.updateScreenWakeLock === "function") {
                window.updateScreenWakeLock();
            }
            syncCinemaModeState();
        });
    }

    if (dlAudioBtn) {
        dlAudioBtn.addEventListener("click", async () => {
            if (!currentModalVideoItem) return;
            const origHtml = dlAudioBtn.innerHTML;
            const fmt = currentConfig.default_format || (document.getElementById("format-select") ? document.getElementById("format-select").value : "m4a");
            await downloadItemFromSearch(currentModalVideoItem.url, currentModalVideoItem.title, fmt, dlAudioBtn, origHtml);
        });
    }

    if (dlVideoBtn) {
        dlVideoBtn.addEventListener("click", async () => {
            if (!currentModalVideoItem) return;
            const origHtml = dlVideoBtn.innerHTML;
            await downloadItemFromSearch(currentModalVideoItem.url, currentModalVideoItem.title, "mp4", dlVideoBtn, origHtml);
        });
    }

    if (typeof updateVideoToggleButtons === "function") {
        updateVideoToggleButtons();
    }
}

function syncAudioPlayerWithVideo(item) {
    if (!window.AudioPlayer || !item) return;
    const ap = window.AudioPlayer;
    ap.isPlaying = true;

    const vidPath = item.path || item.rel_path || item.filepath || "";
    const kind = _getVideoKind(item);
    const isConc = (kind === "concert");
    const isSpec = (kind === "spectacle");
    const fallbackLabel = isSpec ? "Spectacle" : (isConc ? "Concert Vidéo" : "Clip Vidéo");
    const formatLabel = isSpec ? "SPECTACLE" : (isConc ? "CONCERT" : "VIDÉO");
    const thumb = item.thumbnail || item.thumbnail_url || item.cover_url || "/static/placeholder-cover.svg";

    // Vérifier si cette vidéo fait déjà partie de la playlist ou de l'album actif en cours de lecture
    const curPTrack = (ap.playlist && ap.currentIndex >= 0 && ap.playlist[ap.currentIndex]) ? ap.playlist[ap.currentIndex] : null;
    const itemPath = String(vidPath).replace(/\\/g, "/").toLowerCase();
    const curTrackPath = curPTrack ? String(curPTrack.path || curPTrack.filepath || curPTrack.rel_path || "").replace(/\\/g, "/").toLowerCase() : "";

    const inActivePlaylist = Boolean(
        item.isPlaylistTrack ||
        (curPTrack && (
            (curPTrack.title && item.title && curPTrack.title.trim().toLowerCase() === item.title.trim().toLowerCase()) ||
            (itemPath && curTrackPath && (itemPath === curTrackPath || itemPath.endsWith(curTrackPath) || curTrackPath.endsWith(itemPath)))
        ))
    );

    if (inActivePlaylist && curPTrack) {
        ap.updateCurrentTrackUI(curPTrack);
        ap.updateDisplayedAlbumUI();
        ap.renderPlayerTab();
        ap.updatePlayStateUI();
        return;
    }

    const videoTrack = {
        title: item.title || fallbackLabel,
        artist: item.artist || "Artiste inconnu",
        album: item.album || fallbackLabel,
        cover_url: thumb,
        thumbnail_url: thumb,
        is_video: true,
        video_type: kind,
        is_concert: isConc,
        is_spectacle: isSpec,
        filepath: vidPath,
        path: vidPath,
        rel_path: item.rel_path || vidPath,
        duration_seconds: Number(item.duration ?? item.duration_seconds ?? 0) || 0,
        id: item.id || item.video_id || "",
        format: formatLabel
    };

    ap.currentAlbum = {
        title: item.title || fallbackLabel,
        artist: item.artist || "Artiste inconnu",
        cover_url: thumb,
        thumbnail_url: thumb,
        is_video: true,
        video_type: kind,
        is_concert: isConc,
        is_spectacle: isSpec,
        is_online: Boolean(item.is_online || (!vidPath && item.url)),
        path: vidPath || "video_standalone",
        year: item.year || ""
    };
    ap.activeAlbumPath = ap.currentAlbum.path;
    ap.playlist = [videoTrack];
    ap.activePlaylist = [videoTrack];
    ap.currentIndex = 0;
    ap.playbackContext = {
        album: ap.currentAlbum,
        playlist: [videoTrack],
        currentIndex: 0
    };
    if (typeof ap.recordPlaybackOrigin === "function") {
        ap.recordPlaybackOrigin("video");
    }
    ap.updateDisplayedAlbumUI();
    ap.updateCurrentTrackUI(videoTrack);
    ap.renderPlayerTab();
    ap.updatePlayStateUI();
}

function openVideoModal(item) {
    const backdrop = document.getElementById("video-modal-backdrop");
    const titleEl = document.getElementById("video-modal-title");
    const artistEl = document.getElementById("video-modal-artist");
    const videoPlayer = document.getElementById("video-modal-player");
    const spinner = document.getElementById("video-modal-spinner");
    const spinnerText = document.getElementById("video-modal-spinner-text");
    const extLink = document.getElementById("video-modal-external-link");
    const dlAudioBtn = document.getElementById("video-modal-dl-audio-btn");
    const dlVideoBtn = document.getElementById("video-modal-dl-video-btn");

    if (!backdrop || !item) return;

    // Si la même vidéo en ligne est déjà chargée, réafficher sans recharger le flux pour éviter toute coupure audio
    const isSameActiveOnlineVideo = currentModalVideoItem && (
        (item.id && currentModalVideoItem.id && item.id === currentModalVideoItem.id) ||
        (item.url && currentModalVideoItem.url && item.url === currentModalVideoItem.url) ||
        (item.title && currentModalVideoItem.title && item.title === currentModalVideoItem.title && item.artist === currentModalVideoItem.artist)
    );

    if (isSameActiveOnlineVideo && videoPlayer && videoPlayer.src) {
        window.isVideoPlayingInBackground = false;
        document.body.classList.add("video-playback-active");
        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");
        syncCinemaModeState();
        if (videoPlayer.paused) {
            videoPlayer.play().catch(e => console.warn(e));
        }
        if (typeof updateVideoToggleButtons === "function") {
            updateVideoToggleButtons();
        }
        return;
    }

    if (!item.isPlaylistTrack && window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
        window.LocalMixManager.confirmInterruptIfNeeded(() => openVideoModal(item));
        return;
    }

    currentModalVideoItem = item;
    window.currentModalVideoItem = item;
    window.isVideoPlayingInBackground = false;
    const savedAmbientPos = localStorage.getItem("ytm_ambient_video_pos") || "bottom-center";
    // Sauvegarde de l'état audio avant lancement de la vidéo (si clip indépendant)
    if (!item.isPlaylistTrack) {
        captureAudioStateBeforeVideo();
    }

    // Pause de l'audio et arrêt propre de la Radio Web si active
    cleanupVideoTransientListeners(videoPlayer);
    stopRadioAndAudioForVideo();

    syncAudioPlayerWithVideo(item);

    if (titleEl) titleEl.textContent = item.title || "Clip vidéo";
    if (artistEl) artistEl.textContent = item.artist || "Artiste inconnu";
    const tagArtistBtnOnline = document.getElementById("video-modal-tag-artist-btn");
    if (tagArtistBtnOnline) tagArtistBtnOnline.style.display = "none";

    if (dlAudioBtn) dlAudioBtn.style.display = "inline-flex";
    if (dlVideoBtn) dlVideoBtn.style.display = "inline-flex";
    if (extLink) extLink.style.display = "inline-flex";

    let videoId = item.id || "";
    if (!videoId && item.url) {
        const match = item.url.match(/[?&]v=([^&]+)/);
        if (match) videoId = match[1];
    }

    // Mise à jour du lien externe
    if (extLink) {
        const ytUrl = item.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : "#");
        extLink.href = ytUrl;
    }

    if (videoPlayer && videoId) {
        if (spinner) {
            spinner.style.display = "flex";
            if (spinnerText) spinnerText.textContent = "Connexion au flux vidéo haute qualité...";
        }
        videoPlayer.src = `/api/video/stream?id=${encodeURIComponent(videoId)}`;
        const targetOutputDevice = (window.AudioPlayer && window.AudioPlayer.audioOutputDeviceId)
            ? window.AudioPlayer.audioOutputDeviceId
            : localStorage.getItem("ytm_audio_output_device");
        const targetSinkId = (targetOutputDevice === "default" || !targetOutputDevice ? "" : targetOutputDevice);
        if (typeof videoPlayer.setSinkId === "function") {
            videoPlayer.setSinkId(targetSinkId).catch(err => console.warn("[openVideoModal] videoPlayer.setSinkId error:", err));
        }
        videoPlayer.load();
        VideoAudioManager.init(videoPlayer);
        const targetVol = (videoPlayer.dataset.normalVolume ? parseFloat(videoPlayer.dataset.normalVolume) : (videoPlayer.volume || 1));
        AudioFader.fadeIn(videoPlayer, targetVol, 500);
        videoPlayer.play().catch(e => {
            console.warn("Lecture automatique vidéo différée:", e);
        });
    } else if (videoPlayer) {
        videoPlayer.removeAttribute("src");
        if (spinner) spinner.style.display = "none";
    }

    // Activer l'affichage Grand Théâtre
    document.body.classList.add("video-playback-active");

    backdrop.style.display = "flex";
    void backdrop.offsetWidth;
    backdrop.classList.add("active");
}

function openLocalVideoModal(item) {
    const backdrop = document.getElementById("video-modal-backdrop");
    const titleEl = document.getElementById("video-modal-title");
    const artistEl = document.getElementById("video-modal-artist");
    const videoPlayer = document.getElementById("video-modal-player");
    const spinner = document.getElementById("video-modal-spinner");
    const spinnerText = document.getElementById("video-modal-spinner-text");
    const extLink = document.getElementById("video-modal-external-link");
    const dlAudioBtn = document.getElementById("video-modal-dl-audio-btn");
    const dlVideoBtn = document.getElementById("video-modal-dl-video-btn");

    if (!backdrop || !item) return;

    // Si la même vidéo locale est déjà active/en arrière-plan, réafficher sans recharger le flux (0ms coupure de son !)
    const isSameActiveLocalVideo = currentModalVideoItem && (
        (item.rel_path && (item.rel_path === currentModalVideoItem.rel_path || item.rel_path === currentModalVideoItem.path)) ||
        (item.path && (item.path === currentModalVideoItem.path || item.path === currentModalVideoItem.rel_path)) ||
        (item.filepath && (item.filepath === currentModalVideoItem.filepath || item.filepath === currentModalVideoItem.path)) ||
        (item.id && currentModalVideoItem.id && item.id === currentModalVideoItem.id) ||
        (item.title && currentModalVideoItem.title && item.title === currentModalVideoItem.title && item.artist === currentModalVideoItem.artist)
    );

    if (isSameActiveLocalVideo && videoPlayer && videoPlayer.src) {
        window.isVideoPlayingInBackground = false;
        document.body.classList.add("video-playback-active");
        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");
        syncCinemaModeState();
        if (videoPlayer.paused) {
            videoPlayer.play().catch(e => console.warn(e));
        }
        if (typeof updateVideoToggleButtons === "function") {
            updateVideoToggleButtons();
        }
        return;
    }

    if (!item.isPlaylistTrack && window.LocalMixManager && window.LocalMixManager.isActiveMixSession()) {
        window.LocalMixManager.confirmInterruptIfNeeded(() => openLocalVideoModal(item));
        return;
    }

    currentModalVideoItem = item;
    window.currentModalVideoItem = item;
    window.isVideoPlayingInBackground = false;
    window.currentVideoPlayLogged = false;
    const savedAmbientPos = localStorage.getItem("ytm_ambient_video_pos") || "bottom-center";
    if (window.setVideoAmbientPosition) window.setVideoAmbientPosition(savedAmbientPos, false);

    // Sauvegarde de l'état audio avant lancement de la vidéo (si clip indépendant)
    if (!item.isPlaylistTrack) {
        captureAudioStateBeforeVideo();
    }

    // Pause audio et arrêt propre de la Radio Web (zéro double lecture simultanée)
    cleanupVideoTransientListeners(videoPlayer);
    if (window.AudioGapless) window.AudioGapless.cancel("video");
    if (window.AudioPlayer && typeof window.AudioPlayer.applyLufsForTrack === "function") {
        window.AudioPlayer.applyLufsForTrack(null);
    }
    stopRadioAndAudioForVideo();

    syncAudioPlayerWithVideo(item);

    const vidKind = _getVideoKind(item);
    const isConcert = (vidKind === "concert");
    const isSpectacle = (vidKind === "spectacle");

    const typeBadge = document.getElementById("video-modal-type-badge");
    if (typeBadge) {
        const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
        if (isSpectacle) {
            typeBadge.textContent = (tk && tk("ambient.spectacleBadge") !== "ambient.spectacleBadge") ? tk("ambient.spectacleBadge") : "Spectacle";
            typeBadge.className = "search-type-badge badge-spectacle";
        } else if (isConcert) {
            typeBadge.textContent = tk ? tk("ambient.concertBadge") : "Concert";
            typeBadge.className = "search-type-badge badge-concert";
        } else {
            typeBadge.textContent = tk ? tk("ambient.videoBadge") : "Vidéo";
            typeBadge.className = "search-type-badge badge-video";
        }
    }

    if (titleEl) titleEl.textContent = item.title || (isSpectacle ? "Spectacle" : (isConcert ? "Concert vidéo" : "Clip vidéo"));
    if (artistEl) artistEl.textContent = item.artist || "Artiste inconnu";

    const tagArtistBtn = document.getElementById("video-modal-tag-artist-btn");
    const isUnknown = (window.AudioPlayer && typeof window.AudioPlayer.isUnknownArtist === "function")
        ? window.AudioPlayer.isUnknownArtist(item.artist)
        : (!item.artist || ["artiste inconnu", "unknown artist", "divers", "clips divers"].includes(String(item.artist).trim().toLowerCase()));

    if (tagArtistBtn) {
        if (isUnknown) {
            tagArtistBtn.style.display = "inline-flex";
            tagArtistBtn.onclick = (e) => {
                e.stopPropagation();
                if (window.AudioPlayer && typeof window.AudioPlayer.sendVideoToTagEditor === "function") {
                    window.AudioPlayer.sendVideoToTagEditor(item);
                }
            };
        } else {
            tagArtistBtn.style.display = "none";
            tagArtistBtn.onclick = null;
        }
    }

    // Mode local : masquer les boutons de download (l'extraction audio se fait directement depuis la vignette)
    if (dlAudioBtn) dlAudioBtn.style.display = "none";
    if (dlVideoBtn) dlVideoBtn.style.display = "none";
    if (extLink) extLink.style.display = "none";

    if (videoPlayer) {
        if (spinner) {
            spinner.style.display = "flex";
            if (spinnerText) spinnerText.textContent = isSpectacle ? "Lecture du spectacle..." : (isConcert ? "Lecture du concert vidéo..." : "Lecture du clip vidéo local...");
        }
        let vidPath = item.rel_path || item.path || item.filepath || "";
        if (!vidPath && (item.thumbnail || item.thumbnail_url || item.cover_url)) {
            const targetUrl = item.thumbnail || item.thumbnail_url || item.cover_url || "";
            if (targetUrl.includes("path=")) {
                try {
                    const m = targetUrl.match(/[?&]path=([^&]+)/);
                    if (m && m[1]) vidPath = decodeURIComponent(m[1]);
                } catch (e) {}
            }
        }
        const streamUrl = `/api/videos/stream?path=${encodeURIComponent(vidPath)}`;
        videoPlayer.src = streamUrl;
        const targetOutputDevice = (window.AudioPlayer && window.AudioPlayer.audioOutputDeviceId)
            ? window.AudioPlayer.audioOutputDeviceId
            : localStorage.getItem("ytm_audio_output_device");
        const targetSinkId = (targetOutputDevice === "default" || !targetOutputDevice ? "" : targetOutputDevice);
        if (typeof videoPlayer.setSinkId === "function") {
            videoPlayer.setSinkId(targetSinkId).catch(err => console.warn("[openLocalVideoModal] videoPlayer.setSinkId error:", err));
        }
        videoPlayer.load();
        VideoAudioManager.init(videoPlayer);
        const targetVol = (videoPlayer.dataset.normalVolume ? parseFloat(videoPlayer.dataset.normalVolume) : (videoPlayer.volume || 1));
        AudioFader.fadeIn(videoPlayer, targetVol, 500);

        // Gestion de la reprise de lecture pour les concerts & vidéos longues
        const resumeKey = 'ytm_resume_vid_' + (item.rel_path || item.path || item.id || item.video_id || item.title);
        const savedTime = parseFloat(localStorage.getItem(resumeKey) || '0');

        const onLoadedMeta = () => {
            if (savedTime > 15 && (!videoPlayer.duration || savedTime < (videoPlayer.duration - 30))) {
                videoPlayer.currentTime = savedTime;
                showToast(`Reprise de la lecture à ${formatTime(savedTime)}`, "info");
            }
            videoPlayer.removeEventListener("loadedmetadata", onLoadedMeta);
            if (videoPlayer._resumeLoadedMetaHandler === onLoadedMeta) {
                videoPlayer._resumeLoadedMetaHandler = null;
            }
        };
        videoPlayer._resumeLoadedMetaHandler = onLoadedMeta;
        videoPlayer.addEventListener("loadedmetadata", onLoadedMeta);

        if (videoPlayer._resumeTimeUpdateHandler) {
            videoPlayer.removeEventListener("timeupdate", videoPlayer._resumeTimeUpdateHandler);
        }
        let lastSaveTime = 0;
        videoPlayer._resumeTimeUpdateHandler = () => {
            const now = Date.now();
            if (now - lastSaveTime > 3000 && videoPlayer.currentTime > 10) {
                lastSaveTime = now;
                if (videoPlayer.duration && videoPlayer.currentTime >= videoPlayer.duration - 30) {
                    localStorage.removeItem(resumeKey);
                } else {
                    localStorage.setItem(resumeKey, videoPlayer.currentTime);
                }
            }
        };
        videoPlayer.addEventListener("timeupdate", videoPlayer._resumeTimeUpdateHandler);

        videoPlayer.play().catch(e => {
            console.warn("Lecture vidéo locale différée:", e);
        });
    }

    // Activer l'affichage Grand Théâtre
    document.body.classList.add("video-playback-active");

    backdrop.style.display = "flex";
    void backdrop.offsetWidth;
    backdrop.classList.add("active");
    updateVideoToggleButtons();
}

function updateVideoToggleButtons() {
    const videoPlayer = document.getElementById("video-modal-player");
    const backdrop = document.getElementById("video-modal-backdrop");
    const miniBtn = document.getElementById("mini-player-video-toggle-btn");
    const ambientBtn = document.getElementById("ambient-video-toggle-btn");

    const hasActiveVideo = Boolean(
        (window.currentModalVideoItem || currentModalVideoItem) &&
        videoPlayer &&
        (videoPlayer.src || videoPlayer.srcObject) &&
        !videoPlayer.ended
    );

    const isAmbient = document.body.classList.contains("ambient-mode-active");
    const isVideoVisible = isAmbient
        ? !document.body.classList.contains("ambient-video-hidden")
        : Boolean(backdrop && backdrop.classList.contains("active"));

    const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
    const buttons = [miniBtn, ambientBtn].filter(Boolean);

    buttons.forEach(btn => {
        if (!hasActiveVideo) {
            btn.disabled = true;
            btn.classList.add("disabled");
            btn.classList.remove("video-active");
            btn.title = tk ? tk("ambient.noVideoPlaying") : "Aucune vidéo en cours de lecture";
            btn.style.opacity = "";
            btn.style.cursor = "not-allowed";
            btn.style.color = "";
        } else {
            btn.disabled = false;
            btn.classList.remove("disabled");
            btn.style.opacity = "1";
            btn.style.cursor = "pointer";
            if (isVideoVisible) {
                btn.classList.add("video-active");
                btn.title = tk ? tk("ambient.hideVideoScreen") : "Masquer l'affichage vidéo (continuer l'écoute sonore) [Raccourci: V]";
                btn.style.color = "";
            } else {
                btn.classList.remove("video-active");
                btn.title = tk ? tk("ambient.showVideoScreen") : "Afficher l'écran vidéo [Raccourci: V]";
                btn.style.color = "";
            }
        }
    });
    if (typeof window.syncVideoAmbientControls === "function") {
        window.syncVideoAmbientControls();
    }
}

function toggleVideoDisplay() {
    const videoPlayer = document.getElementById("video-modal-player");
    const backdrop = document.getElementById("video-modal-backdrop");
    const hasActiveVideo = Boolean(
        (window.currentModalVideoItem || currentModalVideoItem) &&
        videoPlayer &&
        videoPlayer.src
    );

    if (!hasActiveVideo) {
        if (typeof showToast === "function") {
            showToast("Aucune vidéo en cours de lecture", "info");
        }
        return;
    }

    const isAmbient = document.body.classList.contains("ambient-mode-active");

    if (isAmbient) {
        const isHidden = document.body.classList.toggle("ambient-video-hidden");
        if (typeof window.syncVideoAmbientControls === "function") {
            window.syncVideoAmbientControls();
        }
        if (typeof showToast === "function") {
            const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
            showToast(
                isHidden
                    ? (tk ? tk("ambient.videoToastHidden") : "Vignette vidéo masquée (audio actif)")
                    : (tk ? tk("ambient.videoToastShown") : "Vignette vidéo affichée"),
                "info"
            );
        }
    } else {
        const isModalVisible = backdrop && backdrop.classList.contains("active");
        if (isModalVisible) {
            if (typeof window.closeVideoModal === "function") {
                window.closeVideoModal(false);
            }
        } else {
            if (typeof window.reopenVideoModal === "function") {
                window.reopenVideoModal();
            }
        }
    }
    updateVideoToggleButtons();
}

// Exports globaux
window.VideoAudioManager = VideoAudioManager;
window.setupVideoModal = setupVideoModal;
window.closeVideoModal = window.closeVideoModal || function() {};
window.reopenVideoModal = window.reopenVideoModal || function() {};
window.syncAudioPlayerWithVideo = syncAudioPlayerWithVideo;
window.openVideoModal = openVideoModal;
window.openLocalVideoModal = openLocalVideoModal;
window.updateVideoToggleButtons = updateVideoToggleButtons;
window.toggleVideoDisplay = toggleVideoDisplay;

