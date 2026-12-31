/**
 * SoundStash Extras - Gestionnaire de Configuration, Paramètres & Modales Système
 * openSettingsModal, migration v3, audit Kid3, recherche de jaquettes, notification tray et réinitialisation.
 */

window.currentConfig = window.currentConfig || {};
const SETTINGS_SUBTAB_ALIASES = Object.freeze({
    "libraries": "subtab-libraries",
    "subtab-libraries": "subtab-libraries",
    "music": "subtab-libraries",
    "subtab-music": "subtab-libraries",
    "video": "subtab-libraries",
    "subtab-video": "subtab-libraries",
    "files": "subtab-libraries",
    "audio": "subtab-audio",
    "subtab-audio": "subtab-audio",
    "playback": "subtab-audio",
    "lyrics": "subtab-lyrics",
    "subtab-lyrics": "subtab-lyrics",
    "paroles": "subtab-lyrics",
    "downloads": "subtab-downloads",
    "subtab-downloads": "subtab-downloads",
    "youtube": "subtab-downloads",
    "cookies": "subtab-downloads",
    "remote": "subtab-remote",
    "subtab-remote": "subtab-remote",
    "lan": "subtab-remote",
    "appearance": "subtab-appearance",
    "subtab-appearance": "subtab-appearance",
    "system": "subtab-appearance",
    "subtab-system": "subtab-appearance",
    "window": "subtab-appearance",
    "security": "subtab-appearance",
    "maintenance": "subtab-maintenance",
    "subtab-maintenance": "subtab-maintenance",
    "diagnostic": "subtab-maintenance",
    "doctor": "subtab-maintenance",
    "backup": "subtab-maintenance"
});

function resolveSettingsSubtabId(rawId) {
    const key = String(rawId || "").trim().toLowerCase();
    return SETTINGS_SUBTAB_ALIASES[key] || "subtab-libraries";
}

// Verrouillage strict anti-scroll & anti-scroll-chaining en arrière-plan tant que #settings-modal est ouvert
let _settingsScrollLockActive = false;
let _settingsLastTouchX = 0;
let _settingsLastTouchY = 0;

function _findActiveTopModalDialogForTarget(targetEl, settingsBackdrop) {
    if (!(targetEl instanceof Element)) return null;
    const hitOverlay = targetEl.closest(".modal-backdrop, .remote-qr-overlay");
    if (hitOverlay && hitOverlay !== settingsBackdrop) {
        const st = window.getComputedStyle(hitOverlay);
        if (st.display !== "none" && st.visibility !== "hidden") {
            return {
                isSubModal: true,
                dialog: hitOverlay.querySelector(".modal-dialog, .modal-content, .remote-qr-card")
            };
        }
    }
    return {
        isSubModal: false,
        dialog: document.getElementById("settings-modal") || settingsBackdrop.querySelector(".settings-modal-dialog")
    };
}

function _canScrollWithinContainer(targetEl, boundaryContainer, deltaX, deltaY) {
    if (!(targetEl instanceof Element) || !boundaryContainer || !boundaryContainer.contains(targetEl)) {
        return false;
    }
    // Laisser les <select> natifs gérer leur propre molette si ouverts/ciblés uniquement s'ils défilent, sinon vérifier les ancêtres
    const isHorizontal = Math.abs(deltaX) > Math.abs(deltaY) && deltaX !== 0;
    let node = targetEl;
    while (node && boundaryContainer.contains(node)) {
        const style = window.getComputedStyle(node);
        if (isHorizontal) {
            const ox = style.overflowX;
            if ((ox === "auto" || ox === "scroll") && node.scrollWidth > node.clientWidth + 1) {
                if (deltaX < 0 && node.scrollLeft > 0) return true;
                if (deltaX > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
            }
        } else if (deltaY !== 0) {
            const oy = style.overflowY;
            if ((oy === "auto" || oy === "scroll") && node.scrollHeight > node.clientHeight + 1) {
                if (deltaY < 0 && node.scrollTop > 0) return true;
                if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
            }
        }
        if (node === boundaryContainer) break;
        node = node.parentElement;
    }
    return false;
}

function _onSettingsWheelLock(e) {
    const settingsBackdrop = document.getElementById("settings-modal-backdrop");
    if (!settingsBackdrop || !settingsBackdrop.classList.contains("active") || settingsBackdrop.style.display === "none") {
        disableSettingsBackgroundScrollLock();
        return;
    }
    const targetNode = e.target instanceof Element ? e.target : (e.target && e.target.parentElement ? e.target.parentElement : null);
    const ctx = _findActiveTopModalDialogForTarget(targetNode, settingsBackdrop);
    if (!ctx || !ctx.dialog || !targetNode || !ctx.dialog.contains(targetNode)) {
        e.preventDefault();
        return;
    }
    if (!_canScrollWithinContainer(targetNode, ctx.dialog, e.deltaX || 0, e.deltaY || 0)) {
        e.preventDefault();
    }
}

function _onSettingsTouchStartLock(e) {
    if (e.touches && e.touches.length > 0) {
        _settingsLastTouchX = e.touches[0].clientX;
        _settingsLastTouchY = e.touches[0].clientY;
    }
}

function _onSettingsTouchMoveLock(e) {
    const settingsBackdrop = document.getElementById("settings-modal-backdrop");
    if (!settingsBackdrop || !settingsBackdrop.classList.contains("active") || settingsBackdrop.style.display === "none") {
        disableSettingsBackgroundScrollLock();
        return;
    }
    if (!e.touches || e.touches.length === 0) return;
    const curX = e.touches[0].clientX;
    const curY = e.touches[0].clientY;
    const deltaX = _settingsLastTouchX - curX;
    const deltaY = _settingsLastTouchY - curY;
    _settingsLastTouchX = curX;
    _settingsLastTouchY = curY;

    const targetNode = e.target instanceof Element ? e.target : (e.target && e.target.parentElement ? e.target.parentElement : null);
    const ctx = _findActiveTopModalDialogForTarget(targetNode, settingsBackdrop);
    if (!ctx || !ctx.dialog || !targetNode || !ctx.dialog.contains(targetNode)) {
        e.preventDefault();
        return;
    }
    if (!_canScrollWithinContainer(targetNode, ctx.dialog, deltaX, deltaY)) {
        e.preventDefault();
    }
}

function enableSettingsBackgroundScrollLock() {
    document.documentElement.classList.add("settings-modal-open");
    document.body.classList.add("settings-modal-open");
    if (!_settingsScrollLockActive) {
        _settingsScrollLockActive = true;
        window.addEventListener("wheel", _onSettingsWheelLock, { passive: false, capture: true });
        window.addEventListener("touchstart", _onSettingsTouchStartLock, { passive: true, capture: true });
        window.addEventListener("touchmove", _onSettingsTouchMoveLock, { passive: false, capture: true });
    }
}

function disableSettingsBackgroundScrollLock() {
    document.documentElement.classList.remove("settings-modal-open");
    document.body.classList.remove("settings-modal-open");
    if (_settingsScrollLockActive) {
        _settingsScrollLockActive = false;
        window.removeEventListener("wheel", _onSettingsWheelLock, { capture: true });
        window.removeEventListener("touchstart", _onSettingsTouchStartLock, { capture: true });
        window.removeEventListener("touchmove", _onSettingsTouchMoveLock, { capture: true });
    }
}

let _settingsInitialSnapshot = null;
let _settingsLivePreviewBaseline = null;
let _isSettingsCloseConfirmOpen = false;

function _collectSettingsFormState() {
    const getVal = (id, fallback = "") => {
        const el = document.getElementById(id);
        return el ? String(el.value ?? "").trim() : fallback;
    };
    const getRawVal = (id, fallback = "") => {
        const el = document.getElementById(id);
        return el ? String(el.value ?? "") : fallback;
    };
    const getChk = (id, fallback = false) => {
        const el = document.getElementById(id);
        return el ? Boolean(el.checked) : fallback;
    };
    const parseSafeLufs = () => {
        const parsed = parseFloat(getRawVal("cfg-audio-lufs-target", "-14"));
        return [-14, -16, -18].includes(parsed) ? parsed : -14;
    };
    const parseIntOr = (id, defVal) => {
        const parsed = parseInt(getRawVal(id, String(defVal)), 10);
        return Number.isFinite(parsed) ? parsed : defVal;
    };

    const libraryDir = getVal("cfg-library-dir", "");
    const videoLibraryDir = getVal("cfg-video-library-dir", "");
    const videoExportDir = videoLibraryDir || getVal("cfg-video-export-dir", "");

    return {
        export_dir: getVal("cfg-export-dir", ""),
        video_export_dir: videoExportDir,
        video_library_dir: videoLibraryDir,
        library_dir: libraryDir,
        smart_export: getChk("cfg-smart-export", false),
        smart_export_conflict_policy: getRawVal("cfg-smart-conflict-policy", "merge"),
        default_video_quality: getRawVal("cfg-default-video-quality", "1080p"),
        auto_sync_videos: getChk("cfg-auto-sync-videos", true),
        naming_pattern: getRawVal("cfg-naming-pattern", "{track:02d} {title}"),
        delete_temp_after_export: getChk("cfg-delete-temp", true),
        minimize_to_tray: getChk("cfg-minimize-to-tray-direct", false),
        minimize_to_tray_on_minimize: getChk("cfg-minimize-on-minimize", true),
        start_in_fullscreen: getChk("cfg-start-fullscreen", true),
        audio_fader_enabled: getChk("cfg-audio-crossfade", true),
        audio_lufs_enabled: getChk("cfg-audio-lufs-enabled", false),
        audio_lufs_target: parseSafeLufs(),
        audio_gapless_enabled: getChk("cfg-audio-gapless", true),
        cooldown_album: parseIntOr("cfg-cooldown-album", 30),
        cooldown_single: parseIntOr("cfg-cooldown-single", 10),
        auto_update_yt_dlp: getChk("cfg-auto-update-yt-dlp", true),
        auto_check_app_updates: getChk("cfg-auto-check-app-updates", true),
        max_audio_quality_when_signed: getChk("cfg-max-audio-quality-signed", true),
        language: getRawVal("cfg-language", "auto"),
        local_mix_default_profile: getRawVal("cfg-local-mix-profile", "balanced"),
        local_mix_prefetch_threshold: Math.max(1, Math.min(5, parseIntOr("cfg-local-mix-threshold", 3))),
        local_mix_same_decade_only: getChk("cfg-local-mix-same-decade", false),
        local_mix_allow_same_album: getChk("cfg-local-mix-allow-same-album", false),
        lyrics_enabled: getChk("cfg-lyrics-enabled", true),
        lyrics_ambient_enabled: getChk("cfg-lyrics-ambient-enabled", true),
        lyrics_online_enabled: getChk("cfg-lyrics-online-enabled", true),
        lyrics_font_size: getRawVal("cfg-lyrics-font-size", "medium")
    };
}

function captureSettingsSnapshot() {
    const state = _collectSettingsFormState();
    _settingsInitialSnapshot = JSON.stringify(state);
    _settingsLivePreviewBaseline = {
        language: state.language,
        minimize_to_tray: state.minimize_to_tray,
        audio_lufs_enabled: state.audio_lufs_enabled,
        audio_lufs_target: state.audio_lufs_target,
        audio_gapless_enabled: state.audio_gapless_enabled
    };
    return state;
}

function _syncSettingsSnapshotFields(patch) {
    if (!_settingsInitialSnapshot || !patch || typeof patch !== "object") return;
    try {
        const parsed = JSON.parse(_settingsInitialSnapshot);
        Object.assign(parsed, patch);
        _settingsInitialSnapshot = JSON.stringify(parsed);
    } catch (e) {}
}

function isSettingsDirty() {
    if (!_settingsInitialSnapshot) return false;
    return JSON.stringify(_collectSettingsFormState()) !== _settingsInitialSnapshot;
}

function _restoreLivePreviewedSettings() {
    if (!_settingsLivePreviewBaseline) return;
    const base = _settingsLivePreviewBaseline;
    if (window.I18n && typeof window.I18n.setLanguage === "function" && base.language) {
        window.I18n.setLanguage(base.language, true);
    }
    if (window.electronAPI && typeof window.electronAPI.setTraySettings === "function") {
        window.electronAPI.setTraySettings({
            minimizeToTray: Boolean(base.minimize_to_tray),
            lang: base.language || "auto"
        }).catch(() => {});
    }
    if (window.AudioPlayer && typeof window.AudioPlayer.setLufsSettings === "function") {
        window.AudioPlayer.setLufsSettings({
            enabled: Boolean(base.audio_lufs_enabled),
            targetLufs: base.audio_lufs_target
        });
    }
    if (window.AudioGapless && typeof window.AudioGapless.setEnabled === "function") {
        window.AudioGapless.setEnabled(Boolean(base.audio_gapless_enabled));
    }
}

async function saveSettingsFromForm() {
    const exportDir = document.getElementById("cfg-export-dir") ? document.getElementById("cfg-export-dir").value.trim() : "";
    const libraryDir = document.getElementById("cfg-library-dir") ? document.getElementById("cfg-library-dir").value.trim() : "";
    const videoLibraryDir = document.getElementById("cfg-video-library-dir") ? document.getElementById("cfg-video-library-dir").value.trim() : "";
    const videoExportDir = videoLibraryDir || (document.getElementById("cfg-video-export-dir") ? document.getElementById("cfg-video-export-dir").value.trim() : "");
    const defaultVideoQuality = document.getElementById("cfg-default-video-quality") ? document.getElementById("cfg-default-video-quality").value : "1080p";
    const autoSyncVideos = document.getElementById("cfg-auto-sync-videos") ? document.getElementById("cfg-auto-sync-videos").checked : true;
    const smartExport = document.getElementById("cfg-smart-export") ? document.getElementById("cfg-smart-export").checked : false;
    const smartConflictPolicy = document.getElementById("cfg-smart-conflict-policy") ? document.getElementById("cfg-smart-conflict-policy").value : "merge";
    const patternEl = document.getElementById("cfg-naming-pattern");
    const pattern = patternEl ? patternEl.value : "{track:02d} {title}";
    const delTempEl = document.getElementById("cfg-delete-temp");
    const delTemp = delTempEl ? delTempEl.checked : true;
    const minToTrayDirect = document.getElementById("cfg-minimize-to-tray-direct") ? document.getElementById("cfg-minimize-to-tray-direct").checked : false;
    const minOnMin = document.getElementById("cfg-minimize-on-minimize") ? document.getElementById("cfg-minimize-on-minimize").checked : true;
    const startFullscreen = document.getElementById("cfg-start-fullscreen") ? document.getElementById("cfg-start-fullscreen").checked : true;
    const audioFaderEnabled = document.getElementById("cfg-audio-crossfade") ? document.getElementById("cfg-audio-crossfade").checked : true;
    if (typeof AudioFader !== "undefined" && AudioFader) {
        AudioFader.enabled = audioFaderEnabled;
    }
    try { localStorage.setItem("ytm_audio_fader_enabled", audioFaderEnabled ? "true" : "false"); } catch (e) {}
    const audioLufsEnabled = document.getElementById("cfg-audio-lufs-enabled") ? document.getElementById("cfg-audio-lufs-enabled").checked : false;
    const audioLufsTarget = parseFloat(document.getElementById("cfg-audio-lufs-target")?.value || "-14");
    const safeLufsTarget = [-14, -16, -18].includes(audioLufsTarget) ? audioLufsTarget : -14;
    const audioGaplessEnabled = document.getElementById("cfg-audio-gapless") ? document.getElementById("cfg-audio-gapless").checked : true;
    if (window.AudioPlayer && typeof window.AudioPlayer.setLufsSettings === "function") {
        window.AudioPlayer.setLufsSettings({ enabled: audioLufsEnabled, targetLufs: safeLufsTarget });
    }
    if (window.AudioGapless && typeof window.AudioGapless.setEnabled === "function") {
        window.AudioGapless.setEnabled(audioGaplessEnabled);
    }
    const cooldownAlbum = parseInt(document.getElementById("cfg-cooldown-album")?.value || "30", 10);
    const cooldownSingle = parseInt(document.getElementById("cfg-cooldown-single")?.value || "10", 10);

    // Vérification et proposition de rapatriement / migration assistée
    const initialLibDir = (currentConfig && currentConfig.library_dir) ? currentConfig.library_dir.trim() : "";
    const initialVidDir = (currentConfig && (currentConfig.video_library_dir || currentConfig.video_export_dir)) ? (currentConfig.video_library_dir || currentConfig.video_export_dir).trim() : "";

    if (libraryDir && libraryDir !== initialLibDir) {
        await checkAndPromptMigration("music", libraryDir);
    }
    if (videoLibraryDir && videoLibraryDir !== initialVidDir) {
        await checkAndPromptMigration("video", videoLibraryDir);
    }

    try {
        const res = await fetch("/api/config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                export_dir: exportDir,
                video_export_dir: videoExportDir,
                video_library_dir: videoLibraryDir || null,
                library_dir: libraryDir || null,
                smart_export: smartExport && Boolean(libraryDir),
                smart_export_conflict_policy: smartConflictPolicy,
                default_video_quality: defaultVideoQuality,
                auto_sync_videos: autoSyncVideos,
                naming_pattern: pattern,
                delete_temp_after_export: delTemp,
                minimize_to_tray: minToTrayDirect,
                minimize_to_tray_on_minimize: minOnMin,
                start_in_fullscreen: startFullscreen,
                audio_fader_enabled: audioFaderEnabled,
                audio_lufs_enabled: audioLufsEnabled,
                audio_lufs_target: safeLufsTarget,
                audio_gapless_enabled: audioGaplessEnabled,
                cooldown_album: cooldownAlbum,
                cooldown_single: cooldownSingle,
                auto_update_yt_dlp: document.getElementById("cfg-auto-update-yt-dlp") ? document.getElementById("cfg-auto-update-yt-dlp").checked : true,
                auto_check_app_updates: document.getElementById("cfg-auto-check-app-updates") ? document.getElementById("cfg-auto-check-app-updates").checked : true,
                max_audio_quality_when_signed: document.getElementById("cfg-max-audio-quality-signed") ? document.getElementById("cfg-max-audio-quality-signed").checked : true,
                language: document.getElementById("cfg-language") ? document.getElementById("cfg-language").value : "auto",
                local_mix_default_profile: document.getElementById("cfg-local-mix-profile") ? document.getElementById("cfg-local-mix-profile").value : "balanced",
                local_mix_prefetch_threshold: Math.max(1, Math.min(5, parseInt(document.getElementById("cfg-local-mix-threshold")?.value || "3", 10) || 3)),
                local_mix_same_decade_only: document.getElementById("cfg-local-mix-same-decade") ? document.getElementById("cfg-local-mix-same-decade").checked : false,
                local_mix_allow_same_album: document.getElementById("cfg-local-mix-allow-same-album") ? document.getElementById("cfg-local-mix-allow-same-album").checked : false,
                lyrics_enabled: document.getElementById("cfg-lyrics-enabled") ? document.getElementById("cfg-lyrics-enabled").checked : true,
                lyrics_ambient_enabled: document.getElementById("cfg-lyrics-ambient-enabled") ? document.getElementById("cfg-lyrics-ambient-enabled").checked : true,
                lyrics_online_enabled: document.getElementById("cfg-lyrics-online-enabled") ? document.getElementById("cfg-lyrics-online-enabled").checked : true,
                lyrics_font_size: document.getElementById("cfg-lyrics-font-size") ? document.getElementById("cfg-lyrics-font-size").value : "medium"
            })
        });
        if (res.ok) {
            if (typeof showToast === "function") {
                showToast("Paramètres enregistrés avec succès.", "success");
            }
            await loadConfiguration();
            if (libraryDir !== initialLibDir || videoLibraryDir !== initialVidDir) {
                if (window.UserPlaylists && typeof window.UserPlaylists.loadAndRenderPlaylists === "function") {
                    window.UserPlaylists.loadAndRenderPlaylists();
                }
                if (window.RadioManager && typeof window.RadioManager.loadFavorites === "function") {
                    window.RadioManager.loadFavorites();
                }
            }
            return true;
        } else {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || errData.message || `Erreur HTTP ${res.status}`);
        }
    } catch (err) {
        if (typeof showModalAlert === "function") {
            await showModalAlert("Erreur", err.message, "danger");
        }
        return false;
    }
}

async function requestCloseSettingsModal() {
    const modal = document.getElementById("settings-modal-backdrop");
    if (!modal || !modal.classList.contains("active")) return false;
    if (_isSettingsCloseConfirmOpen) return false;

    if (!isSettingsDirty()) {
        closeSettingsModal();
        return true;
    }

    if (typeof showModalChoice3 !== "function") {
        closeSettingsModal();
        return true;
    }

    _isSettingsCloseConfirmOpen = true;
    let choice = "cancel";
    try {
        choice = await showModalChoice3(
            "Modifications non enregistrées",
            "Certains paramètres ont été modifiés. Que souhaitez-vous faire avant de quitter ?",
            "Enregistrer et quitter",
            "Annuler",
            "Quitter sans enregistrer",
            true
        );
    } finally {
        _isSettingsCloseConfirmOpen = false;
    }

    if (choice === "confirm") {
        const saved = await saveSettingsFromForm();
        if (saved) {
            closeSettingsModal();
            return true;
        }
        return false;
    }

    if (choice === "extra") {
        _restoreLivePreviewedSettings();
        closeSettingsModal();
        return true;
    }

    return false;
}

function openSettingsModal(defaultSubtab = "subtab-libraries") {
    if (window.isPartyLockActive) {
        if (window.PartyLock) window.PartyLock.requestUnlock("Veuillez saisir votre code PIN pour accéder aux Paramètres.");
        return;
    }
    if (window.RemoteDrawer && typeof window.RemoteDrawer.isOpen === "function" && window.RemoteDrawer.isOpen()) {
        window.RemoteDrawer.close();
    }
    const modal = document.getElementById("settings-modal-backdrop");
    if (!modal) return;
    _settingsInitialSnapshot = null;
    _settingsLivePreviewBaseline = null;
    if (typeof window.hydrateUiIcons === "function") {
        window.hydrateUiIcons(modal);
    }
    loadConfiguration();
    if (typeof refreshLogsInfo === "function") refreshLogsInfo();
    if (window.PartyLock) window.PartyLock.updateSettingsUI();
    switchSettingsSubtab(defaultSubtab);
    modal.style.display = "flex";
    modal.classList.add("active");
    enableSettingsBackgroundScrollLock();
}

function closeSettingsModal() {
    if (typeof stopLoudnessStatusPolling === "function") stopLoudnessStatusPolling();
    disableSettingsBackgroundScrollLock();
    _settingsInitialSnapshot = null;
    _settingsLivePreviewBaseline = null;
    const modal = document.getElementById("settings-modal-backdrop");
    if (!modal) return;
    modal.classList.remove("active");
    setTimeout(() => {
        if (!modal.classList.contains("active")) {
            modal.style.display = "none";
        }
    }, 200);
}

function switchSettingsSubtab(subtabId) {
    const resolvedId = resolveSettingsSubtabId(subtabId);
    const navBtns = document.querySelectorAll(".settings-subtab-btn");
    const panes = document.querySelectorAll(".settings-subtab-pane");

    navBtns.forEach(btn => {
        const isActive = btn.getAttribute("data-subtab") === resolvedId;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
    });
    panes.forEach(pane => {
        pane.classList.toggle("active", pane.id === `pane-${resolvedId}`);
    });
    const bodyEl = document.getElementById("settings-modal-body");
    if (bodyEl) {
        bodyEl.scrollTop = 0;
    }
    if (resolvedId === "subtab-audio") {
        if (typeof refreshLoudnessStatus === "function") refreshLoudnessStatus().catch(() => {});
    }
    if (resolvedId === "subtab-lyrics") {
        if (typeof refreshLyricsCacheStats === "function") refreshLyricsCacheStats().catch(() => {});
    }
    if (resolvedId === "subtab-remote") {
        if (typeof refreshRemoteLanStatus === "function") refreshRemoteLanStatus().catch(() => {});
        if (typeof refreshRemoteFirewallStatus === "function") refreshRemoteFirewallStatus().catch(() => {});
        if (typeof refreshRemoteActivityLog === "function") refreshRemoteActivityLog().catch(() => {});
    }
    if (resolvedId === "subtab-maintenance") {
        if (typeof refreshLogsInfo === "function") refreshLogsInfo();
        if (window.DoctorAndBackupUI && typeof window.DoctorAndBackupUI.init === "function") {
            window.DoctorAndBackupUI.init();
        }
    }
    return resolvedId;
}

let migrationResolveCallback = null;

function closeMigrationModal() {
    const modal = document.getElementById("migration-modal-backdrop");
    if (!modal) return;
    modal.classList.remove("active");
    setTimeout(() => {
        modal.style.display = "none";
        const indicator = document.getElementById("migration-progress-indicator");
        if (indicator) indicator.style.display = "none";
        const btnMove = document.getElementById("migration-btn-move");
        const btnSkip = document.getElementById("migration-btn-skip");
        if (btnMove) btnMove.disabled = false;
        if (btnSkip) btnSkip.disabled = false;
    }, 200);
    if (migrationResolveCallback) {
        migrationResolveCallback(false);
        migrationResolveCallback = null;
    }
}

function showMigrationModal(migrationData) {
    return new Promise((resolve) => {
        const modal = document.getElementById("migration-modal-backdrop");
        if (!modal) {
            resolve(false);
            return;
        }

        const titleEl = document.getElementById("migration-modal-title");
        const introEl = document.getElementById("migration-modal-intro");
        const srcEl = document.getElementById("migration-source-path");
        const tgtEl = document.getElementById("migration-target-path");
        const btnMove = document.getElementById("migration-btn-move");
        const btnSkip = document.getElementById("migration-btn-skip");
        const btnClose = document.getElementById("migration-modal-close-btn");
        const indicator = document.getElementById("migration-progress-indicator");
        const progressText = document.getElementById("migration-progress-text");

        const isVideo = migrationData.type === "video";
        if (titleEl) {
            titleEl.textContent = isVideo 
                ? "Clips Vidéo Détectés dans l'Ancien Emplacement" 
                : "Albums Détectés dans l'Ancien Emplacement";
        }
        if (introEl) {
            introEl.innerHTML = isVideo
                ? `Des clips vidéo (<strong>${escapeHtml(migrationData.summary)}</strong>) ont été trouvés dans votre précédent dossier.`
                : `Des albums audio (<strong>${escapeHtml(migrationData.summary)}</strong>) ont été trouvés dans votre précédent dossier d'exportation.`;
        }
        if (srcEl) srcEl.textContent = migrationData.source_path;
        if (tgtEl) tgtEl.textContent = migrationData.target_path;

        if (indicator) indicator.style.display = "none";
        if (btnMove) btnMove.disabled = false;
        if (btnSkip) btnSkip.disabled = false;

        migrationResolveCallback = resolve;

        // Câblage Déplacer et organiser (Recommandé)
        btnMove.onclick = async () => {
            btnMove.disabled = true;
            btnSkip.disabled = true;
            if (indicator) indicator.style.display = "flex";
            if (progressText) {
                progressText.textContent = isVideo
                    ? "Déplacement et organisation des clips par artiste en cours..."
                    : "Déplacement et harmonisation Tag-First de la collection en cours...";
            }
            try {
                const res = await fetch("/api/library/migrate", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        type: migrationData.type,
                        source_path: migrationData.source_path,
                        target_path: migrationData.target_path
                    })
                });
                const resData = await res.json();
                if (resData.success) {
                    showToast(resData.message || "Migration terminée avec succès !", "success");
                    if (isVideo) {
                        if (window.AudioPlayer && typeof window.AudioPlayer.loadAndRenderVideosCatalog === "function") {
                            window.AudioPlayer.loadAndRenderVideosCatalog(true);
                        }
                    } else {
                        if (typeof autoConfigureAndScanLibrary === "function") {
                            await autoConfigureAndScanLibrary(migrationData.target_path);
                        }
                    }
                } else {
                    showToast(resData.error || "Erreur lors du déplacement des fichiers", "error");
                }
            } catch (err) {
                showToast("Erreur réseau durant la migration des fichiers", "error");
            } finally {
                const cb = migrationResolveCallback;
                migrationResolveCallback = null;
                closeMigrationModal();
                if (cb) cb(true);
            }
        };

        // Câblage Ne rien faire (Conserver en l'état)
        btnSkip.onclick = () => {
            const cb = migrationResolveCallback;
            migrationResolveCallback = null;
            closeMigrationModal();
            if (cb) cb(false);
        };

        if (btnClose) {
            btnClose.onclick = () => {
                const cb = migrationResolveCallback;
                migrationResolveCallback = null;
                closeMigrationModal();
                if (cb) cb(false);
            };
        }

        modal.onclick = (e) => {
            if (e.target === modal) {
                const cb = migrationResolveCallback;
                migrationResolveCallback = null;
                closeMigrationModal();
                if (cb) cb(false);
            }
        };

        modal.style.display = "flex";
        requestAnimationFrame(() => modal.classList.add("active"));
    });
}

async function checkAndPromptMigration(type, newPath) {
    if (!newPath || !newPath.trim()) return false;
    try {
        const res = await fetch("/api/library/check-migration", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: type, new_path: newPath.trim() })
        });
        const data = await res.json();
        if (data && data.needs_migration) {
            return await showMigrationModal(data);
        }
    } catch (err) {
        console.warn("Erreur check-migration:", err);
    }
    return false;
}

