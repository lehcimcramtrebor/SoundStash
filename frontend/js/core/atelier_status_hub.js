/**
 * SoundStash Core - AtelierStatusHub
 * Registre centralise des statuts de l'Atelier pour le bouton #global-status-badge.
 * Gere la hierarchie de priorites (P0..P3), la rotation cadencée avec pause au survol/focus,
 * l'infobulle consolidee multi-statuts et la navigation directe vers l'onglet/sous-vue cible.
 */
(function (root) {
    "use strict";

    const ROTATION_INTERVAL_MS = 3500;
    const HOVER_RESUME_DELAY_MS = 1800;
    const SWITCH_ANIM_MS = 160;

    const TIER_WEIGHT = Object.freeze({
        critical: 0, // P0 : erreur / alerte bloquante
        active: 1,   // P1 : tache active avec progression
        notice: 2,   // P2 : notification d'action courte (TTL)
        passive: 3,  // P3 : compteur passif (Sas temporaire)
    });

    const VALID_SEVERITIES = new Set(["danger", "warning", "working", "success", "passive"]);

    const _entries = new Map();
    const _ttlTimers = new Map();
    let _seqCounter = 0;
    let _rotationIndex = 0;
    let _rotationTimer = null;
    let _resumeTimer = null;
    let _switchAnimTimer = null;
    let _displayedEntryId = null;
    let _lastRenderedId = null;
    let _isPausedByHover = false;
    let _isPausedByFocus = false;
    let _initialized = false;
    let _badgeListenersBound = false;
    let _globalListenersBound = false;

    function _tk(key, fallback, vars = null) {
        let out = fallback || key || "";
        if (key && root.I18n && typeof root.I18n.tk === "function") {
            const val = root.I18n.tk(key, vars);
            if (val && val !== key) {
                return val;
            }
        }
        if (vars && typeof vars === "object") {
            out = String(out).replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
                Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
                    ? String(vars[name])
                    : match
            ));
        }
        return out;
    }

    function _isDocumentHidden() {
        return Boolean(typeof document !== "undefined" && document && document.hidden === true);
    }

    function _getBadgeEl() {
        if (typeof document === "undefined" || !document) return null;
        return document.getElementById("global-status-badge");
    }

    function _ensureBadgeStructure(badge) {
        if (!badge) return { dot: null, label: null, multi: null };
        let dot = badge.querySelector ? badge.querySelector(".atelier-badge-dot") : null;
        let label = badge.querySelector ? badge.querySelector(".atelier-badge-label") : null;
        let multi = badge.querySelector ? badge.querySelector(".atelier-badge-multi") : null;
        if (!label && typeof document !== "undefined" && typeof document.createElement === "function" && typeof badge.appendChild === "function") {
            badge.textContent = "";
            dot = document.createElement("span");
            dot.className = "atelier-badge-dot";
            dot.setAttribute("aria-hidden", "true");
            label = document.createElement("span");
            label.className = "atelier-badge-label";
            multi = document.createElement("span");
            multi.className = "atelier-badge-multi";
            multi.setAttribute("aria-hidden", "true");
            multi.style.display = "none";
            badge.appendChild(dot);
            badge.appendChild(label);
            badge.appendChild(multi);
        }
        return { dot, label, multi };
    }

    function _clearTtlTimer(id) {
        const t = _ttlTimers.get(id);
        if (t !== undefined && t !== null) {
            clearTimeout(t);
            _ttlTimers.delete(id);
        }
    }

    function _stopRotationTimer() {
        if (_rotationTimer !== null) {
            clearInterval(_rotationTimer);
            _rotationTimer = null;
        }
    }

    function _clearResumeTimer() {
        if (_resumeTimer !== null) {
            clearTimeout(_resumeTimer);
            _resumeTimer = null;
        }
    }

    function _clearSwitchAnimTimer() {
        if (_switchAnimTimer !== null) {
            clearTimeout(_switchAnimTimer);
            _switchAnimTimer = null;
        }
    }

    function _resolveLabel(entry) {
        if (!entry) {
            return _tk("atelierHub.idle", "Atelier");
        }
        if (entry.labelKey) {
            const fallback = entry.labelFallback || entry.label || entry.labelKey;
            return _tk(entry.labelKey, fallback, entry.labelVars || null);
        }
        return String(entry.label || _tk("atelierHub.idle", "Atelier"));
    }

    function _getEligibleEntries() {
        if (_entries.size === 0) return [];
        const all = Array.from(_entries.values()).sort((a, b) => {
            const wa = TIER_WEIGHT[a.tier] !== undefined ? TIER_WEIGHT[a.tier] : 3;
            const wb = TIER_WEIGHT[b.tier] !== undefined ? TIER_WEIGHT[b.tier] : 3;
            if (wa !== wb) return wa - wb;
            return a._seq - b._seq;
        });

        let hasP0 = false;
        let hasP1 = false;
        for (let i = 0; i < all.length; i++) {
            if (all[i].tier === "critical") hasP0 = true;
            else if (all[i].tier === "active") hasP1 = true;
        }
        const hasP0OrP1 = hasP0 || hasP1;

        return all.filter((entry) => {
            if (entry.tier === "critical" || entry.tier === "active") return true;
            if (entry.tier === "notice") return !hasP0;
            if (entry.tier === "passive") return !hasP0OrP1;
            return false;
        });
    }

    function _formatTooltip(eligible, activeEntry) {
        if (!eligible || eligible.length === 0 || !activeEntry) {
            return _tk("atelierHub.idleTooltip", "Ouvrir / Replier l'Atelier (Raccourci: Maj+W)");
        }
        const lines = eligible.map((entry) => {
            const lbl = _resolveLabel(entry);
            const detail = entry.detailText ? ` — ${entry.detailText}` : "";
            return `${lbl}${detail}`;
        });
        const clickHint = _tk("atelierHub.tooltipClickHint", "Cliquer pour ouvrir : {target}", {
            target: _resolveLabel(activeEntry),
        });
        lines.push(clickHint);
        return lines.join("\n");
    }

    function _syncRotationTimer(eligibleCount) {
        const shouldRun = (
            eligibleCount >= 2 &&
            !_isDocumentHidden() &&
            !_isPausedByHover &&
            !_isPausedByFocus
        );
        if (!shouldRun) {
            _stopRotationTimer();
            return;
        }
        if (_rotationTimer === null) {
            _rotationTimer = setInterval(() => {
                const eligible = _getEligibleEntries();
                if (eligible.length < 2 || _isDocumentHidden() || _isPausedByHover || _isPausedByFocus) {
                    _stopRotationTimer();
                    return;
                }
                _rotationIndex = (_rotationIndex + 1) % eligible.length;
                _render();
            }, ROTATION_INTERVAL_MS);
        }
    }

    function _render() {
        const eligible = _getEligibleEntries();
        let activeEntry = null;

        if (eligible.length === 0) {
            _rotationIndex = 0;
            _displayedEntryId = null;
        } else {
            if (_isPausedByHover || _isPausedByFocus) {
                const lockedIdx = eligible.findIndex((e) => e.id === _displayedEntryId);
                if (lockedIdx >= 0) {
                    _rotationIndex = lockedIdx;
                } else {
                    _rotationIndex = _rotationIndex % eligible.length;
                }
            } else {
                if (_rotationIndex >= eligible.length) {
                    _rotationIndex = 0;
                }
            }
            activeEntry = eligible[_rotationIndex] || eligible[0];
            _displayedEntryId = activeEntry ? activeEntry.id : null;
        }

        const badge = _getBadgeEl();
        if (badge) {
            const { label, multi } = _ensureBadgeStructure(badge);
            const nextText = _resolveLabel(activeEntry);
            const nextTitle = _formatTooltip(eligible, activeEntry);
            const nextId = activeEntry ? activeEntry.id : null;
            const idChanged = nextId !== _lastRenderedId;

            if (!activeEntry) {
                badge.className = "badge badge-idle";
            } else {
                const sev = VALID_SEVERITIES.has(activeEntry.severity) ? activeEntry.severity : "working";
                badge.className = `badge is-status is-${sev}`;
            }

            if (badge.dataset) {
                badge.dataset.statusId = nextId || "";
                badge.dataset.statusCount = String(eligible.length);
            }

            if (label) {
                if (idChanged) {
                    _clearSwitchAnimTimer();
                    if (label.classList) {
                        label.classList.add("is-switching");
                        _switchAnimTimer = setTimeout(() => {
                            _switchAnimTimer = null;
                            if (label.classList) label.classList.remove("is-switching");
                        }, SWITCH_ANIM_MS);
                    }
                }
                if (label.textContent !== nextText) {
                    label.textContent = nextText;
                }
            } else if (badge.textContent !== nextText) {
                badge.textContent = nextText;
            }

            if (multi) {
                if (eligible.length >= 2) {
                    multi.textContent = `+${eligible.length - 1}`;
                    multi.style.display = "inline-flex";
                } else {
                    multi.textContent = "";
                    multi.style.display = "none";
                }
            }

            badge.title = nextTitle;
            if (typeof badge.setAttribute === "function") {
                badge.setAttribute("aria-label", activeEntry ? `${nextText} — ${nextTitle.split("\n")[0]}` : nextTitle);
            }
            _lastRenderedId = nextId;
        }

        _syncRotationTimer(eligible.length);
    }

    function _pauseForHover() {
        _isPausedByHover = true;
        _clearResumeTimer();
        _stopRotationTimer();
    }

    function _resumeFromHover() {
        _isPausedByHover = false;
        _clearResumeTimer();
        if (_isPausedByFocus || _isDocumentHidden()) return;
        _resumeTimer = setTimeout(() => {
            _resumeTimer = null;
            _syncRotationTimer(_getEligibleEntries().length);
        }, HOVER_RESUME_DELAY_MS);
    }

    function _pauseForFocus() {
        _isPausedByFocus = true;
        _clearResumeTimer();
        _stopRotationTimer();
    }

    function _resumeFromFocus() {
        _isPausedByFocus = false;
        _clearResumeTimer();
        if (_isPausedByHover || _isDocumentHidden()) return;
        _resumeTimer = setTimeout(() => {
            _resumeTimer = null;
            _syncRotationTimer(_getEligibleEntries().length);
        }, HOVER_RESUME_DELAY_MS);
    }

    function _bindBadgeEvents() {
        const badge = _getBadgeEl();
        if (!badge || _badgeListenersBound) return;
        _badgeListenersBound = true;

        badge.addEventListener("mouseenter", _pauseForHover);
        badge.addEventListener("pointerdown", _pauseForHover);
        badge.addEventListener("mouseleave", _resumeFromHover);
        badge.addEventListener("focusin", _pauseForFocus);
        badge.addEventListener("focusout", _resumeFromFocus);
    }

    function _bindGlobalEvents() {
        if (_globalListenersBound) return;
        _globalListenersBound = true;

        if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
            document.addEventListener("visibilitychange", () => {
                if (_isDocumentHidden()) {
                    _stopRotationTimer();
                    _clearResumeTimer();
                } else {
                    _syncRotationTimer(_getEligibleEntries().length);
                }
            });
        }
        if (typeof root !== "undefined" && root && typeof root.addEventListener === "function") {
            root.addEventListener("soundstash-language-changed", () => {
                _render();
            });
        }
    }

    function upsert(entry) {
        if (!entry || typeof entry !== "object" || !entry.id) return false;
        const id = String(entry.id).trim();
        if (!id) return false;

        const existing = _entries.get(id);
        const tier = TIER_WEIGHT[entry.tier] !== undefined ? entry.tier : (existing ? existing.tier : "active");
        const severity = VALID_SEVERITIES.has(entry.severity) ? entry.severity : (existing ? existing.severity : "working");
        const ttlMs = Number(entry.ttlMs || 0);

        const normalized = {
            id,
            tier,
            severity,
            labelKey: entry.labelKey || null,
            labelVars: entry.labelVars ? Object.assign({}, entry.labelVars) : null,
            labelFallback: entry.labelFallback || null,
            label: entry.label || null,
            detailText: entry.detailText ? String(entry.detailText) : "",
            targetRoute: entry.targetRoute && typeof entry.targetRoute === "object"
                ? Object.assign({}, entry.targetRoute)
                : null,
            ttlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0,
            stickyUntilClick: Boolean(entry.stickyUntilClick),
            _seq: existing ? existing._seq : (++_seqCounter),
        };

        _entries.set(id, normalized);
        _clearTtlTimer(id);

        if (normalized.ttlMs > 0) {
            const timerId = setTimeout(() => {
                _ttlTimers.delete(id);
                if (_entries.has(id)) {
                    _entries.delete(id);
                    _render();
                }
            }, normalized.ttlMs);
            _ttlTimers.set(id, timerId);
        }

        _render();
        return true;
    }

    function remove(id) {
        if (!id) return false;
        const key = String(id).trim();
        _clearTtlTimer(key);
        const existed = _entries.delete(key);
        if (existed) {
            _render();
        }
        return existed;
    }

    function acknowledgeRoute(tab) {
        if (!tab) return 0;
        const target = String(tab).trim();
        let removedCount = 0;
        const toRemove = [];
        _entries.forEach((entry, id) => {
            const entryTab = entry.targetRoute && entry.targetRoute.tab;
            if (entryTab === target && (entry.stickyUntilClick || entry.tier === "notice")) {
                toRemove.push(id);
            }
        });
        for (let i = 0; i < toRemove.length; i++) {
            _clearTtlTimer(toRemove[i]);
            if (_entries.delete(toRemove[i])) {
                removedCount++;
            }
        }
        if (removedCount > 0) {
            _render();
        }
        return removedCount;
    }

    function _getActiveWorkshopTabId() {
        if (typeof document !== "undefined" && document && typeof document.querySelector === "function") {
            const activeNav = document.querySelector("#main-nav-tabs .nav-tab.active");
            if (activeNav && typeof activeNav.getAttribute === "function") {
                const t = activeNav.getAttribute("data-tab");
                if (t) return t;
            }
        }
        return root.lastWorkflowTab || null;
    }

    function _applySubMode(targetTab, route) {
        if (!route || !route.subMode) return;
        if (targetTab === "tab-editor") {
            if (route.subMode === "temp" || route.subMode === "temp_cd") {
                if (root.editorSourceMode !== "temp" || root.editorWorkMode !== "single") {
                    const tempBtn = typeof document !== "undefined" ? document.getElementById("editor-source-temp-btn") : null;
                    if (tempBtn && typeof tempBtn.click === "function") {
                        tempBtn.click();
                    } else {
                        root.editorSourceMode = "temp";
                        root.editorWorkMode = "single";
                        root.editorSubMode = "temp";
                        root.isCollectionEditorMode = false;
                        if (typeof root.updateEditorSourceModeUI === "function") {
                            root.updateEditorSourceModeUI();
                        }
                    }
                }
                if (route.subMode === "temp_cd" && typeof root.setTempSasSourceFilter === "function") {
                    root.setTempSasSourceFilter("cd");
                } else if (route.sasFilter && typeof root.setTempSasSourceFilter === "function") {
                    root.setTempSasSourceFilter(route.sasFilter);
                }
            }
        }
    }

    function handleClick() {
        if (root.isPartyLockActive) {
            if (root.PartyLock && typeof root.PartyLock.requestUnlock === "function") {
                root.PartyLock.requestUnlock(
                    _tk("atelierHub.partyLockPrompt", "Veuillez saisir votre code PIN pour accéder à l'Atelier.")
                );
            }
            return { handled: true, action: "party_lock" };
        }

        const entry = _displayedEntryId ? _entries.get(_displayedEntryId) : null;
        if (!entry) {
            if (typeof root.toggleWorkshopDrawer === "function") {
                root.toggleWorkshopDrawer();
            }
            return { handled: true, action: "toggle_idle" };
        }

        const route = entry.targetRoute || {};
        const clickedId = entry.id;

        if (entry.stickyUntilClick) {
            remove(clickedId);
        }

        if (typeof route.action === "function") {
            route.action(entry);
            return { handled: true, action: "custom", entryId: clickedId };
        }

        const targetTab = route.tab || null;
        const isDrawerOpen = Boolean(
            root.isWorkshopDrawerOpen ||
            (typeof document !== "undefined" && document.body && document.body.classList && document.body.classList.contains("workshop-drawer-open"))
        );

        if (!targetTab) {
            if (typeof root.toggleWorkshopDrawer === "function") {
                root.toggleWorkshopDrawer();
            }
            return { handled: true, action: "toggle_fallback", entryId: clickedId };
        }

        const currentTab = _getActiveWorkshopTabId();
        if (isDrawerOpen && currentTab === targetTab) {
            if (typeof root.closeWorkshopDrawer === "function") {
                root.closeWorkshopDrawer();
            }
            return { handled: true, action: "close_same_tab", tab: targetTab, entryId: clickedId };
        }

        if (!isDrawerOpen) {
            if (typeof root.openWorkshopDrawer === "function") {
                root.openWorkshopDrawer(targetTab);
            } else if (typeof root.switchTab === "function") {
                root.switchTab(targetTab);
            }
        } else {
            if (typeof root.switchWorkflowTab === "function") {
                root.switchWorkflowTab(targetTab);
            } else if (typeof root.switchTab === "function") {
                root.switchTab(targetTab);
            }
        }

        _applySubMode(targetTab, route);

        if (route.scrollToId && typeof document !== "undefined" && document) {
            const targetEl = document.getElementById(route.scrollToId);
            if (targetEl && typeof targetEl.scrollIntoView === "function") {
                targetEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }
        }

        return {
            handled: true,
            action: isDrawerOpen ? "switch_tab" : "open_tab",
            tab: targetTab,
            subMode: route.subMode || null,
            entryId: clickedId,
        };
    }

    function getState() {
        const eligible = _getEligibleEntries();
        const activeEntry = _displayedEntryId ? (_entries.get(_displayedEntryId) || null) : null;
        return {
            initialized: _initialized,
            displayedEntryId: _displayedEntryId,
            displayedLabel: _resolveLabel(activeEntry),
            rotationIndex: _rotationIndex,
            rotationRunning: _rotationTimer !== null,
            pausedByHover: _isPausedByHover,
            pausedByFocus: _isPausedByFocus,
            eligibleIds: eligible.map((e) => e.id),
            entries: Array.from(_entries.values()).map((e) => ({
                id: e.id,
                tier: e.tier,
                severity: e.severity,
                labelKey: e.labelKey,
                labelVars: e.labelVars,
                detailText: e.detailText,
                stickyUntilClick: e.stickyUntilClick,
                ttlMs: e.ttlMs,
            })),
        };
    }

    function init() {
        if (!_initialized) {
            _initialized = true;
            _bindGlobalEvents();
        }
        _bindBadgeEvents();
        _render();
        return api;
    }

    function reset() {
        _ttlTimers.forEach((t) => clearTimeout(t));
        _ttlTimers.clear();
        _entries.clear();
        _stopRotationTimer();
        _clearResumeTimer();
        _clearSwitchAnimTimer();
        _rotationIndex = 0;
        _displayedEntryId = null;
        _lastRenderedId = null;
        _isPausedByHover = false;
        _isPausedByFocus = false;
        _render();
    }

    const api = {
        ROTATION_INTERVAL_MS,
        HOVER_RESUME_DELAY_MS,
        init,
        upsert,
        remove,
        acknowledgeRoute,
        getState,
        handleClick,
        reset,
    };

    root.AtelierStatusHub = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }

    if (typeof document !== "undefined" && document) {
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", init);
        } else {
            init();
        }
    }
})(typeof window !== "undefined" ? window : globalThis);
