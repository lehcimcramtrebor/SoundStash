/**
 * SoundStash v8.0 — UI Docteur de bibliothèque & Sauvegarde/Restauration de profil (.zip)
 * Module autonome greffé dans Paramètres > Diagnostic & Maintenance (#pane-subtab-maintenance).
 * 100 % SVG (zéro emoji UI), thèmes Dark & Light, parité i18n FR/EN.
 */

(function initDoctorAndBackupModule() {
    let _initialized = false;
    let _lastReport = null;
    let _selectedPaths = new Set();

    function _t(key, fallback, vars) {
        let out = fallback || key;
        if (window.I18n && typeof window.I18n.tk === "function") {
            const translated = window.I18n.tk(key);
            if (translated && translated !== key) {
                out = translated;
            }
        }
        if (vars && typeof vars === "object") {
            Object.keys(vars).forEach((k) => {
                out = out.replace(new RegExp(`\\{${k}\\}`, "g"), String(vars[k]));
            });
        }
        return out;
    }

    function _esc(str) {
        return String(str == null ? "" : str)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function _icon(name, size) {
        if (typeof window.getUiIconSvg === "function") {
            return window.getUiIconSvg(name, size || 15);
        }
        return "";
    }

    function _fmtBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n} o`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} Ko`;
        if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
        return `${(n / (1024 * 1024 * 1024)).toFixed(2)} Go`;
    }

    function _toast(message, type) {
        if (typeof window.showToast === "function") {
            window.showToast(message, type || "info");
        }
    }

    async function _confirm(title, message, confirmLabel, type) {
        if (typeof window.showModalConfirm === "function") {
            return Boolean(await window.showModalConfirm(title, message, confirmLabel || "Confirmer", type === "danger"));
        }
        return true;
    }

    function _updateSelectionUi() {
        const countEl = document.getElementById("doctor-selected-count");
        const btnQ = document.getElementById("btn-doctor-quarantine");
        const n = _selectedPaths.size;
        if (countEl) {
            countEl.textContent = _t("doctor.selectedCount", "{n} piste(s) sélectionnée(s)", { n });
        }
        if (btnQ) {
            btnQ.disabled = n === 0;
        }
    }

    function _buildTrackRowHtml(track, extraBadge, recommendedKeep) {
        const rawPath = String(track.path || "");
        const checked = _selectedPaths.has(rawPath) ? "checked" : "";
        const title = _esc(track.title || rawPath.split(/[\\/]/).pop() || "?");
        const artist = _esc(track.artist || "");
        const album = _esc(track.album || "");
        const metaParts = [artist, album].filter(Boolean).join(" — ");
        const keepBadge = recommendedKeep
            ? `<span style="font-size:0.72rem;padding:2px 7px;border-radius:999px;background:rgba(16,185,129,0.16);color:#10b981;border:1px solid rgba(16,185,129,0.35);font-weight:600;white-space:nowrap;">${_esc(_t("doctor.keepRecommended", "À conserver"))}</span>`
            : "";
        const infoBadge = extraBadge
            ? `<span style="font-size:0.74rem;padding:2px 7px;border-radius:6px;background:var(--bg-hover, rgba(255,255,255,0.08));color:var(--text-muted);border:1px solid var(--border);font-family:var(--font-mono, monospace);white-space:nowrap;">${_esc(extraBadge)}</span>`
            : "";

        return `
            <label style="display:flex;align-items:flex-start;gap:10px;padding:7px 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg-card, transparent);cursor:pointer;margin-bottom:6px;">
                <input type="checkbox" class="doctor-track-cb" data-track-path="${_esc(rawPath)}" ${checked} style="margin-top:3px;flex-shrink:0;">
                <div style="min-width:0;flex:1;">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                        <strong style="font-size:0.84rem;color:var(--text);word-break:break-word;">${title}</strong>
                        ${keepBadge}
                        ${infoBadge}
                    </div>
                    ${metaParts ? `<div style="font-size:0.77rem;color:var(--text-muted);margin-top:2px;">${metaParts}</div>` : ""}
                    <div style="font-size:0.73rem;color:var(--text-muted);font-family:var(--font-mono, monospace);word-break:break-all;opacity:0.85;margin-top:2px;">${_esc(rawPath)}</div>
                </div>
            </label>
        `;
    }

    function renderDoctorReport(report) {
        _lastReport = report || null;
        _selectedPaths = new Set();

        const summaryGrid = document.getElementById("doctor-summary-grid");
        const actionBar = document.getElementById("doctor-action-bar");
        const resultsEl = document.getElementById("doctor-results-container");
        if (!resultsEl) return;

        if (!report || typeof report !== "object") {
            resultsEl.innerHTML = "";
            if (summaryGrid) summaryGrid.style.display = "none";
            if (actionBar) actionBar.style.display = "none";
            return;
        }

        const exact = Array.isArray(report.exact_duplicates) ? report.exact_duplicates : [];
        const probable = Array.isArray(report.probable_duplicates) ? report.probable_duplicates : [];
        const lowBr = Array.isArray(report.low_bitrate) ? report.low_bitrate : [];
        const corrupted = Array.isArray(report.corrupted) ? report.corrupted : [];
        const sum = report.summary || {};

        const cExact = document.getElementById("doctor-count-exact");
        const cProb = document.getElementById("doctor-count-probable");
        const cLow = document.getElementById("doctor-count-low-bitrate");
        const cCorr = document.getElementById("doctor-count-corrupted");
        if (cExact) cExact.textContent = String(exact.length);
        if (cProb) cProb.textContent = String(probable.length);
        if (cLow) cLow.textContent = String(lowBr.length);
        if (cCorr) cCorr.textContent = String(corrupted.length);

        if (summaryGrid) summaryGrid.style.display = "grid";

        const totalIssues = exact.length + probable.length + lowBr.length + corrupted.length;
        if (actionBar) actionBar.style.display = totalIssues > 0 ? "flex" : "none";

        if (totalIssues === 0) {
            resultsEl.innerHTML = `
                <div style="padding:12px 14px;border-radius:8px;border:1px solid rgba(16,185,129,0.35);background:rgba(16,185,129,0.1);color:var(--text);display:flex;align-items:center;gap:10px;font-size:0.85rem;">
                    <span style="color:#10b981;display:inline-flex;">${_icon("check", 16)}</span>
                    <span>${_esc(_t("doctor.allClean", "Aucune anomalie détectée sur {n} piste(s) analysée(s).", { n: sum.total_tracks_scanned || 0 }))}</span>
                </div>
            `;
            _updateSelectionUi();
            return;
        }

        const sections = [];

        if (exact.length > 0) {
            const groupsHtml = exact.map((grp) => {
                const header = `${grp.count} fichiers identiques • ${_fmtBytes(grp.file_size)} (${_t("doctor.reclaimable", "récupérable")} : ${_fmtBytes(grp.wasted_bytes)})`;
                const rows = (grp.tracks || []).map((tr) => {
                    const brTxt = tr.bitrate_kbps ? `${Math.round(tr.bitrate_kbps)} kbps` : (tr.ext || "").toUpperCase();
                    return _buildTrackRowHtml(tr, brTxt, Boolean(tr.recommended_keep));
                }).join("");
                return `
                    <div style="margin-bottom:10px;padding:8px 10px;border-radius:7px;background:var(--bg-hover, rgba(255,255,255,0.04));border:1px solid var(--border);">
                        <div style="font-size:0.78rem;font-weight:600;color:var(--text-muted);margin-bottom:6px;">${_esc(header)}</div>
                        ${rows}
                    </div>
                `;
            }).join("");
            sections.push(`
                <details class="doctor-category-details" open style="margin-bottom:10px;border:1px solid var(--border);border-radius:8px;padding:8px 12px;">
                    <summary style="cursor:pointer;font-weight:600;font-size:0.86rem;color:var(--text);display:flex;align-items:center;justify-content:space-between;">
                        <span>${_esc(_t("doctor.catExact", "Doublons exacts"))} (${exact.length})</span>
                        <span style="font-size:0.78rem;color:var(--text-muted);">${_esc(_fmtBytes(sum.reclaimable_bytes || 0))}</span>
                    </summary>
                    <div style="margin-top:10px;">${groupsHtml}</div>
                </details>
            `);
        }

        if (probable.length > 0) {
            const groupsHtml = probable.map((grp) => {
                const header = `${grp.artist || "?"} — ${grp.title || "?"} (${grp.differences || ""})`;
                const rows = (grp.tracks || []).map((tr) => {
                    const extLbl = (tr.ext || "").replace(/^\./, "").toUpperCase();
                    const badge = tr.is_lossless
                        ? `${extLbl} • ${_fmtBytes(tr.file_size)}`
                        : `${extLbl}${tr.bitrate_kbps ? ` ${Math.round(tr.bitrate_kbps)} kbps` : ""} • ${_fmtBytes(tr.file_size)}`;
                    return _buildTrackRowHtml(tr, badge, Boolean(tr.recommended_keep));
                }).join("");
                return `
                    <div style="margin-bottom:10px;padding:8px 10px;border-radius:7px;background:var(--bg-hover, rgba(255,255,255,0.04));border:1px solid var(--border);">
                        <div style="font-size:0.78rem;font-weight:600;color:var(--text-muted);margin-bottom:6px;">${_esc(header)}</div>
                        ${rows}
                    </div>
                `;
            }).join("");
            sections.push(`
                <details class="doctor-category-details" style="margin-bottom:10px;border:1px solid var(--border);border-radius:8px;padding:8px 12px;">
                    <summary style="cursor:pointer;font-weight:600;font-size:0.86rem;color:var(--text);">
                        ${_esc(_t("doctor.catProbable", "Doublons probables"))} (${probable.length})
                    </summary>
                    <div style="margin-top:10px;">${groupsHtml}</div>
                </details>
            `);
        }

        if (lowBr.length > 0) {
            const rows = lowBr.map((tr) => {
                const badge = `${Math.round(tr.bitrate_kbps || 0)} kbps (${(tr.ext || "").replace(/^\./, "").toUpperCase()})`;
                return _buildTrackRowHtml(tr, badge, false);
            }).join("");
            sections.push(`
                <details class="doctor-category-details" style="margin-bottom:10px;border:1px solid var(--border);border-radius:8px;padding:8px 12px;">
                    <summary style="cursor:pointer;font-weight:600;font-size:0.86rem;color:var(--text);">
                        ${_esc(_t("doctor.catLowBitrate", "Faible bitrate"))} (${lowBr.length})
                    </summary>
                    <div style="margin-top:10px;">${rows}</div>
                </details>
            `);
        }

        if (corrupted.length > 0) {
            const rows = corrupted.map((tr) => _buildTrackRowHtml(tr, tr.reason || "corrupted", false)).join("");
            sections.push(`
                <details class="doctor-category-details" open style="margin-bottom:10px;border:1px solid var(--border);border-radius:8px;padding:8px 12px;">
                    <summary style="cursor:pointer;font-weight:600;font-size:0.86rem;color:var(--text);">
                        ${_esc(_t("doctor.catCorrupted", "Fichiers corrompus ou manquants"))} (${corrupted.length})
                    </summary>
                    <div style="margin-top:10px;">${rows}</div>
                </details>
            `);
        }

        resultsEl.innerHTML = sections.join("");
        resultsEl.querySelectorAll(".doctor-track-cb").forEach((cb) => {
            cb.addEventListener("change", () => {
                const p = cb.getAttribute("data-track-path") || "";
                if (!p) return;
                if (cb.checked) {
                    _selectedPaths.add(p);
                } else {
                    _selectedPaths.delete(p);
                }
                _updateSelectionUi();
            });
        });

        _updateSelectionUi();
    }

    async function runDoctorScan() {
        const btn = document.getElementById("btn-doctor-scan");
        const selectEl = document.getElementById("doctor-bitrate-select");
        const deepEl = document.getElementById("doctor-deep-check");
        const resultsEl = document.getElementById("doctor-results-container");

        const lowBitrate = selectEl ? parseInt(selectEl.value, 10) || 128 : 128;
        const deepCheck = Boolean(deepEl && deepEl.checked);

        if (btn) btn.disabled = true;
        if (resultsEl) {
            resultsEl.innerHTML = `<div class="text-muted" style="font-size:0.84rem;padding:8px 0;">${_esc(_t("doctor.scanning", "Analyse de la bibliothèque en cours..."))}</div>`;
        }

        try {
            const resp = await fetch("/api/doctor/scan", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    low_bitrate_kbps: lowBitrate,
                    deep_check: deepCheck,
                }),
            });
            const data = await resp.json();
            if (!resp.ok) {
                throw new Error(data.detail || `HTTP ${resp.status}`);
            }
            renderDoctorReport(data);
        } catch (err) {
            if (resultsEl) {
                resultsEl.innerHTML = `<div style="color:#ef4444;font-size:0.84rem;padding:8px 0;">${_esc(err.message || String(err))}</div>`;
            }
            _toast(err.message || _t("doctor.scanError", "Erreur lors du diagnostic."), "error");
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function quarantineSelected() {
        const paths = Array.from(_selectedPaths);
        if (paths.length === 0) return;

        const confirmed = await _confirm(
            _t("doctor.quarantineConfirmTitle", "Mettre en quarantaine la sélection"),
            _t(
                "doctor.quarantineConfirmMsg",
                "Déplacer {n} piste(s) sélectionnée(s) vers le dossier .soundstash_quarantine de votre bibliothèque ? Aucun fichier ne sera détruit définitivement.",
                { n: paths.length }
            ),
            _t("doctor.quarantineBtn", "Mettre en quarantaine la sélection"),
            "warning"
        );
        if (!confirmed) return;

        const btnQ = document.getElementById("btn-doctor-quarantine");
        if (btnQ) btnQ.disabled = true;
        try {
            const resp = await fetch("/api/doctor/action", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ paths, mode: "quarantine" }),
            });
            const data = await resp.json();
            if (!resp.ok) {
                throw new Error(data.detail || `HTTP ${resp.status}`);
            }
            _toast(
                _t("doctor.quarantineSuccess", "{n} piste(s) déplacée(s) en quarantaine.", {
                    n: data.processed_count || 0,
                }),
                "success"
            );
            await runDoctorScan();
        } catch (err) {
            _toast(err.message || _t("doctor.actionError", "Impossible de mettre en quarantaine."), "error");
            _updateSelectionUi();
        }
    }

    function _setBackupStatus(html, tone) {
        const box = document.getElementById("backup-status-box");
        if (!box) return;
        box.style.display = "block";
        const borderColor =
            tone === "error" ? "rgba(239,68,68,0.4)"
            : tone === "success" ? "rgba(16,185,129,0.4)"
            : "var(--border)";
        const bgColor =
            tone === "error" ? "rgba(239,68,68,0.08)"
            : tone === "success" ? "rgba(16,185,129,0.08)"
            : "var(--bg-hover, rgba(255,255,255,0.05))";
        box.style.borderColor = borderColor;
        box.style.background = bgColor;
        box.innerHTML = html;
    }

    async function exportProfileBackup() {
        const btn = document.getElementById("btn-backup-export");
        const lufsCb = document.getElementById("backup-include-lufs");
        const includeLufs = Boolean(lufsCb && lufsCb.checked);

        if (btn) btn.disabled = true;
        _setBackupStatus(_esc(_t("backup.exporting", "Génération de l'archive portable (.zip)...")), "info");

        try {
            const resp = await fetch("/api/backup/export", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ include_loudness_cache: includeLufs }),
            });
            if (!resp.ok) {
                let detail = `HTTP ${resp.status}`;
                try {
                    const errJson = await resp.json();
                    if (errJson && errJson.detail) detail = errJson.detail;
                } catch (_) {}
                throw new Error(detail);
            }
            const blob = await resp.blob();
            const disp = resp.headers.get("content-disposition") || "";
            const m = /filename="?([^";]+)"?/i.exec(disp);
            const filename = (m && m[1]) ? m[1] : `soundstash_profile_${new Date().toISOString().slice(0, 10)}.zip`;

            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);

            _setBackupStatus(
                `<span style="display:inline-flex;align-items:center;gap:6px;">${_icon("check", 15)} ${_esc(_t("backup.exportSuccess", "Archive « {name} » exportée ({size}).", { name: filename, size: _fmtBytes(blob.size) }))}</span>`,
                "success"
            );
            _toast(_t("backup.exportToast", "Sauvegarde du profil exportée."), "success");
        } catch (err) {
            _setBackupStatus(_esc(err.message || String(err)), "error");
            _toast(err.message || _t("backup.exportError", "Erreur lors de l'export du profil."), "error");
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function handleRestoreFileSelected(file) {
        if (!file) return;
        const preserveCb = document.getElementById("backup-preserve-library-path");
        const preserveLib = preserveCb ? Boolean(preserveCb.checked) : true;
        const btn = document.getElementById("btn-backup-restore");

        if (btn) btn.disabled = true;
        _setBackupStatus(_esc(_t("backup.inspecting", "Vérification de l'archive .zip (intégrité et SHA-256)...")), "info");

        try {
            const fdInspect = new FormData();
            fdInspect.append("file", file, file.name || "backup.zip");
            const inspResp = await fetch("/api/backup/inspect", {
                method: "POST",
                body: fdInspect,
            });
            const insp = await inspResp.json();
            if (!inspResp.ok) {
                throw new Error(insp.detail || `HTTP ${inspResp.status}`);
            }

            const counts = insp.counts || {};
            const previewMsg = _t(
                "backup.restoreConfirmMsg",
                "Archive valide (SoundStash v{ver}, créée le {date}).\n\nContenu détecté : {pl} playlist(s), {usb} profil(s) USB, {rad} radio(s), {stats} piste(s) de statistiques.\n\nUne sauvegarde automatique de sécurité sera créée avant la restauration. Confirmer ?",
                {
                    ver: insp.app_version || "?",
                    date: (insp.created_at || "").replace("T", " ").slice(0, 19),
                    pl: counts.playlists || 0,
                    usb: counts.usb_profiles || 0,
                    rad: counts.radios || 0,
                    stats: counts.stats_tracks || 0,
                }
            );

            const ok = await _confirm(
                _t("backup.restoreConfirmTitle", "Confirmer la restauration du profil"),
                previewMsg,
                _t("backup.restoreConfirmBtn", "Restaurer le profil"),
                "warning"
            );
            if (!ok) {
                _setBackupStatus(_esc(_t("backup.restoreCancelled", "Restauration annulée.")), "info");
                return;
            }

            const fdRestore = new FormData();
            fdRestore.append("file", file, file.name || "backup.zip");
            fdRestore.append("preserve_library_path", preserveLib ? "true" : "false");

            const restResp = await fetch("/api/backup/restore", {
                method: "POST",
                body: fdRestore,
            });
            const rest = await restResp.json();
            if (!restResp.ok) {
                throw new Error(rest.detail || `HTTP ${restResp.status}`);
            }

            const r = rest.restored || {};
            _setBackupStatus(
                `<span style="display:inline-flex;align-items:center;gap:6px;">${_icon("check", 15)} ${_esc(_t("backup.restoreSuccess", "Profil restauré ({pl} playlist(s), {usb} profil(s) USB). Snapshot de sécurité conservé.", { pl: r.playlists || 0, usb: r.usb_profiles || 0 }))}</span>`,
                "success"
            );
            _toast(_t("backup.restoreToast", "Profil SoundStash restauré avec succès."), "success");

            if (typeof window.loadConfiguration === "function") {
                try {
                    await window.loadConfiguration();
                } catch (_) {}
            }
            if (window.UserPlaylists && typeof window.UserPlaylists.loadAndRenderPlaylists === "function") {
                try {
                    await window.UserPlaylists.loadAndRenderPlaylists(true);
                } catch (_) {}
            }
            if (window.RadioManager && typeof window.RadioManager.loadFavorites === "function") {
                try {
                    await window.RadioManager.loadFavorites();
                } catch (_) {}
            }
            if (window.UsbProfilesUI && typeof window.UsbProfilesUI.loadProfiles === "function") {
                try {
                    await window.UsbProfilesUI.loadProfiles(false);
                } catch (_) {}
            }
        } catch (err) {
            _setBackupStatus(_esc(err.message || String(err)), "error");
            _toast(err.message || _t("backup.restoreError", "Archive refusée ou erreur de restauration."), "error");
        } finally {
            if (btn) btn.disabled = false;
            const fileInput = document.getElementById("backup-restore-file-input");
            if (fileInput) fileInput.value = "";
        }
    }

    function init() {
        if (_initialized) return;
        const btnScan = document.getElementById("btn-doctor-scan");
        const btnQuarantine = document.getElementById("btn-doctor-quarantine");
        const btnExport = document.getElementById("btn-backup-export");
        const btnRestore = document.getElementById("btn-backup-restore");
        const fileInput = document.getElementById("backup-restore-file-input");

        if (!btnScan && !btnExport) return;
        _initialized = true;

        if (btnScan) btnScan.addEventListener("click", runDoctorScan);
        if (btnQuarantine) btnQuarantine.addEventListener("click", quarantineSelected);
        if (btnExport) btnExport.addEventListener("click", exportProfileBackup);
        if (btnRestore && fileInput) {
            btnRestore.addEventListener("click", () => fileInput.click());
            fileInput.addEventListener("change", () => {
                const f = fileInput.files && fileInput.files[0];
                if (f) handleRestoreFileSelected(f);
            });
        }

        if (typeof window.hydrateUiIcons === "function") {
            const pane = document.getElementById("pane-subtab-maintenance");
            if (pane) window.hydrateUiIcons(pane);
        }
    }

    window.DoctorAndBackupUI = {
        init,
        runDoctorScan,
        renderDoctorReport,
        quarantineSelected,
        exportProfileBackup,
        handleRestoreFileSelected,
        getSelectedPaths: () => Array.from(_selectedPaths),
        getLastReport: () => _lastReport,
    };

    if (typeof document !== "undefined") {
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", init);
        } else {
            init();
        }
    }
})();
