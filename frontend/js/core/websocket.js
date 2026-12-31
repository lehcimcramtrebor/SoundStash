/**
 * SoundStash Core - WebSocket & Gestion des Tâches Asynchrones
 * Communication temps réel avec le backend FastAPI, logs de téléchargement, file d'attente et synchronisation.
 */

// ===================================================
// Variables d'état WebSocket & Tâches
// ===================================================
let ws = null;
let wsReconnectAttempts = 0;
let _lastSyncTriggerTime = 0;
let _isSyncTriggering = false;
let _wsLibraryUpdatedTimer = null;
let _wsTempUpdatedTimer = null;
const WS_LIBRARY_DEBOUNCE_MS = 450;
const WS_TEMP_DEBOUNCE_MS = 300;
let _lastKnownTempCount = 0;
let _inFlightAlbumsFetch = null;
const MAX_CONSOLE_LOG_LINES = 250;

window.currentTaskIsPlaylist = false;
window.currentTaskIsSingle = false;

const _tempLiveDownloadState = {
    active: false,
    source: "download", // "download" | "cd_rip"
    title: "",
    artist: "",
    phase: "downloading", // "downloading" | "retry" | "tagging"
    itemCurrent: null,
    itemTotal: null,
    percent: 0,
    subtitle: "",
    queuedCount: 0
};

function _tempLiveTk(key, fallback, vars = null) {
    if (window.I18n && typeof window.I18n.tk === "function") {
        const val = window.I18n.tk(key, vars);
        if (val && val !== key) return val;
    }
    if (!vars || typeof vars !== "object") return fallback;
    return String(fallback).replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (
        Object.prototype.hasOwnProperty.call(vars, k) && vars[k] !== undefined && vars[k] !== null
            ? String(vars[k])
            : m
    ));
}

function _formatLiveDownloadTitle(itemObj, fallbackTitle = "") {
    if (!itemObj || typeof itemObj !== "object") {
        return fallbackTitle || _tempLiveTk("tempLive.badge", "Téléchargement en cours");
    }
    const baseTitle = String(itemObj.title || itemObj.custom_album || itemObj.url || fallbackTitle || "").trim();
    const art = String(itemObj.custom_artist || "").trim();
    if (
        art &&
        art.toLowerCase() !== "artiste inconnu" &&
        art.toLowerCase() !== "various artists" &&
        baseTitle &&
        !baseTitle.toLowerCase().includes(art.toLowerCase())
    ) {
        return `${art} — ${baseTitle}`;
    }
    return baseTitle || fallbackTitle || _tempLiveTk("tempLive.badge", "Téléchargement en cours");
}

function fetchTempAlbumsDedup() {
    if (_inFlightAlbumsFetch) {
        return _inFlightAlbumsFetch;
    }
    _inFlightAlbumsFetch = fetch("/api/albums")
        .then((res) => {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
        })
        .finally(() => {
            _inFlightAlbumsFetch = null;
        });
    return _inFlightAlbumsFetch;
}
window.fetchTempAlbumsDedup = fetchTempAlbumsDedup;

function getTempLiveDownloadState() {
    return { ..._tempLiveDownloadState };
}
window.getTempLiveDownloadState = getTempLiveDownloadState;

function _ensureEmptyStateInTempGrid(tempGrid) {
    if (!tempGrid) return;
    const existingEmpty = tempGrid.querySelector(".empty-state");
    if (existingEmpty) existingEmpty.remove();
    if (typeof window.updateEditorTempViewVisibility === "function") {
        window.updateEditorTempViewVisibility();
    }
}

function renderTempLiveDownloadCardInGrid(gridEl = null) {
    const tempGrid = gridEl || document.getElementById("temp-albums-grid");
    if (!tempGrid) return;

    let liveCard = tempGrid.querySelector("#temp-live-download-card");

    const sasFilter = window.tempSasSourceFilter || "all";
    const isCdSource = _tempLiveDownloadState.source === "cd_rip";
    const hiddenByFilter = (sasFilter === "local") || (isCdSource && sasFilter === "web") || (!isCdSource && sasFilter === "cd");

    if (!_tempLiveDownloadState.active || hiddenByFilter) {
        if (liveCard) {
            liveCard.remove();
        }
        _ensureEmptyStateInTempGrid(tempGrid);
        return;
    }

    // Retirer l'état vide ou le texte "Chargement..." initial si présent
    const staleEmpty = tempGrid.querySelector(".empty-state");
    if (staleEmpty) staleEmpty.remove();
    Array.from(tempGrid.children).forEach((ch) => {
        if (ch.tagName === "P" && ch.classList.contains("text-muted")) {
            ch.remove();
        }
    });

    if (!liveCard) {
        const wrapper = document.createElement("div");
        wrapper.innerHTML = `
            <div id="temp-live-download-card" class="album-card album-card-temp-live temp-ribbon-live-card">
                <div class="temp-live-card-main">
                    <div class="temp-live-dl-header">
                        <span class="temp-live-dl-pill">
                            <span class="temp-live-dl-dot"></span>
                            <span class="temp-live-dl-phase-label"></span>
                        </span>
                        <span class="temp-live-dl-queue-badge" style="display: none;"></span>
                    </div>
                    <h3 class="album-card-title temp-live-dl-title"></h3>
                    <p class="album-card-meta temp-live-dl-meta"></p>
                    <div class="temp-live-dl-progress-track">
                        <div class="temp-live-dl-progress-fill"></div>
                    </div>
                </div>
                <div class="album-card-actions temp-live-card-actions">
                    <button type="button" class="btn btn-secondary btn-sm btn-temp-live-details"></button>
                    <button type="button" class="btn btn-danger-subtle btn-sm btn-temp-live-cancel"></button>
                </div>
            </div>
        `;
        liveCard = wrapper.firstElementChild;
        const detailsBtn = liveCard.querySelector(".btn-temp-live-details");
        if (detailsBtn) {
            detailsBtn.addEventListener("click", () => {
                const targetTab = _tempLiveDownloadState.source === "cd_rip" ? "tab-cd-rip" : "tab-download";
                if (typeof switchWorkflowTab === "function") switchWorkflowTab(targetTab);
                else if (typeof switchTab === "function") switchTab(targetTab);
            });
        }
        const cancelLiveBtn = liveCard.querySelector(".btn-temp-live-cancel");
        if (cancelLiveBtn) {
            cancelLiveBtn.addEventListener("click", async () => {
                if (_tempLiveDownloadState.source === "cd_rip") {
                    if (window.CdRipperUI && typeof window.CdRipperUI.cancelRip === "function") {
                        await window.CdRipperUI.cancelRip().catch(() => {});
                    }
                    return;
                }
                const cancelBtn = document.getElementById("cancel-download-btn");
                if (cancelBtn) {
                    cancelBtn.click();
                } else {
                    try {
                        await fetch("/api/queue/cancel-current", { method: "POST" });
                    } catch (e) {}
                }
            });
        }
        tempGrid.insertBefore(liveCard, tempGrid.firstChild);
    } else if (tempGrid.firstElementChild !== liveCard) {
        tempGrid.insertBefore(liveCard, tempGrid.firstChild);
    }

    if (typeof window.updateEditorTempViewVisibility === "function") {
        window.updateEditorTempViewVisibility();
    }

    const phaseLabelEl = liveCard.querySelector(".temp-live-dl-phase-label");
    const queueBadgeEl = liveCard.querySelector(".temp-live-dl-queue-badge");
    const titleEl = liveCard.querySelector(".temp-live-dl-title");
    const metaEl = liveCard.querySelector(".temp-live-dl-meta");
    const fillEl = liveCard.querySelector(".temp-live-dl-progress-fill");
    const detailsBtn = liveCard.querySelector(".btn-temp-live-details");
    const cancelLiveBtn = liveCard.querySelector(".btn-temp-live-cancel");

    if (phaseLabelEl) {
        if (_tempLiveDownloadState.source === "cd_rip") {
            if (_tempLiveDownloadState.phase === "tagging") {
                phaseLabelEl.textContent = _tempLiveTk("cdRip.statusTagging", "Application des tags et de la jaquette...");
            } else {
                phaseLabelEl.textContent = _tempLiveTk("cdRip.liveSasBadge", "Extraction CD en cours");
            }
        } else if (_tempLiveDownloadState.phase === "retry") {
            phaseLabelEl.textContent = _tempLiveTk("tempLive.badgeRetry", "Rattrapage automatique");
        } else if (_tempLiveDownloadState.phase === "tagging") {
            phaseLabelEl.textContent = _tempLiveTk("tempLive.badgeTagging", "Uniformisation des tags");
        } else {
            phaseLabelEl.textContent = _tempLiveTk("tempLive.badge", "Téléchargement en cours");
        }
    }

    if (queueBadgeEl) {
        const qCount = Number(_tempLiveDownloadState.queuedCount || 0);
        if (qCount > 0) {
            queueBadgeEl.textContent = _tempLiveTk("tempLive.queueMore", "+{count} en file d'attente", { count: qCount });
            queueBadgeEl.style.display = "inline-flex";
        } else {
            queueBadgeEl.style.display = "none";
        }
    }

    if (titleEl) {
        titleEl.textContent = _tempLiveDownloadState.title || _tempLiveTk("tempLive.badge", "Téléchargement en cours");
    }

    const pctRounded = Math.max(0, Math.min(100, Math.round(Number(_tempLiveDownloadState.percent || 0))));
    if (metaEl) {
        if (_tempLiveDownloadState.phase === "retry" && _tempLiveDownloadState.subtitle) {
            metaEl.textContent = _tempLiveDownloadState.subtitle;
        } else if (_tempLiveDownloadState.phase === "tagging") {
            metaEl.textContent = _tempLiveDownloadState.subtitle || _tempLiveTk("tempLive.badgeTagging", "Uniformisation des tags");
        } else if (_tempLiveDownloadState.itemCurrent && _tempLiveDownloadState.itemTotal) {
            metaEl.textContent = _tempLiveTk(
                "tempLive.trackProgress",
                "Piste {current}/{total} • {percent}%",
                {
                    current: _tempLiveDownloadState.itemCurrent,
                    total: _tempLiveDownloadState.itemTotal,
                    percent: pctRounded
                }
            );
        } else if (pctRounded > 0) {
            metaEl.textContent = _tempLiveTk("tempLive.singleProgress", "Progression • {percent}%", { percent: pctRounded });
        } else {
            metaEl.textContent = _tempLiveTk("tempLive.preparing", "Préparation du téléchargement…");
        }
    }

    if (fillEl) {
        fillEl.style.width = `${pctRounded}%`;
    }
    if (detailsBtn) {
        detailsBtn.textContent = _tempLiveTk("tempLive.viewDetailsBtn", "Voir la progression");
    }
    if (cancelLiveBtn) {
        cancelLiveBtn.textContent = _tempLiveTk("tempLive.cancelBtn", "Annuler");
    }
}
window.renderTempLiveDownloadCardInGrid = renderTempLiveDownloadCardInGrid;

