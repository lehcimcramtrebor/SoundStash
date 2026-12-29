/**
 * SoundStash Workshop - Controleur UI Rip CD Audio (onglet dedie #tab-cd-rip)
 * Detection materielle paresseuse (uniquement a l'ouverture de l'onglet),
 * garde-fou PartyLock, MusicBrainz/CD-Text, progression WS temps reel et modale rapport.
 */
(function () {
    "use strict";

    const CD_PREFS_STORAGE_KEY = "soundstash_cd_rip_prefs_v1";

    const state = {
        initialized: false,
        drivesLoadedOnce: false,
        drives: [],
        selectedDrive: "",
        lastInspect: null,
        mbReleases: [],
        activeRip: false,
        cancelling: false,
        cancelPollTimer: null,
        ripStartedAtMs: 0,
        lastTotalAudioSec: 0,
        speedSamples: [],
        emaInstSpeed: null,
        lastOutputAlbumDir: null,
        previewAudio: null,
        previewTrackNum: null,
        resumeMainPlayerAfterPreview: false,
        mainPlayerPlayBound: false,
        suggestionsLoaded: false,
        suggestions: {
            genres: [],
            artists: [],
            albums: [],
        },
        acDropdown: null,
        acInput: null,
        acItems: [],
        acIndex: -1,
    };

    function _saveRipPrefs() {
        try {
            const fmtSel = _byId("cd-format-select");
            const modeSel = _byId("cd-mode-select");
            const speedSel = _byId("cd-speed-select");
            const ejectChk = _byId("cd-eject-when-done");
            const prefs = {
                audio_format: fmtSel ? fmtSel.value : "aac_256",
                rip_mode: modeSel ? modeSel.value : "standard",
                read_speed: speedSel ? speedSel.value : "0",
                eject_when_done: Boolean(ejectChk && ejectChk.checked),
            };
            localStorage.setItem(CD_PREFS_STORAGE_KEY, JSON.stringify(prefs));
        } catch (_) {}
    }

    function _restoreRipPrefs() {
        try {
            const raw = localStorage.getItem(CD_PREFS_STORAGE_KEY);
            if (!raw) return;
            const prefs = JSON.parse(raw);
            if (!prefs || typeof prefs !== "object") return;

            const _applySelect = (el, val) => {
                if (!el || val === undefined || val === null) return;
                const sVal = String(val);
                const hasOpt = Array.from(el.options || []).some((o) => o.value === sVal);
                if (hasOpt) el.value = sVal;
            };
            _applySelect(_byId("cd-format-select"), prefs.audio_format);
            _applySelect(_byId("cd-mode-select"), prefs.rip_mode);
            _applySelect(_byId("cd-speed-select"), prefs.read_speed);
            const ejectChk = _byId("cd-eject-when-done");
            if (ejectChk && typeof prefs.eject_when_done === "boolean") {
                ejectChk.checked = prefs.eject_when_done;
            }
        } catch (_) {}
    }

    function _previewIconSvg(isPlaying) {
        if (isPlaying) {
            return '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>';
        }
        return '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
    }

    function _updatePreviewButtonsUI() {
        const tbody = _byId("cd-tracks-tbody");
        if (!tbody) return;
        const playTitle = _t("cdRip.previewPlayTitle", "Pre-ecouter la piste");
        const stopTitle = _t("cdRip.previewStopTitle", "Arreter la pre-ecoute");
        tbody.querySelectorAll(".cd-preview-btn").forEach((btn) => {
            const num = Number(btn.getAttribute("data-track-num") || 0);
            const playing = state.previewTrackNum !== null && state.previewTrackNum === num;
            btn.classList.toggle("is-playing", playing);
            btn.disabled = state.activeRip;
            btn.title = playing ? stopTitle : playTitle;
            btn.setAttribute("aria-label", playing ? stopTitle : playTitle);
            btn.innerHTML = _previewIconSvg(playing);
        });
    }

    function _bindMainPlayerPlayListener() {
        if (state.mainPlayerPlayBound) return;
        const ap = window.AudioPlayer;
        if (ap && ap.audio && typeof ap.audio.addEventListener === "function") {
            state.mainPlayerPlayBound = true;
            ap.audio.addEventListener("play", () => {
                if (state.previewTrackNum !== null) {
                    state.resumeMainPlayerAfterPreview = false;
                    stopPreview(false);
                }
            });
        }
    }

    function _ensurePreviewAudio() {
        if (!state.previewAudio) {
            const aud = new Audio();
            aud.preload = "none";
            aud.addEventListener("ended", () => {
                if (state.previewTrackNum !== null) {
                    stopPreview(true);
                }
            });
            aud.addEventListener("error", () => {
                if (state.previewTrackNum !== null) {
                    stopPreview(true);
                }
            });
            state.previewAudio = aud;
        }
        const ap = window.AudioPlayer;
        if (ap && ap.audio) {
            const vol = typeof ap.volume === "number" ? ap.volume : (typeof ap.audio.volume === "number" ? ap.audio.volume : 1);
            const muted = Boolean(ap.isMuted || ap.audio.muted);
            state.previewAudio.muted = muted;
            state.previewAudio.volume = Math.max(0, Math.min(1, vol));
        }
        return state.previewAudio;
    }

    function stopPreview(shouldResumeMain = true) {
        const hadPreview = state.previewTrackNum !== null;
        state.previewTrackNum = null;
        if (state.previewAudio) {
            try {
                state.previewAudio.pause();
            } catch (_) {}
            try {
                state.previewAudio.removeAttribute("src");
                state.previewAudio.src = "";
                state.previewAudio.load();
            } catch (_) {}
        }
        _updatePreviewButtonsUI();

        const wantResume = Boolean(shouldResumeMain && state.resumeMainPlayerAfterPreview);
        state.resumeMainPlayerAfterPreview = false;
        if (hadPreview && wantResume) {
            const ap = window.AudioPlayer;
            if (ap && typeof ap.play === "function") {
                try {
                    const res = ap.play();
                    if (res && typeof res.catch === "function") res.catch(() => {});
                } catch (_) {}
            } else if (ap && ap.audio && typeof ap.audio.play === "function") {
                ap.audio.play().catch(() => {});
            }
        }
    }

    function toggleTrackPreview(trackNum) {
        if (state.activeRip) return;
        const num = Number(trackNum);
        if (!num || num < 1) return;

        if (state.previewTrackNum === num) {
            stopPreview(true);
            return;
        }

        const sel = _byId("cd-drive-select");
        const drive = (sel && sel.value) || state.selectedDrive;
        if (!drive) return;

        _bindMainPlayerPlayListener();

        // Si aucune pre-ecoute CD n'etait active, memoriser et mettre le lecteur principal en pause
        if (state.previewTrackNum === null) {
            const ap = window.AudioPlayer;
            const mainWasPlaying = Boolean(
                ap && (ap.isPlaying || (ap.audio && !ap.audio.paused))
            );
            state.resumeMainPlayerAfterPreview = mainWasPlaying;
            if (mainWasPlaying && ap) {
                try {
                    if (typeof ap.pause === "function") {
                        const pRes = ap.pause();
                        if (pRes && typeof pRes.catch === "function") pRes.catch(() => {});
                    } else if (ap.audio && typeof ap.audio.pause === "function") {
                        ap.audio.pause();
                    }
                } catch (_) {}
            }
        }

        const aud = _ensurePreviewAudio();
        try {
            aud.pause();
        } catch (_) {}

        state.previewTrackNum = num;
        _updatePreviewButtonsUI();

        const previewUrl = `/api/cd/preview?drive=${encodeURIComponent(drive)}&track=${encodeURIComponent(String(num))}&duration=45&_t=${Date.now()}`;
        aud.src = previewUrl;
        try {
            const playProm = aud.play();
            if (playProm && typeof playProm.catch === "function") {
                playProm.catch(() => {});
            }
        } catch (_) {}
    }

    function _t(key, fallback) {
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key);
            if (val && val !== key) return val;
        }
        return fallback;
    }

    function _esc(str) {
        if (typeof window.escapeHtml === "function") {
            return window.escapeHtml(String(str ?? ""));
        }
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function _fmtDuration(sec) {
        const s = Math.max(0, Math.round(Number(sec) || 0));
        const m = Math.floor(s / 60);
        const r = s % 60;
        return `${m}:${String(r).padStart(2, "0")}`;
    }

    function _byId(id) {
        return document.getElementById(id);
    }

    function _setBanner(text, variant = "info") {
        const el = _byId("cd-state-banner");
        if (!el) return;
        if (!text) {
            el.style.display = "none";
            el.textContent = "";
            el.className = "cd-state-banner";
            return;
        }
        el.textContent = text;
        el.className = `cd-state-banner cd-banner-${variant}`;
        el.style.display = "block";
    }

    function _showEmptyState(title, desc, showLocalBtn = false) {
        const empty = _byId("cd-empty-state");
        const ws = _byId("cd-disc-workspace");
        const titleEl = _byId("cd-empty-title");
        const descEl = _byId("cd-empty-desc");
        const localBtn = _byId("cd-data-disc-go-local-btn");
        if (ws) ws.style.display = "none";
        if (empty) empty.style.display = "flex";
        if (titleEl) titleEl.textContent = title;
        if (descEl) descEl.textContent = desc;
        if (localBtn) localBtn.style.display = showLocalBtn ? "inline-flex" : "none";
    }

    function _showDiscWorkspace() {
        const empty = _byId("cd-empty-state");
        const ws = _byId("cd-disc-workspace");
        if (empty) empty.style.display = "none";
        if (ws) ws.style.display = "block";
    }

    function _checkPartyLockGuard() {
        if (!window.isPartyLockActive) return true;
        if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
            window.PartyLock.requestUnlock(
                _t("cdRip.partyLockPrompt", "Le Mode Soiree est actif : deverrouillez-le pour lancer ou annuler une extraction CD.")
            );
        }
        return false;
    }

    function _setWorkIndicator(active) {
        const ind = _byId("cd-rip-work-indicator");
        if (ind) ind.style.display = active ? "inline-block" : "none";
    }

    function _setRippingControls(active) {
        state.activeRip = Boolean(active);
        if (!state.activeRip) {
            state.cancelling = false;
            if (state.cancelPollTimer) {
                clearInterval(state.cancelPollTimer);
                state.cancelPollTimer = null;
            }
        }
        _setWorkIndicator(state.activeRip);
        const startBtn = _byId("cd-start-rip-btn");
        const cancelBtn = _byId("cd-cancel-rip-btn");
        const scanBtn = _byId("cd-scan-btn");
        const ejectBtn = _byId("cd-eject-btn");
        const driveSel = _byId("cd-drive-select");
        const fmtSel = _byId("cd-format-select");
        const modeSel = _byId("cd-mode-select");
        const speedSel = _byId("cd-speed-select");
        if (startBtn) startBtn.disabled = state.activeRip;
        if (cancelBtn) {
            cancelBtn.style.display = state.activeRip ? "inline-flex" : "none";
            cancelBtn.disabled = state.cancelling;
            const lbl = cancelBtn.querySelector("span[data-i18n]");
            if (lbl) {
                lbl.textContent = state.cancelling
                    ? _t("cdRip.statusCancelling", "Annulation en cours...")
                    : _t("cdRip.cancelRipBtn", "Annuler l'extraction");
            }
        }
        if (scanBtn) scanBtn.disabled = state.activeRip;
        if (ejectBtn) ejectBtn.disabled = state.activeRip;
        if (driveSel) driveSel.disabled = state.activeRip;
        if (fmtSel) fmtSel.disabled = state.activeRip;
        if (modeSel) modeSel.disabled = state.activeRip;
        if (speedSel) speedSel.disabled = state.activeRip;
        _updatePreviewButtonsUI();
    }

    function _normSearch(str) {
        return String(str || "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .trim();
    }

    function _dedupStrings(arr) {
        const seen = new Map();
        (arr || []).forEach((item) => {
            const val = String(item || "").trim();
            if (!val) return;
            const key = _normSearch(val);
            if (key && !seen.has(key)) seen.set(key, val);
        });
        return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    }

    async function loadAutocompleteSuggestions(force = false) {
        if (state.suggestionsLoaded && !force) return state.suggestions;
        const genres = [];
        const artists = [];
        const albums = [];
        try {
            const resp = await fetch("/api/library/tag-suggestions");
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data && data.genres)) genres.push(...data.genres);
                if (Array.isArray(data && data.artists)) artists.push(...data.artists);
                if (Array.isArray(data && data.albums)) albums.push(...data.albums);
                if (data && data.albums_by_artist && typeof data.albums_by_artist === "object") {
                    Object.values(data.albums_by_artist).forEach((list) => {
                        if (Array.isArray(list)) albums.push(...list);
                    });
                }
            }
        } catch (_) {}

        if (Array.isArray(window.tempAlbumsList)) {
            window.tempAlbumsList.forEach((a) => {
                if (!a) return;
                if (a.artist && a.artist !== "Artiste inconnu") artists.push(a.artist);
                if (a.title) albums.push(a.title);
                if (a.genre) genres.push(a.genre);
            });
        }

        state.suggestions.genres = _dedupStrings(genres);
        state.suggestions.artists = _dedupStrings(artists);
        state.suggestions.albums = _dedupStrings(albums);
        state.suggestionsLoaded = true;
        return state.suggestions;
    }

    function refreshAutocompleteFromSas() {
        if (!Array.isArray(window.tempAlbumsList)) return;
        const genres = state.suggestions.genres.slice();
        const artists = state.suggestions.artists.slice();
        const albums = state.suggestions.albums.slice();
        window.tempAlbumsList.forEach((a) => {
            if (!a) return;
            if (a.artist && a.artist !== "Artiste inconnu") artists.push(a.artist);
            if (a.title) albums.push(a.title);
            if (a.genre) genres.push(a.genre);
        });
        state.suggestions.genres = _dedupStrings(genres);
        state.suggestions.artists = _dedupStrings(artists);
        state.suggestions.albums = _dedupStrings(albums);
    }

    function _ensureAcDropdown() {
        if (state.acDropdown) return state.acDropdown;
        const el = document.createElement("div");
        el.id = "cd-ac-dropdown";
        el.className = "cd-ac-dropdown";
        el.setAttribute("role", "listbox");
        document.body.appendChild(el);
        state.acDropdown = el;
        return el;
    }

    function _closeAcDropdown() {
        if (state.acDropdown) {
            state.acDropdown.style.display = "none";
            state.acDropdown.innerHTML = "";
        }
        state.acInput = null;
        state.acItems = [];
        state.acIndex = -1;
    }

    function _showAcForInput(inputEl, poolKey) {
        if (!inputEl) return;
        const pool = state.suggestions[poolKey] || [];
        const q = _normSearch(inputEl.value);
        const matches = (q ? pool.filter((v) => _normSearch(v).includes(q)) : pool).slice(0, 12);
        if (matches.length === 0) {
            _closeAcDropdown();
            return;
        }
        const dd = _ensureAcDropdown();
        const rect = inputEl.getBoundingClientRect();
        dd.style.left = `${Math.round(rect.left)}px`;
        dd.style.top = `${Math.round(rect.bottom + 2)}px`;
        dd.style.width = `${Math.max(180, Math.round(rect.width))}px`;
        dd.innerHTML = matches
            .map((m, idx) => `<div class="cd-ac-item" role="option" data-ac-idx="${idx}">${_esc(m)}</div>`)
            .join("");
        dd.style.display = "block";
        state.acInput = inputEl;
        state.acItems = matches;
        state.acIndex = -1;

        dd.querySelectorAll(".cd-ac-item").forEach((itemEl) => {
            itemEl.addEventListener("mousedown", (e) => {
                e.preventDefault();
                const idx = Number(itemEl.getAttribute("data-ac-idx"));
                if (state.acInput && state.acItems[idx] !== undefined) {
                    state.acInput.value = state.acItems[idx];
                    state.acInput.dispatchEvent(new Event("input", { bubbles: true }));
                }
                _closeAcDropdown();
            });
        });
    }

    function _bindAcInput(inputEl, poolKey) {
        if (!inputEl || inputEl.dataset.cdAcBound === "1") return;
        inputEl.dataset.cdAcBound = "1";
        inputEl.addEventListener("input", () => _showAcForInput(inputEl, poolKey));
        inputEl.addEventListener("focus", () => _showAcForInput(inputEl, poolKey));
        inputEl.addEventListener("blur", () => setTimeout(_closeAcDropdown, 120));
        inputEl.addEventListener("keydown", (e) => {
            if (!state.acDropdown || state.acDropdown.style.display === "none" || state.acInput !== inputEl) return;
            if (e.key === "ArrowDown") {
                e.preventDefault();
                state.acIndex = Math.min(state.acItems.length - 1, state.acIndex + 1);
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                state.acIndex = Math.max(0, state.acIndex - 1);
            } else if (e.key === "Enter" && state.acIndex >= 0 && state.acItems[state.acIndex] !== undefined) {
                e.preventDefault();
                inputEl.value = state.acItems[state.acIndex];
                _closeAcDropdown();
                return;
            } else if (e.key === "Escape") {
                _closeAcDropdown();
                return;
            } else {
                return;
            }
            state.acDropdown.querySelectorAll(".cd-ac-item").forEach((el, i) => {
                el.classList.toggle("is-active", i === state.acIndex);
            });
        });
    }

    async function refreshDrives() {
        _setBanner("", "info");
        try {
            const resp = await fetch("/api/cd/drives");
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            const drives = Array.isArray(data && data.drives) ? data.drives : [];
            state.drives = drives;
            state.drivesLoadedOnce = true;

            const sel = _byId("cd-drive-select");
            if (sel) {
                sel.innerHTML = "";
                drives.forEach((drv) => {
                    const opt = document.createElement("option");
                    opt.value = drv.letter;
                    const mediaTag = drv.has_media ? " (CD)" : "";
                    opt.textContent = `${drv.letter}${mediaTag}`;
                    sel.appendChild(opt);
                });
            }

            if (drives.length === 0) {
                state.selectedDrive = "";
                _showEmptyState(
                    _t("cdRip.noDriveTitle", "Aucun lecteur optique detecte"),
                    _t("cdRip.noDriveDesc", "Branchez un lecteur CD/DVD USB ou interne puis cliquez sur Actualiser."),
                    false
                );
                return;
            }

            const existing = drives.find((d) => d.letter === state.selectedDrive);
            state.selectedDrive = existing ? existing.letter : drives[0].letter;
            if (sel) sel.value = state.selectedDrive;

            const activeDrv = drives.find((d) => d.letter === state.selectedDrive);
            if (!state.lastInspect && !state.activeRip) {
                if (activeDrv && activeDrv.has_media) {
                    await scanDisc();
                } else {
                    _showEmptyState(
                        state.selectedDrive,
                        _t("cdRip.emptyDriveDesc", "Inserez un CD Audio dans le lecteur selectionne puis cliquez sur Analyser le CD."),
                        false
                    );
                }
            }
        } catch (err) {
            _setBanner(err && err.message ? err.message : "Erreur detection lecteurs", "error");
        }
    }

    function _applyReleaseToForm(rel) {
        const albumEl = _byId("cd-field-album");
        const artistEl = _byId("cd-field-artist");
        const yearEl = _byId("cd-field-year");
        const genreEl = _byId("cd-field-genre");
        const discEl = _byId("cd-field-disc-num");
        const totalDiscsEl = _byId("cd-field-total-discs");
        const coverEl = _byId("cd-cover-preview");

        if (albumEl && rel.title) albumEl.value = rel.title;
        if (artistEl && rel.artist) artistEl.value = rel.artist;
        if (yearEl && rel.year) yearEl.value = rel.year;
        if (genreEl && rel.genre) genreEl.value = rel.genre;
        if (discEl) discEl.value = String(rel.disc_number || 1);
        if (totalDiscsEl) totalDiscsEl.value = String(rel.total_discs || 1);
        if (coverEl) {
            coverEl.src = rel.cover_url || "/static/placeholder-cover.svg";
        }

        const relTracks = Array.isArray(rel.tracks) ? rel.tracks : [];
        const byNum = new Map();
        relTracks.forEach((t) => byNum.set(Number(t.number), t));

        const tbody = _byId("cd-tracks-tbody");
        if (!tbody) return;
        tbody.querySelectorAll("tr[data-track-num]").forEach((tr) => {
            const num = Number(tr.getAttribute("data-track-num"));
            const match = byNum.get(num);
            if (!match) return;
            const titleIn = tr.querySelector(".cd-track-title-input");
            const artistIn = tr.querySelector(".cd-track-artist-input");
            if (titleIn && match.title) titleIn.value = match.title;
            if (artistIn && match.artist) artistIn.value = match.artist;
        });
    }

    function _renderTracksTable(inspectData) {
        const tbody = _byId("cd-tracks-tbody");
        if (!tbody) return;
        tbody.innerHTML = "";

        const tracks = Array.isArray(inspectData && inspectData.tracks) ? inspectData.tracks : [];
        const isMixed = inspectData && inspectData.disc_type === "mixed_mode_cd";
        const isEnhanced = inspectData && inspectData.disc_type === "enhanced_cd";

        if (isMixed) {
            const trData = document.createElement("tr");
            trData.className = "cd-track-row-data";
            trData.innerHTML = `
                <td class="cd-col-check"><input type="checkbox" disabled></td>
                <td class="cd-col-preview"></td>
                <td class="cd-col-num">01</td>
                <td colspan="2"><span class="cd-data-badge">${_esc(_t("cdRip.dataTrackIgnoredBadge", "Piste donnees ignoree"))}</span></td>
                <td class="cd-col-dur">--:--</td>
            `;
            tbody.appendChild(trData);
        }

        const playTitle = _t("cdRip.previewPlayTitle", "Pre-ecouter la piste");
        tracks.forEach((trk) => {
            const tr = document.createElement("tr");
            tr.setAttribute("data-track-num", String(trk.number));
            tr.innerHTML = `
                <td class="cd-col-check"><input type="checkbox" class="cd-track-check" value="${trk.number}" checked></td>
                <td class="cd-col-preview"><button type="button" class="cd-preview-btn" data-track-num="${trk.number}" title="${_esc(playTitle)}" aria-label="${_esc(playTitle)}">${_previewIconSvg(false)}</button></td>
                <td class="cd-col-num">${String(trk.number).padStart(2, "0")}</td>
                <td><input type="text" class="form-control cd-track-title-input" value="${_esc(trk.title || `Track ${String(trk.number).padStart(2, "0")}`)}"></td>
                <td><input type="text" class="form-control cd-track-artist-input" value="${_esc(trk.artist || "")}"></td>
                <td class="cd-col-dur cd-mono">${_fmtDuration(trk.duration_seconds)}</td>
            `;
            const prevBtn = tr.querySelector(".cd-preview-btn");
            if (prevBtn) {
                prevBtn.disabled = state.activeRip;
                prevBtn.addEventListener("click", () => {
                    toggleTrackPreview(trk.number);
                });
            }
            tbody.appendChild(tr);
        });

        if (isEnhanced) {
            const nextNum = tracks.length > 0 ? tracks[tracks.length - 1].number + 1 : 2;
            const trData = document.createElement("tr");
            trData.className = "cd-track-row-data";
            trData.innerHTML = `
                <td class="cd-col-check"><input type="checkbox" disabled></td>
                <td class="cd-col-preview"></td>
                <td class="cd-col-num">${String(nextNum).padStart(2, "0")}</td>
                <td colspan="2"><span class="cd-data-badge">${_esc(_t("cdRip.dataTrackIgnoredBadge", "Piste donnees ignoree"))}</span></td>
                <td class="cd-col-dur">--:--</td>
            `;
            tbody.appendChild(trData);
        }

        const master = _byId("cd-select-all-tracks");
        if (master) master.checked = true;
    }

    async function scanDisc() {
        stopPreview(true);
        const sel = _byId("cd-drive-select");
        const drive = (sel && sel.value) || state.selectedDrive;
        if (!drive) {
            await refreshDrives();
            return;
        }
        state.selectedDrive = drive;
        _setBanner(_t("cdRip.statusScanning", "Analyse de la table des matieres du CD..."), "info");

        const resultCard = _byId("cd-result-card");
        if (resultCard) resultCard.style.display = "none";

        try {
            const url = `/api/cd/inspect?drive_letter=${encodeURIComponent(drive)}&lookup_mb=true`;
            const resp = await fetch(url);
            if (!resp.ok) {
                const errData = await resp.json().catch(() => ({}));
                throw new Error(errData.detail || `HTTP ${resp.status}`);
            }
            const data = await resp.json();
            state.lastInspect = data;
            state.lastTotalAudioSec = Number(data.total_audio_seconds || 0);
            loadAutocompleteSuggestions(true).catch(() => {});
            _setBanner("", "info");

            if (!data.has_media) {
                _showEmptyState(
                    drive,
                    _t("cdRip.emptyDriveDesc", "Inserez un CD Audio dans le lecteur selectionne puis cliquez sur Analyser le CD."),
                    false
                );
                return;
            }

            if (data.disc_type === "data_disc_only") {
                _showEmptyState(
                    drive,
                    _t("cdRip.dataDiscWarning", "Ce disque ne contient que des fichiers de donnees et aucune piste CD Audio."),
                    true
                );
                return;
            }

            _showDiscWorkspace();

            const enhancedNotice = _byId("cd-enhanced-notice");
            if (enhancedNotice) {
                enhancedNotice.style.display = data.disc_type === "enhanced_cd" ? "inline-flex" : "none";
            }

            const albumEl = _byId("cd-field-album");
            const artistEl = _byId("cd-field-artist");
            const yearEl = _byId("cd-field-year");
            const genreEl = _byId("cd-field-genre");
            const discEl = _byId("cd-field-disc-num");
            const totalDiscsEl = _byId("cd-field-total-discs");
            const coverEl = _byId("cd-cover-preview");

            const cdText = data.cd_text || {};
            if (albumEl) albumEl.value = cdText.album_title || "";
            if (artistEl) artistEl.value = cdText.album_artist || "";
            if (yearEl) yearEl.value = "";
            if (genreEl) genreEl.value = cdText.genre || "";
            if (discEl) discEl.value = "1";
            if (totalDiscsEl) totalDiscsEl.value = "1";
            if (coverEl) coverEl.src = "/static/placeholder-cover.svg";

            _renderTracksTable(data);

            const mb = data.musicbrainz || {};
            const releases = Array.isArray(mb.releases) ? mb.releases : [];
            state.mbReleases = releases;

            const mbPill = _byId("cd-mb-status-pill");
            const relWrap = _byId("cd-mb-release-wrap");
            const relSel = _byId("cd-mb-release-select");

            if (releases.length > 0) {
                if (mbPill) {
                    mbPill.textContent = _t("cdRip.mbMatched", "Album reconnu via MusicBrainz");
                    mbPill.className = "cd-mb-pill cd-mb-ok";
                }
                if (relSel) {
                    relSel.innerHTML = "";
                    releases.forEach((rel, idx) => {
                        const opt = document.createElement("option");
                        opt.value = String(idx);
                        const suffix = [rel.year, rel.country].filter(Boolean).join(" / ");
                        opt.textContent = `${rel.artist || "?"} - ${rel.title || "?"}${suffix ? ` (${suffix})` : ""}`;
                        relSel.appendChild(opt);
                    });
                    relSel.value = "0";
                }
                if (relWrap) relWrap.style.display = releases.length > 1 ? "flex" : "none";
                _applyReleaseToForm(releases[0]);
            } else {
                if (mbPill) {
                    mbPill.textContent = _t("cdRip.mbOfflineOrUnknown", "Disque inconnu ou hors ligne : saisie manuelle et CD-Text disponibles.");
                    mbPill.className = "cd-mb-pill cd-mb-muted";
                }
                if (relWrap) relWrap.style.display = "none";
            }
        } catch (err) {
            _setBanner(err && err.message ? err.message : "Erreur analyse CD", "error");
        }
    }

    async function ejectDrive() {
        if (!_checkPartyLockGuard()) return;
        stopPreview(true);
        const sel = _byId("cd-drive-select");
        const drive = (sel && sel.value) || state.selectedDrive;
        if (!drive) return;

        try {
            const resp = await fetch("/api/cd/eject", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ drive_letter: drive }),
            });
            if (!resp.ok) {
                const errData = await resp.json().catch(() => ({}));
                throw new Error(errData.detail || `HTTP ${resp.status}`);
            }
            state.lastInspect = null;
            _showEmptyState(
                drive,
                _t("cdRip.emptyDriveDesc", "Inserez un CD Audio dans le lecteur selectionne puis cliquez sur Analyser le CD."),
                false
            );
        } catch (err) {
            _setBanner(err && err.message ? err.message : "Ejection impossible", "error");
        }
    }

    async function startRip() {
        if (!_checkPartyLockGuard()) return;
        stopPreview(true);
        _saveRipPrefs();
        const sel = _byId("cd-drive-select");
        const drive = (sel && sel.value) || state.selectedDrive;
        if (!drive) return;

        const tbody = _byId("cd-tracks-tbody");
        const selectedTracks = [];
        const tracksMeta = [];
        if (tbody) {
            tbody.querySelectorAll("tr[data-track-num]").forEach((tr) => {
                const num = Number(tr.getAttribute("data-track-num"));
                const chk = tr.querySelector(".cd-track-check");
                const titleIn = tr.querySelector(".cd-track-title-input");
                const artistIn = tr.querySelector(".cd-track-artist-input");
                if (chk && chk.checked) {
                    selectedTracks.push(num);
                }
                tracksMeta.push({
                    number: num,
                    title: (titleIn && titleIn.value.trim()) || `Track ${String(num).padStart(2, "0")}`,
                    artist: (artistIn && artistIn.value.trim()) || null,
                });
            });
        }
        if (selectedTracks.length === 0) {
            _setBanner("Selectionnez au moins une piste audio.", "error");
            return;
        }

        const relSel = _byId("cd-mb-release-select");
        const relIdx = relSel ? Number(relSel.value) : -1;
        const activeRel = (relIdx >= 0 && state.mbReleases[relIdx]) ? state.mbReleases[relIdx] : null;

        const speedVal = Number((_byId("cd-speed-select") && _byId("cd-speed-select").value) || 0);
        const payload = {
            drive_letter: drive,
            audio_format: (_byId("cd-format-select") && _byId("cd-format-select").value) || "aac_256",
            rip_mode: (_byId("cd-mode-select") && _byId("cd-mode-select").value) || "standard",
            read_speed: speedVal > 0 ? speedVal : 0,
            album: (_byId("cd-field-album") && _byId("cd-field-album").value.trim()) || null,
            artist: (_byId("cd-field-artist") && _byId("cd-field-artist").value.trim()) || null,
            year: (_byId("cd-field-year") && _byId("cd-field-year").value.trim()) || null,
            genre: (_byId("cd-field-genre") && _byId("cd-field-genre").value.trim()) || null,
            disc_number: Math.max(1, Number((_byId("cd-field-disc-num") && _byId("cd-field-disc-num").value) || 1)),
            total_discs: Math.max(1, Number((_byId("cd-field-total-discs") && _byId("cd-field-total-discs").value) || 1)),
            release_mbid: activeRel ? activeRel.release_mbid : null,
            release_group_mbid: activeRel ? activeRel.release_group_mbid : null,
            cover_url: activeRel ? activeRel.cover_url : null,
            tracks: tracksMeta,
            selected_tracks: selectedTracks,
            eject_when_done: Boolean(_byId("cd-eject-when-done") && _byId("cd-eject-when-done").checked),
        };

        _setBanner("", "info");
        const resultCard = _byId("cd-result-card");
        if (resultCard) resultCard.style.display = "none";
        const progressCard = _byId("cd-progress-card");
        if (progressCard) progressCard.style.display = "block";

        try {
            const resp = await fetch("/api/cd/rip/start", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            if (!resp.ok) {
                const errData = await resp.json().catch(() => ({}));
                throw new Error(errData.detail || `HTTP ${resp.status}`);
            }
            state.ripStartedAtMs = Date.now();
            state.speedSamples = [];
            state.emaInstSpeed = null;
            _setRippingControls(true);
        } catch (err) {
            if (progressCard) progressCard.style.display = "none";
            _setRippingControls(false);
            _setBanner(err && err.message ? err.message : "Demarrage extraction impossible", "error");
        }
    }

    async function cancelRip() {
        if (!_checkPartyLockGuard()) return;
        if (state.cancelling) return;
        state.cancelling = true;
        _setRippingControls(true);
        _setBanner(_t("cdRip.statusCancelling", "Annulation en cours..."), "info");

        const drive = state.selectedDrive || "";
        const q = drive ? `?drive_letter=${encodeURIComponent(drive)}` : "";
        const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
        try {
            await fetch(`/api/cd/rip/cancel${q}`, {
                method: "POST",
                signal: ctrl ? ctrl.signal : undefined,
            });
        } catch (err) {
            _setBanner(err && err.message ? err.message : "Annulation impossible", "error");
        } finally {
            if (timer) clearTimeout(timer);
        }

        // Garde-fou polling si WS perdu ou pont USB lent
        let polls = 0;
        if (state.cancelPollTimer) clearInterval(state.cancelPollTimer);
        state.cancelPollTimer = setInterval(async () => {
            polls += 1;
            try {
                const resp = await fetch("/api/cd/rip/status");
                if (resp.ok) {
                    const data = await resp.json();
                    if (!data || !data.active) {
                        clearInterval(state.cancelPollTimer);
                        state.cancelPollTimer = null;
                        handleWsStatus({ state: "cancelled" });
                        return;
                    }
                }
            } catch (_) {}
            if (polls >= 8) {
                clearInterval(state.cancelPollTimer);
                state.cancelPollTimer = null;
                handleWsStatus({ state: "cancelled" });
            }
        }, 1000);
    }

    function handleWsProgress(data) {
        if (!data) return;
        const progressCard = _byId("cd-progress-card");
        if (progressCard) progressCard.style.display = "block";

        const pct = Math.max(0, Math.min(100, Number(data.overall_percent || 0)));
        const fill = _byId("cd-progress-fill");
        const pctEl = _byId("cd-progress-percent");
        const phaseEl = _byId("cd-progress-phase");
        const trackEl = _byId("cd-progress-track-label");
        const speedEl = _byId("cd-metric-speed");
        const etaEl = _byId("cd-metric-eta");
        const secEl = _byId("cd-metric-sectors");

        if (fill) fill.style.width = `${pct.toFixed(1)}%`;
        if (pctEl) pctEl.textContent = `${Math.round(pct)}%`;
        if (phaseEl) {
            phaseEl.textContent = data.state === "tagging"
                ? _t("cdRip.statusTagging", "Application des tags et de la jaquette...")
                : _t("cdRip.statusRipping", "Extraction audio en cours...");
        }
        if (trackEl) {
            const cur = Number(data.current_track || 0);
            const tot = Number(data.total_tracks || 0);
            const title = data.current_track_title || "";
            trackEl.textContent = tot > 0 ? `Piste ${cur}/${tot}${title ? ` — ${title}` : ""}` : title;
        }

        const rs = data.report_summary || data;
        const cClean = Number(rs.sectors_clean || 0);
        const cCorr = Number(rs.sectors_corrected || 0);
        const cUnr = Number(rs.sectors_unreadable || 0);
        const totalSectorsDone = cClean + cCorr + cUnr;

        if (state.ripStartedAtMs > 0 && pct > 0 && state.lastTotalAudioSec > 0) {
            const nowMs = Number(data._testNowMs || Date.now());
            const elapsedSec = Math.max(0.1, (nowMs - state.ripStartedAtMs) / 1000);
            const audioDoneSec = totalSectorsDone > 0
                ? (totalSectorsDone / 75.0)
                : ((pct / 100) * state.lastTotalAudioSec);
            const avgSpeed = elapsedSec >= 0.5 ? (audioDoneSec / elapsedSec) : 0;

            state.speedSamples.push({ tMs: nowMs, sectors: totalSectorsDone, pct });
            const cutoff15 = nowMs - 15000;
            while (state.speedSamples.length > 1 && state.speedSamples[0].tMs < cutoff15) {
                state.speedSamples.shift();
            }

            // Vitesse instantanee lissee sur fenetre glissante ~4s (sans pic < 1s)
            if (elapsedSec >= 1.0 && state.speedSamples.length >= 2) {
                const targetMs = nowMs - 4000;
                let refSample = state.speedSamples[0];
                let bestDist = Math.abs(refSample.tMs - targetMs);
                for (let i = 1; i < state.speedSamples.length - 1; i++) {
                    const dist = Math.abs(state.speedSamples[i].tMs - targetMs);
                    if (dist < bestDist) {
                        bestDist = dist;
                        refSample = state.speedSamples[i];
                    }
                }
                const deltaSec = (nowMs - refSample.tMs) / 1000;
                if (deltaSec >= 0.5) {
                    let rawInst = null;
                    const deltaSectors = totalSectorsDone - refSample.sectors;
                    if (deltaSectors > 0) {
                        rawInst = (deltaSectors / 75.0) / deltaSec;
                    } else {
                        const deltaPct = pct - refSample.pct;
                        if (deltaPct > 0) {
                            rawInst = ((deltaPct / 100) * state.lastTotalAudioSec) / deltaSec;
                        }
                    }
                    if (rawInst !== null && Number.isFinite(rawInst) && rawInst > 0) {
                        state.emaInstSpeed = state.emaInstSpeed === null
                            ? rawInst
                            : (0.35 * rawInst + 0.65 * state.emaInstSpeed);
                    }
                }
            }

            if (speedEl && avgSpeed > 0) {
                if (state.emaInstSpeed !== null) {
                    const avgLbl = _t("cdRip.speedAvgShort", "moy.");
                    speedEl.textContent = `x${state.emaInstSpeed.toFixed(1)} (${avgLbl} x${avgSpeed.toFixed(1)})`;
                } else {
                    speedEl.textContent = `x${avgSpeed.toFixed(1)}`;
                }
            }

            // ETA realiste sur fenetre recente ~15s (repli cumul global si < 10s)
            let remSec = null;
            if (elapsedSec >= 10.0 && state.speedSamples.length >= 2) {
                const s15 = state.speedSamples[0];
                const d15Sec = (nowMs - s15.tMs) / 1000;
                const d15Pct = pct - s15.pct;
                if (d15Sec >= 3.0 && d15Pct > 0.2) {
                    remSec = ((100 - pct) / d15Pct) * d15Sec;
                }
            }
            if (remSec === null && pct > 0.5) {
                remSec = ((100 - pct) / pct) * elapsedSec;
            }
            if (etaEl && remSec !== null && Number.isFinite(remSec)) {
                etaEl.textContent = `ETA: ${_fmtDuration(remSec)}`;
            }
        }
        if (secEl) {
            secEl.textContent = `${cClean} / ${cCorr} / ${cUnr}`;
        }
    }

    function handleWsStatus(data) {
        if (!data) return;
        const st = String(data.state || "");
        const progressCard = _byId("cd-progress-card");
        const resultCard = _byId("cd-result-card");

        if (st === "starting" || st === "ripping" || st === "tagging" || st === "promoting") {
            if (!state.ripStartedAtMs) state.ripStartedAtMs = Date.now();
            _setRippingControls(true);
            handleWsProgress(data);
            return;
        }

        _setRippingControls(false);
        state.ripStartedAtMs = 0;
        state.speedSamples = [];
        state.emaInstSpeed = null;

        if (st === "completed") {
            loadAutocompleteSuggestions(true).catch(() => {});
            if (progressCard) progressCard.style.display = "none";
            state.lastOutputAlbumDir = data.output_album_dir || null;
            if (resultCard) {
                const rep = data.report_summary || {};
                const repStatus = rep.status || "perfect";
                const badgeEl = _byId("cd-result-badge");
                const sumEl = _byId("cd-result-summary");
                if (badgeEl) {
                    if (repStatus === "degraded") {
                        badgeEl.textContent = _t("cdRip.reportBadgeDegraded", "CD Degrade");
                        badgeEl.className = "cd-quality-badge cd-q-degraded";
                    } else if (repStatus === "corrected") {
                        badgeEl.textContent = _t("cdRip.reportBadgeCorrected", "CD Corrige");
                        badgeEl.className = "cd-quality-badge cd-q-corrected";
                    } else {
                        badgeEl.textContent = _t("cdRip.reportBadgePerfect", "CD Parfait");
                        badgeEl.className = "cd-quality-badge cd-q-perfect";
                    }
                }
                if (sumEl) {
                    const msgKey = `cdRip.report.${repStatus}`;
                    const desc = _t(msgKey, "Extraction terminee.");
                    sumEl.textContent = `${desc} (${rep.sectors_clean || 0} propres, ${rep.sectors_corrected || 0} corriges, ${rep.sectors_unreadable || 0} illisibles)`;
                }
                resultCard.style.display = "block";
            }
            if (typeof window.loadLibrary === "function") {
                window.loadLibrary();
            }
        } else if (st === "cancelled") {
            if (progressCard) progressCard.style.display = "none";
            _setBanner(_t("cdRip.statusCancelled", "Extraction annulee et fichiers temporaires purges."), "info");
        } else if (st === "error") {
            if (progressCard) progressCard.style.display = "none";
            _setBanner(data.error || "Erreur extraction CD", "error");
        }
    }

    async function openReportModal(albumPath) {
        const modal = _byId("cd-rip-report-modal");
        const body = _byId("cd-report-modal-body");
        if (!modal || !body || !albumPath) return;

        body.innerHTML = `<p class="text-muted">Chargement...</p>`;
        modal.style.display = "flex";

        try {
            const resp = await fetch(`/api/cd/rip/report?album_dir=${encodeURIComponent(albumPath)}`);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            const rep = data && data.report ? data.report : {};
            const st = String(rep.status || "perfect");
            const badgeCls = st === "degraded" ? "cd-q-degraded" : (st === "corrected" ? "cd-q-corrected" : "cd-q-perfect");
            const badgeTxt = st === "degraded"
                ? _t("cdRip.reportBadgeDegraded", "CD Degrade")
                : (st === "corrected" ? _t("cdRip.reportBadgeCorrected", "CD Corrige") : _t("cdRip.reportBadgePerfect", "CD Parfait"));

            const tracks = Array.isArray(rep.tracks) ? rep.tracks : [];
            const rowsHtml = tracks.map((t) => `
                <tr>
                    <td class="cd-mono">${String(t.track_number || 0).padStart(2, "0")}</td>
                    <td>${_esc(t.status || "perfect")}</td>
                    <td class="cd-mono">${Number(t.sectors_clean || 0)}</td>
                    <td class="cd-mono">${Number(t.sectors_corrected || 0)}</td>
                    <td class="cd-mono">${Number(t.sectors_unreadable || 0)}</td>
                </tr>
            `).join("");

            body.innerHTML = `
                <div class="cd-report-overview">
                    <span class="cd-quality-badge ${badgeCls}">${_esc(badgeTxt)}</span>
                    <span class="cd-mono">${_esc(rep.audio_format || "")} / ${_esc(rep.rip_mode || "")}</span>
                </div>
                <p class="text-muted" style="margin: 8px 0 12px;">
                    Secteurs : ${Number(rep.sectors_clean || 0)} propres, ${Number(rep.sectors_corrected || 0)} corriges, ${Number(rep.sectors_unreadable || 0)} illisibles
                </p>
                <div class="cd-tracks-table-wrap">
                    <table class="cd-tracks-table">
                        <thead>
                            <tr>
                                <th>#</th>
                                <th>Statut</th>
                                <th>Propres</th>
                                <th>Corriges</th>
                                <th>Illisibles</th>
                            </tr>
                        </thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
            `;
        } catch (err) {
            body.innerHTML = `<p class="text-danger">${_esc(err && err.message ? err.message : "Rapport indisponible")}</p>`;
        }
    }

    function closeReportModal() {
        const modal = _byId("cd-rip-report-modal");
        if (modal) modal.style.display = "none";
    }

    async function syncActiveStatus() {
        try {
            const resp = await fetch("/api/cd/rip/status");
            if (!resp.ok) return;
            const data = await resp.json();
            if (data && data.active && Array.isArray(data.jobs) && data.jobs.length > 0) {
                handleWsStatus(data.jobs[0]);
            }
        } catch (_) {}
    }

    function init() {
        if (state.initialized) return;
        state.initialized = true;

        _restoreRipPrefs();
        ["cd-format-select", "cd-mode-select", "cd-speed-select", "cd-eject-when-done"].forEach((id) => {
            const el = _byId(id);
            if (el) {
                el.addEventListener("change", _saveRipPrefs);
            }
        });
        _bindMainPlayerPlayListener();

        const refreshBtn = _byId("cd-refresh-drives-btn");
        if (refreshBtn) refreshBtn.addEventListener("click", () => { refreshDrives().catch(() => {}); });

        const scanBtn = _byId("cd-scan-btn");
        if (scanBtn) scanBtn.addEventListener("click", () => { scanDisc().catch(() => {}); });

        const ejectBtn = _byId("cd-eject-btn");
        if (ejectBtn) ejectBtn.addEventListener("click", () => { ejectDrive().catch(() => {}); });

        const startBtn = _byId("cd-start-rip-btn");
        if (startBtn) startBtn.addEventListener("click", () => { startRip().catch(() => {}); });

        const cancelBtn = _byId("cd-cancel-rip-btn");
        if (cancelBtn) cancelBtn.addEventListener("click", () => { cancelRip().catch(() => {}); });

        const driveSel = _byId("cd-drive-select");
        if (driveSel) {
            driveSel.addEventListener("change", () => {
                state.selectedDrive = driveSel.value || "";
            });
        }

        const relSel = _byId("cd-mb-release-select");
        if (relSel) {
            relSel.addEventListener("change", () => {
                const idx = Number(relSel.value);
                if (idx >= 0 && state.mbReleases[idx]) {
                    _applyReleaseToForm(state.mbReleases[idx]);
                }
            });
        }

        const selectAll = _byId("cd-select-all-tracks");
        if (selectAll) {
            selectAll.addEventListener("change", () => {
                const tbody = _byId("cd-tracks-tbody");
                if (!tbody) return;
                tbody.querySelectorAll(".cd-track-check").forEach((chk) => {
                    chk.checked = selectAll.checked;
                });
            });
        }

        const goLocalBtn = _byId("cd-data-disc-go-local-btn");
        if (goLocalBtn) {
            goLocalBtn.addEventListener("click", () => {
                if (typeof window.switchWorkflowTab === "function") {
                    window.switchWorkflowTab("tab-download");
                }
            });
        }

        const openSasBtn = _byId("cd-open-in-sas-btn");
        if (openSasBtn) {
            openSasBtn.addEventListener("click", () => {
                if (typeof window.setTempSasSourceFilter === "function") {
                    window.setTempSasSourceFilter("cd");
                }
                if (typeof window.switchWorkflowTab === "function") {
                    window.switchWorkflowTab("tab-editor");
                }
                if (state.lastOutputAlbumDir && typeof window.loadAlbumInEditor === "function") {
                    window.loadAlbumInEditor(state.lastOutputAlbumDir, false).catch(() => {});
                }
            });
        }

        const emptyGoCd = _byId("btn-empty-sas-go-cd");
        if (emptyGoCd) {
            emptyGoCd.addEventListener("click", () => {
                if (typeof window.switchWorkflowTab === "function") {
                    window.switchWorkflowTab("tab-cd-rip");
                }
            });
        }

        const modalClose = _byId("cd-report-modal-close");
        if (modalClose) modalClose.addEventListener("click", closeReportModal);
        const modalBackdrop = _byId("cd-rip-report-modal");
        if (modalBackdrop) {
            modalBackdrop.addEventListener("click", (e) => {
                if (e.target === modalBackdrop) closeReportModal();
            });
        }

        // Autocompletion bibliotheque sur Genre, Artiste (album + pistes) et Album
        _bindAcInput(_byId("cd-field-genre"), "genres");
        _bindAcInput(_byId("cd-field-artist"), "artists");
        _bindAcInput(_byId("cd-field-album"), "albums");
        const tracksTbody = _byId("cd-tracks-tbody");
        if (tracksTbody) {
            tracksTbody.addEventListener("focusin", (e) => {
                if (e.target && e.target.classList && e.target.classList.contains("cd-track-artist-input")) {
                    _bindAcInput(e.target, "artists");
                    _showAcForInput(e.target, "artists");
                }
            });
        }
    }

    function onTabOpened() {
        init();
        loadAutocompleteSuggestions(true).catch(() => {});
        if (!state.drivesLoadedOnce) {
            refreshDrives().catch(() => {});
        }
        syncActiveStatus().catch(() => {});
    }

    if (typeof document !== "undefined") {
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", init);
        } else {
            init();
        }
    }

    window.CdRipperUI = {
        init,
        onTabOpened,
        loadAutocompleteSuggestions,
        refreshAutocompleteFromSas,
        refreshDrives,
        scanDisc,
        ejectDrive,
        startRip,
        cancelRip,
        toggleTrackPreview,
        stopPreview,
        handleWsProgress,
        handleWsStatus,
        openReportModal,
        closeReportModal,
    };
})();