function setupSettings() {
    const form = document.getElementById("settings-form");
    const browseSettingsBtn = document.getElementById("browse-settings-export-btn");
    const browseVideoSettingsBtn = document.getElementById("browse-settings-video-export-btn");
    const browseLibraryBtn = document.getElementById("browse-settings-library-btn");
    const scanLibraryBtn = document.getElementById("scan-library-btn");
    const browseVideoLibraryBtn = document.getElementById("browse-settings-video-library-btn");
    const scanVideoLibraryBtn = document.getElementById("scan-video-library-btn");
    const auditCollectionBtn = document.getElementById("audit-collection-btn");
    const libraryInput = document.getElementById("cfg-library-dir");
    const smartExportCheckbox = document.getElementById("cfg-smart-export");

    // Boutons de fermeture de la modale des paramètres
    const btnCloseSettings = document.getElementById("settings-modal-close-btn");
    const btnCancelSettings = document.getElementById("settings-modal-cancel-btn");
    const settingsBackdrop = document.getElementById("settings-modal-backdrop");

    if (btnCloseSettings) {
        btnCloseSettings.addEventListener("click", () => requestCloseSettingsModal());
    }
    if (btnCancelSettings) {
        btnCancelSettings.addEventListener("click", () => requestCloseSettingsModal());
    }
    if (settingsBackdrop) {
        settingsBackdrop.addEventListener("click", (e) => {
            if (e.target === settingsBackdrop) {
                requestCloseSettingsModal();
            }
        });
    }

    // Gestion des sous-onglets
    const subtabBtns = document.querySelectorAll(".settings-subtab-btn");
    subtabBtns.forEach(btn => {
        btn.addEventListener("click", () => {
            const subtab = btn.getAttribute("data-subtab");
            if (subtab) switchSettingsSubtab(subtab);
        });
    });

    // Synchronisation automatique des dossiers vidéo (Unification : un seul champ vidéo)
    const vidLibInput = document.getElementById("cfg-video-library-dir");
    const vidExpInput = document.getElementById("cfg-video-export-dir");
    if (vidLibInput && vidExpInput) {
        const syncVideoInputs = () => {
            vidExpInput.value = vidLibInput.value.trim();
        };
        vidLibInput.addEventListener("input", syncVideoInputs);
        vidLibInput.addEventListener("change", syncVideoInputs);
    }

    if (browseSettingsBtn) {
        browseSettingsBtn.addEventListener("click", () => browseFolder("cfg-export-dir"));
    }
    if (browseVideoSettingsBtn) {
        browseVideoSettingsBtn.addEventListener("click", () => browseFolder("cfg-video-library-dir"));
    }
    if (browseLibraryBtn) {
        browseLibraryBtn.addEventListener("click", () => browseFolder("cfg-library-dir"));
    }
    if (browseVideoLibraryBtn) {
        browseVideoLibraryBtn.addEventListener("click", () => browseFolder("cfg-video-library-dir"));
    }

    if (libraryInput) {
        libraryInput.addEventListener("change", async () => {
            await promptAndConfigureLibrary(libraryInput.value.trim());
        });
    }

    if (smartExportCheckbox) {
        smartExportCheckbox.addEventListener("change", () => {
            updateSmartExportUIState();
        });
    }

    if (scanLibraryBtn) {
        scanLibraryBtn.addEventListener("click", async () => {
            const libraryDir = document.getElementById("cfg-library-dir") ? document.getElementById("cfg-library-dir").value.trim() : "";
            if (libraryDir && currentConfig && currentConfig.library_dir === libraryDir) {
                await autoConfigureAndScanLibrary(libraryDir);
            } else {
                await promptAndConfigureLibrary(libraryDir);
            }
        });
    }

    if (scanVideoLibraryBtn) {
        scanVideoLibraryBtn.addEventListener("click", async () => {
            scanVideoLibraryBtn.disabled = true;
            scanVideoLibraryBtn.innerHTML = `<span class="spinner" style="display:inline-block;width:14px;height:14px;vertical-align:middle;margin-right:4px;"></span> Indexation...`;
            showToast("Indexation et vérification de la bibliothèque vidéo en cours...", "info");
            try {
                const res = await fetch("/api/videos/catalog?force_refresh=true");
                const data = await res.json();
                const count = (data.videos || []).length;
                showToast(`Indexation vidéo terminée : ${count} clip(s) répertorié(s).`, "success");
                const vidStatusEl = document.getElementById("video-library-status-text");
                if (vidStatusEl) {
                    vidStatusEl.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} <strong>${count}</strong> clip(s) vidéo et <strong>${data.total_artists || 0}</strong> artiste(s) actuellement indexés dans le Hub.`;
                }
                if (window.AudioPlayer && typeof window.AudioPlayer.loadAndRenderVideosCatalog === "function") {
                    window.AudioPlayer.loadAndRenderVideosCatalog(true);
                }
            } catch (e) {
                showToast("Erreur lors de l'indexation de la bibliothèque vidéo", "error");
            } finally {
                scanVideoLibraryBtn.disabled = false;
                scanVideoLibraryBtn.innerHTML = `
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/></svg>
                    Indexer
                `;
            }
        });
    }

    if (auditCollectionBtn) {
        auditCollectionBtn.addEventListener("click", () => {
            openAuditModal();
        });
    }

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        await saveSettingsFromForm();
    });

    const cfgLangSelect = document.getElementById("cfg-language");
    if (cfgLangSelect) {
        cfgLangSelect.addEventListener("change", () => {
            if (window.I18n && typeof window.I18n.setLanguage === "function") {
                window.I18n.setLanguage(cfgLangSelect.value, true);
            }
        });
    }

    const cfgTrayDirect = document.getElementById("cfg-minimize-to-tray-direct");
    if (cfgTrayDirect) {
        cfgTrayDirect.addEventListener("change", () => {
            if (window.electronAPI && typeof window.electronAPI.setTraySettings === "function") {
                window.electronAPI.setTraySettings({ minimizeToTray: cfgTrayDirect.checked }).catch(() => {});
            }
        });
    }

    setupAudioLufsAndGaplessControls();
    setupLyricsSettingsControls();
    setupLanRemoteControls();

    setupAppReset();
}

function setupAppReset() {
    const resetBtn = document.getElementById("reset-app-btn");
    if (!resetBtn) return;

    resetBtn.addEventListener("click", async () => {
        // Confirmation Étape 1/2
        const firstConfirm = await showModalConfirm(
            "Réinitialisation de l'application (Étape 1/2)",
            "Attention : Cette opération va réinitialiser l'ensemble des paramètres aux valeurs d'usine.\n\nToutes les persistances locales (recherches, filtres, sélections de reconstitution, brouillons d'édition) et le cache d'aperçus seront purgés.\n\nSouhaitez-vous continuer vers la confirmation finale ?",
            "Continuer vers la confirmation finale",
            true
        );
        if (!firstConfirm) return;

        // Petite pause pour laisser la transition de fermeture de la première modale s'achever
        await new Promise(r => setTimeout(r, 220));

        // Confirmation Étape 2/2 (Ultime confirmation)
        const finalConfirm = await showModalConfirm(
            "CONFIRMATION FINALE (Étape 2/2)",
            "ACTION DÉFINITIVE ET IRRÉVERSIBLE !\n\nÊtes-vous absolument certain(e) de vouloir tout réinitialiser ? Toutes vos préférences et données de travail non exportées seront immédiatement effacées.\n\nConfirmez-vous la réinitialisation totale ?",
            "RÉINITIALISER TOUT",
            true
        );
        if (!finalConfirm) return;

        try {
            resetBtn.disabled = true;
            const res = await fetch("/api/app/reset", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ confirm: true })
            });
            const data = await res.json();
            if (data.success) {
                // Effacement complet de toute persistance locale dans le navigateur
                try {
                    localStorage.clear();
                } catch (e) {}

                await showModalAlert(
                    "Application réinitialisée",
                    "Tous les réglages d'usine ont été restaurés et les données locales ont été effacées.\nL'application va maintenant redémarrer.",
                    "success"
                );
                window.location.reload();
            } else {
                await showModalAlert("Erreur de réinitialisation", data.message || "Une erreur est survenue.", "danger");
                resetBtn.disabled = false;
            }
        } catch (err) {
            await showModalAlert("Erreur", `Impossible de réinitialiser l'application : ${err.message}`, "danger");
            resetBtn.disabled = false;
        }
    });
}

function updateQuickDestButtons(targetInputId) {
    const input = document.getElementById(targetInputId);
    if (!input || !currentConfig.quick_paths) return;
    const val = input.value.trim().toLowerCase().replace(/[\\/]+$/, "");
    document.querySelectorAll(`.quick-dest-btn[data-target="${targetInputId}"]`).forEach(btn => {
        const destKey = btn.getAttribute("data-dest");
        const path = (currentConfig.quick_paths[destKey] || "").toLowerCase().replace(/[\\/]+$/, "");
        if (path && val === path) {
            btn.classList.add("active");
        } else {
            btn.classList.remove("active");
        }
    });
}

function setupQuickDestButtons() {
    document.querySelectorAll(".quick-dest-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            const targetId = btn.getAttribute("data-target");
            const destType = btn.getAttribute("data-dest");
            const input = document.getElementById(targetId);
            if (!input || !currentConfig.quick_paths) return;
            const destPath = currentConfig.quick_paths[destType];
            if (destPath) {
                input.value = destPath;
                updateQuickDestButtons(targetId);
            }
        });
    });

    ["export-dir-input", "cfg-export-dir", "cfg-video-export-dir", "cfg-video-library-dir"].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener("input", () => updateQuickDestButtons(id));
        }
    });

    // Ambiance Visuelle & Arrière-Plan Statique (v3.2.1)
    const staticBackdropCheckbox = document.getElementById("cfg-static-backdrop-enabled");
    if (staticBackdropCheckbox) {
        staticBackdropCheckbox.addEventListener("change", (e) => {
            try {
                localStorage.setItem("ytm_static_backdrop_enabled", e.target.checked ? "true" : "false");
                if (window.AmbientThemeManager && typeof window.AmbientThemeManager.updateStaticBackdrop === "function") {
                    window.AmbientThemeManager.updateStaticBackdrop();
                }
            } catch (err) {
                console.error("Erreur enregistrement option static_backdrop:", err);
            }
        });
    }

    // Gestion du Moteur yt-dlp (Mise à jour manuelle et automatique)
    const btnUpdateYtDlp = document.getElementById("btn-update-yt-dlp");
    const autoUpdateYtDlpCheckbox = document.getElementById("cfg-auto-update-yt-dlp");
    const updateResultAlert = document.getElementById("yt-dlp-update-result-alert");

    if (autoUpdateYtDlpCheckbox) {
        autoUpdateYtDlpCheckbox.addEventListener("change", async (e) => {
            try {
                const res = await fetch("/api/config", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ auto_update_yt_dlp: e.target.checked })
                });
                if (res.ok) {
                    _syncSettingsSnapshotFields({ auto_update_yt_dlp: Boolean(e.target.checked) });
                }
            } catch (err) {
                console.error("Erreur enregistrement option auto_update_yt_dlp:", err);
            }
        });
    }

    if (btnUpdateYtDlp) {
        btnUpdateYtDlp.addEventListener("click", async () => {
            const labelEl = document.getElementById("label-update-yt-dlp");
            const iconEl = document.getElementById("icon-update-yt-dlp");
            btnUpdateYtDlp.disabled = true;
            if (labelEl) labelEl.textContent = "Vérification en cours...";
            if (iconEl) iconEl.style.animation = "spin 1s linear infinite";
            if (updateResultAlert) updateResultAlert.style.display = "none";

            try {
                const res = await fetch("/api/tools/yt-dlp/update", { method: "POST" });
                const data = await res.json();

                if (updateResultAlert) {
                    updateResultAlert.style.display = "block";
                    if (data.updated) {
                        updateResultAlert.style.background = "rgba(16, 185, 129, 0.2)";
                        updateResultAlert.style.border = "1px solid #10b981";
                        updateResultAlert.style.color = "#6ee7b7";
                        updateResultAlert.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} <strong>Succès :</strong> yt-dlp a été mis à jour vers <strong>${escapeHtml(data.new_version)}</strong> !`;
                        showToast(`yt-dlp mis à jour : ${data.new_version}`, "success");
                    } else if (data.success && data.is_up_to_date) {
                        updateResultAlert.style.background = "rgba(59, 130, 246, 0.15)";
                        updateResultAlert.style.border = "1px solid #3b82f6";
                        updateResultAlert.style.color = "#93c5fd";
                        updateResultAlert.innerHTML = `✓ <strong>À jour :</strong> yt-dlp est déjà dans sa version la plus récente (<code>${escapeHtml(data.new_version)}</code>).`;
                        showToast(`yt-dlp est déjà à jour (${data.new_version})`, "info");
                    } else if (data.success) {
                        updateResultAlert.style.background = "rgba(59, 130, 246, 0.15)";
                        updateResultAlert.style.border = "1px solid #3b82f6";
                        updateResultAlert.style.color = "#93c5fd";
                        updateResultAlert.innerHTML = `✓ <strong>Vérification terminée :</strong> version actuelle <code>${escapeHtml(data.new_version)}</code>.`;
                    } else {
                        updateResultAlert.style.background = "rgba(239, 68, 68, 0.2)";
                        updateResultAlert.style.border = "1px solid #ef4444";
                        updateResultAlert.style.color = "#fca5a5";
                        updateResultAlert.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("warning", 14) : ""} <strong>Erreur :</strong> ${escapeHtml(data.message || data.output || "Échec de vérification")}`;
                        showToast(`Erreur mise à jour yt-dlp`, "error");
                    }
                }
                await refreshYtDlpStatus();
            } catch (err) {
                console.error("Erreur lors de la mise à jour de yt-dlp:", err);
                if (updateResultAlert) {
                    updateResultAlert.style.display = "block";
                    updateResultAlert.style.background = "rgba(239, 68, 68, 0.2)";
                    updateResultAlert.style.border = "1px solid #ef4444";
                    updateResultAlert.style.color = "#fca5a5";
                    updateResultAlert.textContent = "Erreur de communication avec le serveur lors de la mise à jour.";
                }
            } finally {
                btnUpdateYtDlp.disabled = false;
                if (labelEl) labelEl.textContent = "Vérifier / Mettre à jour yt-dlp";
                if (iconEl) iconEl.style.animation = "";
            }
        });
    }

    // Gestion des cookies de session YouTube (Anti-Bot + Connexion Electron intégrée)
    const btnYtLogin = document.getElementById("btn-cfg-yt-login");
    const btnYtRefresh = document.getElementById("btn-cfg-yt-refresh");
    const btnImportCookies = document.getElementById("btn-cfg-cookies-import");
    const fileInputCookies = document.getElementById("cfg-cookies-file-input");
    const btnOpenCookiesFolder = document.getElementById("btn-cfg-cookies-open-folder");
    const btnRemoveCookies = document.getElementById("btn-cfg-cookies-remove");

    const ytTk = (key, vars, fallback) => {
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key, vars);
            if (val && val !== key) return val;
        }
        let out = fallback || key;
        if (vars && typeof vars === "object") {
            for (const [k, v] of Object.entries(vars)) {
                out = out.replace(new RegExp("\\{" + k + "\\}", "g"), String(v));
            }
        }
        return out;
    };

    const guardYouTubeAuthPartyLock = (onAllowed) => {
        if (!window.isPartyLockActive) return false;
        if (window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
            window.PartyLock.requestUnlock(
                ytTk("ytAuth.partyLockPrompt", null, "Le Mode Soirée est activé : saisissez votre code PIN pour modifier la session YouTube."),
                onAllowed
            );
        }
        return true;
    };

    const uploadNetscapeCookiesContent = async (netscapeContent) => {
        const res = await fetch("/api/cookies/upload", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: netscapeContent })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.detail || "Upload cookies.txt échoué");
        }
        return data;
    };

    const handleYouTubeElectronLogin = async () => {
        if (guardYouTubeAuthPartyLock(() => handleYouTubeElectronLogin())) return { ok: false, blockedByPartyLock: true };
        if (!window.soundstashAuth || typeof window.soundstashAuth.openYouTubeLogin !== "function") {
            return { ok: false, reason: "no_electron_bridge" };
        }
        const setBtnLabel = (btn, text) => {
            if (!btn) return;
            const lbl = btn.querySelector(".yt-auth-btn-label");
            if (lbl) lbl.textContent = text;
            else btn.textContent = text;
        };
        if (btnYtLogin) {
            btnYtLogin.disabled = true;
            setBtnLabel(btnYtLogin, ytTk("ytAuth.btnLoginLoading", null, "Connexion en cours..."));
        }
        if (btnYtRefresh) btnYtRefresh.disabled = true;

        try {
            const authRes = await window.soundstashAuth.openYouTubeLogin();
            if (!authRes) {
                showToast(ytTk("ytAuth.toastLoginError", { error: "Réponse vide" }), "danger");
                return { ok: false };
            }
            if (authRes.reason === "already_open") {
                showToast(ytTk("ytAuth.toastLoginAlreadyOpen"), "info");
                return authRes;
            }
            if (authRes.reason === "no_supported_browser") {
                showToast(ytTk("ytAuth.toastNoBrowser"), "warning", 6000);
                return authRes;
            }
            if (authRes.cancelled) {
                showToast(ytTk("ytAuth.toastLoginCancelled"), "info");
                return authRes;
            }
            if (authRes.ok && authRes.authenticated && authRes.netscapeContent) {
                await uploadNetscapeCookiesContent(authRes.netscapeContent);
                await verifyCookiesSession(false, false);
                showToast(ytTk("ytAuth.toastLoginSuccess", { count: authRes.cookieCount || 0 }), "success");
                return authRes;
            }
            if (authRes.ok && !authRes.authenticated) {
                showToast(ytTk("ytAuth.toastLoginNotAuth"), "warning");
                return authRes;
            }
            showToast(ytTk("ytAuth.toastLoginError", { error: authRes.reason || "Erreur inconnue" }), "danger");
            return authRes;
        } catch (err) {
            showToast(ytTk("ytAuth.toastLoginError", { error: err.message || String(err) }), "danger");
            return { ok: false, error: err.message };
        } finally {
            if (btnYtLogin) {
                btnYtLogin.disabled = false;
                setBtnLabel(btnYtLogin, ytTk("ytAuth.btnLogin", null, "Se connecter à YouTube"));
            }
            if (btnYtRefresh) btnYtRefresh.disabled = false;
        }
    };
    window.handleYouTubeElectronLogin = handleYouTubeElectronLogin;

    const handleYouTubeElectronRefresh = async () => {
        if (guardYouTubeAuthPartyLock(() => handleYouTubeElectronRefresh())) return { ok: false, blockedByPartyLock: true };
        if (!window.soundstashAuth || typeof window.soundstashAuth.refreshYouTubeCookies !== "function") {
            return { ok: false, reason: "no_electron_bridge" };
        }
        const setRefreshLabel = (btn, text) => {
            if (!btn) return;
            const lbl = btn.querySelector(".yt-auth-btn-label");
            if (lbl) lbl.textContent = text;
            else btn.textContent = text;
        };
        if (btnYtRefresh) {
            btnYtRefresh.disabled = true;
            setRefreshLabel(btnYtRefresh, ytTk("ytAuth.btnRefreshLoading", null, "Rafraîchissement..."));
        }
        if (btnYtLogin) btnYtLogin.disabled = true;

        try {
            const refRes = await window.soundstashAuth.refreshYouTubeCookies();
            if (refRes && refRes.ok && refRes.authenticated && refRes.netscapeContent) {
                await uploadNetscapeCookiesContent(refRes.netscapeContent);
                await verifyCookiesSession(false, false);
                showToast(ytTk("ytAuth.toastRefreshSuccess", { count: refRes.cookieCount || 0 }), "success");
                return refRes;
            }
            if (refRes && refRes.reason === "no_supported_browser") {
                showToast(ytTk("ytAuth.toastNoBrowser"), "warning", 6000);
                return refRes;
            }
            if (refRes && (refRes.reason === "not_logged_in" || refRes.reason === "session_expired")) {
                showToast(ytTk("ytAuth.toastRefreshExpired"), "warning", 5000);
                return refRes;
            }
            showToast(
                ytTk("ytAuth.toastRefreshError", { error: (refRes && (refRes.error || refRes.reason)) || "Erreur inconnue" }),
                "danger"
            );
            return refRes;
        } catch (err) {
            showToast(ytTk("ytAuth.toastRefreshError", { error: err.message || String(err) }), "danger");
            return { ok: false, error: err.message };
        } finally {
            if (btnYtRefresh) {
                btnYtRefresh.disabled = false;
                setRefreshLabel(btnYtRefresh, ytTk("ytAuth.btnRefresh", null, "Rafraîchir la session"));
            }
            if (btnYtLogin) btnYtLogin.disabled = false;
        }
    };
    window.handleYouTubeElectronRefresh = handleYouTubeElectronRefresh;

    // Rafraîchissement automatique single-flight déclenché sur expiration pendant un téléchargement yt-dlp
    const AUTO_REFRESH_COOLDOWN_MS = 120000;
    let _autoRefreshPromise = null;
    let _autoRefreshLastFailedAt = 0;

    const notifyBackendCookieRefreshResult = async (refreshed, reason = "") => {
        try {
            await fetch("/api/cookies/refresh-result", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ refreshed: Boolean(refreshed), reason: String(reason || "") })
            });
        } catch (err) {
            console.warn("[Cookies Auto-Refresh] Erreur notification backend:", err);
        }
    };

    const triggerAutoRefreshYouTubeCookies = (detail = {}) => {
        const isStartup = Boolean(detail && detail.source === "startup");
        const authBridge = (detail && Object.prototype.hasOwnProperty.call(detail, "_authBridge"))
            ? detail._authBridge
            : window.soundstashAuth;

        // Hors Electron (mode navigateur) : ne rien tenter, réveiller immédiatement le backend pour garder le comportement historique
        if (!authBridge || typeof authBridge.refreshYouTubeCookies !== "function") {
            if (!isStartup) {
                notifyBackendCookieRefreshResult(false, "no_electron_bridge");
            }
            return Promise.resolve({ ok: false, refreshed: false, reason: "no_electron_bridge" });
        }

        // Single-flight mutex : plusieurs signaux simultanés (démarrage + téléchargement) partagent la même promesse (1 seule instance Chrome)
        if (_autoRefreshPromise) {
            return _autoRefreshPromise;
        }

        // Cooldown global anti-boucle (2 minutes après un échec récent)
        const now = Date.now();
        if (_autoRefreshLastFailedAt > 0 && (now - _autoRefreshLastFailedAt) < AUTO_REFRESH_COOLDOWN_MS) {
            if (!isStartup) {
                notifyBackendCookieRefreshResult(false, "cooldown");
            }
            return Promise.resolve({ ok: false, refreshed: false, reason: "cooldown" });
        }

        _autoRefreshPromise = (async () => {
            if (!isStartup && typeof showToast === "function") {
                showToast(
                    ytTk("ytAuth.toastAutoRefreshStart", null, "Session YouTube expirée : renouvellement automatique en cours..."),
                    "info",
                    3500
                );
            }

            try {
                const refRes = await authBridge.refreshYouTubeCookies();
                if (refRes && refRes.ok && refRes.authenticated && refRes.netscapeContent) {
                    const uploadData = await uploadNetscapeCookiesContent(refRes.netscapeContent);
                    await verifyCookiesSession(false, false, true);

                    const verifiedStatus =
                        (window.youtubeSessionState && window.youtubeSessionState.status) ||
                        (uploadData && uploadData.verification && uploadData.verification.status);

                    if (verifiedStatus === "valid" || verifiedStatus === "unknown") {
                        _autoRefreshLastFailedAt = 0;
                        await notifyBackendCookieRefreshResult(true, "ok");
                        if (typeof showToast === "function") {
                            if (isStartup) {
                                showToast(
                                    ytTk("ytAuth.toastStartupAutoRefreshSuccess", null, "✓ Session YouTube renouvelée automatiquement"),
                                    "success",
                                    3000
                                );
                            } else {
                                showToast(
                                    ytTk("ytAuth.toastAutoRefreshSuccess", null, "✓ Session YouTube renouvelée automatiquement. Reprise du téléchargement..."),
                                    "success",
                                    3500
                                );
                            }
                        }
                        return { ok: true, refreshed: true, cookieCount: refRes.cookieCount || 0 };
                    }

                    // Les cookies récupérés restent rejetés par YouTube
                    _autoRefreshLastFailedAt = Date.now();
                    localStorage.setItem("soundstash_yt_session_status", "expired");
                    updateSessionBadgesUI("expired");
                    await notifyBackendCookieRefreshResult(false, "still_expired");
                    if (typeof showToast === "function") {
                        showToast(
                            ytTk("ytAuth.toastAutoRefreshFailed", null, "Renouvellement automatique impossible : cliquez sur « Se connecter à YouTube » dans Paramètres → Système."),
                            "warning",
                            6000
                        );
                    }
                    return { ok: false, refreshed: false, reason: "still_expired" };
                }

                // Échec côté Electron (not_logged_in, no_supported_browser, timeout, etc.)
                _autoRefreshLastFailedAt = Date.now();
                localStorage.setItem("soundstash_yt_session_status", "expired");
                updateSessionBadgesUI("expired");
                const failReason = (refRes && refRes.reason) || "refresh_failed";
                await notifyBackendCookieRefreshResult(false, failReason);
                if (typeof showToast === "function") {
                    showToast(
                        ytTk("ytAuth.toastAutoRefreshFailed", null, "Renouvellement automatique impossible : cliquez sur « Se connecter à YouTube » dans Paramètres → Système."),
                        "warning",
                        6000
                    );
                }
                return { ok: false, refreshed: false, reason: failReason };
            } catch (err) {
                _autoRefreshLastFailedAt = Date.now();
                localStorage.setItem("soundstash_yt_session_status", "expired");
                updateSessionBadgesUI("expired");
                await notifyBackendCookieRefreshResult(false, (err && err.message) || "refresh_error");
                if (typeof showToast === "function") {
                    showToast(
                        ytTk("ytAuth.toastAutoRefreshFailed", null, "Renouvellement automatique impossible : cliquez sur « Se connecter à YouTube » dans Paramètres → Système."),
                        "warning",
                        6000
                    );
                }
                return { ok: false, refreshed: false, reason: (err && err.message) || "refresh_error" };
            } finally {
                _autoRefreshPromise = null;
            }
        })();

        return _autoRefreshPromise;
    };
    window.triggerAutoRefreshYouTubeCookies = triggerAutoRefreshYouTubeCookies;
    window._resetAutoRefreshYouTubeCookiesState = () => {
        _autoRefreshPromise = null;
        _autoRefreshLastFailedAt = 0;
    };

    if (btnYtLogin && !btnYtLogin._hasClickListener) {
        btnYtLogin._hasClickListener = true;
        btnYtLogin.addEventListener("click", () => handleYouTubeElectronLogin());
    }
    if (btnYtRefresh && !btnYtRefresh._hasClickListener) {
        btnYtRefresh._hasClickListener = true;
        btnYtRefresh.addEventListener("click", () => handleYouTubeElectronRefresh());
    }

    syncElectronYouTubeAuthVisibility(false);

    if (btnImportCookies && fileInputCookies) {
        btnImportCookies.addEventListener("click", () => {
            if (guardYouTubeAuthPartyLock(() => {
                fileInputCookies.value = "";
                fileInputCookies.click();
            })) return;
            fileInputCookies.value = "";
            fileInputCookies.click();
        });

        fileInputCookies.addEventListener("change", async () => {
            const file = fileInputCookies.files && fileInputCookies.files[0];
            if (!file) return;

            const restoreImportBtn = () => {
                btnImportCookies.disabled = false;
                const ic = (typeof window.getUiIconSvg === "function" && window.getUiIconSvg("import", 14)) || "";
                btnImportCookies.innerHTML = `<span class="ui-icon">${ic}</span><span>Importer cookies.txt</span>`;
            };

            btnImportCookies.disabled = true;
            btnImportCookies.textContent = "Importation...";

            try {
                const reader = new FileReader();
                reader.onload = async (e) => {
                    const text = e.target.result;
                    if (!text || !text.trim()) {
                        showToast("Le fichier sélectionné est vide.", "warning");
                        restoreImportBtn();
                        return;
                    }

                    try {
                        const res = await fetch("/api/cookies/upload", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ content: text })
                        });
                        const data = await res.json();
                        if (res.ok && data.success) {
                            showToast("✓ Session YouTube importée avec succès !", "success");
                            await verifyCookiesSession(true, true);
                        } else {
                            showModalAlert("Erreur d'importation", data.detail || "Fichier cookies invalide.", "danger");
                        }
                    } catch (err) {
                        showModalAlert("Erreur réseau", "Impossible d'envoyer le fichier : " + err.message, "danger");
                    } finally {
                        restoreImportBtn();
                    }
                };
                reader.readAsText(file);
            } catch (err) {
                restoreImportBtn();
                showToast("Erreur lecture fichier : " + err.message, "danger");
            }
        });
    }

    if (btnOpenCookiesFolder) {
        btnOpenCookiesFolder.addEventListener("click", async () => {
            await fetch("/api/cookies/open-folder", { method: "POST" });
        });
    }

    const btnTestCookies = document.getElementById("btn-cfg-cookies-test");
    if (btnTestCookies && !btnTestCookies._hasClickListener) {
        btnTestCookies._hasClickListener = true;
        btnTestCookies.addEventListener("click", async () => {
            if (typeof window.verifyCookiesSession === "function") {
                await window.verifyCookiesSession(true, false);
            }
        });
    }

    if (btnRemoveCookies) {
        const executeRemoveCookies = async () => {
            if (guardYouTubeAuthPartyLock(() => executeRemoveCookies())) return;
            const confirmed = await showModalConfirm(
                ytTk("ytAuth.confirmDeleteTitle", null, "Supprimer la session YouTube ?"),
                ytTk("ytAuth.confirmDeleteMsg", null, "Souhaitez-vous supprimer le fichier cookies.txt, vider la session YouTube intégrée et repasser en mode anonyme standard ?"),
                ytTk("ytAuth.confirmDeleteBtn", null, "Supprimer la session"),
                true
            );
            if (!confirmed) return;

            try {
                const res = await fetch("/api/cookies", { method: "DELETE" });
                if (window.soundstashAuth && typeof window.soundstashAuth.clearYouTubeSession === "function") {
                    try {
                        await window.soundstashAuth.clearYouTubeSession();
                    } catch (clearErr) {
                        console.warn("[YouTubeAuth] Erreur nettoyage session Electron:", clearErr);
                    }
                }
                if (res.ok) {
                    showToast(ytTk("ytAuth.toastDeleted", null, "Session YouTube supprimée et déconnectée. Mode anonyme réactivé."), "info");
                    await refreshCookiesStatus();
                }
            } catch (err) {
                showToast("Erreur lors de la suppression des cookies.", "danger");
            }
        };
        btnRemoveCookies.addEventListener("click", () => executeRemoveCookies());
    }
}

