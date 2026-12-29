const { app, BrowserWindow, ipcMain, session, nativeImage } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const http = require('http');
const youtubeAuth = require('../youtube_auth');
const { createThumbarBitmap, buildThumbarIcons, createTrayAndMiniPlayerController } = require('../electron_tray_mini');

const PORT = 8031;

// Isolation totale des données utilisateur pendant les tests (backend + Electron userData)
const testSandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstash-test-core-'));
const testConfigDir = path.join(testSandboxRoot, 'config');
const testTempDir = path.join(testSandboxRoot, 'temp_downloads');
const testUserDataDir = path.join(testSandboxRoot, 'electron_userdata');
fs.mkdirSync(testConfigDir, { recursive: true });
fs.mkdirSync(testTempDir, { recursive: true });
fs.mkdirSync(testUserDataDir, { recursive: true });
// Pré-écrire un config.json isolé pour empêcher tout repli vers le config.json réel de l'utilisateur
fs.writeFileSync(path.join(testConfigDir, 'config.json'), JSON.stringify({
    library_dir: '',
    video_library_dir: '',
    video_export_dir: '',
    first_run_completed: true
}, null, 2), 'utf-8');
app.setPath('userData', testUserDataDir);

function cleanupSandbox() {
    try {
        fs.rmSync(testSandboxRoot, { recursive: true, force: true });
    } catch (_) {
        // Retry silencieux si un handle Windows se libère légèrement après la sortie
    }
}

function waitForServer(port, maxTries = 30) {
    return new Promise((resolve, reject) => {
        let count = 0;
        const check = () => {
            count++;
            const req = http.get(`http://127.0.0.1:${port}/api/config`, (res) => {
                if (res.statusCode === 200) resolve();
                else retry();
            });
            req.on('error', retry);
            req.setTimeout(500, () => { req.destroy(); retry(); });
        };
        const retry = () => {
            if (count >= maxTries) reject(new Error('Serveur non prêt'));
            else setTimeout(check, 300);
        };
        check();
    });
}

