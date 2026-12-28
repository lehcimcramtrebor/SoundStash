// =========================================================
// SoundStash - Bande de Paroles Synchronisées Unifiée
// - Mode Normal & Mode Ambiance (même composant horizontal compact)
// - Cascade backend : Cache SQLite -> Local (.lrc/tags) -> LRCLIB
// - Offset individuel persistant (lyrics_offset_ms) par piste
// - Taille de police synchronisée (Petit / Moyen / Grand)
// - Synchro temps réel vers la Télécommande LAN
// =========================================================

(function () {
    const MAX_CACHE_ENTRIES = 120;
    const MANUAL_SCROLL_GRACE_MS = 3000;
    const OFFSET_STEP_MS = 100;
    const OFFSET_MIN_MS = -15000;
    const OFFSET_MAX_MS = 15000;
    const CONTROLS_IDLE_MS = 1800;
    const TOGGLE_TOAST_MS = 1500;
    const VIDEO_EXT_RE = /\.(mp4|mkv|webm|avi|mov)$/i;

    const LyricsViewer = {
        isOpen: false,
        enabled: true,
        ambientEnabled: true,
        onlineEnabled: true,
        fontSize: "medium",
        currentPath: "",
        currentTrackKey: "",
        currentTrack: null,
        currentData: null,
        offsetMs: 0,
        activeLineIndex: -1,
        _cache: new Map(),
        _reqSeq: 0,
        _userScrolledAt: 0,
        _offsetSaveTimer: null,
        _controlsHideTimer: null,
        _pointerOverControl: false,
        _toastHideTimer: null,
        _initialized: false,

        init() {
            if (this._initialized) return;
            this._initialized = true;

            const viewport = document.getElementById("lyrics-lines-viewport");
            if (viewport) {
                const markManualScroll = () => {
                    this._userScrolledAt = Date.now();
                };
                viewport.addEventListener("wheel", markManualScroll, { passive: true });
                viewport.addEventListener("touchmove", markManualScroll, { passive: true });
                viewport.addEventListener("pointerdown", markManualScroll, { passive: true });
            }

            const btnMinus = document.getElementById("btn-lyrics-offset-minus");
            const btnPlus = document.getElementById("btn-lyrics-offset-plus");
            const btnReset = document.getElementById("lyrics-offset-value");
            const btnShortcut = document.getElementById("lyrics-shortcut-badge");
            if (btnMinus) btnMinus.addEventListener("click", () => this.adjustOffsetMs(-OFFSET_STEP_MS));
            if (btnPlus) btnPlus.addEventListener("click", () => this.adjustOffsetMs(OFFSET_STEP_MS));
            if (btnReset) btnReset.addEventListener("click", () => this.setOffsetMs(0, true));
            if (btnShortcut) btnShortcut.addEventListener("click", () => this.toggleForCurrentMode(true));

            const bar = document.getElementById("lyrics-subtitle-bar");
            const hoverControls = document.getElementById("lyrics-hover-controls");
            if (bar) {
                const onMove = () => this.showControlsTemporarily(CONTROLS_IDLE_MS);
                bar.addEventListener("pointermove", onMove, { passive: true });
                bar.addEventListener("mousemove", onMove, { passive: true });
                bar.addEventListener("mouseleave", () => this.hideControls(true));
                [hoverControls, btnShortcut].forEach((ctrl) => {
                    if (!ctrl) return;
                    ctrl.addEventListener("mouseenter", () => {
                        this._pointerOverControl = true;
                        this._clearControlsHideTimer();
                        bar.classList.add("controls-visible");
                    });
                    ctrl.addEventListener("mouseleave", () => {
                        this._pointerOverControl = false;
                        this.showControlsTemporarily(CONTROLS_IDLE_MS);
                    });
                });
            }

            document.querySelectorAll(".lyrics-quick-size-btn").forEach((btn) => {
                btn.addEventListener("click", () => {
                    const sz = btn.getAttribute("data-size") || "medium";
                    this.setFontSize(sz, true);
                });
            });

            this._syncBarAttributes();
            this._updateOffsetUI();
            this._updateFontSizeUI();
        },

        _isSupportedAudioTrack(track) {
            if (!track || typeof track !== "object") return false;
            if (window.AudioPlayer && window.AudioPlayer.isRadioPlaying) return false;
            if (track.type === "video" || track.is_video || track.is_concert) return false;
            const rawPath = String(track.filepath || track.path || "").trim();
            if (rawPath && VIDEO_EXT_RE.test(rawPath)) return false;
            const title = String(track.title || "").trim();
            const vid = String(track.video_id || track.videoId || "").trim();
            return Boolean(rawPath || title || vid);
        },

        _buildLocalCacheKey(track) {
            if (!track || typeof track !== "object") return "";
            const rawPath = String(track.filepath || track.path || "").trim();
            if (rawPath) return "file:" + rawPath.toLowerCase();
            const vid = String(track.video_id || track.videoId || "").trim();
            if (vid) return "online:" + vid;
            const a = String(track.artist || "").trim().toLowerCase();
            const t = String(track.title || "").trim().toLowerCase();
            const al = String(track.album || track.origin_album || "").trim().toLowerCase();
            return (t || a) ? `meta:${a}|${t}|${al}` : "";
        },

        _cacheSet(key, value) {
            if (!key) return;
            if (this._cache.size >= MAX_CACHE_ENTRIES) {
                const oldestKey = this._cache.keys().next().value;
                if (oldestKey !== undefined) this._cache.delete(oldestKey);
            }
            this._cache.set(key, value);
        },

        clearMemoryCache() {
            this._cache.clear();
        },

        _syncBarAttributes() {
            const bar = document.getElementById("lyrics-subtitle-bar");
            if (!bar) return;
            bar.setAttribute("data-size", this.fontSize);
            bar.setAttribute("data-normal-enabled", this.enabled ? "true" : "false");
            bar.setAttribute("data-ambient-enabled", this.ambientEnabled ? "true" : "false");
        },

        _updateVisibility() {
            const bar = document.getElementById("lyrics-subtitle-bar");
            const hasLyrics = Boolean(
                this.currentData &&
                this.currentData.found &&
                ((this.currentData.synced && Array.isArray(this.currentData.lines) && this.currentData.lines.length > 0) ||
                    (typeof this.currentData.plain_text === "string" && this.currentData.plain_text.trim().length > 0))
            );
            this.isOpen = hasLyrics;
            if (!bar) return;
            this._syncBarAttributes();
            bar.classList.toggle("visible", hasLyrics);
            bar.setAttribute("aria-hidden", hasLyrics ? "false" : "true");
        },

        _updateOffsetUI() {
            const pill = document.getElementById("lyrics-offset-value");
            if (!pill) return;
            const n = Math.round(Number(this.offsetMs) || 0);
            pill.textContent = (n > 0 ? `+${n}` : String(n)) + " ms";
            pill.classList.toggle("non-zero", n !== 0);
        },

        _updateFontSizeUI() {
            this._syncBarAttributes();
            document.querySelectorAll(".lyrics-quick-size-btn").forEach((btn) => {
                const act = btn.getAttribute("data-size") === this.fontSize;
                btn.classList.toggle("active", act);
                btn.setAttribute("aria-pressed", act ? "true" : "false");
            });
            if (typeof window.syncLyricsSettingsFontSizeUI === "function") {
                window.syncLyricsSettingsFontSizeUI(this.fontSize);
            }
        },

        _notifyRemoteBridge() {
            if (window.RemoteBridge && window.RemoteBridge.enabled && typeof window.RemoteBridge.pushState === "function") {
                window.RemoteBridge.pushState(true);
            }
        },

        applySettings(opts = {}) {
            this.init();
            if (typeof opts.enabled === "boolean") this.enabled = opts.enabled;
            if (typeof opts.ambientEnabled === "boolean") this.ambientEnabled = opts.ambientEnabled;
            if (typeof opts.onlineEnabled === "boolean") this.onlineEnabled = opts.onlineEnabled;
            if (typeof opts.fontSize === "string") {
                const sz = opts.fontSize.trim().toLowerCase();
                if (sz === "small" || sz === "medium" || sz === "large") {
                    this.fontSize = sz;
                }
            }
            this._updateFontSizeUI();
            this._updateVisibility();
            const ap = window.AudioPlayer;
            if (this.isOpen && ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                this.syncTime(ap.audio.currentTime, true);
            }
        },

        setFontSize(size, persist = true) {
            this.init();
            const clean = ["small", "medium", "large"].includes(String(size || "").toLowerCase())
                ? String(size).toLowerCase()
                : "medium";
            this.fontSize = clean;
            this._updateFontSizeUI();
            const ap = window.AudioPlayer;
            if (this.isOpen && ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                this.syncTime(ap.audio.currentTime, true);
            }
            if (persist) {
                if (window.currentConfig) window.currentConfig.lyrics_font_size = clean;
                fetch("/api/config", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ lyrics_font_size: clean })
                }).catch(() => {});
            }
            return clean;
        },

        adjustOffsetMs(deltaMs) {
            return this.setOffsetMs((Number(this.offsetMs) || 0) + Number(deltaMs || 0), true);
        },

        setOffsetMs(nextMs, persist = true) {
            this.init();
            const clamped = Math.max(OFFSET_MIN_MS, Math.min(OFFSET_MAX_MS, Math.round(Number(nextMs) || 0)));
            this.offsetMs = clamped;
            if (this.currentData && typeof this.currentData === "object") {
                this.currentData.offset_ms = clamped;
            }
            const cacheKey = this._buildLocalCacheKey(this.currentTrack);
            if (cacheKey && this._cache.has(cacheKey)) {
                const cached = this._cache.get(cacheKey);
                if (cached && typeof cached === "object") cached.offset_ms = clamped;
            }
            this._updateOffsetUI();
            const ap = window.AudioPlayer;
            if (ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                this.syncTime(ap.audio.currentTime, true);
            }
            this._notifyRemoteBridge();

            if (persist && (this.currentTrackKey || this.currentPath)) {
                if (this._offsetSaveTimer) {
                    clearTimeout(this._offsetSaveTimer);
                    this._offsetSaveTimer = null;
                }
                const payload = {
                    track_key: this.currentTrackKey || undefined,
                    path: this.currentPath || undefined,
                    offset_ms: clamped
                };
                const sendSave = () => {
                    fetch("/api/audio/lyrics/offset", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(payload)
                    }).catch(() => {});
                };
                if (clamped === 0) {
                    sendSave();
                } else {
                    this._offsetSaveTimer = setTimeout(sendSave, 180);
                }
            }
            return clamped;
        },

        onAllOffsetsReset() {
            this.offsetMs = 0;
            this._cache.forEach((entry) => {
                if (entry && typeof entry === "object") entry.offset_ms = 0;
            });
            if (this.currentData && typeof this.currentData === "object") {
                this.currentData.offset_ms = 0;
            }
            this._updateOffsetUI();
            const ap = window.AudioPlayer;
            if (ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                this.syncTime(ap.audio.currentTime, true);
            }
            this._notifyRemoteBridge();
        },

        getRemotePayload() {
            const d = this.currentData;
            const avail = Boolean(
                d &&
                d.found &&
                ((d.synced && Array.isArray(d.lines) && d.lines.length > 0) ||
                    (typeof d.plain_text === "string" && d.plain_text.trim().length > 0))
            );
            return {
                available: avail,
                synced: Boolean(avail && d.synced),
                lines: avail && Array.isArray(d.lines) ? d.lines : [],
                plain_text: avail ? String(d.plain_text || "") : "",
                offset_ms: Math.round(Number(this.offsetMs) || 0),
                track_key: String(this.currentTrackKey || ""),
                source: avail ? String(d.source || "none") : "none"
            };
        },

        open() {
            this.init();
            this._updateVisibility();
            const ap = window.AudioPlayer;
            if (this.isOpen && ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                this.syncTime(ap.audio.currentTime, true);
            }
        },

        close() {
            const bar = document.getElementById("lyrics-subtitle-bar");
            this.isOpen = false;
            if (bar) {
                bar.classList.remove("visible");
                bar.setAttribute("aria-hidden", "true");
            }
        },

        _clearControlsHideTimer() {
            if (this._controlsHideTimer) {
                clearTimeout(this._controlsHideTimer);
                this._controlsHideTimer = null;
            }
        },

        showControlsTemporarily(idleMs = CONTROLS_IDLE_MS) {
            const bar = document.getElementById("lyrics-subtitle-bar");
            if (!bar) return;
            bar.classList.add("controls-visible");
            this._clearControlsHideTimer();
            const delay = Math.max(200, Number(idleMs) || CONTROLS_IDLE_MS);
            this._controlsHideTimer = setTimeout(() => {
                this._controlsHideTimer = null;
                if (this._pointerOverControl) return;
                if (bar.matches(":focus-within")) return;
                bar.classList.remove("controls-visible");
            }, delay);
        },

        hideControls(force = false) {
            this._clearControlsHideTimer();
            if (!force && this._pointerOverControl) return;
            this._pointerOverControl = false;
            const bar = document.getElementById("lyrics-subtitle-bar");
            if (bar) bar.classList.remove("controls-visible");
        },

        _showToggleToast(enabled) {
            const key = enabled ? "lyrics.controls.toastEnabled" : "lyrics.controls.toastDisabled";
            const fallback = enabled ? "Paroles activées (L)" : "Paroles masquées (L)";
            const msg = (window.I18n && typeof window.I18n.tk === "function")
                ? (window.I18n.tk(key) !== key ? window.I18n.tk(key) : fallback)
                : fallback;
            let toast = document.getElementById("lyrics-toggle-toast");
            if (!toast) {
                toast = document.createElement("div");
                toast.id = "lyrics-toggle-toast";
                toast.className = "lyrics-toggle-toast";
                toast.setAttribute("role", "status");
                toast.setAttribute("aria-live", "polite");
                document.body.appendChild(toast);
            }
            toast.textContent = msg;
            void toast.offsetHeight;
            toast.classList.add("visible");
            if (this._toastHideTimer) clearTimeout(this._toastHideTimer);
            this._toastHideTimer = setTimeout(() => {
                this._toastHideTimer = null;
                toast.classList.remove("visible");
            }, TOGGLE_TOAST_MS);
        },

        toggle() {
            return this.toggleForCurrentMode(true);
        },

        toggleForCurrentMode(persist = true) {
            this.init();
            const isAmbient = Boolean(
                document.body.classList.contains("ambient-mode-active") ||
                (window.AmbientVisualizer && window.AmbientVisualizer.isActive)
            );
            let nextVal = false;
            if (isAmbient) {
                nextVal = !this.ambientEnabled;
                this.applySettings({ ambientEnabled: nextVal });
                const ambChk = document.getElementById("cfg-lyrics-ambient-enabled");
                if (ambChk) ambChk.checked = nextVal;
                if (window.currentConfig) window.currentConfig.lyrics_ambient_enabled = nextVal;
                if (persist) {
                    fetch("/api/config", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ lyrics_ambient_enabled: nextVal })
                    }).catch(() => {});
                }
            } else {
                nextVal = !this.enabled;
                this.applySettings({ enabled: nextVal });
                const normChk = document.getElementById("cfg-lyrics-enabled");
                if (normChk) normChk.checked = nextVal;
                if (window.currentConfig) window.currentConfig.lyrics_enabled = nextVal;
                if (persist) {
                    fetch("/api/config", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ lyrics_enabled: nextVal })
                    }).catch(() => {});
                }
            }
            this._showToggleToast(nextVal);
            return { mode: isAmbient ? "ambient" : "normal", enabled: nextVal };
        },

        reset() {
            this._reqSeq += 1;
            if (this._offsetSaveTimer) {
                clearTimeout(this._offsetSaveTimer);
                this._offsetSaveTimer = null;
            }
            this.currentPath = "";
            this.currentTrackKey = "";
            this.currentTrack = null;
            this.currentData = null;
            this.offsetMs = 0;
            this.activeLineIndex = -1;
            this._updateOffsetUI();
            this.render();
            this._updateVisibility();
            this._notifyRemoteBridge();
        },

        async refreshCurrentTrack() {
            const ap = window.AudioPlayer;
            const activeTrk = ap && (typeof ap.getEffectiveCurrentTrack === "function" ? ap.getEffectiveCurrentTrack() : ap.currentTrack);
            const trk = activeTrk || this.currentTrack;
            if (!trk || !this._isSupportedAudioTrack(trk)) {
                return null;
            }
            return await this.loadForTrack(trk, { forceRefresh: true });
        },

        async loadForTrack(track, opts = {}) {
            this.init();
            this._reqSeq += 1;
            const reqSeq = this._reqSeq;
            const forceRefresh = Boolean(opts && opts.forceRefresh);

            if (!this._isSupportedAudioTrack(track)) {
                this.currentPath = "";
                this.currentTrackKey = "";
                this.currentTrack = track || null;
                this.currentData = null;
                this.offsetMs = 0;
                this.activeLineIndex = -1;
                this._updateOffsetUI();
                this.render();
                this._updateVisibility();
                this._notifyRemoteBridge();
                return null;
            }

            const trackPath = String(track.filepath || track.path || "").trim();
            const artist = String(track.artist || (window.AudioPlayer && window.AudioPlayer.currentAlbum ? window.AudioPlayer.currentAlbum.artist : "") || "").trim();
            const title = String(track.title || "").trim();
            const album = String(track.album || track.origin_album || (window.AudioPlayer && window.AudioPlayer.currentAlbum ? window.AudioPlayer.currentAlbum.title : "") || "").trim();
            const videoId = String(track.video_id || track.videoId || "").trim();
            const rawDur = Number(track.duration_seconds || track.duration_sec || (window.AudioPlayer && window.AudioPlayer.audio && Number.isFinite(window.AudioPlayer.audio.duration) ? window.AudioPlayer.audio.duration : 0) || 0);
            const duration = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;

            const cacheKey = this._buildLocalCacheKey(track);
            this.currentPath = trackPath;
            this.currentTrack = track;
            this.activeLineIndex = -1;
            this._userScrolledAt = 0;

            // Effacer l'affichage précédent pendant le chargement pour ne jamais mélanger deux titres
            this.currentData = null;
            this.offsetMs = 0;
            this._updateOffsetUI();
            this._updateVisibility();

            if (!forceRefresh && cacheKey && this._cache.has(cacheKey)) {
                const cached = this._cache.get(cacheKey);
                this.currentData = cached;
                this.currentTrackKey = String(cached.track_key || "");
                this.offsetMs = Math.round(Number(cached.offset_ms) || 0);
                this._updateOffsetUI();
                this.render();
                this._updateVisibility();
                const ap = window.AudioPlayer;
                if (this.isOpen && ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                    this.syncTime(ap.audio.currentTime, true);
                }
                this._notifyRemoteBridge();
                return cached;
            }

            try {
                const params = new URLSearchParams();
                if (trackPath) params.set("path", trackPath);
                if (artist) params.set("artist", artist);
                if (title) params.set("title", title);
                if (album) params.set("album", album);
                if (duration > 0) params.set("duration", String(Math.round(duration)));
                if (videoId) params.set("video_id", videoId);
                if (forceRefresh) params.set("force_refresh", "true");

                const res = await fetch(`/api/audio/lyrics?${params.toString()}`);
                if (reqSeq !== this._reqSeq) return null;
                const data = res.ok
                    ? await res.json()
                    : { found: false, status: "not_found", synced: false, source: "none", lines: [], plain_text: "", offset_ms: 0, track_key: "" };

                if (!data.network_error && cacheKey) {
                    this._cacheSet(cacheKey, data);
                }
                this.currentData = data;
                this.currentTrackKey = String(data.track_key || "");
                this.offsetMs = Math.round(Number(data.offset_ms) || 0);
                this._updateOffsetUI();
                this.render();
                this._updateVisibility();

                const ap = window.AudioPlayer;
                if (this.isOpen && ap && ap.audio && Number.isFinite(ap.audio.currentTime)) {
                    this.syncTime(ap.audio.currentTime, true);
                }
                this._notifyRemoteBridge();
                if (typeof window.refreshLyricsCacheStats === "function") {
                    const lyricsPane = document.getElementById("pane-subtab-lyrics");
                    if (lyricsPane && lyricsPane.classList.contains("active")) {
                        window.refreshLyricsCacheStats().catch(() => {});
                    }
                }
                return data;
            } catch (err) {
                if (reqSeq !== this._reqSeq) return null;
                this.currentData = { found: false, status: "not_found", synced: false, source: "none", lines: [], plain_text: "", offset_ms: 0, track_key: "" };
                this.offsetMs = 0;
                this._updateOffsetUI();
                this.render();
                this._updateVisibility();
                this._notifyRemoteBridge();
                return this.currentData;
            }
        },

        setLyricsDataForTesting(track, data) {
            this.init();
            this.currentTrack = track || null;
            this.currentPath = track ? String(track.filepath || track.path || "") : "";
            this.currentTrackKey = data && data.track_key ? String(data.track_key) : this._buildLocalCacheKey(track);
            this.currentData = data || null;
            this.offsetMs = data && typeof data.offset_ms === "number" ? Math.round(data.offset_ms) : 0;
            this.activeLineIndex = -1;
            this._updateOffsetUI();
            this.render();
            this._updateVisibility();
            this._notifyRemoteBridge();
        },

        render() {
            const viewport = document.getElementById("lyrics-lines-viewport");
            if (!viewport) return;
            viewport.innerHTML = "";

            const data = this.currentData;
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
                viewport.appendChild(list);
                return;
            }

            if (data && data.found && data.plain_text) {
                const pre = document.createElement("div");
                pre.className = "lyrics-plain-text";
                pre.textContent = data.plain_text;
                viewport.appendChild(pre);
            }
        },

        findActiveLineIndex(currentTimeSec) {
            const data = this.currentData;
            if (!data || !data.found || !data.synced || !Array.isArray(data.lines) || data.lines.length === 0) {
                return -1;
            }
            const t = Number(currentTimeSec);
            if (!Number.isFinite(t) || t < 0) return -1;

            const effectiveTime = t + ((Number(this.offsetMs) || 0) / 1000.0);
            const target = effectiveTime + 0.05;
            const lines = data.lines;
            let lo = 0;
            let hi = lines.length - 1;
            let ans = -1;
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

            const viewport = document.getElementById("lyrics-lines-viewport");
            if (!viewport) return nextIdx;
            const nodes = viewport.querySelectorAll(".lyrics-line");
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
                        const targetTop = Math.max(
                            0,
                            activeEl.offsetTop - (viewport.clientHeight / 2) + (activeEl.offsetHeight / 2)
                        );
                        viewport.scrollTo({ top: targetTop, behavior: forceScroll ? "auto" : "smooth" });
                    } catch (e) {
                        try { activeEl.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) {}
                    }
                }
            }
            return nextIdx;
        },

        seekToLine(index) {
            const data = this.currentData;
            if (!data || !data.synced || !Array.isArray(data.lines)) return false;
            const line = data.lines[index];
            if (!line || typeof line.time !== "number" || !Number.isFinite(line.time)) return false;

            const targetAudioSec = Math.max(0, line.time - ((Number(this.offsetMs) || 0) / 1000.0));
            const ap = window.AudioPlayer;
            if (ap && ap.audio) {
                try {
                    ap.audio.currentTime = targetAudioSec;
                } catch (e) {}
                if (typeof ap.updateProgressUI === "function") {
                    ap.updateProgressUI();
                }
            }
            this._userScrolledAt = 0;
            this.syncTime(targetAudioSec, true);
            this._notifyRemoteBridge();
            return true;
        }
    };

    window.LyricsViewer = LyricsViewer;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => LyricsViewer.init());
    } else {
        LyricsViewer.init();
    }
})();