async function refreshYtDlpStatus() {
    const versionEl = document.getElementById("yt-dlp-installed-version");
    const lastCheckEl = document.getElementById("yt-dlp-last-check-text");
    if (!versionEl) return;
    try {
        const res = await fetch("/api/tools/yt-dlp/status");
        if (!res.ok) return;
        const data = await res.json();
        versionEl.textContent = data.version || "Inconnue";
        if (lastCheckEl) {
            lastCheckEl.textContent = `${data.last_check_date} (${data.last_check_status || "Prêt"})`;
        }
    } catch (e) {
        console.warn("Impossible de récupérer le statut de yt-dlp:", e);
    }
}

function syncElectronYouTubeAuthVisibility(hasSession = false) {
    const hasBridge = Boolean(window.soundstashAuth && typeof window.soundstashAuth.openYouTubeLogin === "function");
    const btnLogin = document.getElementById("btn-cfg-yt-login");
    const btnRefresh = document.getElementById("btn-cfg-yt-refresh");
    const fallbackNote = document.getElementById("cfg-yt-browser-fallback-note");
    const manualAccordion = document.getElementById("cfg-cookies-manual-accordion");

    if (btnLogin) {
        btnLogin.style.display = hasBridge ? "inline-flex" : "none";
    }
    if (btnRefresh) {
        btnRefresh.style.display = (hasBridge && hasSession) ? "inline-flex" : "none";
    }
    if (fallbackNote) {
        fallbackNote.style.display = hasBridge ? "none" : "block";
    }
    if (manualAccordion && !hasBridge) {
        manualAccordion.open = true;
    }
}
window.syncElectronYouTubeAuthVisibility = syncElectronYouTubeAuthVisibility;

function updateSessionBadgesUI(status, data = {}) {
    window.youtubeSessionState = {
        status: status,
        checkedAt: Date.now(),
        data: data
    };

    const badge = document.getElementById("cfg-cookies-status-badge");
    const details = document.getElementById("cfg-cookies-status-details");
    const btnRemove = document.getElementById("btn-cfg-cookies-remove");
    const btnTest = document.getElementById("btn-cfg-cookies-test");
    const searchBadge = document.getElementById("search-session-status-badge");

    // Raccourci pour ouvrir directement le sous-onglet Système / Session depuis la recherche
    if (searchBadge && !searchBadge._hasClickListener) {
        searchBadge._hasClickListener = true;
        searchBadge.addEventListener("click", () => {
            if (typeof openSettingsModal === "function") {
                openSettingsModal("subtab-downloads");
            }
        });
    }

    if (status === "checking") {
        if (badge) {
            badge.className = "badge badge-idle";
            badge.style.background = "rgba(245, 158, 11, 0.15)";
            badge.style.color = "#f59e0b";
            badge.style.borderColor = "rgba(245, 158, 11, 0.4)";
            badge.textContent = "Vérification session...";
            badge.title = "Vérification en direct de la validité de la session auprès des serveurs YouTube...";
        }
        if (details) {
            details.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("clock", 14) : ""} Vérification de la session auprès des serveurs YouTube en cours...`;
        }
        if (searchBadge) {
            searchBadge.className = "badge badge-idle";
            searchBadge.style.background = "rgba(245, 158, 11, 0.15)";
            searchBadge.style.color = "#f59e0b";
            searchBadge.style.borderColor = "rgba(245, 158, 11, 0.4)";
            searchBadge.innerHTML = `
                <span class="session-dot" style="width: 8px; height: 8px; border-radius: 50%; background: #f59e0b; display: inline-block; box-shadow: 0 0 6px #f59e0b;"></span>
                <span class="session-text" style="font-weight: 600;">Vérification session...</span>
            `;
            searchBadge.title = "Test de votre session YouTube en cours auprès des serveurs Google...";
        }
        if (btnRemove) btnRemove.style.display = "inline-flex";
        if (btnTest) btnTest.style.display = "inline-flex";
        syncElectronYouTubeAuthVisibility(true);
    } else if (status === "valid") {
        if (badge) {
            badge.className = "badge badge-success";
            badge.style.background = "";
            badge.style.color = "";
            badge.style.borderColor = "";
            badge.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} Session YouTube active & connectée`;
            badge.title = `Fichier : ${data.path || "cookies.txt"}`;
        }
        if (details) {
            const modText = data.modified_at ? ` (importé le ${data.modified_at})` : "";
            const checkedText = (data.verification && data.verification.checked_at)
                ? ` • Vérifié en direct le ${data.verification.checked_at}`
                : "";
            details.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} Fichier <code>cookies.txt</code> actif (${data.formatted_size || ""})${modText}${checkedText}. Vos identifiants Google/YouTube sont acceptés en direct par YouTube. Vos téléchargements sont signés et protégés.`;
        }
        if (searchBadge) {
            searchBadge.className = "badge badge-success";
            searchBadge.style.background = "rgba(46, 204, 113, 0.15)";
            searchBadge.style.color = "#2ecc71";
            searchBadge.style.borderColor = "rgba(46, 204, 113, 0.4)";
            searchBadge.innerHTML = `
                <span class="session-dot" style="width: 8px; height: 8px; border-radius: 50%; background: #2ecc71; display: inline-block; box-shadow: 0 0 6px #2ecc71;"></span>
                <span class="session-text" style="font-weight: 600;">Session YouTube Active</span>
            `;
            searchBadge.title = `Session connectée vérifiée avec succès auprès de YouTube (${data.formatted_size || ""}). Cliquez pour gérer vos paramètres.`;
        }
        if (btnRemove) btnRemove.style.display = "inline-flex";
        if (btnTest) btnTest.style.display = "inline-flex";
        syncElectronYouTubeAuthVisibility(true);
    } else if (status === "expired") {
        if (badge) {
            badge.className = "badge badge-warning";
            badge.style.background = "rgba(245, 158, 11, 0.20)";
            badge.style.color = "#f59e0b";
            badge.style.borderColor = "rgba(245, 158, 11, 0.5)";
            badge.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("warning", 14) : ""} Session expirée (À renouveler)`;
            badge.title = "La session a été révoquée par Google ou a expiré.";
        }
        if (details) {
            const checkedText = (data.verification && data.verification.checked_at)
                ? ` (testé en direct le ${data.verification.checked_at})`
                : "";
            details.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("warning", 14) : ""} <strong style="color: #f59e0b;">Session expirée ou révoquée par Google</strong>${checkedText} : vos cookies ne sont plus acceptés par YouTube (suite à un changement de mot de passe ou à expiration). Vos téléchargements risquent d'échouer. Veuillez réimporter un nouveau fichier <code>cookies.txt</code> ci-dessus.`;
        }
        if (searchBadge) {
            searchBadge.className = "badge badge-warning";
            searchBadge.style.background = "rgba(245, 158, 11, 0.20)";
            searchBadge.style.color = "#f59e0b";
            searchBadge.style.borderColor = "rgba(245, 158, 11, 0.5)";
            searchBadge.innerHTML = `
                <span class="session-dot" style="width: 8px; height: 8px; border-radius: 50%; background: #f59e0b; display: inline-block; box-shadow: 0 0 8px #f59e0b;"></span>
                <span class="session-text" style="font-weight: 700;">Session expirée</span>
            `;
            searchBadge.title = `Session YouTube expirée ou mot de passe changé ! Cliquez pour importer votre nouveau cookies.txt dans les Paramètres.`;
        }
        if (btnRemove) btnRemove.style.display = "inline-flex";
        if (btnTest) btnTest.style.display = "inline-flex";
        syncElectronYouTubeAuthVisibility(true);
    } else if (status === "unknown" || status === "offline" || status === "error") {
        const neutralTk = (key, fallback) => {
            if (window.I18n && typeof window.I18n.tk === "function") {
                const v = window.I18n.tk(key);
                if (v && v !== key) return v;
            }
            return fallback;
        };
        window.youtubeSessionState.status = "unknown";
        if (badge) {
            badge.className = "badge badge-idle";
            badge.style.background = "";
            badge.style.color = "";
            badge.style.borderColor = "";
            badge.textContent = neutralTk("ytAuth.statusNeutralBadge", "Session YouTube (non vérifiée)");
            badge.title = neutralTk("ytAuth.statusNeutralDetails", "Vérification impossible hors-ligne ou erreur réseau.");
        }
        if (details) {
            details.textContent = neutralTk("ytAuth.statusNeutralDetails", "Fichier cookies.txt présent mais vérification impossible hors-ligne ou suite à une erreur réseau. La session n'est pas marquée expirée.");
        }
        if (searchBadge) {
            searchBadge.className = "badge badge-idle";
            searchBadge.style.background = "var(--surface-2, rgba(255, 255, 255, 0.04))";
            searchBadge.style.color = "var(--text-muted, #888)";
            searchBadge.style.borderColor = "var(--border-subtle, #333)";
            searchBadge.innerHTML = `
                <span class="session-dot" style="width: 8px; height: 8px; border-radius: 50%; background: #888; display: inline-block;"></span>
                <span class="session-text">${neutralTk("ytAuth.statusNeutralSearchBadge", "Session YouTube : Hors-ligne")}</span>
            `;
            searchBadge.title = neutralTk("ytAuth.statusNeutralDetails", "Vérification impossible hors-ligne ou erreur réseau.");
        }
        if (btnRemove) btnRemove.style.display = "inline-flex";
        if (btnTest) btnTest.style.display = "inline-flex";
        syncElectronYouTubeAuthVisibility(true);
    } else { // "no_cookies", "anonymous"
        if (badge) {
            badge.className = "badge badge-idle";
            badge.style.background = "";
            badge.style.color = "";
            badge.style.borderColor = "";
            badge.textContent = "Mode Anonyme (Aucun cookie)";
            badge.title = "Aucun fichier cookies.txt actif dans le dossier de configuration.";
        }
        if (details) {
            details.textContent = "Aucun fichier de session actif. SoundStash télécharge en visiteur anonyme.";
        }
        if (searchBadge) {
            searchBadge.className = "badge badge-idle";
            searchBadge.style.background = "var(--surface-2, rgba(255, 255, 255, 0.04))";
            searchBadge.style.color = "var(--text-muted, #888)";
            searchBadge.style.borderColor = "var(--border-subtle, #333)";
            searchBadge.innerHTML = `
                <span class="session-dot" style="width: 8px; height: 8px; border-radius: 50%; background: #888; display: inline-block;"></span>
                <span class="session-text">Session YouTube : Inactive</span>
            `;
            searchBadge.title = "Aucune session YouTube connectée. Cliquez pour importer vos cookies et éviter les blocages.";
        }
        if (btnRemove) btnRemove.style.display = "none";
        if (btnTest) btnTest.style.display = "none";
        syncElectronYouTubeAuthVisibility(false);
    }
}
window.updateSessionBadgesUI = updateSessionBadgesUI;

async function refreshCookiesStatus() {
    try {
        const res = await fetch("/api/cookies/status");
        if (!res.ok) return;
        const data = await res.json();

        if (!data.exists) {
            localStorage.removeItem("soundstash_yt_session_status");
            updateSessionBadgesUI("no_cookies", data);
            return;
        }

        const storedStatus = localStorage.getItem("soundstash_yt_session_status");
        if (data.is_expired || data.verified_status === "expired" || storedStatus === "expired") {
            updateSessionBadgesUI("expired", data);
        } else if (data.verified_status === "valid" || storedStatus === "valid") {
            updateSessionBadgesUI("valid", data);
        } else {
            updateSessionBadgesUI("checking", data);
        }
    } catch (e) {
        console.warn("Impossible de vérifier le statut des cookies:", e);
    }
}
window.refreshCookiesStatus = refreshCookiesStatus;

window._hasShownExpiredCookiesModal = false;
window._isShowingExpiredCookiesModal = false;
window._startupCookiesVerifyInFlight = false;
window._startupCookieCheckDone = false;

async function promptExpiredCookiesModal() {
    if (window._isShowingExpiredCookiesModal) return;
    window._isShowingExpiredCookiesModal = true;
    window._hasShownExpiredCookiesModal = true;

    try {
        if (typeof showModalConfirm === "function") {
            const goToSettings = await showModalConfirm(
                "Session YouTube Expirée",
                "Votre session YouTube (cookies.txt) a expiré ou a été révoquée par Google (suite à un changement de mot de passe ou à l'expiration des identifiants).\n\nPour continuer à télécharger sans blocage anti-bot et profiter des flux de qualité maximale, veuillez réimporter un nouveau fichier cookies.txt dans les Paramètres.",
                "Ouvrir les Paramètres",
                false,
                "Ignorer"
            );
            if (goToSettings && typeof openSettingsModal === "function") {
                openSettingsModal("subtab-downloads");
            }
        } else if (typeof showModalAlert === "function") {
            await showModalAlert(
                "Session YouTube Expirée",
                "Google a invalidé ou révoqué cette session. Rendez-vous dans les Paramètres > Système (Cookies) pour importer votre nouveau fichier cookies.txt.",
                "warning"
            );
        }
    } finally {
        window._isShowingExpiredCookiesModal = false;
    }
}
window.promptExpiredCookiesModal = promptExpiredCookiesModal;

async function verifyCookiesSession(isManual = false, showModalOnExpired = false, suppressModal = false) {
    const btnTest = document.getElementById("btn-cfg-cookies-test");
    if (btnTest && isManual) {
        btnTest.disabled = true;
        btnTest.innerHTML = `<span class="spinner" style="display:inline-block;width:12px;height:12px;border:2px solid rgba(255,255,255,0.3);border-top-color:#fff;border-radius:50%;animation:spin 0.8s linear infinite;vertical-align:middle;margin-right:5px;"></span> Test en direct...`;
    }

    let verifiedStatus = "error";
    try {
        const res = await fetch("/api/cookies/verify", { method: "POST" });
        if (!res.ok) throw new Error("Erreur serveur lors de la vérification");
        const data = await res.json();
        verifiedStatus = data.status || "unknown";

        const statusRes = await fetch("/api/cookies/status");
        const statusData = statusRes.ok ? await statusRes.json() : {};

        if (data.status === "valid") {
            window._hasShownExpiredCookiesModal = false;
            localStorage.setItem("soundstash_yt_session_status", "valid");
            updateSessionBadgesUI("valid", statusData);
            if (isManual && typeof showToast === "function") {
                showToast("Session YouTube 100% valide et connectée !", "success");
            }
        } else if (data.status === "expired") {
            if (!suppressModal) {
                localStorage.setItem("soundstash_yt_session_status", "expired");
                updateSessionBadgesUI("expired", statusData);
            }

            // Afficher la modale uniquement si demandé explicitement (ex: import manuel)
            // ou si l'Atelier est actuellement ouvert et que l'alerte n'a pas encore été affichée
            // (jamais avant la tentative de rafraîchissement silencieux au démarrage)
            if (!suppressModal && (showModalOnExpired || (window.isWorkshopDrawerOpen && !isManual && !window._hasShownExpiredCookiesModal))) {
                await promptExpiredCookiesModal();
            } else if (!suppressModal && isManual && typeof showToast === "function") {
                showToast("Votre session YouTube (cookies.txt) a expiré. Pensez à la réimporter dans les Paramètres.", "warning");
            }
        } else if (data.status === "no_cookies" || data.status === "anonymous") {
            window._hasShownExpiredCookiesModal = false;
            localStorage.removeItem("soundstash_yt_session_status");
            updateSessionBadgesUI("no_cookies", statusData);
            if (isManual && typeof showToast === "function") {
                showToast("Mode Anonyme actif (aucun cookie utilisateur connecté).", "info");
            }
        } else {
            if (isManual && typeof showToast === "function") {
                showToast(data.message || "Impossible de vérifier la session auprès de YouTube.", "warning");
            }
        }
    } catch (err) {
        console.warn("[Cookies] Erreur vérification session en direct:", err);
        if (isManual && typeof showToast === "function") {
            showToast("Erreur réseau lors de la vérification : " + err.message, "danger");
        }
    } finally {
        if (btnTest && isManual) {
            btnTest.disabled = false;
            const ic = (typeof window.getUiIconSvg === "function" && window.getUiIconSvg("refresh", 14)) || "";
            btnTest.innerHTML = `<span class="ui-icon">${ic}</span><span>Tester la session</span>`;
        }
    }
    return verifiedStatus;
}
window.verifyCookiesSession = verifyCookiesSession;

async function notifyExpiredCookiesOnWorkshopOpen() {
    if (window._hasShownExpiredCookiesModal || window._isShowingExpiredCookiesModal || window._startupCookiesVerifyInFlight) return;

    const currentStatus = (window.youtubeSessionState && window.youtubeSessionState.status) || localStorage.getItem("soundstash_yt_session_status");
    if (currentStatus === "expired") {
        await promptExpiredCookiesModal();
        return;
    }

    if (!currentStatus || currentStatus === "checking") {
        try {
            const res = await fetch("/api/cookies/status");
            if (!res.ok) return;
            const statusData = await res.json();
            if (!statusData.exists) return;

            if (statusData.is_expired || statusData.verified_status === "expired") {
                updateSessionBadgesUI("expired", statusData);
                if (window.isWorkshopDrawerOpen && !window._hasShownExpiredCookiesModal) {
                    await promptExpiredCookiesModal();
                }
            } else if (!window._startupCookiesVerifyInFlight) {
                await verifyCookiesSession(false, true);
            }
        } catch (err) {
            console.warn("[Cookies Workshop] Erreur vérification session à l'ouverture de l'Atelier:", err);
        }
    }
}
window.notifyExpiredCookiesOnWorkshopOpen = notifyExpiredCookiesOnWorkshopOpen;

async function checkYouTubeSessionOnStartup(options = {}) {
    if (window._startupCookieCheckDone || window._startupCookiesVerifyInFlight) {
        return { skipped: true, reason: window._startupCookieCheckDone ? "already_done" : "in_flight" };
    }
    window._startupCookieCheckDone = true;
    window._startupCookiesVerifyInFlight = true;

    const authBridge = (options && Object.prototype.hasOwnProperty.call(options, "_authBridge"))
        ? options._authBridge
        : window.soundstashAuth;
    const hasElectronAuth = Boolean(authBridge && typeof authBridge.refreshYouTubeCookies === "function");

    try {
        const res = await fetch("/api/cookies/status");
        if (!res.ok) return { ok: false, status: "error", refreshed: false };
        const statusData = await res.json();

        if (!statusData.exists) {
            window._hasShownExpiredCookiesModal = false;
            localStorage.removeItem("soundstash_yt_session_status");
            updateSessionBadgesUI("no_cookies", statusData);
            return { ok: true, status: "no_cookies", refreshed: false };
        }

        // Si le cookie existe :
        // En mode Electron, garder un état d'attente neutre ("checking") jusqu'au résultat de la vérif / auto-refresh
        // afin de ne jamais marquer la session expirée ni alerter avant tentative de rafraîchissement silencieux
        if (!hasElectronAuth && (statusData.is_expired || statusData.verified_status === "expired" || localStorage.getItem("soundstash_yt_session_status") === "expired")) {
            updateSessionBadgesUI("expired", statusData);
        } else {
            updateSessionBadgesUI("checking", statusData);
        }

        // Vérification silencieuse en arrière-plan au démarrage :
        // N'affiche pas la modale ni aucun toast d'alerte expiré avant la tentative d'auto-refresh Electron
        const verifiedStatus = await verifyCookiesSession(false, false, hasElectronAuth);

        if (verifiedStatus === "valid") {
            return { ok: true, status: "valid", refreshed: false };
        }

        // Erreur réseau / hors-ligne sur /api/cookies/verify : ne lance PAS Chrome et laisse le statut neutre (non expiré)
        if (verifiedStatus === "error" || verifiedStatus === "unknown") {
            updateSessionBadgesUI("unknown", statusData);
            return {
                ok: false,
                status: "unknown",
                refreshed: false,
                reason: "network_or_offline"
            };
        }

        // Session expirée en mode Electron : déclenche automatiquement le renouvellement silencieux
        // en partageant le même mutex single-flight (_autoRefreshPromise) que cookie_refresh_request
        if (verifiedStatus === "expired" && hasElectronAuth && typeof window.triggerAutoRefreshYouTubeCookies === "function") {
            const refreshRes = await window.triggerAutoRefreshYouTubeCookies({
                source: "startup",
                _authBridge: authBridge
            });
            return {
                ok: Boolean(refreshRes && refreshRes.ok),
                status: (refreshRes && refreshRes.refreshed) ? "valid" : "expired",
                refreshed: Boolean(refreshRes && refreshRes.refreshed),
                reason: (refreshRes && refreshRes.reason) || undefined
            };
        }

        return {
            ok: false,
            status: verifiedStatus || "unknown",
            refreshed: false,
            reason: hasElectronAuth ? undefined : "no_electron_bridge"
        };
    } catch (err) {
        console.warn("[Cookies Startup] Erreur test session au démarrage:", err);
        return { ok: false, status: "error", refreshed: false, error: (err && err.message) || String(err) };
    } finally {
        window._startupCookiesVerifyInFlight = false;
    }
}
window.checkYouTubeSessionOnStartup = checkYouTubeSessionOnStartup;
window._resetStartupCookieCheckState = () => {
    window._startupCookieCheckDone = false;
    window._startupCookiesVerifyInFlight = false;
};

function updatePortableStorageIndicatorUI(cfgData) {
    const indicator = document.getElementById("cfg-portable-storage-indicator");
    if (!indicator) return;

    const data = cfgData || window.currentConfig || {};
    const isActive = Boolean(data && data.portable_storage_active && data.portable_storage_dir);
    const portableDir = isActive ? String(data.portable_storage_dir) : "";

    if (typeof window.hydrateUiIcons === "function") {
        const iconSpan = indicator.querySelector(".ui-icon");
        if (iconSpan && !iconSpan.querySelector("svg")) {
            window.hydrateUiIcons(indicator);
        }
    }

    const badgeEl = document.getElementById("cfg-portable-storage-badge");
    const descEl = document.getElementById("cfg-portable-storage-desc");
    const tkFn = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;

    if (badgeEl && tkFn) {
        badgeEl.textContent = tkFn("portableStorage.badge");
    }
    if (descEl && tkFn) {
        descEl.textContent = tkFn("portableStorage.description");
    }

    indicator.dataset.portableActive = isActive ? "true" : "false";
    indicator.dataset.portableDir = portableDir;
    indicator.style.display = isActive ? "inline-flex" : "none";
    indicator.title = (isActive && portableDir && tkFn)
        ? tkFn("portableStorage.tooltip", { path: portableDir })
        : portableDir;
}
window.updatePortableStorageIndicatorUI = updatePortableStorageIndicatorUI;

window.addEventListener("soundstash-language-changed", () => {
    updatePortableStorageIndicatorUI(window.currentConfig);
});

