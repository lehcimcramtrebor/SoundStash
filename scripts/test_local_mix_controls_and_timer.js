// =========================================================
// SoundStash - Test unitaire (Node) : Cohérence Mix local + Timer VBR
// Aucun accès aux dossiers médias réels.
// =========================================================

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

function makeClassList() {
    const set = new Set();
    return {
        add: (...cls) => cls.forEach((c) => set.add(c)),
        remove: (...cls) => cls.forEach((c) => set.delete(c)),
        contains: (c) => set.has(c),
        toggle: (c, force) => {
            if (force === undefined) {
                if (set.has(c)) { set.delete(c); return false; }
                set.add(c); return true;
            }
            if (force) set.add(c); else set.delete(c);
            return Boolean(force);
        },
    };
}

function makeEl(id, extra = {}) {
    const listeners = {};
    const attrs = {};
    return Object.assign({
        id,
        disabled: false,
        title: "",
        textContent: "",
        innerHTML: "",
        value: "0",
        min: "0",
        max: "100",
        step: "0.1",
        style: {},
        dataset: {},
        classList: makeClassList(),
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
        addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
        dispatchEvent(evName, evObj = { stopPropagation() {} }) {
            (listeners[evName] || []).forEach((fn) => fn(evObj));
        },
        _listeners: listeners,
    }, extra);
}

