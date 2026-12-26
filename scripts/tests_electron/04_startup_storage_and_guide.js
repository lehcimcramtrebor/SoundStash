
        // 29. Vérification Auto-vérification & Auto-refresh YouTube au démarrage + Version 7.5.0
        assert(
            "Version applicative alignée sur 7.5.0 (AppUpdater + DOM #app-installed-version)",
            window.AppUpdater?.currentVersion === "7.5.0"
                && (document.getElementById("app-installed-version")?.textContent || "").includes("7.5.0"),
            `updater=${window.AppUpdater?.currentVersion}, dom=${document.getElementById("app-installed-version")?.textContent}`
        );

        assert(
            "window.checkYouTubeSessionOnStartup et _resetStartupCookieCheckState exposés",
            typeof window.checkYouTubeSessionOnStartup === "function" && typeof window._resetStartupCookieCheckState === "function"
        );

        if (typeof window.checkYouTubeSessionOnStartup === "function"
            && typeof window._resetStartupCookieCheckState === "function"
            && typeof window._resetAutoRefreshYouTubeCookiesState === "function") {
            const origFetch = window.fetch;
            const origShowToast = window.showToast;
            const origSessionState = window.youtubeSessionState;
            const origStoredStatus = localStorage.getItem("soundstash_yt_session_status");
            const origPartyLock = window.isPartyLockActive;

            try {
                let toasts = [];
                window.showToast = (msg, type, duration) => {
                    toasts.push({ msg: String(msg || ""), type, duration });
                };

                // Scénario 1 : Session déjà valide au démarrage -> refreshYouTubeCookies() NON appelé, aucun toast
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                let refreshCalls = 0;
                const mockAuthValid = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        return { ok: true, authenticated: true, cookieCount: 4, netscapeContent: "# Netscape\n" };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, verified_status: "valid", formatted_size: "120 o" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "valid", valid: true }) };
                    }
                    return origFetch(url, init);
                };
                const s1 = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });
                const s1Second = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });
                assert(
                    "Startup Auto-refresh Cas 1 (Déjà valide) : refreshYouTubeCookies non appelé, aucun toast, garde-fou 1x",
                    s1?.ok === true && s1?.status === "valid" && s1?.refreshed === false
                        && s1Second?.skipped === true && s1Second?.reason === "already_done"
                        && refreshCalls === 0 && toasts.length === 0,
                    `s1=${JSON.stringify(s1)}, s1Second=${JSON.stringify(s1Second)}, refreshCalls=${refreshCalls}, toasts=${JSON.stringify(toasts)}`
                );

                // Scénario 2 : Session expirée au démarrage (has_cookies: true, PartyLock actif) -> 1 refresh + upload + badge vert + toast discret + partage mutex
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                refreshCalls = 0;
                let uploadCalls = 0;
                let verifyCalls = 0;
                window.isPartyLockActive = true;
                const mockAuthRefreshOk = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        await new Promise((r) => setTimeout(r, 40));
                        return {
                            ok: true,
                            authenticated: true,
                            cookieCount: 6,
                            netscapeContent: "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\trefreshed_sid\n"
                        };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        const st = uploadCalls > 0 ? "valid" : "expired";
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: st === "expired", verified_status: st, formatted_size: "140 o" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        verifyCalls++;
                        const st = uploadCalls > 0 ? "valid" : "expired";
                        return { ok: true, status: 200, json: async () => ({ status: st, valid: st === "valid" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/upload")) {
                        uploadCalls++;
                        return { ok: true, status: 200, json: async () => ({ success: true, verification: { status: "valid", valid: true } }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/refresh-result")) {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetch(url, init);
                };
                const startupPromise = window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthRefreshOk });
                // Simule un téléchargement déclenchant cookie_refresh_request pendant le startup refresh (partage mutex)
                await new Promise((r) => setTimeout(r, 15));
                const concurrentDlPromise = window.triggerAutoRefreshYouTubeCookies({ task_id: "t_startup_mutex", _authBridge: mockAuthRefreshOk });
                const [s2, dlRes] = await Promise.all([startupPromise, concurrentDlPromise]);
                const cfgBadgeGreen = document.getElementById("cfg-cookies-status-badge")?.classList.contains("badge-success");
                const searchBadgeGreen = document.getElementById("search-session-status-badge")?.classList.contains("badge-success");
                const hasDiscreetToast = toasts.some((t) => t.type === "success" && (t.msg.includes("renouvelée automatiquement") || t.msg.includes("refreshed automatically")));
                const hasWarningOrExpiredToast = toasts.some((t) => t.type === "warning" || t.type === "danger" || /expir/i.test(t.msg));
                assert(
                    "Startup Auto-refresh Cas 2 (Expirée + PartyLock + Mutex) : 1 refresh, upload, badges verts, toast discret, 0 alerte expiré",
                    s2?.ok === true && s2?.refreshed === true && dlRes?.refreshed === true
                        && refreshCalls === 1 && uploadCalls === 1 && verifyCalls === 2
                        && cfgBadgeGreen && searchBadgeGreen && hasDiscreetToast && !hasWarningOrExpiredToast,
                    `s2=${JSON.stringify(s2)}, refreshCalls=${refreshCalls}, uploadCalls=${uploadCalls}, verifyCalls=${verifyCalls}, cfgGreen=${cfgBadgeGreen}, searchGreen=${searchBadgeGreen}, toasts=${JSON.stringify(toasts)}`
                );
                window.isPartyLockActive = origPartyLock;

                // Scénario 3a : Aucun cookie configuré (has_cookies: false) -> refreshYouTubeCookies() NON appelé
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                refreshCalls = 0;
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: false, verified_status: "no_cookies" }) };
                    }
                    return origFetch(url, init);
                };
                const s3a = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });

                // Scénario 3b : Hors Electron (_authBridge: null) même avec cookies expirés -> refreshYouTubeCookies() NON appelé
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: true, verified_status: "expired" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "expired", valid: false }) };
                    }
                    return origFetch(url, init);
                };
                const s3b = await window.checkYouTubeSessionOnStartup({ _authBridge: null });
                assert(
                    "Startup Auto-refresh Cas 3 (Anonyme ou Hors Electron) : refreshYouTubeCookies jamais appelé",
                    s3a?.status === "no_cookies" && s3a?.refreshed === false
                        && s3b?.status === "expired" && s3b?.refreshed === false && s3b?.reason === "no_electron_bridge"
                        && refreshCalls === 0,
                    `s3a=${JSON.stringify(s3a)}, s3b=${JSON.stringify(s3b)}, refreshCalls=${refreshCalls}`
                );

                // Scénario 4 : Échec au démarrage (not_logged_in) -> pas de boucle, badge expiré, toast warning clair
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                toasts = [];
                refreshCalls = 0;
                const mockAuthNotLogged = {
                    refreshYouTubeCookies: async () => {
                        refreshCalls++;
                        return { ok: false, authenticated: false, reason: "not_logged_in", netscapeContent: "", cookieCount: 0 };
                    }
                };
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: true, verified_status: "expired" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        return { ok: true, status: 200, json: async () => ({ status: "expired", valid: false }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/refresh-result")) {
                        return { ok: true, status: 200, json: async () => ({ success: true }) };
                    }
                    return origFetch(url, init);
                };
                const s4 = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthNotLogged });
                const s4Retry = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthNotLogged });
                const hasFailToast = toasts.some((t) => t.type === "warning" && (t.msg.includes("Paramètres → Système") || t.msg.includes("Settings → System")));
                assert(
                    "Startup Auto-refresh Cas 4 (Échec not_logged_in) : pas de boucle, badge expiré, toast warning clair",
                    s4?.refreshed === false && s4?.reason === "not_logged_in"
                        && s4Retry?.skipped === true
                        && refreshCalls === 1
                        && window.youtubeSessionState?.status === "expired"
                        && hasFailToast,
                    `s4=${JSON.stringify(s4)}, s4Retry=${JSON.stringify(s4Retry)}, refreshCalls=${refreshCalls}, status=${window.youtubeSessionState?.status}, toasts=${JSON.stringify(toasts)}`
                );

                // Scénario 5 : Erreur réseau / hors-ligne sur /api/cookies/verify -> Chrome NON lancé, statut neutre (non expiré), 0 toast
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                localStorage.removeItem("soundstash_yt_session_status");
                toasts = [];
                refreshCalls = 0;
                window.fetch = async (url, init) => {
                    if (typeof url === "string" && url.includes("/api/cookies/status")) {
                        return { ok: true, status: 200, json: async () => ({ exists: true, is_expired: false, verified_status: "valid" }) };
                    }
                    if (typeof url === "string" && url.includes("/api/cookies/verify")) {
                        throw new Error("Network offline");
                    }
                    return origFetch(url, init);
                };
                const s5 = await window.checkYouTubeSessionOnStartup({ _authBridge: mockAuthValid });
                const cfgBadgeIdle = document.getElementById("cfg-cookies-status-badge")?.classList.contains("badge-idle");
                assert(
                    "Startup Auto-refresh Cas 5 (Hors-ligne / Erreur réseau) : Chrome non lancé, statut neutre, non marqué expiré, 0 toast",
                    s5?.status === "unknown" && s5?.refreshed === false && s5?.reason === "network_or_offline"
                        && refreshCalls === 0
                        && window.youtubeSessionState?.status === "unknown"
                        && localStorage.getItem("soundstash_yt_session_status") !== "expired"
                        && cfgBadgeIdle
                        && toasts.length === 0,
                    `s5=${JSON.stringify(s5)}, refreshCalls=${refreshCalls}, state=${window.youtubeSessionState?.status}, ls=${localStorage.getItem("soundstash_yt_session_status")}, idle=${cfgBadgeIdle}, toasts=${JSON.stringify(toasts)}`
                );
            } finally {
                window._resetStartupCookieCheckState();
                window._resetAutoRefreshYouTubeCookiesState();
                window.fetch = origFetch;
                window.showToast = origShowToast;
                window.youtubeSessionState = origSessionState;
                window.isPartyLockActive = origPartyLock;
                if (origStoredStatus === null) localStorage.removeItem("soundstash_yt_session_status");
                else localStorage.setItem("soundstash_yt_session_status", origStoredStatus);
                if (typeof window.updateSessionBadgesUI === "function") {
                    window.updateSessionBadgesUI("no_cookies", {});
                }
            }
        }

        // 30. Vérification Stockage Portable (.soundstash) : API /api/config + indicateur UI Paramètres + i18n FR/EN
        const cfgCheckRes = await fetch("/api/config");
        const cfgCheckData = await cfgCheckRes.json();
        assert(
            "API GET /api/config expose portable_storage_active et portable_storage_dir",
            typeof cfgCheckData.portable_storage_active === "boolean" && typeof cfgCheckData.portable_storage_dir === "string",
            `active=${cfgCheckData.portable_storage_active}, dir=${cfgCheckData.portable_storage_dir}`
        );

        const portableInd = document.getElementById("cfg-portable-storage-indicator");
        const portableBadge = document.getElementById("cfg-portable-storage-badge");
        const portableDesc = document.getElementById("cfg-portable-storage-desc");
        assert(
            "Indicateur UI #cfg-portable-storage-indicator présent dans Paramètres → Collection Musique",
            Boolean(portableInd && portableBadge && portableDesc && typeof window.updatePortableStorageIndicatorUI === "function")
        );

        if (portableInd && typeof window.updatePortableStorageIndicatorUI === "function") {
            const prevLangPref = window.I18n && typeof window.I18n.getPreference === "function" ? window.I18n.getPreference() : "fr";
            try {
                window.updatePortableStorageIndicatorUI({ portable_storage_active: false, portable_storage_dir: "" });
                const hiddenWhenInactive = portableInd.style.display === "none";

                if (window.I18n && typeof window.I18n.setLanguage === "function") {
                    await window.I18n.setLanguage("fr", false);
                }
                window.updatePortableStorageIndicatorUI({
                    portable_storage_active: true,
                    portable_storage_dir: "D:\\Musique\\.soundstash"
                });
                const visibleWhenActive = portableInd.style.display === "inline-flex";
                const hasSvgIcon = Boolean(portableInd.querySelector(".ui-icon svg"));
                const frBadgeText = portableBadge.textContent || "";
                const frTitleText = portableInd.title || "";

                if (window.I18n && typeof window.I18n.setLanguage === "function") {
                    await window.I18n.setLanguage("en", false);
                }
                window.updatePortableStorageIndicatorUI({
                    portable_storage_active: true,
                    portable_storage_dir: "D:\\Musique\\.soundstash"
                });
                const enBadgeText = portableBadge.textContent || "";
                const enTitleText = portableInd.title || "";

                assert(
                    "Indicateur stockage portable (.soundstash) : affichage conditionnel, SVG et traduction FR/EN",
                    hiddenWhenInactive && visibleWhenActive && hasSvgIcon
                        && frBadgeText.includes(".soundstash") && frTitleText.includes("D:\\Musique\\.soundstash")
                        && enBadgeText.includes("Portable") && enTitleText.includes("Active portable folder"),
                    `hidden=${hiddenWhenInactive}, visible=${visibleWhenActive}, svg=${hasSvgIcon}, fr=${frBadgeText}, en=${enBadgeText}`
                );
            } finally {
                if (window.I18n && typeof window.I18n.setLanguage === "function") {
                    await window.I18n.setLanguage(prevLangPref, false);
                }
                window.updatePortableStorageIndicatorUI(cfgCheckData);
            }
        }

        // 31. Vérification Manuel Utilisateur & Assistant d'accueil (9 sections alignées FR/EN, 0 #00f0ff, SVG hydratés)
        const guideModal = document.getElementById("user-guide-modal-backdrop");
        const wizardModal = document.getElementById("welcome-wizard-backdrop");
        const guideContent = document.getElementById("user-guide-content");
        const guideNavBtns = Array.from(document.querySelectorAll("#user-guide-modal-backdrop .guide-nav-item[data-guide-target]"));

        const expectedGuideIds = [
            "guide-sec-principles",
            "guide-sec-sync",
            "guide-sec-downloads",
            "guide-sec-workshop",
            "guide-sec-playlists",
            "guide-sec-radios",
            "guide-sec-ambient",
            "guide-sec-partylock",
            "guide-sec-shortcuts"
        ];
        const actualNavTargets = guideNavBtns.map((b) => b.getAttribute("data-guide-target"));
        assert(
            "Manuel Utilisateur : barre latérale alignée sur les 9 sections attendues",
            actualNavTargets.length === 9 && expectedGuideIds.every((id, idx) => actualNavTargets[idx] === id),
            `targets=${JSON.stringify(actualNavTargets)}`
        );

        if (guideModal && wizardModal && guideContent && window.I18n && typeof window.I18n.setLanguage === "function") {
            const prevLangGuide = typeof window.I18n.getPreference === "function" ? window.I18n.getPreference() : "fr";
            try {
                // Vérification FR
                await window.I18n.setLanguage("fr", false);
                const frAllTargetsExist = actualNavTargets.every((id) => Boolean(guideContent.querySelector("#" + id)));
                const frGuideIcons = Array.from(guideModal.querySelectorAll(".ui-icon[data-ui-icon]"));
                const frWizardIcons = Array.from(wizardModal.querySelectorAll(".ui-icon[data-ui-icon]"));
                const frIconsHydrated = frGuideIcons.length > 0 && frGuideIcons.every((el) => Boolean(el.querySelector("svg")))
                    && frWizardIcons.length > 0 && frWizardIcons.every((el) => Boolean(el.querySelector("svg")));

                // Vérification EN (userGuideHtml + hydratation SVG post-injection + traduction sidebar)
                await window.I18n.setLanguage("en", false);
                const enAllTargetsExist = actualNavTargets.every((id) => Boolean(guideContent.querySelector("#" + id)));
                const enContentIcons = Array.from(guideContent.querySelectorAll(".ui-icon[data-ui-icon]"));
                const enIconsHydrated = enContentIcons.length > 0 && enContentIcons.every((el) => Boolean(el.querySelector("svg")));
                const enFirstNavText = (guideNavBtns[0]?.textContent || "").trim();
                const enHtmlNoCyan = !guideModal.innerHTML.toLowerCase().includes("00f0ff") && !guideModal.innerHTML.includes("0, 240, 255");

                // Retour FR (vérifie la ré-hydratation SVG sur _originalUserGuideHtml)
                await window.I18n.setLanguage("fr", false);
                const backFrIcons = Array.from(guideContent.querySelectorAll(".ui-icon[data-ui-icon]"));
                const backFrHydrated = backFrIcons.length > 0 && backFrIcons.every((el) => Boolean(el.querySelector("svg")));

                assert(
                    "Manuel Utilisateur : ancres guide-sec-* et icônes SVG 100 % synchronisées en FR et en EN",
                    frAllTargetsExist && enAllTargetsExist && frIconsHydrated && enIconsHydrated && backFrHydrated
                        && enFirstNavText.includes("Principles"),
                    `frTargets=${frAllTargetsExist}, enTargets=${enAllTargetsExist}, frSvg=${frIconsHydrated}, enSvg=${enIconsHydrated}, backFrSvg=${backFrHydrated}, enNav0=${enFirstNavText}`
                );

                const frHtmlNoCyan = !guideModal.innerHTML.toLowerCase().includes("00f0ff")
                    && !guideModal.innerHTML.includes("0, 240, 255")
                    && !wizardModal.innerHTML.toLowerCase().includes("00f0ff")
                    && !wizardModal.innerHTML.includes("0, 240, 255");
                const wizardSaveBtn = document.getElementById("btn-wizard-save-dirs");
                const wizardSaveColor = wizardSaveBtn ? window.getComputedStyle(wizardSaveBtn).color : "";
                assert(
                    "Manuel & Assistant d'accueil : 0 résidu #00f0ff (markup FR/EN + styles calculés)",
                    frHtmlNoCyan && enHtmlNoCyan && wizardSaveColor !== "rgb(0, 240, 255)" && Boolean(wizardSaveBtn),
                    `frNoCyan=${frHtmlNoCyan}, enNoCyan=${enHtmlNoCyan}, btnColor=${wizardSaveColor}`
                );
            } finally {
                await window.I18n.setLanguage(prevLangGuide, false);
            }
        }