async function loadConfiguration() {
    try {
        const res = await fetch("/api/config");
        const data = await res.json();
        currentConfig = data;
        updatePortableStorageIndicatorUI(data);

        // Mise à jour synchrone de la version installée affichée
        if (data.app_version) {
            const installedVerEl = document.getElementById("app-installed-version");
            if (installedVerEl) installedVerEl.textContent = `v${data.app_version}`;
            const modalCurrentVerEl = document.getElementById("app-update-current-ver");
            if (modalCurrentVerEl) modalCurrentVerEl.textContent = `v${data.app_version}`;
            if (window.AppUpdater) window.AppUpdater.currentVersion = data.app_version;
        }

        document.getElementById("cfg-export-dir").value = data.export_dir || "";
        const effectiveVideoDir = data.video_library_dir || data.video_export_dir || "";
        const videoCfgInput = document.getElementById("cfg-video-export-dir");
        if (videoCfgInput) {
            videoCfgInput.value = effectiveVideoDir;
        }
        const libraryCfgInput = document.getElementById("cfg-library-dir");
        if (libraryCfgInput) {
            libraryCfgInput.value = data.library_dir || "";
        }
        const videoLibraryCfgInput = document.getElementById("cfg-video-library-dir");
        if (videoLibraryCfgInput) {
            videoLibraryCfgInput.value = effectiveVideoDir;
        }
        const defaultVideoQualitySelect = document.getElementById("cfg-default-video-quality");
        if (defaultVideoQualitySelect) {
            defaultVideoQualitySelect.value = data.default_video_quality || "1080p";
        }
        const autoSyncVideosCheckbox = document.getElementById("cfg-auto-sync-videos");
        if (autoSyncVideosCheckbox) {
            autoSyncVideosCheckbox.checked = data.auto_sync_videos !== false;
        }

        const smartExportCheckbox = document.getElementById("cfg-smart-export");
        if (smartExportCheckbox) {
            smartExportCheckbox.checked = data.smart_export !== false;
            const policyWrap = document.getElementById("smart-export-policy-wrap");
            if (policyWrap) {
                policyWrap.style.display = smartExportCheckbox.checked ? "flex" : "none";
            }
            if (!smartExportCheckbox._hasListener) {
                smartExportCheckbox._hasListener = true;
                smartExportCheckbox.addEventListener("change", () => {
                    const pw = document.getElementById("smart-export-policy-wrap");
                    if (pw) pw.style.display = smartExportCheckbox.checked ? "flex" : "none";
                });
            }
        }
        const smartConflictSelect = document.getElementById("cfg-smart-conflict-policy");
        if (smartConflictSelect) {
            smartConflictSelect.value = data.smart_export_conflict_policy || "merge";
        }

        document.getElementById("cfg-naming-pattern").value = data.naming_pattern || "{track:02d} {title}";
        document.getElementById("cfg-delete-temp").checked = data.delete_temp_after_export !== false;

        const minToTrayDirectEl = document.getElementById("cfg-minimize-to-tray-direct");
        const isMinToTrayDirect = Boolean(data.minimize_to_tray === true);
        if (minToTrayDirectEl) minToTrayDirectEl.checked = isMinToTrayDirect;
        if (window.electronAPI && typeof window.electronAPI.setTraySettings === "function") {
            window.electronAPI.setTraySettings({
                minimizeToTray: isMinToTrayDirect,
                lang: data.language || "auto"
            }).catch(() => {});
        }
        const minOnMinEl = document.getElementById("cfg-minimize-on-minimize");
        if (minOnMinEl) minOnMinEl.checked = data.minimize_to_tray_on_minimize !== false;
        const startFsEl = document.getElementById("cfg-start-fullscreen");
        if (startFsEl) startFsEl.checked = data.start_in_fullscreen !== false;
        const faderEl = document.getElementById("cfg-audio-crossfade");
        if (faderEl) {
            const isFaderActive = typeof data.audio_fader_enabled === "boolean"
                ? data.audio_fader_enabled
                : (localStorage.getItem("ytm_audio_fader_enabled") !== "false");
            localStorage.setItem("ytm_audio_fader_enabled", String(isFaderActive));
            faderEl.checked = isFaderActive;
            AudioFader.enabled = isFaderActive;
        }
        const gaplessEl = document.getElementById("cfg-audio-gapless");
        if (gaplessEl) {
            const isGaplessActive = typeof data.audio_gapless_enabled === "boolean"
                ? data.audio_gapless_enabled
                : (localStorage.getItem("soundstash_gapless_enabled") !== "false");
            gaplessEl.checked = isGaplessActive;
            if (window.AudioGapless && typeof window.AudioGapless.setEnabled === "function") {
                window.AudioGapless.setEnabled(isGaplessActive);
            }
        }
        const lufsEnabledEl = document.getElementById("cfg-audio-lufs-enabled");
        const lufsTargetEl = document.getElementById("cfg-audio-lufs-target");
        const isLufsActive = typeof data.audio_lufs_enabled === "boolean"
            ? data.audio_lufs_enabled
            : (localStorage.getItem("soundstash_lufs_enabled") === "true");
        const rawTarget = (typeof data.audio_lufs_target === "number" && Number.isFinite(data.audio_lufs_target))
            ? data.audio_lufs_target
            : parseFloat(localStorage.getItem("soundstash_lufs_target") || "-14");
        const effectiveTarget = [-14, -16, -18].includes(rawTarget) ? rawTarget : -14;
        if (lufsEnabledEl) lufsEnabledEl.checked = isLufsActive;
        if (lufsTargetEl) lufsTargetEl.value = String(effectiveTarget);
        if (window.AudioPlayer && typeof window.AudioPlayer.setLufsSettings === "function") {
            window.AudioPlayer.setLufsSettings({ enabled: isLufsActive, targetLufs: effectiveTarget });
        }
        if (typeof refreshLoudnessStatus === "function") {
            refreshLoudnessStatus();
        }
        const remoteEnabledEl = document.getElementById("cfg-remote-enabled");
        const lyricsEnabledEl = document.getElementById("cfg-lyrics-enabled");
        const lyricsAmbientEl = document.getElementById("cfg-lyrics-ambient-enabled");
        const lyricsOnlineEl = document.getElementById("cfg-lyrics-online-enabled");
        const isLyricsOn = data.lyrics_enabled !== false;
        const isLyricsAmbientOn = data.lyrics_ambient_enabled !== false;
        const isLyricsOnlineOn = data.lyrics_online_enabled !== false;
        const effLyricsSize = ["small", "medium", "large"].includes(String(data.lyrics_font_size || "").toLowerCase())
            ? String(data.lyrics_font_size).toLowerCase()
            : "medium";
        if (lyricsEnabledEl) lyricsEnabledEl.checked = isLyricsOn;
        if (lyricsAmbientEl) lyricsAmbientEl.checked = isLyricsAmbientOn;
        if (lyricsOnlineEl) lyricsOnlineEl.checked = isLyricsOnlineOn;
        if (typeof syncLyricsSettingsFontSizeUI === "function") {
            syncLyricsSettingsFontSizeUI(effLyricsSize);
        }
        if (window.LyricsViewer && typeof window.LyricsViewer.applySettings === "function") {
            window.LyricsViewer.applySettings({
                enabled: isLyricsOn,
                ambientEnabled: isLyricsAmbientOn,
                onlineEnabled: isLyricsOnlineOn,
                fontSize: effLyricsSize
            });
        }
        if (typeof refreshLyricsCacheStats === "function") {
            refreshLyricsCacheStats().catch(() => {});
        }
        const remotePortEl = document.getElementById("cfg-remote-port");
        const isRemoteOn = Boolean(data.remote_enabled === true);
        if (remoteEnabledEl) remoteEnabledEl.checked = isRemoteOn;
        if (remotePortEl) remotePortEl.value = String(data.remote_port || 8766);
        if (window.RemoteBridge && typeof window.RemoteBridge.setEnabled === "function") {
            window.RemoteBridge.setEnabled(isRemoteOn);
        }
        if (typeof refreshRemoteLanStatus === "function") {
            refreshRemoteLanStatus();
        } else if (!isRemoteOn) {
            const det = document.getElementById("remote-lan-details");
            if (det) det.style.display = "none";
        }
        if (typeof refreshRemoteFirewallStatus === "function") {
            refreshRemoteFirewallStatus().catch(() => {});
        }
        if (window.LocalMixManager && typeof window.LocalMixManager.syncFromConfig === "function") {
            window.LocalMixManager.syncFromConfig(data);
        }
        const staticBackdropEl = document.getElementById("cfg-static-backdrop-enabled");
        if (staticBackdropEl) {
            staticBackdropEl.checked = localStorage.getItem("ytm_static_backdrop_enabled") !== "false";
        }

        // Pré-remplir les champs cooldown
        const cooldownAlbumInput = document.getElementById("cfg-cooldown-album");
        if (cooldownAlbumInput) cooldownAlbumInput.value = data.cooldown_album ?? 30;
        const cooldownSingleInput = document.getElementById("cfg-cooldown-single");
        if (cooldownSingleInput) cooldownSingleInput.value = data.cooldown_single ?? 10;

        // Pré-remplir la qualité audio max en session signée
        const maxAudioSignedEl = document.getElementById("cfg-max-audio-quality-signed");
        if (maxAudioSignedEl) {
            maxAudioSignedEl.checked = data.max_audio_quality_when_signed !== false;
        }

        // Langue de l'interface (v6.0.0)
        const cfgLanguageEl = document.getElementById("cfg-language");
        const prefLang = data.language || localStorage.getItem("soundstash_language") || "auto";
        if (cfgLanguageEl) {
            cfgLanguageEl.value = ["auto", "fr", "en"].includes(prefLang) ? prefLang : "auto";
        }
        if (window.I18n && typeof window.I18n.syncFromConfig === "function") {
            window.I18n.syncFromConfig(prefLang);
        }

        // Charger l'état actuel de la bibliothèque indexée
        try {
            const libRes = await fetch("/api/library/info");
            const libData = await libRes.json();
            const statusEl = document.getElementById("library-status-text");
            if (statusEl && libData.albums_count > 0) {
                statusEl.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} <strong>${libData.albums_count}</strong> album(s) et <strong>${libData.artists_count}</strong> artiste(s) actuellement indexés.`;
            }
        } catch (e) {}

        // Charger l'état actuel de la bibliothèque vidéo
        try {
            const vidRes = await fetch("/api/videos/catalog");
            const vidData = await vidRes.json();
            const vidStatusEl = document.getElementById("video-library-status-text");
            if (vidStatusEl && vidData.videos && vidData.videos.length > 0) {
                vidStatusEl.innerHTML = `${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 14) : ""} <strong>${vidData.total_videos}</strong> clip(s) vidéo et <strong>${vidData.total_artists || 0}</strong> artiste(s) actuellement indexés dans le Hub.`;
            }
        } catch (e) {}

        updateQuickDestButtons("cfg-export-dir");
        if (videoCfgInput) updateQuickDestButtons("cfg-video-export-dir");
        if (videoLibraryCfgInput) updateQuickDestButtons("cfg-video-library-dir");
        updateQuickDestButtons("export-dir-input");
        updateSmartExportUIState();

        // Mise à jour de l'affichage du dossier temporaire avec %APPDATA% si applicable
        const tempDirEl = document.getElementById("temp-dir-display");
        if (tempDirEl && data.temp_download_dir) {
            let displayPath = data.temp_download_dir;
            const appDataMatch = displayPath.match(/^[A-Za-z]:\\Users\\[^\\]+\\AppData\\Roaming/i);
            if (appDataMatch) {
                displayPath = displayPath.replace(appDataMatch[0], "%APPDATA%");
            }
            tempDirEl.textContent = displayPath;
            tempDirEl.title = `Dossier temporaire : ${data.temp_download_dir} (cliquer pour ouvrir)`;
            tempDirEl.onclick = async () => {
                await fetch("/api/album/open-folder", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: data.temp_download_dir })
                });
            };
        }

        const toolsList = document.getElementById("tools-list");
        toolsList.innerHTML = "";

        const toolEntries = [
            { name: "yt-dlp", path: data.tools.yt_dlp },
            { name: "ffmpeg", path: data.tools.ffmpeg },
            { name: "kid3-cli", path: data.tools.kid3_cli }
        ];

        toolEntries.forEach(t => {
            const safeName = typeof escapeHtml === "function" ? escapeHtml(t.name || "") : String(t.name || "");
            const safePath = typeof escapeHtml === "function" ? escapeHtml(t.path || "") : String(t.path || "");
            const safeDisplay = typeof escapeHtml === "function" ? escapeHtml(t.path || "Non trouvé") : String(t.path || "Non trouvé");
            const div = document.createElement("div");
            div.className = "tool-item";
            div.innerHTML = `
                <span class="tool-name">${safeName}</span>
                <span class="tool-path" title="${safePath}">${safeDisplay}</span>
            `;
            toolsList.appendChild(div);
        });

        const autoUpdateCheckbox = document.getElementById("cfg-auto-update-yt-dlp");
        if (autoUpdateCheckbox) {
            autoUpdateCheckbox.checked = data.auto_update_yt_dlp !== false;
        }
        const autoCheckAppUpdatesCheckbox = document.getElementById("cfg-auto-check-app-updates");
        if (autoCheckAppUpdatesCheckbox) {
            autoCheckAppUpdatesCheckbox.checked = data.auto_check_app_updates !== false;
        }
        captureSettingsSnapshot();
        refreshYtDlpStatus();
        refreshCookiesStatus();
        if (typeof window.onStartupConfigLoadedForGuides === "function") {
            window.onStartupConfigLoadedForGuides(data);
        }
    } catch (err) {
        console.error("Erreur chargement configuration:", err);
    }
}

// ===================================================
// Journal d'Activité & Fichiers de Logs (Paramètres)
// ===================================================
const logSizeBadge = document.getElementById("log-file-size-badge");
const logPathHint = document.getElementById("log-file-path-hint");
const btnOpenLogsFolder = document.getElementById("btn-open-logs-folder");
const btnClearLogs = document.getElementById("btn-clear-logs");

async function refreshLogsInfo() {
    if (!logSizeBadge) return;
    try {
        const res = await fetch("/api/logs/info");
        const data = await res.json();
        const bytes = data.total_bytes || 0;
        let formatted = "0 Ko";
        if (bytes > 1024 * 1024) {
            formatted = `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
        } else if (bytes > 0) {
            formatted = `${(bytes / 1024).toFixed(1)} Ko`;
        }
        logSizeBadge.textContent = `${formatted} (${data.file_count || 1} fichier${(data.file_count || 1) > 1 ? "s" : ""})`;
        if (logPathHint && data.log_file) {
            logPathHint.textContent = data.log_file;
        }
    } catch (e) {
        console.error("Erreur lecture logs info:", e);
    }
}

if (btnOpenLogsFolder) {
    btnOpenLogsFolder.addEventListener("click", async () => {
        try {
            await fetch("/api/logs/open-folder", { method: "POST" });
        } catch (e) {
            showToast("Impossible d'ouvrir le dossier des logs.", "danger");
        }
    });
}

if (btnClearLogs) {
    btnClearLogs.addEventListener("click", async () => {
        const confirmed = await showModalConfirm(
            "Vider les journaux de logs",
            "Êtes-vous sûr de vouloir vider le fichier de logs d'activité ? Les données d'historique technique récentes seront effacées.",
            "Vider les logs",
            true
        );
        if (confirmed) {
            try {
                const res = await fetch("/api/logs/clear", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ confirm: true })
            });
                const data = await res.json();
                await refreshLogsInfo();
                showToast("Le journal des logs a été vidé avec succès.", "success");
            } catch (e) {
                showToast(`Erreur lors du vidage des logs : ${e.message}`, "danger");
            }
        }
    });
}

// ═══════════════════════════════════════════════════════════════════════
// Gap Finder (Complétion de Discographie) & Curation de Collection
// ═══════════════════════════════════════════════════════════════════════

let currentGapMissingAlbums = [];

async function sendDirectDownload(url, title, itemType = "album") {
    const res = await fetch("/api/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            url: url,
            title: title,
            format: currentConfig.default_format || "m4a",
            quality: currentConfig.default_quality || "auto",
            auto_retag: true,
            naming_pattern: currentConfig.naming_pattern || "{track:02d} {title}",
            clean_titles: true,
            is_playlist: (itemType === "playlist"),
            custom_album: title
        })
    });
    return await res.json();
}

async function openGapFinderModal(artistName, browseId = null) {
    const modal = document.getElementById("gap-modal-backdrop");
    const loading = document.getElementById("gap-modal-loading");
    const statsBar = document.getElementById("gap-stats-bar");
    const statsText = document.getElementById("gap-stats-text");
    const grid = document.getElementById("gap-albums-grid");
    const titleEl = document.getElementById("gap-modal-artist-title");
    const subtitleEl = document.getElementById("gap-modal-artist-subtitle");
    const dlAllBtn = document.getElementById("gap-download-all-btn");

    if (!modal) return;
    titleEl.textContent = `Discographie & Albums Manquants : ${artistName}`;
    subtitleEl.textContent = "Interrogation de la discographie certifiée en ligne...";
    modal.style.display = "flex";
    loading.style.display = "flex";
    statsBar.style.display = "none";
    grid.innerHTML = "";
    currentGapMissingAlbums = [];

    try {
        const queryParams = new URLSearchParams({
            artist_name: artistName,
            ...(browseId ? { browse_id: browseId } : {})
        });
        const res = await fetch(`/api/library/artist/missing-albums?${queryParams.toString()}`);
        const data = await res.json();

        loading.style.display = "none";

        if (data.error && (!data.missing_albums || data.missing_albums.length === 0)) {
            subtitleEl.textContent = `Erreur : ${data.error}`;
            return;
        }

        subtitleEl.textContent = `Comparaison avec votre collection locale (${data.total_official} sorties officielles certifiées)`;
        statsBar.style.display = "flex";
        statsText.textContent = `Vous possédez ${data.owned_count} albums / singles sur ${data.total_official}. Manquants : ${data.missing_count}`;

        currentGapMissingAlbums = data.missing_albums || [];

        if (currentGapMissingAlbums.length === 0) {
            dlAllBtn.style.display = "none";
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 40px; background: var(--bg-surface-elevated); border-radius: 12px; border: 1px solid var(--border-color);">
                    <div class="ui-icon" style="margin-bottom: 8px; color: var(--accent);">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("sparkles", 34) : ""}</div>
                    <h4 style="margin: 0 0 6px 0; color: #10b981;">Discographie complète !</h4>
                    <p class="text-muted" style="margin: 0; font-size: 0.88rem;">Tous les albums et singles officiels répertoriés de <strong>${escapeHtml(artistName)}</strong> sont déjà présents dans votre collection ou en cours de traitement.</p>
                </div>
            `;
            return;
        }

        dlAllBtn.style.display = "inline-flex";
        dlAllBtn.disabled = false;
        dlAllBtn.textContent = `Tout télécharger (${currentGapMissingAlbums.length})`;

        currentGapMissingAlbums.forEach(album => {
            const card = document.createElement("div");
            card.className = "gap-album-card";
            const thumb = album.thumbnail || "/static/placeholder-cover.svg";
            card.innerHTML = `
                <img class="gap-album-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(album.title)}" referrerpolicy="no-referrer" onerror="window.handleCoverError(this);">
                <div class="gap-album-info">
                    <div class="gap-album-title" title="${escapeHtml(album.title)}">${escapeHtml(album.title)}</div>
                    <div class="gap-album-meta">${escapeHtml(album.type || "Album")}${album.year ? ` • ${escapeHtml(album.year)}` : ""}</div>
                </div>
                <div class="gap-album-action">
                    <button type="button" class="btn btn-sm btn-primary btn-gap-dl" title="Télécharger cet album dans la file d'attente">
                        Télécharger
                    </button>
                </div>
            `;

            const dlBtn = card.querySelector(".btn-gap-dl");
            dlBtn.addEventListener("click", async () => {
                dlBtn.disabled = true;
                dlBtn.textContent = "Ajout...";
                try {
                    await sendDirectDownload(album.url || album.id, album.title, album.type || "album");
                    dlBtn.textContent = "✓ En file";
                    dlBtn.classList.remove("btn-primary");
                    dlBtn.classList.add("btn-secondary");
                    showToast(`« ${album.title} » ajouté à la file !`, "success");
                } catch (e) {
                    dlBtn.disabled = false;
                    dlBtn.textContent = "Télécharger";
                    showToast(`Erreur : ${e.message}`, "danger");
                }
            });

            grid.appendChild(card);
        });

    } catch (err) {
        loading.style.display = "none";
        subtitleEl.textContent = `Erreur : ${err.message}`;
    }
}

// Câblage fermeture modale Gap
const gapModal = document.getElementById("gap-modal-backdrop");
const btnCloseGap = document.getElementById("gap-modal-close-btn");
const btnCancelGap = document.getElementById("gap-modal-cancel-btn");
const btnDlAllGap = document.getElementById("gap-download-all-btn");

if (btnCloseGap) btnCloseGap.addEventListener("click", () => { gapModal.style.display = "none"; });
if (btnCancelGap) btnCancelGap.addEventListener("click", () => { gapModal.style.display = "none"; });

if (btnDlAllGap) {
    btnDlAllGap.addEventListener("click", async () => {
        if (!currentGapMissingAlbums || currentGapMissingAlbums.length === 0) return;
        btnDlAllGap.disabled = true;
        btnDlAllGap.textContent = "Ajout en cours...";
        let added = 0;
        for (const alb of currentGapMissingAlbums) {
            try {
                await sendDirectDownload(alb.url || alb.id, alb.title, alb.type || "album");
                added++;
            } catch (e) {}
        }
        showToast(`${added} album(s) ajouté(s) à la file de téléchargement !`, "success");
        if (added > 0) {
            btnDlAllGap.textContent = "Tous ajoutés";
        } else {
            btnDlAllGap.disabled = false;
            btnDlAllGap.textContent = `Tout télécharger (${currentGapMissingAlbums.length})`;
        }
    });
}

// ═══════════════════════════════════════════════════════════════════════
// Diagnostic Santé & Harmonisation de Collection
// ═══════════════════════════════════════════════════════════════════════

let currentAuditIssues = [];

async function openAuditModal() {
    const modal = document.getElementById("audit-modal-backdrop");
    const loading = document.getElementById("audit-loading");
    const content = document.getElementById("audit-content-container");
    const countText = document.getElementById("audit-issues-count-text");
    const tbody = document.getElementById("audit-table-body");
    const applyBtn = document.getElementById("audit-apply-btn");

    if (!modal) return;
    modal.style.display = "flex";
    loading.style.display = "flex";
    content.style.display = "none";
    tbody.innerHTML = "";
    currentAuditIssues = [];

    try {
        const res = await fetch("/api/library/audit");
        const data = await res.json();

        loading.style.display = "none";
        content.style.display = "block";

        if (data.error) {
            countText.textContent = `Erreur : ${data.error}`;
            return;
        }

        currentAuditIssues = data.issues || [];
        countText.textContent = `${currentAuditIssues.length} anomalie(s) détectée(s) sur ${data.scanned_albums_count} dossiers analysés`;

        if (currentAuditIssues.length === 0) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="5" style="text-align: center; padding: 30px; color: #10b981;">
                        ${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("check", 15) : ""} Aucune anomalie détectée ! Votre collection est propre et harmonisée.
                    </td>
                </tr>
            `;
            applyBtn.disabled = true;
            return;
        }

        applyBtn.disabled = false;

        currentAuditIssues.forEach(iss => {
            const tr = document.createElement("tr");
            tr.innerHTML = `
                <td><input type="checkbox" class="audit-item-check" data-id="${escapeHtml(iss.id)}" checked></td>
                <td><span class="audit-badge ${iss.badge_class}">${escapeHtml(iss.badge_label)}</span></td>
                <td style="font-family: var(--font-mono); font-size: 0.78rem; word-break: break-all;">${escapeHtml(iss.target_path)}</td>
                <td style="color: #f87171;">${escapeHtml(iss.current_value)}</td>
                <td style="color: #10b981; font-weight: 600;">${escapeHtml(iss.suggested_value)}</td>
            `;
            tbody.appendChild(tr);
        });

    } catch (err) {
        loading.style.display = "none";
        content.style.display = "block";
        countText.textContent = `Erreur : ${err.message}`;
    }
}

// Câblage modale audit
const auditModal = document.getElementById("audit-modal-backdrop");
const btnCloseAudit = document.getElementById("audit-modal-close-btn");
const btnCancelAudit = document.getElementById("audit-cancel-btn");
const btnApplyAudit = document.getElementById("audit-apply-btn");
const masterCheck = document.getElementById("audit-table-master-check");
const btnSelectAllAudit = document.getElementById("audit-select-all-btn");
const btnDeselectAllAudit = document.getElementById("audit-deselect-all-btn");

if (btnCloseAudit) btnCloseAudit.addEventListener("click", () => { auditModal.style.display = "none"; });
if (btnCancelAudit) btnCancelAudit.addEventListener("click", () => { auditModal.style.display = "none"; });

if (masterCheck) {
    masterCheck.addEventListener("change", () => {
        document.querySelectorAll(".audit-item-check").forEach(cb => { cb.checked = masterCheck.checked; });
    });
}
if (btnSelectAllAudit) {
    btnSelectAllAudit.addEventListener("click", () => {
        document.querySelectorAll(".audit-item-check").forEach(cb => { cb.checked = true; });
        if (masterCheck) masterCheck.checked = true;
    });
}
if (btnDeselectAllAudit) {
    btnDeselectAllAudit.addEventListener("click", () => {
        document.querySelectorAll(".audit-item-check").forEach(cb => { cb.checked = false; });
        if (masterCheck) masterCheck.checked = false;
    });
}

if (btnApplyAudit) {
    btnApplyAudit.addEventListener("click", async () => {
        const checkedBoxes = Array.from(document.querySelectorAll(".audit-item-check:checked"));
        if (checkedBoxes.length === 0) {
            showToast("Aucune correction sélectionnée.", "warning");
            return;
        }

        const selectedIds = new Set(checkedBoxes.map(cb => cb.getAttribute("data-id")));
        const fixesToApply = currentAuditIssues.filter(iss => selectedIds.has(iss.id));

        const confirmed = await showModalConfirm(
            "Confirmer l'harmonisation",
            `Appliquer ${fixesToApply.length} correction(s) sur votre collection ?\nLes modifications seront tracées dans le journal d'activité.`,
            "Appliquer les corrections"
        );
        if (!confirmed) return;

        btnApplyAudit.disabled = true;
        btnApplyAudit.textContent = "Application en cours...";

        try {
            const res = await fetch("/api/library/harmonize", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ fixes: fixesToApply })
            });
            const data = await res.json();
            btnApplyAudit.disabled = false;
            btnApplyAudit.textContent = "Appliquer les corrections sélectionnées";

            if (data.success || data.success_count > 0) {
                showToast(`${data.success_count} correction(s) appliquée(s) avec succès !`, "success");
                auditModal.style.display = "none";
            } else {
                showToast(`Erreur : ${data.errors?.join(", ") || "Impossible d'appliquer"}`, "danger");
            }
        } catch (err) {
            btnApplyAudit.disabled = false;
            btnApplyAudit.textContent = "Appliquer les corrections sélectionnées";
            showToast(`Erreur : ${err.message}`, "danger");
        }
    });
}
// =========================================================================
// Modale de Recherche & Choix de Pochette Multi-Sources & Import Local
// =========================================================================

let selectedCandidateCoverUrl = null;
let selectedCandidateCoverBase64 = null;
let currentCoverCandidates = [];
let activeCoverFilter = "all";

const coverSearchModal = document.getElementById("cover-search-modal-backdrop");
const btnOpenCoverSearch = document.getElementById("btn-search-cover-ytm");
const btnCloseCoverSearch = document.getElementById("cover-search-modal-close-btn");
const btnCancelCoverSearch = document.getElementById("cover-search-cancel-btn");
const btnApplyCover = document.getElementById("cover-search-apply-btn");
const coverSearchForm = document.getElementById("cover-search-form");
const coverSearchInput = document.getElementById("cover-search-query-input");
const coverSearchLoading = document.getElementById("cover-search-loading");
const coverSearchEmpty = document.getElementById("cover-search-empty");
const coverSearchGrid = document.getElementById("cover-search-results-grid");
const coverSearchHint = document.getElementById("cover-search-selected-hint");
const coverSearchApplyText = document.getElementById("cover-search-apply-text");
const coverDropzone = document.getElementById("cover-dropzone");
const btnBrowseLocalCover = document.getElementById("btn-browse-local-cover");
const btnPasteClipboardCover = document.getElementById("btn-paste-clipboard-cover");
const coverLocalFileInput = document.getElementById("cover-local-file-input");

function getActiveEditorAlbumPath() {
    if (window.currentAlbumPath) return window.currentAlbumPath;
    if (typeof currentAlbumPath !== "undefined" && currentAlbumPath) return currentAlbumPath;
    const colSelect = document.getElementById("editor-collection-select");
    if (colSelect && colSelect.value) return colSelect.value;
    const pathEl = document.getElementById("editor-album-path");
    if (pathEl && pathEl.textContent && pathEl.textContent.trim() !== "Aucun dossier chargé") {
        return pathEl.textContent.trim();
    }
    return null;
}

function openCoverSearchModal(preloadedLocalFile = null, overrideAlbum = null, preloadedSourceLabel = "Fichier local", options = null) {
    let albumPath = (overrideAlbum && overrideAlbum.path) ? overrideAlbum.path : getActiveEditorAlbumPath();
    if (!albumPath) {
        showToast("Veuillez d'abord sélectionner ou ouvrir un album dans l'Éditeur.", "warning");
        return;
    }

    // Sauvegarder le chemin de l'album ciblé sans écraser l'album actif de l'éditeur individuel si overrideAlbum est fourni
    if (!overrideAlbum) {
        window.currentAlbumPath = albumPath;
    }
    window._coverModalTargetAlbumPath = albumPath;
    window._coverModalOverrideAlbum = overrideAlbum;
    window._coverModalOnCoverUpdated = (options && typeof options.onCoverUpdated === "function") ? options.onCoverUpdated : null;

    let artist = "";
    let album = "";
    if (overrideAlbum) {
        artist = (overrideAlbum.artist || overrideAlbum.album_artist || "").trim();
        album = (overrideAlbum.title || overrideAlbum.album_name || "").trim();
    } else {
        const artistInput = document.getElementById("edit-album-artist");
        const albumInput = document.getElementById("edit-album-name");
        artist = artistInput ? artistInput.value.trim() : "";
        album = albumInput ? albumInput.value.trim() : "";
    }

    const query = [artist, album].filter(Boolean).join(" ");
    if (coverSearchInput) {
        coverSearchInput.value = query;
    }

    selectedCandidateCoverUrl = null;
    selectedCandidateCoverBase64 = null;
    currentCoverCandidates = [];
    activeCoverFilter = "all";

    // Réinitialiser les filtres
    document.querySelectorAll(".btn-cover-filter").forEach(btn => {
        if (btn.getAttribute("data-filter") === "all") btn.classList.add("active");
        else btn.classList.remove("active");
    });
    const localFilterBtn = document.getElementById("cover-filter-local");
    if (localFilterBtn) localFilterBtn.style.display = "none";

    if (btnApplyCover) btnApplyCover.disabled = true;
    if (coverSearchHint) coverSearchHint.textContent = "Aucune jaquette sélectionnée.";
    if (coverSearchGrid) coverSearchGrid.innerHTML = "";
    if (coverSearchEmpty) coverSearchEmpty.style.display = "none";

    if (coverSearchModal) {
        coverSearchModal.style.display = "flex";
        void coverSearchModal.offsetWidth;
        coverSearchModal.classList.add("active");
    }

    if (preloadedLocalFile) {
        handleLocalCoverFile(preloadedLocalFile, preloadedSourceLabel);
    } else if (query) {
        performCoverSearch(query);
    }
}
window.openCoverSearchModal = openCoverSearchModal;

function closeCoverSearchModal() {
    window._coverModalOverrideAlbum = null;
    window._coverModalTargetAlbumPath = null;
    window._coverModalOnCoverUpdated = null;
    if (!coverSearchModal) return;
    coverSearchModal.classList.remove("active");
    setTimeout(() => {
        coverSearchModal.style.display = "none";
    }, 200);
}
window.closeCoverSearchModal = closeCoverSearchModal;

async function performCoverSearch(query) {
    if (!query || !query.trim()) return;
    if (coverSearchLoading) coverSearchLoading.style.display = "flex";
    if (coverSearchEmpty) coverSearchEmpty.style.display = "none";
    if (coverSearchGrid) coverSearchGrid.innerHTML = "";
    selectedCandidateCoverUrl = null;
    selectedCandidateCoverBase64 = null;
    if (btnApplyCover) btnApplyCover.disabled = true;
    if (coverSearchHint) coverSearchHint.textContent = "Recherche en cours dans les discographies...";

    try {
        const res = await fetch(`/api/album/search-covers?query=${encodeURIComponent(query.trim())}`);
        const data = await res.json();

        if (coverSearchLoading) coverSearchLoading.style.display = "none";

        const candidates = data.candidates || [];
        // Conserver les fichiers locaux déjà présents
        const locals = currentCoverCandidates.filter(c => c.isLocal);
        currentCoverCandidates = [...locals, ...candidates];

        if (currentCoverCandidates.length === 0) {
            if (coverSearchEmpty) coverSearchEmpty.style.display = "block";
            return;
        }

        renderCoverCandidates(currentCoverCandidates);

        // Sélectionner automatiquement la 1ère pochette haute résolution officielle
        if (currentCoverCandidates.length > 0 && coverSearchGrid && coverSearchGrid.firstElementChild) {
            selectCoverCandidate(currentCoverCandidates[0], coverSearchGrid.firstElementChild);
        }
    } catch (err) {
        if (coverSearchLoading) coverSearchLoading.style.display = "none";
        showToast(`Erreur recherche de jaquettes : ${err.message}`, "danger");
    }
}

function handleLocalCoverFile(file, sourceLabel = "Fichier local") {
    if (!file || (!file.type.startsWith("image/") && !file.type.includes("octet-stream"))) {
        showToast("Veuillez sélectionner ou coller un format d'image valide (.jpg, .png, .webp).", "warning");
        return;
    }

    const isClipboard = (sourceLabel === "Presse-papier");
    const reader = new FileReader();
    reader.onload = (e) => {
        const dataUrl = e.target.result;
        const localCandidate = {
            title: isClipboard ? "Pochette presse-papier" : (file.name || "Image personnalisée"),
            artist: isClipboard ? "Copiée depuis votre presse-papier" : "Image locale de votre PC",
            year: `${(file.size / 1024).toFixed(0)} Ko`,
            track_count: null,
            thumbnail: dataUrl,
            source: isClipboard ? "Presse-papier" : "Fichier local",
            badge: isClipboard ? "Presse-papier" : "Fichier local",
            isLocal: true,
            base64: dataUrl
        };

        const localFilterBtn = document.getElementById("cover-filter-local");
        if (localFilterBtn) {
            localFilterBtn.textContent = isClipboard ? "Presse-papier" : "Fichier local";
            localFilterBtn.setAttribute("data-filter", isClipboard ? "Presse-papier" : "Fichier local");
            localFilterBtn.style.display = "inline-block";
        }

        currentCoverCandidates = [localCandidate, ...currentCoverCandidates.filter(c => !c.isLocal)];
        renderCoverCandidates(currentCoverCandidates);

        if (coverSearchGrid && coverSearchGrid.firstElementChild) {
            selectCoverCandidate(localCandidate, coverSearchGrid.firstElementChild);
        }
        showToast(isClipboard ? "Image collée depuis le presse-papier ! Cliquez sur 'Appliquer la pochette' pour valider." : "Image locale chargée ! Cliquez sur 'Appliquer la pochette' pour valider.", "info");
    };
    reader.readAsDataURL(file);
}

