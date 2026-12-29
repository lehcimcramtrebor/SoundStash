/**
 * SoundStash Extras - Manuel Utilisateur v8.1.1, Modale de Découverte au Démarrage & Assistant Dossiers
 * - Manuel complet à barre latérale fixe (6 sections v8.1.1, responsive <= 820px, verrouillage scroll strict)
 * - Modale de découverte au démarrage interactive (carrousel 6 cartes SVG, persistance show_startup_guide)
 * - Assistant de configuration initiale des dossiers (prioritaire si Dossier Maître non encore configuré)
 */

const STARTUP_GUIDE_STORAGE_KEY = "soundstash_show_startup_guide";
const STARTUP_GUIDE_LAST_SEEN_VERSION_KEY = "soundstash_startup_guide_last_seen_version";
const STARTUP_GUIDE_TOTAL_CARDS = 7;

// =========================================================
// Verrouillage strict du scroll arrière-plan (Manuel & Découverte)
// =========================================================
function createModalBackgroundScrollLock({ backdropId, dialogId, htmlClass }) {
    let isLocked = false;
    let lastTouchX = 0;
    let lastTouchY = 0;

    function isBackdropOpen(backdrop) {
        return Boolean(backdrop && backdrop.classList.contains("active") && backdrop.style.display !== "none");
    }

    function canScrollWithinContainer(startNode, boundaryContainer, deltaX, deltaY) {
        let node = startNode instanceof Element ? startNode : null;
        const isHorizontal = Math.abs(deltaX) > Math.abs(deltaY) && deltaX !== 0;

        while (node && boundaryContainer && boundaryContainer.contains(node)) {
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

    function onWheel(e) {
        const backdrop = document.getElementById(backdropId);
        const dialog = document.getElementById(dialogId);
        if (!isBackdropOpen(backdrop) || !dialog) {
            disable();
            return;
        }
        const targetNode = e.target instanceof Element
            ? e.target
            : (e.target && e.target.parentElement ? e.target.parentElement : null);
        if (!targetNode || !dialog.contains(targetNode)) {
            e.preventDefault();
            return;
        }
        if (!canScrollWithinContainer(targetNode, dialog, e.deltaX || 0, e.deltaY || 0)) {
            e.preventDefault();
        }
    }

    function onTouchStart(e) {
        if (e.touches && e.touches.length > 0) {
            lastTouchX = e.touches[0].clientX;
            lastTouchY = e.touches[0].clientY;
        }
    }

    function onTouchMove(e) {
        const backdrop = document.getElementById(backdropId);
        const dialog = document.getElementById(dialogId);
        if (!isBackdropOpen(backdrop) || !dialog) {
            disable();
            return;
        }
        if (!e.touches || e.touches.length === 0) return;
        const curX = e.touches[0].clientX;
        const curY = e.touches[0].clientY;
        const deltaX = lastTouchX - curX;
        const deltaY = lastTouchY - curY;
        lastTouchX = curX;
        lastTouchY = curY;

        const targetNode = e.target instanceof Element
            ? e.target
            : (e.target && e.target.parentElement ? e.target.parentElement : null);
        if (!targetNode || !dialog.contains(targetNode)) {
            e.preventDefault();
            return;
        }
        if (!canScrollWithinContainer(targetNode, dialog, deltaX, deltaY)) {
            e.preventDefault();
        }
    }

    function enable() {
        document.documentElement.classList.add(htmlClass);
        document.body.classList.add(htmlClass);
        if (!isLocked) {
            isLocked = true;
            window.addEventListener("wheel", onWheel, { passive: false, capture: true });
            window.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
            window.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
        }
    }

    function disable() {
        document.documentElement.classList.remove(htmlClass);
        document.body.classList.remove(htmlClass);
        if (isLocked) {
            isLocked = false;
            window.removeEventListener("wheel", onWheel, { capture: true });
            window.removeEventListener("touchstart", onTouchStart, { capture: true });
            window.removeEventListener("touchmove", onTouchMove, { capture: true });
        }
    }

    return { enable, disable };
}

const _userGuideScrollLock = createModalBackgroundScrollLock({
    backdropId: "user-guide-modal-backdrop",
    dialogId: "user-guide-modal",
    htmlClass: "user-guide-modal-open"
});

const _startupGuideScrollLock = createModalBackgroundScrollLock({
    backdropId: "startup-guide-backdrop",
    dialogId: "startup-guide-modal",
    htmlClass: "startup-guide-modal-open"
});

// =========================================================
// Grand Manuel Utilisateur SoundStash v8.1.1
// =========================================================
function setupUserGuideModal() {
    const backdrop = document.getElementById("user-guide-modal-backdrop");
    const closeBtn = document.getElementById("close-user-guide-btn");
    const closeFooterBtn = document.getElementById("btn-user-guide-close-footer");
    const openStartupFromManualBtn = document.getElementById("btn-manual-open-startup-guide");
    const contentEl = document.getElementById("user-guide-content");
    const navItems = Array.from(document.querySelectorAll("#user-guide-modal-backdrop .guide-nav-item[data-guide-target]"));

    if (!backdrop) return;

    function activateGuideSection(targetId, shouldScroll = true) {
        if (!targetId) return;
        navItems.forEach((b) => {
            b.classList.toggle("active", b.getAttribute("data-guide-target") === targetId);
        });
        if (shouldScroll && contentEl) {
            const targetEl = contentEl.querySelector("#" + targetId) || document.getElementById(targetId);
            if (targetEl) {
                const topOffset = Math.max(0, targetEl.offsetTop - contentEl.offsetTop - 12);
                contentEl.scrollTo({ top: topOffset, behavior: "smooth" });
            }
        }
    }

    function openGuide(initialSectionId = "") {
        if (typeof window.hydrateUiIcons === "function") {
            window.hydrateUiIcons(backdrop);
        }
        if (window.I18n && typeof window.I18n.applyLanguageToDOM === "function") {
            window.I18n.applyLanguageToDOM();
        }
        backdrop.style.display = "flex";
        void backdrop.offsetWidth;
        backdrop.classList.add("active");
        _userGuideScrollLock.enable();
        if (initialSectionId) {
            activateGuideSection(initialSectionId, true);
        } else if (contentEl) {
            contentEl.scrollTop = 0;
            if (navItems[0]) {
                activateGuideSection(navItems[0].getAttribute("data-guide-target"), false);
            }
        }
    }

    function closeGuide() {
        _userGuideScrollLock.disable();
        backdrop.classList.remove("active");
        setTimeout(() => {
            if (!backdrop.classList.contains("active")) {
                backdrop.style.display = "none";
            }
        }, 200);
    }

    if (closeBtn) closeBtn.addEventListener("click", closeGuide);
    if (closeFooterBtn) closeFooterBtn.addEventListener("click", closeGuide);

    if (openStartupFromManualBtn) {
        openStartupFromManualBtn.addEventListener("click", () => {
            closeGuide();
            openStartupGuideModal(0);
        });
    }

    backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeGuide();
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && backdrop.classList.contains("active")) {
            closeGuide();
            e.stopPropagation();
        }
    });

    navItems.forEach((btn) => {
        btn.addEventListener("click", () => {
            const targetId = btn.getAttribute("data-guide-target");
            activateGuideSection(targetId, true);
        });
    });

    if (contentEl) {
        contentEl.addEventListener("scroll", () => {
            const sections = Array.from(contentEl.querySelectorAll(".guide-section[id]"));
            if (!sections.length) return;
            const probeY = contentEl.scrollTop + 80;
            let activeId = sections[0].id;
            for (let i = 0; i < sections.length; i++) {
                const secTop = sections[i].offsetTop - contentEl.offsetTop;
                if (secTop <= probeY) {
                    activeId = sections[i].id;
                }
            }
            activateGuideSection(activeId, false);
        }, { passive: true });
    }

    const btnHeaderHelp = document.getElementById("btn-header-help");
    if (btnHeaderHelp) btnHeaderHelp.addEventListener("click", () => openGuide());

    const btnSettingsManual = document.getElementById("btn-settings-header-manual");
    if (btnSettingsManual) btnSettingsManual.addEventListener("click", () => openGuide());

    const btnSubtabManual = document.getElementById("btn-settings-open-manual");
    if (btnSubtabManual) btnSubtabManual.addEventListener("click", () => openGuide());

    const btnWizardManual = document.getElementById("btn-wizard-open-manual");
    if (btnWizardManual) btnWizardManual.addEventListener("click", () => openGuide());

    window.openUserGuideModal = openGuide;
    window.closeUserGuideModal = closeGuide;
    window.activateUserGuideSection = activateGuideSection;
}