function updateTempLiveDownloadCard(patch = {}) {
    if (patch && typeof patch === "object") {
        Object.assign(_tempLiveDownloadState, patch);
    }
    renderTempLiveDownloadCardInGrid();
}
window.updateTempLiveDownloadCard = updateTempLiveDownloadCard;

// ===================================================
// Indicateurs d'état dans les onglets de l'Atelier
// ===================================================
function setDownloadTabWorking(isWorking) {
    const dlTab = document.getElementById("nav-tab-download") || document.querySelector('.nav-tab[data-tab="tab-download"]');
    const indicator = document.getElementById("download-work-indicator");
    if (!dlTab) return;
    if (isWorking) {
        dlTab.classList.add("is-working");
        if (indicator) indicator.style.display = "inline-block";
    } else {
        dlTab.classList.remove("is-working");
        if (indicator) indicator.style.display = "none";
    }
}
window.setDownloadTabWorking = setDownloadTabWorking;

function updateTempTabBadge(count) {
    const badge = document.getElementById("temp-count-badge");
    if (typeof count === "number" && Number.isFinite(count)) {
        const safeCount = Math.max(0, Math.floor(count));
        _lastKnownTempCount = safeCount;
        if (badge) {
            if (safeCount > 0) {
                badge.textContent = String(safeCount);
                badge.style.display = "inline-flex";
                badge.title = `${safeCount} élément(s) en attente dans le dossier temporaire`;
            } else {
                badge.textContent = "0";
                badge.style.display = "none";
            }
        }
        const editorTempBadge = document.getElementById("editor-temp-count-badge");
        if (editorTempBadge) {
            editorTempBadge.textContent = String(safeCount);
        }
        const playerTempBadge = document.getElementById("player-source-temp-badge");
        if (playerTempBadge && (typeof AudioPlayer === "undefined" || AudioPlayer.librarySource !== "temp")) {
            playerTempBadge.textContent = String(safeCount);
        }
        return;
    }

    // Appel sans argument numérique : ne JAMAIS masquer la pastille (anti-clignotement).
    // On effectue un unique fetch("/api/albums") dédupliqué pour rafraîchir le compteur proprement.
    fetchTempAlbumsDedup()
        .then((data) => {
            if (data && Array.isArray(data.temp_albums)) {
                updateTempTabBadge(data.temp_albums.length);
            }
        })
        .catch(() => {});
}
window.updateTempTabBadge = updateTempTabBadge;

// ===================================================
// Connexion & Cycle de Vie WebSocket
// ===================================================
let _wsOfflineTimer = null;
const WS_OFFLINE_DEBOUNCE_MS = 2500;
let _exportHydratedOnce = false;
let _cdRipHydratedOnce = false;

function _publishDownloadHubStatus(pct = null, queuedOverride = null, phase = "downloading", detail = "") {
    const hub = window.AtelierStatusHub;
    if (!hub || typeof hub.upsert !== "function") return;
    if (phase === "tagging") {
        hub.upsert({
            id: "download",
            tier: "active",
            severity: "warning",
            labelKey: "atelierHub.dlTags",
            labelFallback: "Tags...",
            detailText: detail || _tempLiveDownloadState.title || "",
            targetRoute: { tab: "tab-download", scrollToId: "progress-container" }
        });
        return;
    }
    const rawPct = pct !== null && pct !== undefined ? pct : _tempLiveDownloadState.percent;
    const safePct = Math.max(0, Math.min(100, Math.round(Number(rawPct || 0))));
    const queued = queuedOverride !== null && queuedOverride !== undefined
        ? Math.max(0, Math.floor(Number(queuedOverride || 0)))
        : (Array.isArray(window.currentDownloadQueue) ? window.currentDownloadQueue.length : 0);
    hub.upsert({
        id: "download",
        tier: "active",
        severity: "working",
        labelKey: queued > 0 ? "atelierHub.dlPctQueue" : "atelierHub.dlPct",
        labelVars: queued > 0 ? { pct: safePct, queued } : { pct: safePct },
        labelFallback: queued > 0 ? "DL {pct}% (+{queued})" : "DL {pct}%",
        detailText: detail || _tempLiveDownloadState.title || "",
        targetRoute: { tab: "tab-download", scrollToId: "progress-container" }
    });
}

