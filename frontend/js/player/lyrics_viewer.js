// =========================================================
// SoundStash v8.0 - Lecteur de Paroles Locales (.lrc & tags embarqués)
// Panneau dédié dans le lecteur principal (jamais dans le Mode Ambiance).
// Synchronisation temps réel + clic sur une ligne pour seeker.
// =========================================================

(function () {
    const MAX_CACHE_ENTRIES = 100;
    const MANUAL_SCROLL_GRACE_MS = 3000;
    const VIDEO_EXT_RE = /\.(mp4|mkv|webm|avi|mov)$/i;

    function tKey(key, fallback) {
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key);
            if (val && val !== key) return val;
        }
        return fallback;
    }

    const LyricsViewer = {
        isOpen: false,
        currentPath: "",
        currentTrack: null,
        currentData: null,
        activeLineIndex: -1,
        _cache: new Map(),
        _reqSeq: 0,
        _userScrolledAt: 0,
        _initialized: false,

        init() {
            if (this._initialized) return;
            this._initialized = true;

            const btn = document.getElementById("mini-player-lyrics-btn");
            if (btn) {
                btn.addEventListener("click", () => this.toggle());
            }

            const closeBtn = document.getElementById("lyrics-drawer-close-btn");
            if (closeBtn) {
                closeBtn.addEventListener("click", () => this.close());
            }

            const body = document.getElementById("lyrics-drawer-body");
            if (body) {
                body.addEventListener("wheel", () => {
                    this._userScrolledAt = Date.now();
                }, { passive: true });
                body.addEventListener("touchmove", () => {
                    this._userScrolledAt = Date.now();
                }, { passive: true });
            }

            document.addEventListener("keydown", (ev) => {
                if (ev.key === "Escape" && this.isOpen) {
                    this.close();
                }
            });
        },

        _isLocalAudioTrack(track) {
            if (!track || typeof track !== "object") return false;
            if (window.AudioPlayer && window.AudioPlayer.isRadioPlaying) return false;
            if (track.type === "video" || track.is_video || track.is_concert) return false;
            const rawPath = String(track.filepath || track.path || "").trim();
            if (!rawPath || VIDEO_EXT_RE.test(rawPath)) return false;
            const streamUrl = String(track.stream_url || "").trim();
            if (streamUrl && !streamUrl.includes("/api/audio/stream-local") && /^https?:\/\/|^\/api\/stream\b/i.test(streamUrl)) {
                return false;
            }
            return true;
        },

        _cacheSet(key, value) {
            if (this._cache.size >= MAX_CACHE_ENTRIES) {
                const oldestKey = this._cache.keys().next().value;
                if (oldestKey !== undefined) this._cache.delete(oldestKey);
            }
            this._cache.set(key, value);
        },

        _updateTriggerUI() {
            const btn = document.getElementById("mini-player-lyrics-btn");
            const dot = document.getElementById("mini-player-lyrics-dot");
            if (btn) {
                btn.classList.toggle("active", this.isOpen);
                btn.setAttribute("aria-pressed", String(this.isOpen));
            }
            if (dot) {
                const hasLyrics = Boolean(this.currentData && this.currentData.found);
                dot.style.display = hasLyrics ? "inline-block" : "none";
            }
        },

        open() {
            this.init();
            const panel = document.getElementById("lyrics-drawer-panel");
            if (!panel) return;
            this.isOpen = true;
            panel.classList.add("open");
            panel.setAttribute("aria-hidden", "false");
            this._updateTriggerUI();

            // Si une piste locale est déjà active sans chargement préalable, charger ses paroles
            const ap = window.AudioPlayer;
            const activeTrk = ap && (typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : ap.currentTrack);
            if (activeTrk && this._isLocalAudioTrack(activeTrk)) {
                const p = String(activeTrk.filepath || activeTrk.path || "").trim();
                if (p && p !== this.currentPath) {
                    this.loadForTrack(activeTrk);
                    return;
                }
            }
            this.render();
            if (ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                this.syncTime(ap.audio.currentTime, true);
            }
        },

        close() {
            const panel = document.getElementById("lyrics-drawer-panel");
            this.isOpen = false;
            if (panel) {
                panel.classList.remove("open");
                panel.setAttribute("aria-hidden", "true");
            }
            this._updateTriggerUI();
        },

        toggle() {
            if (this.isOpen) {
                this.close();
            } else {
                this.open();
            }
        },

        reset() {
            this._reqSeq += 1;
            this.currentPath = "";
            this.currentTrack = null;
            this.currentData = null;
            this.activeLineIndex = -1;
            this._updateTriggerUI();
            if (this.isOpen) {
                this.render();
            }
        },

        async loadForTrack(track) {
            this.init();
            this._reqSeq += 1;
            const reqSeq = this._reqSeq;

            if (!this._isLocalAudioTrack(track)) {
                this.currentPath = "";
                this.currentTrack = track || null;
                this.currentData = null;
                this.activeLineIndex = -1;
                this._updateTriggerUI();
                if (this.isOpen) this.render();
                return null;
            }

            const trackPath = String(track.filepath || track.path || "").trim();
            this.currentPath = trackPath;
            this.currentTrack = track;
            this.activeLineIndex = -1;

            if (this._cache.has(trackPath)) {
                this.currentData = this._cache.get(trackPath);
                this._updateTriggerUI();
                if (this.isOpen) {
                    this.render();
                    const ap = window.AudioPlayer;
                    if (ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                        this.syncTime(ap.audio.currentTime, true);
                    }
                }
                return this.currentData;
            }

            try {
                const res = await fetch(`/api/audio/lyrics?path=${encodeURIComponent(trackPath)}`);
                if (reqSeq !== this._reqSeq) return null;
                const data = res.ok
                    ? await res.json()
                    : { found: false, synced: false, source: "none", lines: [], plain_text: "" };
                this._cacheSet(trackPath, data);
                this.currentData = data;
                this._updateTriggerUI();
                if (this.isOpen) {
                    this.render();
                    const ap = window.AudioPlayer;
                    if (ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                        this.syncTime(ap.audio.currentTime, true);
                    }
                }
                return data;
            } catch (err) {
                if (reqSeq !== this._reqSeq) return null;
                this.currentData = { found: false, synced: false, source: "none", lines: [], plain_text: "" };
                this._updateTriggerUI();
                if (this.isOpen) this.render();
                return this.currentData;
            }
        },

        setLyricsDataForTesting(track, data) {
            this.currentTrack = track || null;
            this.currentPath = track ? String(track.filepath || track.path || "") : "";
            this.currentData = data || null;
            this.activeLineIndex = -1;
            this._updateTriggerUI();
            this.render();
        },

        render() {
            const titleEl = document.getElementById("lyrics-drawer-title");
            const subEl = document.getElementById("lyrics-drawer-subtitle");
            const badgeEl = document.getElementById("lyrics-source-badge");
            const bodyEl = document.getElementById("lyrics-drawer-body");
            if (!bodyEl) return;

            const trk = this.currentTrack;
            if (titleEl) {
                titleEl.textContent = (trk && trk.title) ? trk.title : tKey("lyrics.panelTitle", "Paroles");
            }
            if (subEl) {
                subEl.textContent = (trk && trk.artist) ? trk.artist : tKey("lyrics.localSubtitle", "Paroles locales hors-ligne");
            }

            const data = this.currentData;
            if (badgeEl) {
                if (data && data.found) {
                    badgeEl.textContent = data.synced
                        ? tKey("lyrics.badgeSynced", "Synchronisées")
                        : tKey("lyrics.badgeStatic", "Texte");
                    badgeEl.classList.add("visible");
                    badgeEl.classList.toggle("synced", Boolean(data.synced));
                } else {
                    badgeEl.textContent = "";
                    badgeEl.classList.remove("visible", "synced");
                }
            }

            bodyEl.innerHTML = "";

            if (data && data.found && data.synced && Array.isArray(data.lines) && data.lines.length > 0) {
                const list = document.createElement("div");
                list.className = "lyrics-lines-list";
                data.lines.forEach((line, idx) => {
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "lyrics-line";
                    btn.dataset.index = String(idx);
                    btn.dataset.time = String(line.time);
                    btn.textContent = line.text || "\u2022";
                    btn.addEventListener("click", () => this.seekToLine(idx));
                    list.appendChild(btn);
                });
                bodyEl.appendChild(list);
                return;
            }

            if (data && data.found && data.plain_text) {
                const pre = document.createElement("div");
                pre.className = "lyrics-plain-text";
                pre.textContent = data.plain_text;
                bodyEl.appendChild(pre);
                return;
            }

            // État vide propre (SVG icons.js, 0 emoji)
            const empty = document.createElement("div");
            empty.className = "lyrics-empty-state";

            const iconWrap = document.createElement("div");
            iconWrap.className = "lyrics-empty-icon";
            if (typeof window.getUiIconSvg === "function") {
                iconWrap.innerHTML = window.getUiIconSvg("lyrics", 32);
            }

            const emptyTitle = document.createElement("div");
            emptyTitle.className = "lyrics-empty-title";
            emptyTitle.textContent = tKey("lyrics.emptyTitle", "Aucune parole locale disponible");

            const emptyHint = document.createElement("div");
            emptyHint.className = "lyrics-empty-hint";
            emptyHint.textContent = tKey(
                "lyrics.emptyHint",
                "Placez un fichier .lrc du même nom à côté de la piste ou utilisez des tags de paroles embarqués (ID3, FLAC, M4A)."
            );

            empty.appendChild(iconWrap);
            empty.appendChild(emptyTitle);
            empty.appendChild(emptyHint);
            bodyEl.appendChild(empty);
        },

        findActiveLineIndex(currentTimeSec) {
            const data = this.currentData;
            if (!data || !data.found || !data.synced || !Array.isArray(data.lines) || data.lines.length === 0) {
                return -1;
            }
            const t = Number(currentTimeSec);
            if (!Number.isFinite(t) || t < 0) return -1;

            // Recherche binaire O(log n) pour trouver la dernière ligne <= t + 0.05s
            const lines = data.lines;
            let lo = 0;
            let hi = lines.length - 1;
            let ans = -1;
            const target = t + 0.05;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (lines[mid].time <= target) {
                    ans = mid;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            return ans;
        },

        syncTime(currentTimeSec, forceScroll = false) {
            if (!this.isOpen && !forceScroll) return this.activeLineIndex;
            const nextIdx = this.findActiveLineIndex(currentTimeSec);
            if (nextIdx === this.activeLineIndex && !forceScroll) return nextIdx;
            this.activeLineIndex = nextIdx;

            const bodyEl = document.getElementById("lyrics-drawer-body");
            if (!bodyEl) return nextIdx;
            const nodes = bodyEl.querySelectorAll(".lyrics-line");
            if (!nodes.length) return nextIdx;

            let activeEl = null;
            nodes.forEach((el, idx) => {
                const isAct = idx === nextIdx;
                el.classList.toggle("active", isAct);
                el.classList.toggle("past", nextIdx >= 0 && idx < nextIdx);
                if (isAct) activeEl = el;
            });

            if (activeEl && this.isOpen) {
                const recentlyScrolled = (Date.now() - this._userScrolledAt) < MANUAL_SCROLL_GRACE_MS;
                if (forceScroll || !recentlyScrolled) {
                    try {
                        activeEl.scrollIntoView({ behavior: "smooth", block: "center" });
                    } catch (e) {}
                }
            }
            return nextIdx;
        },

        seekToLine(index) {
            const data = this.currentData;
            if (!data || !data.synced || !Array.isArray(data.lines)) return false;
            const line = data.lines[index];
            if (!line || typeof line.time !== "number" || !Number.isFinite(line.time)) return false;

            const ap = window.AudioPlayer;
            if (ap && ap.audio) {
                try {
                    ap.audio.currentTime = Math.max(0, line.time);
                } catch (e) {}
                if (typeof ap.updateProgressUI === "function") {
                    ap.updateProgressUI();
                }
            }
            this._userScrolledAt = 0;
            this.syncTime(line.time, true);
            return true;
        },
    };

    window.LyricsViewer = LyricsViewer;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => LyricsViewer.init());
    } else {
        LyricsViewer.init();
    }
})();