// =========================================================
// Modale de Découverte au Démarrage v8.1.1 (6 Cartes SVG)
// =========================================================
let _currentStartupSlideIndex = 0;
let _startupBootEvaluated = false;

function getCurrentAppVersionForGuide(cfg = null) {
    const sourceCfg = cfg || window.currentConfig || null;
    const raw = (sourceCfg && sourceCfg.app_version)
        || (window.currentConfig && window.currentConfig.app_version)
        || (window.AppUpdater && window.AppUpdater.currentVersion)
        || "";
    return String(raw || "").trim();
}

function getLastSeenStartupGuideVersion() {
    try {
        return String(localStorage.getItem(STARTUP_GUIDE_LAST_SEEN_VERSION_KEY) || "").trim();
    } catch (e) {
        return "";
    }
}

function markStartupGuideVersionSeen(cfg = null) {
    const ver = getCurrentAppVersionForGuide(cfg);
    if (!ver) return "";
    try {
        localStorage.setItem(STARTUP_GUIDE_LAST_SEEN_VERSION_KEY, ver);
    } catch (e) {}
    return ver;
}

function getEffectiveShowStartupGuide(cfg = null) {
    const sourceCfg = cfg || window.currentConfig || null;
    if (sourceCfg && typeof sourceCfg.show_startup_guide === "boolean") {
        return sourceCfg.show_startup_guide;
    }
    try {
        const stored = localStorage.getItem(STARTUP_GUIDE_STORAGE_KEY);
        if (stored === "false") return false;
        if (stored === "true") return true;
    } catch (e) {}
    return true;
}