function setupWebSocket() {
    if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close();
            }
        } catch (e) {}
        ws = null;
    }

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/ws/logs`;
    
    ws = new WebSocket(wsUrl);
    window.ws = ws;

    ws.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            handleWsEvent(data);
        } catch (e) {
            console.error("Erreur message WS:", e);
        }
    };

    ws.onopen = () => {
        wsReconnectAttempts = 0;
        if (_wsOfflineTimer) {
            clearTimeout(_wsOfflineTimer);
            _wsOfflineTimer = null;
        }
        if (window.AtelierStatusHub && typeof window.AtelierStatusHub.remove === "function") {
            window.AtelierStatusHub.remove("ws_offline");
        }
        const queueUrl = window.YTM_API_HOST ? `http://${window.YTM_API_HOST}/api/queue` : "/api/queue";
        fetch(queueUrl)
            .then(r => r.json())
            .then(data => {
                if (data) {
                    window.currentDownloadQueue = data.queue || [];
                    window.currentDownloadingItem = data.current || null;
                    renderQueue(data.queue, data.current, data.is_downloading);
                    if (data.is_downloading && data.current) {
                        const liveTitle = _formatLiveDownloadTitle(data.current);
                        updateTempLiveDownloadCard({
                            active: true,
                            title: liveTitle,
                            artist: data.current.custom_artist || "",
                            queuedCount: (data.queue || []).length
                        });
                        _publishDownloadHubStatus(
                            _tempLiveDownloadState.percent || 0,
                            (data.queue || []).length,
                            _tempLiveDownloadState.phase === "tagging" ? "tagging" : "downloading",
                            liveTitle
                        );
                    } else if (!data.is_downloading) {
                        updateTempLiveDownloadCard({ active: false, queuedCount: 0 });
                        if (!data.queue || data.queue.length === 0) {
                            if (window.AtelierStatusHub && typeof window.AtelierStatusHub.remove === "function") {
                                window.AtelierStatusHub.remove("download");
                            }
                        }
                    }
                    if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
                        AudioPlayer.updateOnlineDownloadButtons();
                    }
                }
                if (data && !data.is_downloading) {
                    const startBtn = document.getElementById("start-download-btn");
                    const cancelBtn = document.getElementById("cancel-download-btn");
                    if (startBtn) {
                        startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Lancer le Téléchargement`;
                        startBtn.className = "btn btn-primary btn-large";
                        startBtn.disabled = false;
                    }
                    if (cancelBtn) cancelBtn.style.display = "none";
                }
            }).catch(() => {});
    };

    ws.onclose = () => {
        wsReconnectAttempts++;
        if (!_wsOfflineTimer) {
            _wsOfflineTimer = setTimeout(() => {
                _wsOfflineTimer = null;
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    if (window.AtelierStatusHub && typeof window.AtelierStatusHub.upsert === "function") {
                        window.AtelierStatusHub.upsert({
                            id: "ws_offline",
                            tier: "critical",
                            severity: "danger",
                            labelKey: "atelierHub.wsOffline",
                            labelFallback: "Hors ligne",
                            detailText: _tempLiveTk("atelierHub.wsOfflineDetail", "Connexion au serveur perdue (reconnexion en cours)"),
                            targetRoute: {
                                action: () => {
                                    if (typeof setupWebSocket === "function") setupWebSocket();
                                }
                            }
                        });
                    }
                }
            }, WS_OFFLINE_DEBOUNCE_MS);
        }
        const delay = Math.min(2000 * Math.pow(2, wsReconnectAttempts), 30000);
        setTimeout(setupWebSocket, delay);
    };

    ws.onerror = (err) => {
        console.warn("[WS] Erreur WebSocket", err);
    };
}
window.setupWebSocket = setupWebSocket;

// ===================================================
// Réception & Dispatch des Événements WebSocket
// ===================================================
function handleWsEvent(data) {
    if (data.type === "remote_command") {
        if (window.RemoteBridge && typeof window.RemoteBridge.handleCommand === "function") {
            window.RemoteBridge.handleCommand(data.cmd, data.payload, data.role || "guest");
        }
        return;
    }
    if (data.type === "remote_clients_changed") {
        if (window.RemoteBridge && typeof window.RemoteBridge.setConnectedClients === "function") {
            window.RemoteBridge.setConnectedClients(data.connected_clients);
        }
        if (((window.RemoteDrawer && typeof window.RemoteDrawer.isOpen === "function" && window.RemoteDrawer.isOpen())
                || Number(data.connected_clients || 0) > 0)
            && typeof window.refreshRemoteLanStatus === "function") {
            window.refreshRemoteLanStatus();
        }
        return;
    }
    if (data.type === "remote_status_changed") {
        const st = data.data || data;
        if (window.RemoteBridge) {
            if (typeof window.RemoteBridge.setEnabled === "function") {
                window.RemoteBridge.setEnabled(Boolean(st.enabled && st.running));
            }
            if (typeof window.RemoteBridge.setConnectedClients === "function") {
                window.RemoteBridge.setConnectedClients(st.connected_clients || 0);
            }
        }
        if (typeof window.refreshRemoteLanStatus === "function") {
            window.refreshRemoteLanStatus();
        }
        return;
    }
    if (data.type === "admin_request_created" || data.type === "play_now_request") {
        const reqPayload = data.data || data;
        if (window.RemoteRequestBanner && typeof window.RemoteRequestBanner.showRequest === "function") {
            window.RemoteRequestBanner.showRequest(reqPayload);
        }
        if (typeof window.upsertRemotePendingRequestUI === "function") {
            window.upsertRemotePendingRequestUI(reqPayload);
        }
        return;
    }
    if (data.type === "admin_request_resolved" || data.type === "play_now_resolved") {
        const payload = data.data || data;
        const rid = payload && payload.request_id;
        if (window.RemoteRequestBanner && typeof window.RemoteRequestBanner.dismissRequest === "function") {
            window.RemoteRequestBanner.dismissRequest(rid);
        }
        if (typeof window.removeRemotePendingRequestUI === "function") {
            window.removeRemotePendingRequestUI(rid);
        }
        return;
    }
    if (data.type === "remote_guests_changed" || data.type === "remote_jukebox_settings_changed") {
        const payload = data.data || data;
        if (typeof window.renderRemoteJukeboxUI === "function") {
            window.renderRemoteJukeboxUI(payload);
        }
        if (payload && Array.isArray(payload.pending_requests) && window.RemoteRequestBanner && typeof window.RemoteRequestBanner.syncPendingList === "function") {
            window.RemoteRequestBanner.syncPendingList(payload.pending_requests);
        }
        return;
    }
    if (data.type === "remote_instance_changed") {
        if (typeof window.refreshRemoteLanStatus === "function") {
            window.refreshRemoteLanStatus();
        }
        return;
    }
    if (data.type === "remote_activity") {
        const entry = data.data || data;
        if (window.RemoteActivityToast && typeof window.RemoteActivityToast.show === "function") {
            window.RemoteActivityToast.show(entry);
        }
        if (typeof window.appendRemoteActivityLogEntry === "function") {
            window.appendRemoteActivityLogEntry(entry);
        }
        return;
    }
    if (data.type === "export_progress") {
        window.dispatchEvent(new CustomEvent("ws_export_progress", { detail: data.data }));
        return;
    }

    if (data.type === "cookie_refresh_request") {
        if (typeof window.triggerAutoRefreshYouTubeCookies === "function") {
            window.triggerAutoRefreshYouTubeCookies(data).catch((err) => {
                console.warn("[Cookies Auto-Refresh] Erreur inattendue:", err);
            });
        } else {
            fetch("/api/cookies/refresh-result", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ refreshed: false, reason: "handler_missing" })
            }).catch(() => {});
        }
        return;
    }

    if (data.type === "covers_restore_progress" || data.type === "covers_restore_completed") {
        window.dispatchEvent(new CustomEvent("covers_restore_event", { detail: data }));
        return;
    }

    if (data.type === "sync_status") {
        if (typeof updateSyncWatchIndicator === "function") {
            updateSyncWatchIndicator(data.active, data.task, data.title, data.detail);
        }
        return;
    }

    if (data.type === "sync_event") {
        if (typeof showSyncToast === "function") {
            showSyncToast(data.message, data.color || "orange", data.detail || "", data.color === "green" ? 4000 : 5000);
        }
        if (data.color === "green") {
            if (typeof AudioPlayer !== "undefined" && AudioPlayer.loadLibraryData) {
                AudioPlayer.loadLibraryData(true);
            }
            if (typeof loadLibrary === "function") {
                loadLibrary();
            }
            if (typeof window.refreshSearchBadges === "function") {
                window.refreshSearchBadges();
            }
        }
        return;
    }

    if (data.type === "cd_rip_progress" || data.type === "cd_rip_status") {
        const isProgress = data.type === "cd_rip_progress";
        if (window.CdRipperUI) {
            if (isProgress && typeof window.CdRipperUI.handleWsProgress === "function") {
                window.CdRipperUI.handleWsProgress(data);
            } else if (!isProgress && typeof window.CdRipperUI.handleWsStatus === "function") {
                window.CdRipperUI.handleWsStatus(data);
            }
        }

        const st = String(data.state || "");
        const isActiveRip = st === "starting" || st === "ripping" || st === "tagging" || st === "promoting";

        if (typeof updateTempLiveDownloadCard === "function") {
            if (isActiveRip) {
                const ripTitle = [data.artist, data.album].filter(Boolean).join(" — ") || "CD Audio";
                updateTempLiveDownloadCard({
                    active: true,
                    source: "cd_rip",
                    title: ripTitle,
                    phase: st === "tagging" ? "tagging" : "downloading",
                    itemCurrent: Number(data.current_track || 0) || null,
                    itemTotal: Number(data.total_tracks || 0) || null,
                    percent: Number(data.overall_percent || 0),
                    subtitle: data.current_track_title || "Extraction CD en cours...",
                    queuedCount: 0
                });
            } else if (!window.currentDownloadingItem) {
                updateTempLiveDownloadCard({ active: false, source: "download" });
            }
        }
        return;
    }

    if (data.type === "temp_updated") {
        if (_wsTempUpdatedTimer) {
            clearTimeout(_wsTempUpdatedTimer);
        }
        _wsTempUpdatedTimer = setTimeout(() => {
            _wsTempUpdatedTimer = null;
            if (typeof loadLibrary === "function") {
                loadLibrary();
            }
            if (typeof window.refreshSearchBadges === "function") {
                window.refreshSearchBadges();
            }
            // Un changement dans temp_downloads ne doit JAMAIS invalider la Collection Maître
            if (typeof AudioPlayer !== "undefined" && AudioPlayer.librarySource === "temp" && typeof AudioPlayer.loadLibraryData === "function") {
                AudioPlayer.loadLibraryData(true);
            }
        }, WS_TEMP_DEBOUNCE_MS);
        return;
    }

    if (data.type === "library_updated") {
        if (_wsLibraryUpdatedTimer) {
            clearTimeout(_wsLibraryUpdatedTimer);
        }
        _wsLibraryUpdatedTimer = setTimeout(() => {
            _wsLibraryUpdatedTimer = null;
            if (typeof AudioPlayer !== "undefined") {
                if (typeof AudioPlayer.invalidateAlbumCache === "function") {
                    AudioPlayer.invalidateAlbumCache();
                }
                if (typeof AudioPlayer.loadLibraryData === "function") {
                    AudioPlayer.loadLibraryData(true);
                }
            }
            if (typeof loadLibrary === "function") {
                loadLibrary();
            }
            if (typeof window.refreshSearchBadges === "function") {
                window.refreshSearchBadges();
            }
            if (typeof UserPlaylists !== "undefined" && typeof UserPlaylists.updateBadgeUI === "function") {
                UserPlaylists.updateBadgeUI();
            }
            if (typeof loadCollectionAlbumsForEditor === "function") {
                loadCollectionAlbumsForEditor();
            }
            if (typeof window.loadGenreBatchAlbums === "function") {
                window.loadGenreBatchAlbums(true);
            }
            if (typeof window.loadCoversGalleryAlbums === "function") {
                window.loadCoversGalleryAlbums(true);
            }
            if (typeof ensureLibraryTagSuggestions === "function") {
                ensureLibraryTagSuggestions(true);
            }
        }, WS_LIBRARY_DEBOUNCE_MS);
        return;
    }

    const startBtn = document.getElementById("start-download-btn");
    const cancelBtn = document.getElementById("cancel-download-btn");

    if (data.type === "queue_update") {
        window.currentDownloadQueue = data.queue || [];
        window.currentDownloadingItem = data.current || null;
        renderQueue(data.queue, data.current, data.is_downloading);
        const isWorking = Boolean(data.is_downloading || (data.queue && data.queue.length > 0));
        setDownloadTabWorking(isWorking);
        if (data.is_downloading && data.current) {
            const liveTitle = _formatLiveDownloadTitle(data.current);
            updateTempLiveDownloadCard({
                active: true,
                source: "download",
                title: liveTitle,
                artist: data.current.custom_artist || "",
                queuedCount: (data.queue || []).length
            });
            _publishDownloadHubStatus(
                _tempLiveDownloadState.percent || 0,
                (data.queue || []).length,
                _tempLiveDownloadState.phase === "tagging" ? "tagging" : "downloading",
                liveTitle
            );
        } else if (!data.is_downloading && !data.current) {
            updateTempLiveDownloadCard({ active: false, queuedCount: 0 });
            if (!data.queue || data.queue.length === 0) {
                if (window.AtelierStatusHub && typeof window.AtelierStatusHub.remove === "function") {
                    window.AtelierStatusHub.remove("download");
                }
            }
        }
        if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();
        if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
            AudioPlayer.updateOnlineDownloadButtons();
        }

        if (data.is_downloading || (data.queue && data.queue.length > 0)) {
            if (startBtn) {
                startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg> Ajouter à la file d'attente`;
                startBtn.className = "btn btn-success btn-large";
                startBtn.disabled = false;
            }
            if (cancelBtn) {
                cancelBtn.style.display = "inline-flex";
                cancelBtn.textContent = "Annuler en cours";
            }
        } else {
            if (startBtn) {
                startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Lancer le Téléchargement`;
                startBtn.className = "btn btn-primary btn-large";
                startBtn.disabled = false;
            }
            if (cancelBtn) cancelBtn.style.display = "none";
        }
    } else if (data.type === "status") {
        const status = data.status;
        const msg = data.message || "";
        const progressTitleEl = document.getElementById("progress-title");
        const progressSubtitleEl = document.getElementById("progress-subtitle");
        const progressContainerEl = document.getElementById("progress-container");

        if (status === "started") {
            setDownloadTabWorking(true);
            if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();
            const liveTitle = _formatLiveDownloadTitle(window.currentDownloadingItem, data.title || data.url || "");
            const queuedCount = Number(data.remaining_in_queue || (window.currentDownloadQueue ? window.currentDownloadQueue.length : 0));
            _publishDownloadHubStatus(0, queuedCount, "downloading", liveTitle);
            if (progressTitleEl) progressTitleEl.textContent = "Téléchargement en cours...";
            if (progressSubtitleEl) progressSubtitleEl.textContent = msg;
            if (startBtn) {
                startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg> Ajouter à la file d'attente`;
                startBtn.className = "btn btn-success btn-large";
                startBtn.style.display = "inline-flex";
                startBtn.disabled = false;
            }
            if (cancelBtn) {
                cancelBtn.style.display = "inline-flex";
                cancelBtn.textContent = "Annuler en cours";
            }
            if (progressContainerEl) progressContainerEl.style.display = "block";

            // Détection du type de tâche en cours
            window.currentTaskIsPlaylist = !!data.is_playlist || (typeof isPlaylistUrlOrItem === "function" ? isPlaylistUrlOrItem(null, data.url) : false);
            window.currentTaskIsSingle = !!data.is_single;

            // Carte live dédiée dans le Dossier Temporaire
            updateTempLiveDownloadCard({
                active: true,
                title: liveTitle,
                artist: (window.currentDownloadingItem && window.currentDownloadingItem.custom_artist) || "",
                phase: "downloading",
                itemCurrent: null,
                itemTotal: null,
                percent: 0,
                subtitle: "",
                queuedCount
            });

            // Réinitialisation visuelle de la barre de progression pour la nouvelle tâche
            const fillEl = document.getElementById("progress-fill");
            if (fillEl) fillEl.style.width = "0%";
            const pctEl = document.getElementById("progress-percentage");
            if (pctEl) pctEl.textContent = "0%";
            const speedEl = document.getElementById("progress-speed");
            if (speedEl) speedEl.textContent = "Vitesse : --";
            const etaEl = document.getElementById("progress-eta");
            if (etaEl) etaEl.textContent = "ETA : --";

            const itemCountEl = document.getElementById("progress-item-count");
            if (itemCountEl) {
                if (window.currentTaskIsPlaylist) {
                    itemCountEl.textContent = "Playlist";
                } else if (window.currentTaskIsSingle) {
                    itemCountEl.textContent = "Titre unique";
                } else {
                    itemCountEl.textContent = "Piste -- / --";
                }
            }
        } else if (status === "retry") {
            setDownloadTabWorking(true);
            if (progressTitleEl) progressTitleEl.textContent = "Rattrapage automatique en cours...";
            if (progressSubtitleEl) progressSubtitleEl.textContent = msg;
            updateTempLiveDownloadCard({
                active: true,
                phase: "retry",
                subtitle: msg
            });
        } else if (status === "tagging") {
            setDownloadTabWorking(true);
            _publishDownloadHubStatus(100, null, "tagging", msg || _tempLiveDownloadState.title);
            if (progressTitleEl) progressTitleEl.textContent = "Uniformisation des Tags...";
            if (progressSubtitleEl) progressSubtitleEl.textContent = msg;
            updateTempLiveDownloadCard({
                active: true,
                phase: "tagging",
                percent: 100,
                subtitle: msg
            });
        } else if (status === "cancelled") {
            const remaining = data.remaining_in_queue || 0;
            if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();
            if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
                if (AudioPlayer.currentAlbum && AudioPlayer.currentAlbum.online_item) {
                    AudioPlayer.currentAlbum.online_item.status = null;
                }
                AudioPlayer.updateOnlineDownloadButtons();
            }
            if (remaining === 0) {
                setDownloadTabWorking(false);
                updateTempLiveDownloadCard({ active: false, queuedCount: 0, percent: 0, itemCurrent: null, itemTotal: null, subtitle: "" });
                if (window.AtelierStatusHub && typeof window.AtelierStatusHub.remove === "function") {
                    window.AtelierStatusHub.remove("download");
                }
                if (progressTitleEl) progressTitleEl.textContent = _tempLiveTk("tempLive.toastCancelled", "Téléchargement annulé.");
                if (progressSubtitleEl) progressSubtitleEl.textContent = "";
                const fillEl = document.getElementById("progress-fill");
                if (fillEl) fillEl.style.width = "0%";
                const pctEl = document.getElementById("progress-percentage");
                if (pctEl) pctEl.textContent = "0%";
                if (startBtn) {
                    startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Lancer le Téléchargement`;
                    startBtn.className = "btn btn-primary btn-large";
                    startBtn.disabled = false;
                }
                if (cancelBtn) cancelBtn.style.display = "none";
            } else {
                updateTempLiveDownloadCard({
                    active: true,
                    phase: "downloading",
                    percent: 0,
                    itemCurrent: null,
                    itemTotal: null,
                    queuedCount: remaining
                });
            }
            if (typeof showToast === "function") {
                showToast(_tempLiveTk("tempLive.toastCancelled", "Téléchargement annulé."), "info");
            }
        } else if (status === "finished") {
            const remaining = data.remaining_in_queue || 0;
            if (remaining === 0) {
                updateTempLiveDownloadCard({ active: false, queuedCount: 0, percent: 100 });
            } else {
                updateTempLiveDownloadCard({ active: true, queuedCount: remaining, percent: 100 });
            }
            if (typeof loadLibrary === "function") loadLibrary();
            if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();

            const isBusy = (typeof isReconstituteModalOpen === "function" ? isReconstituteModalOpen() : (window.isReconstituteModalOpen ? window.isReconstituteModalOpen() : false));
            const activeEditorPath = window.currentAlbumPath || (typeof currentAlbumPath !== "undefined" ? currentAlbumPath : null);
            const hasOpenEditorAlbum = Boolean(activeEditorPath);
            const hasUnsavedEditorChanges = Boolean(
                activeEditorPath &&
                window.editorDirtyState &&
                window.editorDirtyState[activeEditorPath]
            );
            const isOtherEditorSource = Boolean(
                window.isCollectionEditorMode ||
                (window.editorSourceMode && window.editorSourceMode !== "temp")
            );
            const canAutoLoadInEditor = Boolean(
                data.album &&
                data.album.album_dir &&
                !isBusy &&
                !isOtherEditorSource &&
                !hasOpenEditorAlbum &&
                !hasUnsavedEditorChanges
            );

            // Ne jamais écraser un album déjà ouvert ou en cours d'édition dans l'Éditeur
            if (canAutoLoadInEditor && typeof loadAlbumInEditor === "function") {
                loadAlbumInEditor(data.album.album_dir);
            }

            if (remaining > 0) {
                setDownloadTabWorking(true);
                _publishDownloadHubStatus(100, remaining, "downloading", _tempLiveDownloadState.title);
                if (progressTitleEl) progressTitleEl.textContent = "Album terminé ! Enchaînement du suivant...";
                if (progressSubtitleEl) progressSubtitleEl.textContent = `${remaining} album(s) restant(s) dans la file d'attente.`;
                const fillEl = document.getElementById("progress-fill");
                if (fillEl) fillEl.style.width = "100%";
                const pctEl = document.getElementById("progress-percentage");
                if (pctEl) pctEl.textContent = "100%";
            } else {
                setDownloadTabWorking(false);
                if (window.AtelierStatusHub && typeof window.AtelierStatusHub.upsert === "function") {
                    window.AtelierStatusHub.upsert({
                        id: "download",
                        tier: "notice",
                        severity: "success",
                        labelKey: "atelierHub.dlDone",
                        labelFallback: "DL terminé",
                        detailText: _tempLiveTk("atelierHub.dlDoneDetail", "Téléchargement terminé, prêt dans le Sas"),
                        targetRoute: { tab: "tab-editor", subMode: "temp" },
                        ttlMs: 5000,
                        stickyUntilClick: true
                    });
                }
                if (progressTitleEl) progressTitleEl.textContent = "Téléchargement & uniformisation terminés !";
                if (progressSubtitleEl) progressSubtitleEl.textContent = msg;
                if (startBtn) {
                    startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Lancer le Téléchargement`;
                    startBtn.className = "btn btn-primary btn-large";
                    startBtn.disabled = false;
                }
                if (cancelBtn) cancelBtn.style.display = "none";
                const fillEl = document.getElementById("progress-fill");
                if (fillEl) fillEl.style.width = "100%";
                const pctEl = document.getElementById("progress-percentage");
                if (pctEl) pctEl.textContent = "100%";
            }

            // Gestion de détection de pistes manquantes (Approche A + B via pendingMissingAlbumsQueue)
            const warning = data.warning || (data.album && data.album.warning);
            const albumDir = data.album ? data.album.album_dir : null;
            const albumName = (data.album ? data.album.album_name : null) || "Album";

            if (warning && albumDir) {
                if (typeof enqueuePendingMissingAlbum === "function") {
                    enqueuePendingMissingAlbum(albumDir, albumName, warning);
                } else if (typeof window.enqueuePendingMissingAlbum === "function") {
                    window.enqueuePendingMissingAlbum(albumDir, albumName, warning);
                }
            } else if (!isBusy && data.album && data.album.album_dir && remaining === 0) {
                if (typeof showToast === "function") {
                    showToast(`✓ "${albumName}" téléchargé avec succès !`, "success");
                }
            }
        } else if (status === "queue_completed") {
            setDownloadTabWorking(false);
            updateTempLiveDownloadCard({ active: false, queuedCount: 0 });
            if (typeof loadLibrary === "function") loadLibrary();
            if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();
            if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
                if (AudioPlayer.currentAlbum && AudioPlayer.currentAlbum.online_item) {
                    AudioPlayer.currentAlbum.online_item.status = null;
                }
                AudioPlayer.updateOnlineDownloadButtons();
            }
            if (window.AtelierStatusHub && typeof window.AtelierStatusHub.upsert === "function") {
                window.AtelierStatusHub.upsert({
                    id: "download",
                    tier: "notice",
                    severity: "success",
                    labelKey: "atelierHub.dlQueueDone",
                    labelFallback: "File terminée",
                    detailText: _tempLiveTk("atelierHub.dlDoneDetail", "Téléchargement terminé, prêt dans le Sas"),
                    targetRoute: { tab: "tab-editor", subMode: "temp" },
                    ttlMs: 5000,
                    stickyUntilClick: true
                });
            }
            if (progressTitleEl) progressTitleEl.textContent = "Tous les téléchargements sont terminés !";
            if (progressSubtitleEl) progressSubtitleEl.textContent = msg;
            if (startBtn) {
                startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Lancer le Téléchargement`;
                startBtn.className = "btn btn-primary btn-large";
                startBtn.disabled = false;
            }
            if (cancelBtn) cancelBtn.style.display = "none";
        } else if (status === "warning") {
            const reason = data.reason;
            if (reason === "cookies_expired") {
                localStorage.setItem("soundstash_yt_session_status", "expired");
                if (typeof window.updateSessionBadgesUI === "function") {
                    window.updateSessionBadgesUI("expired");
                }
            }
            if (typeof showToast === "function") {
                showToast(msg || "Avertissement", "warning");
            }
        } else if (status === "error") {
            const remaining = data.remaining_in_queue || 0;
            const reason = data.reason;
            const albumTitle = data.album_title ? ` « ${data.album_title} »` : "";

            if (typeof window.refreshSearchBadges === "function") window.refreshSearchBadges();
            if (typeof AudioPlayer !== "undefined" && typeof AudioPlayer.updateOnlineDownloadButtons === "function") {
                if (AudioPlayer.currentAlbum && AudioPlayer.currentAlbum.online_item) {
                    AudioPlayer.currentAlbum.online_item.status = null;
                }
                AudioPlayer.updateOnlineDownloadButtons();
            }

            if (reason === "cookies_expired") {
                localStorage.setItem("soundstash_yt_session_status", "expired");
                if (typeof window.updateSessionBadgesUI === "function") {
                    window.updateSessionBadgesUI("expired");
                } else {
                    const searchBadge = document.getElementById("search-session-status-badge");
                    if (searchBadge) {
                        searchBadge.className = "badge badge-warning";
                        searchBadge.style.background = "rgba(245, 158, 11, 0.20)";
                        searchBadge.style.color = "#f59e0b";
                        searchBadge.style.borderColor = "rgba(245, 158, 11, 0.5)";
                        searchBadge.innerHTML = `
                            <span class="session-dot" style="width: 8px; height: 8px; border-radius: 50%; background: #f59e0b; display: inline-block; box-shadow: 0 0 8px #f59e0b;"></span>
                            <span class="session-text" style="font-weight: 700;">Session expirée</span>
                        `;
                        searchBadge.title = "Session YouTube expirée ou mot de passe modifié. Cliquez pour importer votre nouveau cookies.txt";
                    }
                }
                if (typeof showModalAlert === "function") {
                    showModalAlert(
                        "Session YouTube Expirée (Cookies révoqués)",
                        `Le téléchargement de${albumTitle} a été rejeté par YouTube car votre session (cookies.txt) a expiré ou le mot de passe de votre compte a été modifié.\n\nRendez-vous dans les Paramètres > Section Cookies pour importer votre nouveau fichier cookies.txt en 1 clic.`,
                        "warning"
                    );
                }
                if (typeof showToast === "function") {
                    showToast(`Session YouTube expirée : veuillez réimporter votre cookies.txt`, "warning");
                }
            } else if (reason === "bot_detected") {
                if (typeof showModalAlert === "function") {
                    showModalAlert(
                        "Protection Anti-Bot YouTube Détectée",
                        `Le téléchargement de${albumTitle} a été bloqué par YouTube (défi anti-bot / trop de requêtes consécutives).\n\nConseil : Patientez 5 à 10 minutes avant de relancer un téléchargement afin que YouTube lève automatiquement la restriction temporaire sur votre adresse IP.`,
                        "warning"
                    );
                }
                if (typeof showToast === "function") {
                    showToast(`Blocage anti-bot YouTube : patientez quelques minutes avant de relancer`, "warning");
                }
            } else if (typeof showToast === "function") {
                showToast(`Échec du téléchargement : ${msg || "Erreur de récupération"}`, "danger");
            }

            if (remaining === 0) {
                setDownloadTabWorking(false);
                updateTempLiveDownloadCard({ active: false, queuedCount: 0 });
                if (typeof loadLibrary === "function") loadLibrary();
                if (window.AtelierStatusHub && typeof window.AtelierStatusHub.upsert === "function") {
                    if (reason === "cookies_expired") {
                        window.AtelierStatusHub.upsert({
                            id: "download",
                            tier: "critical",
                            severity: "warning",
                            labelKey: "atelierHub.dlCookiesExpired",
                            labelFallback: "Session expirée",
                            detailText: _tempLiveTk("atelierHub.dlCookiesExpiredDetail", "Cookies YouTube expirés — cliquer pour ouvrir les Paramètres"),
                            targetRoute: {
                                action: () => {
                                    if (typeof window.openSettingsModal === "function") {
                                        window.openSettingsModal("subtab-downloads");
                                    }
                                }
                            },
                            ttlMs: 15000,
                            stickyUntilClick: true
                        });
                    } else if (reason === "bot_detected") {
                        window.AtelierStatusHub.upsert({
                            id: "download",
                            tier: "critical",
                            severity: "warning",
                            labelKey: "atelierHub.dlAntiBot",
                            labelFallback: "Anti-Bot",
                            detailText: _tempLiveTk("atelierHub.dlAntiBotDetail", "Téléchargement bloqué par la protection anti-bot YouTube"),
                            targetRoute: { tab: "tab-download", scrollToId: "progress-container" },
                            ttlMs: 15000,
                            stickyUntilClick: true
                        });
                    } else {
                        window.AtelierStatusHub.upsert({
                            id: "download",
                            tier: "critical",
                            severity: "danger",
                            labelKey: "atelierHub.dlError",
                            labelFallback: "Erreur DL",
                            detailText: msg || "",
                            targetRoute: { tab: "tab-download", scrollToId: "progress-container" },
                            ttlMs: 15000,
                            stickyUntilClick: true
                        });
                    }
                }
                if (progressTitleEl) progressTitleEl.textContent = reason === "bot_detected" ? "Téléchargement bloqué par YouTube (Anti-Bot)" : "Erreur lors de l'opération";
                if (progressSubtitleEl) progressSubtitleEl.textContent = msg;
                if (startBtn) {
                    startBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg> Lancer le Téléchargement`;
                    startBtn.className = "btn btn-primary btn-large";
                    startBtn.disabled = false;
                }
                if (cancelBtn) cancelBtn.style.display = "none";
            }
        }
    } else if (data.type === "log") {
        appendLogLine(data.text, Boolean(data.is_progress));
        if (data.progress) {
            updateProgress(data.progress);
        }
    } else if (data.type === "tag_result") {
        const yrText = data.year ? ` (Année officielle : ${data.year})` : "";
        appendLogLine(`[Kid3] Uniformisation terminée pour ${data.tracks ? data.tracks.length : 0} pistes${yrText}.`);
    } else if (data.type === "cover_extraction_progress") {
        if (data.extracted % 5 === 0 || data.extracted === data.total) {
            if (typeof showToast === "function") {
                showToast(`Normalisation des jaquettes : ${data.extracted} / ${data.total} (${data.album || ''})...`, "info");
            }
        }
    } else if (data.type === "cover_extraction_completed") {
        if (data.extracted_count > 0) {
            if (typeof showToast === "function") {
                showToast(`✓ Normalisation terminée : ${data.extracted_count} jaquette(s) extraite(s) avec succès !`, "success");
            }
            // Rafraîchir les images des pochettes affichées
            document.querySelectorAll(".player-card-thumb, .player-cover-box img, .mini-dock-thumb").forEach(img => {
                const src = img.src;
                if (src && src.includes("/api/audio/cover")) {
                    const clean = src.split("&t=")[0].split("?t=")[0];
                    img.src = `${clean}${clean.includes("?") ? "&" : "?"}t=${Date.now()}`;
                }
            });
        }
        if (window.AudioPlayer) {
            window.AudioPlayer.isExtractingCovers = false;
        }
    }
}
window.handleWsEvent = handleWsEvent;

// ===================================================
// Rendu de la file d'attente de téléchargement
// ===================================================
function renderQueue(queue = [], current = null, isDownloading = false) {
    const container = document.getElementById("queue-container");
    const badgeCount = document.getElementById("queue-badge-count");
    const list = document.getElementById("queue-items-list");
    if (!container || !list) return;

    const hasCurrent = Boolean(current && (isDownloading || current.status === "downloading"));
    const totalCount = queue.length + (hasCurrent ? 1 : 0);

    if (badgeCount) {
        if (hasCurrent && queue.length === 0) {
            badgeCount.textContent = "1 en cours";
        } else if (hasCurrent) {
            badgeCount.textContent = `${totalCount} (${queue.length} en attente)`;
        } else {
            badgeCount.textContent = queue.length;
        }
    }

    if (totalCount === 0) {
        container.style.display = "none";
        list.innerHTML = "";
        return;
    }

    container.style.display = "block";
    list.innerHTML = "";

    const esc = typeof escapeHtml === "function" ? escapeHtml : (window.escapeHtml || (s => s));

    function formatQueueItemLabel(itemObj, fallback) {
        const baseTitle = (itemObj.title || itemObj.custom_album || itemObj.url || fallback).trim();
        const art = (itemObj.custom_artist || "").trim();
        if (art && art.toLowerCase() !== "artiste inconnu" && art.toLowerCase() !== "various artists" && !baseTitle.toLowerCase().includes(art.toLowerCase())) {
            return `${art} — ${baseTitle}`;
        }
        return baseTitle;
    }

    function formatQueueQuality(itemObj) {
        const fmt = itemObj.format ? itemObj.format.toUpperCase() : "M4A";
        if (fmt === "MP4") {
            return itemObj.video_quality || "1080p";
        }
        const q = itemObj.quality || "auto";
        return q.toLowerCase() === "auto" ? "Auto" : q;
    }

    if (hasCurrent) {
        const currentTitle = formatQueueItemLabel(current, "Téléchargement en cours");
        const currentFmt = current.format ? current.format.toUpperCase() : "M4A";
        const currentQual = formatQueueQuality(current);
        const activeDiv = document.createElement("div");
        activeDiv.className = "queue-item queue-item-current";
        activeDiv.style.borderLeft = "3px solid var(--accent, #89b4fa)";
        activeDiv.style.background = "rgba(137, 180, 250, 0.08)";
        activeDiv.innerHTML = `
            <div class="queue-item-info">
                <span class="queue-item-badge" style="background: var(--accent, #89b4fa); color: #11111b; font-weight: 700; border-radius: 4px; padding: 2px 6px;">${typeof window.getUiIconSvg === "function" ? window.getUiIconSvg("single", 12) : ""} En cours</span>
                <span class="queue-item-url" title="${esc(currentTitle)}" style="font-weight: 600;">${esc(currentTitle)}</span>
            </div>
            <div class="queue-item-actions">
                <span class="text-muted" style="font-size: 0.75rem;">${esc(currentFmt)} · ${esc(currentQual)}</span>
                <button type="button" class="btn-remove-queue" title="Annuler ce téléchargement" style="color: var(--danger, #f38ba8);">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
                </button>
            </div>
        `;
        activeDiv.querySelector(".btn-remove-queue").addEventListener("click", async () => {
            const cancelBtn = document.getElementById("cancel-download-btn");
            if (cancelBtn) cancelBtn.click();
            else await fetch("/api/queue/cancel-current", { method: "POST" });
        });
        list.appendChild(activeDiv);
    }

    queue.forEach((item, idx) => {
        const div = document.createElement("div");
        div.className = "queue-item";
        const itemTitle = formatQueueItemLabel(item, "En attente");
        const itemFmt = item.format ? item.format.toUpperCase() : "M4A";
        const itemQual = formatQueueQuality(item);
        div.innerHTML = `
            <div class="queue-item-info">
                <span class="queue-item-badge">#${idx + 1 + (hasCurrent ? 1 : 0)}</span>
                <span class="queue-item-url" title="${esc(itemTitle)}">${esc(itemTitle)}</span>
            </div>
            <div class="queue-item-actions">
                <span class="text-muted" style="font-size: 0.75rem;">${esc(itemFmt)} · ${esc(itemQual)}</span>
                <button type="button" class="btn-remove-queue" data-id="${esc(item.id)}" title="Retirer de la file">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
                </button>
            </div>
        `;
        div.querySelector(".btn-remove-queue").addEventListener("click", async () => {
            await fetch(`/api/queue/${item.id}`, { method: "DELETE" });
        });
        list.appendChild(div);
    });
}
window.renderQueue = renderQueue;

// ===================================================
// Affichage des journaux d'exécution
// ===================================================
function appendLogLine(text, isProgress = false) {
    const consoleBody = document.getElementById("console-output");
    if (!consoleBody) return;
    const rawText = String(text || "");
    const progressLine = Boolean(isProgress || /^\[download\]\s+\d{1,3}(?:\.\d+)?%/.test(rawText.trim()));

    if (progressLine && consoleBody.lastElementChild && consoleBody.lastElementChild.classList.contains("log-line-progress")) {
        consoleBody.lastElementChild.textContent = rawText;
        consoleBody.scrollTop = consoleBody.scrollHeight;
        return;
    }

    const line = document.createElement("div");
    line.className = progressLine ? "log-line log-info log-line-progress" : "log-line";

    if (!progressLine) {
        if (rawText.includes("[download]") || rawText.includes("[ExtractAudio]")) {
            line.classList.add("log-info");
        } else if (rawText.includes("ERROR") || rawText.includes("Erreur") || rawText.includes("WARNING")) {
            line.classList.add(rawText.includes("ERROR") ? "log-error" : "log-warn");
        } else if (rawText.includes("Kid3") || rawText.includes("Succès") || rawText.includes("SoundStash")) {
            line.classList.add("log-success");
        }
    }

    line.textContent = rawText;
    consoleBody.appendChild(line);

    while (consoleBody.childElementCount > MAX_CONSOLE_LOG_LINES) {
        consoleBody.removeChild(consoleBody.firstElementChild);
    }

    consoleBody.scrollTop = consoleBody.scrollHeight;
}
window.appendLogLine = appendLogLine;

// ===================================================
// Progression de téléchargement
// ===================================================
function updateProgress(p) {
    if (!p || typeof p !== "object") return;
    const livePatch = {};
    if (p.percent !== undefined) {
        const fillEl = document.getElementById("progress-fill");
        const pctEl = document.getElementById("progress-percentage");
        if (fillEl) fillEl.style.width = `${p.percent}%`;
        if (pctEl) pctEl.textContent = `${p.percent.toFixed(1)}%`;
        livePatch.percent = p.percent;
    }
    if (p.speed) {
        const speedEl = document.getElementById("progress-speed");
        if (speedEl) speedEl.textContent = p.speed;
    }
    if (p.eta) {
        const etaEl = document.getElementById("progress-eta");
        if (etaEl) etaEl.textContent = `ETA: ${p.eta}`;
    }
    const itemCountEl = document.getElementById("progress-item-count");
    if (itemCountEl) {
        if (p.item_current && p.item_total) {
            if (window.currentTaskIsPlaylist) {
                itemCountEl.textContent = `Playlist (${p.item_current} / ${p.item_total})`;
            } else {
                itemCountEl.textContent = `Piste ${p.item_current} / ${p.item_total}`;
            }
        } else if (window.currentTaskIsPlaylist && (itemCountEl.textContent === "Piste -- / --" || itemCountEl.textContent === "")) {
            itemCountEl.textContent = "Playlist";
        }
    }
    if (p.item_current && p.item_total) {
        livePatch.itemCurrent = p.item_current;
        livePatch.itemTotal = p.item_total;
        if (_tempLiveDownloadState.phase === "retry") {
            livePatch.phase = "downloading";
        }
    }
    if (_tempLiveDownloadState.active && Object.keys(livePatch).length > 0) {
        updateTempLiveDownloadCard(livePatch);
        if (_tempLiveDownloadState.source === "download" && p.percent !== undefined) {
            _publishDownloadHubStatus(
                p.percent,
                _tempLiveDownloadState.queuedCount,
                _tempLiveDownloadState.phase === "tagging" ? "tagging" : "downloading",
                _tempLiveDownloadState.title
            );
        }
    }
}
window.updateProgress = updateProgress;

// ===================================================
// Synchronisation de la bibliothèque musicale
// ===================================================
async function triggerLibrarySync(forced = false) {
    const now = Date.now();
    if (!forced && (now - _lastSyncTriggerTime < 60000 || _isSyncTriggering)) {
        return;
    }
    _lastSyncTriggerTime = now;
    _isSyncTriggering = true;

    try {
        const res = await fetch("/api/library/synchronize?is_automatic=true", { method: "POST" });
        if (res.ok) {
            const data = await res.json();
            if (data && data.actions_count > 0) {
                if (typeof AudioPlayer !== "undefined" && AudioPlayer.loadLibraryData) {
                    AudioPlayer.loadLibraryData();
                }
                if (typeof loadLibrary === "function") {
                    loadLibrary();
                }
            }
        }
    } catch (e) {
        console.debug("[LibrarySync] Synchronisation en arrière-plan :", e);
    } finally {
        _isSyncTriggering = false;
    }
}
window.triggerLibrarySync = triggerLibrarySync;

// =========================================================
// Indicateur Horloger Tournant de Synchronisation (Bezel Watch)
// =========================================================
let syncWatchTimeout = null;

function updateSyncWatchIndicator(active, task, title, detail) {
    const indicator = document.getElementById("sync-watch-indicator");
    const dial = document.getElementById("sync-watch-dial");
    const popTitle = document.getElementById("sync-popover-title");
    const popTask = document.getElementById("sync-popover-task");
    const popDetail = document.getElementById("sync-popover-detail");
    if (!indicator) return;

    if (syncWatchTimeout) {
        clearTimeout(syncWatchTimeout);
        syncWatchTimeout = null;
    }

    if (active) {
        indicator.style.display = "inline-flex";
        if (dial) dial.classList.add("spinning");
        if (popTitle) popTitle.textContent = title || "Synchronisation active";
        if (popTask) {
            popTask.textContent = task === "music_sync" ? "Collection Musique" : (task === "video_sync" ? "Hub Vidéos" : (task || "Traitement d'arrière-plan"));
        }
        if (popDetail) popDetail.textContent = detail || "Analyse & auto-organisation en cours...";
    } else {
        if (dial) dial.classList.remove("spinning");
        if (popDetail) popDetail.textContent = detail || "Synchronisation terminée.";
        syncWatchTimeout = setTimeout(() => {
            if (dial && !dial.classList.contains("spinning")) {
                indicator.style.display = "none";
            }
        }, 1200);
    }
}
window.updateSyncWatchIndicator = updateSyncWatchIndicator;

async function checkSyncWatchStatus() {
    try {
        const res = await fetch("/api/system/busy-status");
        if (res.ok) {
            const data = await res.json();
            if (data.is_library_syncing) {
                updateSyncWatchIndicator(true, "music_sync", "Collection Musique", "Synchronisation de la bibliothèque musicale en cours...");
            } else if (data.is_video_syncing) {
                updateSyncWatchIndicator(true, "video_sync", "Hub Vidéos", "Synchronisation de la vidéothèque en cours...");
            }
            if (data.is_exporting && !_exportHydratedOnce) {
                _exportHydratedOnce = true;
                fetch("/api/export/status")
                    .then((r) => (r.ok ? r.json() : null))
                    .then((expStatus) => {
                        if (expStatus && expStatus.is_running) {
                            if (window.Exporter && typeof window.Exporter.attachProgressMonitor === "function") {
                                window.Exporter.attachProgressMonitor();
                            }
                            if (window.Exporter && typeof window.Exporter.syncActiveExportStatus === "function") {
                                window.Exporter.syncActiveExportStatus(expStatus);
                            }
                        }
                    })
                    .catch(() => {});
            } else if (!data.is_exporting) {
                _exportHydratedOnce = false;
            }
            if (data.is_cd_ripping && !_cdRipHydratedOnce) {
                _cdRipHydratedOnce = true;
                if (window.CdRipperUI && typeof window.CdRipperUI.syncActiveStatus === "function") {
                    window.CdRipperUI.syncActiveStatus().catch(() => {});
                }
            } else if (!data.is_cd_ripping) {
                _cdRipHydratedOnce = false;
            }
        }
    } catch (e) {
        // Ignorer silencieusement
    }
}
window.checkSyncWatchStatus = checkSyncWatchStatus;

function setupSyncWatchIndicator() {
    checkSyncWatchStatus();
    setInterval(checkSyncWatchStatus, 15000);
}
window.setupSyncWatchIndicator = setupSyncWatchIndicator;