function runTest() {
    const elements = new Map();
    [
        "player-btn-shuffle", "mini-player-shuffle-btn", "ambient-shuffle-btn",
        "player-btn-repeat", "mini-player-repeat-btn", "ambient-repeat-btn",
        "mini-player-mix-btn", "mini-player-mix-dot", "player-btn-local-mix",
        "ambient-mix-btn", "ambient-mix-dot", "ambient-add-playlist-btn",
        "queue-clear-btn", "bar-queue-badge", "main-queue-badge", "queue-drawer-total-count",
        "mini-player-time-current", "player-time-current", "ambient-time-current",
        "mini-player-time-total", "player-time-total", "ambient-time-total",
        "mini-player-seek-bar", "player-seek-slider", "ambient-seek-bar",
        "mini-player-thumb"
    ].forEach((id) => elements.set(id, makeEl(id)));

    const storage = new Map();
    const audioListeners = {};
    const fakeAudio = {
        src: "/api/audio/stream-local?path=demo.mp3",
        paused: false,
        currentTime: 0,
        duration: 190,
        volume: 0.8,
        muted: false,
        dataset: {},
        addEventListener(ev, fn) { (audioListeners[ev] = audioListeners[ev] || []).push(fn); },
        trigger(ev) { (audioListeners[ev] || []).forEach((fn) => fn()); },
    };

    const frKeys = JSON.parse(fs.readFileSync(path.join(ROOT, "frontend/locales/fr.json"), "utf8")).keys;
    let pushedMiniState = null;

    const sandbox = {
        console,
        Math,
        Number,
        Date,
        Set,
        Map,
        Array,
        Object,
        Boolean,
        String,
        JSON,
        parseInt,
        parseFloat,
        isNaN,
        encodeURIComponent,
        setTimeout: (fn) => { return 1; },
        clearTimeout: () => {},
        fetch: async () => ({ ok: true, json: async () => ({ tracks: [] }) }),
        showToast: () => {},
        escapeHtml: (s) => String(s || ""),
        localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k),
        },
        document: {
            getElementById: (id) => elements.get(id) || null,
            querySelectorAll: () => [],
            documentElement: { getAttribute: () => "dark" },
        },
        window: null,
    };
    sandbox.window = sandbox;
    sandbox.addEventListener = () => {};
    sandbox.I18n = { currentLang: "fr", tk: (k) => frKeys[k] || k };
    sandbox.electronAPI = { updatePlaybackState: (s) => { pushedMiniState = s; } };

    // 1. Charger player_local_mix.js et mini_player_bridge.js
    const localMixCode = fs.readFileSync(path.join(ROOT, "frontend/js/player/player_local_mix.js"), "utf8");
    const bridgeCode = fs.readFileSync(path.join(ROOT, "frontend/js/player/mini_player_bridge.js"), "utf8");
    vm.runInNewContext(localMixCode, sandbox, { filename: "player_local_mix.js" });
    vm.runInNewContext(bridgeCode, sandbox, { filename: "mini_player_bridge.js" });

    // Extraire les méthodes clés d'AudioPlayer et player_session_and_queue.js sans lancer tout le DOM
    const audioPlayerSrc = fs.readFileSync(path.join(ROOT, "frontend/js/player/audio_player.js"), "utf8");
    const queueSrc = fs.readFileSync(path.join(ROOT, "frontend/js/player/player_session_and_queue.js"), "utf8");

    // Vérifier présence du listener durationchange dans audio_player.js
    assert.ok(
        audioPlayerSrc.includes('a.addEventListener("durationchange"'),
        "audio_player.js doit écouter durationchange"
    );

    // Extraire les méthodes d'AudioPlayer testées (isLocked, shuffle, repeat, progress, duration, formatTime)
    function extractMethod(src, sig) {
        const needle = sig + " {";
        const idx = src.indexOf(needle);
        assert.ok(idx !== -1, `Méthode introuvable: ${needle}`);
        let depth = 0;
        let started = false;
        let end = idx;
        for (let i = idx; i < src.length; i++) {
            if (src[i] === "{") { depth++; started = true; }
            else if (src[i] === "}") { depth--; if (started && depth === 0) { end = i + 1; break; } }
        }
        return src.slice(idx, end);
    }

    const apStubSrc = `
        window.AudioPlayer = {
            audio: fakeAudio,
            isPlaying: true,
            isRadioPlaying: false,
            isShuffle: true,
            repeatMode: "all",
            endOfAlbumBehavior: "stop",
            isSeeking: false,
            _pendingResumeSeekTime: 0,
            _pendingResumeDuration: 0,
            _lastDisplayedDuration: 0,
            _hasPlayedInCurrentRun: false,
            currentTrack: { title: "Demo", artist: "Artist", filepath: "demo.mp3", type: "audio" },
            userQueue: [{ title: "Queued 1", filepath: "q1.mp3", autoMix: false }],
            getEffectiveCurrentTrack() { return this.currentTrack; },
            savePlaybackSession() {},
            renderQueueDrawer() {},
            ${extractMethod(audioPlayerSrc, "_isLocalMixControlsLocked()")},
            ${extractMethod(audioPlayerSrc, "updateShuffleUI()")},
            ${extractMethod(audioPlayerSrc, "async toggleShuffle()")},
            ${extractMethod(audioPlayerSrc, "async cycleRepeat()")},
            ${extractMethod(audioPlayerSrc, "updateRepeatUI()")},
            ${extractMethod(audioPlayerSrc, "updateProgressUI()")},
            ${extractMethod(audioPlayerSrc, "updateDurationUI()")},
            ${extractMethod(audioPlayerSrc, "formatTime(sec)")},
            ${extractMethod(queueSrc, "clearQueue()")},
            ${extractMethod(queueSrc, "updateQueueBadges()")}
        };
    `;
    sandbox.fakeAudio = fakeAudio;
    vm.runInNewContext(apStubSrc, sandbox, { filename: "ap_stub.js" });

    const ap = sandbox.AudioPlayer;
    const mix = sandbox.LocalMixManager;
    const bridge = sandbox.MiniPlayerBridge;

    // --- TEST 1 : Mix actif -> Shuffle coupé, toggleShuffle bloqué, boutons désactivés ---
    ap.isShuffle = true;
    ap.repeatMode = "all";
    mix.setEnabled(true, { silent: true, bypassPartyLock: true });

    assert.strictEqual(ap.isShuffle, false, "Shuffle doit être désactivé au démarrage du Mix");
    ap.toggleShuffle();
    assert.strictEqual(ap.isShuffle, false, "toggleShuffle doit être bloqué pendant le Mix");
    ["player-btn-shuffle", "mini-player-shuffle-btn", "ambient-shuffle-btn"].forEach((id) => {
        const el = elements.get(id);
        assert.strictEqual(el.disabled, true, `${id} doit être disabled`);
        assert.strictEqual(el.classList.contains("is-disabled-by-mix"), true, `${id} doit avoir is-disabled-by-mix`);
    });

    // --- TEST 2 : Mix actif -> Repeat All ramené à none, cycleRepeat alterne none <-> one, Repeat 1 toléré ---
    assert.strictEqual(ap.repeatMode, "none", "Repeat All doit être ramené à none au démarrage du Mix");
    ap.cycleRepeat();
    assert.strictEqual(ap.repeatMode, "one", "cycleRepeat doit passer de none à one en Mix");
    assert.strictEqual(mix.getSuspensionReason(), null, "Repeat 1 ne doit pas suspendre le Mix local");
    ap.cycleRepeat();
    assert.strictEqual(ap.repeatMode, "none", "cycleRepeat doit revenir à none (jamais all) en Mix");
    ap.cycleRepeat();
    assert.strictEqual(ap.repeatMode, "one", "cycleRepeat reste borné à none <-> one");

    // --- TEST 3 : Mix actif -> clearQueue bloqué & bouton désactivé ; coupure Mix -> tout débloqué ---
    ap.clearQueue();
    assert.strictEqual(ap.userQueue.length, 1, "clearQueue doit être bloqué tant que le Mix est actif");
    assert.strictEqual(elements.get("queue-clear-btn").disabled, true, "queue-clear-btn doit être disabled en Mix");

    mix.setEnabled(false, { silent: true, bypassPartyLock: true });
    assert.strictEqual(elements.get("mini-player-shuffle-btn").disabled, false, "Shuffle réactivé après coupure Mix");
    assert.strictEqual(elements.get("ambient-shuffle-btn").disabled, false, "Shuffle Ambiance réactivé");
    assert.strictEqual(elements.get("queue-clear-btn").disabled, false, "queue-clear-btn réactivé après coupure Mix");
    ap.repeatMode = "none";
    ap.cycleRepeat();
    assert.strictEqual(ap.repeatMode, "all", "Hors Mix, cycleRepeat reprend le cycle 3 états (all)");
    ap.clearQueue();
    assert.strictEqual(ap.userQueue.length, 0, "Hors Mix, clearQueue vide la file");

    // --- TEST 4 : Mode Ambiance -> présence boutons Mix local & Ajout playlist + sync ---
    const ambientHtml = fs.readFileSync(path.join(ROOT, "frontend/partials/system_and_ambient_overlays.html"), "utf8");
    const ambientJs = fs.readFileSync(path.join(ROOT, "frontend/js/ambient/ambient_manager.js"), "utf8");
    assert.ok(ambientHtml.includes('id="ambient-mix-btn"'), "Bouton ambient-mix-btn présent dans le HTML");
    assert.ok(ambientHtml.includes('id="ambient-mix-dot"'), "Pastille ambient-mix-dot présente dans le HTML");
    assert.ok(ambientHtml.includes('id="ambient-add-playlist-btn"'), "Bouton ambient-add-playlist-btn présent dans le HTML");
    assert.ok(ambientJs.includes("ambient-add-playlist-btn"), "ambient-add-playlist-btn câblé dans ambient_manager.js");
    assert.ok(ambientJs.includes("window.LocalMixManager.syncUI"), "syncState resynchronise LocalMixManager");

    mix.setEnabled(true, { silent: true, bypassPartyLock: true });
    assert.strictEqual(elements.get("ambient-mix-btn").classList.contains("active"), true, "ambient-mix-btn actif quand Mix actif");
    assert.strictEqual(elements.get("ambient-mix-dot").style.display, "block", "ambient-mix-dot visible quand Mix actif");

    // --- TEST 5 : Timer VBR -> clamp cur <= dur + mise à jour total sur durationchange ---
    fakeAudio.duration = 190; // 3:10
    fakeAudio.currentTime = 197; // 3:17 (> duration)
    ap.updateDurationUI();
    ap.updateProgressUI();
    assert.strictEqual(elements.get("mini-player-time-current").textContent, "3:10", "Compteur gauche clampé à 3:10 (pas 3:17)");
    assert.strictEqual(elements.get("ambient-time-current").textContent, "3:10", "Compteur Ambiance clampé à 3:10");
    assert.strictEqual(elements.get("mini-player-time-total").textContent, "3:10", "Durée totale initiale 3:10");

    // MiniPlayerBridge clamp + localMixActive
    const snap = bridge.buildStateSnapshot();
    assert.strictEqual(snap.currentTime, 190, "MiniPlayerBridge clamp currentTime <= duration");
    assert.strictEqual(snap.localMixActive, true, "MiniPlayerBridge expose localMixActive");
    bridge.pushState(true);
    assert.strictEqual(pushedMiniState.localMixActive, true, "MiniPlayerBridge pousse localMixActive");

    // Simulation d'un durationchange VBR (durée réelle révélée = 205s -> 3:25)
    fakeAudio.duration = 205;
    ap.updateDurationUI();
    ap.updateProgressUI();
    assert.strictEqual(elements.get("mini-player-time-total").textContent, "3:25", "Durée totale mise à jour après durationchange");
    assert.strictEqual(elements.get("mini-player-time-current").textContent, "3:17", "Compteur gauche affiche désormais 3:17 <= 3:25");

    console.log("ALL_5_CHECKS_PASSED");
}

runTest();
