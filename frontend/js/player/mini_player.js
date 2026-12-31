// =========================================================
// SoundStash v8.0 - Logique du Mini-Lecteur Flottant Compact
// =========================================================

(function () {
    const coverEl = document.getElementById("mp-cover");
    const titleEl = document.getElementById("mp-title");
    const artistEl = document.getElementById("mp-artist");
    const liveBadgeEl = document.getElementById("mp-live-badge");
    const iconPlayEl = document.getElementById("mp-icon-play");
    const iconPauseEl = document.getElementById("mp-icon-pause");
    const progressWrapEl = document.getElementById("mp-progress-wrap");
    const progressBarEl = document.getElementById("mp-progress-bar");
    const progressFillEl = document.getElementById("mp-progress-fill");
    const timeLabelEl = document.getElementById("mp-time-label");

    const btnPrev = document.getElementById("mp-btn-prev");
    const btnPlay = document.getElementById("mp-btn-play");
    const btnNext = document.getElementById("mp-btn-next");
    const btnRestore = document.getElementById("mp-btn-restore");
    const btnClose = document.getElementById("mp-btn-close");

    let currentState = {
        title: "",
        artist: "",
        coverUrl: "",
        isPlaying: false,
        isRadio: false,
        currentTime: 0,
        duration: 0,
        theme: "dark",
        lang: "fr"
    };

    function formatTime(sec) {
        const n = Number(sec);
        if (!Number.isFinite(n) || n < 0) return "0:00";
        const mins = Math.floor(n / 60);
        const secs = Math.floor(n % 60);
        return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
    }

    function sendCmd(cmd, payload = null) {
        if (window.electronAPI && typeof window.electronAPI.sendMiniCommand === "function") {
            window.electronAPI.sendMiniCommand(cmd, payload);
        }
    }

    function applyState(state) {
        if (!state || typeof state !== "object") return;
        currentState = { ...currentState, ...state };

        const theme = currentState.theme === "light" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", theme);

        const isEn = currentState.lang === "en";
        if (btnPrev) btnPrev.title = currentState.isRadio ? (isEn ? "Rewind 15s" : "Reculer de 15 s") : (isEn ? "Previous" : "Précédent");
        if (btnPlay) btnPlay.title = currentState.isPlaying ? "Pause" : (isEn ? "Play" : "Lecture");
        if (btnNext) btnNext.title = currentState.isRadio ? (isEn ? "Jump to Live" : "Revenir au direct") : (isEn ? "Next" : "Suivant");
        if (btnRestore) btnRestore.title = isEn ? "Restore main window" : "Restaurer la fenêtre principale";
        if (btnClose) btnClose.title = isEn ? "Hide mini-player to system tray" : "Masquer le mini-lecteur près de l'horloge";

        if (titleEl) {
            titleEl.textContent = currentState.title || "SoundStash";
        }
        if (artistEl) {
            artistEl.textContent = currentState.artist || (isEn ? "Ready to play" : "Prêt pour la lecture");
        }
        if (liveBadgeEl) {
            liveBadgeEl.style.display = currentState.isRadio ? "inline-block" : "none";
        }
        if (iconPlayEl && iconPauseEl) {
            iconPlayEl.style.display = currentState.isPlaying ? "none" : "block";
            iconPauseEl.style.display = currentState.isPlaying ? "block" : "none";
        }
        if (coverEl) {
            const targetSrc = currentState.coverUrl || "/static/placeholder-cover.svg";
            if (coverEl.dataset.lastSrc !== targetSrc) {
                coverEl.dataset.lastSrc = targetSrc;
                coverEl.src = targetSrc;
            }
        }
        if (progressWrapEl && progressFillEl && timeLabelEl) {
            progressWrapEl.classList.toggle("is-radio", Boolean(currentState.isRadio));
            if (currentState.isRadio) {
                progressFillEl.style.width = "100%";
                timeLabelEl.textContent = "LIVE";
            } else {
                const dur = Number(currentState.duration || 0);
                const rawCur = Number(currentState.currentTime || 0);
                const cur = (Number.isFinite(dur) && dur > 0) ? Math.min(rawCur, dur) : rawCur;
                const pct = (Number.isFinite(dur) && dur > 0) ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
                progressFillEl.style.width = `${pct.toFixed(1)}%`;
                if (progressBarEl) progressBarEl.setAttribute("aria-valuenow", String(Math.round(pct)));
                timeLabelEl.textContent = formatTime(cur);
            }
        }
    }

    if (coverEl) {
        coverEl.addEventListener("error", () => {
            if (!coverEl.src.endsWith("/static/placeholder-cover.svg")) {
                coverEl.src = "/static/placeholder-cover.svg";
            }
        });
    }

    if (btnPrev) btnPrev.addEventListener("click", () => sendCmd("prev"));
    if (btnPlay) btnPlay.addEventListener("click", () => sendCmd("play-pause"));
    if (btnNext) btnNext.addEventListener("click", () => sendCmd("next"));
    if (btnRestore) btnRestore.addEventListener("click", () => sendCmd("show-main"));
    if (btnClose) btnClose.addEventListener("click", () => sendCmd("close-mini"));

    if (progressBarEl) {
        progressBarEl.addEventListener("click", (ev) => {
            if (currentState.isRadio) return;
            const rect = progressBarEl.getBoundingClientRect();
            if (!rect || rect.width <= 0) return;
            const pct = Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100));
            sendCmd("seek-percent", pct);
        });
    }

    if (window.electronAPI && typeof window.electronAPI.onMiniStateUpdate === "function") {
        window.electronAPI.onMiniStateUpdate((state) => applyState(state));
    }
})();
