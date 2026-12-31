/**
 * SoundStash Core - Modales Système & Notifications Toast
 * Remplace les dialogues bloquants natifs (alert, confirm, prompt) par des modales asynchrones et gère les toasts.
 */

// ===================================================
// Détection d'ouverture d'une modale générique
// ===================================================
function isCustomModalOpen() {
    const backdrop = document.getElementById("custom-modal-backdrop");
    return Boolean(backdrop && backdrop.classList.contains("active") && backdrop.style.display !== "none");
}
window.isCustomModalOpen = isCustomModalOpen;

let _customModalGen = 0;
const _trModal = (s) => (typeof window.t === "function" && typeof s === "string") ? window.t(s) : s;

function _bindModalEsc(onEscape) {
    function handler(e) {
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onEscape();
        }
    }
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
}

// ===================================================
// Modale Alert Personnalisée
// ===================================================
function showModalAlert(title, message, type = "info") {
    return new Promise((resolve) => {
        const myGen = ++_customModalGen;
        const backdrop = document.getElementById("custom-modal-backdrop");
        const titleEl = document.getElementById("modal-title");
        const msgEl = document.getElementById("modal-message");
        const iconBox = document.getElementById("modal-icon-box");
        const inputEl = document.getElementById("modal-input");
        const btnCancel = document.getElementById("modal-btn-cancel");
        const btnConfirm = document.getElementById("modal-btn-confirm");
        const btnExtra = document.getElementById("modal-btn-extra");

        titleEl.textContent = _trModal(title);
        msgEl.textContent = _trModal(message);
        iconBox.className = `modal-icon-box icon-${type}`;
        iconBox.innerHTML = (window.ICONS_SVG && window.ICONS_SVG[type]) || (window.ICONS_SVG && window.ICONS_SVG.info) || "";

        if (inputEl) inputEl.style.display = "none";
        if (btnExtra) btnExtra.style.display = "none";

        btnCancel.style.display = "none";
        btnConfirm.style.display = "inline-flex";
        btnConfirm.textContent = "OK";
        btnConfirm.className = "btn btn-primary";

        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");

        let unbindEsc = () => {};
        function cleanup(result) {
            unbindEsc();
            btnConfirm.removeEventListener("click", onConfirm);
            if (_customModalGen === myGen) {
                backdrop.classList.remove("active");
                setTimeout(() => {
                    if (_customModalGen === myGen) {
                        backdrop.style.display = "none";
                    }
                }, 200);
            }
            resolve(result);
        }

        function onConfirm() { cleanup(true); }

        unbindEsc = _bindModalEsc(onConfirm);
        btnConfirm.addEventListener("click", onConfirm, { once: true });
        btnConfirm.focus();
    });
}
window.showModalAlert = showModalAlert;

