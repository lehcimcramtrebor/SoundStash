/**
 * Targeted Node assertions for CD Ripper Recovery Modal (frontend/js/workshop/cd_ripper_ui.js).
 * Tests timeout/HTTP error unlock, eject status sync, and stop_and_delete confirmation flow.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createMockElement(id, tagName = "div") {
    const listeners = {};
    const el = {
        id,
        tagName: tagName.toUpperCase(),
        style: { display: "" },
        textContent: "",
        innerHTML: "",
        value: "",
        checked: false,
        disabled: false,
        className: "",
        dataset: {},
        focused: false,
        classList: {
            _set: new Set(),
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            toggle(c, force) {
                if (force === undefined) {
                    if (this._set.has(c)) this._set.delete(c);
                    else this._set.add(c);
                } else if (force) {
                    this._set.add(c);
                } else {
                    this._set.delete(c);
                }
            },
            contains(c) { return this._set.has(c); },
        },
        _children: [],
        addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
        },
        removeEventListener(type, fn) {
            if (!listeners[type]) return;
            listeners[type] = listeners[type].filter((f) => f !== fn);
        },
        dispatchEvent(ev) {
            const list = listeners[ev.type] || [];
            list.forEach((fn) => fn(ev));
        },
        click() {
            if (this.disabled) return;
            this.dispatchEvent({ type: "click", target: this });
        },
        focus() {
            this.focused = true;
        },
        setAttribute() {},
        getAttribute() { return ""; },
        removeAttribute() {},
        querySelector(sel) {
            if (sel === ".cd-recovery-modal-card") return el._card || null;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === "button") return el._buttons || [];
            return [];
        },
    };
    return el;
}

function buildHarness(fetchImpl) {
    const elements = new Map();
    const reg = (id, tag = "div") => {
        const el = createMockElement(id, tag);
        elements.set(id, el);
        return el;
    };

    const modal = reg("cd-error-recovery-modal");
    modal._card = createMockElement("", "div");
    reg("cd-recovery-title", "h3");
    reg("cd-recovery-mode-badge", "span");
    reg("cd-recovery-step-choose");
    reg("cd-recovery-step-reinsert");
    reg("cd-recovery-message", "p");
    reg("cd-recovery-attempts-note", "p");
    reg("cd-rec-stat-pct", "strong");
    reg("cd-rec-stat-unr", "strong");
    reg("cd-rec-stat-corr", "strong");
    reg("cd-recovery-choose-error", "div");
    reg("cd-recovery-choose-loading", "p");
    reg("cd-recovery-reinsert-guide", "p");
    reg("cd-recovery-reinsert-error", "div");
    reg("cd-recovery-loading-note", "p");

    const step1Buttons = [
        reg("cd-rec-btn-retry-paranoid", "button"),
        reg("cd-rec-btn-retry-track", "button"),
        reg("cd-rec-btn-eject-clean", "button"),
        reg("cd-rec-btn-force-mask", "button"),
        reg("cd-rec-btn-skip-track", "button"),
        reg("cd-rec-btn-abort-keep", "button"),
        reg("cd-rec-btn-stop-delete", "button"),
    ];
    const step2Buttons = [
        reg("cd-rec-btn-resume-std", "button"),
        reg("cd-rec-btn-resume-paranoid", "button"),
        reg("cd-rec-btn-reinsert-skip", "button"),
        reg("cd-rec-btn-reinsert-abort", "button"),
        reg("cd-rec-btn-reinsert-stop-delete", "button"),
    ];
    modal._buttons = [...step1Buttons, ...step2Buttons];

    reg("cd-stop-delete-confirm-modal");
    reg("cd-stop-delete-title", "h3");
    reg("cd-stop-delete-message", "p");
    reg("cd-stop-delete-cancel", "button");
    reg("cd-stop-delete-confirm", "button");

    reg("cd-state-banner");
    reg("cd-progress-card");
    reg("cd-result-card");
    reg("cd-field-album", "input");

    const winListeners = {};
    let loadLibraryCalls = 0;

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        Date,
        fetch: fetchImpl,
        localStorage: {
            getItem() { return null; },
            setItem() {},
        },
        document: {
            readyState: "complete",
            hidden: false,
            body: createMockElement("body", "body"),
            getElementById(id) { return elements.get(id) || null; },
            querySelector() { return null; },
            addEventListener() {},
            createElement(tag) { return createMockElement("", tag); },
        },
        window: {
            isPartyLockActive: false,
            loadLibrary() { loadLibraryCalls += 1; },
            addEventListener(type, fn) {
                if (!winListeners[type]) winListeners[type] = [];
                winListeners[type].push(fn);
            },
            removeEventListener(type, fn) {
                if (!winListeners[type]) return;
                winListeners[type] = winListeners[type].filter((f) => f !== fn);
            },
            dispatchKeydown(key) {
                const ev = { key, preventDefault() {}, stopPropagation() {} };
                (winListeners.keydown || []).slice().forEach((fn) => fn(ev));
            },
        },
    };
    sandbox.globalThis = sandbox;
    const code = fs.readFileSync(
        path.join(__dirname, "..", "frontend", "js", "workshop", "cd_ripper_ui.js"),
        "utf8"
    );
    vm.runInNewContext(code, sandbox, { filename: "cd_ripper_ui.js" });

    return {
        ui: sandbox.window.CdRipperUI,
        el: (id) => elements.get(id),
        step1Buttons,
        win: sandbox.window,
        getLoadLibraryCalls: () => loadLibraryCalls,
    };
}

function makePausedJob(overrides = {}) {
    return {
        state: "paused_on_error",
        drive_letter: "H:",
        album: "Album Test Rayé",
        completed_tracks_count: 5,
        decision_in_progress: false,
        decision_seq: 1,
        overall_percent: 35,
        current_track: 6,
        total_tracks: 15,
        error_prompt: {
            prompt_id: "p001",
            step: "choose_action",
            track_number: 6,
            track_title: "Piste 06",
            track_percent: 20,
            reason: "scratched_sectors",
            message: "Secteurs illisibles détectés.",
            reinsert_error: null,
            decision_error: null,
            eject_status: null,
            current_mode: "standard",
            current_speed: 0,
            track_unreadable_sectors: 5,
            track_repaired_sectors: 0,
            completed_tracks_count: 5,
            available_actions: [
                "retry_paranoid",
                "eject_for_clean",
                "force_mask",
                "skip_track",
                "abort_keep_done",
                "stop_and_delete",
            ],
            attempted_actions: [],
            unrecoverable: false,
        },
        ...overrides,
    };
}

async function runTests() {
    // 1. HTTP error + AbortError timeout -> clears loading message, shows error, re-enables all 6 buttons
    {
        let mode = "http_500";
        const h = buildHarness(async (url) => {
            if (url === "/api/cd/rip/status") {
                return { ok: true, json: async () => ({ active: false }) };
            }
            if (mode === "http_500") {
                return { ok: false, status: 500, json: async () => ({ detail: "Erreur lecteur H:" }) };
            }
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            throw err;
        });

        h.ui.handleWsStatus(makePausedJob());
        await h.ui.submitRecoveryDecision("eject_for_clean", false);

        assert.strictEqual(h.el("cd-recovery-choose-loading").textContent, "");
        assert.strictEqual(h.el("cd-recovery-choose-loading").style.display, "none");
        assert.strictEqual(h.el("cd-recovery-choose-error").style.display, "block");
        assert.ok(h.el("cd-recovery-choose-error").textContent.includes("Erreur lecteur H:"));
        for (const btn of h.step1Buttons) {
            assert.strictEqual(btn.disabled, false, `Button ${btn.id} should be re-enabled after HTTP 500`);
        }

        // Timeout AbortError
        mode = "abort";
        await h.ui.submitRecoveryDecision("skip_track", false);
        assert.strictEqual(h.el("cd-recovery-choose-loading").textContent, "");
        assert.strictEqual(h.el("cd-recovery-choose-error").style.display, "block");
        assert.ok(h.el("cd-recovery-choose-error").textContent.includes("12 s"));
        for (const btn of h.step1Buttons) {
            assert.strictEqual(btn.disabled, false, `Button ${btn.id} should be re-enabled after timeout`);
        }
    }

    // 2. Eject success while still in pause (waiting_for_disc) -> clears loading, shows reinsert guide
    {
        const h = buildHarness(async () => ({ ok: true, json: async () => ({ active: false }) }));
        h.ui.handleWsStatus(makePausedJob());
        h.ui.handleWsStatus(
            makePausedJob({
                state: "waiting_for_disc",
                decision_in_progress: false,
                decision_seq: 2,
                error_prompt: {
                    ...makePausedJob().error_prompt,
                    prompt_id: "p002",
                    step: "awaiting_reinsert",
                    eject_status: "ejected",
                    decision_error: null,
                    reinsert_error: null,
                    available_actions: ["resume_after_clean", "skip_track", "abort_keep_done", "stop_and_delete"],
                },
            })
        );
        assert.strictEqual(h.el("cd-recovery-step-reinsert").style.display, "block");
        assert.strictEqual(h.el("cd-recovery-loading-note").style.display, "none");
        assert.ok(h.el("cd-recovery-reinsert-guide").textContent.includes("CD éjecté"));
        assert.strictEqual(h.el("cd-rec-btn-reinsert-stop-delete").disabled, false);
    }

    // 3. Click "Arrêter et supprimer l'album" -> confirmation modal without API call; Annuler & Escape do nothing;
    //    Confirm calls stop_and_delete and handles both full success and partial failure honestly.
    {
        const fetchCalls = [];
        const h = buildHarness(async (url, opts) => {
            if (url === "/api/cd/rip/status") {
                return { ok: true, json: async () => ({ active: false }) };
            }
            fetchCalls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
            return { ok: true, json: async () => ({ success: true }) };
        });

        h.ui.handleWsStatus(makePausedJob());

        // Click 6th button -> opens confirmation, 0 API calls
        h.el("cd-rec-btn-stop-delete").click();
        assert.strictEqual(h.el("cd-stop-delete-confirm-modal").style.display, "flex");
        assert.strictEqual(h.el("cd-stop-delete-cancel").focused, true);
        assert.ok(h.el("cd-stop-delete-message").textContent.includes("Album Test Rayé"));
        assert.ok(h.el("cd-stop-delete-message").textContent.includes("5 pistes"));
        assert.strictEqual(fetchCalls.length, 0);

        // Cancel via Annuler -> closes only confirmation, 0 API calls
        h.el("cd-stop-delete-cancel").click();
        assert.strictEqual(h.el("cd-stop-delete-confirm-modal").style.display, "none");
        assert.strictEqual(h.el("cd-error-recovery-modal").style.display, "flex");
        assert.strictEqual(fetchCalls.length, 0);

        // Re-open and cancel via Escape -> 0 API calls
        h.el("cd-rec-btn-stop-delete").click();
        assert.strictEqual(h.el("cd-stop-delete-confirm-modal").style.display, "flex");
        h.win.dispatchKeydown("Escape");
        assert.strictEqual(h.el("cd-stop-delete-confirm-modal").style.display, "none");
        assert.strictEqual(fetchCalls.length, 0);

        // Re-open and confirm -> sends stop_and_delete
        h.el("cd-rec-btn-stop-delete").click();
        h.el("cd-stop-delete-confirm").click();
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(h.el("cd-stop-delete-confirm-modal").style.display, "none");
        assert.strictEqual(fetchCalls.length, 1);
        assert.strictEqual(fetchCalls[0].url, "/api/cd-rip/decision");
        assert.strictEqual(fetchCalls[0].body.action, "stop_and_delete");

        // Backend confirms full deletion success
        h.ui.handleWsStatus({
            state: "cancelled",
            drive_letter: "H:",
            output_album_dir: null,
            delete_result: { deleted: true, remaining_files: [], remaining_count: 0, error: null },
        });
        assert.strictEqual(h.el("cd-error-recovery-modal").style.display, "none");
        assert.ok(h.el("cd-state-banner").textContent.includes("dossier temporaire supprimé"));
        assert.strictEqual(h.getLoadLibraryCalls(), 1);

        // Backend reports partial deletion failure (locked file) -> honest error, no false success
        h.ui.handleWsStatus({
            state: "cancelled",
            drive_letter: "H:",
            output_album_dir: null,
            delete_result: {
                deleted: false,
                remaining_files: ["01 Locked.wav"],
                remaining_count: 1,
                error: "Suppression incomplète du dossier temporaire (1 fichier(s) encore verrouillé(s))",
            },
        });
        assert.ok(h.el("cd-state-banner").className.includes("cd-banner-error"));
        assert.ok(h.el("cd-state-banner").textContent.includes("verrouillé"));
    }

    console.log("ALL_FRONTEND_CD_RECOVERY_ASSERTIONS_PASSED");
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