app.whenReady().then(async () => {
    console.log('[Test Core Modules] Démarrage du backend Python (sandbox isolé)...');
    const projectRoot = path.resolve(__dirname, '..');
    const bundledPython = path.join(projectRoot, 'python_runtime', 'python.exe');
    const pythonCmd = fs.existsSync(bundledPython) ? bundledPython : 'python';
    const pyProcess = spawn(pythonCmd, ['-m', 'uvicorn', 'backend.app:app', '--port', String(PORT), '--log-level', 'warning'], {
        cwd: projectRoot,
        env: Object.assign({}, process.env, {
            PYTHONUNBUFFERED: '1',
            SOUNDSTASH_CONFIG_DIR: testConfigDir,
            SOUNDSTASH_TEMP_DIR: testTempDir
        })
    });

    pyProcess.stderr.on('data', d => {
        const txt = d.toString();
        if (txt.includes('ERROR')) console.error('[PY ERROR]', txt.trim());
    });

    try {
        await waitForServer(PORT);
        console.log('[Test Core Modules] Serveur FastAPI connecté.');

        ipcMain.handle('is-fullscreen', () => false);
        ipcMain.handle('set-display-wake-lock', () => ({ active: false }));
        ipcMain.handle('yt-auth:open-login', async () => ({
            ok: false,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: true,
            reason: 'test_stub'
        }));
        ipcMain.handle('yt-auth:refresh-cookies', async () => {
            return youtubeAuth.refreshYouTubeCookies({ electron: { app, BrowserWindow, session }, timeoutMs: 3000 });
        });
        ipcMain.handle('yt-auth:clear-session', async () => {
            return youtubeAuth.clearYouTubeSession({ electron: { app, session } });
        });
        ipcMain.handle('tray:set-settings', (ev, opts) => ({
            minimizeToTray: Boolean(opts && opts.minimizeToTray),
            lang: (opts && opts.lang) || 'auto'
        }));
        ipcMain.handle('mini-player:toggle', () => ({ open: true }));
        ipcMain.handle('mini-player:close', () => ({ open: false }));
        ipcMain.handle('window:show-main', () => ({ shown: true }));
        ipcMain.handle('open-folder', (ev, targetPath) => ({
            success: true,
            ok: true,
            path: String(targetPath || ''),
            stub: true
        }));

        // Vérification directe côté Main de la génération des bitmaps RGBA pour setThumbarButtons
        let thumbarCheck = { ok: false, sizes: {} };
        try {
            const icons = buildThumbarIcons(nativeImage);
            const kinds = ['play', 'pause', 'prev', 'next'];
            let allValid = true;
            for (const k of kinds) {
                const raw = createThumbarBitmap(k, 24);
                const img = icons[k];
                const sz = img ? img.getSize() : { width: 0, height: 0 };
                thumbarCheck.sizes[k] = `${sz.width}x${sz.height}`;
                if (!raw || raw.buffer.length !== 24 * 24 * 4 || !img || img.isEmpty() || sz.width !== 24 || sz.height !== 24) {
                    allValid = false;
                }
            }
            thumbarCheck.ok = allValid;
        } catch (tbErr) {
            thumbarCheck.error = tbErr.message;
        }

        // Vérification directe côté Main de l'absence de références orphelines dans main.js (Lot 4 -> electron_tray_mini.js)
        let mainOrphanCheck = { ok: false, found: [], parseOk: false };
        try {
            const mainSrc = fs.readFileSync(path.join(projectRoot, 'main.js'), 'utf-8');
            new Function('require', 'module', 'exports', '__dirname', '__filename', mainSrc);
            mainOrphanCheck.parseOk = true;
            const strippedMain = mainSrc
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
            const removedSymbols = ['currentMediaState', 'THUMBAR_ICONS', 'toggleWindow', 'trackIcon', 'trackLabel', 'menuItems', 'contextMenu'];
            const found = removedSymbols.filter(sym => new RegExp(`\\b${sym}\\b`).test(strippedMain));
            mainOrphanCheck.found = found;
            mainOrphanCheck.ok = found.length === 0;
        } catch (mErr) {
            mainOrphanCheck.error = mErr.message;
        }

        // Vérification directe côté Main : bascule exclusive Fenêtre Principale <-> Mini-Lecteur,
        // réduction dans le Tray (hideMainToTray) et non-régénération Tray/Thumbar sur currentTime
        let trayMiniBehaviorCheck = { ok: false };
        try {
            let mainVisible = true;
            let mainMinimized = false;
            let thumbarCalls = 0;
            let menuCalls = 0;
            let tooltipCalls = 0;
            let miniInstances = [];
            let trayInstances = [];

            const mockMainWin = {
                isDestroyed: () => false,
                isVisible: () => mainVisible,
                isMinimized: () => mainMinimized,
                hide: () => { mainVisible = false; },
                show: () => { mainVisible = true; },
                restore: () => { mainMinimized = false; },
                focus: () => {},
                setThumbarButtons: () => { thumbarCalls += 1; },
                webContents: { send: () => {} },
            };
            class MockTray {
                constructor() { this.handlers = {}; trayInstances.push(this); }
                setToolTip() { tooltipCalls += 1; }
                setContextMenu() { menuCalls += 1; }
                on(ev, cb) { this.handlers[ev] = cb; }
                destroy() {}
            }
            class MockMiniWindow {
                constructor() {
                    this.destroyed = false;
                    this.visible = false;
                    this.handlers = {};
                    this.webContents = { send: () => {}, on: () => {} };
                    miniInstances.push(this);
                }
                isDestroyed() { return this.destroyed; }
                isVisible() { return this.visible; }
                show() { this.visible = true; }
                focus() {}
                close() { this.visible = false; this.destroyed = true; if (this.handlers.closed) this.handlers.closed(); }
                destroy() { this.visible = false; this.destroyed = true; }
                getBounds() { return { x: 100, y: 100, width: 360, height: 112 }; }
                removeAllListeners() {}
                on(ev, cb) { this.handlers[ev] = cb; }
                once(ev, cb) { this.handlers[ev] = cb; }
                loadURL() { if (this.handlers['ready-to-show']) this.handlers['ready-to-show'](); }
            }
            const ctrl = createTrayAndMiniPlayerController({
                BrowserWindow: MockMiniWindow,
                Menu: { buildFromTemplate: (tpl) => tpl },
                Tray: MockTray,
                nativeImage,
                screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
                ipcMain: { handle: () => {}, on: () => {} },
                getMainWindow: () => mockMainWin,
                getServerPort: () => PORT,
                getAppIconPath: () => path.join(projectRoot, 'build', 'icon.ico'),
                getEffectiveLang: () => 'fr',
                getUserDataPath: () => testUserDataDir,
                onRequestQuit: () => {},
                onSettingsChanged: () => {},
            });

            // 1. hideMainToTray crée le Tray et masque la fenêtre principale
            const hidOk = ctrl.hideMainToTray();
            const afterHideMainVisible = mainVisible;
            const trayCreated = trayInstances.length === 1;

            // 2. showMainWindow restaure la fenêtre principale
            ctrl.showMainWindow();
            const afterShowMainVisible = mainVisible;

            // 3. openMiniPlayer affiche le Mini-lecteur ET masque immédiatement la fenêtre principale (strictement exclusif)
            ctrl.openMiniPlayer();
            const afterOpenMiniOpen = ctrl.getDiagnostics().isMiniOpen;
            const afterOpenMainVisible = mainVisible;

            // 4. showMainWindow ferme le Mini-lecteur ET réaffiche la fenêtre principale
            ctrl.showMainWindow();
            const afterRestoreMiniOpen = ctrl.getDiagnostics().isMiniOpen;
            const afterRestoreMainVisible = mainVisible;

            // 5. openMiniPlayer puis closeMiniPlayer (✕) : ferme le Mini-lecteur et laisse l'app en Tray (main reste masquée)
            ctrl.openMiniPlayer();
            ctrl.closeMiniPlayer();
            const afterCloseMiniOpen = ctrl.getDiagnostics().isMiniOpen;
            const afterCloseMainVisible = mainVisible;

            // 6. Perf timeupdate : 5 avancées de currentTime seules ne doivent déclencher AUCUN appel Win32 Thumbar/Tray
            ctrl.updatePlaybackState({ title: 'Song A', artist: 'Artist A', isPlaying: true, isRadio: false, currentTime: 10, duration: 200 });
            const thumbarBefore = thumbarCalls;
            const menuBefore = menuCalls;
            const tooltipBefore = tooltipCalls;
            for (let t = 11; t <= 15; t++) {
                ctrl.updatePlaybackState({ title: 'Song A', artist: 'Artist A', isPlaying: true, isRadio: false, currentTime: t, duration: 200 });
            }
            const noSpuriousUpdates = (thumbarCalls === thumbarBefore && menuCalls === menuBefore && tooltipCalls === tooltipBefore);

            ctrl.destroyAll();

            trayMiniBehaviorCheck = {
                ok: Boolean(
                    hidOk && !afterHideMainVisible && trayCreated &&
                    afterShowMainVisible &&
                    afterOpenMiniOpen && !afterOpenMainVisible &&
                    !afterRestoreMiniOpen && afterRestoreMainVisible &&
                    !afterCloseMiniOpen && !afterCloseMainVisible &&
                    noSpuriousUpdates
                ),
                hidOk, afterHideMainVisible, trayCreated, afterShowMainVisible,
                afterOpenMiniOpen, afterOpenMainVisible,
                afterRestoreMiniOpen, afterRestoreMainVisible,
                afterCloseMiniOpen, afterCloseMainVisible,
                noSpuriousUpdates,
                deltas: { thumbar: thumbarCalls - thumbarBefore, menu: menuCalls - menuBefore, tooltip: tooltipCalls - tooltipBefore }
            };
        } catch (tmErr) {
            trayMiniBehaviorCheck = { ok: false, error: tmErr.message };
        }

        const win = new BrowserWindow({
            width: 1280,
            height: 800,
            show: false,
            enableLargerThanScreen: true,
            webPreferences: {
                preload: path.join(projectRoot, 'preload.js'),
                nodeIntegration: false,
                contextIsolation: true
            }
        });

        ipcMain.on('minimize-to-tray', (event, opts) => {
            if (win && !win.isDestroyed()) {
                win.webContents.executeJavaScript(`window.__TEST_MINIMIZE_IPC_PAYLOAD__ = ${JSON.stringify(opts || {})};`).catch(() => {});
            }
        });

        const consoleErrors = [];
        win.webContents.on('console-message', (event, level, message, line, sourceId) => {
            console.log(`[RENDERER L${level}] ${message} (${sourceId}:${line})`);
            if (level >= 3) {
                consoleErrors.push({ message, line, sourceId });
            }
        });

        await win.loadURL(`http://127.0.0.1:${PORT}/`);
        await win.webContents.executeJavaScript(`window.__TEST_THUMBAR_CHECK__ = ${JSON.stringify(thumbarCheck)}; window.__TEST_MAIN_ORPHAN_CHECK__ = ${JSON.stringify(mainOrphanCheck)}; window.__TEST_TRAY_MINI_BEHAVIOR__ = ${JSON.stringify(trayMiniBehaviorCheck)};`);
        // Attendre l'initialisation du DOM et des composants
        const testsDir = path.join(__dirname, 'tests_electron');
        const testFiles = fs.readdirSync(testsDir)
            .filter(f => f.endsWith('.js'))
            .sort((a, b) => a.localeCompare(b, 'en'));
        const clientScript = testFiles
            .map(f => fs.readFileSync(path.join(testsDir, f), 'utf-8'))
            .join('');
        const testResults = await win.webContents.executeJavaScript(clientScript);

        // Tests géométriques réels multi-résolutions de l'Atelier (1024×768, 1440×900, 2560×1080)
        const setViewportForTest = async (w, h) => {
            win.setContentSize(w, h);
            win.webContents.enableDeviceEmulation({
                screenPosition: 'desktop',
                screenSize: { width: w, height: h },
                viewPosition: { x: 0, y: 0 },
                deviceScaleFactor: 1,
                viewSize: { width: w, height: h },
                scale: 1
            });
            await new Promise(r => setTimeout(r, 120));
        };

        const restoreViewportAfterTest = async () => {
            try { win.webContents.disableDeviceEmulation(); } catch (_) {}
            win.setContentSize(1280, 800);
            await win.webContents.executeJavaScript(`
                if (typeof window.closeWorkshopDrawer === 'function') window.closeWorkshopDrawer();
            `).catch(() => {});
            await new Promise(r => setTimeout(r, 80));
        };

        const measureAtelierAtViewport = async (w, h) => {
            await setViewportForTest(w, h);
            return await win.webContents.executeJavaScript(`(async () => {
                if (typeof window.openWorkshopDrawer === 'function') window.openWorkshopDrawer('tab-export');
                await new Promise(r => setTimeout(r, 80));

                const tabs = ['tab-export', 'tab-search', 'tab-download', 'tab-cd-rip', 'tab-editor'];
                const tabOverflow = {};
                const tabBounds = {};
                for (const tid of tabs) {
                    if (typeof window.switchWorkflowTab === 'function') window.switchWorkflowTab(tid);
                    await new Promise(r => setTimeout(r, 40));
                    const pane = document.getElementById(tid);
                    const drawerBody = document.getElementById('workshop-drawer-body');
                    const docOverflow = document.documentElement.scrollWidth <= (window.innerWidth + 1);
                    const bodyOverflow = drawerBody ? (drawerBody.scrollWidth <= drawerBody.clientWidth + 2) : true;
                    tabOverflow[tid] = {
                        docOverflow,
                        bodyOverflow,
                        docScrollW: document.documentElement.scrollWidth,
                        innerW: window.innerWidth,
                        bodyScrollW: drawerBody ? drawerBody.scrollWidth : 0,
                        bodyClientW: drawerBody ? drawerBody.clientWidth : 0
                    };
                    if (pane) {
                        const r = pane.getBoundingClientRect();
                        tabBounds[tid] = { width: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right) };
                    }
                }

                // Revenir sur Export USB pour les mesures détaillées 2 colonnes / 1 colonne / CTA
                if (typeof window.switchWorkflowTab === 'function') window.switchWorkflowTab('tab-export');
                await new Promise(r => setTimeout(r, 60));

                const drawerEl = document.getElementById('workshop-drawer');
                const shell = document.querySelector('#tab-export .usb-export-shell');
                const leftCol = document.getElementById('usb-export-col-left');
                const rightCol = document.getElementById('usb-export-col-right');
                const launchBtn = document.getElementById('export-launch-btn');
                const headerInner = document.querySelector('.workshop-drawer-header-inner');

                const drawerR = drawerEl ? drawerEl.getBoundingClientRect() : null;
                const shellR = shell ? shell.getBoundingClientRect() : null;
                const leftR = leftCol ? leftCol.getBoundingClientRect() : null;
                const rightR = rightCol ? rightCol.getBoundingClientRect() : null;
                const btnR = launchBtn ? launchBtn.getBoundingClientRect() : null;
                const hdrR = headerInner ? headerInner.getBoundingClientRect() : null;

                return {
                    innerWidth: window.innerWidth,
                    innerHeight: window.innerHeight,
                    tabOverflow,
                    tabBounds,
                    drawerRect: drawerR ? { left: Math.round(drawerR.left), right: Math.round(drawerR.right), width: Math.round(drawerR.width) } : null,
                    shellRect: shellR ? { left: Math.round(shellR.left), right: Math.round(shellR.right), width: Math.round(shellR.width) } : null,
                    leftRect: leftR ? { left: Math.round(leftR.left), right: Math.round(leftR.right), top: Math.round(leftR.top), bottom: Math.round(leftR.bottom), width: Math.round(leftR.width) } : null,
                    rightRect: rightR ? { left: Math.round(rightR.left), right: Math.round(rightR.right), top: Math.round(rightR.top), bottom: Math.round(rightR.bottom), width: Math.round(rightR.width) } : null,
                    btnWidth: btnR ? Math.round(btnR.width) : 0,
                    headerInnerWidth: hdrR ? Math.round(hdrR.width) : 0
                };
            })()`);
        };

        try {
            const m1024 = await measureAtelierAtViewport(1024, 768);
            const m1440 = await measureAtelierAtViewport(1440, 900);
            const m2560 = await measureAtelierAtViewport(2560, 1080);

            const noOverflowAll = [m1024, m1440, m2560].every(m =>
                Object.values(m.tabOverflow).every(v => v.docOverflow && v.bodyOverflow)
            );
            testResults.push({
                name: 'Atelier Responsive — Aucun débordement horizontal sur 1024×768, 1440×900 et 2560×1080 (4 onglets)',
                pass: noOverflowAll,
                details: noOverflowAll ? '' : JSON.stringify({ m1024: m1024.tabOverflow, m1440: m1440.tabOverflow, m2560: m2560.tabOverflow })
            });

            const leftMargin2560 = m2560.shellRect ? m2560.shellRect.left : -1;
            const rightMargin2560 = m2560.shellRect ? (m2560.innerWidth - m2560.shellRect.right) : -1;
            const drawerLeft2560 = m2560.drawerRect ? m2560.drawerRect.left : -1;
            const drawerRight2560 = m2560.drawerRect ? (m2560.innerWidth - m2560.drawerRect.right) : -1;
            const drawerCapped2560 = Boolean(
                m2560.drawerRect &&
                m2560.drawerRect.width <= 1460 &&
                Math.abs(drawerLeft2560 - drawerRight2560) <= 30
            );
            const centered2560 = Boolean(
                drawerCapped2560 &&
                m2560.shellRect &&
                m2560.shellRect.width <= 1460 &&
                Math.abs(leftMargin2560 - rightMargin2560) <= 30 &&
                m2560.headerInnerWidth <= 1460
            );
            const twoCols2560 = Boolean(
                m2560.leftRect && m2560.rightRect &&
                m2560.rightRect.left >= m2560.leftRect.right - 2 &&
                m2560.btnWidth > 0 && m2560.btnWidth <= 650
            );
            const twoCols1440 = Boolean(
                m1440.leftRect && m1440.rightRect &&
                m1440.rightRect.left >= m1440.leftRect.right - 2
            );
            testResults.push({
                name: 'Atelier Responsive (2560×1080 & 1440×900) — Panneau #workshop-drawer plafonné & centré (<=1460px), Export USB 2 colonnes & CTA borné',
                pass: centered2560 && twoCols2560 && twoCols1440,
                details: (centered2560 && twoCols2560 && twoCols1440) ? '' : JSON.stringify({
                    drawerCapped2560, centered2560, twoCols2560, twoCols1440,
                    drawer2560: m2560.drawerRect, drawerLeft2560, drawerRight2560,
                    leftMargin2560, rightMargin2560,
                    shell2560: m2560.shellRect, left2560: m2560.leftRect, right2560: m2560.rightRect, btnWidth2560: m2560.btnWidth, hdr2560: m2560.headerInnerWidth
                })
            });

            const stacked1024 = Boolean(
                m1024.leftRect && m1024.rightRect &&
                m1024.rightRect.top >= m1024.leftRect.bottom - 2
            );
            testResults.push({
                name: 'Atelier Responsive (1024×768) — Export USB empilé proprement en 1 colonne sans chevauchement',
                pass: stacked1024,
                details: stacked1024 ? '' : JSON.stringify({ left1024: m1024.leftRect, right1024: m1024.rightRect })
            });

            // Mesures géométriques multi-résolutions de la modale Paramètres (#settings-modal : 1024×768, 1440×900, 2560×1080 et <=820px)
            const measureSettingsModalAtViewport = async (w, h) => {
                await win.webContents.executeJavaScript(`if (typeof window.closeWorkshopDrawer === 'function') window.closeWorkshopDrawer();`).catch(() => {});
                await setViewportForTest(w, h);
                return await win.webContents.executeJavaScript(`(async () => {
                    if (typeof window.openSettingsModal === 'function') window.openSettingsModal('libraries');
                    await new Promise(r => setTimeout(r, 60));

                    const modal = document.getElementById('settings-modal');
                    const nav = document.getElementById('settings-subtabs-nav');
                    const body = document.getElementById('settings-modal-body');
                    const footer = modal ? modal.querySelector('.settings-modal-footer') : null;
                    const btns = nav ? Array.from(nav.querySelectorAll('.settings-subtab-btn')) : [];

                    const sections = ['subtab-libraries', 'subtab-audio', 'subtab-downloads', 'subtab-remote', 'subtab-appearance', 'subtab-maintenance'];
                    let anyHorizontalOverflow = false;
                    for (const sec of sections) {
                        window.switchSettingsSubtab(sec);
                        await new Promise(r => setTimeout(r, 20));
                        if (document.documentElement.scrollWidth > window.innerWidth + 1) anyHorizontalOverflow = true;
                        if (body && body.scrollWidth > body.clientWidth + 2) anyHorizontalOverflow = true;
                    }
                    window.switchSettingsSubtab('subtab-appearance');
                    await new Promise(r => setTimeout(r, 20));
                    const langSelect = document.getElementById('cfg-language');
                    const langWidth = langSelect ? Math.round(langSelect.getBoundingClientRect().width) : 0;

                    window.switchSettingsSubtab('subtab-libraries');

                    const mR = modal ? modal.getBoundingClientRect() : null;
                    const nR = nav ? nav.getBoundingClientRect() : null;
                    const bR = body ? body.getBoundingClientRect() : null;
                    const fR = footer ? footer.getBoundingClientRect() : null;
                    const maxBtnHeight = btns.reduce((acc, b) => Math.max(acc, Math.round(b.getBoundingClientRect().height)), 0);
                    const truncatedSidebarLabels = btns
                        .map(b => {
                            const lbl = b.querySelector('span:not(.ui-icon)');
                            const btnTrunc = b.scrollWidth > b.clientWidth + 1;
                            const lblTrunc = lbl ? (lbl.scrollWidth > lbl.clientWidth + 1) : false;
                            return (btnTrunc || lblTrunc) ? {
                                tab: b.getAttribute('data-subtab'),
                                text: (lbl ? lbl.textContent : b.textContent || '').trim(),
                                btnScrollW: b.scrollWidth,
                                btnClientW: b.clientWidth,
                                lblScrollW: lbl ? lbl.scrollWidth : 0,
                                lblClientW: lbl ? lbl.clientWidth : 0
                            } : null;
                        })
                        .filter(Boolean);

                    window.closeSettingsModal();
                    return {
                        innerW: window.innerWidth,
                        innerH: window.innerHeight,
                        anyHorizontalOverflow,
                        maxBtnHeight,
                        langWidth,
                        truncatedSidebarLabels,
                        modalRect: mR ? { left: Math.round(mR.left), right: Math.round(mR.right), width: Math.round(mR.width), bottom: Math.round(mR.bottom) } : null,
                        navRect: nR ? { left: Math.round(nR.left), right: Math.round(nR.right), top: Math.round(nR.top), bottom: Math.round(nR.bottom), width: Math.round(nR.width) } : null,
                        bodyRect: bR ? { left: Math.round(bR.left), right: Math.round(bR.right), top: Math.round(bR.top), bottom: Math.round(bR.bottom), width: Math.round(bR.width) } : null,
                        footerRect: fR ? { top: Math.round(fR.top), bottom: Math.round(fR.bottom) } : null
                    };
                })()`);
            };

            const s1024 = await measureSettingsModalAtViewport(1024, 768);
            const s1440 = await measureSettingsModalAtViewport(1440, 900);
            const s2560 = await measureSettingsModalAtViewport(2560, 1080);
            const s760 = await measureSettingsModalAtViewport(760, 768);

            const desktopSettingsOk = [s1024, s1440, s2560].every(s =>
                s.modalRect &&
                s.modalRect.width <= 1100 &&
                Math.abs(s.modalRect.left - (s.innerW - s.modalRect.right)) <= 30 &&
                s.navRect && s.bodyRect &&
                s.bodyRect.left >= s.navRect.right - 2 &&
                s.maxBtnHeight > 0 && s.maxBtnHeight <= 48 &&
                Array.isArray(s.truncatedSidebarLabels) && s.truncatedSidebarLabels.length === 0 &&
                s.langWidth >= 380 &&
                s.footerRect && s.footerRect.bottom <= s.innerH &&
                !s.anyHorizontalOverflow
            );
            const compactSettingsOk = Boolean(
                s760.navRect && s760.bodyRect &&
                s760.bodyRect.top >= s760.navRect.bottom - 2 &&
                !s760.anyHorizontalOverflow
            );
            testResults.push({
                name: 'Paramètres Responsive (760, 1024, 1440, 2560) — Barre latérale 232px sans troncature, #cfg-language >=380px, <=1100px centré, footer visible & 0 overflow',
                pass: desktopSettingsOk && compactSettingsOk,
                details: (desktopSettingsOk && compactSettingsOk) ? '' : JSON.stringify({ s1024, s1440, s2560, s760 })
            });

            // Mesures géométriques multi-résolutions du Manuel v8.0 (#user-guide-modal) et du Guide de découverte (#startup-guide-modal)
            const measureDocsModalsAtViewport = async (w, h) => {
                await setViewportForTest(w, h);
                return await win.webContents.executeJavaScript(`(async () => {
                    window.openUserGuideModal();
                    await new Promise(r => setTimeout(r, 50));
                    const ug = document.getElementById('user-guide-modal');
                    const ugNav = document.getElementById('user-guide-sidebar');
                    const ugBody = document.getElementById('user-guide-content');
                    const ugFooter = ug ? ug.querySelector('.user-guide-footer') : null;
                    const ugBtns = ugNav ? Array.from(ugNav.querySelectorAll('.guide-nav-item')) : [];
                    const ugR = ug ? ug.getBoundingClientRect() : null;
                    const ugNavR = ugNav ? ugNav.getBoundingClientRect() : null;
                    const ugBodyR = ugBody ? ugBody.getBoundingClientRect() : null;
                    const ugFooterR = ugFooter ? ugFooter.getBoundingClientRect() : null;
                    const ugOverflow = (document.documentElement.scrollWidth > window.innerWidth + 1) ||
                        (ugBody ? ugBody.scrollWidth > ugBody.clientWidth + 2 : false);
                    const ugTrunc = ugBtns.filter(b => {
                        const sp = b.querySelector('span:not(.ui-icon)');
                        return (b.scrollWidth > b.clientWidth + 1) || (sp && sp.scrollWidth > sp.clientWidth + 1);
                    }).length;
                    window.closeUserGuideModal();
                    await new Promise(r => setTimeout(r, 40));

                    window.openStartupGuideModal(0);
                    await new Promise(r => setTimeout(r, 50));
                    const sg = document.getElementById('startup-guide-modal');
                    const sgBody = document.getElementById('startup-guide-body');
                    const sgFooter = sg ? sg.querySelector('.startup-guide-footer') : null;
                    let sgOverflow = false;
                    const sgTipHeights = [];
                    let sgTipInlineOk = true;
                    for (let i = 0; i < 6; i++) {
                        window.goToStartupGuideSlide(i);
                        if (document.documentElement.scrollWidth > window.innerWidth + 1) sgOverflow = true;
                        if (sgBody && sgBody.scrollWidth > sgBody.clientWidth + 2) sgOverflow = true;
                        const activeSlide = document.querySelector('#startup-guide-slides .startup-guide-slide.active');
                        const tipEl = activeSlide ? activeSlide.querySelector('.startup-guide-tip') : null;
                        const tipStrong = tipEl ? tipEl.querySelector('strong') : null;
                        const tipTextSpan = tipEl ? tipEl.querySelector('.startup-guide-tip-text > span') : null;
                        if (tipEl) sgTipHeights.push(Math.round(tipEl.getBoundingClientRect().height));
                        if (tipStrong && tipTextSpan) {
                            const sR = tipStrong.getBoundingClientRect();
                            const tR = tipTextSpan.getBoundingClientRect();
                            if (Math.abs(tR.top - sR.top) > 6) sgTipInlineOk = false;
                        }
                    }
                    const sgR = sg ? sg.getBoundingClientRect() : null;
                    const sgFooterR = sgFooter ? sgFooter.getBoundingClientRect() : null;
                    window.closeStartupGuideModal();

                    return {
                        innerW: window.innerWidth,
                        innerH: window.innerHeight,
                        ugOverflow,
                        ugTrunc,
                        ugRect: ugR ? { left: Math.round(ugR.left), right: Math.round(ugR.right), width: Math.round(ugR.width) } : null,
                        ugNavRect: ugNavR ? { right: Math.round(ugNavR.right), bottom: Math.round(ugNavR.bottom) } : null,
                        ugBodyRect: ugBodyR ? { left: Math.round(ugBodyR.left), top: Math.round(ugBodyR.top) } : null,
                        ugFooterBottom: ugFooterR ? Math.round(ugFooterR.bottom) : 0,
                        sgOverflow,
                        sgTipHeights,
                        sgTipInlineOk,
                        sgRect: sgR ? { left: Math.round(sgR.left), right: Math.round(sgR.right), width: Math.round(sgR.width) } : null,
                        sgFooterBottom: sgFooterR ? Math.round(sgFooterR.bottom) : 0
                    };
                })()`);
            };

            const d1024 = await measureDocsModalsAtViewport(1024, 768);
            const d1440 = await measureDocsModalsAtViewport(1440, 900);
            const d2560 = await measureDocsModalsAtViewport(2560, 1080);
            const d760 = await measureDocsModalsAtViewport(760, 768);

            const sgTipsConsistentDesktop = [d1440, d2560].every(d =>
                d.sgTipInlineOk &&
                Array.isArray(d.sgTipHeights) && d.sgTipHeights.length === 6 &&
                Math.max(...d.sgTipHeights) <= 44 &&
                Math.abs(d.sgTipHeights[5] - d.sgTipHeights[0]) <= 6
            );

            const docsDesktopOk = [d1024, d1440, d2560].every(d =>
                d.ugRect && d.ugRect.width <= 1100 &&
                Math.abs(d.ugRect.left - (d.innerW - d.ugRect.right)) <= 30 &&
                d.ugNavRect && d.ugBodyRect && d.ugBodyRect.left >= d.ugNavRect.right - 2 &&
                d.ugTrunc === 0 && !d.ugOverflow && d.ugFooterBottom <= d.innerH &&
                d.sgRect && d.sgRect.width <= 900 &&
                Math.abs(d.sgRect.left - (d.innerW - d.sgRect.right)) <= 30 &&
                d.sgTipInlineOk && !d.sgOverflow && d.sgFooterBottom <= d.innerH
            ) && sgTipsConsistentDesktop;
            const docsCompactOk = Boolean(
                d760.ugNavRect && d760.ugBodyRect &&
                d760.ugBodyRect.top >= d760.ugNavRect.bottom - 2 &&
                !d760.ugOverflow && !d760.sgOverflow
            );
            testResults.push({
                name: 'Manuel v8.0 & Guide de découverte Responsive (760, 1024, 1440, 2560) — Centrés, 0 troncature sommaire, 0 overflow & empilé <=820px',
                pass: docsDesktopOk && docsCompactOk,
                details: (docsDesktopOk && docsCompactOk) ? '' : JSON.stringify({ d1024, d1440, d2560, d760 })
            });
        } finally {
            await restoreViewportAfterTest();
        }

        console.log('\n=== RÉSULTATS DES TESTS DU SOCLE CORE JS ===');
        let failedCount = 0;
        testResults.forEach(t => {
            if (t.pass) {
                console.log(`  ✓ [PASS] ${t.name}`);
            } else {
                console.error(`  ✗ [FAIL] ${t.name} (Détails: ${t.details})`);
                failedCount++;
            }
        });

        if (consoleErrors.length > 0) {
            console.log('\n=== ERREURS CONSOLE DÉTECTÉES ===');
            consoleErrors.forEach(e => console.error(`  [CONSOLE ERROR] ${e.message}`));
        } else {
            console.log('\n  ✓ Aucune erreur console JavaScript pendant le chargement.');
        }

        console.log(`\nBILAN : ${testResults.length - failedCount}/${testResults.length} tests réussis.`);

        if (failedCount === 0 && consoleErrors.length === 0) {
            console.log('=== SUCCÈS INTÉGRAL ÉTAPE 2 : 100% VALIDE ===');
            process.exitCode = 0;
        } else {
            console.error('=== ÉCHEC : Certains tests ont échoué ===');
            process.exitCode = 1;
        }

    } catch (err) {
        console.error('[TEST CRASH]', err);
        process.exitCode = 1;
    } finally {
        try { pyProcess.kill(); } catch (_) {}
        await new Promise(r => setTimeout(r, 350));
        cleanupSandbox();
        app.quit();
    }
});

process.on('exit', cleanupSandbox);
