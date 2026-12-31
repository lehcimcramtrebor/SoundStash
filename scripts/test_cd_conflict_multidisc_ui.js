/**
 * Targeted Node assertions for CD Library Conflict Banner mono-disc vs multi-disc visibility
 * (frontend/js/workshop/cd_ripper_ui.js).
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
        _radios: [],
        addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
        },
        dispatchEvent(ev) {
            (listeners[ev.type] || []).forEach((fn) => fn(ev));
        },
        querySelectorAll(sel) {
            if (sel === 'input[name="cd-conflict-strategy"]') return el._radios;
            return [];
        },
        querySelector() { return null; },
        setAttribute() {},
        getAttribute() { return ""; },
        removeAttribute() {},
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

    const banner = reg("cd-library-conflict-banner");
    reg("cd-conflict-summary", "strong");
    reg("cd-conflict-multidisc-note", "p");
    reg("cd-conflict-replace-disc-row", "label");
    reg("cd-conflict-replace-disc-label", "span");

    const rAlbum = createMockElement("r-album", "input");
    rAlbum.value = "replace_album";
    const rDisc = createMockElement("r-disc", "input");
    rDisc.value = "replace_disc";
    const rMerge = createMockElement("r-merge", "input");
    rMerge.value = "merge";
    rMerge.checked = true;
    banner._radios = [rAlbum, rDisc, rMerge];

    const discInput = reg("cd-field-disc-num", "input");
    discInput.value = "1";
    const totalInput = reg("cd-field-total-discs", "input");
    totalInput.value = "1";
    reg("cd-field-artist", "input").value = "Daft Punk";
    reg("cd-field-album", "input").value = "Discovery";

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        Date,
        fetch: async () => ({ ok: true, status: 200, async json() { return { active: false, jobs: [], session_history: [] }; } }),
        localStorage: { getItem() { return null; }, setItem() {} },
        document: {
            readyState: "complete",
            hidden: false,
            body: createMockElement("body", "body"),
            getElementById(id) { return elements.get(id) || null; },
            querySelector(sel) {
                if (sel === '#cd-library-conflict-banner input[name="cd-conflict-strategy"]:checked') {
                    return banner._radios.find((r) => r.checked) || null;
                }
                return null;
            },
            createElement(tag) { return createMockElement("", tag); },
            addEventListener() {},
        },
        window: {},
    };
    sandbox.window = sandbox;
    sandbox.window.document = sandbox.document;
    sandbox.window.fetch = sandbox.fetch;
    sandbox.window.localStorage = sandbox.localStorage;

    const jsPath = path.resolve(__dirname, "..", "frontend", "js", "workshop", "cd_ripper_ui.js");
    vm.runInNewContext(fs.readFileSync(jsPath, "utf-8"), sandbox, { filename: "cd_ripper_ui.js" });

    return {
        ui: sandbox.window.CdRipperUI,
        elements,
        radios: { rAlbum, rDisc, rMerge },
    };
}

function runTests() {
    // Case 1: CD 1/1 + existing mono-disc -> 2 options visible, no "— Disque 1", valid selection
    {
        const { ui, elements, radios } = buildHarness();
        ui.renderLibraryConflictBanner(
            {
                exists: true,
                matches: [{ track_count: 14, formats: ["FLAC"], disc_numbers: [1] }],
                recommended_action: "replace_album",
                same_disc_exists: true,
                existing_disc_numbers: [1],
            },
            1,
            1
        );
        assert.strictEqual(elements.get("cd-library-conflict-banner").style.display, "flex");
        assert.strictEqual(elements.get("cd-conflict-replace-disc-row").style.display, "none");
        assert.ok(
            !elements.get("cd-conflict-summary").textContent.includes("Disque 1"),
            "Summary must not include '— Disque 1' on mono-disc album"
        );
        assert.strictEqual(radios.rAlbum.checked, true);
        assert.strictEqual(radios.rDisc.checked, false);
        console.log("[PASS] Case 1: CD 1/1 + existing mono-disc hides replace_disc and '— Disque 1'");
    }

    // Case 2: CD 1/2 (or 2/2) + existing -> 3 options visible with Disque X
    {
        const { ui, elements } = buildHarness();
        ui.renderLibraryConflictBanner(
            {
                exists: true,
                matches: [{ track_count: 12, formats: ["FLAC"], disc_numbers: [1] }],
                recommended_action: "replace_disc",
                same_disc_exists: true,
                existing_disc_numbers: [1],
            },
            2,
            2
        );
        assert.strictEqual(elements.get("cd-conflict-replace-disc-row").style.display, "flex");
        assert.strictEqual(
            elements.get("cd-conflict-replace-disc-label").textContent,
            "Remplacer uniquement le Disque 2 à l'intégration"
        );
        assert.ok(elements.get("cd-conflict-summary").textContent.includes("— Disque 1"));
        console.log("[PASS] Case 2: CD 2/2 + existing shows 3 options with Disque 2");
    }

    // Case 3: CD 1/1 + existing multi-discs -> 3 options visible
    {
        const { ui, elements } = buildHarness();
        ui.renderLibraryConflictBanner(
            {
                exists: true,
                matches: [{ track_count: 24, formats: ["FLAC"], disc_numbers: [1, 2] }],
                recommended_action: "replace_disc",
                same_disc_exists: true,
                existing_disc_numbers: [1, 2],
            },
            1,
            1
        );
        assert.strictEqual(elements.get("cd-conflict-replace-disc-row").style.display, "flex");
        assert.ok(elements.get("cd-conflict-summary").textContent.includes("— Disques 1, 2"));
        console.log("[PASS] Case 3: CD 1/1 + existing multi-discs shows 3 options");
    }

    // Case 4: Dynamic switch from Total discs = 2 (replace_disc checked) -> Total discs = 1 -> auto-switch to replace_album
    {
        const { ui, elements, radios } = buildHarness();
        const totalInput = elements.get("cd-field-total-discs");
        const discInput = elements.get("cd-field-disc-num");
        discInput.value = "1";
        totalInput.value = "2";

        ui.renderLibraryConflictBanner(
            {
                exists: true,
                matches: [{ track_count: 10, formats: ["AAC/M4A 256 kbps"], disc_numbers: [1] }],
                recommended_action: "replace_disc",
                same_disc_exists: true,
                existing_disc_numbers: [1],
            },
            1,
            2
        );
        assert.strictEqual(elements.get("cd-conflict-replace-disc-row").style.display, "flex");
        assert.strictEqual(radios.rDisc.checked, true);

        // User changes Total discs from 2 to 1
        totalInput.value = "1";
        totalInput.dispatchEvent({ type: "change", target: totalInput });

        assert.strictEqual(elements.get("cd-conflict-replace-disc-row").style.display, "none");
        assert.strictEqual(radios.rDisc.checked, false);
        assert.strictEqual(radios.rAlbum.checked, true);
        assert.ok(!elements.get("cd-conflict-summary").textContent.includes("Disque 1"));
        console.log("[PASS] Case 4: Dynamic Total discs 2 -> 1 hides replace_disc and switches to replace_album");
    }

    console.log("ALL CD CONFLICT MULTIDISC UI ASSERTIONS PASSED");
}

runTests();