function renderCoverCandidates(candidates) {
    if (!coverSearchGrid) return;
    coverSearchGrid.innerHTML = "";

    const filtered = candidates.filter(c => {
        if (activeCoverFilter === "all") return true;
        return c.source && c.source.toLowerCase().includes(activeCoverFilter.toLowerCase());
    });

    if (filtered.length === 0) {
        if (coverSearchEmpty) coverSearchEmpty.style.display = "block";
        return;
    } else {
        if (coverSearchEmpty) coverSearchEmpty.style.display = "none";
    }

    filtered.forEach((cand, idx) => {
        const card = document.createElement("div");
        card.className = "cover-candidate-card";
        card.setAttribute("data-index", idx);

        const thumb = cand.thumbnail || "/static/placeholder-cover.svg";
        const metaParts = [];
        if (cand.year) metaParts.push(cand.year);
        if (cand.track_count) metaParts.push(`${cand.track_count} pistes`);
        const metaStr = metaParts.join(" • ");

        // Classe de badge source
        let tagClass = "apple";
        let srcLabel = cand.badge || cand.source || "Officiel";
        if (cand.source === "Presse-papier" || (cand.badge && cand.badge.includes("Presse-papier"))) {
            tagClass = "clipboard";
            srcLabel = "Presse-papier";
        } else if (cand.isLocal) {
            tagClass = "local";
            srcLabel = "Fichier local";
        } else if (cand.source === "Deezer") {
            tagClass = "deezer";
            srcLabel = "Deezer HD";
        } else if (cand.source === "YouTube Music") {
            tagClass = "youtube";
            srcLabel = "▶ YouTube Music";
        } else if (cand.source === "Apple Music") {
            tagClass = "apple";
            srcLabel = "Apple Music";
        }

        const isCurrentlySelected = (cand.isLocal && selectedCandidateCoverBase64 === cand.base64) ||
            (!cand.isLocal && selectedCandidateCoverUrl === cand.thumbnail);

        if (isCurrentlySelected) {
            card.classList.add("selected");
        }

        card.innerHTML = `
            <div class="cover-candidate-thumb-wrap">
                <span class="cover-source-tag ${tagClass}">${escapeHtml(srcLabel)}</span>
                <img class="cover-candidate-thumb" src="${escapeHtml(thumb)}" alt="Pochette candidate" referrerpolicy="no-referrer" loading="lazy" onerror="window.handleCoverError(this);">
                <span class="cover-candidate-badge">✓ Choisi</span>
            </div>
            <div class="cover-candidate-info">
                <span class="cover-candidate-title" title="${escapeHtml(cand.title)}">${escapeHtml(cand.title)}</span>
                <span class="cover-candidate-artist" title="${escapeHtml(cand.artist)}">${escapeHtml(cand.artist)}</span>
                ${metaStr ? `<span class="cover-candidate-meta">${escapeHtml(metaStr)}</span>` : ""}
            </div>
        `;

        card.addEventListener("click", () => {
            selectCoverCandidate(cand, card);
        });

        // Double-clic = validation immédiate
        card.addEventListener("dblclick", () => {
            selectCoverCandidate(cand, card);
            applySelectedCover();
        });

        coverSearchGrid.appendChild(card);
    });
}

function selectCoverCandidate(cand, cardEl = null) {
    document.querySelectorAll(".cover-candidate-card").forEach(c => c.classList.remove("selected"));
    if (cardEl) {
        cardEl.classList.add("selected");
    } else {
        const firstCard = document.querySelector(".cover-candidate-card");
        if (firstCard) firstCard.classList.add("selected");
    }

    if (cand.isLocal) {
        selectedCandidateCoverBase64 = cand.base64;
        selectedCandidateCoverUrl = null;
    } else {
        selectedCandidateCoverUrl = cand.thumbnail;
        selectedCandidateCoverBase64 = null;
    }

    if (btnApplyCover) {
        btnApplyCover.disabled = false;
    }
    if (coverSearchHint) {
        const srcText = cand.badge || cand.source || "Source";
        coverSearchHint.innerHTML = `Sélectionné : <strong>${escapeHtml(cand.title)}</strong> (${escapeHtml(srcText)})`;
    }
}

async function applySelectedCover() {
    const albumPath = window._coverModalTargetAlbumPath || getActiveEditorAlbumPath();
    if (!albumPath) {
        showToast("Chemin de l'album introuvable.", "danger");
        return;
    }
    if (!selectedCandidateCoverUrl && !selectedCandidateCoverBase64) {
        showToast("Veuillez sélectionner une pochette à appliquer.", "warning");
        return;
    }

    if (btnApplyCover) {
        btnApplyCover.disabled = true;
    }
    if (coverSearchApplyText) {
        coverSearchApplyText.textContent = "Application de la pochette...";
    }

    try {
        const payload = {
            album_path: albumPath,
            cover_url: selectedCandidateCoverUrl,
            cover_base64: selectedCandidateCoverBase64,
            embed_in_tags: true
        };

        const res = await fetch("/api/album/apply-cover", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        const data = await res.json();
        if (data.success) {
            const canonicalPath = data.album_path || albumPath;
            const cacheBuster = Date.now();
            const newCoverSrc = `/api/audio/cover?path=${encodeURIComponent(canonicalPath)}&t=${cacheBuster}`;

            function isSameAlbumPath(p1, p2) {
                if (!p1 || !p2) return false;
                const c1 = String(p1).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "").trim();
                const c2 = String(p2).replace(/[\\/]+/g, "/").toLowerCase().replace(/\/+$/, "").trim();
                return c1 === c2;
            }

            // 1. Mettre à jour l'image de couverture dans l'Éditeur uniquement si c'est l'album actif de l'éditeur
            const editorCover = document.getElementById("editor-cover");
            if (editorCover && (!window._coverModalOverrideAlbum || isSameAlbumPath(window.currentAlbumPath, canonicalPath))) {
                editorCover.src = newCoverSrc;
            }

            // Si cet album est actuellement ouvert dans l'Éditeur
            if (typeof currentAlbumInfo !== "undefined" && currentAlbumInfo && isSameAlbumPath(currentAlbumInfo.album_dir, canonicalPath)) {
                currentAlbumInfo.cover_art = `${canonicalPath}/cover.jpg`;
                currentAlbumInfo.cover_url = newCoverSrc;
            }

            // 2. Mettre à jour dans le lecteur audio s'il est en cours
            let updatedPlayingAlbum = false;
            if (typeof AudioPlayer !== "undefined" && AudioPlayer) {
                if (AudioPlayer.currentAlbum && (isSameAlbumPath(AudioPlayer.currentAlbum.path, canonicalPath) || isSameAlbumPath(AudioPlayer.currentAlbum.album_path, canonicalPath))) {
                    AudioPlayer.currentAlbum.cover_url = newCoverSrc;
                    updatedPlayingAlbum = true;
                    const npThumb = document.getElementById("player-cover-img");
                    if (npThumb) npThumb.src = newCoverSrc;
                    const miniThumb = document.getElementById("mini-player-thumb");
                    if (miniThumb) miniThumb.src = newCoverSrc;
                }
                if (AudioPlayer.currentTrack && isSameAlbumPath(AudioPlayer.currentTrack.album_path, canonicalPath)) {
                    AudioPlayer.currentTrack.cover_url = newCoverSrc;
                    updatedPlayingAlbum = true;
                    const npThumb = document.getElementById("player-cover-img");
                    if (npThumb) npThumb.src = newCoverSrc;
                    const miniThumb = document.getElementById("mini-player-thumb");
                    if (miniThumb) miniThumb.src = newCoverSrc;
                }
                if (Array.isArray(AudioPlayer.playlist)) {
                    AudioPlayer.playlist.forEach(trk => {
                        if (trk && isSameAlbumPath(trk.album_path, canonicalPath)) {
                            trk.cover_url = newCoverSrc;
                        }
                    });
                }
                if (AudioPlayer.libraryAlbums && Array.isArray(AudioPlayer.libraryAlbums)) {
                    AudioPlayer.libraryAlbums.forEach(alb => {
                        if (isSameAlbumPath(alb.path, canonicalPath)) {
                            alb.has_cover = true;
                            alb.cover_file = `${canonicalPath}/cover.jpg`;
                            alb.cover_url = newCoverSrc;
                            alb.mtime = Math.floor(cacheBuster / 1000);
                        }
                    });
                }
                if (AudioPlayer.allCatalog && Array.isArray(AudioPlayer.allCatalog.albums)) {
                    AudioPlayer.allCatalog.albums.forEach(alb => {
                        if (isSameAlbumPath(alb.path, canonicalPath)) {
                            alb.has_cover = true;
                            alb.cover_url = newCoverSrc;
                            alb.mtime = Math.floor(cacheBuster / 1000);
                            if (Array.isArray(alb.tracks)) {
                                alb.tracks.forEach(t => {
                                    if (t) t.cover_url = newCoverSrc;
                                });
                            }
                        }
                    });
                }
                if (typeof AudioPlayer.renderCurrentView === "function") {
                    AudioPlayer.renderCurrentView();
                }
                if (updatedPlayingAlbum && window.MiniPlayerBridge && typeof window.MiniPlayerBridge.pushState === "function") {
                    window.MiniPlayerBridge.pushState(true);
                }
            }

            // 3. Mettre à jour dans la Galerie des Jaquettes (Onglet Jaquettes)
            if (window.coversGalleryAlbums && Array.isArray(window.coversGalleryAlbums)) {
                window.coversGalleryAlbums.forEach(alb => {
                    if (isSameAlbumPath(alb.path, canonicalPath)) {
                        alb.has_cover = true;
                        alb.cover_url = newCoverSrc;
                        alb.mtime = Math.floor(cacheBuster / 1000);
                    }
                });
            }

            // 3b. Mettre à jour dans la liste des genres par lots (Onglet Genres par lots)
            if (window.genreBatchAlbums && Array.isArray(window.genreBatchAlbums)) {
                window.genreBatchAlbums.forEach(alb => {
                    if (isSameAlbumPath(alb.path, canonicalPath)) {
                        alb.has_cover = true;
                        alb.cover_url = newCoverSrc;
                        alb.mtime = Math.floor(cacheBuster / 1000);
                    }
                });
            }

            // 3c. Invalider le cache des playlists pour rafraîchir les collages de pochettes
            if (typeof UserPlaylists !== "undefined" && UserPlaylists.playlistCache) {
                UserPlaylists.playlistCache.clear();
            }

            // Mettre à jour immédiatement les éléments existants dans le DOM de la galerie
            document.querySelectorAll(".cover-gallery-card").forEach(card => {
                const cardPath = card.getAttribute("data-path");
                if (isSameAlbumPath(cardPath, canonicalPath)) {
                    const img = card.querySelector("img");
                    if (img) {
                        img.src = newCoverSrc;
                    }
                }
            });

            // Si la fonction de re-rendu de la galerie est disponible, rafraîchir la grille
            if (typeof window.renderCoversGallery === "function") {
                window.renderCoversGallery();
            }

            // 4. Mettre à jour toutes les images du DOM qui référencent cet album
            document.querySelectorAll("img").forEach(img => {
                const card = img.closest("[data-path]");
                if (card && isSameAlbumPath(card.getAttribute("data-path"), canonicalPath)) {
                    img.src = newCoverSrc;
                    return;
                }
                const rawSrc = img.getAttribute("src") || img.src || "";
                if (rawSrc && (rawSrc.includes("/api/audio/cover") || rawSrc.includes("/api/cover"))) {
                    try {
                        const urlObj = new URL(rawSrc, window.location.origin);
                        const p = urlObj.searchParams.get("path");
                        if (p && isSameAlbumPath(p, canonicalPath)) {
                            img.src = newCoverSrc;
                        }
                    } catch (_) {}
                }
            });

            const onUpdatedCb = window._coverModalOnCoverUpdated;
            const isFromCollectionEditMode = Boolean(window._coverModalOverrideAlbum && window._coverModalOverrideAlbum.fromCollectionEditMode);
            if (!isFromCollectionEditMode) {
                window.coversModifiedInWorkshopCount = (window.coversModifiedInWorkshopCount || 0) + 1;
            }
            if (typeof onUpdatedCb === "function") {
                try {
                    onUpdatedCb({ albumPath: canonicalPath, coverUrl: newCoverSrc, cacheBuster });
                } catch (_) {}
            }
            closeCoverSearchModal();
            showToast("Jaquette appliquée avec succès.", "success");
        } else {
            showToast(`Erreur : ${data.detail || data.message || "Échec de l'application"}`, "danger");
        }
    } catch (err) {
        showToast(`Erreur réseau : ${err.message}`, "danger");
    } finally {
        if (btnApplyCover) {
            btnApplyCover.disabled = false;
        }
        if (coverSearchApplyText) {
            coverSearchApplyText.textContent = "Appliquer la pochette";
        }
    }
}

// Filtres par source (Toutes, Apple Music, Deezer, YouTube Music, Local)
document.querySelectorAll(".btn-cover-filter").forEach(btn => {
    btn.addEventListener("click", () => {
        document.querySelectorAll(".btn-cover-filter").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        activeCoverFilter = btn.getAttribute("data-filter") || "all";
        renderCoverCandidates(currentCoverCandidates);
    });
});

// Événements d'ouverture et fermeture
if (btnOpenCoverSearch) {
    btnOpenCoverSearch.addEventListener("click", () => openCoverSearchModal());
}
if (btnCloseCoverSearch) {
    btnCloseCoverSearch.addEventListener("click", () => closeCoverSearchModal());
}
if (btnCancelCoverSearch) {
    btnCancelCoverSearch.addEventListener("click", () => closeCoverSearchModal());
}
if (coverSearchModal) {
    coverSearchModal.addEventListener("click", (e) => {
        if (e.target === coverSearchModal) {
            closeCoverSearchModal();
        }
    });
}
document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && coverSearchModal && coverSearchModal.classList.contains("active")) {
        e.preventDefault();
        e.stopPropagation();
        closeCoverSearchModal();
    }
});
if (btnApplyCover) {
    btnApplyCover.addEventListener("click", applySelectedCover);
}
if (coverSearchForm) {
    coverSearchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const q = coverSearchInput ? coverSearchInput.value.trim() : "";
        if (q) performCoverSearch(q);
    });
}

// Parcourir un fichier local
if (btnBrowseLocalCover && coverLocalFileInput) {
    btnBrowseLocalCover.addEventListener("click", (e) => {
        e.stopPropagation();
        coverLocalFileInput.click();
    });
}
if (coverLocalFileInput) {
    coverLocalFileInput.addEventListener("change", (e) => {
        if (e.target.files && e.target.files[0]) {
            handleLocalCoverFile(e.target.files[0]);
        }
    });
}

// Glisser-déposer sur la zone dédiée dans la modale
if (coverDropzone) {
    coverDropzone.addEventListener("click", () => {
        if (coverLocalFileInput) coverLocalFileInput.click();
    });

    ["dragenter", "dragover"].forEach(evtName => {
        coverDropzone.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            coverDropzone.classList.add("dragover");
        });
    });

    ["dragleave", "drop"].forEach(evtName => {
        coverDropzone.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            coverDropzone.classList.remove("dragover");
        });
    });

    coverDropzone.addEventListener("drop", (e) => {
        const files = e.dataTransfer.files;
        if (files && files.length > 0) {
            handleLocalCoverFile(files[0]);
        }
    });
}

// Glisser-déposer direct sur la pochette de l'éditeur
const editorCoverBox = document.querySelector(".album-cover-box");
if (editorCoverBox) {
    ["dragenter", "dragover"].forEach(evtName => {
        editorCoverBox.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            editorCoverBox.classList.add("dragover");
        });
    });

    ["dragleave", "drop"].forEach(evtName => {
        editorCoverBox.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            editorCoverBox.classList.remove("dragover");
        });
    });

    editorCoverBox.addEventListener("drop", (e) => {
        const files = e.dataTransfer.files;
        if (files && files.length > 0) {
            const f = files[0];
            if (f.type.startsWith("image/")) {
                openCoverSearchModal(f);
            }
        }
    });
}

// Coller une image depuis le presse-papier via le bouton dédié
async function pasteImageFromClipboard() {
    try {
        if (navigator.clipboard && navigator.clipboard.read) {
            const clipboardItems = await navigator.clipboard.read();
            for (const item of clipboardItems) {
                for (const type of item.types) {
                    if (type.startsWith("image/")) {
                        const blob = await item.getType(type);
                        if (blob) {
                            handleLocalCoverFile(blob, "Presse-papier");
                            return true;
                        }
                    }
                }
            }
        }
        showToast("Aucune image trouvée dans le presse-papier. Copiez d'abord une image ou utilisez Ctrl+V.", "info");
        return false;
    } catch (err) {
        console.warn("Clipboard read error:", err);
        showToast("Accès direct au presse-papier restreint : utilisez directement le raccourci Ctrl+V !", "info");
        return false;
    }
}
window.pasteImageFromClipboard = pasteImageFromClipboard;

if (btnPasteClipboardCover) {
    btnPasteClipboardCover.addEventListener("click", (e) => {
        e.stopPropagation();
        pasteImageFromClipboard();
    });
}

// Raccourci global Ctrl+V : Détection du collage d'image presse-papier
document.addEventListener("paste", (e) => {
    const items = (e.clipboardData || window.clipboardData)?.items;
    if (!items || items.length === 0) return;

    for (let i = 0; i < items.length; i++) {
        if (items[i].type.indexOf("image") !== -1) {
            const file = items[i].getAsFile();
            if (file) {
                e.preventDefault();
                // 1. Si la modale de jaquette est déjà ouverte :
                if (coverSearchModal && coverSearchModal.classList.contains("active")) {
                    handleLocalCoverFile(file, "Presse-papier");
                } else {
                    // 2. Si un album est chargé dans l'Éditeur :
                    const albumPath = getActiveEditorAlbumPath();
                    if (albumPath) {
                        openCoverSearchModal(file, null, "Presse-papier");
                    } else {
                        showToast("Veuillez d'abord sélectionner ou ouvrir un album dans l'Éditeur pour lui coller cette pochette.", "warning");
                    }
                }
                break;
            }
        }
    }
});

// Configuration de la modale d'information lors de la première réduction dans le Systray (zone de notification)
function setupTrayNoticeModal() {
    const modal = document.getElementById("tray-notice-modal");
    const confirmBtn = document.getElementById("tray-notice-confirm-btn");
    if (!modal || !confirmBtn) return;

    confirmBtn.addEventListener("click", () => {
        modal.classList.remove("active");
        modal.style.display = "none";

        if (window.electronAPI && window.electronAPI.markTrayNoticeSeen) {
            window.electronAPI.markTrayNoticeSeen();
        }

        fetch("/api/config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ has_seen_tray_notice: true })
        }).catch(() => {});

        if (window.electronAPI && window.electronAPI.minimizeToTray) {
            window.electronAPI.minimizeToTray(true);
        }
    });

    if (window.electronAPI && window.electronAPI.onShowTrayNotice) {
        window.electronAPI.onShowTrayNotice(() => {
            modal.style.display = "flex";
            requestAnimationFrame(() => modal.classList.add("active"));
        });
    }

    if (window.electronAPI && window.electronAPI.onNavigateToTab) {
        window.electronAPI.onNavigateToTab((tabId) => {
            if (typeof switchTab === "function") {
                switchTab(tabId);
            }
        });
    }
}

// Configuration de la modale de confirmation de fermeture (✕) avec proposition Systray et sécurisation des processus
function setupCloseConfirmModal() {
    const modal = document.getElementById("close-confirm-modal");
    const quitBtn = document.getElementById("close-confirm-quit-btn");
    const quitText = document.getElementById("close-confirm-quit-text");
    const quitIcon = document.getElementById("close-confirm-quit-icon");
    const minimizeBtn = document.getElementById("close-confirm-minimize-btn");
    const cancelBtn = document.getElementById("close-confirm-cancel-btn");
    const cancelText = document.getElementById("close-confirm-cancel-text");
    const closeIconBtn = document.getElementById("close-confirm-modal-close-btn");
    const busyBox = document.getElementById("close-confirm-busy-box");
    const busyDetails = document.getElementById("close-confirm-busy-details");
    const busyAdvice = document.getElementById("close-confirm-busy-advice");

    if (!modal) return;

    let isCurrentlyBusy = false;
    let isShuttingDown = false;

    async function openModal() {
        isShuttingDown = false;
        if (quitBtn) quitBtn.disabled = false;
        if (minimizeBtn) minimizeBtn.disabled = false;
        if (cancelBtn) cancelBtn.disabled = false;
        if (closeIconBtn) closeIconBtn.disabled = false;

        // Afficher immédiatement la modale pour une réactivité instantanée à la fermeture
        modal.style.display = "flex";
        requestAnimationFrame(() => modal.classList.add("active"));

        try {
            const urlParams = new URLSearchParams(window.location.search);
            let data = null;
            if (urlParams.get("mockBusy") === "true") {
                data = {
                    busy: true,
                    details: ["Synchronisation et organisation de la collection musicale (en cours...)"]
                };
            } else {
                const res = await fetch("/api/system/busy-status");
                if (res.ok) {
                    data = await res.json();
                }
            }
            if (data) {
                isCurrentlyBusy = Boolean(data.busy);
                if (data.busy) {
                    if (busyBox) busyBox.style.display = "block";
                    if (busyDetails) {
                        const items = (data.details || []).map(d => `• ${d}`).join("<br>");
                        busyDetails.innerHTML = items || "Opérations d'arrière-plan en cours d'exécution...";
                    }
                    if (busyAdvice) {
                        busyAdvice.textContent = "L'interruption attendra la fin du fichier en cours (quelques ms) pour couper les opérations proprement sans aucun risque de corruption. Il reste vivement conseillé de réduire près de l'horloge ou de patienter.";
                    }

                    // Interrompre proprement : à gauche (order: 1)
                    if (quitBtn) {
                        quitBtn.className = "btn btn-ghost-danger";
                        quitBtn.style.order = "1";
                        quitBtn.style.marginRight = "auto";
                        quitBtn.title = "Termine le fichier actuel et quitte proprement sans corruption";
                    }
                    if (quitText) quitText.textContent = "Interrompre & Quitter";
                    if (quitIcon) quitIcon.style.display = "none";

                    // Réduire près de l'horloge : au centre (order: 2)
                    if (minimizeBtn) {
                        minimizeBtn.className = "btn btn-secondary btn-sm";
                        minimizeBtn.style.order = "2";
                    }

                    // Annuler et patienter : MIS EN AVANT à droite (order: 3)
                    if (cancelBtn) {
                        cancelBtn.className = "btn btn-safe-prominent";
                        cancelBtn.style.order = "3";
                        cancelBtn.style.marginRight = "0";
                    }
                    if (cancelText) cancelText.innerHTML = "Patienter (Annuler)";
                } else {
                    if (busyBox) busyBox.style.display = "none";

                    // Mode standard : Annuler à gauche (order: 1)
                    if (cancelBtn) {
                        cancelBtn.className = "btn btn-secondary btn-sm";
                        cancelBtn.style.order = "1";
                        cancelBtn.style.marginRight = "auto";
                    }
                    if (cancelText) cancelText.textContent = "Annuler";

                    // Réduire au centre (order: 2)
                    if (minimizeBtn) {
                        minimizeBtn.className = "btn btn-secondary btn-sm";
                        minimizeBtn.style.order = "2";
                    }

                    // Fermer à droite en rouge classique (order: 3)
                    if (quitBtn) {
                        quitBtn.className = "btn btn-danger btn-sm";
                        quitBtn.style.order = "3";
                        quitBtn.style.marginRight = "0";
                        quitBtn.title = "Arrêter complètement l'application et les serveurs";
                    }
                    if (quitText) quitText.textContent = "Fermer l'application";
                    if (quitIcon) quitIcon.style.display = "inline";
                }
            }
        } catch (e) {
            // Mode silencieux si indisponible
        }
    }

    function closeModal() {
        modal.classList.remove("active");
        setTimeout(() => {
            if (!modal.classList.contains("active")) {
                modal.style.display = "none";
            }
        }, 250);
    }

    if (quitBtn) {
        quitBtn.addEventListener("click", async () => {
            if (isShuttingDown) return;
            if (isCurrentlyBusy) {
                isShuttingDown = true;
                if (quitBtn) quitBtn.disabled = true;
                if (minimizeBtn) minimizeBtn.disabled = true;
                if (cancelBtn) cancelBtn.disabled = true;
                if (closeIconBtn) closeIconBtn.disabled = true;
                if (quitText) quitText.innerHTML = "Sécurisation...";
                try {
                    const res = await fetch("/api/system/graceful-shutdown", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" }
                    });
                    if (res.ok) {
                        const r = await res.json();
                        console.log("[GracefulShutdown] Arrêt propre confirmé:", r);
                    }
                } catch (e) {
                    console.warn("[GracefulShutdown] Exception fetch:", e);
                }
            }
            if (window.AudioPlayer && typeof window.AudioPlayer.savePlaybackSession === "function") {
                window.AudioPlayer.savePlaybackSession(Boolean(window.AudioPlayer._hasPlayedInCurrentRun));
            }
            closeModal();
            if (window.electronAPI && window.electronAPI.confirmQuit) {
                window.electronAPI.confirmQuit();
            }
        });
    }

    if (minimizeBtn) {
        minimizeBtn.addEventListener("click", () => {
            closeModal();
            if (window.electronAPI && window.electronAPI.minimizeToTray) {
                window.electronAPI.minimizeToTray(true);
            }
        });
    }

    if (cancelBtn) cancelBtn.addEventListener("click", closeModal);
    if (closeIconBtn) closeIconBtn.addEventListener("click", closeModal);

    const headerQuitBtn = document.getElementById("btn-header-quit");
    if (headerQuitBtn) {
        headerQuitBtn.addEventListener("click", () => {
            openModal();
        });
    }

    window.openCloseConfirmModal = openModal;

    modal.addEventListener("click", (e) => {
        if (e.target === modal) closeModal();
    });

    if (window.electronAPI && window.electronAPI.onShowCloseConfirmModal) {
        window.electronAPI.onShowCloseConfirmModal(() => {
            openModal();
        });
    }

    const initParams = new URLSearchParams(window.location.search);
    if (initParams.get("modal") === "close-confirm") {
        setTimeout(openModal, 400);
    }
}

// Configuration du bouton flottant plein écran universel (F11)
function setupFloatingFullscreen() {
    const btn = document.getElementById("floating-fullscreen-btn");
    const iconExpand = document.getElementById("fullscreen-icon-expand");
    const iconCompress = document.getElementById("fullscreen-icon-compress");

    if (!btn) return;
    let _electronNativeFs = false;

    function updateFullscreenUI(isFs) {
        const effectiveFs = Boolean(isFs);
        window.isAppFullscreen = effectiveFs;
        if (iconExpand) iconExpand.style.display = effectiveFs ? "none" : "block";
        if (iconCompress) iconCompress.style.display = effectiveFs ? "block" : "none";
        btn.title = effectiveFs ? "Quitter le plein écran (F11)" : "Basculer en plein écran (F11)";
        if (window.ScreenWakeLockManager) {
            window.ScreenWakeLockManager.update();
        }
        if (window.FullscreenEdgeDrawers && typeof window.FullscreenEdgeDrawers.syncFullscreen === "function") {
            window.FullscreenEdgeDrawers.syncFullscreen(effectiveFs);
        }
    }

    btn.addEventListener("click", async () => {
        if (window.electronAPI && window.electronAPI.toggleFullscreen) {
            try {
                const isFs = await window.electronAPI.toggleFullscreen();
                _electronNativeFs = Boolean(isFs);
                updateFullscreenUI(Boolean(_electronNativeFs || document.fullscreenElement));
            } catch (e) {
                console.warn("Fullscreen toggle error:", e);
            }
        } else {
            // Repli HTML5 standard
            if (!document.fullscreenElement) {
                document.documentElement.requestFullscreen().catch(() => {});
            } else {
                document.exitFullscreen().catch(() => {});
            }
        }
    });

    // Écouteur des changements provenant d'Electron
    if (window.electronAPI && window.electronAPI.onFullscreenChanged) {
        window.electronAPI.onFullscreenChanged((isFs) => {
            _electronNativeFs = Boolean(isFs);
            updateFullscreenUI(Boolean(_electronNativeFs || document.fullscreenElement));
        });
    }

    // Écouteur HTML5 pour F11 ou changements manuels
    document.addEventListener("fullscreenchange", () => {
        updateFullscreenUI(Boolean(_electronNativeFs || document.fullscreenElement));
    });

    // État initial
    if (window.electronAPI && window.electronAPI.isFullscreen) {
        window.electronAPI.isFullscreen().then((isFs) => {
            _electronNativeFs = Boolean(isFs);
            updateFullscreenUI(Boolean(_electronNativeFs || document.fullscreenElement));
        }).catch(() => {});
    }
}


let _lufsStatusPollTimer = null;
let _lufsIsRunning = false;

function stopLoudnessStatusPolling() {
    if (_lufsStatusPollTimer !== null) {
        clearInterval(_lufsStatusPollTimer);
        _lufsStatusPollTimer = null;
    }
}

function renderLoudnessStatusUI(status) {
    if (!status || typeof status !== "object") return;
    _lufsIsRunning = Boolean(status.running);

    const total = Number(status.total || 0);
    const analyzed = Number(status.analyzed || 0);
    const pct = total > 0 ? Math.min(100, Math.round((analyzed / total) * 100)) : 0;

    const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
    const pattern = tk ? tk("audio.lufs.progressPattern") : "{analyzed} / {total} pistes analysées";
    const progressLabel = (pattern && pattern !== "audio.lufs.progressPattern")
        ? pattern.replace("{analyzed}", String(analyzed)).replace("{total}", String(total))
        : `${analyzed} / ${total} pistes analysées`;

    const progressEl = document.getElementById("lufs-scan-progress-text");
    if (progressEl) progressEl.textContent = progressLabel;

    const pctEl = document.getElementById("lufs-scan-percent");
    if (pctEl) pctEl.textContent = `${pct} %`;

    const fillEl = document.getElementById("lufs-scan-progress-fill");
    if (fillEl) fillEl.style.width = `${pct}%`;

    const btnLabelEl = document.getElementById("btn-lufs-scan-label");
    const btnIconEl = document.getElementById("btn-lufs-scan-icon");
    if (btnLabelEl) {
        const key = _lufsIsRunning ? "audio.lufs.scanStop" : "audio.lufs.scanStart";
        const fallback = _lufsIsRunning ? "Arrêter l'analyse" : "Lancer l'analyse";
        const tr = tk ? tk(key) : fallback;
        btnLabelEl.textContent = (tr && tr !== key) ? tr : fallback;
    }
    if (btnIconEl && typeof window.getUiIconSvg === "function") {
        btnIconEl.innerHTML = window.getUiIconSvg(_lufsIsRunning ? "stop" : "activity", 15);
    }

    if (!_lufsIsRunning) {
        stopLoudnessStatusPolling();
    }
}

async function refreshLoudnessStatus() {
    try {
        const res = await fetch("/api/audio/loudness/status");
        if (!res.ok) return null;
        const data = await res.json();
        renderLoudnessStatusUI(data);
        if (data && data.running && _lufsStatusPollTimer === null) {
            _lufsStatusPollTimer = setInterval(() => {
                refreshLoudnessStatus().catch(() => {});
            }, 1200);
        }
        return data;
    } catch (e) {
        return null;
    }
}

