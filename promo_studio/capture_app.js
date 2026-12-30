'use strict';

/**
 * SoundStash Promo Studio - Moteur de capture generique (Electron 1920x1080)
 * Usage :
 *   electron promo_studio/capture_app.js [--storyboard promo_studio/storyboard.json] [--only id1,id2] [--port 8000]
 *
 * Securite :
 * - Strictement lecture seule sur la bibliotheque musicale utilisateur.
 * - Audio coupe (muted) pendant toute la session.
 * - Isolation userData temporaire (n'altere pas window-state.json ni la session utilisateur).
 * - Les fichiers presents dans promo_studio/assets/custom/<id>.(mp4|png|jpg) sont prioritaires et jamais ecrases.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { once } = require('events');

const STUDIO_DIR = __dirname;
const PROJECT_ROOT = path.resolve(STUDIO_DIR, '..');
const CAPTURED_DIR = path.join(STUDIO_DIR, 'assets', 'captured');
const CUSTOM_DIR = path.join(STUDIO_DIR, 'assets', 'custom');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstash-promo-capture-'));
app.setPath('userData', tempUserData);

function parseArgs(argv) {
    const opts = {
        storyboard: path.join(STUDIO_DIR, 'storyboard.json'),
        only: null,
        port: 8000,
        forceCapture: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--storyboard' && argv[i + 1]) {
            opts.storyboard = path.resolve(process.cwd(), argv[++i]);
        } else if (arg.startsWith('--storyboard=')) {
            opts.storyboard = path.resolve(process.cwd(), arg.slice('--storyboard='.length));
        } else if (arg === '--only' && argv[i + 1]) {
            opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
        } else if (arg.startsWith('--only=')) {
            opts.only = arg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
        } else if (arg === '--port' && argv[i + 1]) {
            opts.port = parseInt(argv[++i], 10) || 8000;
        } else if (arg === '--force-capture') {
            opts.forceCapture = true;
        }
    }
    return opts;
}

function resolveFfmpegPath() {
    const bundled = path.join(PROJECT_ROOT, 'bin', 'ffmpeg.exe');
    if (fs.existsSync(bundled)) return bundled;
    return 'ffmpeg';
}

function resolvePythonPath() {
    const bundled = path.join(PROJECT_ROOT, 'python_runtime', 'python.exe');
    if (fs.existsSync(bundled)) return bundled;
    return 'python';
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function pingBackend(port) {
    return new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/config`, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.setTimeout(1000, () => {
            req.destroy();
            resolve(false);
        });
    });
}

async function waitForBackend(port, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await pingBackend(port)) return true;
        await sleep(300);
    }
    return false;
}

function startBackendProcess(port) {
    const pythonExe = resolvePythonPath();
    const binDir = path.join(PROJECT_ROOT, 'bin');
    const kid3Dir = path.join(binDir, 'kid3');
    const env = Object.assign({}, process.env, {
        YTM_PROJECT_ROOT: PROJECT_ROOT,
        YTM_CONFIG_DIR: PROJECT_ROOT,
        YTM_CACHE_DIR: path.join(PROJECT_ROOT, '.cache'),
        YTM_TEMP_DIR: path.join(PROJECT_ROOT, 'temp_downloads'),
        YTM_LOG_DIR: path.join(PROJECT_ROOT, 'logs'),
        PATH: `${binDir};${kid3Dir};${process.env.PATH || ''}`,
        PYTHONUNBUFFERED: '1'
    });

    const args = [
        '-m', 'uvicorn',
        'backend.app:app',
        '--host', '127.0.0.1',
        '--port', String(port),
        '--log-level', 'warning'
    ];

    console.log(`[Capture] Demarrage temporaire du backend FastAPI sur 127.0.0.1:${port}...`);
    const child = spawn(pythonExe, args, {
        cwd: PROJECT_ROOT,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
    });

    child.stderr.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg && /error|traceback|exception/i.test(msg)) {
            console.warn(`[Backend] ${msg}`);
        }
    });

    return child;
}

function stopBackendProcess(child) {
    if (!child || child.killed || child.exitCode !== null) return;
    try {
        if (process.platform === 'win32') {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore'
            });
        } else {
            child.kill('SIGTERM');
        }
    } catch (_) {
        try { child.kill('SIGKILL'); } catch (__) {}
    }
}

function findCustomOverride(captureId) {
    const exts = ['.mp4', '.png', '.jpg', '.jpeg', '.webp'];
    for (const ext of exts) {
        const candidate = path.join(CUSTOM_DIR, `${captureId}${ext}`);
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

async function dismissIntroOverlays(win) {
    try {
        await win.webContents.executeJavaScript(`
            (() => {
                const closeSelectors = [
                    '#welcome-wizard-close-btn',
                    '#startup-guide-close-btn',
                    '#tray-notice-close-btn',
                    '.wizard-skip-btn'
                ];
                for (const sel of closeSelectors) {
                    const el = document.querySelector(sel);
                    if (el && el.offsetParent !== null) el.click();
                }
                const hideSelectors = [
                    '#welcome-wizard-backdrop',
                    '#startup-guide-modal-backdrop',
                    '#tray-notice-modal'
                ];
                for (const sel of hideSelectors) {
                    const el = document.querySelector(sel);
                    if (el) el.style.display = 'none';
                }
            })()
        `);
    } catch (_) {}
}

async function runStep(win, step, captureId) {
    const action = step && step.action;
    if (!action) return;

    if (action === 'wait') {
        if (step.selector) {
            const timeoutMs = Number(step.timeoutMs) || 5000;
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const found = await win.webContents.executeJavaScript(
                    `Boolean(document.querySelector(${JSON.stringify(step.selector)}))`
                );
                if (found) return;
                await sleep(150);
            }
            console.warn(`[Capture:${captureId}] Avertissement: selecteur introuvable apres ${timeoutMs}ms -> ${step.selector}`);
            return;
        }
        await sleep(Number(step.ms) || 500);
        return;
    }

    if (action === 'click') {
        const sel = String(step.selector || '');
        const clicked = await win.webContents.executeJavaScript(`
            (() => {
                const el = document.querySelector(${JSON.stringify(sel)});
                if (!el) return false;
                el.click();
                return true;
            })()
        `);
        if (!clicked) {
            const level = step.optional ? 'Info' : 'Avertissement';
            console.warn(`[Capture:${captureId}] ${level}: selecteur introuvable pour click -> ${sel}`);
        }
        return;
    }

    if (action === 'setTheme') {
        const targetTheme = step.theme === 'light' ? 'light' : 'dark';
        await win.webContents.executeJavaScript(`
            (() => {
                const theme = ${JSON.stringify(targetTheme)};
                document.documentElement.setAttribute('data-theme', theme);
                if (window.AmbientThemeManager) {
                    window.AmbientThemeManager.theme = theme;
                    if (typeof window.AmbientThemeManager.updateThemeMode === 'function') {
                        window.AmbientThemeManager.updateThemeMode();
                    }
                }
                const sunIcon = document.getElementById('theme-icon-sun');
                const moonIcon = document.getElementById('theme-icon-moon');
                if (sunIcon && moonIcon) {
                    sunIcon.style.display = theme === 'light' ? 'none' : 'block';
                    moonIcon.style.display = theme === 'light' ? 'block' : 'none';
                }
                const bgImg = document.getElementById('ambient-backdrop-image');
                if (bgImg && bgImg.style.backgroundImage) {
                    bgImg.style.backgroundImage = bgImg.style.backgroundImage.replace(
                        /_(dark|light)\\.webp/,
                        '_' + theme + '.webp'
                    );
                }
                window.dispatchEvent(new CustomEvent('themechange', { detail: { theme } }));
            })()
        `);
        await sleep(450);
        return;
    }

    if (action === 'scroll') {
        const sel = step.selector || '#app-scroll-root';
        const top = Number(step.top) || 0;
        const behavior = step.behavior || 'instant';
        const ok = await win.webContents.executeJavaScript(`
            (() => {
                const el = document.querySelector(${JSON.stringify(sel)});
                if (!el) {
                    window.scrollTo({ top: ${top}, behavior: ${JSON.stringify(behavior)} });
                    return false;
                }
                el.scrollTo({ top: ${top}, behavior: ${JSON.stringify(behavior)} });
                return true;
            })()
        `);
        if (!ok) {
            console.warn(`[Capture:${captureId}] Avertissement: conteneur scroll introuvable -> ${sel}`);
        }
        return;
    }

    if (action === 'selectTab') {
        const tab = String(step.tab || '');
        const ok = await win.webContents.executeJavaScript(`
            (async () => {
                const tab = ${JSON.stringify(tab)};
                if (tab.startsWith('tab-')) {
                    const drawer = document.getElementById('workshop-drawer');
                    const backdrop = document.getElementById('workshop-drawer-backdrop');
                    if (drawer) drawer.style.transition = 'none';
                    if (typeof openWorkshopDrawer === 'function') {
                        openWorkshopDrawer(tab);
                    }
                    document.body.classList.add('workshop-drawer-open');
                    if (backdrop) backdrop.style.display = 'block';
                    if (drawer) {
                        drawer.setAttribute('aria-hidden', 'false');
                        drawer.style.transform = 'translateY(0)';
                        drawer.style.visibility = 'visible';
                        void drawer.offsetHeight;
                    }
                    const navBtn = document.querySelector('#main-nav-tabs [data-tab="' + tab + '"]');
                    if (navBtn) navBtn.click();
                    else if (typeof switchWorkflowTab === 'function') switchWorkflowTab(tab);

                    if (tab === 'tab-editor') {
                        await new Promise((r) => setTimeout(r, 350));
                        const colBtn = document.querySelector('#tab-editor [data-source="collection"], #editor-source-collection-btn, #btn-editor-source-collection, #tab-editor button[id*="collection"]');
                        if (colBtn) colBtn.click();
                    }
                    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                    return true;
                }
                const btn = document.querySelector('[data-tab="' + tab + '"], [data-subtab="' + tab + '"], [data-pview="' + tab + '"], #' + tab);
                if (btn) {
                    btn.click();
                    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                    return true;
                }
                return false;
            })()
        `);
        if (!ok) {
            console.warn(`[Capture:${captureId}] Avertissement: onglet introuvable -> ${tab}`);
        }
        await sleep(800);
        return;
    }

    if (action === 'openModal') {
        const target = String(step.target || '');
        if (target === 'close') {
            await win.webContents.executeJavaScript(`
                (() => {
                    try {
                        if (window.AmbientVisualizer && window.AmbientVisualizer.isActive && typeof window.AmbientVisualizer.exit === 'function') {
                            window.AmbientVisualizer.exit();
                        }
                    } catch (_) {}
                    document.body.classList.remove('ambient-mode-active', 'ambient-dock-pinned');
                    const ambOv = document.getElementById('ambient-mode-overlay');
                    if (ambOv) ambOv.style.display = 'none';
                    try {
                        if (typeof closeWorkshopDrawer === 'function') closeWorkshopDrawer();
                    } catch (_) {}
                    const drawer = document.getElementById('workshop-drawer');
                    if (drawer) {
                        drawer.style.transform = '';
                        drawer.style.visibility = '';
                    }
                    try {
                        if (window.RemoteDrawer && typeof window.RemoteDrawer.close === 'function') window.RemoteDrawer.close();
                    } catch (_) {}
                    const settingsClose = document.getElementById('settings-modal-close-btn');
                    const settingsBackdrop = document.getElementById('settings-modal-backdrop');
                    if (settingsBackdrop && settingsBackdrop.style.display !== 'none' && settingsClose) {
                        settingsClose.click();
                    }
                    const backBtn = document.getElementById('player-context-back-btn');
                    const detailView = document.getElementById('player-album-detail-view');
                    if (detailView && detailView.style.display !== 'none' && backBtn) {
                        backBtn.click();
                    }
                })()
            `);
            await sleep(600);
            return;
        }

        if (target === 'workshop') {
            await win.webContents.executeJavaScript(`
                (() => {
                    if (typeof openWorkshopDrawer === 'function') {
                        openWorkshopDrawer();
                    } else {
                        const pull = document.getElementById('workshop-pull-tab');
                        if (pull) pull.click();
                    }
                })()
            `);
            await sleep(600);
            return;
        }

        if (target === 'settings') {
            await win.webContents.executeJavaScript(`
                (() => {
                    const btn = document.getElementById('btn-open-settings');
                    if (btn) btn.click();
                })()
            `);
            await sleep(450);
            return;
        }

        if (target === 'remote') {
            await win.webContents.executeJavaScript(`
                (async () => {
                    const btn = document.getElementById('btn-open-settings');
                    if (btn) btn.click();
                    await new Promise((r) => setTimeout(r, 850));
                    const sub = document.querySelector('[data-subtab="subtab-remote"]');
                    if (sub) sub.click();
                    await new Promise((r) => setTimeout(r, 500));
                    return true;
                })()
            `);
            await sleep(500);
            return;
        }

        if (target === 'ambient') {
            await win.webContents.executeJavaScript(`
                (async () => {
                    try {
                        if (typeof closeWorkshopDrawer === 'function') closeWorkshopDrawer();
                    } catch (_) {}
                    const drawer = document.getElementById('workshop-drawer');
                    if (drawer) {
                        drawer.style.transform = '';
                        drawer.style.visibility = '';
                    }
                    const ap = window.AudioPlayer;
                    if (ap && ap.audio) {
                        ap.audio.muted = true;
                        ap.audio.volume = 0;
                    }
                    // Demarrer une lecture muette lecture-seule pour activer le vrai Mode Ambiance
                    if (ap && !ap.isPlaying) {
                        const outrunCard = document.querySelector('.player-album-card[data-path*="OutRun" i], .player-album-card[data-path*="Kavinsky" i]');
                        const firstCard = outrunCard || document.querySelector('.player-album-card[data-path]');
                        if (firstCard && firstCard.dataset && firstCard.dataset.path && typeof ap.loadAlbum === 'function') {
                            try {
                                const startIdx = outrunCard ? 6 : 0;
                                await ap.loadAlbum(firstCard.dataset.path, {
                                    autoPlay: true,
                                    startTrackIndex: startIdx,
                                    isCollection: (ap.librarySource === 'library' || !ap.librarySource),
                                    switchView: false,
                                    _bypassMixConfirm: true
                                });
                                if (ap.audio) {
                                    ap.audio.muted = true;
                                    ap.audio.volume = 0;
                                }
                                // Attendre que AudioPlayer.isPlaying passe a true (max 2.5s)
                                for (let k = 0; k < 25; k++) {
                                    if (ap.isPlaying) break;
                                    await new Promise((r) => setTimeout(r, 100));
                                }
                            } catch (_) {}
                        }
                    }
                    if (window.AmbientVisualizer && !window.AmbientVisualizer.isActive && typeof window.AmbientVisualizer.enter === 'function') {
                        window.AmbientVisualizer.enter();
                    }
                    if (!document.body.classList.contains('ambient-mode-active')) {
                        document.body.classList.add('ambient-mode-active', 'ambient-dock-pinned');
                        const overlay = document.getElementById('ambient-mode-overlay');
                        if (overlay) overlay.style.display = 'flex';
                        const titleEl = document.getElementById('ambient-track-title');
                        const subEl = document.getElementById('ambient-track-sub');
                        if (titleEl && !titleEl.textContent.trim()) titleEl.textContent = 'SoundStash Ambient Mode';
                        if (subEl && !subEl.textContent.trim()) subEl.textContent = 'Visualiseur Synthwave 60 FPS';
                        if (window.AmbientThemeManager && typeof window.AmbientThemeManager.start === 'function') {
                            try { window.AmbientThemeManager.start(); } catch (_) {}
                        }
                    }
                })()
            `);
            await sleep(600);
            return;
        }

        console.warn(`[Capture:${captureId}] Avertissement: cible openModal inconnue -> ${target}`);
        return;
    }

    if (action === 'evaluate') {
        if (!step.script) return;
        try {
            await win.webContents.executeJavaScript(String(step.script));
        } catch (err) {
            console.warn(`[Capture:${captureId}] Avertissement evaluate: ${err.message}`);
        }
        return;
    }

    console.warn(`[Capture:${captureId}] Avertissement: action inconnue -> ${action}`);
}

async function captureScreenshot(win, outPath) {
    const image = await win.webContents.capturePage();
    const pngBuf = image.toPNG();
    fs.writeFileSync(outPath, pngBuf);
    return pngBuf.length;
}

async function captureClip(win, capture, outPath, ffmpegExe) {
    const fps = Number(capture.fps) || 30;
    const durationSec = Number(capture.durationSec) || 3.0;
    const totalFrames = Math.max(1, Math.round(durationSec * fps));
    const frameIntervalMs = Math.round(1000 / fps);

    const ffArgs = [
        '-y',
        '-f', 'image2pipe',
        '-vcodec', 'png',
        '-framerate', String(fps),
        '-i', '-',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-preset', 'veryfast',
        '-crf', '20',
        '-movflags', '+faststart',
        outPath
    ];

    const ff = spawn(ffmpegExe, ffArgs, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe']
    });

    let ffErr = '';
    ff.stderr.on('data', (chunk) => {
        ffErr += chunk.toString();
    });

    const anim = capture.recordAnimation || null;

    for (let i = 0; i < totalFrames; i++) {
        const t0 = Date.now();
        if (anim && anim.type === 'scroll') {
            const progress = totalFrames > 1 ? i / (totalFrames - 1) : 1;
            const eased = progress < 0.5
                ? 2 * progress * progress
                : 1 - Math.pow(-2 * progress + 2, 2) / 2;
            const top = Math.round((Number(anim.from) || 0) + ((Number(anim.to) || 400) - (Number(anim.from) || 0)) * eased);
            const sel = anim.selector || '#app-scroll-root';
            await win.webContents.executeJavaScript(`
                (() => {
                    const el = document.querySelector(${JSON.stringify(sel)});
                    if (el) el.scrollTop = ${top};
                    else window.scrollTo(0, ${top});
                })()
            `);
        }

        const img = await win.webContents.capturePage();
        const png = img.toPNG();
        if (!ff.stdin.write(png)) {
            await once(ff.stdin, 'drain');
        }

        const elapsed = Date.now() - t0;
        const remain = frameIntervalMs - elapsed;
        if (remain > 4) {
            await sleep(remain);
        }
    }

    ff.stdin.end();
    const [exitCode] = await once(ff, 'close');
    if (exitCode !== 0) {
        throw new Error(`FFmpeg clip exit ${exitCode}: ${ffErr.slice(-300)}`);
    }
    return fs.statSync(outPath).size;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(opts.storyboard)) {
        console.error(`[Capture] Storyboard introuvable : ${opts.storyboard}`);
        process.exitCode = 1;
        return;
    }

    fs.mkdirSync(CAPTURED_DIR, { recursive: true });
    fs.mkdirSync(CUSTOM_DIR, { recursive: true });

    const storyboard = JSON.parse(fs.readFileSync(opts.storyboard, 'utf8'));
    const captures = Array.isArray(storyboard.captures) ? storyboard.captures : [];
    const selected = opts.only
        ? captures.filter((c) => opts.only.includes(c.id))
        : captures;

    if (selected.length === 0) {
        console.log('[Capture] Aucune capture a executer.');
        return;
    }

    const ffmpegExe = resolveFfmpegPath();
    let startedBackend = null;
    let win = null;

    try {
        const alreadyRunning = await pingBackend(opts.port);
        if (alreadyRunning) {
            console.log(`[Capture] Backend SoundStash deja actif sur 127.0.0.1:${opts.port} (reutilise).`);
        } else {
            startedBackend = startBackendProcess(opts.port);
            const ready = await waitForBackend(opts.port, 30000);
            if (!ready) {
                throw new Error(`Le backend FastAPI n'a pas repondu sur 127.0.0.1:${opts.port} apres 30s.`);
            }
            console.log('[Capture] Backend FastAPI pret.');
        }

        win = new BrowserWindow({
            width: 1920,
            height: 1080,
            useContentSize: true,
            frame: false,
            show: false,
            resizable: false,
            enableLargerThanScreen: true,
            backgroundColor: '#0f1115',
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                backgroundThrottling: false
            }
        });

        win.setContentSize(1920, 1080);
        win.webContents.setAudioMuted(true);

        const appUrl = `http://127.0.0.1:${opts.port}/?theme=dark`;
        console.log(`[Capture] Chargement de SoundStash (${appUrl}) en 1920x1080...`);
        await win.loadURL(appUrl);
        await sleep(1800);
        await dismissIntroOverlays(win);

        // Attendre que la grille d'albums et ses premieres pochettes soient chargees
        for (let attempt = 0; attempt < 25; attempt++) {
            const ready = await win.webContents.executeJavaScript(`
                (() => {
                    const cards = document.querySelectorAll('.player-album-card');
                    const grid = document.getElementById('player-albums-grid');
                    if (cards.length > 0) {
                        const imgs = Array.from(document.querySelectorAll('.player-album-card img')).slice(0, 10);
                        const loaded = imgs.filter((im) => im.complete && im.naturalWidth > 0).length;
                        return imgs.length === 0 || loaded >= Math.min(6, imgs.length);
                    }
                    return Boolean(grid && !/Chargement/i.test(grid.textContent || ''));
                })()
            `);
            if (ready) break;
            await sleep(300);
        }

        let successCount = 0;
        let skippedCustomCount = 0;
        let warnCount = 0;

        for (const cap of selected) {
            if (!cap || !cap.id) continue;
            const customFile = findCustomOverride(cap.id);
            if (customFile && !opts.forceCapture) {
                console.log(`[Capture] Priorite custom conservee pour "${cap.id}" (${path.basename(customFile)})`);
                skippedCustomCount++;
                continue;
            }

            console.log(`[Capture] Execution "${cap.id}" (${cap.type || 'screenshot'})...`);
            try {
                const steps = Array.isArray(cap.steps) ? cap.steps : [];
                for (const step of steps) {
                    await runStep(win, step, cap.id);
                }

                if (cap.type === 'clip') {
                    const outMp4 = path.join(CAPTURED_DIR, `${cap.id}.mp4`);
                    const size = await captureClip(win, cap, outMp4, ffmpegExe);
                    console.log(`[Capture] OK clip "${cap.id}" -> ${path.relative(PROJECT_ROOT, outMp4)} (${Math.round(size / 1024)} Ko)`);
                } else {
                    const outPng = path.join(CAPTURED_DIR, `${cap.id}.png`);
                    const size = await captureScreenshot(win, outPng);
                    console.log(`[Capture] OK image "${cap.id}" -> ${path.relative(PROJECT_ROOT, outPng)} (${Math.round(size / 1024)} Ko)`);
                }
                successCount++;
            } catch (capErr) {
                warnCount++;
                console.warn(`[Capture] Echec non bloquant sur "${cap.id}": ${capErr.message}`);
            }
        }

        // Nettoyage propre de l'etat audio en fin de lot
        try {
            await win.webContents.executeJavaScript(`
                (() => {
                    if (window.AudioPlayer && window.AudioPlayer.audio) {
                        window.AudioPlayer.audio.pause();
                    }
                })()
            `);
        } catch (_) {}

        console.log(`[Capture] Lot termine : ${successCount} capture(s), ${skippedCustomCount} custom conserve(s), ${warnCount} avertissement(s).`);
    } catch (err) {
        console.error(`[Capture] Erreur fatale : ${err.message}`);
        process.exitCode = 1;
    } finally {
        if (win && !win.isDestroyed()) {
            try { win.destroy(); } catch (_) {}
        }
        if (startedBackend) {
            console.log('[Capture] Arret propre du backend FastAPI temporaire...');
            stopBackendProcess(startedBackend);
        }
        try {
            fs.rmSync(tempUserData, { recursive: true, force: true });
        } catch (_) {}
    }
}

app.whenReady().then(async () => {
    await main();
    app.exit(process.exitCode || 0);
});