async function persistShowStartupGuide(showOnStartup) {
    const boolVal = Boolean(showOnStartup);
    try {
        localStorage.setItem(STARTUP_GUIDE_STORAGE_KEY, boolVal ? "true" : "false");
    } catch (e) {}
    if (!boolVal) {
        markStartupGuideVersionSeen();
    }
    if (window.currentConfig && typeof window.currentConfig === "object") {
        window.currentConfig.show_startup_guide = boolVal;
    }
    const checkbox = document.getElementById("startup-guide-open-checkbox");
    if (checkbox && checkbox.checked !== boolVal) {
        checkbox.checked = boolVal;
    }
    try {
        const res = await fetch("/api/config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ show_startup_guide: boolVal })
        });
        if (res && res.ok) {
            const payload = await res.json();
            if (payload && payload.config && typeof payload.config.show_startup_guide === "boolean" && window.currentConfig) {
                window.currentConfig.show_startup_guide = payload.config.show_startup_guide;
            }
        }
    } catch (err) {
        console.warn("[StartupGuide] Sauvegarde distante différée (localStorage synchronisé):", err);
    }
    return boolVal;
}

function goToStartupGuideSlide(index) {
    const clamped = Math.max(0, Math.min(STARTUP_GUIDE_TOTAL_CARDS - 1, Number(index) || 0));
    _currentStartupSlideIndex = clamped;

    const slides = document.querySelectorAll("#startup-guide-slides .startup-guide-slide");
    slides.forEach((slide, idx) => {
        const isActive = idx === clamped;
        slide.classList.toggle("active", isActive);
        slide.setAttribute("aria-hidden", isActive ? "false" : "true");
    });

    const stepBtns = document.querySelectorAll("#startup-guide-steps .startup-guide-step-btn");
    stepBtns.forEach((btn, idx) => {
        const isActive = idx === clamped;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
    });

    const counterEl = document.getElementById("startup-guide-counter");
    if (counterEl) {
        counterEl.textContent = `${clamped + 1} / ${STARTUP_GUIDE_TOTAL_CARDS}`;
    }

    const prevBtn = document.getElementById("startup-guide-prev-btn");
    if (prevBtn) {
        prevBtn.disabled = clamped === 0;
    }

    const nextBtn = document.getElementById("startup-guide-next-btn");
    const nextLabel = document.getElementById("startup-guide-next-label");
    const isLast = clamped === STARTUP_GUIDE_TOTAL_CARDS - 1;
    if (nextBtn) {
        nextBtn.dataset.action = isLast ? "finish" : "next";
    }
    if (nextLabel) {
        const key = isLast ? "startupGuide.finishBtn" : "startupGuide.nextBtn";
        nextLabel.setAttribute("data-i18n", key);
        if (window.I18n && typeof window.I18n.tk === "function") {
            nextLabel.textContent = window.I18n.tk(key);
        } else {
            nextLabel.textContent = isLast ? "C'est parti !" : "Suivant";
        }
    }

    const bodyEl = document.getElementById("startup-guide-body");
    if (bodyEl) {
        bodyEl.scrollTop = 0;
    }
    return clamped;
}