// ===================================================
// Modale Confirm Personnalisée
// ===================================================
function showModalConfirm(title, message, confirmText = "Confirmer", isDanger = false, cancelText = "Annuler") {
    return new Promise((resolve) => {
        const myGen = ++_customModalGen;
        const backdrop = document.getElementById("custom-modal-backdrop");
        const titleEl = document.getElementById("modal-title");
        const msgEl = document.getElementById("modal-message");
        const iconBox = document.getElementById("modal-icon-box");
        const btnCancel = document.getElementById("modal-btn-cancel");
        const btnConfirm = document.getElementById("modal-btn-confirm");
        const btnExtra = document.getElementById("modal-btn-extra");

        const type = isDanger ? "danger" : "warning";
        titleEl.textContent = _trModal(title);
        msgEl.textContent = _trModal(message);
        iconBox.className = `modal-icon-box icon-${type}`;
        iconBox.innerHTML = (window.ICONS_SVG && window.ICONS_SVG[type]) || (window.ICONS_SVG && window.ICONS_SVG.warning) || "";

        const inputEl = document.getElementById("modal-input");
        if (inputEl) inputEl.style.display = "none";
        if (btnExtra) btnExtra.style.display = "none";

        btnCancel.style.display = "inline-flex";
        btnCancel.textContent = _trModal(cancelText);
        btnConfirm.style.display = "inline-flex";
        btnConfirm.textContent = _trModal(confirmText);
        btnConfirm.className = isDanger ? "btn btn-danger" : "btn btn-primary";

        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");

        let unbindEsc = () => {};
        function onBackdropClick(e) {
            if (e.target === backdrop) onCancel();
        }
        function cleanup(result) {
            unbindEsc();
            btnConfirm.removeEventListener("click", onConfirm);
            btnCancel.removeEventListener("click", onCancel);
            backdrop.removeEventListener("click", onBackdropClick);
            if (_customModalGen === myGen) {
                backdrop.classList.remove("active");
                setTimeout(() => {
                    if (_customModalGen === myGen) {
                        backdrop.style.display = "none";
                        btnCancel.textContent = _trModal("Annuler");
                    }
                }, 200);
            }
            resolve(result);
        }

        function onConfirm() { cleanup(true); }
        function onCancel() { cleanup(false); }

        unbindEsc = _bindModalEsc(onCancel);
        btnConfirm.addEventListener("click", onConfirm, { once: true });
        btnCancel.addEventListener("click", onCancel, { once: true });
        backdrop.addEventListener("click", onBackdropClick);
        btnConfirm.focus();
    });
}
window.showModalConfirm = showModalConfirm;

// ===================================================
// Modale Prompt Personnalisée
// ===================================================
function showModalPrompt(title, message, defaultValue = "", placeholder = "") {
    return new Promise((resolve) => {
        const myGen = ++_customModalGen;
        const backdrop = document.getElementById("custom-modal-backdrop");
        const titleEl = document.getElementById("modal-title");
        const msgEl = document.getElementById("modal-message");
        const iconBox = document.getElementById("modal-icon-box");
        const inputEl = document.getElementById("modal-input");
        const btnCancel = document.getElementById("modal-btn-cancel");
        const btnConfirm = document.getElementById("modal-btn-confirm");
        const btnExtra = document.getElementById("modal-btn-extra");

        titleEl.textContent = _trModal(title);
        msgEl.textContent = _trModal(message);
        iconBox.className = "modal-icon-box icon-info";
        iconBox.innerHTML = (window.ICONS_SVG && window.ICONS_SVG.info) || "";

        if (btnExtra) btnExtra.style.display = "none";
        if (inputEl) {
            inputEl.style.display = "block";
            inputEl.value = defaultValue;
            inputEl.placeholder = _trModal(placeholder);
        }

        btnCancel.style.display = "inline-flex";
        btnCancel.textContent = _trModal("Annuler");
        btnConfirm.style.display = "inline-flex";
        btnConfirm.textContent = _trModal("Valider");
        btnConfirm.className = "btn btn-primary";

        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");

        if (inputEl) {
            setTimeout(() => {
                if (_customModalGen === myGen) {
                    inputEl.focus();
                    inputEl.select();
                }
            }, 60);
        }

        let unbindEsc = () => {};
        function cleanup(result) {
            unbindEsc();
            btnConfirm.removeEventListener("click", onConfirm);
            btnCancel.removeEventListener("click", onCancel);
            if (inputEl) inputEl.removeEventListener("keydown", onKeyDown);
            if (_customModalGen === myGen) {
                backdrop.classList.remove("active");
                setTimeout(() => {
                    if (_customModalGen === myGen) {
                        backdrop.style.display = "none";
                        if (inputEl) {
                            inputEl.style.display = "none";
                            inputEl.value = "";
                        }
                    }
                }, 200);
            }
            resolve(result);
        }

        function onConfirm() {
            const val = inputEl ? inputEl.value.trim() : "";
            cleanup(val);
        }
        function onCancel() { cleanup(null); }
        function onKeyDown(e) {
            if (e.key === "Enter") {
                e.preventDefault();
                onConfirm();
            }
        }

        unbindEsc = _bindModalEsc(onCancel);
        btnConfirm.addEventListener("click", onConfirm, { once: true });
        btnCancel.addEventListener("click", onCancel, { once: true });
        if (inputEl) inputEl.addEventListener("keydown", onKeyDown);
    });
}
window.showModalPrompt = showModalPrompt;

