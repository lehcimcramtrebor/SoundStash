/**
 * SoundStash Workshop - Controleur UI Rip CD Audio (onglet dedie #tab-cd-rip)
 * Detection materielle paresseuse (uniquement a l'ouverture de l'onglet),
 * garde-fou PartyLock, MusicBrainz/CD-Text, progression WS temps reel et modale rapport.
 */
(function () {
    "use strict";

    const CD_PREFS_STORAGE_KEY = "soundstash_cd_rip_prefs_v1";
    const CD_MULTIDISC_STORAGE_KEY = "soundstash_cd_rip_multidisc_v1";
    const CD_MULTIDISC_TTL_MS = 24 * 60 * 60 * 1000;
    const MULTIDISC_OVERRIDE_FIELDS = ["album", "artist", "year", "genre", "total_discs"];
    const PRESENCE_POLL_INTERVAL_MS = 2800;
    const AUTO_SCAN_STABILIZE_MS = 1350;
    const AUTO_SCAN_RETRY_DELAY_MS = 1200;
    const DECISION_REQUEST_TIMEOUT_MS = 12000;
    const DECISION_POLL_INTERVAL_MS = 600;
    const DECISION_POLL_MAX_TICKS = 20;

    const ATTEMPT_ACTION_LABELS = {
        retry_paranoid: "Mode Rayé",
        retry_track: "Nouvel essai",
        eject_for_clean: "Éjection / nettoyage",
        force_mask: "Forcer la piste",
    };

    const state = {
        initialized: false,
        drivesLoadedOnce: false,
        drives: [],
        selectedDrive: "",
        lastInspect: null,
        mbReleases: [],
        pendingMultiDiscRef: null,
        activeRip: false,
        metadataLocked: false,
        scanning: false,
        cancelling: false,
        cancelPollTimer: null,
        presencePollTimer: null,
        presenceRequestInFlight: false,
        lastPresence: null,
        analyzedWhilePresent: false,
        autoScanTimer: null,
        lastRipAutoEject: false,
        lifecycleObserversBound: false,
        ripStartedAtMs: 0,
        lastTotalAudioSec: 0,
        speedSamples: [],
        emaInstSpeed: null,
        lastOutputAlbumDir: null,
        sessionHistory: [],
        selectedHistoryRipId: null,
        coverLoadSeq: 0,
        coverLoadAbort: null,
        coverBlobUrl: null,
        activePrompt: null,
        activePromptDrive: "",
        lastJobSnapshot: null,
        lastDecisionSeq: -1,
        decisionBusy: false,
        decisionPollTimer: null,
        stopDeleteConfirmOpen: false,
        stopDeleteEscHandler: null,
        libraryConflict: null,
        conflictCheckTimer: null,
        conflictCheckSeq: 0,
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

    function clearMultiDiscContext() {
        try {
            if (typeof localStorage !== "undefined" && localStorage) {
                if (typeof localStorage.removeItem === "function") {
                    localStorage.removeItem(CD_MULTIDISC_STORAGE_KEY);
                } else if (typeof localStorage.setItem === "function") {
                    localStorage.setItem(CD_MULTIDISC_STORAGE_KEY, "");
                }
            }
        } catch (_) {}
    }

    function _sanitizeManualOverrides(rawOverrides) {
        const clean = {};
        if (!rawOverrides || typeof rawOverrides !== "object") return clean;
        MULTIDISC_OVERRIDE_FIELDS.forEach((key) => {
            if (!Object.prototype.hasOwnProperty.call(rawOverrides, key)) return;
            const val = rawOverrides[key];
            if (key === "total_discs") {
                const n = Number(val);
                if (Number.isFinite(n) && n >= 1) clean.total_discs = Math.floor(n);
            } else if (val !== undefined && val !== null) {
                clean[key] = String(val).trim();
            }
        });
        return clean;
    }

    function loadMultiDiscContext(nowMs = Date.now()) {
        try {
            if (typeof localStorage === "undefined" || !localStorage || typeof localStorage.getItem !== "function") {
                return null;
            }
            const raw = localStorage.getItem(CD_MULTIDISC_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object") {
                clearMultiDiscContext();
                return null;
            }
            const updatedAt = Number(parsed.updated_at);
            if (!Number.isFinite(updatedAt) || (nowMs - updatedAt) > CD_MULTIDISC_TTL_MS) {
                clearMultiDiscContext();
                return null;
            }
            const releaseMbid = String(parsed.release_mbid || "").trim();
            const releaseGroupMbid = String(parsed.release_group_mbid || "").trim();
            const totalDiscs = Math.max(1, Math.floor(Number(parsed.total_discs || 1)));
            if ((!releaseMbid && !releaseGroupMbid) || totalDiscs <= 1) {
                return null;
            }
            const rippedDiscs = Array.from(
                new Set(
                    (Array.isArray(parsed.ripped_discs) ? parsed.ripped_discs : [])
                        .map((d) => Math.floor(Number(d)))
                        .filter((d) => Number.isFinite(d) && d >= 1)
                )
            ).sort((a, b) => a - b);
            const rippedDiscIds = Array.from(
                new Set(
                    (Array.isArray(parsed.ripped_discids) ? parsed.ripped_discids : [])
                        .map((id) => String(id || "").trim())
                        .filter(Boolean)
                )
            );
            const lastDiscNum = Math.max(
                1,
                Math.floor(Number(parsed.last_disc_number || rippedDiscs[rippedDiscs.length - 1] || 1))
            );
            return {
                release_mbid: releaseMbid,
                release_group_mbid: releaseGroupMbid,
                title: String(parsed.title || "").trim(),
                artist: String(parsed.artist || "").trim(),
                year: String(parsed.year || "").trim(),
                country: String(parsed.country || "").trim(),
                genre: String(parsed.genre || "").trim(),
                total_discs: totalDiscs,
                manual_overrides: _sanitizeManualOverrides(parsed.manual_overrides),
                ripped_discs: rippedDiscs,
                ripped_discids: rippedDiscIds,
                last_disc_number: lastDiscNum,
                updated_at: updatedAt,
            };
        } catch (_) {
            return null;
        }
    }

    function saveMultiDiscContext(ctx) {
        if (!ctx || typeof ctx !== "object") return;
        try {
            if (typeof localStorage === "undefined" || !localStorage || typeof localStorage.setItem !== "function") {
                return;
            }
            const payload = {
                release_mbid: String(ctx.release_mbid || "").trim(),
                release_group_mbid: String(ctx.release_group_mbid || "").trim(),
                title: String(ctx.title || "").trim(),
                artist: String(ctx.artist || "").trim(),
                year: String(ctx.year || "").trim(),
                country: String(ctx.country || "").trim(),
                genre: String(ctx.genre || "").trim(),
                total_discs: Math.max(1, Math.floor(Number(ctx.total_discs || 1))),
                manual_overrides: _sanitizeManualOverrides(ctx.manual_overrides),
                ripped_discs: Array.from(
                    new Set(
                        (Array.isArray(ctx.ripped_discs) ? ctx.ripped_discs : [])
                            .map((d) => Math.floor(Number(d)))
                            .filter((d) => Number.isFinite(d) && d >= 1)
                    )
                ).sort((a, b) => a - b),
                ripped_discids: Array.from(
                    new Set(
                        (Array.isArray(ctx.ripped_discids) ? ctx.ripped_discids : [])
                            .map((id) => String(id || "").trim())
                            .filter(Boolean)
                    )
                ),
                last_disc_number: Math.max(1, Math.floor(Number(ctx.last_disc_number || 1))),
                updated_at: Number.isFinite(Number(ctx.updated_at)) ? Number(ctx.updated_at) : Date.now(),
            };
            localStorage.setItem(CD_MULTIDISC_STORAGE_KEY, JSON.stringify(payload));
        } catch (_) {}
    }

    function selectMatchingReleaseIndex(releases, ctx) {
        if (!Array.isArray(releases) || releases.length === 0 || !ctx || typeof ctx !== "object") {
            return { index: 0, matchLevel: "none" };
        }
        const ctxReleaseId = String(ctx.release_mbid || "").trim();
        if (ctxReleaseId) {
            for (let i = 0; i < releases.length; i++) {
                const rel = releases[i];
                if (rel && String(rel.release_mbid || "").trim() === ctxReleaseId) {
                    return { index: i, matchLevel: "exact" };
                }
            }
        }

        const ctxGroupId = String(ctx.release_group_mbid || "").trim();
        const ctxTotalDiscs = Math.floor(Number(ctx.total_discs || 1));
        if (!ctxGroupId || ctxTotalDiscs <= 1) {
            return { index: 0, matchLevel: "none" };
        }

        const ctxCountry = String(ctx.country || "").trim().toLowerCase();
        const ctxYear = String(ctx.year || "").trim();
        const ctxNormTitle = _normSearch(ctx.title || "");

        const candidates = [];
        for (let i = 0; i < releases.length; i++) {
            const rel = releases[i];
            if (!rel) continue;
            const relGroupId = String(rel.release_group_mbid || "").trim();
            const relTotalDiscs = Math.floor(Number(rel.total_discs || 1));
            if (relGroupId !== ctxGroupId || relTotalDiscs !== ctxTotalDiscs || relTotalDiscs <= 1) {
                continue;
            }
            let score = 0;
            const relCountry = String(rel.country || "").trim().toLowerCase();
            if (ctxCountry && relCountry && relCountry === ctxCountry) score += 4;
            const relYear = String(rel.year || "").trim();
            if (ctxYear && relYear && relYear === ctxYear) score += 2;
            const relNormTitle = _normSearch(rel.title || "");
            if (ctxNormTitle && relNormTitle && relNormTitle === ctxNormTitle) score += 1;
            candidates.push({ index: i, score });
        }

        if (candidates.length === 1) {
            return { index: candidates[0].index, matchLevel: "group" };
        }
        if (candidates.length > 1) {
            candidates.sort((a, b) => b.score - a.score);
            if (candidates[0].score > candidates[1].score) {
                return { index: candidates[0].index, matchLevel: "group" };
            }
        }
        return { index: 0, matchLevel: "none" };
    }

    function _isSameMultiDiscBoxset(prev, ref, effTotalDiscs) {
        if (!prev || !ref) return false;
        if (prev.release_mbid && ref.release_mbid && prev.release_mbid === ref.release_mbid) {
            return true;
        }
        if (
            prev.release_group_mbid
            && ref.release_group_mbid
            && prev.release_group_mbid === ref.release_group_mbid
            && Number(prev.total_discs || 1) === effTotalDiscs
            && effTotalDiscs > 1
        ) {
            return true;
        }
        return false;
    }

    function _commitMultiDiscContextOnSuccess(ref, wsData) {
        const effDisc = Math.max(
            1,
            Math.floor(Number((ref && ref.disc_number) || (wsData && wsData.disc_number) || 1))
        );
        const effTotal = Math.max(
            effDisc,
            Math.floor(
                Number(
                    (ref && ref.total_discs)
                    || (wsData && wsData.total_discs)
                    || (wsData && wsData.report_summary && wsData.report_summary.disc_total)
                    || 1
                )
            )
        );

        if (effTotal <= 1 && effDisc <= 1) {
            clearMultiDiscContext();
            return;
        }
        if (!ref || (!ref.release_mbid && !ref.release_group_mbid)) {
            clearMultiDiscContext();
            return;
        }

        const prev = loadMultiDiscContext();
        const sameBox = _isSameMultiDiscBoxset(prev, ref, effTotal);
        const rippedDiscs = sameBox && Array.isArray(prev.ripped_discs)
            ? prev.ripped_discs.slice()
            : [];
        if (!rippedDiscs.includes(effDisc)) rippedDiscs.push(effDisc);
        rippedDiscs.sort((a, b) => a - b);

        const rippedDiscIds = sameBox && Array.isArray(prev.ripped_discids)
            ? prev.ripped_discids.slice()
            : [];
        const curDiscId = String(ref.discid || "").trim();
        if (curDiscId && !rippedDiscIds.includes(curDiscId)) {
            rippedDiscIds.push(curDiscId);
        }

        let allDiscsRipped = effTotal > 1;
        for (let d = 1; d <= effTotal; d++) {
            if (!rippedDiscs.includes(d)) {
                allDiscsRipped = false;
                break;
            }
        }
        if (allDiscsRipped) {
            clearMultiDiscContext();
            return;
        }

        const mergedOverrides = _sanitizeManualOverrides(ref.manual_overrides);
        saveMultiDiscContext({
            release_mbid: ref.release_mbid || (sameBox && prev ? prev.release_mbid : ""),
            release_group_mbid: ref.release_group_mbid || (sameBox && prev ? prev.release_group_mbid : ""),
            title: ref.title || (sameBox && prev ? prev.title : ""),
            artist: ref.artist || (sameBox && prev ? prev.artist : ""),
            year: ref.year || (sameBox && prev ? prev.year : ""),
            country: ref.country || (sameBox && prev ? prev.country : ""),
            genre: ref.genre || (sameBox && prev ? prev.genre : ""),
            total_discs: effTotal,
            manual_overrides: mergedOverrides,
            ripped_discs: rippedDiscs,
            ripped_discids: rippedDiscIds,
            last_disc_number: effDisc,
            updated_at: Date.now(),
        });
    }

    function _hideMbRematchHint() {
        const hintEl = _byId("cd-mb-rematch-hint");
        if (!hintEl) return;
        hintEl.textContent = "";
        hintEl.className = "cd-mb-rematch-hint";
        hintEl.style.display = "none";
    }

    function _renderMbRematchHint(match, rel, ctx, alreadyRipped) {
        const hintEl = _byId("cd-mb-rematch-hint");
        if (!hintEl || !match || match.matchLevel === "none" || !ctx) {
            _hideMbRematchHint();
            return;
        }
        const refDisc = Math.max(
            1,
            Math.floor(
                Number(
                    ctx.last_disc_number
                    || (Array.isArray(ctx.ripped_discs) && ctx.ripped_discs[ctx.ripped_discs.length - 1])
                    || 1
                )
            )
        );
        const editionMeta = [rel && rel.country, rel && rel.year].filter(Boolean).join(" / ");
        const baseTemplate = match.matchLevel === "group"
            ? _t("cdRip.mbRematchGroup", "Édition rapprochée du CD {disc}")
            : _t("cdRip.mbRematchExact", "Édition recalée sur le CD {disc}");
        let msg = baseTemplate.replace("{disc}", String(refDisc));
        if (editionMeta) {
            msg += ` (${editionMeta})`;
        }
        const hasManualOverrides = Boolean(
            ctx.manual_overrides && Object.keys(ctx.manual_overrides).length > 0
        );
        if (hasManualOverrides) {
            msg += ` — ${_t("cdRip.mbRematchManualTags", "tags manuels repris")}`;
        }
        if (alreadyRipped) {
            msg += ` · ${_t("cdRip.mbAlreadyRippedWarn", "Ce disque a déjà été extrait dans cette session")}`;
        }
        hintEl.textContent = msg;
        hintEl.className = alreadyRipped ? "cd-mb-rematch-hint is-warning" : "cd-mb-rematch-hint";
        hintEl.style.display = "inline-flex";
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
        const playTitle = _t("cdRip.previewPlayTitle", "Pré-écouter la piste");
        const stopTitle = _t("cdRip.previewStopTitle", "Arrêter la pré-écoute");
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
        if (!_isRipTabVisible()) {
            _stopPresencePolling();
        }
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

    function _updateDriveOptionMediaTag(driveLetter, hasDisc) {
        const sel = _byId("cd-drive-select");
        if (!sel || !driveLetter) return;
        Array.from(sel.options || []).forEach((opt) => {
            if (opt.value === driveLetter) {
                opt.textContent = hasDisc ? `${driveLetter} (CD)` : driveLetter;
            }
        });
    }

    const CD_METADATA_LOCK_TOOLTIP = "Tags verrouillés pendant l'extraction (modifiables ensuite dans le Sas).";

    function setDiscMetadataLocked(locked) {
        const isLocked = Boolean(locked);
        state.metadataLocked = isLocked;
        if (isLocked) {
            _closeAcDropdown();
        }

        const fieldIds = [
            "cd-field-album",
            "cd-field-artist",
            "cd-field-year",
            "cd-field-genre",
            "cd-field-disc-num",
            "cd-field-total-discs",
            "cd-mb-release-select",
            "cd-select-all-tracks",
            "cd-cover-refresh-btn",
        ];
        fieldIds.forEach((id) => {
            const el = _byId(id);
            if (!el) return;
            el.disabled = isLocked;
            if (isLocked) {
                if (el.dataset.origTitle === undefined) {
                    el.dataset.origTitle = el.getAttribute("title") || "";
                }
                el.title = CD_METADATA_LOCK_TOOLTIP;
            } else if (el.dataset.origTitle !== undefined) {
                if (el.dataset.origTitle) el.title = el.dataset.origTitle;
                else el.removeAttribute("title");
            }
        });

        const tbody = _byId("cd-tracks-tbody");
        if (tbody) {
            tbody
                .querySelectorAll(".cd-track-check, .cd-track-title-input, .cd-track-artist-input")
                .forEach((el) => {
                    el.disabled = isLocked;
                    if (isLocked) el.title = CD_METADATA_LOCK_TOOLTIP;
                    else el.removeAttribute("title");
                });
        }

        const conflictBanner = _byId("cd-library-conflict-banner");
        if (conflictBanner) {
            conflictBanner
                .querySelectorAll('input[name="cd-conflict-strategy"]')
                .forEach((el) => {
                    el.disabled = isLocked;
                });
        }

        const metaCard = typeof document !== "undefined"
            ? document.querySelector("#cd-disc-workspace .cd-meta-tracks-card")
            : null;
        if (metaCard) {
            metaCard.classList.toggle("cd-meta-locked", isLocked);
            let hintEl = _byId("cd-meta-lock-hint");
            if (isLocked && !hintEl && typeof document !== "undefined") {
                hintEl = document.createElement("div");
                hintEl.id = "cd-meta-lock-hint";
                hintEl.className = "cd-meta-lock-hint";
                hintEl.textContent = CD_METADATA_LOCK_TOOLTIP;
                const mbBar = metaCard.querySelector(".cd-mb-bar");
                if (mbBar && mbBar.parentNode === metaCard) {
                    metaCard.insertBefore(hintEl, mbBar.nextSibling);
                } else {
                    metaCard.insertBefore(hintEl, metaCard.firstChild);
                }
            }
            if (hintEl) {
                hintEl.style.display = isLocked ? "block" : "none";
            }
        }
    }

    function clearDisplayedDisc(options = {}) {
        const preserveResultCard = Boolean(options && options.preserveResultCard);
        setDiscMetadataLocked(false);
        stopPreview(true);
        if (state.conflictCheckTimer) {
            clearTimeout(state.conflictCheckTimer);
            state.conflictCheckTimer = null;
        }
        state.conflictCheckSeq += 1;

        const setVal = (id, val) => {
            const el = _byId(id);
            if (el) el.value = val;
        };
        setVal("cd-field-album", "");
        setVal("cd-field-artist", "");
        setVal("cd-field-year", "");
        setVal("cd-field-genre", "");
        setVal("cd-field-disc-num", "1");
        setVal("cd-field-total-discs", "1");

        const relSel = _byId("cd-mb-release-select");
        if (relSel) relSel.innerHTML = "";
        const relWrap = _byId("cd-mb-release-wrap");
        if (relWrap) relWrap.style.display = "none";
        const mbPill = _byId("cd-mb-status-pill");
        if (mbPill) {
            mbPill.textContent = "";
            mbPill.className = "cd-mb-pill";
        }
        _hideMbRematchHint();

        _resetCoverPreview();

        const enhancedNotice = _byId("cd-enhanced-notice");
        if (enhancedNotice) enhancedNotice.style.display = "none";

        const tbody = _byId("cd-tracks-tbody");
        if (tbody) tbody.innerHTML = "";
        const master = _byId("cd-select-all-tracks");
        if (master) master.checked = true;

        state.lastInspect = null;
        state.mbReleases = [];
        state.lastTotalAudioSec = 0;

        _hideLibraryConflictBanner();

        if (!preserveResultCard) {
            const resultCard = _byId("cd-result-card");
            if (resultCard) resultCard.style.display = "none";
            const histCard = _byId("cd-session-history");
            if (histCard) histCard.style.display = "none";
        }

        const title = state.selectedDrive || _t("cdRip.noDriveTitle", "Aucun lecteur optique détecté");
        const desc = state.selectedDrive
            ? _t("cdRip.emptyDriveDesc", "Insérez un CD Audio dans le lecteur sélectionné puis cliquez sur Analyser le CD.")
            : _t("cdRip.noDriveDesc", "Branchez un lecteur CD/DVD USB ou interne puis cliquez sur Actualiser.");
        _showEmptyState(title, desc, false);
    }

    function _isRipTabVisible() {
        if (typeof document === "undefined" || document.hidden) return false;
        const drawerOpen = Boolean(
            window.isWorkshopDrawerOpen
            || (document.body && document.body.classList.contains("workshop-drawer-open"))
        );
        const tabEl = _byId("tab-cd-rip");
        const tabActive = Boolean(tabEl && tabEl.classList.contains("active"));
        return drawerOpen && tabActive;
    }

    function _isRipTabIdleActive() {
        return (
            _isRipTabVisible()
            && !state.activeRip
            && !state.scanning
            && !state.activePrompt
            && !state.autoScanTimer
            && Boolean(state.selectedDrive)
        );
    }

    function _cancelPendingAutoScan() {
        if (state.autoScanTimer) {
            clearTimeout(state.autoScanTimer);
            state.autoScanTimer = null;
        }
    }

    function _stopPresencePolling() {
        if (state.presencePollTimer) {
            clearInterval(state.presencePollTimer);
            state.presencePollTimer = null;
        }
        _cancelPendingAutoScan();
    }

    function _startPresencePolling() {
        if (!_isRipTabVisible() || state.activeRip || state.activePrompt || !state.selectedDrive) {
            _stopPresencePolling();
            return;
        }
        if (state.presencePollTimer !== null) return;
        state.presencePollTimer = setInterval(() => {
            _pollDrivePresenceOnce().catch(() => {});
        }, PRESENCE_POLL_INTERVAL_MS);
    }

    function _syncPresencePollingState() {
        if (_isRipTabVisible() && !state.activeRip && !state.activePrompt && Boolean(state.selectedDrive)) {
            _startPresencePolling();
        } else {
            _stopPresencePolling();
        }
    }

    async function _pollDrivePresenceOnce() {
        if (!_isRipTabIdleActive() || state.presenceRequestInFlight) return;
        const drive = state.selectedDrive;
        if (!drive) return;

        state.presenceRequestInFlight = true;
        try {
            const resp = await fetch(`/api/cd/rip/drive-presence?drive=${encodeURIComponent(drive)}`);
            if (!resp.ok) return;
            const data = await resp.json();
            if (!data || data.busy) return;
            if (!_isRipTabIdleActive() || state.selectedDrive !== drive) return;

            const prev = state.lastPresence;
            const now = Boolean(data.has_disc);
            state.lastPresence = now;
            _updateDriveOptionMediaTag(drive, now);

            if (!now) {
                state.analyzedWhilePresent = false;
                _cancelPendingAutoScan();
                if (prev === true || state.lastInspect !== null) {
                    clearDisplayedDisc({ preserveResultCard: true });
                }
                return;
            }

            // Disque present
            if (prev === false) {
                // Transition absent -> present : delai de stabilisation puis analyse unique
                if (!state.analyzedWhilePresent) {
                    state.analyzedWhilePresent = true;
                    _setBanner("Nouveau CD détecté, préparation de l'analyse...", "info");
                    _cancelPendingAutoScan();
                    state.autoScanTimer = setTimeout(() => {
                        state.autoScanTimer = null;
                        if (!_isRipTabVisible() || state.activeRip || state.activePrompt || state.scanning) {
                            return;
                        }
                        if (state.selectedDrive !== drive) return;
                        scanDisc({ autoTriggered: true, maxRetries: 2 }).catch(() => {});
                    }, AUTO_SCAN_STABILIZE_MS);
                }
                return;
            }

            if (prev === null) {
                // Ouverture initiale de l'onglet : ne jamais ecraser une fiche deja affichee
                if (state.lastInspect !== null) {
                    state.analyzedWhilePresent = true;
                } else if (!state.analyzedWhilePresent) {
                    state.analyzedWhilePresent = true;
                    scanDisc({ autoTriggered: true, maxRetries: 1 }).catch(() => {});
                }
            }
        } catch (_) {
            // Silencieux en polling de fond
        } finally {
            state.presenceRequestInFlight = false;
        }
    }

    function _bindPresenceLifecycleObservers() {
        if (state.lifecycleObserversBound || typeof document === "undefined") return;
        state.lifecycleObserversBound = true;

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                _stopPresencePolling();
            } else {
                _syncPresencePollingState();
            }
        });

        if (typeof MutationObserver === "function") {
            const obs = new MutationObserver(() => {
                _syncPresencePollingState();
            });
            const tabEl = _byId("tab-cd-rip");
            if (tabEl) {
                obs.observe(tabEl, { attributes: true, attributeFilter: ["class"] });
            }
            if (document.body) {
                obs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
            }
        }
    }

    function _checkPartyLockGuard() {
        if (!window.isPartyLockActive) return true;
        if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
            window.PartyLock.requestUnlock(
                _t("cdRip.partyLockPrompt", "Le Mode Soirée est actif : déverrouillez-le pour lancer ou annuler une extraction CD.")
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
        setDiscMetadataLocked(state.activeRip);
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
                    _t("cdRip.noDriveTitle", "Aucun lecteur optique détecté"),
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
                    state.lastPresence = true;
                    state.analyzedWhilePresent = true;
                    await scanDisc({ autoTriggered: true, maxRetries: 1 });
                } else {
                    state.lastPresence = false;
                    state.analyzedWhilePresent = false;
                    _showEmptyState(
                        state.selectedDrive,
                        _t("cdRip.emptyDriveDesc", "Insérez un CD Audio dans le lecteur sélectionné puis cliquez sur Analyser le CD."),
                        false
                    );
                }
            } else if (activeDrv) {
                state.lastPresence = Boolean(activeDrv.has_media);
                if (activeDrv.has_media) state.analyzedWhilePresent = true;
            }
            _syncPresencePollingState();
        } catch (err) {
            _setBanner(err && err.message ? err.message : "Erreur détection lecteurs", "error");
        }
    }

    function _hideLibraryConflictBanner() {
        state.libraryConflict = null;
        const banner = _byId("cd-library-conflict-banner");
        if (banner) banner.style.display = "none";
    }

    function _renderLibraryConflictBanner(result, discNum, totalDiscs, options = {}) {
        const banner = _byId("cd-library-conflict-banner");
        if (!banner) return;
        if (!result || !result.exists || !Array.isArray(result.matches) || result.matches.length === 0) {
            _hideLibraryConflictBanner();
            return;
        }
        state.libraryConflict = result;

        const matches = result.matches;
        const totalTracks = matches.reduce((acc, m) => acc + Number(m.track_count || 0), 0);
        const formatsSet = new Set();
        const discsSet = new Set();
        matches.forEach((m) => {
            (m.formats || []).forEach((f) => { if (f) formatsSet.add(String(f)); });
            (m.disc_numbers || []).forEach((d) => { if (Number(d) >= 1) discsSet.add(Number(d)); });
        });
        const formatsStr = Array.from(formatsSet).join(" / ") || "Audio";
        const discsList = Array.from(discsSet).sort((a, b) => a - b);
        const discsStr = discsList.length > 1
            ? `Disques ${discsList.join(", ")}`
            : (discsList.length === 1 ? `Disque ${discsList[0]}` : "Disque 1");

        const effDisc = Math.max(1, Number(discNum || 1));
        const effTotalDiscs = Math.max(effDisc, Number(totalDiscs || 1));
        const existingIsMultiDisc = Boolean(
            result.is_multi_disc === true
            || discsList.length > 1
            || discsList.some((d) => d > 1)
            || (Array.isArray(result.existing_disc_numbers) && (
                result.existing_disc_numbers.length > 1
                || result.existing_disc_numbers.some((d) => Number(d) > 1)
            ))
        );
        const isMultiDiscContext = Boolean(effTotalDiscs > 1 || effDisc > 1 || existingIsMultiDisc);

        const sumEl = _byId("cd-conflict-summary");
        if (sumEl) {
            const trkLbl = totalTracks > 1 ? `${totalTracks} pistes` : `${totalTracks} piste`;
            sumEl.textContent = isMultiDiscContext
                ? `Album déjà présent dans votre bibliothèque : ${trkLbl} (${formatsStr}) — ${discsStr}`
                : `Album déjà présent dans votre bibliothèque : ${trkLbl} (${formatsStr})`;
        }

        const multiNoteEl = _byId("cd-conflict-multidisc-note");
        if (multiNoteEl) {
            if (isMultiDiscContext && result.same_disc_exists === false) {
                const existLbl = discsList.length > 1
                    ? `Les Disques ${discsList.join(", ")} sont déjà présents`
                    : `Le Disque ${discsList[0] || 1} est déjà présent`;
                multiNoteEl.textContent = `${existLbl} ; vous préparez le Disque ${effDisc} (fusion recommandée).`;
                multiNoteEl.style.display = "block";
            } else {
                multiNoteEl.textContent = "";
                multiNoteEl.style.display = "none";
            }
        }

        const discRow = _byId("cd-conflict-replace-disc-row");
        const discLbl = _byId("cd-conflict-replace-disc-label");
        if (discLbl) {
            discLbl.textContent = `Remplacer uniquement le Disque ${effDisc} à l'intégration`;
        }
        if (discRow) {
            discRow.style.display = isMultiDiscContext ? "flex" : "none";
        }

        const radios = banner.querySelectorAll('input[name="cd-conflict-strategy"]');
        let targetStrategy;
        if (options && options.preserveSelection) {
            let currentVal = "";
            radios.forEach((r) => {
                if (r.checked) currentVal = r.value;
            });
            targetStrategy = currentVal || "merge";
        } else {
            const recRaw = String(result.recommended_action || "merge");
            targetStrategy = (recRaw === "replace_album" || recRaw === "replace_disc" || recRaw === "merge")
                ? recRaw
                : "merge";
        }
        if (!isMultiDiscContext && targetStrategy === "replace_disc") {
            targetStrategy = "replace_album";
        }
        radios.forEach((r) => {
            r.checked = (r.value === targetStrategy);
        });

        banner.style.display = "flex";
    }

    function _syncLibraryConflictDiscFields() {
        if (!state.libraryConflict || !state.libraryConflict.exists) return;
        const discEl = _byId("cd-field-disc-num");
        const totalDiscsEl = _byId("cd-field-total-discs");
        const discNum = Math.max(1, Number((discEl && discEl.value) || 1));
        const totalDiscs = Math.max(discNum, Number((totalDiscsEl && totalDiscsEl.value) || 1));
        _renderLibraryConflictBanner(state.libraryConflict, discNum, totalDiscs, { preserveSelection: true });
    }

    async function checkLibraryConflict() {
        const artistEl = _byId("cd-field-artist");
        const albumEl = _byId("cd-field-album");
        const discEl = _byId("cd-field-disc-num");
        const totalDiscsEl = _byId("cd-field-total-discs");

        const artist = (artistEl && artistEl.value.trim()) || "";
        const album = (albumEl && albumEl.value.trim()) || "";
        const discNum = Math.max(1, Number((discEl && discEl.value) || 1));
        const totalDiscs = Math.max(discNum, Number((totalDiscsEl && totalDiscsEl.value) || 1));

        if (!artist || !album) {
            _hideLibraryConflictBanner();
            return null;
        }

        const seq = ++state.conflictCheckSeq;
        try {
            const resp = await fetch("/api/cd/rip/check-library", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    artist,
                    album,
                    disc_number: discNum,
                }),
            });
            if (!resp.ok || seq !== state.conflictCheckSeq) return null;
            const data = await resp.json();
            if (seq !== state.conflictCheckSeq) return null;
            _renderLibraryConflictBanner(data, discNum, totalDiscs);
            return data;
        } catch (_) {
            if (seq === state.conflictCheckSeq) _hideLibraryConflictBanner();
            return null;
        }
    }

    function _scheduleLibraryConflictCheck() {
        if (state.conflictCheckTimer) clearTimeout(state.conflictCheckTimer);
        state.conflictCheckTimer = setTimeout(() => {
            state.conflictCheckTimer = null;
            checkLibraryConflict().catch(() => {});
        }, 350);
    }

    function _getSelectedConflictPayload(artist, album, discNum) {
        if (!state.libraryConflict || !state.libraryConflict.exists) {
            return { conflict_strategy: "merge", replace_target: null };
        }
        const checked = document.querySelector('#cd-library-conflict-banner input[name="cd-conflict-strategy"]:checked');
        let strategy = (checked && checked.value) || "merge";
        const discRow = _byId("cd-conflict-replace-disc-row");
        if (strategy === "replace_disc" && discRow && discRow.style.display === "none") {
            strategy = "replace_album";
        }
        if (strategy !== "replace_album" && strategy !== "replace_disc") {
            return { conflict_strategy: "merge", replace_target: null };
        }
        const albumDirs = [];
        (state.libraryConflict.matches || []).forEach((m) => {
            if (Array.isArray(m.album_dirs)) {
                m.album_dirs.forEach((d) => { if (d && !albumDirs.includes(d)) albumDirs.push(d); });
            } else if (m.album_dir && !albumDirs.includes(m.album_dir)) {
                albumDirs.push(m.album_dir);
            }
        });
        return {
            conflict_strategy: strategy,
            replace_target: {
                artist: artist || "",
                album: album || "",
                disc_number: Math.max(1, Number(discNum || 1)),
                album_dirs: albumDirs,
            },
        };
    }

    const COVER_PLACEHOLDER_SRC = "/static/placeholder-cover.svg";

    function _revokeCoverBlobUrl() {
        if (state.coverBlobUrl) {
            if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
                try {
                    URL.revokeObjectURL(state.coverBlobUrl);
                } catch (_) {}
            }
            state.coverBlobUrl = null;
        }
    }

    function _resetCoverPreview() {
        state.coverLoadSeq += 1;
        if (state.coverLoadAbort) {
            try {
                state.coverLoadAbort.abort();
            } catch (_) {}
            state.coverLoadAbort = null;
        }
        _revokeCoverBlobUrl();
        const coverEl = _byId("cd-cover-preview");
        if (coverEl) {
            coverEl.classList.remove("is-loading");
            coverEl.src = COVER_PLACEHOLDER_SRC;
        }
        const refreshBtn = _byId("cd-cover-refresh-btn");
        if (refreshBtn) {
            refreshBtn.disabled = Boolean(state.metadataLocked);
        }
    }

    async function _loadCoverPreview(params, options = {}) {
        const forceRefresh = Boolean(options && options.forceRefresh);
        const resetOnStart = Boolean(options && options.resetOnStart);
        const coverEl = _byId("cd-cover-preview");
        const refreshBtn = _byId("cd-cover-refresh-btn");

        if (state.coverLoadAbort) {
            try {
                state.coverLoadAbort.abort();
            } catch (_) {}
            state.coverLoadAbort = null;
        }

        const seq = ++state.coverLoadSeq;
        if (resetOnStart) {
            _revokeCoverBlobUrl();
            if (coverEl) coverEl.src = COVER_PLACEHOLDER_SRC;
        }

        const relId = String((params && params.release_mbid) || "").trim();
        const rgId = String((params && params.release_group_mbid) || "").trim();
        const artist = String((params && params.artist) || "").trim();
        const album = String((params && params.album) || "").trim();

        if (!relId && !rgId && !(artist && album)) {
            _revokeCoverBlobUrl();
            if (coverEl) {
                coverEl.classList.remove("is-loading");
                coverEl.src = COVER_PLACEHOLDER_SRC;
            }
            if (refreshBtn) refreshBtn.disabled = Boolean(state.metadataLocked);
            return false;
        }

        const qs = new URLSearchParams();
        if (relId) qs.set("release_mbid", relId);
        if (rgId) qs.set("release_group_mbid", rgId);
        if (artist) qs.set("artist", artist);
        if (album) qs.set("album", album);
        if (forceRefresh) qs.set("refresh", "1");

        const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        state.coverLoadAbort = ctrl;
        if (coverEl) coverEl.classList.add("is-loading");
        if (refreshBtn) refreshBtn.disabled = true;

        try {
            const resp = await fetch(`/api/cd/cover-preview?${qs.toString()}`, {
                signal: ctrl ? ctrl.signal : undefined,
            });
            if (seq !== state.coverLoadSeq) return false;

            if (resp && resp.ok && typeof resp.blob === "function") {
                const blob = await resp.blob();
                if (seq !== state.coverLoadSeq) return false;
                if (blob && (blob.size === undefined || blob.size > 0)) {
                    const objUrl = (typeof URL !== "undefined" && typeof URL.createObjectURL === "function")
                        ? URL.createObjectURL(blob)
                        : null;
                    if (objUrl) {
                        _revokeCoverBlobUrl();
                        state.coverBlobUrl = objUrl;
                        if (coverEl) coverEl.src = objUrl;
                        return true;
                    }
                }
            }

            if (seq === state.coverLoadSeq) {
                _revokeCoverBlobUrl();
                if (coverEl) coverEl.src = COVER_PLACEHOLDER_SRC;
            }
            return false;
        } catch (err) {
            const isAbort = Boolean(err && (err.name === "AbortError" || String(err.message || "").includes("abort")));
            if (!isAbort && seq === state.coverLoadSeq) {
                _revokeCoverBlobUrl();
                if (coverEl) coverEl.src = COVER_PLACEHOLDER_SRC;
            }
            return false;
        } finally {
            if (state.coverLoadAbort === ctrl) {
                state.coverLoadAbort = null;
            }
            if (seq === state.coverLoadSeq) {
                if (coverEl) coverEl.classList.remove("is-loading");
                if (refreshBtn) refreshBtn.disabled = Boolean(state.metadataLocked);
            }
        }
    }

    function _applyReleaseToForm(rel, options = {}) {
        const albumEl = _byId("cd-field-album");
        const artistEl = _byId("cd-field-artist");
        const yearEl = _byId("cd-field-year");
        const genreEl = _byId("cd-field-genre");
        const discEl = _byId("cd-field-disc-num");
        const totalDiscsEl = _byId("cd-field-total-discs");

        if (albumEl && rel.title) albumEl.value = rel.title;
        if (artistEl && rel.artist) artistEl.value = rel.artist;
        if (yearEl && rel.year) yearEl.value = rel.year;
        if (genreEl && rel.genre) genreEl.value = rel.genre;
        const discNum = Math.max(1, Number(rel.disc_number || 1));
        if (discEl) discEl.value = String(discNum);
        if (totalDiscsEl) totalDiscsEl.value = String(Math.max(discNum, Number(rel.total_discs || 1)));

        const overrides = options && options.overrides && typeof options.overrides === "object"
            ? _sanitizeManualOverrides(options.overrides)
            : null;
        if (overrides) {
            if (albumEl && overrides.album) albumEl.value = overrides.album;
            if (artistEl && overrides.artist) artistEl.value = overrides.artist;
            if (yearEl && Object.prototype.hasOwnProperty.call(overrides, "year")) yearEl.value = overrides.year;
            if (genreEl && Object.prototype.hasOwnProperty.call(overrides, "genre")) genreEl.value = overrides.genre;
            if (totalDiscsEl && overrides.total_discs) {
                totalDiscsEl.value = String(Math.max(discNum, overrides.total_discs));
            }
        }

        const effArtist = (artistEl ? artistEl.value.trim() : "") || rel.artist || "";
        const effAlbum = (albumEl ? albumEl.value.trim() : "") || rel.title || "";

        _loadCoverPreview(
            {
                release_mbid: rel.release_mbid || "",
                release_group_mbid: rel.release_group_mbid || "",
                artist: effArtist,
                album: effAlbum,
            },
            { forceRefresh: false, resetOnStart: false }
        ).catch(() => {});

        const relTracks = Array.isArray(rel.tracks) ? rel.tracks : [];
        const byNum = new Map();
        relTracks.forEach((t) => byNum.set(Number(t.number), t));

        const tbody = _byId("cd-tracks-tbody");
        if (tbody) {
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
        checkLibraryConflict().catch(() => {});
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
                <td colspan="2"><span class="cd-data-badge">${_esc(_t("cdRip.dataTrackIgnoredBadge", "Piste données ignorée"))}</span></td>
                <td class="cd-col-dur">--:--</td>
            `;
            tbody.appendChild(trData);
        }

        const playTitle = _t("cdRip.previewPlayTitle", "Pré-écouter la piste");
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
                <td colspan="2"><span class="cd-data-badge">${_esc(_t("cdRip.dataTrackIgnoredBadge", "Piste données ignorée"))}</span></td>
                <td class="cd-col-dur">--:--</td>
            `;
            tbody.appendChild(trData);
        }

        const master = _byId("cd-select-all-tracks");
        if (master) master.checked = true;
        if (state.metadataLocked) {
            setDiscMetadataLocked(true);
        }
    }

    async function scanDisc(options = {}) {
        const autoTriggered = Boolean(options && options.autoTriggered);
        const maxRetries = Number.isFinite(Number(options && options.maxRetries))
            ? Math.max(0, Number(options.maxRetries))
            : 0;

        stopPreview(true);
        _stopPresencePolling();
        const sel = _byId("cd-drive-select");
        const drive = (sel && sel.value) || state.selectedDrive;
        if (!drive) {
            await refreshDrives();
            return;
        }
        state.selectedDrive = drive;
        state.scanning = true;
        _setBanner(_t("cdRip.statusScanning", "Analyse de la table des matières du CD..."), "info");

        const resultCard = _byId("cd-result-card");
        if (!autoTriggered && resultCard) resultCard.style.display = "none";

        try {
            let data = null;
            let lastErr = null;
            const url = `/api/cd/inspect?drive_letter=${encodeURIComponent(drive)}&lookup_mb=true`;

            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    const resp = await fetch(url);
                    if (!resp.ok) {
                        const errData = await resp.json().catch(() => ({}));
                        throw new Error(errData.detail || `HTTP ${resp.status}`);
                    }
                    data = await resp.json();
                    lastErr = null;
                    if (data && data.has_media) {
                        break;
                    }
                } catch (err) {
                    lastErr = err;
                }
                if (attempt < maxRetries) {
                    await new Promise((resolve) => setTimeout(resolve, AUTO_SCAN_RETRY_DELAY_MS));
                    if (state.activeRip || (autoTriggered && !_isRipTabVisible())) {
                        return;
                    }
                }
            }

            if (lastErr) {
                throw lastErr;
            }
            if (!data) {
                return;
            }

            state.lastInspect = data;
            state.lastTotalAudioSec = Number(data.total_audio_seconds || 0);
            loadAutocompleteSuggestions(true).catch(() => {});
            _setBanner("", "info");

            if (!data.has_media) {
                state.lastPresence = false;
                state.analyzedWhilePresent = false;
                _updateDriveOptionMediaTag(drive, false);
                clearDisplayedDisc({ preserveResultCard: autoTriggered });
                return;
            }

            // Nouveau disque confirme : masquer l'ancien bilan de rip et verrouiller contre re-analyse
            state.lastPresence = true;
            state.analyzedWhilePresent = true;
            _updateDriveOptionMediaTag(drive, true);
            if (resultCard) resultCard.style.display = "none";

            if (data.disc_type === "data_disc_only") {
                _hideLibraryConflictBanner();
                _showEmptyState(
                    drive,
                    _t("cdRip.dataDiscWarning", "Ce disque ne contient que des fichiers de données et aucune piste CD Audio."),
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

            const cdText = data.cd_text || {};
            if (albumEl) albumEl.value = cdText.album_title || "";
            if (artistEl) artistEl.value = cdText.album_artist || "";
            if (yearEl) yearEl.value = "";
            if (genreEl) genreEl.value = cdText.genre || "";
            if (discEl) discEl.value = "1";
            if (totalDiscsEl) totalDiscsEl.value = "1";
            _resetCoverPreview();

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
                const multiCtx = loadMultiDiscContext();
                const match = selectMatchingReleaseIndex(releases, multiCtx);
                const chosenIdx = (match.index >= 0 && match.index < releases.length) ? match.index : 0;
                const chosenRel = releases[chosenIdx];

                if (relSel) {
                    relSel.innerHTML = "";
                    releases.forEach((rel, idx) => {
                        const opt = document.createElement("option");
                        opt.value = String(idx);
                        const suffix = [rel.year, rel.country].filter(Boolean).join(" / ");
                        opt.textContent = `${rel.artist || "?"} - ${rel.title || "?"}${suffix ? ` (${suffix})` : ""}`;
                        relSel.appendChild(opt);
                    });
                    relSel.value = String(chosenIdx);
                }
                if (relWrap) relWrap.style.display = releases.length > 1 ? "flex" : "none";

                const appliedOverrides = (match.matchLevel !== "none" && multiCtx && multiCtx.manual_overrides)
                    ? multiCtx.manual_overrides
                    : null;
                _applyReleaseToForm(chosenRel, { overrides: appliedOverrides });

                if (match.matchLevel !== "none" && multiCtx) {
                    const currentDiscId = String(data.discid || "").trim();
                    const alreadyRipped = Boolean(
                        currentDiscId
                        && Array.isArray(multiCtx.ripped_discids)
                        && multiCtx.ripped_discids.includes(currentDiscId)
                    );
                    _renderMbRematchHint(match, chosenRel, multiCtx, alreadyRipped);
                } else {
                    _hideMbRematchHint();
                }
            } else {
                if (mbPill) {
                    mbPill.textContent = _t("cdRip.mbOfflineOrUnknown", "Disque inconnu ou hors ligne : saisie manuelle et CD-Text disponibles.");
                    mbPill.className = "cd-mb-pill cd-mb-muted";
                }
                if (relWrap) relWrap.style.display = "none";
                _hideMbRematchHint();
                checkLibraryConflict().catch(() => {});
            }
        } catch (err) {
            if (autoTriggered) {
                // Verrou anti-boucle : ne pas re-analyser tant que ce meme disque reste insere
                state.analyzedWhilePresent = true;
            }
            _setBanner(err && err.message ? err.message : "Erreur analyse CD", "error");
        } finally {
            state.scanning = false;
            _syncPresencePollingState();
        }
    }

    async function ejectDrive() {
        if (!_checkPartyLockGuard()) return;
        stopPreview(true);
        _stopPresencePolling();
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
            state.lastPresence = false;
            state.analyzedWhilePresent = false;
            _updateDriveOptionMediaTag(drive, false);
            clearDisplayedDisc({ preserveResultCard: true });
        } catch (err) {
            _setBanner(err && err.message ? err.message : "Éjection impossible", "error");
        } finally {
            _syncPresencePollingState();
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
            _setBanner("Sélectionnez au moins une piste audio.", "error");
            return;
        }

        const relSel = _byId("cd-mb-release-select");
        const relIdx = relSel ? Number(relSel.value) : -1;
        const activeRel = (relIdx >= 0 && state.mbReleases[relIdx]) ? state.mbReleases[relIdx] : null;

        const speedVal = Number((_byId("cd-speed-select") && _byId("cd-speed-select").value) || 0);
        const albumVal = (_byId("cd-field-album") && _byId("cd-field-album").value.trim()) || null;
        const artistVal = (_byId("cd-field-artist") && _byId("cd-field-artist").value.trim()) || null;
        const yearVal = (_byId("cd-field-year") && _byId("cd-field-year").value.trim()) || null;
        const genreVal = (_byId("cd-field-genre") && _byId("cd-field-genre").value.trim()) || null;
        const discNumVal = Math.max(1, Number((_byId("cd-field-disc-num") && _byId("cd-field-disc-num").value) || 1));
        const totalDiscsVal = Math.max(1, Number((_byId("cd-field-total-discs") && _byId("cd-field-total-discs").value) || 1));
        const conflictChoice = _getSelectedConflictPayload(artistVal, albumVal, discNumVal);

        const manualOverrides = {};
        if (activeRel) {
            if ((albumVal || "") !== String(activeRel.title || "").trim()) {
                manualOverrides.album = albumVal || "";
            }
            if ((artistVal || "") !== String(activeRel.artist || "").trim()) {
                manualOverrides.artist = artistVal || "";
            }
            if ((yearVal || "") !== String(activeRel.year || "").trim()) {
                manualOverrides.year = yearVal || "";
            }
            if ((genreVal || "") !== String(activeRel.genre || "").trim()) {
                manualOverrides.genre = genreVal || "";
            }
            const relTotalDiscs = Math.max(1, Math.floor(Number(activeRel.total_discs || 1)));
            if (totalDiscsVal !== relTotalDiscs) {
                manualOverrides.total_discs = totalDiscsVal;
            }
        }

        const pendingRef = {
            release_mbid: activeRel ? String(activeRel.release_mbid || "").trim() : "",
            release_group_mbid: activeRel ? String(activeRel.release_group_mbid || "").trim() : "",
            title: activeRel ? String(activeRel.title || "").trim() : (albumVal || ""),
            artist: activeRel ? String(activeRel.artist || "").trim() : (artistVal || ""),
            year: activeRel ? String(activeRel.year || "").trim() : (yearVal || ""),
            country: activeRel ? String(activeRel.country || "").trim() : "",
            genre: activeRel ? String(activeRel.genre || "").trim() : (genreVal || ""),
            disc_number: discNumVal,
            total_discs: totalDiscsVal,
            discid: String((state.lastInspect && state.lastInspect.discid) || "").trim(),
            manual_overrides: manualOverrides,
        };

        const payload = {
            drive_letter: drive,
            audio_format: (_byId("cd-format-select") && _byId("cd-format-select").value) || "aac_256",
            rip_mode: (_byId("cd-mode-select") && _byId("cd-mode-select").value) || "standard",
            read_speed: speedVal > 0 ? speedVal : 0,
            album: albumVal,
            artist: artistVal,
            year: yearVal,
            genre: genreVal,
            disc_number: discNumVal,
            total_discs: totalDiscsVal,
            release_mbid: activeRel ? activeRel.release_mbid : null,
            release_group_mbid: activeRel ? activeRel.release_group_mbid : null,
            cover_url: activeRel ? activeRel.cover_url : null,
            tracks: tracksMeta,
            selected_tracks: selectedTracks,
            eject_when_done: Boolean(_byId("cd-eject-when-done") && _byId("cd-eject-when-done").checked),
            conflict_strategy: conflictChoice.conflict_strategy,
            replace_target: conflictChoice.replace_target,
        };

        _setBanner("", "info");
        _stopPresencePolling();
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
            state.pendingMultiDiscRef = pendingRef;
            state.lastRipAutoEject = Boolean(payload.eject_when_done);
            state.ripStartedAtMs = Date.now();
            state.speedSamples = [];
            state.emaInstSpeed = null;
            _setRippingControls(true);
        } catch (err) {
            state.pendingMultiDiscRef = null;
            state.lastRipAutoEject = false;
            if (progressCard) progressCard.style.display = "none";
            _setRippingControls(false);
            _syncPresencePollingState();
            _setBanner(err && err.message ? err.message : "Démarrage de l'extraction impossible", "error");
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

    function _stopDecisionPoll() {
        if (state.decisionPollTimer) {
            clearInterval(state.decisionPollTimer);
            state.decisionPollTimer = null;
        }
    }

    function _setRecoveryBusy(busy, message) {
        state.decisionBusy = Boolean(busy);
        const modal = _byId("cd-error-recovery-modal");
        if (modal) {
            modal.querySelectorAll("button").forEach((btn) => {
                btn.disabled = state.decisionBusy;
            });
        }
        const chooseLoad = _byId("cd-recovery-choose-loading");
        const reinsertLoad = _byId("cd-recovery-loading-note");
        const txt = state.decisionBusy ? (message || "Traitement en cours...") : "";
        if (chooseLoad) {
            chooseLoad.textContent = txt;
            chooseLoad.style.display = txt ? "block" : "none";
        }
        if (reinsertLoad) {
            reinsertLoad.textContent = txt;
            reinsertLoad.style.display = txt ? "block" : "none";
        }
    }

    function _setRecoveryAlert(step, message) {
        const txt = String(message || "").trim();
        const chooseErr = _byId("cd-recovery-choose-error");
        const reinsertErr = _byId("cd-recovery-reinsert-error");
        if (step === "awaiting_reinsert") {
            if (chooseErr) {
                chooseErr.textContent = "";
                chooseErr.style.display = "none";
            }
            if (reinsertErr) {
                reinsertErr.textContent = txt;
                reinsertErr.style.display = txt ? "block" : "none";
            }
        } else {
            if (reinsertErr) {
                reinsertErr.textContent = "";
                reinsertErr.style.display = "none";
            }
            if (chooseErr) {
                chooseErr.textContent = txt;
                chooseErr.style.display = txt ? "block" : "none";
            }
        }
    }

    function closeStopDeleteConfirmModal() {
        state.stopDeleteConfirmOpen = false;
        if (state.stopDeleteEscHandler && typeof window !== "undefined") {
            window.removeEventListener("keydown", state.stopDeleteEscHandler, true);
            state.stopDeleteEscHandler = null;
        }
        const confirmModal = _byId("cd-stop-delete-confirm-modal");
        if (confirmModal) confirmModal.style.display = "none";
    }

    function openStopDeleteConfirmModal() {
        if (!_checkPartyLockGuard()) return;
        const confirmModal = _byId("cd-stop-delete-confirm-modal");
        if (!confirmModal) return;

        const snap = state.lastJobSnapshot || {};
        const prompt = state.activePrompt || {};
        const albumEl = _byId("cd-field-album");
        const albumName = String(
            snap.album || (albumEl && albumEl.value && albumEl.value.trim()) || "cet album"
        );
        const completedCount = Number(
            prompt.completed_tracks_count !== undefined
                ? prompt.completed_tracks_count
                : (snap.completed_tracks_count || 0)
        );
        const tracksPhrase = completedCount > 1
            ? `${completedCount} pistes déjà extraites`
            : (completedCount === 1 ? "1 piste déjà extraite" : "0 piste déjà extraite");

        const msgEl = _byId("cd-stop-delete-message");
        if (msgEl) {
            msgEl.textContent = (
                `Voulez-vous arrêter l'extraction de « ${albumName} » et supprimer `
                + `définitivement le dossier temporaire de cette session (${tracksPhrase}) ? `
                + "Votre bibliothèque musicale ne sera pas modifiée."
            );
        }

        state.stopDeleteConfirmOpen = true;
        confirmModal.style.display = "flex";

        const cancelBtn = _byId("cd-stop-delete-cancel");
        if (cancelBtn && typeof cancelBtn.focus === "function") {
            cancelBtn.focus();
        }

        if (state.stopDeleteEscHandler && typeof window !== "undefined") {
            window.removeEventListener("keydown", state.stopDeleteEscHandler, true);
        }
        state.stopDeleteEscHandler = (e) => {
            if (e && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeStopDeleteConfirmModal();
            }
        };
        if (typeof window !== "undefined") {
            window.addEventListener("keydown", state.stopDeleteEscHandler, true);
        }
    }

    function _hideRecoveryModal() {
        closeStopDeleteConfirmModal();
        _stopDecisionPoll();
        state.activePrompt = null;
        state.activePromptDrive = "";
        state.lastDecisionSeq = -1;
        _setRecoveryBusy(false, "");
        _setRecoveryAlert("choose_action", "");
        _setRecoveryAlert("awaiting_reinsert", "");
        const modal = _byId("cd-error-recovery-modal");
        if (modal) modal.style.display = "none";
    }

    function _formatSpeedLabel(speedVal) {
        const n = Number(speedVal || 0);
        return n > 0 ? `${n}x` : "Max";
    }

    function _renderRecoveryModal(prompt, driveLetter, jobSnapshot) {
        const modal = _byId("cd-error-recovery-modal");
        if (!modal || !prompt || typeof prompt !== "object") {
            _hideRecoveryModal();
            return;
        }

        if (jobSnapshot && typeof jobSnapshot === "object") {
            state.lastJobSnapshot = jobSnapshot;
        }
        const snap = jobSnapshot || state.lastJobSnapshot || {};
        const prevId = state.activePrompt && state.activePrompt.prompt_id;
        const prevStep = state.activePrompt && state.activePrompt.step;
        const prevErr = state.activePrompt && (state.activePrompt.decision_error || state.activePrompt.reinsert_error);
        const curErr = prompt.decision_error || prompt.reinsert_error || "";
        const curSeq = typeof snap.decision_seq === "number" ? snap.decision_seq : state.lastDecisionSeq;
        const backendDecisionFinished = snap.decision_in_progress === false;
        const changed = (
            prevId !== prompt.prompt_id
            || prevStep !== prompt.step
            || prevErr !== curErr
            || curSeq !== state.lastDecisionSeq
            || backendDecisionFinished
        );

        state.activePrompt = prompt;
        if (driveLetter) state.activePromptDrive = driveLetter;
        state.lastDecisionSeq = curSeq;

        if (changed) {
            _stopDecisionPoll();
            _setRecoveryBusy(false, "");
        }

        const titleEl = _byId("cd-recovery-title");
        const badgeEl = _byId("cd-recovery-mode-badge");
        const modalCard = modal.querySelector(".cd-recovery-modal-card");
        const stepChoose = _byId("cd-recovery-step-choose");
        const stepReinsert = _byId("cd-recovery-step-reinsert");
        const msgEl = _byId("cd-recovery-message");
        const attemptsEl = _byId("cd-recovery-attempts-note");
        const pctEl = _byId("cd-rec-stat-pct");
        const unrEl = _byId("cd-rec-stat-unr");
        const corrEl = _byId("cd-rec-stat-corr");
        const guideEl = _byId("cd-recovery-reinsert-guide");

        const tNum = Number(prompt.track_number || 0);
        const tTitle = String(prompt.track_title || `Piste ${tNum}`);
        const modeLabel = prompt.current_mode === "paranoid" ? "Rayé" : "Standard";
        const speedLabel = _formatSpeedLabel(prompt.current_speed);
        const isUnrecoverable = Boolean(
            prompt.unrecoverable || prompt.reason === "unrecoverable_track"
        );
        const attempted = Array.isArray(prompt.attempted_actions) ? prompt.attempted_actions : [];
        const actions = Array.isArray(prompt.available_actions) ? prompt.available_actions : [];

        if (badgeEl) badgeEl.textContent = `${modeLabel} / ${speedLabel}`;
        if (modalCard) modalCard.classList.toggle("is-unrecoverable", isUnrecoverable);

        const isReinsert = prompt.step === "awaiting_reinsert";
        if (titleEl) {
            if (isReinsert) {
                titleEl.textContent = `Nettoyage du CD — Piste ${tNum} : ${tTitle}`;
            } else if (isUnrecoverable) {
                titleEl.textContent = `Piste ${tNum} irrécupérable — ${tTitle}`;
            } else {
                titleEl.textContent = `Lecture difficile sur la piste ${tNum} — ${tTitle}`;
            }
        }

        if (stepChoose) stepChoose.style.display = isReinsert ? "none" : "block";
        if (stepReinsert) stepReinsert.style.display = isReinsert ? "block" : "none";

        if (!isReinsert) {
            const fallbackMsg = isUnrecoverable
                ? "Cette piste paraît irrécupérable avec ce lecteur : les options de récupération déjà tentées ont échoué."
                : "Difficulté de lecture détectée.";
            if (msgEl) msgEl.textContent = String(prompt.message || fallbackMsg);
            if (attemptsEl) {
                const labels = attempted
                    .map((a) => ATTEMPT_ACTION_LABELS[a] || a)
                    .filter(Boolean);
                if (labels.length > 0) {
                    attemptsEl.textContent = `Options déjà tentées sur cette piste : ${labels.join(", ")}.`;
                    attemptsEl.style.display = "block";
                } else {
                    attemptsEl.textContent = "";
                    attemptsEl.style.display = "none";
                }
            }
            if (pctEl) pctEl.textContent = `${Math.round(Number(prompt.track_percent || 0))}%`;
            if (unrEl) unrEl.textContent = String(Number(prompt.track_unreadable_sectors || 0));
            if (corrEl) corrEl.textContent = String(Number(prompt.track_repaired_sectors || 0));

            const btnRetryPar = _byId("cd-rec-btn-retry-paranoid");
            const btnRetryTrk = _byId("cd-rec-btn-retry-track");
            const btnEject = _byId("cd-rec-btn-eject-clean");
            const btnForce = _byId("cd-rec-btn-force-mask");
            const btnSkip = _byId("cd-rec-btn-skip-track");
            const btnAbort = _byId("cd-rec-btn-abort-keep");
            const btnStopDel = _byId("cd-rec-btn-stop-delete");

            if (btnRetryPar) {
                const showPar = actions.includes("retry_paranoid");
                btnRetryPar.style.display = showPar ? "inline-flex" : "none";
                const curSpd = Number(prompt.current_speed || 0);
                const targetSpd = (curSpd > 0 && curSpd <= 4) ? "2x" : "4x";
                btnRetryPar.textContent = `Récupérer en mode Rayé (${targetSpd})`;
            }
            if (btnRetryTrk) {
                btnRetryTrk.style.display = actions.includes("retry_track") ? "inline-flex" : "none";
            }
            if (btnEject) {
                btnEject.style.display = actions.includes("eject_for_clean") ? "inline-flex" : "none";
                btnEject.textContent = isUnrecoverable
                    ? "Éjecter (nettoyer / tester un autre lecteur)"
                    : "Éjecter pour nettoyer le CD";
            }
            if (btnForce) btnForce.style.display = actions.includes("force_mask") ? "inline-flex" : "none";
            if (btnSkip) {
                btnSkip.style.display = actions.includes("skip_track") ? "inline-flex" : "none";
                btnSkip.className = isUnrecoverable ? "btn btn-primary" : "btn btn-ghost";
                btnSkip.textContent = isUnrecoverable
                    ? "Ignorer cette piste et continuer l'album"
                    : "Ignorer cette piste";
            }
            if (btnAbort) btnAbort.style.display = actions.includes("abort_keep_done") ? "inline-flex" : "none";
            if (btnStopDel) {
                btnStopDel.style.display = (actions.length === 0 || actions.includes("stop_and_delete"))
                    ? "inline-flex"
                    : "none";
            }
            _setRecoveryAlert("choose_action", curErr);
        } else {
            if (guideEl) {
                if (prompt.eject_status === "failed") {
                    guideEl.textContent = (
                        "Éjectez le CD manuellement depuis le bouton du lecteur, nettoyez la face brillante "
                        + "du centre vers le bord extérieur, puis réinsérez-le avant de reprendre."
                    );
                } else {
                    guideEl.textContent = (
                        "CD éjecté. Nettoyez la face brillante du centre vers le bord extérieur, "
                        + "séchez-le bien, puis réinsérez-le dans le lecteur."
                    );
                }
            }
            const btnReinsertStopDel = _byId("cd-rec-btn-reinsert-stop-delete");
            if (btnReinsertStopDel) {
                btnReinsertStopDel.style.display = (actions.length === 0 || actions.includes("stop_and_delete"))
                    ? "inline-flex"
                    : "none";
            }
            _setRecoveryAlert("awaiting_reinsert", curErr);
        }

        modal.style.display = "flex";
    }

    async function submitRecoveryDecision(action, useParanoid = false) {
        if (!_checkPartyLockGuard()) return;
        const isStopPriority = action === "abort_keep_done" || action === "stop_and_delete";
        if (!state.activePrompt) return;
        if (state.decisionBusy && !isStopPriority) return;

        if (isStopPriority) {
            _stopDecisionPoll();
        }

        const activeStep = state.activePrompt.step || "choose_action";
        const promptId = state.activePrompt.prompt_id || null;
        const prevSeq = state.lastDecisionSeq;
        const drive = state.activePromptDrive || state.selectedDrive || null;
        const loadingMsg = action === "resume_after_clean"
            ? "Vérification du CD inséré en cours..."
            : (action === "eject_for_clean"
                ? "Éjection du lecteur optique en cours..."
                : (action === "stop_and_delete"
                    ? "Arrêt et suppression du dossier temporaire..."
                    : "Application de votre décision..."));

        _setRecoveryAlert(activeStep, "");
        _setRecoveryBusy(true, loadingMsg);

        const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        const reqTimer = ctrl ? setTimeout(() => ctrl.abort(), DECISION_REQUEST_TIMEOUT_MS) : null;

        try {
            const resp = await fetch("/api/cd-rip/decision", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    drive_letter: drive,
                    prompt_id: promptId,
                    action,
                    use_paranoid: Boolean(useParanoid),
                }),
                signal: ctrl ? ctrl.signal : undefined,
            });
            if (!resp.ok) {
                const errData = await resp.json().catch(() => ({}));
                throw new Error(errData.detail || `HTTP ${resp.status}`);
            }

            // Garde-fou polling pendant que le backend traite la transition (ejection / reinsertion / reprise / arret)
            _stopDecisionPoll();
            let ticks = 0;
            state.decisionPollTimer = setInterval(async () => {
                ticks += 1;
                try {
                    const q = drive ? `?drive_letter=${encodeURIComponent(drive)}` : "";
                    const sResp = await fetch(`/api/cd/rip/status${q}`);
                    if (sResp.ok) {
                        const sData = await sResp.json();
                        const job = sData && (sData.job || (Array.isArray(sData.jobs) && sData.jobs[0]));
                        if (job) {
                            const newPid = job.error_prompt && job.error_prompt.prompt_id;
                            const newSeq = typeof job.decision_seq === "number" ? job.decision_seq : prevSeq;
                            const newErr = job.error_prompt && (job.error_prompt.decision_error || job.error_prompt.reinsert_error);
                            const st = String(job.state || "");
                            const doneWaiting = (
                                (st !== "paused_on_error" && st !== "waiting_for_disc")
                                || (job.decision_in_progress === false && (
                                    (newPid && newPid !== promptId)
                                    || newSeq !== prevSeq
                                    || Boolean(newErr)
                                ))
                            );
                            if (doneWaiting) {
                                _stopDecisionPoll();
                                handleWsStatus(job);
                                return;
                            }
                        } else if (sData && !sData.active) {
                            _stopDecisionPoll();
                            _hideRecoveryModal();
                            return;
                        }
                    }
                } catch (_) {}
                if (ticks >= DECISION_POLL_MAX_TICKS) {
                    _stopDecisionPoll();
                    _setRecoveryBusy(false, "");
                    const curStep = (state.activePrompt && state.activePrompt.step) || activeStep;
                    _setRecoveryAlert(
                        curStep,
                        "Le lecteur tarde à répondre. Vous pouvez réessayer, ignorer la piste ou arrêter l'extraction."
                    );
                }
            }, DECISION_POLL_INTERVAL_MS);
        } catch (err) {
            _stopDecisionPoll();
            _setRecoveryBusy(false, "");
            const isAbort = Boolean(err && (err.name === "AbortError" || String(err.message || "").includes("aborted")));
            const msg = isAbort
                ? "Délai d'attente dépassé (12 s) lors de l'envoi de la décision. Vous pouvez réessayer ou arrêter l'extraction."
                : (err && err.message ? err.message : "Décision impossible");
            const curStep = (state.activePrompt && state.activePrompt.step) || activeStep;
            _setRecoveryAlert(curStep, msg);
        } finally {
            if (reqTimer) clearTimeout(reqTimer);
        }
    }

    const MS_PER_SECTOR = 1000 / 75;

    function _fmtInt(n) {
        return Number(n || 0).toLocaleString("fr-FR");
    }

    function _formatMaskedDuration(sectors) {
        const ms = Number(sectors || 0) * MS_PER_SECTOR;
        if (ms < 1000) return `~${Math.round(ms)} ms`;
        return `~${(ms / 1000).toFixed(1).replace(".", ",")} s`;
    }

    /**
     * Fonction pure (sans DOM) : évalue la gravité d'une extraction CD
     * à partir des compteurs de secteurs propres / corrigés / illisibles.
     */
    function evaluateRipQuality(ok, repaired, unreadable, options) {
        const nOk = Math.max(0, Number(ok) || 0);
        const nRep = Math.max(0, Number(repaired) || 0);
        const nUnr = Math.max(0, Number(unreadable) || 0);
        const masked = _formatMaskedDuration(nUnr);
        const unrTxt = `${_fmtInt(nUnr)} secteur${nUnr > 1 ? "s" : ""} illisible${nUnr > 1 ? "s" : ""}`;
        let res;

        if (nOk + nRep + nUnr === 0) {
            res = { level: "pending", label: "Démarrage", message: "En attente des premiers secteurs lus." };
        } else if (nUnr >= 10) {
            res = {
                level: "critical",
                label: "Critique",
                message: `${unrTxt}, soit ${masked} d'audio masqué par du silence. Risque de coupure audible : nettoyez le CD ou réessayez en mode Rayé.`,
            };
        } else if (nUnr >= 3 || nRep >= 200) {
            if (nUnr >= 3) {
                res = {
                    level: "high",
                    label: "Élevé",
                    message: `${unrTxt}, soit ${masked} d'audio masqué. Un clic ou une micro-coupure est possible : une écoute de contrôle est conseillée.`,
                };
            } else {
                res = {
                    level: "high",
                    label: "Élevé",
                    message: `Nombreuses relectures (${_fmtInt(nRep)} secteurs corrigés) : surface sale ou usée, audio généralement récupéré.${nUnr > 0 ? ` ${masked} d'audio masqué.` : ""} Un nettoyage du CD est conseillé.`,
                };
            }
        } else if (nUnr >= 1 || nRep >= 50) {
            if (nUnr >= 1) {
                res = {
                    level: "moderate",
                    label: "Modéré",
                    message: `${masked} d'audio masqué, souvent imperceptible à l'oreille.${nRep >= 50 ? ` ${_fmtInt(nRep)} secteurs ont aussi été relus.` : ""}`,
                };
            } else {
                res = {
                    level: "moderate",
                    label: "Modéré",
                    message: "Relectures fréquentes : disque probablement sale ou micro-rayé, audio normalement intact.",
                };
            }
        } else if (nRep >= 1) {
            res = { level: "low", label: "Faible", message: "Légères relectures effectuées, audio généralement intact." };
        } else {
            res = { level: "perfect", label: "Parfait", message: "Lecture sans aucune erreur ni correction." };
        }

        if (options && options.isPaused === true) {
            res.message += " Une action est attendue dans la fenêtre de récupération.";
        }
        res.maskedSectors = nUnr;
        res.maskedDuration = masked;
        return res;
    }

    function _applyQualityToBanner(bannerId, pillId, msgId, quality) {
        const banner = _byId(bannerId);
        if (!banner) return;
        banner.className = `cd-quality-banner cd-ql-${quality.level}`;
        const pill = _byId(pillId);
        const msg = _byId(msgId);
        if (pill) pill.textContent = quality.label;
        if (msg) msg.textContent = quality.message;
        banner.style.display = "flex";
    }

    function _updateCounters(cClean, cCorr, cUnr, isPaused) {
        const setChip = (id, label, val) => {
            const el = _byId(id);
            if (el) el.innerHTML = `${label} : <strong>${_esc(_fmtInt(val))}</strong>`;
        };
        setChip("cd-counter-ok", "Propres", cClean);
        setChip("cd-counter-repaired", "Corrigés", cCorr);
        setChip("cd-counter-unreadable", "Illisibles", cUnr);
        _applyQualityToBanner(
            "cd-quality-banner",
            "cd-quality-banner-pill",
            "cd-quality-banner-msg",
            evaluateRipQuality(cClean, cCorr, cUnr, { isPaused: Boolean(isPaused) })
        );
    }

    function _resetQualityBanner() {
        _updateCounters(0, 0, 0, false);
        const banner = _byId("cd-quality-banner");
        if (banner) banner.style.display = "none";
    }

    function _renderResultBreakdown(data, rep) {
        const listEl = _byId("cd-result-breakdown");
        if (!listEl) return;
        const perfectCount = Number(
            rep.perfect_count !== undefined ? rep.perfect_count : (data.perfect_count || 0)
        );
        const recovered = Array.isArray(rep.paranoid_recovered_tracks)
            ? rep.paranoid_recovered_tracks
            : (Array.isArray(data.paranoid_recovered_tracks) ? data.paranoid_recovered_tracks : []);
        const warnings = Array.isArray(rep.warning_tracks)
            ? rep.warning_tracks
            : (Array.isArray(data.warning_tracks) ? data.warning_tracks : []);
        const skipped = Array.isArray(rep.skipped_tracks)
            ? rep.skipped_tracks
            : (Array.isArray(data.skipped_tracks) ? data.skipped_tracks : []);

        const items = [];
        if (perfectCount > 0) {
            items.push(`<li class="cd-bd-ok">Pistes parfaites : ${perfectCount}</li>`);
        }
        if (recovered.length > 0) {
            const labels = recovered
                .map((t) => `#${String(t.track_number || 0).padStart(2, "0")}${t.title ? ` (${_esc(t.title)})` : ""}`)
                .join(", ");
            items.push(`<li class="cd-bd-ok">Récupérées en mode Rayé (${recovered.length}) : ${labels}</li>`);
        }
        if (warnings.length > 0) {
            const labels = warnings
                .map((t) => `#${String(t.track_number || 0).padStart(2, "0")}${t.title ? ` (${_esc(t.title)})` : ""} [${Number(t.sectors_unreadable || 0)} illisibles]`)
                .join(", ");
            items.push(`<li class="cd-bd-warn">À vérifier à l'écoute — secteurs masqués (${warnings.length}) : ${labels}</li>`);
        }
        if (skipped.length > 0) {
            const unrecSkipped = skipped.filter(
                (t) => Boolean(t && (t.unrecoverable || t.reason === "unrecoverable_track"))
            );
            const otherSkipped = skipped.filter(
                (t) => !(t && (t.unrecoverable || t.reason === "unrecoverable_track"))
            );
            const _fmtSkipped = (arr) => arr
                .map((t) => `#${String(t.track_number || 0).padStart(2, "0")}${t.title ? ` (${_esc(t.title)})` : ""}`)
                .join(", ");
            if (unrecSkipped.length > 0) {
                items.push(
                    `<li class="cd-bd-skip">Pistes ignorées car irrécupérables (${unrecSkipped.length}) : ${_fmtSkipped(unrecSkipped)}</li>`
                );
            }
            if (otherSkipped.length > 0) {
                items.push(
                    `<li class="cd-bd-skip">Pistes ignorées (${otherSkipped.length}) : ${_fmtSkipped(otherSkipped)}</li>`
                );
            }
        }

        if (items.length === 0) {
            listEl.innerHTML = "";
            listEl.style.display = "none";
        } else {
            listEl.innerHTML = items.join("");
            listEl.style.display = "flex";
        }
    }

    function _publishCdRipHubStatus(mode, data = {}) {
        const hub = typeof window !== "undefined" ? window.AtelierStatusHub : null;
        if (!hub) return;
        if (mode === "clear") {
            if (typeof hub.remove === "function") hub.remove("cd_rip");
            return;
        }
        if (typeof hub.upsert !== "function") return;
        const albumLabel = [data && data.artist, data && data.album].filter(Boolean).join(" — ");
        if (mode === "paused") {
            hub.upsert({
                id: "cd_rip",
                tier: "critical",
                severity: "warning",
                labelKey: "atelierHub.cdRipPaused",
                labelFallback: "CD en pause",
                detailText: albumLabel || _t("atelierHub.cdRipPausedDetail", "Action requise sur l'extraction CD"),
                targetRoute: { tab: "tab-cd-rip", scrollToId: "cd-progress-card" },
            });
            return;
        }
        if (mode === "active") {
            const pct = Math.max(0, Math.min(100, Math.round(Number((data && data.overall_percent) || 0))));
            const cur = Number((data && data.current_track) || 0);
            const tot = Number((data && data.total_tracks) || 0);
            const trackMeta = tot > 0 ? ` (${cur}/${tot})` : "";
            hub.upsert({
                id: "cd_rip",
                tier: "active",
                severity: "working",
                labelKey: "atelierHub.cdRipPct",
                labelVars: { pct },
                labelFallback: "Rip CD {pct}%",
                detailText: albumLabel ? `${albumLabel}${trackMeta}` : (data && data.current_track_title) || "",
                targetRoute: { tab: "tab-cd-rip", scrollToId: "cd-progress-card" },
            });
            return;
        }
        if (mode === "completed") {
            hub.upsert({
                id: "cd_rip",
                tier: "notice",
                severity: "success",
                labelKey: "atelierHub.cdRipDone",
                labelFallback: "Rip CD terminé",
                detailText: albumLabel || _t("atelierHub.cdRipDoneDetail", "Album extrait disponible dans le Sas"),
                targetRoute: { tab: "tab-editor", subMode: "temp_cd" },
                ttlMs: 5000,
                stickyUntilClick: true,
            });
            return;
        }
        if (mode === "error") {
            hub.upsert({
                id: "cd_rip",
                tier: "critical",
                severity: "danger",
                labelKey: "atelierHub.cdRipError",
                labelFallback: "Erreur Rip CD",
                detailText: String((data && data.error) || albumLabel || ""),
                targetRoute: { tab: "tab-cd-rip" },
                ttlMs: 15000,
                stickyUntilClick: true,
            });
        }
    }

    function handleWsProgress(data) {
        if (!data) return;
        const progressCard = _byId("cd-progress-card");
        if (progressCard) progressCard.style.display = "block";

        const st = String(data.state || "");
        if (st === "paused_on_error" || st === "waiting_for_disc") {
            _publishCdRipHubStatus("paused", data);
        } else if (st === "starting" || st === "ripping" || st === "tagging" || st === "promoting" || state.activeRip) {
            _publishCdRipHubStatus("active", data);
        }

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
            if (data.state === "tagging") {
                phaseEl.textContent = _t("cdRip.statusTagging", "Application des tags et de la jaquette...");
            } else if (data.state === "paused_on_error") {
                phaseEl.textContent = "Extraction en pause — décision requise...";
            } else if (data.state === "waiting_for_disc") {
                phaseEl.textContent = "En attente de réinsertion du CD...";
            } else {
                phaseEl.textContent = _t("cdRip.statusRipping", "Extraction audio en cours...");
            }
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
            _updateCounters(cClean, cCorr, cUnr, data.state === "paused_on_error" || data.state === "waiting_for_disc");
        }
    }

    const SESSION_HISTORY_MAX_ENTRIES = 20;

    function _formatDiscIdentity(rep) {
        const rawArtist = String((rep && rep.artist) || "").trim();
        const artist = rawArtist && rawArtist !== "Artiste inconnu" ? rawArtist : "";
        const album = String((rep && rep.album) || "").trim();
        const drive = String((rep && rep.drive_letter) || "").trim();
        const discNum = Number((rep && rep.disc_number) || 0);
        const discTotal = Number((rep && (rep.disc_total !== undefined ? rep.disc_total : rep.total_discs)) || 1);

        let label;
        if (artist && album) {
            label = `${artist} — ${album}`;
        } else if (album) {
            label = album;
        } else if (drive) {
            label = `CD Audio (${drive})`;
        } else {
            label = "CD Audio";
        }

        const discBadge = discTotal > 1 && discNum >= 1 ? `CD ${discNum}/${discTotal}` : "";
        const fullLabel = discBadge ? `${label} (${discBadge})` : label;
        return { label, discBadge, fullLabel };
    }

    function _formatLocalTimeHHMM(finishedAt) {
        if (!finishedAt) return "";
        const d = new Date(finishedAt);
        if (Number.isNaN(d.getTime())) return "";
        return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }

    function _resolveReportOutcome(rep, fallbackState) {
        const explicit = String((rep && rep.outcome) || "").trim();
        if (
            explicit === "perfect"
            || explicit === "corrected"
            || explicit === "degraded"
            || explicit === "aborted_kept"
            || explicit === "aborted_deleted"
        ) {
            return explicit;
        }
        const status = String((rep && rep.status) || "").trim();
        if (status === "aborted_deleted") return "aborted_deleted";
        if (Boolean(rep && rep.kept_partial_album)) return "aborted_kept";
        if (fallbackState === "cancelled") {
            return rep && rep.output_album_dir ? "aborted_kept" : "aborted_deleted";
        }
        const skips = Array.isArray(rep && rep.skipped_tracks) ? rep.skipped_tracks : [];
        if (status === "degraded" || skips.length > 0) return "degraded";
        if (status === "corrected") return "corrected";
        return "perfect";
    }

    function _getOutcomeBadgeMeta(outcome) {
        if (outcome === "aborted_deleted") {
            return {
                text: _t("cdRip.reportBadgeAbortedDeleted", "Arrêté et supprimé"),
                shortText: _t("cdRip.historyOutcomeAbortedDeleted", "Supprimé"),
                cls: "cd-q-deleted",
            };
        }
        if (outcome === "aborted_kept") {
            return {
                text: _t("cdRip.reportBadgeAbortedKept", "Extraction partielle conservée"),
                shortText: _t("cdRip.historyOutcomeAbortedKept", "Partiel"),
                cls: "cd-q-corrected",
            };
        }
        if (outcome === "degraded") {
            return {
                text: _t("cdRip.reportBadgeDegraded", "CD Dégradé"),
                shortText: _t("cdRip.historyOutcomeDegraded", "Dégradé"),
                cls: "cd-q-degraded",
            };
        }
        if (outcome === "corrected") {
            return {
                text: _t("cdRip.reportBadgeCorrected", "CD Corrigé"),
                shortText: _t("cdRip.historyOutcomeCorrected", "Corrigé"),
                cls: "cd-q-corrected",
            };
        }
        return {
            text: _t("cdRip.reportBadgePerfect", "CD Parfait"),
            shortText: _t("cdRip.historyOutcomePerfect", "Parfait"),
            cls: "cd-q-perfect",
        };
    }

    function _normalizeReportEntry(data) {
        if (!data || typeof data !== "object") return null;
        const rep = data.report_summary && typeof data.report_summary === "object"
            ? data.report_summary
            : data;
        const fallbackState = data.report_summary ? String(data.state || "") : "";
        const outcome = _resolveReportOutcome(rep, fallbackState);
        const tracksDone = Number(
            rep.tracks_done !== undefined
                ? rep.tracks_done
                : (rep.tracks_count !== undefined
                    ? rep.tracks_count
                    : (data.completed_tracks_count || 0))
        );
        const tracksTotal = Math.max(
            tracksDone,
            Number(
                rep.tracks_total !== undefined
                    ? rep.tracks_total
                    : (data.total_tracks !== undefined ? data.total_tracks : tracksDone)
            )
        );
        const outputDir = outcome === "aborted_deleted"
            ? null
            : (rep.output_album_dir !== undefined ? rep.output_album_dir : (data.output_album_dir || null));
        const sasAvailable = outcome === "aborted_deleted"
            ? false
            : (rep.sas_available !== undefined ? Boolean(rep.sas_available) : Boolean(outputDir));
        const ripId = String(
            rep.rip_id || data.task_id || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        );

        return {
            rip_id: ripId,
            status: String(rep.status || outcome),
            outcome,
            artist: rep.artist !== undefined ? rep.artist : (data.artist || null),
            album: rep.album !== undefined ? rep.album : (data.album || null),
            year: rep.year !== undefined ? rep.year : (data.year || null),
            disc_number: Number(rep.disc_number || data.disc_number || 1),
            disc_total: Number(
                rep.disc_total !== undefined
                    ? rep.disc_total
                    : (data.total_discs !== undefined ? data.total_discs : 1)
            ),
            drive_letter: String(rep.drive_letter || data.drive_letter || ""),
            finished_at: rep.finished_at || new Date().toISOString(),
            tracks_done: tracksDone,
            tracks_total: tracksTotal,
            sectors_clean: Number(rep.sectors_clean || 0),
            sectors_corrected: Number(rep.sectors_corrected || 0),
            sectors_unreadable: Number(rep.sectors_unreadable || 0),
            perfect_count: Number(
                rep.perfect_count !== undefined ? rep.perfect_count : (data.perfect_count || 0)
            ),
            warning_tracks: Array.isArray(rep.warning_tracks)
                ? rep.warning_tracks
                : (Array.isArray(data.warning_tracks) ? data.warning_tracks : []),
            skipped_tracks: Array.isArray(rep.skipped_tracks)
                ? rep.skipped_tracks
                : (Array.isArray(data.skipped_tracks) ? data.skipped_tracks : []),
            unrecoverable_tracks: Array.isArray(rep.unrecoverable_tracks)
                ? rep.unrecoverable_tracks
                : (Array.isArray(data.unrecoverable_tracks) ? data.unrecoverable_tracks : []),
            paranoid_recovered_tracks: Array.isArray(rep.paranoid_recovered_tracks)
                ? rep.paranoid_recovered_tracks
                : (Array.isArray(data.paranoid_recovered_tracks) ? data.paranoid_recovered_tracks : []),
            kept_partial_album: outcome === "aborted_kept" || Boolean(rep.kept_partial_album),
            output_album_dir: outputDir,
            sas_folder_name: rep.sas_folder_name || null,
            sas_available: sasAvailable,
            error: rep.error !== undefined ? rep.error : (data.error || null),
        };
    }

    function _recordSessionHistoryEntry(entry) {
        if (!entry || !entry.rip_id) return;
        const filtered = state.sessionHistory.filter((item) => item && item.rip_id !== entry.rip_id);
        state.sessionHistory = [entry, ...filtered].slice(0, SESSION_HISTORY_MAX_ENTRIES);
    }

    function renderResultReport(entry) {
        const resultCard = _byId("cd-result-card");
        if (!resultCard || !entry) return;

        const outcome = _resolveReportOutcome(entry, "");
        const badgeMeta = _getOutcomeBadgeMeta(outcome);
        const ident = _formatDiscIdentity(entry);

        const badgeEl = _byId("cd-result-badge");
        if (badgeEl) {
            badgeEl.textContent = badgeMeta.text;
            badgeEl.className = `cd-quality-badge ${badgeMeta.cls}`;
        }

        const olderBadgeEl = _byId("cd-result-older-badge");
        if (olderBadgeEl) {
            const latest = state.sessionHistory[0];
            const isOlder = Boolean(
                state.sessionHistory.length >= 2
                && latest
                && latest.rip_id
                && entry.rip_id
                && latest.rip_id !== entry.rip_id
            );
            olderBadgeEl.style.display = isOlder ? "inline-flex" : "none";
        }

        const identWrap = _byId("cd-result-identity");
        const discLabelEl = _byId("cd-result-disc-label");
        const discNumEl = _byId("cd-result-disc-num");
        const ctxEl = _byId("cd-result-context");
        if (discLabelEl) {
            discLabelEl.textContent = ident.label;
            discLabelEl.title = ident.fullLabel;
        }
        if (discNumEl) {
            if (ident.discBadge) {
                discNumEl.textContent = ident.discBadge;
                discNumEl.style.display = "inline-flex";
            } else {
                discNumEl.textContent = "";
                discNumEl.style.display = "none";
            }
        }
        if (ctxEl) {
            const parts = [];
            if (entry.drive_letter) parts.push(entry.drive_letter);
            const hhmm = _formatLocalTimeHHMM(entry.finished_at);
            if (hhmm) parts.push(hhmm);
            if (entry.tracks_total > 0) {
                const trackWord = entry.tracks_total === 1 ? "piste" : "pistes";
                parts.push(`${entry.tracks_done}/${entry.tracks_total} ${trackWord}`);
            }
            ctxEl.textContent = parts.join(" · ");
        }
        if (identWrap) {
            identWrap.style.display = "flex";
        }

        const sumEl = _byId("cd-result-summary");
        if (sumEl) {
            let desc;
            if (outcome === "aborted_kept") {
                desc = _t(
                    "cdRip.report.aborted_kept",
                    "Extraction arrêtée : les pistes déjà terminées ont été conservées dans le Sas."
                );
            } else if (outcome === "aborted_deleted") {
                desc = entry.error
                    || _t("cdRip.report.aborted_deleted", "Extraction arrêtée et dossier temporaire supprimé.");
            } else {
                const repStatus = entry.status || outcome;
                desc = _t(`cdRip.report.${repStatus}`, "Extraction terminée.");
            }
            sumEl.textContent = `${desc} (${entry.sectors_clean || 0} propres, ${entry.sectors_corrected || 0} corrigés, ${entry.sectors_unreadable || 0} illisibles)`;
        }

        _renderResultBreakdown(entry, entry);

        const qBanner = _byId("cd-result-quality-banner");
        const totalSectors = Number(entry.sectors_clean || 0)
            + Number(entry.sectors_corrected || 0)
            + Number(entry.sectors_unreadable || 0);
        if (outcome === "aborted_deleted" && totalSectors === 0) {
            if (qBanner) qBanner.style.display = "none";
        } else {
            const resQuality = evaluateRipQuality(
                Number(entry.sectors_clean || 0),
                Number(entry.sectors_corrected || 0),
                Number(entry.sectors_unreadable || 0),
                { isPaused: false }
            );
            _applyQualityToBanner("cd-result-quality-banner", "cd-result-quality-pill", "cd-result-quality-msg", resQuality);
        }

        const canOpenSas = (
            outcome !== "aborted_deleted"
            && entry.sas_available !== false
            && Boolean(entry.output_album_dir)
        );
        state.lastOutputAlbumDir = canOpenSas ? entry.output_album_dir : null;
        const openSasBtn = _byId("cd-open-in-sas-btn");
        if (openSasBtn) {
            openSasBtn.style.display = canOpenSas ? "inline-flex" : "none";
            openSasBtn.disabled = !canOpenSas;
        }
        resultCard.style.display = "block";
    }

    function renderSessionHistory() {
        const container = _byId("cd-session-history");
        const listEl = _byId("cd-session-history-list");
        const titleEl = _byId("cd-session-history-title");
        if (!container || !listEl) return;

        if (!Array.isArray(state.sessionHistory) || state.sessionHistory.length < 2) {
            container.style.display = "none";
            listEl.innerHTML = "";
            return;
        }

        if (titleEl) {
            const baseTitle = _t("cdRip.historyTitle", "Rips de cette session");
            titleEl.textContent = `${baseTitle} (${state.sessionHistory.length})`;
        }

        listEl.innerHTML = state.sessionHistory
            .map((entry) => {
                const ident = _formatDiscIdentity(entry);
                const hhmm = _formatLocalTimeHHMM(entry.finished_at) || "--:--";
                const outcome = _resolveReportOutcome(entry, "");
                const meta = _getOutcomeBadgeMeta(outcome);
                const tracksTxt = entry.tracks_total > 0
                    ? `${entry.tracks_done}/${entry.tracks_total}`
                    : "";
                const isActive = Boolean(
                    state.selectedHistoryRipId && entry.rip_id === state.selectedHistoryRipId
                );
                const rowLabel = ident.discBadge
                    ? `${ident.label} (${ident.discBadge})`
                    : ident.label;
                return (
                    `<button type="button" class="cd-session-history-item${isActive ? " is-active" : ""}" `
                    + `role="listitem" data-rip-id="${_esc(entry.rip_id)}" `
                    + `aria-current="${isActive ? "true" : "false"}">`
                    + `<span class="cd-sh-time">${_esc(hhmm)}</span>`
                    + `<span class="cd-sh-label" title="${_esc(ident.fullLabel)}">${_esc(rowLabel)}</span>`
                    + `<span class="cd-quality-badge cd-sh-verdict ${meta.cls}">${_esc(meta.shortText)}</span>`
                    + `<span class="cd-sh-tracks">${_esc(tracksTxt)}</span>`
                    + `</button>`
                );
            })
            .join("");

        listEl.querySelectorAll(".cd-session-history-item").forEach((btn) => {
            btn.addEventListener("click", () => {
                const ripId = btn.getAttribute("data-rip-id");
                if (ripId) selectSessionHistoryEntry(ripId);
            });
        });

        container.style.display = "block";
    }

    function selectSessionHistoryEntry(ripId) {
        if (!ripId) return;
        const found = state.sessionHistory.find((item) => item && item.rip_id === ripId);
        if (!found) return;
        state.selectedHistoryRipId = found.rip_id;
        renderResultReport(found);
        renderSessionHistory();
    }

    function syncSessionHistory(entries, options = {}) {
        const normalized = Array.isArray(entries)
            ? entries.map((e) => _normalizeReportEntry(e)).filter(Boolean).slice(0, SESSION_HISTORY_MAX_ENTRIES)
            : [];
        const prevLatestId = state.sessionHistory[0] ? state.sessionHistory[0].rip_id : null;
        const hadEntries = state.sessionHistory.length > 0;
        state.sessionHistory = normalized;

        if (normalized.length === 0) {
            state.selectedHistoryRipId = null;
            if (hadEntries && !state.activeRip) {
                state.lastOutputAlbumDir = null;
                const resultCard = _byId("cd-result-card");
                if (resultCard) resultCard.style.display = "none";
            }
            renderSessionHistory();
            return;
        }

        const newLatest = normalized[0];
        const hasNewLatest = Boolean(newLatest && newLatest.rip_id && newLatest.rip_id !== prevLatestId);
        const currentExists = Boolean(
            state.selectedHistoryRipId
            && normalized.some((item) => item.rip_id === state.selectedHistoryRipId)
        );
        if (options.selectLatest || hasNewLatest || !currentExists) {
            state.selectedHistoryRipId = newLatest.rip_id;
            renderResultReport(newLatest);
        }
        renderSessionHistory();
    }

    async function clearSessionHistory() {
        try {
            await fetch("/api/cd-rip/session-history/clear", { method: "POST" });
        } catch (_) {}
        clearMultiDiscContext();
        state.pendingMultiDiscRef = null;
        state.sessionHistory = [];
        state.selectedHistoryRipId = null;
        state.lastOutputAlbumDir = null;
        const resultCard = _byId("cd-result-card");
        if (resultCard) resultCard.style.display = "none";
        renderSessionHistory();
    }

    function handleWsStatus(data) {
        if (!data) return;
        const st = String(data.state || "");
        const progressCard = _byId("cd-progress-card");
        const resultCard = _byId("cd-result-card");

        if (st === "paused_on_error" || st === "waiting_for_disc") {
            _stopPresencePolling();
            if (!state.ripStartedAtMs) state.ripStartedAtMs = Date.now();
            _setRippingControls(true);
            handleWsProgress(data);
            _publishCdRipHubStatus("paused", data);
            _renderRecoveryModal(data.error_prompt, data.drive_letter, data);
            return;
        }

        if (st === "starting" || st === "ripping" || st === "tagging" || st === "promoting") {
            _stopPresencePolling();
            _hideRecoveryModal();
            if (!state.ripStartedAtMs) state.ripStartedAtMs = Date.now();
            _setRippingControls(true);
            handleWsProgress(data);
            _publishCdRipHubStatus("active", data);
            return;
        }

        _hideRecoveryModal();
        _setRippingControls(false);
        _resetQualityBanner();
        state.ripStartedAtMs = 0;
        state.speedSamples = [];
        state.emaInstSpeed = null;

        const keptPartialAlbum = st === "cancelled" && Boolean(data.output_album_dir);
        if (st === "completed" || keptPartialAlbum) {
            _publishCdRipHubStatus("completed", data);
            const pendingRef = state.pendingMultiDiscRef;
            state.pendingMultiDiscRef = null;
            _commitMultiDiscContextOnSuccess(pendingRef, data);
            loadAutocompleteSuggestions(true).catch(() => {});
            if (progressCard) progressCard.style.display = "none";
            const entry = _normalizeReportEntry(data);
            if (entry) {
                _recordSessionHistoryEntry(entry);
                state.selectedHistoryRipId = entry.rip_id;
                renderResultReport(entry);
                renderSessionHistory();
            }
            if (st === "completed" && state.lastRipAutoEject) {
                state.lastRipAutoEject = false;
                state.lastPresence = false;
                state.analyzedWhilePresent = false;
                _updateDriveOptionMediaTag(data.drive_letter || state.selectedDrive, false);
                clearDisplayedDisc({ preserveResultCard: true });
            } else {
                state.lastRipAutoEject = false;
            }
            if (typeof window.loadLibrary === "function") {
                window.loadLibrary();
            }
            _syncPresencePollingState();
        } else if (st === "cancelled") {
            _publishCdRipHubStatus("clear");
            state.pendingMultiDiscRef = null;
            state.lastRipAutoEject = false;
            if (progressCard) progressCard.style.display = "none";
            const delRes = data.delete_result;
            if (delRes && typeof delRes === "object") {
                if (delRes.deleted) {
                    _setBanner("Extraction arrêtée et dossier temporaire supprimé.", "info");
                    if (typeof window.loadLibrary === "function") {
                        window.loadLibrary();
                    }
                } else {
                    const rem = Number(delRes.remaining_count || 0);
                    const detail = delRes.error
                        || (rem > 0
                            ? `Extraction arrêtée, mais ${rem} fichier(s) temporaire(s) n'ont pas pu être supprimés.`
                            : "Extraction arrêtée, mais la suppression du dossier temporaire a échoué.");
                    _setBanner(detail, "error");
                }
            } else {
                _setBanner(data.error || _t("cdRip.statusCancelled", "Extraction annulée et fichiers temporaires purgés."), "info");
            }
            if (data.report_summary && typeof data.report_summary === "object") {
                const entry = _normalizeReportEntry(data);
                if (entry) {
                    _recordSessionHistoryEntry(entry);
                    state.selectedHistoryRipId = entry.rip_id;
                    renderResultReport(entry);
                    renderSessionHistory();
                }
            }
            _syncPresencePollingState();
        } else if (st === "error") {
            _publishCdRipHubStatus("error", data);
            state.pendingMultiDiscRef = null;
            state.lastRipAutoEject = false;
            if (progressCard) progressCard.style.display = "none";
            _setBanner(data.error || "Erreur extraction CD", "error");
            _syncPresencePollingState();
        } else {
            _publishCdRipHubStatus("clear");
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
                ? _t("cdRip.reportBadgeDegraded", "CD Dégradé")
                : (st === "corrected" ? _t("cdRip.reportBadgeCorrected", "CD Corrigé") : _t("cdRip.reportBadgePerfect", "CD Parfait"));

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
                    Secteurs : ${Number(rep.sectors_clean || 0)} propres, ${Number(rep.sectors_corrected || 0)} corrigés, ${Number(rep.sectors_unreadable || 0)} illisibles
                </p>
                <div class="cd-tracks-table-wrap">
                    <table class="cd-tracks-table">
                        <thead>
                            <tr>
                                <th>#</th>
                                <th>Statut</th>
                                <th>Propres</th>
                                <th>Corrigés</th>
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
            if (data && Array.isArray(data.session_history)) {
                syncSessionHistory(data.session_history);
            }
            if (data && data.active && Array.isArray(data.jobs) && data.jobs.length > 0) {
                handleWsStatus(data.jobs[0]);
            } else if (data && !data.active && state.activeRip) {
                _publishCdRipHubStatus("clear");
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
                state.lastPresence = null;
                state.analyzedWhilePresent = false;
                _cancelPendingAutoScan();
                clearDisplayedDisc({ preserveResultCard: true });
                _syncPresencePollingState();
            });
        }

        const relSel = _byId("cd-mb-release-select");
        if (relSel) {
            relSel.addEventListener("change", () => {
                _hideMbRematchHint();
                const idx = Number(relSel.value);
                if (idx >= 0 && state.mbReleases[idx]) {
                    _applyReleaseToForm(state.mbReleases[idx]);
                }
            });
        }

        const coverPreviewEl = _byId("cd-cover-preview");
        if (coverPreviewEl) {
            coverPreviewEl.addEventListener("error", () => {
                const curSrc = String(coverPreviewEl.getAttribute("src") || coverPreviewEl.src || "");
                if (!curSrc.endsWith(COVER_PLACEHOLDER_SRC)) {
                    _revokeCoverBlobUrl();
                    coverPreviewEl.src = COVER_PLACEHOLDER_SRC;
                }
            });
        }

        const coverRefreshBtn = _byId("cd-cover-refresh-btn");
        if (coverRefreshBtn) {
            coverRefreshBtn.addEventListener("click", () => {
                if (state.metadataLocked) return;
                const sel = _byId("cd-mb-release-select");
                const idx = sel ? Number(sel.value) : -1;
                const activeRel = (idx >= 0 && state.mbReleases[idx]) ? state.mbReleases[idx] : null;
                const artVal = (_byId("cd-field-artist") && _byId("cd-field-artist").value.trim()) || "";
                const albVal = (_byId("cd-field-album") && _byId("cd-field-album").value.trim()) || "";
                _loadCoverPreview(
                    {
                        release_mbid: activeRel ? (activeRel.release_mbid || "") : "",
                        release_group_mbid: activeRel ? (activeRel.release_group_mbid || "") : "",
                        artist: artVal,
                        album: albVal,
                    },
                    { forceRefresh: true, resetOnStart: false }
                ).catch(() => {});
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
                    window.switchWorkflowTab("tab-import");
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

        const histClearBtn = _byId("cd-session-history-clear-btn");
        if (histClearBtn) {
            histClearBtn.addEventListener("click", () => {
                clearSessionHistory().catch(() => {});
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

        // Boutons de la modale de recuperation sur erreur / nettoyage CD
        const _bindRecBtn = (id, action, useParanoid = false) => {
            const el = _byId(id);
            if (el) {
                el.addEventListener("click", () => {
                    submitRecoveryDecision(action, useParanoid).catch(() => {});
                });
            }
        };
        _bindRecBtn("cd-rec-btn-retry-paranoid", "retry_paranoid", true);
        _bindRecBtn("cd-rec-btn-retry-track", "retry_track", false);
        _bindRecBtn("cd-rec-btn-eject-clean", "eject_for_clean", false);
        _bindRecBtn("cd-rec-btn-force-mask", "force_mask", false);
        _bindRecBtn("cd-rec-btn-skip-track", "skip_track", false);
        _bindRecBtn("cd-rec-btn-abort-keep", "abort_keep_done", false);
        _bindRecBtn("cd-rec-btn-resume-std", "resume_after_clean", false);
        _bindRecBtn("cd-rec-btn-resume-paranoid", "resume_after_clean", true);
        _bindRecBtn("cd-rec-btn-reinsert-skip", "skip_track", false);
        _bindRecBtn("cd-rec-btn-reinsert-abort", "abort_keep_done", false);

        // Boutons Arreter et supprimer l'album + modale de confirmation interne
        ["cd-rec-btn-stop-delete", "cd-rec-btn-reinsert-stop-delete"].forEach((id) => {
            const el = _byId(id);
            if (el) {
                el.addEventListener("click", () => {
                    openStopDeleteConfirmModal();
                });
            }
        });
        const stopDelCancel = _byId("cd-stop-delete-cancel");
        if (stopDelCancel) {
            stopDelCancel.addEventListener("click", () => {
                closeStopDeleteConfirmModal();
            });
        }
        const stopDelConfirm = _byId("cd-stop-delete-confirm");
        if (stopDelConfirm) {
            stopDelConfirm.addEventListener("click", () => {
                closeStopDeleteConfirmModal();
                submitRecoveryDecision("stop_and_delete", false).catch(() => {});
            });
        }
        const stopDelBackdrop = _byId("cd-stop-delete-confirm-modal");
        if (stopDelBackdrop) {
            stopDelBackdrop.addEventListener("click", (e) => {
                if (e.target === stopDelBackdrop) {
                    closeStopDeleteConfirmModal();
                }
            });
        }

        // Observateurs cycle de vie onglet Rip CD / visibilite page pour le polling de presence
        _bindPresenceLifecycleObservers();

        // Restaure automatiquement la modale si la page a ete rechargee pendant une pause
        syncActiveStatus().catch(() => {});

        // Verification doublon bibliotheque avec debounce sur edition manuelle
        ["cd-field-artist", "cd-field-album", "cd-field-disc-num", "cd-field-total-discs"].forEach((id) => {
            const el = _byId(id);
            if (el) {
                const isDiscField = id === "cd-field-disc-num" || id === "cd-field-total-discs";
                const onFieldUpdate = () => {
                    if (isDiscField) _syncLibraryConflictDiscFields();
                    _scheduleLibraryConflictCheck();
                };
                el.addEventListener("input", onFieldUpdate);
                el.addEventListener("change", onFieldUpdate);
            }
        });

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
        } else {
            _syncPresencePollingState();
            _pollDrivePresenceOnce().catch(() => {});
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
        clearDisplayedDisc,
        setDiscMetadataLocked,
        startRip,
        cancelRip,
        toggleTrackPreview,
        stopPreview,
        handleWsProgress,
        handleWsStatus,
        syncActiveStatus,
        evaluateRipQuality,
        renderResultReport,
        renderSessionHistory,
        selectSessionHistoryEntry,
        syncSessionHistory,
        clearSessionHistory,
        submitRecoveryDecision,
        openStopDeleteConfirmModal,
        closeStopDeleteConfirmModal,
        checkLibraryConflict,
        renderLibraryConflictBanner: _renderLibraryConflictBanner,
        applyReleaseToForm: _applyReleaseToForm,
        loadCoverPreview: _loadCoverPreview,
        loadMultiDiscContext,
        saveMultiDiscContext,
        clearMultiDiscContext,
        selectMatchingReleaseIndex,
        openReportModal,
        closeReportModal,
    };
})();