function openStartupGuideModal(startSlide = 0, cfg = null) {
    const backdrop = document.getElementById("startup-guide-backdrop");
    if (!backdrop) return false;

    if (typeof window.hydrateUiIcons === "function") {
        window.hydrateUiIcons(backdrop);
    }
    if (window.I18n && typeof window.I18n.applyLanguageToDOM === "function") {
        window.I18n.applyLanguageToDOM();
    }

    markStartupGuideVersionSeen(cfg);

    const checkbox = document.getElementById("startup-guide-open-checkbox");
    if (checkbox) {
        checkbox.checked = getEffectiveShowStartupGuide(cfg);
    }

    goToStartupGuideSlide(startSlide);
    backdrop.style.display = "flex";
    void backdrop.offsetWidth;
    backdrop.classList.add("active");
    _startupGuideScrollLock.enable();
    return true;
}

function closeStartupGuideModal() {
    const backdrop = document.getElementById("startup-guide-backdrop");
    const checkbox = document.getElementById("startup-guide-open-checkbox");
    markStartupGuideVersionSeen();
    if (checkbox && checkbox.checked !== getEffectiveShowStartupGuide()) {
        persistShowStartupGuide(checkbox.checked);
    }
    _startupGuideScrollLock.disable();
    if (!backdrop) return;
    backdrop.classList.remove("active");
    setTimeout(() => {
        if (!backdrop.classList.contains("active")) {
            backdrop.style.display = "none";
        }
    }, 200);
}

function isAnyBlockingModalOpenForStartupGuide() {
    const blockingBackdrops = [
        "welcome-wizard-backdrop",
        "settings-modal-backdrop",
        "user-guide-modal-backdrop",
        "migration-modal-backdrop"
    ];
    for (const id of blockingBackdrops) {
        const el = document.getElementById(id);
        if (el && (el.classList.contains("active") || el.style.display === "flex")) {
            return true;
        }
    }
    if (typeof window.isCustomModalOpen === "function" && window.isCustomModalOpen()) {
        return true;
    }
    return false;
}

function maybeAutoOpenStartupGuide(cfg = null) {
    const effectiveCfg = cfg || window.currentConfig || {};
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get("modal") === "startup-guide" || urlParams.get("startup_guide") === "open") {
        openStartupGuideModal(0);
        return { opened: true, reason: "url_param" };
    }

    const isAudit = urlParams.has("tab") || urlParams.has("modal") || urlParams.has("theme") || urlParams.has("wizard");
    if (isAudit) {
        return { opened: false, reason: "audit_url" };
    }

    const hasLibraryConfigured = Boolean(effectiveCfg.library_dir && String(effectiveCfg.library_dir).trim());
    const hideWelcomeWizard = localStorage.getItem("ytm_hide_welcome_wizard") === "true";
    if (!hasLibraryConfigured && !hideWelcomeWizard) {
        return { opened: false, reason: "welcome_wizard_priority" };
    }

    if (isAnyBlockingModalOpenForStartupGuide()) {
        return { opened: false, reason: "another_modal_open" };
    }

    if (!getEffectiveShowStartupGuide(effectiveCfg)) {
        const currentVer = getCurrentAppVersionForGuide(effectiveCfg);
        const lastSeenVer = getLastSeenStartupGuideVersion();
        if (currentVer && lastSeenVer !== currentVer) {
            markStartupGuideVersionSeen(effectiveCfg);
            openStartupGuideModal(0, effectiveCfg);
            return { opened: true, reason: "version_updated", version: currentVer };
        }
        return { opened: false, reason: "disabled_by_user" };
    }

    markStartupGuideVersionSeen(effectiveCfg);
    openStartupGuideModal(0, effectiveCfg);
    return { opened: true, reason: "auto_startup" };
}