function setupAudioLufsAndGaplessControls() {
    const lufsToggle = document.getElementById("cfg-audio-lufs-enabled");
    const lufsTarget = document.getElementById("cfg-audio-lufs-target");
    const gaplessToggle = document.getElementById("cfg-audio-gapless");
    const scanBtn = document.getElementById("btn-lufs-scan-toggle");

    if (lufsToggle && !lufsToggle._soundstashBound) {
        lufsToggle._soundstashBound = true;
        lufsToggle.addEventListener("change", () => {
            if (window.AudioPlayer && typeof window.AudioPlayer.setLufsSettings === "function") {
                window.AudioPlayer.setLufsSettings({ enabled: lufsToggle.checked });
            }
        });
    }

    if (lufsTarget && !lufsTarget._soundstashBound) {
        lufsTarget._soundstashBound = true;
        lufsTarget.addEventListener("change", () => {
            const val = parseFloat(lufsTarget.value);
            if (window.AudioPlayer && typeof window.AudioPlayer.setLufsSettings === "function") {
                window.AudioPlayer.setLufsSettings({ targetLufs: val });
            }
        });
    }

    if (gaplessToggle && !gaplessToggle._soundstashBound) {
        gaplessToggle._soundstashBound = true;
        gaplessToggle.addEventListener("change", () => {
            if (window.AudioGapless && typeof window.AudioGapless.setEnabled === "function") {
                window.AudioGapless.setEnabled(gaplessToggle.checked);
            }
        });
    }

    if (scanBtn && !scanBtn._soundstashBound) {
        scanBtn._soundstashBound = true;
        scanBtn.addEventListener("click", async () => {
            const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
            try {
                if (_lufsIsRunning) {
                    const res = await fetch("/api/audio/loudness/stop", { method: "POST" });
                    if (res.ok) {
                        const data = await res.json();
                        renderLoudnessStatusUI(data);
                        const msg = tk ? tk("audio.lufs.scanStoppedToast") : "Analyse ReplayGain / LUFS arrêtée.";
                        if (typeof showToast === "function") showToast(msg, "info");
                    }
                } else {
                    const targetVal = parseFloat(lufsTarget ? lufsTarget.value : "-14");
                    const res = await fetch("/api/audio/loudness/scan", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            force: false,
                            target_lufs: [-14, -16, -18].includes(targetVal) ? targetVal : -14
                        })
                    });
                    if (res.ok) {
                        const data = await res.json();
                        renderLoudnessStatusUI(data);
                        if (_lufsStatusPollTimer === null && data && data.running) {
                            _lufsStatusPollTimer = setInterval(() => {
                                refreshLoudnessStatus().catch(() => {});
                            }, 1200);
                        }
                        const msg = tk ? tk("audio.lufs.scanStartedToast") : "Analyse ReplayGain / LUFS lancée en arrière-plan.";
                        if (typeof showToast === "function") showToast(msg, "info");
                    }
                }
            } catch (err) {
                console.warn("[LoudnessUI] Erreur contrôle scan LUFS:", err);
            }
        });
    }
}


function syncLyricsSettingsFontSizeUI(size) {
    const clean = ["small", "medium", "large"].includes(String(size || "").toLowerCase())
        ? String(size).toLowerCase()
        : "medium";
    const hidden = document.getElementById("cfg-lyrics-font-size");
    if (hidden) hidden.value = clean;
    document.querySelectorAll(".lyrics-settings-size-btn").forEach((btn) => {
        const active = btn.getAttribute("data-lyrics-size") === clean;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
}

async function refreshLyricsCacheStats() {
    const countEl = document.getElementById("lyrics-cache-count");
    if (!countEl) return null;
    try {
        const res = await fetch("/api/audio/lyrics/cache/stats");
        if (!res.ok) return null;
        const data = await res.json();
        const cnt = typeof data.count === "number" ? data.count : Number(data.found || 0);
        countEl.textContent = String(cnt);
        return data;
    } catch (e) {
        return null;
    }
}

function setupLyricsSettingsControls() {
    const normalChk = document.getElementById("cfg-lyrics-enabled");
    const ambientChk = document.getElementById("cfg-lyrics-ambient-enabled");
    const onlineChk = document.getElementById("cfg-lyrics-online-enabled");
    const sizeBtns = document.querySelectorAll(".lyrics-settings-size-btn");
    const btnRefresh = document.getElementById("btn-lyrics-refresh-current");
    const btnClearCache = document.getElementById("btn-lyrics-clear-cache");
    const btnResetOffsets = document.getElementById("btn-lyrics-reset-offsets");

    const persistLyricsPartial = async (patch) => {
        try {
            const res = await fetch("/api/config", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(patch)
            });
            if (res.ok) {
                if (window.currentConfig) {
                    Object.assign(window.currentConfig, patch);
                }
                _syncSettingsSnapshotFields(patch);
            }
        } catch (e) {}
    };

    if (normalChk && !normalChk._lyricsBound) {
        normalChk._lyricsBound = true;
        normalChk.addEventListener("change", () => {
            if (window.LyricsViewer && typeof window.LyricsViewer.applySettings === "function") {
                window.LyricsViewer.applySettings({ enabled: normalChk.checked });
            }
            persistLyricsPartial({ lyrics_enabled: normalChk.checked });
        });
    }
    if (ambientChk && !ambientChk._lyricsBound) {
        ambientChk._lyricsBound = true;
        ambientChk.addEventListener("change", () => {
            if (window.LyricsViewer && typeof window.LyricsViewer.applySettings === "function") {
                window.LyricsViewer.applySettings({ ambientEnabled: ambientChk.checked });
            }
            persistLyricsPartial({ lyrics_ambient_enabled: ambientChk.checked });
        });
    }
    if (onlineChk && !onlineChk._lyricsBound) {
        onlineChk._lyricsBound = true;
        onlineChk.addEventListener("change", () => {
            if (window.LyricsViewer && typeof window.LyricsViewer.applySettings === "function") {
                window.LyricsViewer.applySettings({ onlineEnabled: onlineChk.checked });
            }
            persistLyricsPartial({ lyrics_online_enabled: onlineChk.checked });
        });
    }

    sizeBtns.forEach((btn) => {
        if (btn._lyricsBound) return;
        btn._lyricsBound = true;
        btn.addEventListener("click", () => {
            const sz = btn.getAttribute("data-lyrics-size") || "medium";
            syncLyricsSettingsFontSizeUI(sz);
            if (window.LyricsViewer && typeof window.LyricsViewer.setFontSize === "function") {
                window.LyricsViewer.setFontSize(sz, true);
                _syncSettingsSnapshotFields({ lyrics_font_size: sz });
            } else {
                persistLyricsPartial({ lyrics_font_size: sz });
            }
        });
    });

    if (btnRefresh && !btnRefresh._lyricsBound) {
        btnRefresh._lyricsBound = true;
        btnRefresh.addEventListener("click", async () => {
            const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
            if (!window.LyricsViewer || typeof window.LyricsViewer.refreshCurrentTrack !== "function") return;
            btnRefresh.disabled = true;
            try {
                const res = await window.LyricsViewer.refreshCurrentTrack();
                await refreshLyricsCacheStats();
                if (typeof showToast === "function") {
                    if (res && res.found) {
                        showToast(tk ? tk("lyrics.settings.refreshFoundToast") : "Paroles réactualisées pour le morceau en cours.", "success");
                    } else if (res === null) {
                        showToast(tk ? tk("lyrics.settings.refreshNoTrackToast") : "Aucun morceau audio en cours de lecture.", "info");
                    } else {
                        showToast(tk ? tk("lyrics.settings.refreshNotFoundToast") : "Aucune parole trouvée pour ce morceau.", "info");
                    }
                }
            } finally {
                btnRefresh.disabled = false;
            }
        });
    }

    if (btnClearCache && !btnClearCache._lyricsBound) {
        btnClearCache._lyricsBound = true;
        btnClearCache.addEventListener("click", async () => {
            const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
            const title = tk ? tk("lyrics.settings.clearCacheConfirmTitle") : "Vider le cache des paroles";
            const msg = tk ? tk("lyrics.settings.clearCacheConfirmMsg") : "Voulez-vous vraiment supprimer toutes les paroles mises en cache localement ?";
            const ok = typeof window.showModalConfirm === "function"
                ? await window.showModalConfirm(title, msg, "Confirmer", true, "Annuler")
                : false;
            if (!ok) return;
            btnClearCache.disabled = true;
            try {
                const res = await fetch("/api/audio/lyrics/cache/clear", { method: "POST" });
                if (res.ok) {
                    if (window.LyricsViewer && typeof window.LyricsViewer.clearMemoryCache === "function") {
                        window.LyricsViewer.clearMemoryCache();
                    }
                    await refreshLyricsCacheStats();
                    if (typeof showToast === "function") {
                        showToast(tk ? tk("lyrics.settings.clearCacheDoneToast") : "Cache des paroles vidé.", "success");
                    }
                }
            } finally {
                btnClearCache.disabled = false;
            }
        });
    }

    if (btnResetOffsets && !btnResetOffsets._lyricsBound) {
        btnResetOffsets._lyricsBound = true;
        btnResetOffsets.addEventListener("click", async () => {
            const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
            const title = tk ? tk("lyrics.settings.resetOffsetsConfirmTitle") : "Réinitialiser tous les décalages";
            const msg = tk ? tk("lyrics.settings.resetOffsetsConfirmMsg") : "Remettre à 0 ms le décalage de synchronisation de tous les morceaux ?";
            const ok = typeof window.showModalConfirm === "function"
                ? await window.showModalConfirm(title, msg, "Confirmer", true, "Annuler")
                : false;
            if (!ok) return;
            btnResetOffsets.disabled = true;
            try {
                const res = await fetch("/api/audio/lyrics/offsets/reset", { method: "POST" });
                if (res.ok) {
                    if (window.LyricsViewer && typeof window.LyricsViewer.onAllOffsetsReset === "function") {
                        window.LyricsViewer.onAllOffsetsReset();
                    }
                    await refreshLyricsCacheStats();
                    if (typeof showToast === "function") {
                        showToast(tk ? tk("lyrics.settings.resetOffsetsDoneToast") : "Tous les décalages ont été réinitialisés à 0 ms.", "success");
                    }
                }
            } finally {
                btnResetOffsets.disabled = false;
            }
        });
    }
}


window.openSettingsModal = openSettingsModal;
window.syncLyricsSettingsFontSizeUI = syncLyricsSettingsFontSizeUI;
window.refreshLyricsCacheStats = refreshLyricsCacheStats;
window.closeSettingsModal = closeSettingsModal;
window.requestCloseSettingsModal = requestCloseSettingsModal;
window.isSettingsDirty = isSettingsDirty;
window.captureSettingsSnapshot = captureSettingsSnapshot;
window.saveSettingsFromForm = saveSettingsFromForm;
window.switchSettingsSubtab = switchSettingsSubtab;
window.switchSettingsTab = switchSettingsSubtab;
window.resolveSettingsSubtabId = resolveSettingsSubtabId;
window.showMigrationModal = showMigrationModal;
window.closeMigrationModal = closeMigrationModal;
window.setupSettings = setupSettings;
window.setupAppReset = setupAppReset;
window.updateQuickDestButtons = updateQuickDestButtons;
window.setupQuickDestButtons = setupQuickDestButtons;
window.loadConfiguration = loadConfiguration;
window.setupTrayNoticeModal = setupTrayNoticeModal;
window.setupCloseConfirmModal = setupCloseConfirmModal;
window.setupFloatingFullscreen = setupFloatingFullscreen;
window.refreshLoudnessStatus = refreshLoudnessStatus;
window.stopLoudnessStatusPolling = stopLoudnessStatusPolling;

const REMOTE_DRAWER_SECTIONS_KEY = "soundstash_remote_drawer_sections_v1";
let _drawerQrExpanded = false;
let _drawerQrAutoOpenedOnce = false;
let _lastDrawerGuestsCount = 0;
const _expandedDrawerGuestIds = new Set();
const _drawerSectionStates = (function () {
    const defaults = { connected: true, settings: true, activity: true };
    try {
        const raw = localStorage.getItem(REMOTE_DRAWER_SECTIONS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") {
                ["connected", "settings", "activity"].forEach((k) => {
                    if (typeof parsed[k] === "boolean") defaults[k] = parsed[k];
                });
            }
        }
    } catch (e) {}
    return defaults;
})();

function _applyDrawerSectionStates() {
    ["connected", "settings", "activity"].forEach((secId) => {
        const isOpen = _drawerSectionStates[secId] !== false;
        const secEl = document.getElementById(`remote-drawer-section-${secId}`);
        const btnEl = document.querySelector(`.remote-section-toggle[data-drawer-section="${secId}"]`);
        const bodyEl = document.getElementById(`remote-drawer-body-${secId}`);
        if (secEl) secEl.classList.toggle("is-collapsed", !isOpen);
        if (btnEl) btnEl.setAttribute("aria-expanded", isOpen ? "true" : "false");
        if (bodyEl) bodyEl.hidden = !isOpen;
    });
}

function _updateRemoteDrawerStatusPill(isActive, clientsCount) {
    const badgeEl = document.getElementById("remote-drawer-connected-badge");
    if (!badgeEl) return;
    const n = Math.max(0, parseInt(clientsCount || 0, 10) || 0);
    badgeEl.classList.toggle("is-off", !isActive);
    badgeEl.classList.toggle("is-ready", Boolean(isActive && n === 0));
    badgeEl.classList.toggle("is-connected", Boolean(isActive && n > 0));
    if (!isActive) {
        badgeEl.setAttribute("data-i18n", "remote.drawer.badgeOff");
        badgeEl.textContent = _fwTr("remote.drawer.badgeOff", "Arrêtée");
    } else if (n === 0) {
        badgeEl.setAttribute("data-i18n", "remote.drawer.badgeReady");
        badgeEl.textContent = _fwTr("remote.drawer.badgeReady", "Prête");
    } else {
        badgeEl.removeAttribute("data-i18n");
        const key = n === 1 ? "remote.drawer.badgeConnectedSingular" : "remote.drawer.badgeConnectedPlural";
        const fb = n === 1 ? "{n} connecté" : "{n} connectés";
        badgeEl.textContent = _fwTr(key, fb, { n });
    }
}

function _syncDrawerQrAccordionUI(isActive) {
    const qrCard = document.getElementById("remote-drawer-qr-card");
    const qrSvgBox = document.getElementById("remote-drawer-qr-svg");
    const qrToggleBtn = document.getElementById("btn-drawer-qr-toggle");
    const hasQr = Boolean(qrSvgBox && qrSvgBox.innerHTML.trim());
    const showQr = Boolean(isActive && hasQr && _drawerQrExpanded);
    if (qrToggleBtn) {
        qrToggleBtn.disabled = !isActive || !hasQr;
        qrToggleBtn.setAttribute("aria-expanded", showQr ? "true" : "false");
    }
    if (qrCard) {
        qrCard.hidden = !showQr;
    }
}

function _syncMaxQueueStepperUI(rawVal) {
    const val = Math.max(1, Math.min(10, parseInt(rawVal != null ? rawVal : "3", 10) || 3));
    ["cfg-remote-max-queue", "drawer-remote-max-queue"].forEach((id) => {
        const inp = document.getElementById(id);
        if (inp && document.activeElement !== inp) {
            inp.value = String(val);
        }
        document.querySelectorAll(`.remote-stepper-btn[data-stepper-target="${id}"]`).forEach((btn) => {
            const delta = parseInt(btn.getAttribute("data-stepper-delta") || "0", 10);
            btn.disabled = (delta < 0 && val <= 1) || (delta > 0 && val >= 10);
        });
    });
    return val;
}

function _syncRemoteDrawerPowerUI(isActive, status) {
    const pilotCard = document.getElementById("remote-drawer-pilot-card");
    const pilotStatus = document.getElementById("remote-drawer-pilot-status");
    const pilotSwitch = document.getElementById("btn-drawer-pilot-switch");
    const pilotControls = document.getElementById("remote-drawer-pilot-controls");
    const stoppedBanner = document.getElementById("remote-drawer-stopped-banner");
    const qrSvgBox = document.getElementById("remote-drawer-qr-svg");
    const drawerUrlEl = document.getElementById("remote-drawer-lan-url");
    const drawerPinEl = document.getElementById("remote-drawer-pin");
    const drawerActNotifEl = document.getElementById("drawer-remote-activity-notifs");
    const drawerRegenBtn = document.getElementById("btn-drawer-regen-pin");
    const drawerDisconnectBtn = document.getElementById("btn-drawer-disconnect-guests");
    const drawerGuestsEmpty = document.getElementById("remote-drawer-guests-empty");
    const drawerToggleBtn = document.getElementById("btn-drawer-toggle-remote");
    const drawerToggleLbl = document.getElementById("label-drawer-toggle-remote");

    const clientsCount = (status && status.connected_clients != null)
        ? Math.max(0, parseInt(status.connected_clients, 10) || 0)
        : (window.RemoteBridge && isActive ? Math.max(0, parseInt(window.RemoteBridge.connectedClients || 0, 10) || 0) : 0);

    if (!isActive) {
        _drawerQrExpanded = false;
        _drawerQrAutoOpenedOnce = false;
        _lastDrawerGuestsCount = 0;
    }

    if (pilotCard) pilotCard.classList.toggle("is-active", Boolean(isActive));
    if (pilotStatus) {
        const subKey = isActive ? "remote.drawer.pilotOnSub" : "remote.drawer.pilotOffSub";
        const subFb = isActive ? "Actif sur le réseau local" : "Inactif";
        pilotStatus.setAttribute("data-i18n", subKey);
        pilotStatus.textContent = _fwTr(subKey, subFb);
    }
    if (pilotSwitch) {
        pilotSwitch.classList.toggle("active", Boolean(isActive));
        pilotSwitch.setAttribute("aria-pressed", isActive ? "true" : "false");
        const swKey = isActive ? "remote.drawer.switchOn" : "remote.drawer.switchOff";
        const swFb = isActive ? "ACTIF" : "ARRÊT";
        pilotSwitch.setAttribute("data-i18n", swKey);
        pilotSwitch.textContent = _fwTr(swKey, swFb);
    }

    if (stoppedBanner) stoppedBanner.style.display = isActive ? "none" : "block";
    if (pilotControls) pilotControls.style.display = isActive ? "flex" : "none";

    if (status && typeof status === "object") {
        if (qrSvgBox) {
            if (isActive && status.qr_svg) {
                qrSvgBox.innerHTML = status.qr_svg;
            } else if (!isActive) {
                qrSvgBox.innerHTML = "";
            }
        }
        if (drawerUrlEl && status.url) {
            drawerUrlEl.textContent = String(status.url);
        }
        if (drawerActNotifEl && typeof status.remote_activity_notifications === "boolean") {
            drawerActNotifEl.checked = status.remote_activity_notifications;
        }
        if (drawerToggleBtn && status.port) {
            drawerToggleBtn.dataset.remotePort = String(status.port);
        }
        if (drawerPinEl) {
            const cleanPin = isActive && status.pin ? String(status.pin) : "";
            drawerPinEl.dataset.pin = cleanPin;
            drawerPinEl.disabled = !cleanPin;
            if (!drawerPinEl.classList.contains("is-copied")) {
                drawerPinEl.textContent = cleanPin || "—";
            }
        }
        if (Array.isArray(status.guests)) {
            _lastDrawerGuestsCount = status.guests.length;
        }
    } else if (!isActive && drawerPinEl) {
        drawerPinEl.dataset.pin = "";
        drawerPinEl.disabled = true;
        drawerPinEl.classList.remove("is-copied");
        drawerPinEl.textContent = "—";
    }

    _updateRemoteDrawerStatusPill(isActive, clientsCount);

    const hasQr = Boolean(qrSvgBox && qrSvgBox.innerHTML.trim());
    if (isActive && !_drawerQrAutoOpenedOnce && hasQr) {
        _drawerQrExpanded = (clientsCount === 0);
        _drawerQrAutoOpenedOnce = true;
    }
    _syncDrawerQrAccordionUI(isActive);

    if (drawerRegenBtn) drawerRegenBtn.disabled = !isActive;
    if (drawerDisconnectBtn) {
        drawerDisconnectBtn.style.display = (isActive && _lastDrawerGuestsCount > 0) ? "inline-flex" : "none";
    }
    if (!isActive && drawerGuestsEmpty) {
        drawerGuestsEmpty.style.display = "none";
    } else if (isActive && drawerGuestsEmpty) {
        const gList = document.getElementById("remote-drawer-guests-list");
        drawerGuestsEmpty.style.display = (!gList || gList.children.length === 0) ? "block" : "none";
    }
    if (drawerToggleBtn) {
        drawerToggleBtn.dataset.remoteActive = isActive ? "1" : "0";
        drawerToggleBtn.classList.toggle("btn-primary", !isActive);
        drawerToggleBtn.classList.toggle("btn-danger-subtle", isActive);
        const nextLbl = isActive
            ? _fwTr("remote.drawer.disableRemoteBtn", "Désactiver la Remote")
            : _fwTr("remote.drawer.enableRemoteBtn", "Activer la Remote");
        if (drawerToggleLbl) {
            drawerToggleLbl.setAttribute("data-i18n", isActive ? "remote.drawer.disableRemoteBtn" : "remote.drawer.enableRemoteBtn");
            drawerToggleLbl.textContent = nextLbl;
        } else {
            drawerToggleBtn.textContent = nextLbl;
        }
    }
}

function renderRemoteLanStatusUI(status) {
    if (!status || typeof status !== "object") return;
    const enabledEl = document.getElementById("cfg-remote-enabled");
    const portEl = document.getElementById("cfg-remote-port");
    const detailsEl = document.getElementById("remote-lan-details");
    const qrEl = document.getElementById("remote-qr-container");
    const urlEl = document.getElementById("remote-lan-url");
    const pinEl = document.getElementById("remote-lan-pin");
    const countEl = document.getElementById("remote-connected-count");
    const instInput = document.getElementById("cfg-remote-instance-name");
    const instBadge = document.getElementById("remote-instance-id-badge");

    if (instInput && status.instance_name && document.activeElement !== instInput) {
        instInput.value = String(status.instance_name);
    }
    if (instBadge && status.instance_id) {
        instBadge.textContent = `#${status.instance_id}`;
    }
    const actNotifEl = document.getElementById("cfg-remote-activity-notifs");
    if (typeof status.remote_activity_notifications === "boolean") {
        window.remoteActivityNotificationsEnabled = status.remote_activity_notifications;
        if (actNotifEl) actNotifEl.checked = status.remote_activity_notifications;
    }

    const isActive = Boolean(status.enabled && status.running);
    if (enabledEl) enabledEl.checked = Boolean(status.enabled);
    if (portEl && status.port) portEl.value = String(status.port);
    if (detailsEl) detailsEl.style.display = isActive ? "block" : "none";
    if (qrEl) {
        if (isActive && status.qr_svg) {
            qrEl.innerHTML = status.qr_svg;
            const svg = qrEl.querySelector("svg");
            if (svg) {
                svg.style.width = "100%";
                svg.style.height = "100%";
            }
        } else {
            qrEl.innerHTML = "";
        }
    }
    if (urlEl && status.url) urlEl.textContent = status.url;
    if (pinEl && status.pin) pinEl.textContent = status.pin;
    if (countEl) countEl.textContent = String(status.connected_clients || 0);

    _syncRemoteDrawerPowerUI(isActive, status);

    if (window.RemoteBridge && typeof window.RemoteBridge.setEnabled === "function") {
        window.RemoteBridge.setEnabled(isActive);
        if (typeof window.RemoteBridge.setConnectedClients === "function") {
            window.RemoteBridge.setConnectedClients(status.connected_clients || 0);
        }
    }

    renderRemoteOwnerUI(status);
    renderRemoteJukeboxUI(status);
    if (Array.isArray(status.pending_requests) && window.RemoteRequestBanner && typeof window.RemoteRequestBanner.syncPendingList === "function") {
        window.RemoteRequestBanner.syncPendingList(status.pending_requests);
    }
    if (window.RemoteDrawer && typeof window.RemoteDrawer.syncVisibility === "function") {
        window.RemoteDrawer.syncVisibility();
    }
}

const REMOTE_GUEST_PERM_META = [
    { key: "volume", i18nKey: "remote.perms.volume", fallback: "Volume" },
    { key: "playback", i18nKey: "remote.perms.playback", fallback: "Lect./Pause" },
    { key: "skip_seek", i18nKey: "remote.perms.skipSeek", fallback: "Suiv./Préc." },
    { key: "direct_play", i18nKey: "remote.perms.directPlay", fallback: "Lecture directe" },
    { key: "radios", i18nKey: "remote.perms.radios", fallback: "Radios" },
    { key: "ambient", i18nKey: "remote.perms.ambient", fallback: "Ambiance" },
    { key: "queue", i18nKey: "remote.perms.queue", fallback: "File" },
    { key: "download", i18nKey: "remote.perms.download", fallback: "Téléchargement" },
    { key: "online", i18nKey: "remote.perms.online", fallback: "En ligne" }
];

let _remotePendingRequestsCache = [];

