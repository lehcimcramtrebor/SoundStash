/**
 * SoundStash Core - Bilingual Internationalization Engine (FR / EN)
 * - Dictionaries loaded on demand from /static/locales/<lang>.json
 * - Transparent environment detection ("auto" -> OS/browser locale, or manual "fr" / "en")
 * - Instant lossless hot-switching across the entire DOM, attributes, dynamic templates, modals, toasts, and User Guide
 */
(function () {
    const STORAGE_KEY = "soundstash_language";
    const NATIVE_LANG = "fr";
    const SUPPORTED_PREFS = ["auto", "fr", "en"];

    const _localesCache = Object.create(null);
    const _loadingPromises = Object.create(null);

    _localesCache[NATIVE_LANG] = {
        exact: {},
        patterns: [],
        substrings: [],
        userGuideHtml: null,
        isNative: true
    };

    let _originalUserGuideHtml = null;
    let _isApplyingDom = false;

    function getLocaleUrl(lang) {
        return "/static/locales/" + encodeURIComponent(lang) + ".json";
    }

    function compileLocale(raw, lang) {
        const compiledPatterns = [];
        if (raw && Array.isArray(raw.patterns)) {
            for (let i = 0; i < raw.patterns.length; i++) {
                const p = raw.patterns[i];
                if (!p) continue;
                try {
                    if (Array.isArray(p) && p.length >= 2) {
                        compiledPatterns.push([new RegExp(p[0], "i"), p[1]]);
                    } else if (typeof p.source === "string" && typeof p.replace === "string") {
                        compiledPatterns.push([new RegExp(p.source, p.flags || ""), p.replace]);
                    }
                } catch (e) {
                    console.warn("[I18n] Invalid regex pattern skipped:", p, e);
                }
            }
        }

        const compiled = {
            exact: (raw && raw.exact && typeof raw.exact === "object") ? raw.exact : {},
            patterns: compiledPatterns,
            substrings: (raw && Array.isArray(raw.substrings)) ? raw.substrings : [],
            keys: (raw && raw.keys && typeof raw.keys === "object") ? raw.keys : {},
            userGuideHtml: (raw && typeof raw.userGuideHtml === "string") ? raw.userGuideHtml : null,
            isNative: Boolean(raw && raw.meta && raw.meta.native)
        };
        _localesCache[lang] = compiled;
        return compiled;
    }

    function loadLocale(lang) {
        const code = String(lang || NATIVE_LANG).toLowerCase();
        if (_localesCache[code] && _localesCache[code]._loaded) {
            return Promise.resolve(_localesCache[code]);
        }
        if (_loadingPromises[code]) {
            return _loadingPromises[code];
        }
        const promise = fetch(getLocaleUrl(code), { cache: "no-store" })
            .then((res) => {
                if (!res.ok) throw new Error("HTTP " + res.status);
                return res.json();
            })
            .then((raw) => {
                const c = compileLocale(raw, code);
                c._loaded = true;
                return c;
            })
            .catch((err) => {
                console.warn("[I18n] Unable to load locale '" + code + "':", err);
                return _localesCache[NATIVE_LANG];
            })
            .finally(() => {
                delete _loadingPromises[code];
            });
        _loadingPromises[code] = promise;
        return promise;
    }

    function ensureLocaleSync(lang) {
        const code = String(lang || NATIVE_LANG).toLowerCase();
        if (_localesCache[code] && _localesCache[code]._loaded) {
            return _localesCache[code];
        }
        try {
            const xhr = new XMLHttpRequest();
            xhr.open("GET", getLocaleUrl(code), false);
            xhr.send(null);
            if (xhr.status >= 200 && xhr.status < 300 && xhr.responseText) {
                const raw = JSON.parse(xhr.responseText);
                const c = compileLocale(raw, code);
                c._loaded = true;
                return c;
            }
        } catch (err) {
            console.warn("[I18n] Synchronous locale load failed for '" + code + "':", err);
        }
        return _localesCache[NATIVE_LANG];
    }

    function tk(key, vars = null) {
        if (!key || typeof key !== "string") return "";
        const eff = getEffectiveLang();
        let locale = _localesCache[eff];
        if (!locale || !locale._loaded) {
            locale = ensureLocaleSync(eff);
        }
        let template = (locale && locale.keys && Object.prototype.hasOwnProperty.call(locale.keys, key))
            ? locale.keys[key]
            : null;
        if (template === null && eff !== NATIVE_LANG) {
            const frLoc = (_localesCache[NATIVE_LANG] && _localesCache[NATIVE_LANG]._loaded)
                ? _localesCache[NATIVE_LANG]
                : ensureLocaleSync(NATIVE_LANG);
            if (frLoc && frLoc.keys && Object.prototype.hasOwnProperty.call(frLoc.keys, key)) {
                template = frLoc.keys[key];
            }
        }
        if (typeof template !== "string") return key;
        if (!vars || typeof vars !== "object") return template;
        return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
            Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
                ? String(vars[name])
                : match
        ));
    }

    function getPreference() {
        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved === "fr" || saved === "en" || saved === "auto") return saved;
        } catch (e) {}
        if (window.currentConfig && (window.currentConfig.language === "fr" || window.currentConfig.language === "en" || window.currentConfig.language === "auto")) {
            return window.currentConfig.language;
        }
        return "auto";
    }

    function getEffectiveLang() {
        const pref = getPreference();
        if (pref === "fr" || pref === "en") return pref;
        try {
            const navLang = String(navigator.language || navigator.userLanguage || NATIVE_LANG).toLowerCase();
            return navLang.startsWith("fr") ? "fr" : "en";
        } catch (e) {
            return NATIVE_LANG;
        }
    }

    function translateCore(trimmed, locale) {
        if (!trimmed || !locale || locale.isNative) return trimmed;
        const exact = locale.exact;
        if (Object.prototype.hasOwnProperty.call(exact, trimmed)) {
            return exact[trimmed];
        }
        const norm = trimmed.replace(/\s+/g, " ");
        if (Object.prototype.hasOwnProperty.call(exact, norm)) {
            return exact[norm];
        }
        const patterns = locale.patterns;
        for (let i = 0; i < patterns.length; i++) {
            const [regex, repl] = patterns[i];
            if (regex.test(norm)) {
                return norm.replace(regex, repl);
            }
        }
        // Multi-line or composite string check
        let out = trimmed;
        let changed = false;
        const substrings = locale.substrings;
        for (let i = 0; i < substrings.length; i++) {
            const [fromStr, toStr] = substrings[i];
            if (out.includes(fromStr)) {
                out = out.split(fromStr).join(toStr);
                changed = true;
            }
        }
        if (changed) return out;
        return trimmed;
    }

    function t(str) {
        if (typeof str !== "string" || !str) return str;
        const eff = getEffectiveLang();
        if (eff === NATIVE_LANG) return str;
        const locale = _localesCache[eff] || ensureLocaleSync(eff);
        if (!locale || locale.isNative) return str;
        const match = str.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (!match) return str;
        const [, lead, core, trail] = match;
        if (!core) return str;
        const translated = translateCore(core, locale);
        return translated === core ? str : (lead + translated + trail);
    }

    function translateTextNode(node) {
        if (!node || node.nodeType !== 3) return;
        const parent = node.parentElement;
        if (parent) {
            const tag = parent.tagName;
            if (tag === "SCRIPT" || tag === "STYLE" || tag === "CODE") return;
            if (parent.closest && parent.closest("#user-guide-content")) return;
        }
        const currentVal = node.nodeValue || "";
        if (!currentVal.trim()) return;

        const isForeign = getEffectiveLang() !== NATIVE_LANG;
        if (isForeign) {
            const baseText = (typeof node._i18nOrig === "string") ? node._i18nOrig : currentVal;
            const translated = t(baseText);
            if (translated !== baseText) {
                if (typeof node._i18nOrig !== "string") {
                    node._i18nOrig = currentVal;
                }
                if (node.nodeValue !== translated) {
                    node.nodeValue = translated;
                }
            } else if (typeof node._i18nOrig === "string" && currentVal !== node._i18nOrig && currentVal !== t(node._i18nOrig)) {
                // Dynamic update occurred in French while in foreign language mode
                const newTrans = t(currentVal);
                node._i18nOrig = currentVal;
                if (newTrans !== currentVal) {
                    node.nodeValue = newTrans;
                }
            }
        } else {
            if (typeof node._i18nOrig === "string") {
                if (node.nodeValue !== node._i18nOrig) {
                    node.nodeValue = node._i18nOrig;
                }
                delete node._i18nOrig;
            }
        }
    }

    const ATTRS_TO_TRANSLATE = [
        ["title", "i18nOrigTitle"],
        ["placeholder", "i18nOrigPlaceholder"],
        ["aria-label", "i18nOrigAriaLabel"],
        ["data-tooltip", "i18nOrigTooltip"],
        ["label", "i18nOrigLabel"]
    ];

    function translateElementAttributes(el) {
        if (!el || el.nodeType !== 1) return;
        const isForeign = getEffectiveLang() !== NATIVE_LANG;
        for (let i = 0; i < ATTRS_TO_TRANSLATE.length; i++) {
            const [attr, dataKey] = ATTRS_TO_TRANSLATE[i];
            if (el.hasAttribute("data-i18n-" + attr)) continue;
            if (!el.hasAttribute(attr)) continue;
            const cur = el.getAttribute(attr) || "";
            if (!cur.trim()) continue;
            if (isForeign) {
                const orig = el.dataset[dataKey] || cur;
                const base = (cur !== orig && cur !== t(orig)) ? cur : orig;
                const trans = t(base);
                if (trans !== base) {
                    el.dataset[dataKey] = base;
                    if (cur !== trans) {
                        el.setAttribute(attr, trans);
                    }
                }
            } else if (el.dataset[dataKey]) {
                if (cur !== el.dataset[dataKey]) {
                    el.setAttribute(attr, el.dataset[dataKey]);
                }
                delete el.dataset[dataKey];
            }
        }
    }

    function applyKeyedTranslations(el) {
        if (!el || el.nodeType !== 1) return;
        const key = el.getAttribute("data-i18n");
        if (key) {
            const val = tk(key);
            if (val && el.textContent !== val) {
                el.textContent = val;
            }
        }
        const titleKey = el.getAttribute("data-i18n-title");
        if (titleKey) {
            const val = tk(titleKey);
            if (val && el.getAttribute("title") !== val) {
                el.setAttribute("title", val);
            }
        }
        const ariaKey = el.getAttribute("data-i18n-aria-label");
        if (ariaKey) {
            const val = tk(ariaKey);
            if (val && el.getAttribute("aria-label") !== val) {
                el.setAttribute("aria-label", val);
            }
        }
        const phKey = el.getAttribute("data-i18n-placeholder");
        if (phKey) {
            const val = tk(phKey);
            if (val && el.getAttribute("placeholder") !== val) {
                el.setAttribute("placeholder", val);
            }
        }
    }

    function translateSubtree(root) {
        if (!root) return;
        if (root.nodeType === 3) {
            translateTextNode(root);
            return;
        }
        if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
        if (root.nodeType === 1) {
            applyKeyedTranslations(root);
            translateElementAttributes(root);
        }
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null, false);
        let n = walker.nextNode();
        while (n) {
            if (n.nodeType === 3) {
                if (!(n.parentElement && n.parentElement.hasAttribute && n.parentElement.hasAttribute("data-i18n"))) {
                    translateTextNode(n);
                }
            } else if (n.nodeType === 1) {
                applyKeyedTranslations(n);
                translateElementAttributes(n);
            }
            n = walker.nextNode();
        }
    }

    function updateUserGuideLanguage() {
        const guideEl = document.getElementById("user-guide-content");
        if (!guideEl) return;
        if (_originalUserGuideHtml === null) {
            _originalUserGuideHtml = guideEl.innerHTML;
        }
        const eff = getEffectiveLang();
        if (eff !== NATIVE_LANG) {
            const locale = _localesCache[eff] || ensureLocaleSync(eff);
            if (locale && locale.userGuideHtml && guideEl.dataset.langActive !== eff) {
                guideEl.innerHTML = locale.userGuideHtml;
                guideEl.dataset.langActive = eff;
                if (typeof window.hydrateUiIcons === "function") {
                    window.hydrateUiIcons(guideEl);
                }
            }
        } else {
            if (guideEl.dataset.langActive && guideEl.dataset.langActive !== NATIVE_LANG && _originalUserGuideHtml !== null) {
                guideEl.innerHTML = _originalUserGuideHtml;
                guideEl.dataset.langActive = NATIVE_LANG;
                if (typeof window.hydrateUiIcons === "function") {
                    window.hydrateUiIcons(guideEl);
                }
            }
        }
    }

    function syncSelectorsUI() {
        const pref = getPreference();
        const eff = getEffectiveLang();
        document.documentElement.lang = eff;
        document.documentElement.setAttribute("data-lang", eff);

        const cfgSelect = document.getElementById("cfg-language");
        if (cfgSelect && cfgSelect.value !== pref) {
            cfgSelect.value = pref;
        }
        const wizSelect = document.getElementById("wizard-language-select");
        if (wizSelect && wizSelect.value !== pref) {
            wizSelect.value = pref;
        }
    }

    function applyLanguageToDOM() {
        if (_isApplyingDom) return;
        _isApplyingDom = true;
        try {
            syncSelectorsUI();
            updateUserGuideLanguage();
            if (document.title) {
                if (!document._i18nOrigTitle) document._i18nOrigTitle = document.title;
                document.title = getEffectiveLang() !== NATIVE_LANG ? t(document._i18nOrigTitle) : document._i18nOrigTitle;
            }
            if (document.body) {
                translateSubtree(document.body);
            }
        } finally {
            _isApplyingDom = false;
        }
    }

    async function setLanguage(pref, persistToBackend = true) {
        const clean = SUPPORTED_PREFS.includes(String(pref || "").toLowerCase())
            ? String(pref).toLowerCase()
            : "auto";
        try {
            localStorage.setItem(STORAGE_KEY, clean);
        } catch (e) {}
        if (window.currentConfig) {
            window.currentConfig.language = clean;
        }
        if (window.electronAPI && typeof window.electronAPI.setAppLanguage === "function") {
            try { window.electronAPI.setAppLanguage(clean); } catch (e) {}
        }
        const eff = getEffectiveLang();
        if (eff !== NATIVE_LANG) {
            await loadLocale(eff);
        }
        applyLanguageToDOM();
        if (persistToBackend) {
            try {
                await fetch("/api/config", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ language: clean })
                });
            } catch (e) {}
        }
        window.dispatchEvent(new CustomEvent("soundstash-language-changed", {
            detail: { preference: clean, effective: eff }
        }));
    }

    function syncFromConfig(configLang) {
        const clean = SUPPORTED_PREFS.includes(String(configLang || "").toLowerCase())
            ? String(configLang).toLowerCase()
            : "auto";
        try {
            localStorage.setItem(STORAGE_KEY, clean);
        } catch (e) {}
        if (window.electronAPI && typeof window.electronAPI.setAppLanguage === "function") {
            try { window.electronAPI.setAppLanguage(clean); } catch (e) {}
        }
        const eff = getEffectiveLang();
        if (eff !== NATIVE_LANG && !_localesCache[eff]) {
            loadLocale(eff).then(() => applyLanguageToDOM());
        } else {
            applyLanguageToDOM();
        }
    }

    function initObserver() {
        if (!document.body) return;
        const observer = new MutationObserver((mutations) => {
            if (_isApplyingDom) return;
            if (getEffectiveLang() === NATIVE_LANG) return;
            _isApplyingDom = true;
            try {
                for (let i = 0; i < mutations.length; i++) {
                    const m = mutations[i];
                    if (m.type === "characterData") {
                        translateTextNode(m.target);
                    } else if (m.type === "attributes") {
                        translateElementAttributes(m.target);
                    } else if (m.type === "childList" && m.addedNodes && m.addedNodes.length > 0) {
                        for (let j = 0; j < m.addedNodes.length; j++) {
                            translateSubtree(m.addedNodes[j]);
                        }
                    }
                }
            } finally {
                _isApplyingDom = false;
            }
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["title", "placeholder", "aria-label", "data-tooltip", "label"]
        });

        // Wire wizard selector if present
        const wizSelect = document.getElementById("wizard-language-select");
        if (wizSelect && !wizSelect._i18nBound) {
            wizSelect._i18nBound = true;
            wizSelect.addEventListener("change", () => {
                setLanguage(wizSelect.value, true);
            });
        }
        const cfgSelect = document.getElementById("cfg-language");
        if (cfgSelect && !cfgSelect._i18nBound) {
            cfgSelect._i18nBound = true;
            cfgSelect.addEventListener("change", () => {
                setLanguage(cfgSelect.value, true);
            });
        }
    }

    window.I18n = {
        t,
        tk,
        get currentLang() { return getEffectiveLang(); },
        getPreference,
        getEffectiveLang,
        setLanguage,
        syncFromConfig,
        applyLanguageToDOM,
        translateSubtree,
        loadLocale
    };
    window.SoundStashI18n = window.I18n;
    window.t = t;

    const initialEff = getEffectiveLang();
    if (initialEff !== NATIVE_LANG) {
        loadLocale(initialEff).then(() => {
            if (document.readyState !== "loading") {
                applyLanguageToDOM();
            }
        });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => {
            applyLanguageToDOM();
            initObserver();
        });
    } else {
        applyLanguageToDOM();
        initObserver();
    }
})();