function setupStartupGuideModal() {
    const backdrop = document.getElementById("startup-guide-backdrop");
    if (!backdrop) return;

    const closeBtn = document.getElementById("close-startup-guide-btn");
    const prevBtn = document.getElementById("startup-guide-prev-btn");
    const nextBtn = document.getElementById("startup-guide-next-btn");
    const openManualBtn = document.getElementById("startup-guide-open-manual-btn");
    const openCheckbox = document.getElementById("startup-guide-open-checkbox");
    const stepBtns = document.querySelectorAll("#startup-guide-steps .startup-guide-step-btn");
    const openFromSettingsBtn = document.getElementById("btn-settings-open-startup-guide");

    if (closeBtn) closeBtn.addEventListener("click", closeStartupGuideModal);

    if (prevBtn) {
        prevBtn.addEventListener("click", () => {
            if (_currentStartupSlideIndex > 0) {
                goToStartupGuideSlide(_currentStartupSlideIndex - 1);
            }
        });
    }

    if (nextBtn) {
        nextBtn.addEventListener("click", () => {
            if (_currentStartupSlideIndex < STARTUP_GUIDE_TOTAL_CARDS - 1) {
                goToStartupGuideSlide(_currentStartupSlideIndex + 1);
            } else {
                closeStartupGuideModal();
            }
        });
    }

    stepBtns.forEach((btn) => {
        btn.addEventListener("click", () => {
            const idx = parseInt(btn.getAttribute("data-step-index"), 10);
            if (!Number.isNaN(idx)) {
                goToStartupGuideSlide(idx);
            }
        });
    });

    if (openCheckbox) {
        openCheckbox.addEventListener("change", (e) => {
            persistShowStartupGuide(Boolean(e.target.checked));
        });
    }

    if (openManualBtn) {
        openManualBtn.addEventListener("click", () => {
            closeStartupGuideModal();
            if (typeof window.openUserGuideModal === "function") {
                window.openUserGuideModal();
            }
        });
    }

    if (openFromSettingsBtn) {
        openFromSettingsBtn.addEventListener("click", () => {
            if (typeof window.closeSettingsModal === "function") {
                window.closeSettingsModal();
            }
            openStartupGuideModal(0);
        });
    }

    backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeStartupGuideModal();
    });

    document.addEventListener("keydown", (e) => {
        if (!backdrop.classList.contains("active") || backdrop.style.display === "none") return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeStartupGuideModal();
        } else if (e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            if (_currentStartupSlideIndex < STARTUP_GUIDE_TOTAL_CARDS - 1) {
                goToStartupGuideSlide(_currentStartupSlideIndex + 1);
            }
        } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            if (_currentStartupSlideIndex > 0) {
                goToStartupGuideSlide(_currentStartupSlideIndex - 1);
            }
        }
    }, true);
}

// =========================================================
// Assistant d'Accueil & Configuration Rapide (Wizard)
// =========================================================
function openWelcomeWizard() {
    const backdrop = document.getElementById("welcome-wizard-backdrop");
    if (!backdrop) return;

    const musicInput = document.getElementById("wizard-music-dir");
    const videoInput = document.getElementById("wizard-video-dir");
    const dontShowCheckbox = document.getElementById("wizard-dont-show-again");

    if (currentConfig) {
        if (musicInput) musicInput.value = currentConfig.library_dir || currentConfig.export_dir || "";
        if (videoInput) videoInput.value = currentConfig.video_library_dir || currentConfig.video_export_dir || "";
    }
    if (dontShowCheckbox) {
        dontShowCheckbox.checked = localStorage.getItem("ytm_hide_welcome_wizard") === "true";
    }

    backdrop.style.display = "flex";
    void backdrop.offsetWidth;
    backdrop.classList.add("active");
}

function closeWelcomeWizard() {
    const backdrop = document.getElementById("welcome-wizard-backdrop");
    const dontShowCheckbox = document.getElementById("wizard-dont-show-again");
    if (dontShowCheckbox) {
        if (dontShowCheckbox.checked) {
            localStorage.setItem("ytm_hide_welcome_wizard", "true");
        } else {
            localStorage.removeItem("ytm_hide_welcome_wizard");
        }
    }
    if (backdrop) {
        backdrop.classList.remove("active");
        setTimeout(() => {
            if (!backdrop.classList.contains("active")) {
                backdrop.style.display = "none";
            }
        }, 200);
    }
}

async function saveWizardDirs() {
    const musicInput = document.getElementById("wizard-music-dir");
    const videoInput = document.getElementById("wizard-video-dir");
    const musicDir = musicInput ? musicInput.value.trim() : "";
    const videoDir = videoInput ? videoInput.value.trim() : "";

    const payload = {};
    if (musicDir) {
        payload.library_dir = musicDir;
        payload.export_dir = musicDir;
    }
    if (videoDir) {
        payload.video_library_dir = videoDir;
        payload.video_export_dir = videoDir;
    }

    try {
        const res = await fetch("/api/config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (res.ok) {
            const updated = await res.json();
            currentConfig = { ...currentConfig, ...(updated.config || updated) };
            showSyncToast("Dossiers de collection enregistrés !", "green", "", 3500);
            if (typeof loadLibrary === "function") loadLibrary();
            if (typeof loadConfiguration === "function") loadConfiguration();
        } else {
            showSyncToast("Erreur lors de l'enregistrement", "orange", "", 3500);
        }
    } catch (e) {
        console.error("Erreur saveWizardDirs:", e);
        showSyncToast("Erreur réseau lors de la sauvegarde", "orange", "", 3500);
    }
}

