/**
 * Targeted Node assertions for AtelierStatusHub
 * (frontend/js/core/atelier_status_hub.js, websocket.js integration, locales parity).
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const HUB_PATH = path.join(ROOT, "frontend", "js", "core", "atelier_status_hub.js");
const WS_PATH = path.join(ROOT, "frontend", "js", "core", "websocket.js");
const FR_PATH = path.join(ROOT, "frontend", "locales", "fr.json");
const EN_PATH = path.join(ROOT, "frontend", "locales", "en.json");

function createFakeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();

    function setTimeoutFn(fn, delay) {
        const id = nextId++;
        timers.set(id, { id, fn, runAt: now + Math.max(0, Number(delay || 0)), interval: null });
        return id;
    }

    function clearTimeoutFn(id) {
        timers.delete(id);
    }

    function setIntervalFn(fn, delay) {
        const id = nextId++;
        const d = Math.max(1, Number(delay || 1));
        timers.set(id, { id, fn, runAt: now + d, interval: d });
        return id;
    }

    function clearIntervalFn(id) {
        timers.delete(id);
    }

    function advance(ms) {
        const target = now + ms;
        while (true) {
            let earliest = null;
            for (const t of timers.values()) {
                if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt)) {
                    earliest = t;
                }
            }
            if (!earliest) break;
            now = earliest.runAt;
            if (earliest.interval !== null) {
                earliest.runAt = now + earliest.interval;
            } else {
                timers.delete(earliest.id);
            }
            earliest.fn();
        }
        now = target;
    }

    return {
        setTimeout: setTimeoutFn,
        clearTimeout: clearTimeoutFn,
        setInterval: setIntervalFn,
        clearInterval: clearIntervalFn,
        advance,
        activeCount: () => timers.size,
    };
}

function createMockClassList(initial = []) {
    const set = new Set(initial);
    return {
        _set: set,
        add(c) { set.add(c); },
        remove(c) { set.delete(c); },
        toggle(c, force) {
            if (force === undefined) {
                if (set.has(c)) set.delete(c);
                else set.add(c);
            } else if (force) {
                set.add(c);
            } else {
                set.delete(c);
            }
        },
        contains(c) { return set.has(c); },
    };
}

function createMockElement(id, tagName = "div") {
    const listeners = {};
    const attrs = {};
    const children = [];
    const el = {
        id,
        tagName: tagName.toUpperCase(),
        style: { display: "" },
        textContent: "",
        title: "",
        className: "",
        dataset: {},
        scrolled: false,
        clicked: false,
        classList: createMockClassList(),
        children,
        appendChild(ch) {
            children.push(ch);
            return ch;
        },
        querySelector(sel) {
            if (!sel || !sel.startsWith(".")) return null;
            const cls = sel.slice(1);
            return children.find((c) => c.className.split(/\s+/).includes(cls)) || null;
        },
        addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
        },
        dispatchEvent(ev) {
            (listeners[ev.type] || []).forEach((fn) => fn(ev));
        },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] !== undefined ? attrs[k] : ""; },
        scrollIntoView() { el.scrolled = true; },
        click() { el.clicked = true; el.dispatchEvent({ type: "click", target: el }); },
    };
    return el;
}

function buildHubHarness(lang = "fr") {
    const clock = createFakeClock();
    const frKeys = JSON.parse(fs.readFileSync(FR_PATH, "utf8")).keys || {};
    const enKeys = JSON.parse(fs.readFileSync(EN_PATH, "utf8")).keys || {};
    let currentLang = lang;

    const elements = new Map();
    const badge = createMockElement("global-status-badge", "button");
    const dot = createMockElement("", "span");
    dot.className = "atelier-badge-dot";
    const label = createMockElement("", "span");
    label.className = "atelier-badge-label";
    label.textContent = "Atelier";
    const multi = createMockElement("", "span");
    multi.className = "atelier-badge-multi";
    multi.style.display = "none";
    badge.appendChild(dot);
    badge.appendChild(label);
    badge.appendChild(multi);
    elements.set("global-status-badge", badge);

    const progressEl = createMockElement("progress-container", "div");
    const cdProgressEl = createMockElement("cd-progress-card", "div");
    const exportProgressEl = createMockElement("export-progress-panel", "div");
    const tempSourceBtn = createMockElement("editor-source-temp-btn", "button");
    elements.set("progress-container", progressEl);
    elements.set("cd-progress-card", cdProgressEl);
    elements.set("export-progress-panel", exportProgressEl);
    elements.set("editor-source-temp-btn", tempSourceBtn);

    const docListeners = {};
    const winListeners = {};
    let activeNavTab = "tab-search";

    const doc = {
        readyState: "complete",
        hidden: false,
        body: { classList: createMockClassList() },
        getElementById(id) { return elements.get(id) || null; },
        createElement(tag) { return createMockElement("", tag); },
        querySelector(sel) {
            if (sel === "#main-nav-tabs .nav-tab.active") {
                return { getAttribute: (a) => (a === "data-tab" ? activeNavTab : "") };
            }
            return null;
        },
        addEventListener(type, fn) {
            if (!docListeners[type]) docListeners[type] = [];
            docListeners[type].push(fn);
        },
        dispatchEvent(ev) {
            (docListeners[ev.type] || []).forEach((fn) => fn(ev));
        },
    };

    const calls = {
        openedTabs: [],
        switchedTabs: [],
        closedCount: 0,
        toggledCount: 0,
        sasFilters: [],
        partyLockPrompts: [],
        settingsSubtabs: [],
    };

    const sandbox = {
        console,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        document: doc,
        CustomEvent: function CustomEvent(type, init) {
            this.type = type;
            this.detail = init && init.detail;
        },
        I18n: {
            tk(key, vars) {
                const table = currentLang === "en" ? enKeys : frKeys;
                let tpl = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key;
                if (vars && typeof vars === "object") {
                    tpl = String(tpl).replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (
                        Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m
                    ));
                }
                return tpl;
            },
        },
        isPartyLockActive: false,
        isWorkshopDrawerOpen: false,
        lastWorkflowTab: "tab-search",
        editorSourceMode: "collection",
        editorWorkMode: "single",
        PartyLock: {
            requestUnlock(msg) { calls.partyLockPrompts.push(msg); },
        },
        openWorkshopDrawer(tab) {
            calls.openedTabs.push(tab);
            sandbox.isWorkshopDrawerOpen = true;
            doc.body.classList.add("workshop-drawer-open");
            if (tab) {
                activeNavTab = tab;
                sandbox.lastWorkflowTab = tab;
            }
        },
        switchWorkflowTab(tab) {
            calls.switchedTabs.push(tab);
            activeNavTab = tab;
            sandbox.lastWorkflowTab = tab;
        },
        closeWorkshopDrawer() {
            calls.closedCount++;
            sandbox.isWorkshopDrawerOpen = false;
            doc.body.classList.remove("workshop-drawer-open");
        },
        toggleWorkshopDrawer() {
            calls.toggledCount++;
            if (sandbox.isWorkshopDrawerOpen) sandbox.closeWorkshopDrawer();
            else sandbox.openWorkshopDrawer(null);
        },
        setTempSasSourceFilter(mode) {
            calls.sasFilters.push(mode);
        },
        openSettingsModal(subtab) {
            calls.settingsSubtabs.push(subtab);
        },
        addEventListener(type, fn) {
            if (!winListeners[type]) winListeners[type] = [];
            winListeners[type].push(fn);
        },
        dispatchEvent(ev) {
            (winListeners[ev.type] || []).forEach((fn) => fn(ev));
        },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    vm.runInNewContext(fs.readFileSync(HUB_PATH, "utf8"), sandbox, { filename: "atelier_status_hub.js" });

    return {
        hub: sandbox.AtelierStatusHub,
        sandbox,
        clock,
        doc,
        badge,
        label,
        multi,
        progressEl,
        cdProgressEl,
        tempSourceBtn,
        calls,
        setLang(next) {
            currentLang = next;
            sandbox.dispatchEvent({ type: "soundstash-language-changed" });
        },
        setActiveNavTab(t) { activeNavTab = t; },
    };
}

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
}

// 1. Retombee sur Atelier / Workshop + non-regression "Connecte"
test("1. Idle fallback returns to Atelier/Workshop and never Connecte", () => {
    const h = buildHubHarness("fr");
    assert.strictEqual(h.label.textContent, "Atelier");
    assert.strictEqual(h.badge.className, "badge badge-idle");

    h.hub.upsert({
        id: "cd_rip",
        tier: "active",
        severity: "working",
        labelKey: "atelierHub.cdRipPct",
        labelVars: { pct: 26 },
        targetRoute: { tab: "tab-cd-rip" },
    });
    assert.strictEqual(h.label.textContent, "Rip CD 26%");
    assert.strictEqual(h.badge.className, "badge is-status is-working");

    h.hub.remove("cd_rip");
    assert.strictEqual(h.label.textContent, "Atelier");
    assert.notStrictEqual(h.label.textContent, "Connecté");
    assert.strictEqual(h.badge.className, "badge badge-idle");

    h.setLang("en");
    assert.strictEqual(h.label.textContent, "Workshop");
});

// 2. Priorites P0 > P1 > P2 > P3 et masquage de P3 quand P0/P1 actif
test("2. Priority tiers P0..P3 and P3 suppression while P0/P1 active", () => {
    const h = buildHubHarness("fr");
    h.hub.upsert({
        id: "sas_pending",
        tier: "passive",
        severity: "passive",
        labelKey: "atelierHub.sasReady",
        labelVars: { count: 3 },
        targetRoute: { tab: "tab-editor", subMode: "temp" },
    });
    assert.strictEqual(h.label.textContent, "Sas (3)");
    assert.deepStrictEqual(Array.from(h.hub.getState().eligibleIds), ["sas_pending"]);

    // P1 actif -> P3 exclu
    h.hub.upsert({
        id: "download",
        tier: "active",
        severity: "working",
        labelKey: "atelierHub.dlPct",
        labelVars: { pct: 42 },
        targetRoute: { tab: "tab-download" },
    });
    assert.deepStrictEqual(Array.from(h.hub.getState().eligibleIds), ["download"]);
    assert.strictEqual(h.label.textContent, "DL 42%");

    // P2 notice coexiste avec P1 tant qu'il n'y a pas de P0
    h.hub.upsert({
        id: "usb_export",
        tier: "notice",
        severity: "success",
        labelKey: "atelierHub.usbDone",
        targetRoute: { tab: "tab-export" },
        ttlMs: 5000,
    });
    assert.deepStrictEqual(Array.from(h.hub.getState().eligibleIds), ["download", "usb_export"]);

    // P0 critique -> masque P2 et P3, mais coexiste avec P1
    h.hub.upsert({
        id: "ws_offline",
        tier: "critical",
        severity: "danger",
        labelKey: "atelierHub.wsOffline",
    });
    assert.deepStrictEqual(Array.from(h.hub.getState().eligibleIds), ["ws_offline", "download"]);

    // Retrait P0, P1, P2 -> retour sur P3 Sas (3)
    h.hub.remove("ws_offline");
    h.hub.remove("download");
    h.hub.remove("usb_export");
    assert.deepStrictEqual(Array.from(h.hub.getState().eligibleIds), ["sas_pending"]);
    assert.strictEqual(h.label.textContent, "Sas (3)");
});

// 3. Expiration ttlMs, acquittement stickyUntilClick et acknowledgeRoute(tab)
test("3. TTL expiration, stickyUntilClick and acknowledgeRoute(tab)", () => {
    const h = buildHubHarness("fr");
    h.hub.upsert({
        id: "usb_export",
        tier: "notice",
        severity: "success",
        labelKey: "atelierHub.usbDone",
        targetRoute: { tab: "tab-export" },
        ttlMs: 5000,
        stickyUntilClick: true,
    });
    assert.strictEqual(h.label.textContent, "Export USB prêt");

    h.clock.advance(5000);
    assert.strictEqual(h.label.textContent, "Atelier");
    assert.strictEqual(h.hub.getState().displayedEntryId, null);

    // Acquittement via acknowledgeRoute
    h.hub.upsert({
        id: "download",
        tier: "critical",
        severity: "warning",
        labelKey: "atelierHub.dlAntiBot",
        targetRoute: { tab: "tab-download" },
        ttlMs: 15000,
        stickyUntilClick: true,
    });
    assert.strictEqual(h.label.textContent, "Anti-Bot");
    const acked = h.hub.acknowledgeRoute("tab-download");
    assert.strictEqual(acked, 1);
    assert.strictEqual(h.label.textContent, "Atelier");
});

// 4. Rotation 3500 ms, pause survol/focus, document.hidden et verrouillage au clic
test("4. Rotation 3500ms, hover/focus pause, visibility stop, and displayedEntryId lock", () => {
    const h = buildHubHarness("fr");
    h.hub.upsert({
        id: "cd_rip",
        tier: "active",
        severity: "working",
        labelKey: "atelierHub.cdRipPct",
        labelVars: { pct: 26 },
        detailText: "Discovery",
        targetRoute: { tab: "tab-cd-rip", scrollToId: "cd-progress-card" },
    });
    assert.strictEqual(h.hub.getState().rotationRunning, false);
    assert.strictEqual(h.multi.style.display, "none");

    h.hub.upsert({
        id: "download",
        tier: "active",
        severity: "working",
        labelKey: "atelierHub.dlPctQueue",
        labelVars: { pct: 54, queued: 1 },
        detailText: "Violator",
        targetRoute: { tab: "tab-download", scrollToId: "progress-container" },
    });
    h.hub.upsert({
        id: "usb_export",
        tier: "active",
        severity: "working",
        labelKey: "atelierHub.usbPct",
        labelVars: { pct: 80 },
        detailText: "Cle Voiture",
        targetRoute: { tab: "tab-export", scrollToId: "export-progress-panel" },
    });

    assert.strictEqual(h.hub.getState().rotationRunning, true);
    assert.strictEqual(h.multi.textContent, "+2");
    assert.strictEqual(h.label.textContent, "Rip CD 26%");
    assert.ok(h.badge.title.includes("Rip CD 26% — Discovery"));
    assert.ok(h.badge.title.includes("DL 54% (+1) — Violator"));
    assert.ok(h.badge.title.includes("USB 80% — Cle Voiture"));

    // 1er tick -> DL 54% (+1)
    h.clock.advance(3500);
    assert.strictEqual(h.label.textContent, "DL 54% (+1)");
    assert.strictEqual(h.hub.getState().displayedEntryId, "download");

    // Pause au survol : ne tourne plus meme apres 10s
    h.badge.dispatchEvent({ type: "mouseenter" });
    assert.strictEqual(h.hub.getState().rotationRunning, false);
    h.clock.advance(10000);
    assert.strictEqual(h.hub.getState().displayedEntryId, "download");

    // Clic pendant le survol -> ouvre tab-download (verrouille sur _displayedEntryId)
    const clickRes = h.hub.handleClick();
    assert.strictEqual(clickRes.action, "open_tab");
    assert.strictEqual(clickRes.tab, "tab-download");
    assert.strictEqual(h.progressEl.scrolled, true);

    // Fin de survol -> reprise apres 1800 ms, puis tick 3500 ms -> USB 80%
    h.badge.dispatchEvent({ type: "mouseleave" });
    assert.strictEqual(h.hub.getState().rotationRunning, false);
    h.clock.advance(1800);
    assert.strictEqual(h.hub.getState().rotationRunning, true);
    h.clock.advance(3500);
    assert.strictEqual(h.label.textContent, "USB 80%");

    // document.hidden === true -> arret strict du timer
    h.doc.hidden = true;
    h.doc.dispatchEvent({ type: "visibilitychange" });
    assert.strictEqual(h.hub.getState().rotationRunning, false);
    h.doc.hidden = false;
    h.doc.dispatchEvent({ type: "visibilitychange" });
    assert.strictEqual(h.hub.getState().rotationRunning, true);

    // Retrait jusqu'a 1 seul statut -> arret strict du timer
    h.hub.remove("download");
    h.hub.remove("usb_export");
    assert.strictEqual(h.hub.getState().rotationRunning, false);
});

// 5. Routage au clic (repos, ferme, ouvert autre onglet, ouvert meme onglet, PartyLock, custom action)
test("5. Deep click routing and PartyLock guard", () => {
    const h = buildHubHarness("fr");

    // Repos -> toggle
    let res = h.hub.handleClick();
    assert.strictEqual(res.action, "toggle_idle");
    assert.strictEqual(h.calls.toggledCount, 1);
    assert.strictEqual(h.sandbox.isWorkshopDrawerOpen, true);

    // Statut CD Rip actif alors que tiroir ouvert sur tab-search -> bascule sur tab-cd-rip sans fermer
    h.hub.upsert({
        id: "cd_rip",
        tier: "active",
        severity: "working",
        labelKey: "atelierHub.cdRipPct",
        labelVars: { pct: 60 },
        targetRoute: { tab: "tab-cd-rip", scrollToId: "cd-progress-card" },
    });
    res = h.hub.handleClick();
    assert.strictEqual(res.action, "switch_tab");
    assert.strictEqual(res.tab, "tab-cd-rip");
    assert.strictEqual(h.calls.switchedTabs[0], "tab-cd-rip");
    assert.strictEqual(h.sandbox.isWorkshopDrawerOpen, true);

    // Re-clic alors qu'on est DEJA sur tab-cd-rip -> replie le tiroir
    res = h.hub.handleClick();
    assert.strictEqual(res.action, "close_same_tab");
    assert.strictEqual(h.sandbox.isWorkshopDrawerOpen, false);

    // Tiroir ferme avec notice CD termine -> ouvre tab-editor + subMode temp_cd + acquitte
    h.hub.remove("cd_rip");
    h.hub.upsert({
        id: "cd_rip",
        tier: "notice",
        severity: "success",
        labelKey: "atelierHub.cdRipDone",
        targetRoute: { tab: "tab-editor", subMode: "temp_cd" },
        ttlMs: 5000,
        stickyUntilClick: true,
    });
    res = h.hub.handleClick();
    assert.strictEqual(res.action, "open_tab");
    assert.strictEqual(res.tab, "tab-editor");
    assert.strictEqual(h.tempSourceBtn.clicked, true);
    assert.strictEqual(h.calls.sasFilters[0], "cd");
    assert.strictEqual(h.hub.getState().displayedEntryId, null);

    // Action custom (ex. cookies_expired -> openSettingsModal("subtab-downloads"))
    h.hub.upsert({
        id: "download",
        tier: "critical",
        severity: "warning",
        labelKey: "atelierHub.dlCookiesExpired",
        targetRoute: { action: () => h.sandbox.openSettingsModal("subtab-downloads") },
        stickyUntilClick: true,
    });
    res = h.hub.handleClick();
    assert.strictEqual(res.action, "custom");
    assert.strictEqual(h.calls.settingsSubtabs[0], "subtab-downloads");

    // PartyLock actif -> demande deverrouillage sans ouvrir l'Atelier
    h.sandbox.isPartyLockActive = true;
    res = h.hub.handleClick();
    assert.strictEqual(res.action, "party_lock");
    assert.strictEqual(h.calls.partyLockPrompts.length, 1);
});

// 6. Integration WebSocket : ws_offline anti-rebond 2500ms + disparition a ws.onopen + non-regression Connecte
test("6. WebSocket offline debounce (2500ms) and clean removal on reconnect", () => {
    const h = buildHubHarness("fr");
    const wsInstances = [];
    function MockWebSocket(url) {
        this.url = url;
        this.readyState = 0; // CONNECTING
        wsInstances.push(this);
    }
    MockWebSocket.OPEN = 1;
    MockWebSocket.CONNECTING = 0;

    h.sandbox.WebSocket = MockWebSocket;
    h.sandbox.location = { protocol: "http:", host: "127.0.0.1:8765" };
    h.sandbox.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ queue: [], current: null, is_downloading: false }) });

    vm.runInNewContext(fs.readFileSync(WS_PATH, "utf8"), h.sandbox, { filename: "websocket.js" });
    h.sandbox.setupWebSocket();
    const sock = wsInstances[0];
    assert.ok(sock);

    // Fermeture WS -> ne doit PAS afficher Hors ligne avant 2500 ms
    sock.readyState = 3;
    sock.onclose();
    h.clock.advance(2000);
    assert.strictEqual(h.hub.getState().displayedEntryId, null);

    // Apres 2500 ms -> ws_offline P0 affiche
    h.clock.advance(600);
    assert.strictEqual(h.hub.getState().displayedEntryId, "ws_offline");
    assert.strictEqual(h.label.textContent, "Hors ligne");

    // Reconnexion ws.onopen -> retrait immediat de ws_offline -> retour Atelier
    const latestSock = wsInstances[wsInstances.length - 1];
    latestSock.readyState = 1;
    latestSock.onopen();
    assert.strictEqual(h.hub.getState().displayedEntryId, null);
    assert.strictEqual(h.label.textContent, "Atelier");

    // Reception cd_rip_status completed dans websocket.js ne doit JAMAIS ecrire "Connecte"
    h.sandbox.handleWsEvent({ type: "cd_rip_status", state: "completed", overall_percent: 100 });
    assert.strictEqual(h.label.textContent, "Atelier");
    assert.notStrictEqual(h.label.textContent, "Connecté");
});

// 7. Parite stricte des cles atelierHub.* et placeholders entre fr.json et en.json
test("7. Strict i18n parity for atelierHub.* keys and placeholders (FR/EN)", () => {
    const fr = JSON.parse(fs.readFileSync(FR_PATH, "utf8")).keys || {};
    const en = JSON.parse(fs.readFileSync(EN_PATH, "utf8")).keys || {};
    const frKeys = Object.keys(fr).filter((k) => k.startsWith("atelierHub.")).sort();
    const enKeys = Object.keys(en).filter((k) => k.startsWith("atelierHub.")).sort();

    assert.ok(frKeys.length >= 25, `Expected >= 25 atelierHub keys, got ${frKeys.length}`);
    assert.deepStrictEqual(frKeys, enKeys, "Mismatch between FR and EN atelierHub keys");

    const phRe = /\{([A-Za-z0-9_]+)\}/g;
    const extractPh = (str) => Array.from(String(str).matchAll(phRe), (m) => m[1]).sort();
    for (const k of frKeys) {
        assert.ok(String(fr[k]).trim().length > 0, `Empty FR value for ${k}`);
        assert.ok(String(en[k]).trim().length > 0, `Empty EN value for ${k}`);
        assert.deepStrictEqual(
            extractPh(fr[k]),
            extractPh(en[k]),
            `Placeholder mismatch for ${k}: FR=${fr[k]} vs EN=${en[k]}`
        );
    }
});

console.log(`\nALL ${passed} TESTS PASSED.`);
