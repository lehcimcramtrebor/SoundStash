/**
 * Targeted Node assertions for CD Rip Report identity & RAM Session History UI
 * (frontend/js/workshop/cd_ripper_ui.js).
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createMockElement(id, tagName = "div") {
    const listeners = {};
    const attrs = {};
    let _innerHTML = "";
    const el = {
        id,
        tagName: tagName.toUpperCase(),
        style: { display: "" },
        textContent: "",
        title: "",
        value: "",
        checked: false,
        disabled: false,
        className: "",
        dataset: {},
        _renderedButtons: [],
        get innerHTML() {
            return _innerHTML;
        },
        set innerHTML(val) {
            _innerHTML = String(val || "");
            if (id === "cd-session-history-list") {
                const buttons = [];
                const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
                let m;
                while ((m = re.exec(_innerHTML)) !== null) {
                    const attrStr = m[1];
                    const inner = m[2];
                    const ripIdMatch = attrStr.match(/data-rip-id="([^"]*)"/);
                    const clsMatch = attrStr.match(/class="([^"]*)"/);
                    const curMatch = attrStr.match(/aria-current="([^"]*)"/);
                    const btn = createMockElement("", "button");
                    btn.className = clsMatch ? clsMatch[1] : "";
                    btn._attrs["data-rip-id"] = ripIdMatch ? ripIdMatch[1] : "";
                    btn._attrs["aria-current"] = curMatch ? curMatch[1] : "";
                    btn.innerHTML = inner;
                    buttons.push(btn);
                }
                el._renderedButtons = buttons;
            }
        },
        _attrs: attrs,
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
        addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
        },
        removeEventListener(type, fn) {
            if (!listeners[type]) return;
            listeners[type] = listeners[type].filter((f) => f !== fn);
        },
        dispatchEvent(ev) {
            (listeners[ev.type] || []).forEach((fn) => fn(ev));
        },
        click() {
            if (this.disabled) return;
            this.dispatchEvent({ type: "click", target: this });
        },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] !== undefined ? attrs[k] : ""; },
        removeAttribute(k) { delete attrs[k]; },
        querySelector() { return null; },
        querySelectorAll(sel) {
            if (sel === ".cd-session-history-item") return el._renderedButtons;
            return [];
        },
    };
    return el;
}

function buildHarness() {
    const elements = new Map();
    const reg = (id, tag = "div") => {
        const el = createMockElement(id, tag);
        elements.set(id, el);
        return el;
    };

    reg("cd-state-banner");
    reg("cd-progress-card");
    reg("cd-result-card");
    reg("cd-result-badge", "span");
    reg("cd-result-older-badge", "span");
    reg("cd-result-identity", "div");
    reg("cd-result-disc-label", "span");
    reg("cd-result-disc-num", "span");
    reg("cd-result-context", "div");
    reg("cd-result-summary", "p");
    reg("cd-result-quality-banner", "div");
    reg("cd-result-quality-pill", "span");
    reg("cd-result-quality-msg", "span");
    reg("cd-result-breakdown", "ul");
    reg("cd-open-in-sas-btn", "button");
    reg("cd-session-history", "div");
    reg("cd-session-history-title", "span");
    reg("cd-session-history-clear-btn", "button");
    reg("cd-session-history-list", "div");

    const fetchCalls = [];
    const localStorageWrites = [];

    const fetchImpl = async (url, opts) => {
        fetchCalls.push({ url, opts: opts || {} });
        if (url === "/api/cd-rip/session-history/clear") {
            return { ok: true, status: 200, async json() { return { success: true, cleared: 2, count: 0 }; } };
        }
        return { ok: true, status: 200, async json() { return { active: false, jobs: [], session_history: [] }; } };
    };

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
            setItem(k, v) { localStorageWrites.push({ k, v }); },
        },
        document: {
            readyState: "complete",
            hidden: false,
            body: createMockElement("body", "body"),
            getElementById(id) { return elements.get(id) || null; },
            querySelector() { return null; },
            createElement(tag) { return createMockElement("", tag); },
            addEventListener() {},
        },
        window: {},
    };
    sandbox.window = sandbox;
    sandbox.window.document = sandbox.document;
    sandbox.window.fetch = fetchImpl;
    sandbox.window.localStorage = sandbox.localStorage;
    sandbox.window.loadLibrary = () => {};

    const jsPath = path.resolve(__dirname, "..", "frontend", "js", "workshop", "cd_ripper_ui.js");
    const code = fs.readFileSync(jsPath, "utf-8");
    vm.runInNewContext(code, sandbox, { filename: "cd_ripper_ui.js" });

    return {
        ui: sandbox.window.CdRipperUI,
        elements,
        fetchCalls,
        localStorageWrites,
    };
}

async function runTests() {
    // Test 1: Artist — Album + multi-disc CD 1/2 + context line, history hidden on 1 entry
    {
        const { ui, elements, localStorageWrites } = buildHarness();
        ui.handleWsStatus({
            state: "completed",
            task_id: "rip_001",
            drive_letter: "H:",
            output_album_dir: "C:/Sas/Daft Punk - Discovery",
            report_summary: {
                rip_id: "rip_001",
                status: "perfect",
                outcome: "perfect",
                artist: "Daft Punk",
                album: "Discovery",
                disc_number: 1,
                disc_total: 2,
                drive_letter: "H:",
                finished_at: "2026-12-31T10:15:00.000Z",
                tracks_done: 14,
                tracks_total: 14,
                sectors_clean: 120000,
                sectors_corrected: 0,
                sectors_unreadable: 0,
                output_album_dir: "C:/Sas/Daft Punk - Discovery",
                sas_available: true,
            },
        });

        assert.strictEqual(elements.get("cd-result-card").style.display, "block");
        assert.strictEqual(elements.get("cd-result-disc-label").textContent, "Daft Punk — Discovery");
        assert.strictEqual(elements.get("cd-result-disc-num").textContent, "CD 1/2");
        assert.strictEqual(elements.get("cd-result-disc-num").style.display, "inline-flex");
        assert.ok(elements.get("cd-result-context").textContent.includes("H:"));
        assert.ok(elements.get("cd-result-context").textContent.includes("14/14 pistes"));
        assert.strictEqual(elements.get("cd-open-in-sas-btn").style.display, "inline-flex");
        assert.strictEqual(elements.get("cd-open-in-sas-btn").disabled, false);
        assert.strictEqual(elements.get("cd-result-older-badge").style.display, "none");

        // History must stay hidden with only 1 entry
        assert.strictEqual(elements.get("cd-session-history").style.display, "none");
        const allowedLsKeys = new Set(["soundstash_cd_rip_multidisc_v1", "soundstash_cd_rip_prefs_v1"]);
        const historyLsWrites = localStorageWrites.filter((w) => !allowedLsKeys.has(w.k));
        assert.strictEqual(historyLsWrites.length, 0, "Session history must never write to localStorage");
        console.log("[PASS] Test 1: Artist — Album, CD 1/2, context line, history hidden with 1 entry");
    }

    // Test 2: Fallback when artist/album missing (Album only & CD Audio (X:))
    {
        const { ui, elements } = buildHarness();
        ui.renderResultReport({
            rip_id: "fb_1",
            status: "perfect",
            outcome: "perfect",
            artist: null,
            album: "Compilation Sans Artiste",
            disc_number: 1,
            disc_total: 1,
            drive_letter: "E:",
            finished_at: "2026-12-31T10:20:00.000Z",
            tracks_done: 10,
            tracks_total: 10,
            output_album_dir: "C:/Sas/Compil",
            sas_available: true,
        });
        assert.strictEqual(elements.get("cd-result-disc-label").textContent, "Compilation Sans Artiste");
        assert.strictEqual(elements.get("cd-result-disc-num").style.display, "none");

        ui.renderResultReport({
            rip_id: "fb_2",
            status: "perfect",
            outcome: "perfect",
            artist: null,
            album: null,
            disc_number: 1,
            disc_total: 1,
            drive_letter: "H:",
            finished_at: "2026-12-31T10:25:00.000Z",
            tracks_done: 8,
            tracks_total: 8,
            output_album_dir: "C:/Sas/CD Audio",
            sas_available: true,
        });
        assert.strictEqual(elements.get("cd-result-disc-label").textContent, "CD Audio (H:)");
        console.log("[PASS] Test 2: Clean fallbacks (Album only and CD Audio (H:))");
    }

    // Test 3: History visible at >= 2 entries, click switches report + active highlight + older badge,
    //         aborted_deleted hides/disables Open in Sas, new rip auto-selects, Clear calls API & resets UI
    {
        const { ui, elements, fetchCalls, localStorageWrites } = buildHarness();

        // Rip 1 (perfect)
        ui.handleWsStatus({
            state: "completed",
            task_id: "rip_a",
            drive_letter: "H:",
            output_album_dir: "C:/Sas/Air - Moon Safari",
            report_summary: {
                rip_id: "rip_a",
                status: "perfect",
                outcome: "perfect",
                artist: "Air",
                album: "Moon Safari",
                disc_number: 1,
                disc_total: 1,
                drive_letter: "H:",
                finished_at: "2026-12-31T11:00:00.000Z",
                tracks_done: 10,
                tracks_total: 10,
                sectors_clean: 90000,
                sectors_corrected: 0,
                sectors_unreadable: 0,
                output_album_dir: "C:/Sas/Air - Moon Safari",
                sas_available: true,
            },
        });
        assert.strictEqual(elements.get("cd-session-history").style.display, "none");

        // Rip 2 (aborted_deleted)
        ui.handleWsStatus({
            state: "cancelled",
            task_id: "rip_b",
            drive_letter: "H:",
            output_album_dir: null,
            delete_result: { deleted: true, remaining_count: 0 },
            report_summary: {
                rip_id: "rip_b",
                status: "aborted_deleted",
                outcome: "aborted_deleted",
                artist: "Massive Attack",
                album: "Mezzanine",
                disc_number: 1,
                disc_total: 1,
                drive_letter: "H:",
                finished_at: "2026-12-31T11:10:00.000Z",
                tracks_done: 3,
                tracks_total: 11,
                sectors_clean: 20000,
                sectors_corrected: 5,
                sectors_unreadable: 2,
                output_album_dir: null,
                sas_available: false,
            },
        });

        // History is now visible with 2 entries, newest (rip_b) selected
        assert.strictEqual(elements.get("cd-session-history").style.display, "block");
        assert.strictEqual(elements.get("cd-session-history-title").textContent, "Rips de cette session (2)");
        assert.strictEqual(elements.get("cd-result-disc-label").textContent, "Massive Attack — Mezzanine");
        assert.strictEqual(elements.get("cd-open-in-sas-btn").style.display, "none");
        assert.strictEqual(elements.get("cd-open-in-sas-btn").disabled, true);
        assert.strictEqual(elements.get("cd-result-older-badge").style.display, "none");

        const listEl = elements.get("cd-session-history-list");
        assert.strictEqual(listEl._renderedButtons.length, 2);
        assert.strictEqual(listEl._renderedButtons[0].getAttribute("data-rip-id"), "rip_b");
        assert.ok(listEl._renderedButtons[0].className.includes("is-active"));
        assert.strictEqual(listEl._renderedButtons[1].getAttribute("data-rip-id"), "rip_a");

        // Click older entry (rip_a) -> displays Air — Moon Safari, shows older badge, enables Open in Sas
        listEl._renderedButtons[1].click();
        assert.strictEqual(elements.get("cd-result-disc-label").textContent, "Air — Moon Safari");
        assert.strictEqual(elements.get("cd-result-older-badge").style.display, "inline-flex");
        assert.strictEqual(elements.get("cd-open-in-sas-btn").style.display, "inline-flex");
        assert.strictEqual(elements.get("cd-open-in-sas-btn").disabled, false);
        assert.ok(listEl._renderedButtons[1].className.includes("is-active"));

        // Rip 3 finishes -> must auto-select rip_c (not stay stuck on rip_a)
        ui.handleWsStatus({
            state: "completed",
            task_id: "rip_c",
            drive_letter: "H:",
            output_album_dir: "C:/Sas/Justice - Cross",
            report_summary: {
                rip_id: "rip_c",
                status: "corrected",
                outcome: "corrected",
                artist: "Justice",
                album: "Cross",
                disc_number: 1,
                disc_total: 1,
                drive_letter: "H:",
                finished_at: "2026-12-31T11:25:00.000Z",
                tracks_done: 12,
                tracks_total: 12,
                sectors_clean: 110000,
                sectors_corrected: 12,
                sectors_unreadable: 0,
                output_album_dir: "C:/Sas/Justice - Cross",
                sas_available: true,
            },
        });
        assert.strictEqual(elements.get("cd-result-disc-label").textContent, "Justice — Cross");
        assert.strictEqual(elements.get("cd-result-older-badge").style.display, "none");
        assert.strictEqual(elements.get("cd-session-history-title").textContent, "Rips de cette session (3)");

        // Click Clear button -> calls POST /api/cd-rip/session-history/clear and hides both blocks
        elements.get("cd-session-history-clear-btn").click();
        await new Promise((r) => setTimeout(r, 20));
        assert.ok(
            fetchCalls.some((c) => c.url === "/api/cd-rip/session-history/clear" && c.opts.method === "POST"),
            "Clear must POST /api/cd-rip/session-history/clear"
        );
        assert.strictEqual(elements.get("cd-session-history").style.display, "none");
        assert.strictEqual(elements.get("cd-result-card").style.display, "none");
        const allowedLsKeys = new Set(["soundstash_cd_rip_multidisc_v1", "soundstash_cd_rip_prefs_v1"]);
        const historyLsWrites = localStorageWrites.filter((w) => !allowedLsKeys.has(w.k));
        assert.strictEqual(historyLsWrites.length, 0, "Session history must never write to localStorage");
        console.log("[PASS] Test 3: History >= 2 entries, click selection, aborted_deleted button hidden, auto-select on new rip, Clear");
    }

    console.log("ALL CD SESSION HISTORY UI ASSERTIONS PASSED");
}

runTests().catch((err) => {
    console.error("TEST FAILED:", err);
    process.exit(1);
});
