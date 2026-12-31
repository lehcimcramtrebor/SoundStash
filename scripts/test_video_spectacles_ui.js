/**
 * Targeted Node assertions for the 'spectacle' video category in
 * frontend/js/player/player_videos_hub.js and frontend/js/video/video_player.js.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createMockElement(id, tagName = "div") {
    const listeners = {};
    return {
        id,
        tagName: tagName.toUpperCase(),
        style: { display: "" },
        textContent: "",
        innerHTML: "",
        className: "",
        src: "",
        paused: true,
        currentTime: 0,
        duration: 3600,
        volume: 1,
        dataset: {},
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
        querySelector() { return null; },
        querySelectorAll() { return []; },
        load() {},
        pause() {},
        play() { return Promise.resolve(); },
        removeAttribute() {},
    };
}

function runTests() {
    const elements = new Map();
    const reg = (id, tag = "div") => {
        const el = createMockElement(id, tag);
        elements.set(id, el);
        return el;
    };

    reg("player-videos-grid");
    reg("player-videos-total-badge", "span");
    reg("player-concerts-grid");
    reg("player-concerts-total-badge", "span");
    reg("player-spectacles-grid");
    reg("player-spectacles-total-badge", "span");

    // Video player modal elements
    reg("video-preview-modal");
    reg("video-modal-player", "video");
    reg("video-modal-type-badge", "span");
    reg("video-modal-title", "h3");
    reg("video-modal-artist", "p");
    reg("video-modal-spinner");
    reg("video-modal-spinner-text", "p");
    reg("video-modal-dl-audio", "button");
    reg("video-modal-dl-video", "button");
    reg("video-modal-ext-link", "a");

    const storage = new Map();
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Promise,
        escapeHtml: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
        showToast: () => {},
        formatTime: (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`,
        fetch: async () => ({ ok: true, async json() { return { videos: [] }; } }),
        localStorage: {
            getItem(k) { return storage.has(k) ? storage.get(k) : null; },
            setItem(k, v) { storage.set(k, String(v)); },
            removeItem(k) { storage.delete(k); },
        },
        document: {
            readyState: "complete",
            hidden: false,
            body: createMockElement("body", "body"),
            getElementById(id) { return elements.get(id) || null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        window: {},
    };
    sandbox.window = sandbox;
    sandbox.window.document = sandbox.document;
    sandbox.window.localStorage = sandbox.localStorage;
    sandbox.window.AudioPlayer = {
        videosCatalog: [],
        currentView: "spectacles",
        updateScrollBounds() {},
        restoreScrollPosition() {},
        updateCurrentTrackUI() {},
        updateDisplayedAlbumUI() {},
        renderPlayerTab() {},
        updatePlayStateUI() {},
    };
    sandbox.window.VideoAudioManager = { init() {} };
    sandbox.window.AudioFader = { fadeIn() {} };
    sandbox.VideoAudioManager = sandbox.window.VideoAudioManager;
    sandbox.AudioFader = sandbox.window.AudioFader;

    const hubPath = path.resolve(__dirname, "..", "frontend", "js", "player", "player_videos_hub.js");
    vm.runInNewContext(fs.readFileSync(hubPath, "utf-8"), sandbox, { filename: "player_videos_hub.js" });

    const playerPath = path.resolve(__dirname, "..", "frontend", "js", "video", "video_player.js");
    vm.runInNewContext(fs.readFileSync(playerPath, "utf-8"), sandbox, { filename: "video_player.js" });

    const ap = sandbox.window.AudioPlayer;
    ap.videosCatalog = [
        {
            id: "c1",
            artist: "Daft Punk",
            title: "Around The World",
            filename: "Around The World.mp4",
            rel_path: "Daft Punk/Around The World.mp4",
            video_type: "clip",
            is_concert: false,
            is_spectacle: false,
            duration: 240,
            height: 1080,
            mtime: 100,
        },
        {
            id: "k1",
            artist: "Pink Floyd",
            title: "Pulse Live",
            filename: "Pulse Live.mp4",
            rel_path: "Pink Floyd/Concerts/Pulse Live.mp4",
            video_type: "concert",
            is_concert: true,
            is_spectacle: false,
            duration: 5400,
            height: 1080,
            mtime: 200,
        },
        {
            id: "s1",
            artist: "Humoriste A",
            title: "Court Sketch",
            filename: "Court Sketch.mp4",
            rel_path: "Humoriste A/Spectacles/Court Sketch.mp4",
            video_type: "spectacle",
            is_concert: false,
            is_spectacle: true,
            duration: 1800,
            height: 1080,
            mtime: 300,
        },
        {
            id: "s2",
            artist: "Humoriste B",
            title: "Grand Gala Complet",
            filename: "Grand Gala Complet.mp4",
            rel_path: "Humoriste B/Spectacles/Grand Gala Complet.mp4",
            video_type: "spectacle",
            is_concert: false,
            is_spectacle: true,
            duration: 6200,
            height: 2160,
            mtime: 250,
        },
    ];

    // Test 1: Strict separation across the 3 grids & badge counts
    ap.updateVideoBadges();
    ap.renderVideosGrid();
    ap.renderConcertsGrid();
    ap.renderSpectaclesGrid();

    assert.strictEqual(elements.get("player-videos-total-badge").textContent, "1 clip");
    assert.strictEqual(elements.get("player-concerts-total-badge").textContent, "1 concert");
    assert.strictEqual(elements.get("player-spectacles-total-badge").textContent, "2 spectacles");

    const clipsHtml = elements.get("player-videos-grid").innerHTML;
    const concertsHtml = elements.get("player-concerts-grid").innerHTML;
    const spectaclesHtml = elements.get("player-spectacles-grid").innerHTML;

    assert.ok(clipsHtml.includes("Around The World"));
    assert.ok(!clipsHtml.includes("Pulse Live") && !clipsHtml.includes("Grand Gala Complet"));
    assert.ok(concertsHtml.includes("Pulse Live"));
    assert.ok(!concertsHtml.includes("Around The World") && !concertsHtml.includes("Grand Gala Complet"));
    assert.ok(spectaclesHtml.includes("Grand Gala Complet") && spectaclesHtml.includes("Court Sketch"));
    assert.ok(!spectaclesHtml.includes("Around The World") && !spectaclesHtml.includes("Pulse Live"));
    console.log("[PASS] Test 1: Strict separation of clip / concert / spectacle grids and badges");

    // Test 2: duration-desc sort uses `duration` field (Grand Gala Complet 6200s before Court Sketch 1800s)
    const idxLong = spectaclesHtml.indexOf("Grand Gala Complet");
    const idxShort = spectaclesHtml.indexOf("Court Sketch");
    assert.ok(idxLong >= 0 && idxShort >= 0 && idxLong < idxShort, "duration-desc must sort by `duration` descending");
    console.log("[PASS] Test 2: duration-desc sorts properly using `duration` field");

    // Test 3: Spectacle card badge & NO audio extraction button
    assert.ok(spectaclesHtml.includes("player-video-badge-spectacle"), "Spectacle card must display dedicated spectacle badge");
    assert.ok(!spectaclesHtml.includes("btn-extract-concert-audio") && !spectaclesHtml.includes("extract-audio"), "Spectacle card must not expose audio extraction button");
    console.log("[PASS] Test 3: Spectacle card badge present and audio extraction absent");

    // Test 4: video_player.js isLongFormVideo (true for concert & spectacle, false for clip)
    assert.strictEqual(sandbox.window.isLongFormVideo(ap.videosCatalog[0]), false);
    assert.strictEqual(sandbox.window.isLongFormVideo(ap.videosCatalog[1]), true);
    assert.strictEqual(sandbox.window.isLongFormVideo(ap.videosCatalog[2]), true);
    assert.strictEqual(sandbox.window._getVideoKind(ap.videosCatalog[2]), "spectacle");
    console.log("[PASS] Test 4: isLongFormVideo treats concert & spectacle as long-form (excluded from clip autoplay)");

    // Test 5: Editor video-mode UI (direct-video-export-btn visibility, cells[2] visible, [Spectacle] in select, isCurrentEditorItemVideo)
    runEditorRegressionTests();

    console.log("ALL VIDEO SPECTACLES UI ASSERTIONS PASSED");
}

function runEditorRegressionTests() {
    const elements = new Map();
    const reg = (id, tag = "div") => {
        const el = createMockElement(id, tag);
        el.value = "";
        el.options = [];
        el.children = [];
        el.appendChild = (child) => { el.options.push(child); el.children.push(child); };
        elements.set(id, el);
        return el;
    };

    reg("editor-video-mode-banner");
    reg("editor-group-album-name");
    reg("editor-year-genre-row");
    reg("edit-album-artist-label", "label");
    reg("edit-album-artist", "input").value = "Elvis";
    reg("musicbrainz-lookup-btn", "button");
    reg("musicbrainz-magic-tag-btn", "button");
    const directExportBtn = reg("direct-video-export-btn", "button");
    reg("open-export-modal-btn", "button");
    reg("th-track-num", "th");
    reg("th-track-artist", "th");
    reg("th-track-genre", "th");
    reg("th-track-title", "th");
    reg("editor-videos-count-badge", "span");
    const videosSelect = reg("editor-videos-select", "select");

    // Simulated 7-cell track row (matching createEditorTrackRow)
    const cells = Array.from({ length: 7 }, (_, i) => createMockElement(`td-${i}`, "td"));
    const titleInput = createMockElement("title-inp", "input");
    titleInput.value = "Elvis in Concert";
    const row = createMockElement("tr-0", "tr");
    row.children = cells;
    row.getAttribute = (k) => (k === "data-filename" ? "Elvis in Concert.mp4" : "");
    row.querySelector = (sel) => (sel === ".track-title-input" ? titleInput : null);

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        Date,
        fetch: async () => ({
            ok: true,
            async json() {
                return {
                    videos: [
                        { filepath: "C:/V/A/Spectacles/Show.mp4", artist: "Humoriste", title: "Show", video_type: "spectacle", is_spectacle: true, duration_str: "1:15:00" },
                        { filepath: "C:/V/B/Concerts/Live.mp4", artist: "Band", title: "Live", video_type: "concert", is_concert: true, duration_str: "1:30:00" },
                        { filepath: "C:/V/C/Clip.mp4", artist: "Pop", title: "Clip", video_type: "clip", duration_str: "3:40" },
                    ],
                };
            },
        }),
        document: {
            getElementById(id) { return elements.get(id) || null; },
            querySelector() { return null; },
            querySelectorAll(sel) {
                if (sel === "#tracks-table-body tr" || sel === "#tracks-table-body tr[data-filename]") return [row];
                return [];
            },
            createElement(tag) {
                const el = createMockElement("", tag);
                el.value = "";
                return el;
            },
        },
        window: {},
    };
    sandbox.window = sandbox;
    sandbox.window.document = sandbox.document;
    sandbox.window.fetch = sandbox.fetch;
    sandbox.window.currentAlbumPath = "C:/V/Elvis/Elvis in Concert.mp4";
    sandbox.window.isCollectionEditorMode = false;

    const statePath = path.resolve(__dirname, "..", "frontend", "js", "editor", "editor_state_and_suggest.js");
    vm.runInNewContext(fs.readFileSync(statePath, "utf-8"), sandbox, { filename: "editor_state_and_suggest.js" });

    // 1. direct-video-export-btn visible ONLY in "temp", hidden in "videos" and "collection"
    sandbox.window.editorSourceMode = "videos";
    sandbox.window.editorSubMode = "videos";
    sandbox.window.updateEditorVideoModeUI();
    assert.strictEqual(directExportBtn.style.display, "none", "direct-video-export-btn must be hidden in 'videos' mode");

    // 2. cells[2] (title) stays visible, cells[0,1,3,4] hidden
    assert.strictEqual(cells[0].style.display, "none");
    assert.strictEqual(cells[1].style.display, "none");
    assert.strictEqual(cells[2].style.display, "", "cells[2] (Titre) MUST remain visible in video mode");
    assert.strictEqual(cells[3].style.display, "none");
    assert.strictEqual(cells[4].style.display, "none");

    sandbox.window.editorSourceMode = "collection";
    sandbox.window.isCollectionEditorMode = true;
    sandbox.window.updateEditorVideoModeUI();
    assert.strictEqual(directExportBtn.style.display, "none", "direct-video-export-btn must be hidden in 'collection' mode");

    sandbox.window.editorSourceMode = "temp";
    sandbox.window.editorSubMode = "temp";
    sandbox.window.isCollectionEditorMode = false;
    sandbox.window.updateEditorVideoModeUI();
    assert.strictEqual(directExportBtn.style.display, "inline-flex", "direct-video-export-btn must be visible in 'temp' mode");

    // 3. isCurrentEditorItemVideo accepts "spectacle"
    sandbox.window.editorSubMode = "temp";
    sandbox.window.currentAlbumPath = "C:/Temp/Show";
    sandbox.window.currentAlbumManualType = "spectacle";
    assert.strictEqual(sandbox.window.isCurrentEditorItemVideo(), true);

    // 4. loadVideoLibraryForEditor shows [Spectacle], [Concert], [Clip]
    sandbox.window.loadVideoLibraryForEditor(true).then(() => {
        const texts = videosSelect.options.map((o) => o.textContent);
        assert.ok(texts.some((t) => t.startsWith("[Spectacle]")), "Select must display [Spectacle]");
        assert.ok(texts.some((t) => t.startsWith("[Concert]")), "Select must display [Concert]");
        assert.ok(texts.some((t) => t.startsWith("[Clip]")), "Select must display [Clip]");
    });

    // 5. Static source checks on tag_editor.js (thumbnail URL, no forced "video" in Auto, spectacles refresh)
    const tagEditorSrc = fs.readFileSync(
        path.resolve(__dirname, "..", "frontend", "js", "editor", "tag_editor.js"),
        "utf-8"
    );
    assert.ok(tagEditorSrc.includes("/api/videos/thumbnail?path="), "tag_editor.js must use /api/videos/thumbnail for video items");
    assert.ok(!tagEditorSrc.includes('currentAlbumManualType || (isVideoItem ? "video" : "auto")'), "tag_editor.js must not force 'video' in Auto mode");
    assert.ok(tagEditorSrc.includes("loadAndRenderSpectaclesCatalog(true)"), "tag_editor.js must refresh Spectacles catalog on save");

    console.log("[PASS] Test 5: Editor video-mode UI (button visibility, cells[2], thumbnail, [Spectacle], Auto save)");

    // Test 6: getBadgeInfoForType("spectacle") & updateEditorTypeToggleUI("spectacle", true) + Album/Single/Rip/Playlist reset
    {
        const uEls = new Map();
        const uReg = (id, tag = "button") => {
            const el = createMockElement(id, tag);
            el.classList = {
                _set: new Set(),
                toggle(c, f) { if (f) this._set.add(c); else this._set.delete(c); },
                contains(c) { return this._set.has(c); },
            };
            el._attrs = {};
            el.setAttribute = (k, v) => { el._attrs[k] = String(v); };
            el.getAttribute = (k) => el._attrs[k] || "";
            uEls.set(id, el);
            return el;
        };
        [
            "toggle-type-auto-btn",
            "toggle-type-album-btn",
            "toggle-type-single-btn",
            "toggle-type-rip-btn",
            "toggle-type-playlist-btn",
            "toggle-type-concert-btn",
            "toggle-type-spectacle-btn",
            "toggle-type-video-btn",
            "editor-type-dropdown-menu",
            "editor-type-selector-btn",
        ].forEach((id) => uReg(id));
        const lblEl = uReg("editor-type-current-label", "strong");
        const iconEl = uReg("editor-type-selector-icon", "span");

        const uSandbox = {
            console,
            addEventListener() {},
            document: {
                getElementById(id) { return uEls.get(id) || null; },
                addEventListener() {},
                scrollingElement: {},
                documentElement: {},
            },
            window: {},
        };
        uSandbox.window = uSandbox;
        uSandbox.window.document = uSandbox.document;
        uSandbox.window.addEventListener = () => {};
        uSandbox.window.getUiIconSvg = (name) => `<svg data-icon="${name}"></svg>`;

        const utilsPath = path.resolve(__dirname, "..", "frontend", "js", "core", "utils.js");
        vm.runInNewContext(fs.readFileSync(utilsPath, "utf-8"), uSandbox, { filename: "utils.js" });

        const specInfo = uSandbox.window.getBadgeInfoForType("spectacle");
        assert.strictEqual(specInfo.label, "SPECTACLE");
        assert.strictEqual(specInfo.class, "badge-spectacle");

        uSandbox.window.updateEditorTypeToggleUI("spectacle", true);
        assert.strictEqual(lblEl.textContent, "Spectacle");
        assert.strictEqual(iconEl.getAttribute("data-ui-icon"), "spectacles");
        assert.strictEqual(uEls.get("toggle-type-spectacle-btn").classList.contains("active"), true);
        assert.strictEqual(uEls.get("toggle-type-album-btn").classList.contains("active"), false);

        // Verify Album, Single, Rip, Playlist handlers in tag_editor.js all reset currentAlbumIsSpectacle & set editorAlbumTypeTouched
        const handlers = ["toggleAlbumBtn", "toggleSingleBtn", "toggleRipBtn", "togglePlaylistBtn", "toggleVideoBtn"];
        handlers.forEach((hName) => {
            const idx = tagEditorSrc.indexOf(`if (${hName})`);
            assert.ok(idx >= 0, `Missing handler ${hName}`);
            const snippet = tagEditorSrc.slice(idx, idx + 450);
            assert.ok(snippet.includes("window.editorAlbumTypeTouched = true"), `${hName} must set editorAlbumTypeTouched = true`);
            assert.ok(snippet.includes("window.currentAlbumIsSpectacle = false"), `${hName} must reset currentAlbumIsSpectacle = false`);
        });
        console.log("[PASS] Test 6: getBadgeInfoForType('spectacle'), updateEditorTypeToggleUI(), and type button resets");
    }
}

runTests();