// ===================================================
// Modale à 3 Choix Personnalisée
// ===================================================
function showModalChoice3(title, message, confirmText = "Confirmer", cancelText = "Annuler", extraText = "Extra", isDangerExtra = true) {
    return new Promise((resolve) => {
        const myGen = ++_customModalGen;
        const backdrop = document.getElementById("custom-modal-backdrop");
        const titleEl = document.getElementById("modal-title");
        const msgEl = document.getElementById("modal-message");
        const iconBox = document.getElementById("modal-icon-box");
        const btnCancel = document.getElementById("modal-btn-cancel");
        const btnConfirm = document.getElementById("modal-btn-confirm");
        const btnExtra = document.getElementById("modal-btn-extra");
        const dialogEl = backdrop ? backdrop.querySelector(".modal-dialog") : null;
        const footerEl = backdrop ? backdrop.querySelector(".modal-footer") : null;

        if (dialogEl) dialogEl.classList.add("modal-choice-3");
        if (footerEl) footerEl.classList.add("modal-footer-choice-3");

        titleEl.textContent = _trModal(title);
        msgEl.textContent = _trModal(message);
        iconBox.className = "modal-icon-box icon-warning";
        iconBox.innerHTML = (window.ICONS_SVG && window.ICONS_SVG.warning) || "";

        const inputEl = document.getElementById("modal-input");
        if (inputEl) inputEl.style.display = "none";

        btnConfirm.style.display = "inline-flex";
        btnConfirm.textContent = _trModal(confirmText);
        btnConfirm.className = "btn btn-primary";

        btnCancel.style.display = "inline-flex";
        btnCancel.textContent = _trModal(cancelText);
        btnCancel.className = "btn btn-secondary";

        if (btnExtra) {
            btnExtra.style.display = "inline-flex";
            btnExtra.textContent = _trModal(extraText);
            btnExtra.className = isDangerExtra ? "btn btn-danger-ghost" : "btn btn-secondary";
        }

        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");

        let unbindEsc = () => {};
        function onBackdropClick(e) {
            if (e.target === backdrop) onCancel();
        }
        function cleanup(result) {
            unbindEsc();
            btnConfirm.removeEventListener("click", onConfirm);
            btnCancel.removeEventListener("click", onCancel);
            if (btnExtra) btnExtra.removeEventListener("click", onExtra);
            backdrop.removeEventListener("click", onBackdropClick);
            if (_customModalGen === myGen) {
                backdrop.classList.remove("active");
                setTimeout(() => {
                    if (_customModalGen === myGen) {
                        backdrop.style.display = "none";
                        if (dialogEl) dialogEl.classList.remove("modal-choice-3");
                        if (footerEl) footerEl.classList.remove("modal-footer-choice-3");
                        if (btnExtra) {
                            btnExtra.style.display = "none";
                            btnExtra.textContent = "Extra";
                        }
                        btnCancel.textContent = _trModal("Annuler");
                    }
                }, 200);
            }
            resolve(result);
        }

        function onConfirm() { cleanup("confirm"); }
        function onCancel() { cleanup("cancel"); }
        function onExtra() { cleanup("extra"); }

        unbindEsc = _bindModalEsc(onCancel);
        btnConfirm.addEventListener("click", onConfirm, { once: true });
        btnCancel.addEventListener("click", onCancel, { once: true });
        if (btnExtra) btnExtra.addEventListener("click", onExtra, { once: true });
        backdrop.addEventListener("click", onBackdropClick);
        btnConfirm.focus();
    });
}
window.showModalChoice3 = showModalChoice3;