function onStartupConfigLoadedForGuides(cfg) {
    if (cfg && typeof cfg.show_startup_guide === "boolean") {
        try {
            localStorage.setItem(STARTUP_GUIDE_STORAGE_KEY, cfg.show_startup_guide ? "true" : "false");
        } catch (e) {}
    }
    if (_startupBootEvaluated) return;
    _startupBootEvaluated = true;

    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get("wizard") === "open" || urlParams.get("modal") === "wizard") {
        setTimeout(() => openWelcomeWizard(), 250);
        return;
    }
    if (urlParams.get("modal") === "startup-guide" || urlParams.get("startup_guide") === "open") {
        setTimeout(() => openStartupGuideModal(0), 250);
        return;
    }

    const isAudit = urlParams.has("tab") || urlParams.has("modal") || urlParams.has("theme") || urlParams.has("wizard");
    if (isAudit) return;

    const hasLibraryConfigured = Boolean(cfg && cfg.library_dir && String(cfg.library_dir).trim());
    const hideWelcomeWizard = localStorage.getItem("ytm_hide_welcome_wizard") === "true";

    // Priorité stricte : si la bibliothèque n'est pas encore configurée, l'assistant de dossiers passe en premier (jamais de superposition)
    if (!hasLibraryConfigured && !hideWelcomeWizard) {
        setTimeout(() => {
            openWelcomeWizard();
        }, 450);
        return;
    }

    // Sinon, affichage du guide de découverte v8.1.1 si activé par l'utilisateur
    setTimeout(() => {
        maybeAutoOpenStartupGuide(cfg);
    }, 350);
}

function setupWelcomeWizard() {
    const backdrop = document.getElementById("welcome-wizard-backdrop");
    const closeBtn = document.getElementById("close-welcome-wizard-btn");
    const finishBtn = document.getElementById("btn-wizard-finish");
    const browseMusicBtn = document.getElementById("btn-wizard-browse-music");
    const browseVideoBtn = document.getElementById("btn-wizard-browse-video");
    const saveDirsBtn = document.getElementById("btn-wizard-save-dirs");
    const openWizardFromSettingsBtn = document.getElementById("btn-settings-open-wizard");

    if (!backdrop) return;

    if (closeBtn) closeBtn.addEventListener("click", closeWelcomeWizard);
    if (finishBtn) {
        finishBtn.addEventListener("click", async () => {
            await saveWizardDirs();
            closeWelcomeWizard();
        });
    }

    if (browseMusicBtn) {
        browseMusicBtn.addEventListener("click", () => {
            browseFolder("wizard-music-dir");
        });
    }
    if (browseVideoBtn) {
        browseVideoBtn.addEventListener("click", () => {
            browseFolder("wizard-video-dir");
        });
    }
    if (saveDirsBtn) {
        saveDirsBtn.addEventListener("click", saveWizardDirs);
    }
    if (openWizardFromSettingsBtn) {
        openWizardFromSettingsBtn.addEventListener("click", () => {
            closeSettingsModal();
            openWelcomeWizard();
        });
    }

    backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeWelcomeWizard();
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && backdrop.classList.contains("active")) {
            closeWelcomeWizard();
            e.stopPropagation();
        }
    });
}

window.setupUserGuideModal = setupUserGuideModal;
window.setupStartupGuideModal = setupStartupGuideModal;
window.openStartupGuideModal = openStartupGuideModal;
window.closeStartupGuideModal = closeStartupGuideModal;
window.goToStartupGuideSlide = goToStartupGuideSlide;
window.persistShowStartupGuide = persistShowStartupGuide;
window.getEffectiveShowStartupGuide = getEffectiveShowStartupGuide;
window.maybeAutoOpenStartupGuide = maybeAutoOpenStartupGuide;
window.onStartupConfigLoadedForGuides = onStartupConfigLoadedForGuides;
window.openWelcomeWizard = openWelcomeWizard;
window.closeWelcomeWizard = closeWelcomeWizard;
window.setupWelcomeWizard = setupWelcomeWizard;
