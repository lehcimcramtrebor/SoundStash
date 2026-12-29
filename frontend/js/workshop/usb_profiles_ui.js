// =========================================================
// SoundStash v8.0 - UI Profils USB nommés & Prévisualisation Diff
// Greffé proprement dans l'onglet Export USB (#tab-export).
// Icônes 100 % SVG (icons.js), 0 emoji, contraste Dark & Light.
// =========================================================

(function () {
    let profilesCache = [];
    let selectedProfileId = "";
    let lastDiff = null;

    function tKey(key, fallback, vars = null) {
        let str = fallback;
        if (window.I18n && typeof window.I18n.tk === "function") {
            const val = window.I18n.tk(key);
            if (val && val !== key) str = val;
        }
        if (vars && typeof vars === "object") {
            for (const [k, v] of Object.entries(vars)) {
                str = str.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
            }
        }
        return str;
    }

    function fmtBytes(bytes) {
        const n = Number(bytes || 0);
        if (!Number.isFinite(n) || n <= 0) return "0 Mo";
        if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} Ko`;
        if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
        return `${(n / (1024 * 1024 * 1024)).toFixed(2)} Go`;
    }

    function fmtSyncDate(raw) {
        if (!raw) return tKey("usbProfiles.neverSynced", "jamais synchronisé");
        try {
            const d = new Date(raw);
            if (isNaN(d.getTime())) return String(raw);
            return d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
        } catch (e) {
            return String(raw);
        }
    }

    function renderSelectOptions() {
        const sel = document.getElementById("usb-profile-select");
        const metaEl = document.getElementById("usb-profile-last-sync");
        const delBtn = document.getElementById("usb-profile-delete-btn");
        const diffBtn = document.getElementById("usb-profile-diff-btn");
        const syncBtn = document.getElementById("usb-profile-sync-btn");
        if (!sel) return;

        sel.innerHTML = "";
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = tKey("usbProfiles.selectPlaceholder", "— Choisir ou créer un profil USB —");
        sel.appendChild(placeholder);

        profilesCache.forEach((p) => {
            const opt = document.createElement("option");
            opt.value = p.id;
            opt.textContent = p.last_sync_at ? `${p.name} (${fmtSyncDate(p.last_sync_at)})` : p.name;
            sel.appendChild(opt);
        });

        sel.value = selectedProfileId || "";
        const active = profilesCache.find((p) => p.id === selectedProfileId) || null;
        if (metaEl) {
            metaEl.textContent = active
                ? tKey("usbProfiles.lastSyncLabel", "Dernière sync : {date}", { date: fmtSyncDate(active.last_sync_at) })
                : "";
        }
        const hasActive = Boolean(active);
        if (delBtn) delBtn.disabled = !hasActive;
        if (diffBtn) diffBtn.disabled = !hasActive;
        if (syncBtn) syncBtn.disabled = !hasActive;
    }

    function renderDiffSummary(diff) {
        const box = document.getElementById("usb-diff-preview-box");
        const badgesEl = document.getElementById("usb-diff-badges");
        const storageEl = document.getElementById("usb-diff-storage-info");
        const warnEl = document.getElementById("usb-diff-warning");
        const launchSyncBtn = document.getElementById("usb-diff-launch-sync-btn");
        if (!box || !badgesEl) return;

        lastDiff = diff || null;
        if (!diff || !diff.counts) {
            box.style.display = "none";
            return;
        }

        const c = diff.counts;
        box.style.display = "block";
        badgesEl.innerHTML = "";

        const pills = [
            { cls: "usb-diff-pill add", text: tKey("usbProfiles.diffAdd", "+{n} ajouts", { n: c.to_add }) },
            { cls: "usb-diff-pill update", text: tKey("usbProfiles.diffUpdate", "~{n} mises à jour", { n: c.to_update }) },
            { cls: "usb-diff-pill unchanged", text: tKey("usbProfiles.diffUnchanged", "={n} inchangés", { n: c.unchanged }) },
            { cls: "usb-diff-pill delete", text: tKey("usbProfiles.diffDelete", "-{n} suppressions", { n: c.to_delete }) },
        ];
        pills.forEach((p) => {
            const span = document.createElement("span");
            span.className = p.cls;
            span.textContent = p.text;
            badgesEl.appendChild(span);
        });

        if (storageEl) {
            const writeStr = fmtBytes(diff.estimated_write_bytes);
            const freeStr = fmtBytes(diff.free_space_bytes);
            const freedStr = diff.estimated_freed_bytes > 0 ? ` • ${tKey("usbProfiles.diffFreed", "Libéré : {size}", { size: fmtBytes(diff.estimated_freed_bytes) })}` : "";
            storageEl.textContent = tKey("usbProfiles.diffStorage", "À écrire : {write} • Espace libre : {free}", {
                write: writeStr,
                free: freeStr,
            }) + freedStr;
        }

        let warnMsg = "";
        if (!diff.target_path) {
            warnMsg = tKey("usbProfiles.warnNoTarget", "Aucun dossier cible défini : sélectionnez votre clé USB.");
        } else if (!diff.target_exists) {
            warnMsg = tKey("usbProfiles.warnTargetOffline", "Support cible débranché ou introuvable ({path}).", { path: diff.target_path });
        } else if (!diff.enough_space) {
            warnMsg = tKey("usbProfiles.warnNotEnoughSpace", "Espace disque insuffisant sur la clé cible pour cette synchronisation.");
        } else if (diff.manifest_corrupt) {
            warnMsg = tKey("usbProfiles.warnManifestCorrupt", "Ancien manifeste USB illisible : une reconstruction propre sera effectuée.");
        }

        if (warnEl) {
            warnEl.textContent = warnMsg;
            warnEl.style.display = warnMsg ? "block" : "none";
        }
        if (launchSyncBtn) {
            launchSyncBtn.disabled = Boolean(!diff.target_path || (diff.target_exists && !diff.enough_space));
        }
    }

    async function loadProfiles(keepSelection = true) {
        try {
            const res = await fetch("/api/export/profiles");
            if (!res.ok) return [];
            const data = await res.json();
            profilesCache = Array.isArray(data.profiles) ? data.profiles : [];
            if (!keepSelection || !profilesCache.some((p) => p.id === selectedProfileId)) {
                selectedProfileId = "";
            }
            renderSelectOptions();
            return profilesCache;
        } catch (e) {
            return [];
        }
    }

    function applySelectedProfileToForm(profile) {
        if (!profile || !profile.config) return;
        const orphansCb = document.getElementById("usb-profile-delete-orphans");
        if (orphansCb) {
            orphansCb.checked = Boolean(profile.config.delete_orphans === true);
        }
        if (window.Exporter && typeof window.Exporter.applySavedProfileConfig === "function") {
            window.Exporter.applySavedProfileConfig(profile.config, profile.name);
        }
    }

    async function saveCurrentAsProfile() {
        const exp = window.Exporter;
        if (!exp || typeof exp.getSettings !== "function") return null;
        const currentSettings = exp.getSettings();
        const currentCart = typeof exp.getCart === "function" ? exp.getCart() : [];
        const orphansCb = document.getElementById("usb-profile-delete-orphans");
        const active = profilesCache.find((p) => p.id === selectedProfileId) || null;

        let chosenName = active ? active.name : (currentSettings.export_name || "Ma clé USB");
        if (typeof window.showModalPrompt === "function") {
            const prompted = await window.showModalPrompt(
                tKey("usbProfiles.promptSaveTitle", "Enregistrer le profil USB"),
                tKey("usbProfiles.promptSaveMsg", "Nom du profil USB (ex. Autoradio Clio, Clé Vacances) :"),
                chosenName
            );
            if (!prompted || !String(prompted).trim()) return null;
            chosenName = String(prompted).trim();
        }

        const isUpdatingSame = Boolean(active && active.name.toLowerCase() === chosenName.toLowerCase());
        const configPayload = {
            ...currentSettings,
            target_path: currentSettings.destination_dir || "",
            items: currentCart,
            delete_orphans: orphansCb ? Boolean(orphansCb.checked) : false,
        };

        try {
            const res = await fetch("/api/export/profiles", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: isUpdatingSame ? active.id : null,
                    name: chosenName,
                    config: configPayload,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.profile) {
                throw new Error(data.detail || "Erreur sauvegarde profil USB");
            }
            selectedProfileId = data.profile.id;
            await loadProfiles(true);
            if (typeof showToast === "function") {
                showToast(tKey("usbProfiles.savedToast", "Profil USB « {name} » enregistré.", { name: data.profile.name }), "success");
            }
            return data.profile;
        } catch (err) {
            if (typeof showToast === "function") showToast(err.message || "Erreur profil USB", "danger");
            return null;
        }
    }

    async function deleteSelectedProfile() {
        const active = profilesCache.find((p) => p.id === selectedProfileId);
        if (!active) return false;
        if (typeof window.showModalConfirm === "function") {
            const ok = await window.showModalConfirm(
                tKey("usbProfiles.deleteConfirmTitle", "Supprimer le profil USB"),
                tKey("usbProfiles.deleteConfirmMsg", "Supprimer le profil « {name} » ? Aucun fichier de la clé ne sera supprimé.", { name: active.name }),
                tKey("usbProfiles.deleteBtn", "Supprimer"),
                true
            );
            if (!ok) return false;
        }
        try {
            const res = await fetch(`/api/export/profiles/${encodeURIComponent(active.id)}`, { method: "DELETE" });
            if (res.ok) {
                selectedProfileId = "";
                renderDiffSummary(null);
                await loadProfiles(false);
                if (typeof showToast === "function") {
                    showToast(tKey("usbProfiles.deletedToast", "Profil USB supprimé."), "info");
                }
                return true;
            }
        } catch (e) {}
        return false;
    }

    async function runProfileDiff() {
        if (!selectedProfileId) return null;
        const destInput = document.getElementById("export-dest-input");
        const orphansCb = document.getElementById("usb-profile-delete-orphans");
        const targetOverride = destInput ? destInput.value.trim() : "";
        try {
            const res = await fetch(`/api/export/profiles/${encodeURIComponent(selectedProfileId)}/diff`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    target_path: targetOverride || null,
                    delete_orphans: orphansCb ? Boolean(orphansCb.checked) : false,
                }),
            });
            const diff = await res.json();
            if (!res.ok) throw new Error(diff.detail || "Erreur calcul Diff USB");
            renderDiffSummary(diff);
            return diff;
        } catch (err) {
            if (typeof showToast === "function") showToast(err.message || "Erreur Diff USB", "warning");
            return null;
        }
    }

    async function runProfileSync() {
        if (!selectedProfileId) return null;
        const destInput = document.getElementById("export-dest-input");
        const orphansCb = document.getElementById("usb-profile-delete-orphans");
        const targetOverride = destInput ? destInput.value.trim() : "";
        try {
            const res = await fetch(`/api/export/profiles/${encodeURIComponent(selectedProfileId)}/sync`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    target_path: targetOverride || null,
                    delete_orphans: orphansCb ? Boolean(orphansCb.checked) : false,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.detail || "Erreur synchronisation profil USB");

            if (data.nothing_to_do) {
                if (data.diff) renderDiffSummary(data.diff);
                await loadProfiles(true);
                if (typeof showToast === "function") {
                    showToast(tKey("usbProfiles.upToDateToast", "La clé USB est déjà 100 % à jour."), "success");
                }
                return data;
            }

            if (window.Exporter && typeof window.Exporter.attachProgressMonitor === "function") {
                window.Exporter.attachProgressMonitor();
            }
            if (typeof showToast === "function") {
                showToast(tKey("usbProfiles.syncStartedToast", "Synchronisation incrémentale USB lancée."), "info");
            }
            return data;
        } catch (err) {
            if (typeof showToast === "function") showToast(err.message || "Erreur synchronisation USB", "danger");
            return null;
        }
    }

    function initUsbProfilesUI() {
        const sel = document.getElementById("usb-profile-select");
        const saveBtn = document.getElementById("usb-profile-save-btn");
        const delBtn = document.getElementById("usb-profile-delete-btn");
        const diffBtn = document.getElementById("usb-profile-diff-btn");
        const syncBtn = document.getElementById("usb-profile-sync-btn");
        const launchSyncBtn = document.getElementById("usb-diff-launch-sync-btn");

        if (sel && !sel._soundstashBound) {
            sel._soundstashBound = true;
            sel.addEventListener("change", () => {
                selectedProfileId = sel.value || "";
                renderSelectOptions();
                renderDiffSummary(null);
                const found = profilesCache.find((p) => p.id === selectedProfileId);
                if (found) applySelectedProfileToForm(found);
            });
        }
        if (saveBtn && !saveBtn._soundstashBound) {
            saveBtn._soundstashBound = true;
            saveBtn.addEventListener("click", () => saveCurrentAsProfile());
        }
        if (delBtn && !delBtn._soundstashBound) {
            delBtn._soundstashBound = true;
            delBtn.addEventListener("click", () => deleteSelectedProfile());
        }
        if (diffBtn && !diffBtn._soundstashBound) {
            diffBtn._soundstashBound = true;
            diffBtn.addEventListener("click", () => runProfileDiff());
        }
        if (syncBtn && !syncBtn._soundstashBound) {
            syncBtn._soundstashBound = true;
            syncBtn.addEventListener("click", () => runProfileSync());
        }
        if (launchSyncBtn && !launchSyncBtn._soundstashBound) {
            launchSyncBtn._soundstashBound = true;
            launchSyncBtn.addEventListener("click", () => runProfileSync());
        }

        window.addEventListener("ws_export_progress", (ev) => {
            if (ev.detail && (ev.detail.status === "completed" || ev.detail.status === "cancelled") && selectedProfileId) {
                loadProfiles(true);
            }
        });

        loadProfiles(false);
    }

    window.UsbProfilesUI = {
        init: initUsbProfilesUI,
        loadProfiles,
        saveCurrentAsProfile,
        deleteSelectedProfile,
        runProfileDiff,
        runProfileSync,
        renderDiffSummary,
        getProfiles: () => profilesCache.slice(),
        getSelectedProfileId: () => selectedProfileId,
        getLastDiff: () => lastDiff,
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initUsbProfilesUI);
    } else {
        initUsbProfilesUI();
    }
})();