// ===================================================
// Modale Dédiée : Conflit d'Exportation Album en Collection
// ===================================================
function showExportConflictModal(albumTitle, artistName, existingTracksCount = 0, defaultPolicy = "merge") {
    return new Promise((resolve) => {
        const backdrop = document.getElementById("export-conflict-modal-backdrop");
        if (!backdrop) {
            resolve(defaultPolicy || "merge");
            return;
        }

        const albumEl = document.getElementById("export-conflict-album-name");
        const artistEl = document.getElementById("export-conflict-artist-name");
        const tracksEl = document.getElementById("export-conflict-tracks-count");
        const confirmBtn = document.getElementById("export-conflict-confirm-btn");
        const cancelBtn = document.getElementById("export-conflict-cancel-btn");

        if (albumEl) albumEl.textContent = albumTitle || "Album";
        if (artistEl) artistEl.textContent = artistName || _trModal("Artiste");
        if (tracksEl) {
            const count = parseInt(existingTracksCount, 10) || 0;
            tracksEl.textContent = _trModal(`${count} piste${count > 1 ? "s" : ""}`);
        }

        const effPolicy = (defaultPolicy && ["merge", "overwrite", "distinct"].includes(defaultPolicy)) ? defaultPolicy : "merge";
        const radio = backdrop.querySelector(`input[name="modal-conflict-choice"][value="${effPolicy}"]`);
        if (radio) radio.checked = true;

        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");

        let unbindEsc = () => {};
        function cleanup(result) {
            unbindEsc();
            backdrop.classList.remove("active");
            setTimeout(() => {
                backdrop.style.display = "none";
            }, 200);
            confirmBtn.removeEventListener("click", onConfirm);
            cancelBtn.removeEventListener("click", onCancel);
            backdrop.removeEventListener("click", onBackdropClick);
            resolve(result);
        }

        function onConfirm() {
            const selected = backdrop.querySelector('input[name="modal-conflict-choice"]:checked');
            const policy = selected ? selected.value : "merge";
            cleanup(policy);
        }

        function onCancel() {
            cleanup(null);
        }

        function onBackdropClick(e) {
            if (e.target === backdrop) {
                cleanup(null);
            }
        }

        unbindEsc = _bindModalEsc(onCancel);
        confirmBtn.addEventListener("click", onConfirm, { once: true });
        cancelBtn.addEventListener("click", onCancel, { once: true });
        backdrop.addEventListener("click", onBackdropClick);
        confirmBtn.focus();
    });
}
window.showExportConflictModal = showExportConflictModal;

// =========================================================
// Notifications Toast Universelles (Premier plan absolu)
// =========================================================
let _lastToastMessage = null;
let _lastToastTime = 0;