function _formatPendingMmSs(remainingSec) {
    const s = Math.max(0, Math.ceil(Number(remainingSec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function _buildPendingRequestCard(req) {
    const esc = typeof escapeHtml === "function" ? escapeHtml : (s => String(s || ""));
    const getSvg = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg : () => "";
    const isDl = String(req.kind || "play_now").toLowerCase() === "guest_download";
    const isOnline = String(req.source || "local").toLowerCase() === "online";
    const guestName = String(req.guest_name || req.nickname || "Invité");
    const srcLabel = isOnline
        ? _fwTr("remote.request.sourceOnline", "En ligne")
        : _fwTr("remote.request.sourceLocal", "Local");
    const kindLabel = isDl
        ? _fwTr("remote.request.wantsToDownload", "{name} souhaite télécharger", { name: guestName })
        : _fwTr("remote.request.wantsToPlay", "{name} souhaite jouer maintenant", { name: guestName });
    const remSec = typeof req.remaining_sec === "number"
        ? req.remaining_sec
        : (req.expires_at ? Math.max(0, Math.ceil(Number(req.expires_at) - Date.now() / 1000)) : 600);
    const subParts = [];
    if (req.artist) subParts.push(req.artist);
    if (req.target_type === "album" && Number(req.track_count || 0) > 1) {
        subParts.push(_fwTr("remote.request.albumTracks", "{n} pistes", { n: req.track_count }));
    }
    if (isDl && req.format) {
        subParts.push(String(req.format).toLowerCase() === "mp3" ? _fwTr("remote.download.formatMp3", "MP3 320k") : _fwTr("remote.download.formatOriginal", "Original"));
    }

    const acceptLabel = isDl
        ? _fwTr("remote.request.allowBtn", "Autoriser")
        : _fwTr("remote.request.acceptBtn", "Accepter");
    const queueLabel = _fwTr("remote.request.queueBtn", "Mettre en file");
    const declineLabel = _fwTr("remote.request.declineBtn", "Refuser");

    const card = document.createElement("div");
    card.className = "remote-pending-req-card";
    card.setAttribute("data-request-id", String(req.request_id));
    card.innerHTML = `
        <div class="remote-pending-req-top">
            <div class="remote-pending-req-meta">
                <div class="remote-request-badge-row">
                    <span class="remote-request-badge">${getSvg(isDl ? "import" : "play", 12)} <span>${esc(kindLabel)}</span></span>
                    <span class="remote-req-source-badge${isOnline ? " is-online" : ""}">${esc(srcLabel)}</span>
                </div>
                <div class="remote-pending-req-title">${esc(req.title || "")}</div>
                ${subParts.length ? `<div class="remote-pending-req-sub">${esc(subParts.join(" • "))}</div>` : ""}
            </div>
            <span class="remote-guest-ttl">${esc(_formatPendingMmSs(remSec))}</span>
        </div>
        <div class="remote-pending-req-actions">
            <button type="button" class="btn btn-sm btn-primary btn-remote-pending-resolve" data-request-id="${esc(req.request_id)}" data-decision="accept">
                ${getSvg(isDl ? "check" : "play", 12)} <span>${esc(acceptLabel)}</span>
            </button>
            ${isDl ? "" : `<button type="button" class="btn btn-sm btn-secondary btn-remote-pending-resolve" data-request-id="${esc(req.request_id)}" data-decision="queue">${getSvg("queue", 12)} <span>${esc(queueLabel)}</span></button>`}
            <button type="button" class="btn btn-sm btn-secondary btn-remote-pending-resolve" data-request-id="${esc(req.request_id)}" data-decision="decline">
                ${getSvg("x", 12)} <span>${esc(declineLabel)}</span>
            </button>
        </div>
    `;
    return card;
}

function renderRemotePendingRequestsUI(pendingList) {
    if (Array.isArray(pendingList)) {
        _remotePendingRequestsCache = pendingList.filter((r) => r && r.request_id && (!r.status || r.status === "pending"));
    }
    const sectionEl = document.getElementById("remote-pending-requests-section");
    const countEl = document.getElementById("remote-pending-requests-count");
    const listEl = document.getElementById("remote-pending-requests-list");
    const drawerSectionEl = document.getElementById("remote-drawer-pending-section");
    const drawerCountEl = document.getElementById("remote-drawer-pending-count");
    const drawerListEl = document.getElementById("remote-drawer-pending-list");
    const dotEl = document.getElementById("remote-edge-dot");
    const hasPending = _remotePendingRequestsCache.length > 0;

    if (countEl) countEl.textContent = String(_remotePendingRequestsCache.length);
    if (sectionEl) sectionEl.style.display = hasPending ? "block" : "none";
    if (drawerCountEl) drawerCountEl.textContent = String(_remotePendingRequestsCache.length);
    if (drawerSectionEl) drawerSectionEl.style.display = hasPending ? "block" : "none";
    if (dotEl) dotEl.classList.toggle("has-pending", hasPending);
    if (window.RemoteDrawer && typeof window.RemoteDrawer.syncVisibility === "function") {
        window.RemoteDrawer.syncVisibility();
    }

    [listEl, drawerListEl].forEach((container) => {
        if (!container) return;
        container.innerHTML = "";
        _remotePendingRequestsCache.forEach((req) => {
            container.appendChild(_buildPendingRequestCard(req));
        });
    });
}

function upsertRemotePendingRequestUI(req) {
    if (!req || !req.request_id) return;
    const rid = String(req.request_id);
    _remotePendingRequestsCache = _remotePendingRequestsCache.filter((r) => r && String(r.request_id) !== rid);
    _remotePendingRequestsCache.push(req);
    renderRemotePendingRequestsUI(_remotePendingRequestsCache);
}

function removeRemotePendingRequestUI(requestId) {
    if (!requestId) return;
    const rid = String(requestId);
    _remotePendingRequestsCache = _remotePendingRequestsCache.filter((r) => r && String(r.request_id) !== rid);
    renderRemotePendingRequestsUI(_remotePendingRequestsCache);
}

window.renderRemotePendingRequestsUI = renderRemotePendingRequestsUI;
window.upsertRemotePendingRequestUI = upsertRemotePendingRequestUI;
window.removeRemotePendingRequestUI = removeRemotePendingRequestUI;

function _formatGuestTtlRemaining(remainingSec) {
    const sec = Math.max(0, parseInt(remainingSec || 0, 10) || 0);
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, "0")}m`;
    return `${Math.max(1, mins)}m`;
}

function _buildRemoteGuestCard(g) {
    const esc = typeof escapeHtml === "function" ? escapeHtml : (s => String(s || ""));
    const kickLabel = _fwTr("remote.jukebox.kickBtn", "Expulser");
    const queuedTpl = _fwTr("remote.jukebox.guestQueuedCount", "{n} en file");
    const ttlTpl = _fwTr("remote.jukebox.guestTtlLeft", "Expire dans {t}");
    const row = document.createElement("div");
    row.className = "remote-guest-row remote-guest-card";
    const qCount = Math.max(0, parseInt(g.queued_count || 0, 10) || 0);
    const remSec = typeof g.remaining_sec === "number"
        ? g.remaining_sec
        : (g.expires_at ? Math.max(0, Math.floor(Number(g.expires_at) - Date.now() / 1000)) : 0);
    const ttlBadge = remSec > 0
        ? `<span class="remote-guest-ttl">${esc(ttlTpl.replace("{t}", _formatGuestTtlRemaining(remSec)))}</span>`
        : "";
    const userIco = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("user", 14) : "";
    const xIco = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("x", 13) : "";
    const perms = (g.permissions && typeof g.permissions === "object") ? g.permissions : {};
    const permChips = REMOTE_GUEST_PERM_META.map((pm) => {
        const on = pm.key === "download" ? Boolean(perms[pm.key] === true) : Boolean(perms[pm.key] !== false);
        const lbl = _fwTr(pm.i18nKey, pm.fallback);
        return `<button type="button" class="remote-perm-chip${on ? " is-on" : ""}" data-session-id="${esc(g.session_id)}" data-perm-key="${pm.key}" data-perm-val="${on ? "1" : "0"}" aria-pressed="${on ? "true" : "false"}" title="${esc(lbl)}">${esc(lbl)}</button>`;
    }).join("");

    row.innerHTML = `
        <div class="remote-guest-top">
            <div class="remote-guest-meta">
                ${userIco}
                <span class="remote-guest-name">${esc(g.nickname || "Invité")}</span>
                <span class="remote-guest-queued">${esc(queuedTpl.replace("{n}", String(qCount)))}</span>
                ${ttlBadge}
            </div>
            <button type="button" class="btn-secondary btn-remote-kick-guest" data-session-id="${esc(g.session_id)}" data-nickname="${esc(g.nickname || "")}" style="display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 7px; font-size: 0.76rem; cursor: pointer;">
                ${xIco}
                <span>${esc(kickLabel)}</span>
            </button>
        </div>
        <div class="remote-guest-perms-grid">${permChips}</div>
    `;
    return row;
}

function _buildDrawerGuestAccordionCard(g) {
    const esc = typeof escapeHtml === "function" ? escapeHtml : (s => String(s || ""));
    const sid = String(g.session_id || "");
    const isExpanded = _expandedDrawerGuestIds.has(sid);
    const kickLabel = _fwTr("remote.jukebox.kickBtn", "Expulser");
    const queuedTpl = _fwTr("remote.jukebox.guestQueuedCount", "{n} en file");
    const ttlTpl = _fwTr("remote.jukebox.guestTtlLeft", "Expire dans {t}");
    const qCount = Math.max(0, parseInt(g.queued_count || 0, 10) || 0);
    const remSec = typeof g.remaining_sec === "number"
        ? g.remaining_sec
        : (g.expires_at ? Math.max(0, Math.floor(Number(g.expires_at) - Date.now() / 1000)) : 0);
    const ttlText = remSec > 0 ? ttlTpl.replace("{t}", _formatGuestTtlRemaining(remSec)) : "";
    const xIco = typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("x", 12) : "&times;";
    const perms = (g.permissions && typeof g.permissions === "object") ? g.permissions : {};

    let enabledCount = 0;
    const permChips = REMOTE_GUEST_PERM_META.map((pm) => {
        const on = pm.key === "download" ? Boolean(perms[pm.key] === true) : Boolean(perms[pm.key] !== false);
        if (on) enabledCount += 1;
        const lbl = _fwTr(pm.i18nKey, pm.fallback);
        return `<button type="button" class="remote-perm-chip${on ? " is-on" : ""}" data-session-id="${esc(sid)}" data-perm-key="${pm.key}" data-perm-val="${on ? "1" : "0"}" aria-pressed="${on ? "true" : "false"}" title="${esc(lbl)}">${esc(lbl)}</button>`;
    }).join("");

    const summaryText = _fwTr("remote.drawer.permsSummary", "{on}/{total} droits", {
        on: enabledCount,
        total: REMOTE_GUEST_PERM_META.length
    });

    const card = document.createElement("div");
    card.className = `remote-drawer-guest-accordion${isExpanded ? " is-expanded" : ""}`;
    card.setAttribute("data-session-id", sid);
    card.innerHTML = `
        <div class="remote-drawer-guest-header">
            <button type="button" class="remote-guest-accordion-toggle" data-session-id="${esc(sid)}" aria-expanded="${isExpanded ? "true" : "false"}">
                <svg class="remote-triangle-icon" viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
                    <path d="M3.2 2 L9.2 6 L3.2 10 Z" fill="currentColor"/>
                </svg>
                <span class="remote-guest-name">${esc(g.nickname || "Invité")}</span>
                <span class="remote-guest-queued">${esc(queuedTpl.replace("{n}", String(qCount)))}</span>
                <span class="remote-guest-perms-summary" data-session-id="${esc(sid)}">${esc(summaryText)}</span>
            </button>
            <button type="button" class="btn-queue-remove btn-remote-kick-guest" data-session-id="${esc(sid)}" data-nickname="${esc(g.nickname || "")}" title="${esc(kickLabel)}" aria-label="${esc(kickLabel)}">
                ${xIco || "&times;"}
            </button>
        </div>
        <div class="remote-guest-accordion-body"${isExpanded ? "" : " hidden"}>
            ${ttlText ? `<div class="remote-guest-ttl-row"><span class="remote-guest-ttl">${esc(ttlText)}</span></div>` : ""}
            <div class="remote-guest-perms-grid">${permChips}</div>
        </div>
    `;
    return card;
}

function renderRemoteJukeboxUI(status) {
    if (!status || typeof status !== "object") return;
    const onlyEl = document.getElementById("cfg-remote-jukebox-only");
    const maxEl = document.getElementById("cfg-remote-max-queue");
    const countBadge = document.getElementById("remote-guests-count-badge");
    const emptyEl = document.getElementById("remote-guests-empty");
    const listEl = document.getElementById("remote-guests-list");
    const drawerOnlyEl = document.getElementById("drawer-remote-jukebox-only");
    const drawerMaxEl = document.getElementById("drawer-remote-max-queue");
    const drawerGuestsMeta = document.getElementById("remote-drawer-guests-meta");
    const drawerEmptyEl = document.getElementById("remote-drawer-guests-empty");
    const drawerListEl = document.getElementById("remote-drawer-guests-list");
    const drawerDisconnectBtn = document.getElementById("btn-drawer-disconnect-guests");

    if (typeof status.remote_guest_jukebox_only === "boolean") {
        if (onlyEl) onlyEl.checked = status.remote_guest_jukebox_only;
        if (drawerOnlyEl) drawerOnlyEl.checked = status.remote_guest_jukebox_only;
    }
    if (status.remote_guest_max_queue != null) {
        if (maxEl) maxEl.value = String(status.remote_guest_max_queue);
        if (drawerMaxEl) drawerMaxEl.value = String(status.remote_guest_max_queue);
        _syncMaxQueueStepperUI(status.remote_guest_max_queue);
    }

    if (Array.isArray(status.pending_requests)) {
        renderRemotePendingRequestsUI(status.pending_requests);
    }

    const guests = Array.isArray(status.guests) ? status.guests : null;
    if (!guests) return;

    _lastDrawerGuestsCount = guests.length;
    const liveIds = new Set(guests.map((g) => (g && g.session_id ? String(g.session_id) : "")));
    Array.from(_expandedDrawerGuestIds).forEach((sid) => {
        if (!liveIds.has(sid)) _expandedDrawerGuestIds.delete(sid);
    });

    if (countBadge) {
        const key = guests.length === 1 ? "remote.jukebox.guestCountSingular" : "remote.jukebox.guestCountPlural";
        const fb = guests.length === 1 ? "{n} invité" : "{n} invités";
        countBadge.textContent = _fwTr(key, fb, { n: guests.length });
    }
    if (drawerGuestsMeta) {
        drawerGuestsMeta.textContent = String(guests.length);
    }
    const bridgeActive = Boolean(window.RemoteBridge && window.RemoteBridge.enabled);
    if (drawerDisconnectBtn) {
        drawerDisconnectBtn.style.display = (bridgeActive && guests.length > 0) ? "inline-flex" : "none";
    }
    if (emptyEl) emptyEl.style.display = guests.length === 0 ? "block" : "none";
    if (drawerEmptyEl) drawerEmptyEl.style.display = (bridgeActive && guests.length === 0) ? "block" : "none";

    if (listEl) {
        listEl.innerHTML = "";
        guests.forEach((g) => {
            if (!g || !g.session_id) return;
            listEl.appendChild(_buildRemoteGuestCard(g));
        });
    }
    if (drawerListEl) {
        drawerListEl.innerHTML = "";
        guests.forEach((g) => {
            if (!g || !g.session_id) return;
            drawerListEl.appendChild(_buildDrawerGuestAccordionCard(g));
        });
    }
}
window.renderRemoteJukeboxUI = renderRemoteJukeboxUI;

let _remoteActivityLogEntries = [];

function _formatActivityClock(tsSec) {
    try {
        const d = tsSec ? new Date(Number(tsSec) * 1000) : new Date();
        return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    } catch (e) {
        return "--:--:--";
    }
}

function _buildRemoteActivityRow(entry) {
    const esc = typeof escapeHtml === "function" ? escapeHtml : (s => String(s || ""));
    const fmt = typeof window.formatRemoteActivityEntry === "function"
        ? window.formatRemoteActivityEntry(entry)
        : {
            iconSvg: "",
            isOwner: entry.actor_role === "owner",
            actorLabel: entry.actor_name || "Invité",
            actionText: entry.action || ""
        };
    const row = document.createElement("div");
    row.className = "remote-activity-log-row";
    if (entry.id) row.setAttribute("data-activity-id", String(entry.id));
    row.innerHTML = `
        <span class="remote-activity-time">${esc(_formatActivityClock(entry.timestamp))}</span>
        <span class="remote-activity-log-icon" aria-hidden="true">${fmt.iconSvg}</span>
        <span class="remote-activity-actor-pill${fmt.isOwner ? " is-owner" : ""}">${esc(fmt.actorLabel)}</span>
        <span class="remote-activity-log-text" title="${esc(fmt.actionText)}">${esc(fmt.actionText)}</span>
    `;
    return row;
}

function renderRemoteActivityLogUI(entries) {
    if (Array.isArray(entries)) {
        _remoteActivityLogEntries = entries.slice(0, 100);
    }
    const listEl = document.getElementById("remote-activity-log-list");
    const emptyEl = document.getElementById("remote-activity-log-empty");
    const countEl = document.getElementById("remote-activity-log-count");
    const drawerListEl = document.getElementById("remote-drawer-activity-list");
    const drawerEmptyEl = document.getElementById("remote-drawer-activity-empty");
    const drawerCountEl = document.getElementById("remote-drawer-activity-count");

    if (countEl) countEl.textContent = String(_remoteActivityLogEntries.length);
    if (emptyEl) emptyEl.style.display = _remoteActivityLogEntries.length === 0 ? "block" : "none";
    if (drawerCountEl) drawerCountEl.textContent = String(_remoteActivityLogEntries.length);
    if (drawerEmptyEl) drawerEmptyEl.style.display = _remoteActivityLogEntries.length === 0 ? "block" : "none";

    [listEl, drawerListEl].forEach((container) => {
        if (!container) return;
        container.innerHTML = "";
        _remoteActivityLogEntries.forEach((entry) => {
            if (!entry || typeof entry !== "object") return;
            container.appendChild(_buildRemoteActivityRow(entry));
        });
    });
}

function appendRemoteActivityLogEntry(entry) {
    if (!entry || typeof entry !== "object") return;
    if (entry.id) {
        const idx = _remoteActivityLogEntries.findIndex((x) => x && x.id === entry.id);
        if (idx >= 0) {
            _remoteActivityLogEntries.splice(idx, 1);
        }
    }
    _remoteActivityLogEntries.unshift(entry);
    if (_remoteActivityLogEntries.length > 100) {
        _remoteActivityLogEntries = _remoteActivityLogEntries.slice(0, 100);
    }
    renderRemoteActivityLogUI(_remoteActivityLogEntries);
}

async function refreshRemoteActivityLog() {
    try {
        const res = await fetch("/api/remote/activity-log");
        if (!res.ok) return null;
        const data = await res.json();
        if (data && Array.isArray(data.entries)) {
            renderRemoteActivityLogUI(data.entries);
        }
        return data;
    } catch (e) {
        return null;
    }
}

window.renderRemoteActivityLogUI = renderRemoteActivityLogUI;
window.appendRemoteActivityLogEntry = appendRemoteActivityLogEntry;
window.refreshRemoteActivityLog = refreshRemoteActivityLog;

function renderRemoteOwnerUI(status) {
    if (!status || typeof status !== "object") return;
    const badgeEl = document.getElementById("remote-owner-status-badge");
    const saveLbl = document.getElementById("label-remote-owner-pin-save");
    const revokeBtn = document.getElementById("btn-remote-owner-revoke");
    const clearBtn = document.getElementById("btn-remote-owner-clear");

    const configured = Boolean(status.owner_pin_configured);
    const tokensCount = Math.max(0, parseInt(status.owner_tokens_count || 0, 10) || 0);

    if (badgeEl) {
        if (configured) {
            badgeEl.textContent = _fwTr(
                "remote.owner.statusConfigured",
                "Configuré — {n} appareil(s) mémorisé(s)",
                { n: tokensCount }
            );
            badgeEl.style.color = "#10b981";
        } else {
            badgeEl.textContent = _fwTr("remote.owner.statusUnset", "Non configuré");
            badgeEl.style.color = "var(--text-secondary)";
        }
    }
    if (saveLbl) {
        saveLbl.textContent = configured
            ? _fwTr("remote.owner.updateBtn", "Modifier le PIN")
            : _fwTr("remote.owner.saveBtn", "Enregistrer le PIN");
    }
    if (revokeBtn) {
        revokeBtn.style.display = tokensCount > 0 ? "inline-flex" : "none";
    }
    if (clearBtn) {
        clearBtn.style.display = configured ? "inline-flex" : "none";
    }
}

async function refreshRemoteLanStatus() {
    try {
        const res = await fetch("/api/remote/status");
        if (!res.ok) return null;
        const data = await res.json();
        renderRemoteLanStatusUI(data);
        return data;
    } catch (e) {
        return null;
    }
}

const RemoteDrawer = {
    _open: false,
    openedByEdge: false,

    isOpen() {
        return this._open;
    },

    syncVisibility() {
        const trigger = document.getElementById("remote-edge-trigger");
        const handle = document.getElementById("remote-edge-handle");
        const countEl = document.getElementById("remote-edge-count");
        const dotEl = document.getElementById("remote-edge-dot");
        const bridge = window.RemoteBridge;
        const isEnabled = Boolean(bridge && bridge.enabled);
        const count = (bridge && isEnabled) ? Math.max(0, parseInt(bridge.connectedClients || 0, 10) || 0) : 0;
        const hasPending = isEnabled && Array.isArray(_remotePendingRequestsCache) && _remotePendingRequestsCache.length > 0;

        if (trigger) {
            trigger.removeAttribute("hidden");
            trigger.classList.add("is-active");
        }
        if (handle) {
            handle.disabled = false;
            handle.setAttribute("aria-expanded", this._open ? "true" : "false");
        }
        if (countEl) {
            countEl.textContent = String(count);
            if (isEnabled && count > 0) {
                countEl.removeAttribute("hidden");
            } else {
                countEl.setAttribute("hidden", "");
            }
        }
        _updateRemoteDrawerStatusPill(isEnabled, count);
        if (dotEl) {
            dotEl.classList.toggle("has-pending", hasPending);
            dotEl.classList.toggle("is-off", !isEnabled);
            dotEl.classList.toggle("is-ready", isEnabled && count === 0 && !hasPending);
            dotEl.classList.toggle("is-connected", isEnabled && count > 0 && !hasPending);
        }
        _syncRemoteDrawerPowerUI(isEnabled, null);
        return true;
    },

    open(opts = {}) {
        if (window.AudioPlayer && typeof window.AudioPlayer.closeQueueDrawer === "function" && window.AudioPlayer.isQueueDrawerOpen) {
            window.AudioPlayer.closeQueueDrawer();
        }
        if (this._closeHideTimer) {
            clearTimeout(this._closeHideTimer);
            this._closeHideTimer = null;
        }
        if (this._openRafId) {
            cancelAnimationFrame(this._openRafId);
            this._openRafId = null;
        }
        this._open = true;
        this.openedByEdge = Boolean(opts && opts.openedByEdge === true);
        if (window.FullscreenEdgeDrawers && typeof window.FullscreenEdgeDrawers.onDrawerOpened === "function") {
            window.FullscreenEdgeDrawers.onDrawerOpened("left", this.openedByEdge);
        }
        document.body.classList.add("remote-drawer-open");
        const handle = document.getElementById("remote-edge-handle");
        if (handle) handle.setAttribute("aria-expanded", "true");
        const backdrop = document.getElementById("remote-drawer-backdrop");
        const drawer = document.getElementById("remote-drawer");
        if (backdrop) {
            backdrop.style.display = "block";
        }
        if (drawer) {
            if (!drawer._iconsHydrated && typeof window.hydrateUiIcons === "function") {
                window.hydrateUiIcons(drawer);
                drawer._iconsHydrated = true;
            }
            drawer.style.display = "flex";
            // Commit synchrone de la position fermée (translate3d(-100%, 0, 0)) avant de lancer la transition GPU
            void drawer.offsetWidth;
        }
        if (window.PartyLock && typeof window.PartyLock.updateUI === "function") {
            window.PartyLock.updateUI();
        }
        this._openRafId = requestAnimationFrame(() => {
            this._openRafId = null;
            if (!this._open) return;
            if (backdrop) backdrop.classList.add("active");
            if (drawer) drawer.classList.add("open");
        });
        refreshRemoteLanStatus();
        refreshRemoteActivityLog();
    },

    close() {
        if (this._openRafId) {
            cancelAnimationFrame(this._openRafId);
            this._openRafId = null;
        }
        if (this._closeHideTimer) {
            clearTimeout(this._closeHideTimer);
            this._closeHideTimer = null;
        }
        this._open = false;
        this.openedByEdge = false;
        if (window.FullscreenEdgeDrawers && typeof window.FullscreenEdgeDrawers.onDrawerClosed === "function") {
            window.FullscreenEdgeDrawers.onDrawerClosed("left");
        }
        document.body.classList.remove("remote-drawer-open");
        const handle = document.getElementById("remote-edge-handle");
        if (handle) handle.setAttribute("aria-expanded", "false");
        const backdrop = document.getElementById("remote-drawer-backdrop");
        const drawer = document.getElementById("remote-drawer");
        if (backdrop) backdrop.classList.remove("active");
        if (drawer) drawer.classList.remove("open");
        this._closeHideTimer = setTimeout(() => {
            this._closeHideTimer = null;
            if (this._open) return;
            if (backdrop) backdrop.style.display = "none";
            if (drawer) drawer.style.display = "none";
        }, 360);
    },

    toggle() {
        if (this._open) {
            this.close();
        } else {
            this.open({ openedByEdge: false });
        }
    }
};
window.RemoteDrawer = RemoteDrawer;

function setupLanRemoteControls() {
    const toggleEl = document.getElementById("cfg-remote-enabled");
    const portEl = document.getElementById("cfg-remote-port");
    const regenBtn = document.getElementById("btn-remote-regen-pin");
    const discBtn = document.getElementById("btn-remote-disconnect-all");

    if (toggleEl && !toggleEl._soundstashBound) {
        toggleEl._soundstashBound = true;
        toggleEl.addEventListener("change", async () => {
            const wantOn = Boolean(toggleEl.checked);
            const portVal = parseInt(portEl ? portEl.value : "8766", 10) || 8766;
            try {
                const res = await fetch("/api/remote/toggle", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ enabled: wantOn, port: portVal })
                });
                const data = await res.json();
                renderRemoteLanStatusUI(data);
                refreshRemoteFirewallStatus().catch(() => {});
                if (data.last_error && wantOn && typeof showToast === "function") {
                    showToast(data.last_error, "warning");
                }
            } catch (e) {
                toggleEl.checked = !wantOn;
            }
        });
    }

    if (regenBtn && !regenBtn._soundstashBound) {
        regenBtn._soundstashBound = true;
        regenBtn.addEventListener("click", async () => {
            try {
                const res = await fetch("/api/remote/regenerate-pin", { method: "POST" });
                if (res.ok) {
                    const data = await res.json();
                    renderRemoteLanStatusUI(data);
                    const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
                    if (typeof showToast === "function") {
                        showToast(tk ? tk("remote.settings.pinRegenToast") : "Nouveau code PIN généré. Appareils déconnectés.", "info");
                    }
                }
            } catch (e) {}
        });
    }

    if (discBtn && !discBtn._soundstashBound) {
        discBtn._soundstashBound = true;
        discBtn.addEventListener("click", async () => {
            try {
                const res = await fetch("/api/remote/disconnect-all", { method: "POST" });
                if (res.ok) {
                    const data = await res.json();
                    renderRemoteLanStatusUI(data);
                    const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
                    if (typeof showToast === "function") {
                        showToast(tk ? tk("remote.settings.disconnectToast") : "Tous les appareils mobiles ont été déconnectés.", "info");
                    }
                }
            } catch (e) {}
        });
    }

    if (portEl && !portEl._soundstashFwBound) {
        portEl._soundstashFwBound = true;
        portEl.addEventListener("change", () => {
            refreshRemoteFirewallStatus().catch(() => {});
        });
    }

    const jbOnlyEl = document.getElementById("cfg-remote-jukebox-only");
    const jbMaxEl = document.getElementById("cfg-remote-max-queue");
    const jbApplyAllBtn = document.getElementById("btn-remote-jukebox-apply-all");
    const guestsListEl = document.getElementById("remote-guests-list");
    const instInputEl = document.getElementById("cfg-remote-instance-name");
    const instSaveBtn = document.getElementById("btn-remote-instance-save");
    const instFbEl = document.getElementById("remote-instance-feedback");

    if (instSaveBtn && instInputEl && !instSaveBtn._soundstashBound) {
        instSaveBtn._soundstashBound = true;
        instSaveBtn.addEventListener("click", async () => {
            const rawName = String(instInputEl.value || "").trim();
            if (rawName.length < 2 || rawName.length > 32) {
                if (instFbEl) {
                    instFbEl.style.display = "block";
                    instFbEl.style.color = "#f59e0b";
                    instFbEl.textContent = _fwTr("remote.instance.invalidName", "Le nom doit contenir entre 2 et 32 caractères.");
                }
                return;
            }
            instSaveBtn.disabled = true;
            try {
                const res = await fetch("/api/remote/instance-name", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ instance_name: rawName })
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) {
                    if (instFbEl) {
                        instFbEl.style.display = "block";
                        instFbEl.style.color = "#ef4444";
                        instFbEl.textContent = data.detail || _fwTr("remote.instance.saveError", "Impossible d'enregistrer le nom.");
                    }
                    return;
                }
                renderRemoteLanStatusUI(data);
                const okMsg = _fwTr("remote.instance.savedToast", "Nom de machine mis à jour.");
                if (instFbEl) {
                    instFbEl.style.display = "block";
                    instFbEl.style.color = "#10b981";
                    instFbEl.textContent = okMsg;
                }
                if (typeof showToast === "function") showToast(okMsg, "success");
            } catch (e) {
                if (instFbEl) {
                    instFbEl.style.display = "block";
                    instFbEl.style.color = "#ef4444";
                    instFbEl.textContent = _fwTr("remote.instance.saveError", "Impossible d'enregistrer le nom.");
                }
            } finally {
                instSaveBtn.disabled = false;
            }
        });
    }

    async function _saveJukeboxSettings(applyToExisting = false) {
        const onlyVal = jbOnlyEl ? Boolean(jbOnlyEl.checked) : false;
        const maxVal = _syncMaxQueueStepperUI(jbMaxEl ? jbMaxEl.value : "3");
        if (jbMaxEl) jbMaxEl.value = String(maxVal);
        const drawerMaxInput = document.getElementById("drawer-remote-max-queue");
        if (drawerMaxInput) drawerMaxInput.value = String(maxVal);
        try {
            const res = await fetch("/api/remote/jukebox-settings", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    guest_jukebox_only: onlyVal,
                    guest_max_queue: maxVal,
                    apply_to_existing: Boolean(applyToExisting)
                })
            });
            if (res.ok) {
                const st = await res.json();
                renderRemoteJukeboxUI(st);
                if (applyToExisting && typeof showToast === "function") {
                    showToast(_fwTr("remote.jukebox.appliedAllToast", "Profil appliqué à tous les invités connectés."), "success");
                }
            }
        } catch (e) {}
    }

    if (jbOnlyEl && !jbOnlyEl._soundstashBound) {
        jbOnlyEl._soundstashBound = true;
        jbOnlyEl.addEventListener("change", () => _saveJukeboxSettings(false));
    }
    if (jbMaxEl && !jbMaxEl._soundstashBound) {
        jbMaxEl._soundstashBound = true;
        jbMaxEl.addEventListener("change", () => _saveJukeboxSettings(false));
    }
    if (jbApplyAllBtn && !jbApplyAllBtn._soundstashBound) {
        jbApplyAllBtn._soundstashBound = true;
        jbApplyAllBtn.addEventListener("click", () => _saveJukeboxSettings(true));
    }

    const actNotifToggle = document.getElementById("cfg-remote-activity-notifs");
    const actClearBtn = document.getElementById("btn-remote-activity-clear");
    if (actNotifToggle && !actNotifToggle._soundstashBound) {
        actNotifToggle._soundstashBound = true;
        actNotifToggle.addEventListener("change", async () => {
            const wantOn = Boolean(actNotifToggle.checked);
            window.remoteActivityNotificationsEnabled = wantOn;
            try {
                const res = await fetch("/api/remote/activity-notifications", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ enabled: wantOn })
                });
                if (res.ok) {
                    const st = await res.json();
                    renderRemoteLanStatusUI(st);
                }
            } catch (e) {}
        });
    }
    if (actClearBtn && !actClearBtn._soundstashBound) {
        actClearBtn._soundstashBound = true;
        actClearBtn.addEventListener("click", async () => {
            actClearBtn.disabled = true;
            try {
                const res = await fetch("/api/remote/activity-log/clear", { method: "POST" });
                if (res.ok) {
                    renderRemoteActivityLogUI([]);
                }
            } catch (e) {
            } finally {
                actClearBtn.disabled = false;
            }
        });
    }
    function _runWithPartyLockGuard(actionFn, onCancelFn) {
        if (window.isPartyLockActive && window.PartyLock && typeof window.PartyLock.requestUnlock === "function") {
            if (typeof onCancelFn === "function") onCancelFn();
            window.PartyLock.requestUnlock("Déverrouillez le Mode Soirée pour modifier les réglages Télécommande.", actionFn);
            return;
        }
        if (typeof actionFn === "function") actionFn();
    }

    function _bindPendingListClick(el) {
        if (!el || el._soundstashBound) return;
        el._soundstashBound = true;
        el.addEventListener("click", (ev) => {
            const btn = ev.target && ev.target.closest ? ev.target.closest(".btn-remote-pending-resolve") : null;
            if (!btn) return;
            const rid = btn.getAttribute("data-request-id");
            const dec = btn.getAttribute("data-decision");
            if (!rid || !dec) return;
            const peerBtns = el.querySelectorAll('.btn-remote-pending-resolve[data-request-id="' + CSS.escape(rid) + '"]');
            if (Array.from(peerBtns).some((b) => b.disabled)) return;
            _runWithPartyLockGuard(async () => {
                const lockedBtns = el.querySelectorAll('.btn-remote-pending-resolve[data-request-id="' + CSS.escape(rid) + '"]');
                if (Array.from(lockedBtns).some((b) => b.disabled)) return;
                lockedBtns.forEach((b) => { b.disabled = true; });
                try {
                    const res = await fetch(`/api/remote/requests/${encodeURIComponent(rid)}/resolve`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ decision: dec })
                    });
                    if (res.ok || res.status === 404 || res.status === 409) {
                        removeRemotePendingRequestUI(rid);
                        if (window.RemoteRequestBanner && typeof window.RemoteRequestBanner.dismissRequest === "function") {
                            window.RemoteRequestBanner.dismissRequest(rid);
                        }
                    }
                } catch (e) {
                } finally {
                    lockedBtns.forEach((b) => { b.disabled = false; });
                }
            });
        });
    }
    _bindPendingListClick(document.getElementById("remote-pending-requests-list"));
    _bindPendingListClick(document.getElementById("remote-drawer-pending-list"));

    function _bindGuestsListClick(el) {
        if (!el || el._soundstashBound) return;
        el._soundstashBound = true;
        el.addEventListener("click", async (ev) => {
            const accBtn = ev.target && ev.target.closest ? ev.target.closest(".remote-guest-accordion-toggle") : null;
            if (accBtn) {
                const sid = String(accBtn.getAttribute("data-session-id") || "");
                const card = accBtn.closest(".remote-drawer-guest-accordion");
                const body = card ? card.querySelector(".remote-guest-accordion-body") : null;
                if (!sid || !card || !body) return;
                const nextExpanded = !_expandedDrawerGuestIds.has(sid);
                if (nextExpanded) {
                    _expandedDrawerGuestIds.add(sid);
                } else {
                    _expandedDrawerGuestIds.delete(sid);
                }
                accBtn.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
                card.classList.toggle("is-expanded", nextExpanded);
                body.hidden = !nextExpanded;
                return;
            }
            const permBtn = ev.target && ev.target.closest ? ev.target.closest(".remote-perm-chip") : null;
            if (permBtn) {
                const sid = permBtn.getAttribute("data-session-id");
                const pKey = permBtn.getAttribute("data-perm-key");
                const nextVal = permBtn.getAttribute("data-perm-val") !== "1";
                if (!sid || !pKey) return;
                _runWithPartyLockGuard(async () => {
                    permBtn.disabled = true;
                    try {
                        const res = await fetch(`/api/remote/guests/${encodeURIComponent(sid)}/permissions`, {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ [pKey]: nextVal })
                        });
                        if (res.ok) {
                            document.querySelectorAll(".remote-perm-chip").forEach((chip) => {
                                if (chip.getAttribute("data-session-id") === sid && chip.getAttribute("data-perm-key") === pKey) {
                                    chip.setAttribute("data-perm-val", nextVal ? "1" : "0");
                                    chip.setAttribute("aria-pressed", nextVal ? "true" : "false");
                                    chip.classList.toggle("is-on", nextVal);
                                }
                            });
                            const drawerChips = Array.from(document.querySelectorAll("#remote-drawer-guests-list .remote-perm-chip")).filter(
                                (c) => c.getAttribute("data-session-id") === sid
                            );
                            if (drawerChips.length > 0) {
                                const onCount = drawerChips.filter((c) => c.getAttribute("data-perm-val") === "1").length;
                                document.querySelectorAll("#remote-drawer-guests-list .remote-guest-perms-summary").forEach((sumEl) => {
                                    if (sumEl.getAttribute("data-session-id") === sid) {
                                        sumEl.textContent = _fwTr("remote.drawer.permsSummary", "{on}/{total} droits", {
                                            on: onCount,
                                            total: REMOTE_GUEST_PERM_META.length
                                        });
                                    }
                                });
                            }
                        }
                    } catch (e) {
                    } finally {
                        permBtn.disabled = false;
                    }
                });
                return;
            }
            const btn = ev.target && ev.target.closest ? ev.target.closest(".btn-remote-kick-guest") : null;
            if (!btn) return;
            const sid = btn.getAttribute("data-session-id");
            const nick = btn.getAttribute("data-nickname") || "";
            if (!sid) return;
            _runWithPartyLockGuard(async () => {
                btn.disabled = true;
                try {
                    const res = await fetch(`/api/remote/guests/${encodeURIComponent(sid)}/kick`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ remove_queued: true })
                    });
                    if (res.ok) {
                        _expandedDrawerGuestIds.delete(String(sid));
                        if (typeof showToast === "function") {
                            showToast(_fwTr("remote.jukebox.kickedToast", "Invité « {name} » déconnecté.", { name: nick }), "info");
                        }
                        refreshRemoteLanStatus();
                    }
                } catch (e) {
                } finally {
                    btn.disabled = false;
                }
            });
        });
    }
    _bindGuestsListClick(guestsListEl);
    _bindGuestsListClick(document.getElementById("remote-drawer-guests-list"));

    const edgeHandle = document.getElementById("remote-edge-handle");
    const drawerCloseBtn = document.getElementById("remote-drawer-close-btn");
    const drawerBackdrop = document.getElementById("remote-drawer-backdrop");
    const drawerPilotSwitchBtn = document.getElementById("btn-drawer-pilot-switch");
    const drawerQrToggleBtn = document.getElementById("btn-drawer-qr-toggle");
    const drawerQrFullscreenBtn = document.getElementById("btn-remote-drawer-qr-fullscreen");
    const drawerOpenSettingsBtn = document.getElementById("btn-remote-drawer-open-settings");
    const drawerPinBtn = document.getElementById("remote-drawer-pin");
    const drawerDisconnectBtn = document.getElementById("btn-drawer-disconnect-guests");
    const drawerJbOnlyEl = document.getElementById("drawer-remote-jukebox-only");
    const drawerJbMaxEl = document.getElementById("drawer-remote-max-queue");
    const drawerJbApplyBtn = document.getElementById("btn-drawer-jukebox-apply-all");
    const drawerPartyBtn = document.getElementById("btn-drawer-party-lock");
    const drawerActNotifEl = document.getElementById("drawer-remote-activity-notifs");
    const drawerRegenPinBtn = document.getElementById("btn-drawer-regen-pin");
    const drawerToggleBtn = document.getElementById("btn-drawer-toggle-remote");
    const drawerActClearBtn = document.getElementById("btn-drawer-activity-clear");

    document.querySelectorAll(".remote-section-toggle[data-drawer-section]").forEach((secBtn) => {
        if (secBtn._soundstashBound) return;
        secBtn._soundstashBound = true;
        secBtn.addEventListener("click", () => {
            const secId = String(secBtn.getAttribute("data-drawer-section") || "");
            if (!secId || !Object.prototype.hasOwnProperty.call(_drawerSectionStates, secId)) return;
            _drawerSectionStates[secId] = !(_drawerSectionStates[secId] !== false);
            try {
                localStorage.setItem(REMOTE_DRAWER_SECTIONS_KEY, JSON.stringify(_drawerSectionStates));
            } catch (e) {}
            _applyDrawerSectionStates();
        });
    });
    _applyDrawerSectionStates();

    document.querySelectorAll(".remote-stepper-btn[data-stepper-target]").forEach((stepBtn) => {
        if (stepBtn._soundstashBound) return;
        stepBtn._soundstashBound = true;
        stepBtn.addEventListener("click", () => {
            _runWithPartyLockGuard(() => {
                const targetId = stepBtn.getAttribute("data-stepper-target") || "";
                const delta = parseInt(stepBtn.getAttribute("data-stepper-delta") || "0", 10) || 0;
                const targetInp = document.getElementById(targetId) || jbMaxEl || drawerJbMaxEl;
                if (!targetInp || !delta) return;
                const cur = parseInt(targetInp.value || "3", 10) || 3;
                const nextVal = _syncMaxQueueStepperUI(cur + delta);
                if (jbMaxEl) jbMaxEl.value = String(nextVal);
                if (drawerJbMaxEl) drawerJbMaxEl.value = String(nextVal);
                if (nextVal !== cur) {
                    _saveJukeboxSettings(false);
                }
            });
        });
    });

    if (edgeHandle && !edgeHandle._soundstashBound) {
        edgeHandle._soundstashBound = true;
        edgeHandle.addEventListener("click", () => {
            const blockedByOverlay =
                document.body.classList.contains("queue-drawer-open") ||
                document.body.classList.contains("settings-modal-open") ||
                document.body.classList.contains("workshop-drawer-open") ||
                document.body.classList.contains("video-playback-active") ||
                Boolean(document.querySelector(".modal-backdrop.active, #close-confirm-modal.active, #party-lock-unlock-modal.active, #party-lock-setup-modal.active, #remote-qr-overlay.active"));
            if (blockedByOverlay) return;
            RemoteDrawer.toggle();
        });
    }
    if (drawerPinBtn && !drawerPinBtn._soundstashBound) {
        drawerPinBtn._soundstashBound = true;
        drawerPinBtn.addEventListener("click", async () => {
            const pinTxt = String(drawerPinBtn.dataset.pin || "").trim();
            if (!pinTxt || drawerPinBtn.disabled) return;
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                    await navigator.clipboard.writeText(pinTxt);
                } else {
                    const ta = document.createElement("textarea");
                    ta.value = pinTxt;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand("copy");
                    ta.remove();
                }
            } catch (e) {}
            if (drawerPinBtn._copyTimer) clearTimeout(drawerPinBtn._copyTimer);
            drawerPinBtn.classList.add("is-copied");
            drawerPinBtn.textContent = _fwTr("remote.drawer.pinCopied", "Copié !");
            drawerPinBtn._copyTimer = setTimeout(() => {
                drawerPinBtn.classList.remove("is-copied");
                const latestPin = String(drawerPinBtn.dataset.pin || "").trim();
                drawerPinBtn.textContent = latestPin || "—";
                drawerPinBtn._copyTimer = null;
            }, 1300);
        });
    }
    if (drawerCloseBtn && !drawerCloseBtn._soundstashBound) {
        drawerCloseBtn._soundstashBound = true;
        drawerCloseBtn.addEventListener("click", () => RemoteDrawer.close());
    }
    if (drawerBackdrop && !drawerBackdrop._soundstashBound) {
        drawerBackdrop._soundstashBound = true;
        drawerBackdrop.addEventListener("click", () => RemoteDrawer.close());
    }
    if (drawerPilotSwitchBtn && !drawerPilotSwitchBtn._soundstashBound) {
        drawerPilotSwitchBtn._soundstashBound = true;
        drawerPilotSwitchBtn.addEventListener("click", () => {
            if (drawerToggleBtn && !drawerToggleBtn.disabled) {
                drawerToggleBtn.click();
            }
        });
    }
    if (drawerQrToggleBtn && !drawerQrToggleBtn._soundstashBound) {
        drawerQrToggleBtn._soundstashBound = true;
        drawerQrToggleBtn.addEventListener("click", () => {
            const isActive = Boolean(window.RemoteBridge && window.RemoteBridge.enabled)
                || Boolean(drawerToggleBtn && drawerToggleBtn.dataset.remoteActive === "1");
            if (!isActive) return;
            _drawerQrExpanded = !_drawerQrExpanded;
            _drawerQrAutoOpenedOnce = true;
            _syncDrawerQrAccordionUI(isActive);
        });
    }
    if (drawerQrFullscreenBtn && !drawerQrFullscreenBtn._soundstashBound) {
        drawerQrFullscreenBtn._soundstashBound = true;
        drawerQrFullscreenBtn.addEventListener("click", () => {
            RemoteDrawer.close();
            if (window.RemoteQrOverlay && typeof window.RemoteQrOverlay.open === "function") {
                window.RemoteQrOverlay.open();
            }
        });
    }
    if (drawerOpenSettingsBtn && !drawerOpenSettingsBtn._soundstashBound) {
        drawerOpenSettingsBtn._soundstashBound = true;
        drawerOpenSettingsBtn.addEventListener("click", () => {
            _runWithPartyLockGuard(() => {
                RemoteDrawer.close();
                openSettingsModal("subtab-remote");
            });
        });
    }
    if (drawerJbOnlyEl && !drawerJbOnlyEl._soundstashBound) {
        drawerJbOnlyEl._soundstashBound = true;
        drawerJbOnlyEl.addEventListener("change", () => {
            const wantChecked = drawerJbOnlyEl.checked;
            _runWithPartyLockGuard(
                () => {
                    drawerJbOnlyEl.checked = wantChecked;
                    if (jbOnlyEl) jbOnlyEl.checked = wantChecked;
                    _saveJukeboxSettings(false);
                },
                () => {
                    drawerJbOnlyEl.checked = !wantChecked;
                }
            );
        });
    }
    if (drawerJbMaxEl && !drawerJbMaxEl._soundstashBound) {
        drawerJbMaxEl._soundstashBound = true;
        drawerJbMaxEl.addEventListener("change", () => {
            const desiredRaw = drawerJbMaxEl.value || "3";
            const prevVal = jbMaxEl ? jbMaxEl.value : "3";
            _runWithPartyLockGuard(
                () => {
                    const v = _syncMaxQueueStepperUI(desiredRaw);
                    drawerJbMaxEl.value = String(v);
                    if (jbMaxEl) jbMaxEl.value = String(v);
                    _saveJukeboxSettings(false);
                },
                () => {
                    drawerJbMaxEl.value = String(prevVal);
                }
            );
        });
    }
    if (drawerJbApplyBtn && !drawerJbApplyBtn._soundstashBound) {
        drawerJbApplyBtn._soundstashBound = true;
        drawerJbApplyBtn.addEventListener("click", () => _runWithPartyLockGuard(() => _saveJukeboxSettings(true)));
    }
    if (drawerPartyBtn && !drawerPartyBtn._soundstashBound) {
        drawerPartyBtn._soundstashBound = true;
        drawerPartyBtn.addEventListener("click", () => {
            if (window.PartyLock && typeof window.PartyLock.toggle === "function") {
                window.PartyLock.toggle();
            }
        });
    }
    if (drawerActNotifEl && !drawerActNotifEl._soundstashBound) {
        drawerActNotifEl._soundstashBound = true;
        drawerActNotifEl.addEventListener("change", () => {
            const wantOn = Boolean(drawerActNotifEl.checked);
            _runWithPartyLockGuard(
                async () => {
                    drawerActNotifEl.checked = wantOn;
                    window.remoteActivityNotificationsEnabled = wantOn;
                    if (actNotifToggle) actNotifToggle.checked = wantOn;
                    try {
                        const res = await fetch("/api/remote/activity-notifications", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ enabled: wantOn })
                        });
                        if (res.ok) {
                            const st = await res.json();
                            renderRemoteLanStatusUI(st);
                        }
                    } catch (e) {}
                },
                () => {
                    drawerActNotifEl.checked = !wantOn;
                }
            );
        });
    }
    if (drawerDisconnectBtn && !drawerDisconnectBtn._soundstashBound) {
        drawerDisconnectBtn._soundstashBound = true;
        drawerDisconnectBtn.addEventListener("click", () => {
            _runWithPartyLockGuard(() => {
                if (discBtn) discBtn.click();
            });
        });
    }
    if (drawerRegenPinBtn && !drawerRegenPinBtn._soundstashBound) {
        drawerRegenPinBtn._soundstashBound = true;
        drawerRegenPinBtn.addEventListener("click", () => {
            _runWithPartyLockGuard(() => {
                if (regenBtn) regenBtn.click();
            });
        });
    }
    if (drawerToggleBtn && !drawerToggleBtn._soundstashBound) {
        drawerToggleBtn._soundstashBound = true;
        drawerToggleBtn.addEventListener("click", () => {
            _runWithPartyLockGuard(async () => {
                const currentlyActive = drawerToggleBtn.dataset.remoteActive === "1"
                    || Boolean(window.RemoteBridge && window.RemoteBridge.enabled);
                const wantOn = !currentlyActive;
                const portVal = parseInt(portEl ? portEl.value : (drawerToggleBtn.dataset.remotePort || "8766"), 10) || 8766;
                drawerToggleBtn.disabled = true;
                try {
                    const res = await fetch("/api/remote/toggle", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ enabled: wantOn, port: portVal })
                    });
                    if (res.ok) {
                        const data = await res.json();
                        renderRemoteLanStatusUI(data);
                        refreshRemoteFirewallStatus().catch(() => {});
                        if (data.last_error && wantOn && typeof showToast === "function") {
                            showToast(data.last_error, "warning");
                        }
                    }
                } catch (e) {
                } finally {
                    drawerToggleBtn.disabled = false;
                }
            });
        });
    }
    if (drawerActClearBtn && !drawerActClearBtn._soundstashBound) {
        drawerActClearBtn._soundstashBound = true;
        drawerActClearBtn.addEventListener("click", () => {
            _runWithPartyLockGuard(() => {
                if (actClearBtn) actClearBtn.click();
            });
        });
    }
    _syncMaxQueueStepperUI(jbMaxEl ? jbMaxEl.value : "3");
    RemoteDrawer.syncVisibility();

    const fwRefreshBtn = document.getElementById("btn-remote-fw-refresh");
    const fwAllowBtn = document.getElementById("btn-remote-fw-allow");
    const fwRemoveBtn = document.getElementById("btn-remote-fw-remove");
    const fwCopyBtn = document.getElementById("btn-remote-fw-copy-exe");

    const ownerInput = document.getElementById("cfg-remote-owner-pin");
    const ownerEyeBtn = document.getElementById("btn-remote-owner-pin-eye");
    const ownerSaveBtn = document.getElementById("btn-remote-owner-pin-save");
    const ownerRevokeBtn = document.getElementById("btn-remote-owner-revoke");
    const ownerClearBtn = document.getElementById("btn-remote-owner-clear");
    const ownerFb = document.getElementById("remote-owner-feedback");

    function _setOwnerFeedback(msg, color) {
        if (!ownerFb) return;
        if (!msg) {
            ownerFb.style.display = "none";
            ownerFb.textContent = "";
            return;
        }
        ownerFb.style.display = "block";
        ownerFb.style.color = color || "var(--text-secondary)";
        ownerFb.textContent = msg;
    }

    if (ownerEyeBtn && ownerInput && !ownerEyeBtn._soundstashBound) {
        ownerEyeBtn._soundstashBound = true;
        ownerEyeBtn.addEventListener("click", () => {
            const isHidden = ownerInput.type === "password";
            ownerInput.type = isHidden ? "text" : "password";
            const iconSpan = document.getElementById("icon-remote-owner-eye");
            if (iconSpan && typeof window.getUiIconSvg === "function") {
                iconSpan.innerHTML = window.getUiIconSvg(isHidden ? "eyeOff" : "eye", 14);
            }
        });
    }

    if (ownerSaveBtn && ownerInput && !ownerSaveBtn._soundstashBound) {
        ownerSaveBtn._soundstashBound = true;
        ownerSaveBtn.addEventListener("click", async () => {
            const rawPin = String(ownerInput.value || "").trim();
            if (!/^[A-Za-z0-9]{4,16}$/.test(rawPin)) {
                _setOwnerFeedback(_fwTr("remote.owner.invalidPin", "Le PIN doit contenir 4 à 16 caractères alphanumériques sans espaces."), "#f59e0b");
                return;
            }
            ownerSaveBtn.disabled = true;
            try {
                const res = await fetch("/api/remote/owner-pin", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ pin: rawPin })
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) {
                    _setOwnerFeedback(data.detail || _fwTr("remote.owner.saveError", "Impossible d'enregistrer le PIN propriétaire."), "#ef4444");
                    return;
                }
                ownerInput.value = "";
                ownerInput.type = "password";
                renderRemoteLanStatusUI(data);
                const msg = _fwTr("remote.owner.savedToast", "PIN propriétaire enregistré. Les anciens accès permanents ont été réinitialisés.");
                _setOwnerFeedback(msg, "#10b981");
                if (typeof showToast === "function") showToast(msg, "success");
            } catch (e) {
                _setOwnerFeedback(_fwTr("remote.owner.saveError", "Impossible d'enregistrer le PIN propriétaire."), "#ef4444");
            } finally {
                ownerSaveBtn.disabled = false;
            }
        });
    }

    if (ownerRevokeBtn && !ownerRevokeBtn._soundstashBound) {
        ownerRevokeBtn._soundstashBound = true;
        ownerRevokeBtn.addEventListener("click", async () => {
            ownerRevokeBtn.disabled = true;
            try {
                const res = await fetch("/api/remote/owner-sessions/revoke", { method: "POST" });
                const data = await res.json().catch(() => ({}));
                if (res.ok) {
                    renderRemoteLanStatusUI(data);
                    const msg = _fwTr("remote.owner.revokedToast", "Tous les appareils permanents ont été révoqués.");
                    _setOwnerFeedback(msg, "#10b981");
                    if (typeof showToast === "function") showToast(msg, "info");
                }
            } catch (e) {} finally {
                ownerRevokeBtn.disabled = false;
            }
        });
    }

    if (ownerClearBtn && !ownerClearBtn._soundstashBound) {
        ownerClearBtn._soundstashBound = true;
        ownerClearBtn.addEventListener("click", async () => {
            ownerClearBtn.disabled = true;
            try {
                const res = await fetch("/api/remote/owner-pin", { method: "DELETE" });
                const data = await res.json().catch(() => ({}));
                if (res.ok) {
                    if (ownerInput) ownerInput.value = "";
                    renderRemoteLanStatusUI(data);
                    const msg = _fwTr("remote.owner.clearedToast", "PIN propriétaire supprimé et accès permanents révoqués.");
                    _setOwnerFeedback(msg, "#10b981");
                    if (typeof showToast === "function") showToast(msg, "info");
                }
            } catch (e) {} finally {
                ownerClearBtn.disabled = false;
            }
        });
    }

    if (fwRefreshBtn && !fwRefreshBtn._soundstashBound) {
        fwRefreshBtn._soundstashBound = true;
        fwRefreshBtn.addEventListener("click", () => {
            refreshRemoteFirewallStatus().catch(() => {});
        });
    }
    if (fwAllowBtn && !fwAllowBtn._soundstashBound) {
        fwAllowBtn._soundstashBound = true;
        fwAllowBtn.addEventListener("click", () => {
            configureRemoteFirewall("allow").catch(() => {});
        });
    }
    if (fwRemoveBtn && !fwRemoveBtn._soundstashBound) {
        fwRemoveBtn._soundstashBound = true;
        fwRemoveBtn.addEventListener("click", () => {
            configureRemoteFirewall("remove").catch(() => {});
        });
    }
    if (fwCopyBtn && !fwCopyBtn._soundstashBound) {
        fwCopyBtn._soundstashBound = true;
        fwCopyBtn.addEventListener("click", async () => {
            const exeEl = document.getElementById("remote-fw-python-exe");
            const txt = exeEl ? (exeEl.getAttribute("title") || exeEl.textContent || "").trim() : "";
            if (!txt || txt === "—") return;
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                    await navigator.clipboard.writeText(txt);
                } else {
                    const ta = document.createElement("textarea");
                    ta.value = txt;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand("copy");
                    ta.remove();
                }
                const tk = (window.I18n && typeof window.I18n.tk === "function") ? window.I18n.tk : null;
                if (typeof showToast === "function") {
                    showToast(tk ? tk("remote.firewall.copiedToast") : "Chemin de l'exécutable copié.", "success");
                }
            } catch (e) {}
        });
    }
}

function _fwTr(key, fallback, vars) {
    let out = fallback || key;
    if (window.I18n && typeof window.I18n.tk === "function") {
        const res = window.I18n.tk(key);
        if (res && res !== key) out = res;
    }
    if (vars && typeof vars === "object") {
        Object.keys(vars).forEach((k) => {
            out = out.replace(new RegExp(`\\{${k}\\}`, "g"), String(vars[k]));
        });
    }
    return out;
}

function renderRemoteFirewallUI(diag) {
    const box = document.getElementById("remote-firewall-box");
    if (!box || !diag || typeof diag !== "object") return;

    const profEl = document.getElementById("remote-fw-profile-badge");
    const ruleEl = document.getElementById("remote-fw-rule-badge");
    const warnEl = document.getElementById("remote-fw-public-warning");
    const exeEl = document.getElementById("remote-fw-python-exe");
    const allowBtn = document.getElementById("btn-remote-fw-allow");
    const allowLbl = document.getElementById("label-remote-fw-allow");
    const removeBtn = document.getElementById("btn-remote-fw-remove");

    if (exeEl && diag.python_exe) {
        exeEl.textContent = diag.python_exe;
        exeEl.setAttribute("title", diag.python_exe);
    }

    if (diag.supported === false) {
        if (profEl) {
            profEl.textContent = _fwTr("remote.firewall.unsupported", "Windows uniquement");
            profEl.style.color = "var(--text-secondary)";
        }
        if (ruleEl) {
            ruleEl.textContent = "—";
            ruleEl.style.color = "var(--text-secondary)";
        }
        if (warnEl) warnEl.style.display = "none";
        if (allowBtn) allowBtn.style.display = "none";
        if (removeBtn) removeBtn.style.display = "none";
        return;
    }

    const prof = String(diag.network_profile || "Unknown");
    if (profEl) {
        if (prof === "Private") {
            profEl.textContent = _fwTr("remote.firewall.profilePrivate", "Réseau privé");
            profEl.style.color = "#10b981";
        } else if (prof === "Public") {
            profEl.textContent = _fwTr("remote.firewall.profilePublic", "Réseau public");
            profEl.style.color = "#f59e0b";
        } else if (prof === "Domain") {
            profEl.textContent = _fwTr("remote.firewall.profileDomain", "Réseau domaine");
            profEl.style.color = "#10b981";
        } else {
            profEl.textContent = _fwTr("remote.firewall.profileUnknown", "Inconnu");
            profEl.style.color = "var(--text-secondary)";
        }
    }
    if (warnEl) {
        warnEl.style.display = prof === "Public" ? "block" : "none";
    }

    if (ruleEl) {
        if (diag.program_blocked === true) {
            ruleEl.textContent = _fwTr("remote.firewall.programBlocked", "Bloqué par une règle Windows sur python.exe");
            ruleEl.style.color = "#f59e0b";
        } else if (diag.rule_exists && diag.rule_matches_port && diag.rule_profile_matches === false) {
            ruleEl.textContent = _fwTr("remote.firewall.profileMismatch", "Profil réseau non couvert par la règle");
            ruleEl.style.color = "#f59e0b";
        } else if (diag.rule_matches_port) {
            ruleEl.textContent = _fwTr("remote.firewall.ruleAllowed", "Autorisé sur le port {port}", { port: diag.port });
            ruleEl.style.color = "#10b981";
        } else if (diag.rule_exists) {
            ruleEl.textContent = _fwTr("remote.firewall.ruleMismatch", "Port différent ({port})", { port: diag.rule_port || "?" });
            ruleEl.style.color = "#f59e0b";
        } else {
            ruleEl.textContent = _fwTr("remote.firewall.ruleMissing", "Non configurée");
            ruleEl.style.color = "var(--text-secondary)";
        }
    }

    if (allowBtn) allowBtn.style.display = "inline-flex";
    if (allowLbl) {
        allowLbl.textContent = (diag.rule_exists && (!diag.rule_matches_port || diag.rule_profile_matches === false))
            ? _fwTr("remote.firewall.updateBtn", "Mettre à jour la règle")
            : _fwTr("remote.firewall.allowBtn", "Autoriser dans le Pare-feu Windows");
    }
    if (removeBtn) {
        removeBtn.style.display = diag.rule_exists ? "inline-flex" : "none";
    }
}

async function refreshRemoteFirewallStatus() {
    const portEl = document.getElementById("cfg-remote-port");
    const portVal = parseInt(portEl ? portEl.value : "8766", 10) || 8766;
    const refreshBtn = document.getElementById("btn-remote-fw-refresh");
    if (refreshBtn) refreshBtn.disabled = true;
    try {
        const res = await fetch(`/api/remote/firewall/status?port=${encodeURIComponent(String(portVal))}`);
        if (!res.ok) return null;
        const data = await res.json();
        renderRemoteFirewallUI(data);
        return data;
    } catch (e) {
        return null;
    } finally {
        if (refreshBtn) refreshBtn.disabled = false;
    }
}

async function configureRemoteFirewall(action) {
    const portEl = document.getElementById("cfg-remote-port");
    const portVal = parseInt(portEl ? portEl.value : "8766", 10) || 8766;
    const allowBtn = document.getElementById("btn-remote-fw-allow");
    const removeBtn = document.getElementById("btn-remote-fw-remove");
    const refreshBtn = document.getElementById("btn-remote-fw-refresh");
    const fbEl = document.getElementById("remote-fw-feedback");

    if (allowBtn) allowBtn.disabled = true;
    if (removeBtn) removeBtn.disabled = true;
    if (refreshBtn) refreshBtn.disabled = true;
    if (fbEl) {
        fbEl.style.display = "block";
        fbEl.style.color = "var(--text-secondary)";
        fbEl.textContent = _fwTr("remote.firewall.uacPending", "En attente de confirmation administrateur Windows (UAC)...");
    }

    try {
        const res = await fetch("/api/remote/firewall/configure", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, port: portVal })
        });
        const data = await res.json();
        if (data && data.diagnostic) {
            renderRemoteFirewallUI(data.diagnostic);
        }
        if (data && data.cancelled) {
            const msg = _fwTr("remote.firewall.uacCancelled", "Élévation administrateur annulée. Aucune modification apportée.");
            if (fbEl) {
                fbEl.style.color = "#f59e0b";
                fbEl.textContent = msg;
            }
            if (typeof showToast === "function") showToast(msg, "info");
        } else if (res.ok && data && data.ok) {
            const msg = action === "remove"
                ? _fwTr("remote.firewall.removeSuccess", "Règle Pare-feu Windows supprimée.")
                : _fwTr("remote.firewall.allowSuccess", "Port {port} autorisé dans le Pare-feu Windows (Réseau privé).", { port: portVal });
            if (fbEl) {
                fbEl.style.color = "#10b981";
                fbEl.textContent = msg;
            }
            if (typeof showToast === "function") showToast(msg, "success");
        } else {
            const msg = (data && (data.error || data.detail)) || _fwTr("remote.firewall.configError", "Impossible de configurer le Pare-feu Windows.");
            if (fbEl) {
                fbEl.style.color = "#ef4444";
                fbEl.textContent = msg;
            }
            if (typeof showToast === "function") showToast(msg, "error");
        }
        return data;
    } catch (e) {
        const msg = _fwTr("remote.firewall.configError", "Impossible de configurer le Pare-feu Windows.");
        if (fbEl) {
            fbEl.style.color = "#ef4444";
            fbEl.textContent = msg;
        }
        return null;
    } finally {
        if (allowBtn) allowBtn.disabled = false;
        if (removeBtn) removeBtn.disabled = false;
        if (refreshBtn) refreshBtn.disabled = false;
    }
}

window.refreshRemoteLanStatus = refreshRemoteLanStatus;
window.refreshRemoteFirewallStatus = refreshRemoteFirewallStatus;
window.renderRemoteFirewallUI = renderRemoteFirewallUI;
window.renderRemoteOwnerUI = renderRemoteOwnerUI;
