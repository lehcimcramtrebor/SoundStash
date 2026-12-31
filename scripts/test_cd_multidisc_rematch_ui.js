/**
 * Targeted Node assertions for Multi-CD MusicBrainz Release Rematching
 * (frontend/js/workshop/cd_ripper_ui.js).
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const STORAGE_KEY = "soundstash_cd_rip_multidisc_v1";

function createClassList(el) {
    return {
        add(...cls) {
            const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
            cls.forEach((c) => set.add(c));
            el.className = Array.from(set).join(" ");
        },
        remove(...cls) {
            const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
            cls.forEach((c) => set.delete(c));
            el.className = Array.from(set).join(" ");
        },
        toggle(c, force) {
            const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
            const shouldAdd = force !== undefined ? Boolean(force) : !set.has(c);
            if (shouldAdd) set.add(c);
            else set.delete(c);
            el.className = Array.from(set).join(" ");
        },
        contains(c) {
            return (el.className || "").split(/\s+/).includes(c);
        },
    };
}

function createMockElement(id, tagName = "div") {
    const listeners = {};
    const attrs = {};
    const el = {
        id,
        tagName: tagName.toUpperCase(),
        style: { display: "" },
        textContent: "",
        _innerHTML: "",
        value: "",
        checked: false,
        disabled: false,
        className: "",
        dataset: {},
        children: [],
        options: [],
        _radios: [],
        _trackRows: [],
        get innerHTML() {
            return el._innerHTML;
        },
        set innerHTML(val) {
            el._innerHTML = String(val || "");
            if (el._innerHTML === "") {
                el.children = [];
                el.options = [];
                el._trackRows = [];
            }
        },
        appendChild(child) {
            el.children.push(child);
            if (el.tagName === "SELECT" && child.tagName === "OPTION") {
                el.options.push(child);
            }
            if (el.id === "cd-tracks-tbody" && child.tagName === "TR") {
                el._trackRows.push(child);
            }
            return child;
        },
        addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
        },
        dispatchEvent(ev) {
            (listeners[ev.type] || []).forEach((fn) => fn(ev));
        },
        setAttribute(k, v) {
            attrs[k] = String(v);
            if (k === "data-track-num") {
                el._trackNum = String(v);
            }
        },
        getAttribute(k) {
            return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : "";
        },
        removeAttribute(k) {
            delete attrs[k];
        },
        querySelectorAll(sel) {
            if (sel === 'input[name="cd-conflict-strategy"]') return el._radios;
            if (sel === "tr[data-track-num]") {
                return el._trackRows.filter((r) => Boolean(r.getAttribute("data-track-num")));
            }
            if (sel === ".cd-track-check") {
                return el._trackRows.map((r) => r._chk).filter(Boolean);
            }
            return [];
        },
        querySelector(sel) {
            if (el.tagName === "TR") {
                if (sel === ".cd-track-check") return el._chk || null;
                if (sel === ".cd-track-title-input") return el._titleIn || null;
                if (sel === ".cd-track-artist-input") return el._artistIn || null;
                if (sel === ".cd-preview-btn") return el._previewBtn || null;
            }
            return null;
        },
    };
    el.classList = createClassList(el);
    return el;
}

function hydrateTrackRow(tr) {
    const html = tr._innerHTML || "";
    const titleMatch = html.match(/class="form-control cd-track-title-input" value="([^"]*)"/);
    const artistMatch = html.match(/class="form-control cd-track-artist-input" value="([^"]*)"/);
    tr._chk = createMockElement("", "input");
    tr._chk.checked = true;
    tr._titleIn = createMockElement("", "input");
    tr._titleIn.value = titleMatch ? titleMatch[1] : "";
    tr._artistIn = createMockElement("", "input");
    tr._artistIn.value = artistMatch ? artistMatch[1] : "";
    tr._previewBtn = createMockElement("", "button");
}

function buildHarness(options = {}) {
    const elements = new Map();
    const storageMap = new Map();
    if (options.initialStorage && typeof options.initialStorage === "object") {
        Object.entries(options.initialStorage).forEach(([k, v]) => storageMap.set(k, v));
    }

    const reg = (id, tag = "div") => {
        const el = createMockElement(id, tag);
        elements.set(id, el);
        return el;
    };

    reg("cd-state-banner");
    reg("cd-empty-state");
    reg("cd-empty-title");
    reg("cd-empty-desc");
    reg("cd-data-disc-go-local-btn", "button");
    reg("cd-disc-workspace");
    reg("cd-enhanced-notice");
    reg("cd-mb-status-pill", "span");
    reg("cd-mb-release-wrap");
    const relSel = reg("cd-mb-release-select", "select");
    const rematchHint = reg("cd-mb-rematch-hint", "span");
    rematchHint.style.display = "none";

    const driveSel = reg("cd-drive-select", "select");
    driveSel.value = "E:";
    reg("cd-format-select", "select").value = "aac_256";
    reg("cd-mode-select", "select").value = "standard";
    reg("cd-speed-select", "select").value = "0";
    reg("cd-eject-when-done", "input").checked = false;

    reg("cd-field-album", "input");
    reg("cd-field-artist", "input");
    reg("cd-field-year", "input");
    reg("cd-field-genre", "input");
    reg("cd-field-disc-num", "input").value = "1";
    reg("cd-field-total-discs", "input").value = "1";
    reg("cd-cover-preview", "img");
    reg("cd-cover-refresh-btn", "button");
    reg("cd-select-all-tracks", "input").checked = true;
    const tbody = reg("cd-tracks-tbody", "tbody");
    const origAppend = tbody.appendChild.bind(tbody);
    tbody.appendChild = (child) => {
        if (child.tagName === "TR" && child.getAttribute("data-track-num")) {
            hydrateTrackRow(child);
        }
        return origAppend(child);
    };

    const banner = reg("cd-library-conflict-banner");
    reg("cd-conflict-summary", "strong");
    reg("cd-conflict-multidisc-note", "p");
    reg("cd-conflict-replace-disc-row", "label");
    reg("cd-conflict-replace-disc-label", "span");
    reg("cd-result-card");
    reg("cd-progress-card");
    reg("cd-session-history");
    reg("cd-session-history-list");

    const fetchCalls = [];
    let nextInspectResponse = null;

    const mockFetch = async (url, init = {}) => {
        const parsedBody = init && typeof init.body === "string" ? JSON.parse(init.body) : null;
        fetchCalls.push({ url: String(url), method: (init && init.method) || "GET", body: parsedBody });

        if (String(url).startsWith("/api/cd/inspect")) {
            return { ok: true, status: 200, async json() { return nextInspectResponse; } };
        }
        if (String(url).startsWith("/api/cd/cover-preview")) {
            return { ok: true, status: 200, async blob() { return { size: 128 }; } };
        }
        if (String(url).startsWith("/api/cd/rip/check-library")) {
            return {
                ok: true,
                status: 200,
                async json() {
                    return {
                        exists: false,
                        matches: [],
                        recommended_action: "merge",
                        same_disc_exists: false,
                        existing_disc_numbers: [],
                    };
                },
            };
        }
        if (String(url).startsWith("/api/cd/rip/start")) {
            return { ok: true, status: 200, async json() { return { success: true, task_id: "t1" }; } };
        }
        if (String(url).startsWith("/api/cd-rip/session-history/clear")) {
            return { ok: true, status: 200, async json() { return { success: true, cleared: 1, count: 0 }; } };
        }
        if (String(url).startsWith("/api/cd/rip/status")) {
            return { ok: true, status: 200, async json() { return { active: false, jobs: [], session_history: [] }; } };
        }
        return { ok: true, status: 200, async json() { return {}; } };
    };

    const localStorageMock = {
        getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
        setItem(k, v) { storageMap.set(k, String(v)); },
        removeItem(k) { storageMap.delete(k); },
    };

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        URLSearchParams,
        URL: {
            createObjectURL: () => "blob:mock-cover",
            revokeObjectURL: () => {},
        },
        Date,
        fetch: mockFetch,
        localStorage: localStorageMock,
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
    sandbox.window.fetch = mockFetch;
    sandbox.window.localStorage = localStorageMock;

    const jsPath = path.resolve(__dirname, "..", "frontend", "js", "workshop", "cd_ripper_ui.js");
    vm.runInNewContext(fs.readFileSync(jsPath, "utf-8"), sandbox, { filename: "cd_ripper_ui.js" });

    return {
        ui: sandbox.window.CdRipperUI,
        elements,
        relSel,
        rematchHint,
        tbody,
        storageMap,
        fetchCalls,
        setInspectResponse(resp) {
            nextInspectResponse = resp;
        },
        clearFetchCalls() {
            fetchCalls.length = 0;
        },
    };
}

function makeInspectPayload(discid, releases, tracks = null) {
    const tList = tracks || [
        { number: 1, title: "Track 01", artist: "", duration_seconds: 200 },
        { number: 2, title: "Track 02", artist: "", duration_seconds: 215 },
    ];
    return {
        drive_letter: "E:",
        has_media: true,
        disc_type: "audio_cd",
        discid,
        total_audio_seconds: 415,
        audio_track_count: tList.length,
        tracks: tList,
        cd_text: {},
        musicbrainz: {
            found: releases.length > 0,
            match_type: "exact",
            offline: false,
            releases,
        },
    };
}

async function flushMicrotasks() {
    await new Promise((r) => setTimeout(r, 15));
}

async function runTests() {
    // 1. Niveau 1 (exact release_mbid) at index 2 -> single cover & single conflict call, hint visible
    {
        const h = buildHarness();
        h.ui.saveMultiDiscContext({
            release_mbid: "rel-sg-2009",
            release_group_mbid: "rg-box",
            title: "Boxset Classic",
            artist: "The Band",
            year: "2009",
            country: "SG",
            genre: "Rock",
            total_discs: 2,
            manual_overrides: {},
            ripped_discs: [1],
            ripped_discids: ["DISCID_CD1"],
            last_disc_number: 1,
            updated_at: Date.now(),
        });

        const releases = [
            { release_mbid: "rel-us-2005", release_group_mbid: "rg-box", title: "Boxset Classic", artist: "The Band", year: "2005", country: "US", genre: "Rock", disc_number: 2, total_discs: 2, tracks: [{ number: 1, title: "US T1", artist: "The Band" }] },
            { release_mbid: "rel-jp-2008", release_group_mbid: "rg-box", title: "Boxset Classic", artist: "The Band", year: "2008", country: "JP", genre: "Rock", disc_number: 2, total_discs: 2, tracks: [{ number: 1, title: "JP T1", artist: "The Band" }] },
            { release_mbid: "rel-sg-2009", release_group_mbid: "rg-box", title: "Boxset Classic", artist: "The Band", year: "2009", country: "SG", genre: "Rock", disc_number: 2, total_discs: 2, tracks: [{ number: 1, title: "SG CD2 Track 1", artist: "The Band" }, { number: 2, title: "SG CD2 Track 2", artist: "The Band" }] },
        ];
        h.setInspectResponse(makeInspectPayload("DISCID_CD2", releases));
        h.clearFetchCalls();

        await h.ui.scanDisc();
        await flushMicrotasks();

        assert.strictEqual(h.relSel.value, "2", "Must select exact release_mbid at index 2");
        assert.strictEqual(h.elements.get("cd-field-disc-num").value, "2");
        assert.strictEqual(h.elements.get("cd-field-year").value, "2009");
        assert.strictEqual(h.tbody._trackRows[0]._titleIn.value, "SG CD2 Track 1");

        const coverCalls = h.fetchCalls.filter((c) => c.url.startsWith("/api/cd/cover-preview"));
        const conflictCalls = h.fetchCalls.filter((c) => c.url.startsWith("/api/cd/rip/check-library"));
        assert.strictEqual(coverCalls.length, 1, "Cover preview must be fetched exactly once");
        assert.ok(coverCalls[0].url.includes("release_mbid=rel-sg-2009"), "Cover preview must use matched release_mbid");
        assert.strictEqual(conflictCalls.length, 1, "Library conflict check must run exactly once");
        assert.strictEqual(conflictCalls[0].body.disc_number, 2);

        assert.strictEqual(h.rematchHint.style.display, "inline-flex");
        assert.ok(h.rematchHint.textContent.includes("Édition recalée sur le CD 1 (SG / 2009)"));
        assert.ok(!h.rematchHint.classList.contains("is-warning"));
        console.log("[PASS] Case 1: Level 1 exact release_mbid selects index 2 with single cover/conflict fetch");
    }

    // 2. Niveau 2 (release_group_mbid + total_discs): unique winner vs tie fallback
    {
        const h = buildHarness();
        const ctx = {
            release_mbid: "rel-missing",
            release_group_mbid: "rg-shared",
            title: "Anthology",
            artist: "Artist X",
            year: "2011",
            country: "FR",
            total_discs: 2,
        };
        const releasesUnique = [
            { release_mbid: "rel-a", release_group_mbid: "rg-shared", title: "Anthology", artist: "Artist X", year: "2005", country: "US", total_discs: 2 },
            { release_mbid: "rel-b", release_group_mbid: "rg-shared", title: "Anthology", artist: "Artist X", year: "2011", country: "FR", total_discs: 2 },
            { release_mbid: "rel-c", release_group_mbid: "rg-shared", title: "Anthology", artist: "Artist X", year: "2011", country: "FR", total_discs: 1 },
        ];
        const m1 = h.ui.selectMatchingReleaseIndex(releasesUnique, ctx);
        assert.strictEqual(m1.index, 1);
        assert.strictEqual(m1.matchLevel, "group");

        // Tie between index 0 and index 1 -> fallback to 0 with matchLevel "none"
        const releasesTie = [
            { release_mbid: "rel-t1", release_group_mbid: "rg-shared", title: "Anthology", artist: "Artist X", year: "2011", country: "FR", total_discs: 2 },
            { release_mbid: "rel-t2", release_group_mbid: "rg-shared", title: "Anthology", artist: "Artist X", year: "2011", country: "FR", total_discs: 2 },
        ];
        const mTie = h.ui.selectMatchingReleaseIndex(releasesTie, ctx);
        assert.strictEqual(mTie.index, 0);
        assert.strictEqual(mTie.matchLevel, "none");

        // End-to-end tie scan -> index 0, hint hidden
        h.ui.saveMultiDiscContext({ ...ctx, ripped_discs: [1], ripped_discids: ["D1"], last_disc_number: 1, updated_at: Date.now() });
        h.setInspectResponse(makeInspectPayload("D2", releasesTie));
        await h.ui.scanDisc();
        await flushMicrotasks();
        assert.strictEqual(h.relSel.value, "0");
        assert.strictEqual(h.rematchHint.style.display, "none");
        console.log("[PASS] Case 2: Level 2 unique winner selected, tie falls back to index 0 without hint");
    }

    // 3. Manual overrides from CD 1 carried over before checkLibraryConflict, without overwriting disc_number or tracks; manual <select> change clears hint & overrides
    {
        const h = buildHarness();
        const cd1Releases = [
            { release_mbid: "rel-box-1", release_group_mbid: "rg-1", title: "Original Title", artist: "Band A", year: "2001", country: "EU", genre: "Pop", disc_number: 1, total_discs: 2, tracks: [{ number: 1, title: "CD1 T1", artist: "Band A" }] },
        ];
        h.setInspectResponse(makeInspectPayload("DISC_A1", cd1Releases));
        await h.ui.scanDisc();
        await flushMicrotasks();

        // User edits Album and Genre on CD 1
        h.elements.get("cd-field-album").value = "Mon Coffret Custom";
        h.elements.get("cd-field-genre").value = "Synthwave";
        await h.ui.startRip();
        // Not written to localStorage before completion
        assert.strictEqual(h.storageMap.has(STORAGE_KEY), false, "Must not persist context before rip succeeds");

        // Rip CD 1 succeeds
        h.ui.handleWsStatus({ state: "completed", disc_number: 1, total_discs: 2, output_album_dir: "C:/sas/Band A - Mon Coffret Custom" });
        const saved = h.ui.loadMultiDiscContext();
        assert.ok(saved, "Context must be saved on completed multi-disc rip");
        assert.strictEqual(saved.manual_overrides.album, "Mon Coffret Custom");
        assert.strictEqual(saved.manual_overrides.genre, "Synthwave");
        assert.strictEqual(Object.prototype.hasOwnProperty.call(saved.manual_overrides, "disc_number"), false);

        // Insert CD 2
        const cd2Releases = [
            { release_mbid: "rel-other", release_group_mbid: "rg-1", title: "Other Edition", artist: "Band A", year: "1999", country: "US", genre: "Rock", disc_number: 2, total_discs: 2, tracks: [{ number: 1, title: "Other T1", artist: "Band A" }] },
            { release_mbid: "rel-box-1", release_group_mbid: "rg-1", title: "Original Title", artist: "Band A", year: "2001", country: "EU", genre: "Pop", disc_number: 2, total_discs: 2, tracks: [{ number: 1, title: "CD2 Real Track", artist: "Band A" }] },
        ];
        h.setInspectResponse(makeInspectPayload("DISC_A2", cd2Releases));
        h.clearFetchCalls();
        await h.ui.scanDisc();
        await flushMicrotasks();

        assert.strictEqual(h.relSel.value, "1");
        assert.strictEqual(h.elements.get("cd-field-album").value, "Mon Coffret Custom");
        assert.strictEqual(h.elements.get("cd-field-genre").value, "Synthwave");
        assert.strictEqual(h.elements.get("cd-field-disc-num").value, "2", "disc_number must come from CD 2");
        assert.strictEqual(h.tbody._trackRows[0]._titleIn.value, "CD2 Real Track", "CD 2 track titles must not be overwritten");
        assert.ok(h.rematchHint.textContent.includes("tags manuels repris"));

        const conflictCalls = h.fetchCalls.filter((c) => c.url.startsWith("/api/cd/rip/check-library"));
        assert.strictEqual(conflictCalls.length, 1);
        assert.strictEqual(conflictCalls[0].body.album, "Mon Coffret Custom", "Conflict check must receive overridden album");
        assert.strictEqual(conflictCalls[0].body.disc_number, 2);

        // User manually switches release to index 0 -> hint hidden & overrides not reapplied
        h.relSel.value = "0";
        h.relSel.dispatchEvent({ type: "change", target: h.relSel });
        await flushMicrotasks();
        assert.strictEqual(h.rematchHint.style.display, "none");
        assert.strictEqual(h.elements.get("cd-field-album").value, "Other Edition");
        assert.strictEqual(h.elements.get("cd-field-genre").value, "Rock");
        console.log("[PASS] Case 3: Manual overrides carried over safely and cleared on manual select change");
    }

    // 4. Out-of-order insertion (CD 3 -> CD 1 -> CD 2) -> rematch works & purges only when all 3 done
    {
        const h = buildHarness();
        const mkRel = (discNum) => ([
            { release_mbid: "rel-other-3", release_group_mbid: "rg-3cd", title: "Trilogy", artist: "Tri", year: "2000", country: "US", total_discs: 3, disc_number: discNum, tracks: [{ number: 1, title: `US D${discNum}` }] },
            { release_mbid: "rel-target-3", release_group_mbid: "rg-3cd", title: "Trilogy", artist: "Tri", year: "2010", country: "FR", total_discs: 3, disc_number: discNum, tracks: [{ number: 1, title: `FR D${discNum}` }] },
        ]);

        // Scan & rip CD 3 first (user picks index 1)
        h.setInspectResponse(makeInspectPayload("DISC_3", mkRel(3)));
        await h.ui.scanDisc();
        h.relSel.value = "1";
        h.relSel.dispatchEvent({ type: "change", target: h.relSel });
        await h.ui.startRip();
        h.ui.handleWsStatus({ state: "completed", disc_number: 3, total_discs: 3, output_album_dir: "C:/sas/Tri" });
        let ctx = h.ui.loadMultiDiscContext();
        assert.deepStrictEqual(Array.from(ctx.ripped_discs), [3]);

        // Scan & rip CD 1 -> auto-rematched to index 1, context kept (CD 2 still missing)
        h.setInspectResponse(makeInspectPayload("DISC_1", mkRel(1)));
        await h.ui.scanDisc();
        assert.strictEqual(h.relSel.value, "1");
        await h.ui.startRip();
        h.ui.handleWsStatus({ state: "completed", disc_number: 1, total_discs: 3, output_album_dir: "C:/sas/Tri" });
        ctx = h.ui.loadMultiDiscContext();
        assert.deepStrictEqual(Array.from(ctx.ripped_discs), [1, 3]);

        // Scan & rip CD 2 -> auto-rematched to index 1, then auto-purged when all 3 discs are done
        h.setInspectResponse(makeInspectPayload("DISC_2", mkRel(2)));
        await h.ui.scanDisc();
        assert.strictEqual(h.relSel.value, "1");
        await h.ui.startRip();
        h.ui.handleWsStatus({ state: "completed", disc_number: 2, total_discs: 3, output_album_dir: "C:/sas/Tri" });
        assert.strictEqual(h.ui.loadMultiDiscContext(), null, "Context must be purged once discs 1, 2, 3 are all ripped");
        console.log("[PASS] Case 4: Out-of-order CD 3 -> CD 1 -> CD 2 rematches and purges only after all 3 discs");
    }

    // 5. Different album -> releases[0], no hint, multi-disc context preserved
    {
        const h = buildHarness();
        h.ui.saveMultiDiscContext({
            release_mbid: "rel-box-keep",
            release_group_mbid: "rg-box-keep",
            title: "My Box",
            artist: "My Artist",
            year: "2020",
            country: "FR",
            total_discs: 2,
            ripped_discs: [1],
            ripped_discids: ["D_BOX1"],
            last_disc_number: 1,
            updated_at: Date.now(),
        });

        const unrelated = [
            { release_mbid: "rel-unrelated-0", release_group_mbid: "rg-other", title: "Random Album", artist: "Someone Else", year: "2022", country: "UK", disc_number: 1, total_discs: 1, tracks: [{ number: 1, title: "R1" }] },
            { release_mbid: "rel-unrelated-1", release_group_mbid: "rg-other", title: "Random Album", artist: "Someone Else", year: "2023", country: "US", disc_number: 1, total_discs: 1, tracks: [{ number: 1, title: "R1" }] },
        ];
        h.setInspectResponse(makeInspectPayload("D_RANDOM", unrelated));
        await h.ui.scanDisc();
        await flushMicrotasks();

        assert.strictEqual(h.relSel.value, "0");
        assert.strictEqual(h.rematchHint.style.display, "none");
        assert.ok(h.ui.loadMultiDiscContext(), "Multi-disc context must remain preserved if unrelated CD is merely scanned");
        console.log("[PASS] Case 5: Unrelated album uses releases[0] without hint and preserves multi-disc context");
    }

    // 6. Reinsertion / discid: same discid warns, different discid with same disc_number (fuzzy TOC) does NOT warn
    {
        const h = buildHarness();
        h.ui.saveMultiDiscContext({
            release_mbid: "rel-2cd",
            release_group_mbid: "rg-2cd",
            title: "Double",
            artist: "Duo",
            year: "2015",
            country: "DE",
            total_discs: 2,
            ripped_discs: [1],
            ripped_discids: ["DISCID_REAL_CD1"],
            last_disc_number: 1,
            updated_at: Date.now(),
        });

        // 6a: Reinsert physical CD 1 (same discid) -> warning shown
        const relsSame = [
            { release_mbid: "rel-2cd", release_group_mbid: "rg-2cd", title: "Double", artist: "Duo", year: "2015", country: "DE", disc_number: 1, total_discs: 2, tracks: [{ number: 1, title: "T1" }] },
        ];
        h.setInspectResponse(makeInspectPayload("DISCID_REAL_CD1", relsSame));
        await h.ui.scanDisc();
        await flushMicrotasks();
        assert.strictEqual(h.rematchHint.style.display, "inline-flex");
        assert.ok(h.rematchHint.classList.contains("is-warning"), "Reinserted physical disc must show warning class");
        assert.ok(h.rematchHint.textContent.includes("déjà été extrait"));

        // 6b: Insert CD 2 with fuzzy TOC returning disc_number=1 but DIFFERENT discid -> NO warning
        h.setInspectResponse(makeInspectPayload("DISCID_REAL_CD2", relsSame));
        await h.ui.scanDisc();
        await flushMicrotasks();
        assert.strictEqual(h.rematchHint.style.display, "inline-flex");
        assert.ok(!h.rematchHint.classList.contains("is-warning"), "Different discid must NOT trigger false already-ripped warning");
        assert.ok(!h.rematchHint.textContent.includes("déjà été extrait"));
        console.log("[PASS] Case 6: Already-ripped warning keys on physical discid without fuzzy-TOC false positives");
    }

    // 7. Expiration (TTL > 24h), corrupted JSON, clearDisplayedDisc, aborted_deleted, clearSessionHistory
    {
        // 7a: TTL > 24h expired
        const h1 = buildHarness({
            initialStorage: {
                [STORAGE_KEY]: JSON.stringify({
                    release_mbid: "rel-old",
                    release_group_mbid: "rg-old",
                    total_discs: 2,
                    ripped_discs: [1],
                    ripped_discids: ["D1"],
                    updated_at: Date.now() - (25 * 60 * 60 * 1000),
                }),
            },
        });
        assert.strictEqual(h1.ui.loadMultiDiscContext(), null, "Expired TTL > 24h must return null");
        assert.strictEqual(h1.storageMap.has(STORAGE_KEY), false, "Expired context must be cleaned from localStorage");

        // 7b: Corrupted JSON ignored gracefully
        const h2 = buildHarness({ initialStorage: { [STORAGE_KEY]: "{not-valid-json" } });
        assert.strictEqual(h2.ui.loadMultiDiscContext(), null, "Corrupted JSON must return null cleanly");

        // 7c: clearDisplayedDisc preserves context; aborted_deleted does not write/overwrite; clearSessionHistory purges
        const h3 = buildHarness();
        const existingCtx = {
            release_mbid: "rel-keep",
            release_group_mbid: "rg-keep",
            title: "Keep Me",
            artist: "Art",
            year: "2018",
            country: "FR",
            total_discs: 2,
            ripped_discs: [1],
            ripped_discids: ["D_KEEP1"],
            last_disc_number: 1,
            updated_at: Date.now(),
        };
        h3.ui.saveMultiDiscContext(existingCtx);

        h3.ui.clearDisplayedDisc({ preserveResultCard: true });
        assert.ok(h3.ui.loadMultiDiscContext(), "clearDisplayedDisc must preserve multi-disc context");
        assert.strictEqual(h3.rematchHint.style.display, "none");

        // Start a rip and abort/delete it -> must NOT modify or erase existing context
        h3.setInspectResponse(makeInspectPayload("D_ABORT", [
            { release_mbid: "rel-abort", release_group_mbid: "rg-abort", title: "Abort", artist: "X", year: "2021", country: "US", disc_number: 1, total_discs: 2, tracks: [{ number: 1, title: "A1" }] },
        ]));
        await h3.ui.scanDisc();
        await h3.ui.startRip();
        h3.ui.handleWsStatus({
            state: "cancelled",
            output_album_dir: null,
            report_summary: { status: "aborted_deleted", outcome: "aborted_deleted" },
        });
        const afterAbort = h3.ui.loadMultiDiscContext();
        assert.ok(afterAbort && afterAbort.release_mbid === "rel-keep", "aborted_deleted must not overwrite or clear existing context");

        // clearSessionHistory purges context
        await h3.ui.clearSessionHistory();
        assert.strictEqual(h3.ui.loadMultiDiscContext(), null, "clearSessionHistory must purge multi-disc context");
        console.log("[PASS] Case 7: TTL expiry, corrupted JSON, clearDisplayedDisc, aborted_deleted, and clearSessionHistory");
    }

    console.log("ALL CD MULTIDISC REMATCH UI ASSERTIONS PASSED");
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