function showToast(message, arg2 = null, arg3 = null, arg4 = null) {
    const container = document.getElementById("toast-container");
    if (!container) return;

    // Protection anti-inondation / dédoublonnage strict (évite les rafales de notifications identiques)
    const now = Date.now();
    if (message && message === _lastToastMessage && (now - _lastToastTime < 1200)) {
        return;
    }
    _lastToastMessage = message;
    _lastToastTime = now;

    // Plafonnement du nombre de toasts visibles simultanés (évite de masquer l'interface)
    while (container.children.length >= 4) {
        container.firstElementChild.remove();
    }

    let type = "info";
    let actionLabel = null;
    let actionCallback = null;

    if (typeof arg2 === "function") {
        actionCallback = arg2;
    } else if (typeof arg3 === "function") {
        if (["success", "info", "warning", "danger", "error"].includes(String(arg2).toLowerCase())) {
            type = String(arg2).toLowerCase();
            actionCallback = arg3;
        } else {
            actionLabel = arg2;
            actionCallback = arg3;
        }
    } else if (typeof arg4 === "function") {
        type = String(arg2).toLowerCase();
        actionLabel = arg3;
        actionCallback = arg4;
    } else if (arg2 && typeof arg2 === "string") {
        const lower = arg2.toLowerCase();
        if (["success", "info", "warning", "danger", "error"].includes(lower)) {
            type = lower;
        } else {
            actionLabel = arg2;
        }
    }
    if (type === "error") type = "danger";

    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;

    // Icône vectorielle réactive
    const iconSpan = document.createElement("span");
    iconSpan.className = "toast-icon";
    if (type === "success") {
        iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
    } else if (type === "danger") {
        iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`;
    } else if (type === "warning") {
        iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#f59e0b" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
    } else {
        iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`;
    }
    toast.appendChild(iconSpan);

    const content = document.createElement("div");
    content.className = "toast-content";
    content.textContent = _trModal(message);
    toast.appendChild(content);

    // Bouton d'action optionnel
    if (actionLabel && actionCallback) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "toast-action-btn";
        btn.textContent = _trModal(actionLabel);
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            actionCallback();
            toast.remove();
        });
        toast.appendChild(btn);
    }

    // Bouton fermeture directe
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close-btn";
    closeBtn.innerHTML = "&times;";
    closeBtn.title = _trModal("Fermer");
    closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        toast.style.opacity = "0";
        toast.style.transform = "translateX(110%)";
        setTimeout(() => toast.remove(), 250);
    });
    toast.appendChild(closeBtn);

    // Clic n'importe où pour fermer
    toast.addEventListener("click", () => {
        toast.style.opacity = "0";
        toast.style.transform = "translateX(110%)";
        setTimeout(() => toast.remove(), 250);
    });

    container.appendChild(toast);

    const customDuration = (typeof arg3 === "number" && arg3 > 0) ? arg3 : null;
    const duration = customDuration || (type === "danger" || type === "warning" ? 5500 : 4200);
    setTimeout(() => {
        if (toast.parentElement) {
            toast.style.opacity = "0";
            toast.style.transform = "translateX(110%)";
            toast.style.transition = "opacity 0.3s ease, transform 0.3s ease";
            setTimeout(() => toast.remove(), 300);
        }
    }, duration);
}
window.showToast = showToast;

// =========================================================
// Notifications Flottantes Spéciales de Synchronisation (Orange / Vert)
// =========================================================
function showSyncToast(message, color = "orange", detail = "", duration = 5000) {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const toast = document.createElement("div");
    const isOrange = color === "orange" || color === "warning";
    toast.className = `toast ${isOrange ? 'toast-sync-orange' : 'toast-sync-green'}`;

    const iconSpan = document.createElement("span");
    iconSpan.className = "toast-sync-icon";
    if (isOrange) {
        iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>`;
    } else {
        iconSpan.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
    }
    toast.appendChild(iconSpan);

    const content = document.createElement("div");
    content.className = "toast-content";
    
    const msgEl = document.createElement("div");
    msgEl.className = "toast-sync-title";
    msgEl.textContent = _trModal(message);
    content.appendChild(msgEl);

    if (detail) {
        const detailEl = document.createElement("div");
        detailEl.className = "toast-sync-detail";
        detailEl.textContent = _trModal(detail);
        content.appendChild(detailEl);
    }

    toast.appendChild(content);

    // Clic pour fermer immédiatement
    toast.addEventListener("click", () => {
        toast.style.opacity = "0";
        toast.style.transform = "translateX(100%)";
        setTimeout(() => toast.remove(), 250);
    });

    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = "0";
        toast.style.transform = "translateX(100%)";
        toast.style.transition = "opacity 0.3s ease, transform 0.3s ease";
        setTimeout(() => toast.remove(), 300);
    }, duration);
}
window.showSyncToast = showSyncToast;
