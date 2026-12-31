/**
 * Targeted Node assertions for CD Cover Preview resolution, race-condition safety,
 * 404 placeholder fallback, and rip-lock preservation (frontend/js/workshop/cd_ripper_ui.js).
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createMockElement(id, tagName = "div") {
    const listeners = {};
    const attrs = {};
    return {
        id,
        tagName: tagName.toUpperCase(),
        style: { display: "" },
        textContent: "",
        innerHTML: "",
        src: "/static/placeholder-cover.svg",
        value: "",
        title: "",
        checked: false,
        disabled: false,
        className: "",
        dataset: {},
        classList: {
            _set: new Set(),
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            toggle(c, f) { if (f) this._set.add(c); else this._set.delete(c); },
            contains(c) { return this._set.has(c); },
        },
        addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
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
        querySelectorAll() { return []; },
    };
}

function buildHarness(fetchImpl) {
    const elements = new Map();
    const reg = (id, tag = "div") => {
        const el = createMockElement(id, tag);
        elements.set(id, el);
        return el;
    };

    reg("cd-field-album", "input");
    reg("cd-field-artist", "input");
    reg("cd-field-year", "input");
    reg("cd-field-genre", "input");
    reg("cd-field-disc-num", "input");
    reg("cd-field-total-discs", "input");
    reg("cd-mb-release-select", "select");
    reg("cd-select-all-tracks", "input");
    reg("cd-cover-preview", "img");
    reg("cd-cover-refresh-btn", "button");
    reg("cd-tracks-tbody", "tbody");
    reg("cd-library-conflict-banner", "div");

    let blobSeq = 0;
    const revokedUrls = [];
    const MockURL = {
        createObjectURL(blob) {
            blobSeq += 1;
            return `blob:mock-cover-${blobSeq}-${blob.tag || ""}`;
        },
        revokeObjectURL(url) {
            revokedUrls.push(url);
        },
    };

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        URLSearchParams,
        URL: MockURL,
        Date,
        fetch: fetchImpl,
        localStorage: { getItem() { return null; }, setItem() {} },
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
    sandbox.window.URL = MockURL;

    const jsPath = path.resolve(__dirname, "..", "frontend", "js", "workshop", "cd_ripper_ui.js");
    vm.runInNewContext(fs.readFileSync(jsPath, "utf-8"), sandbox, { filename: "cd_ripper_ui.js" });

    return {
        ui: sandbox.window.CdRipperUI,
        elements,
        revokedUrls,
    };
}

async function runTests() {
    // Test 1: _applyReleaseToForm calls /api/cd/cover-preview with release_mbid, release_group_mbid, artist, album
    //         (never sets coverartarchive.org directly) + setDiscMetadataLocked preserves cover & disables refresh btn
    {
        const calledUrls = [];
        const fetchImpl = async (url) => {
            calledUrls.push(url);
            if (url.startsWith("/api/cd/cover-preview")) {
                return {
                    ok: true,
                    status: 200,
                    async blob() { return { size: 4096, tag: "ed1" }; },
                };
            }
            return { ok: true, status: 200, async json() { return { exists: false, matches: [] }; } };
        };
        const { ui, elements } = buildHarness(fetchImpl);
        ui.applyReleaseToForm({
            release_mbid: "rel-aaa",
            release_group_mbid: "rg-aaa",
            title: "Discovery",
            artist: "Daft Punk",
            year: "2001",
            disc_number: 1,
            total_discs: 1,
            cover_url: "https://coverartarchive.org/release/rel-aaa/front-500",
            tracks: [],
        });

        await new Promise((r) => setTimeout(r, 20));

        const coverCall = calledUrls.find((u) => u.startsWith("/api/cd/cover-preview"));
        assert.ok(coverCall, "Must call /api/cd/cover-preview");
        assert.ok(coverCall.includes("release_mbid=rel-aaa"));
        assert.ok(coverCall.includes("release_group_mbid=rg-aaa"));
        assert.ok(coverCall.includes("artist=Daft+Punk"));
        assert.ok(coverCall.includes("album=Discovery"));
        assert.ok(!elements.get("cd-cover-preview").src.includes("coverartarchive.org"), "Must not set coverartarchive.org directly");
        assert.ok(elements.get("cd-cover-preview").src.startsWith("blob:mock-cover-"), "Must display fetched blob URL");

        const resolvedSrc = elements.get("cd-cover-preview").src;
        ui.setDiscMetadataLocked(true);
        assert.strictEqual(elements.get("cd-cover-preview").src, resolvedSrc, "Locking during rip must preserve resolved cover");
        assert.strictEqual(elements.get("cd-cover-refresh-btn").disabled, true, "Refresh button must be disabled while ripping");
        console.log("[PASS] Test 1: /api/cd/cover-preview params, blob rendering, and lock preservation");
    }

    // Test 2: Async race condition — slow Edition A response ignored after rapid switch to Edition B
    {
        let resolveEdA;
        const fetchImpl = (url) => {
            if (url.includes("release_mbid=rel-A")) {
                return new Promise((resolve) => {
                    resolveEdA = () => resolve({
                        ok: true,
                        status: 200,
                        async blob() { return { size: 4096, tag: "edA" }; },
                    });
                });
            }
            if (url.includes("release_mbid=rel-B")) {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    async blob() { return { size: 4096, tag: "edB" }; },
                });
            }
            return Promise.resolve({ ok: true, status: 200, async json() { return { exists: false, matches: [] }; } });
        };

        const { ui, elements } = buildHarness(fetchImpl);
        ui.applyReleaseToForm({ release_mbid: "rel-A", release_group_mbid: "rg-A", title: "Alb A", artist: "Art A", tracks: [] });
        ui.applyReleaseToForm({ release_mbid: "rel-B", release_group_mbid: "rg-B", title: "Alb B", artist: "Art B", tracks: [] });

        await new Promise((r) => setTimeout(r, 20));
        assert.ok(elements.get("cd-cover-preview").src.includes("edB"), "Edition B cover must be active");

        // Now slow Edition A resolves late -> MUST be ignored!
        resolveEdA();
        await new Promise((r) => setTimeout(r, 20));
        assert.ok(elements.get("cd-cover-preview").src.includes("edB"), "Late Edition A response must NOT overwrite Edition B");
        console.log("[PASS] Test 2: Race condition prevented (late Edition A ignored after switch to B)");
    }

    // Test 3: Final 404 on active edition -> clean fallback to /static/placeholder-cover.svg
    {
        const fetchImpl = async (url) => {
            if (url.startsWith("/api/cd/cover-preview")) {
                return { ok: false, status: 404 };
            }
            return { ok: true, status: 200, async json() { return { exists: false, matches: [] }; } };
        };
        const { ui, elements } = buildHarness(fetchImpl);
        elements.get("cd-cover-preview").src = "blob:old-cover";
        await ui.loadCoverPreview({ release_mbid: "rel-missing", artist: "X", album: "Y" });
        assert.strictEqual(elements.get("cd-cover-preview").src, "/static/placeholder-cover.svg");
        console.log("[PASS] Test 3: 404 cleanly falls back to /static/placeholder-cover.svg");
    }

    console.log("ALL CD COVER PREVIEW UI ASSERTIONS PASSED");
}

runTests().catch((err) => {
    console.error("TEST FAILED:", err);
    process.exit(1);
});
