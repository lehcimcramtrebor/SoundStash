const { app, BrowserWindow, ipcMain, session, nativeImage } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const http = require('http');
const youtubeAuth = require('../youtube_auth');
const { createThumbarBitmap, buildThumbarIcons } = require('../electron_tray_mini');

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

        const win = new BrowserWindow({
            width: 1280,
            height: 800,
            show: false,
            webPreferences: {
                preload: path.join(projectRoot, 'preload.js'),
                nodeIntegration: false,
                contextIsolation: true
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
        await win.webContents.executeJavaScript(`window.__TEST_THUMBAR_CHECK__ = ${JSON.stringify(thumbarCheck)}; window.__TEST_MAIN_ORPHAN_CHECK__ = ${JSON.stringify(mainOrphanCheck)};`);
        // Attendre l'initialisation du DOM et des composants
        const testsDir = path.join(__dirname, 'tests_electron');
        const testFiles = fs.readdirSync(testsDir)
            .filter(f => f.endsWith('.js'))
            .sort((a, b) => a.localeCompare(b, 'en'));
        const clientScript = testFiles
            .map(f => fs.readFileSync(path.join(testsDir, f), 'utf-8'))
            .join('');
        const testResults = await win.webContents.executeJavaScript(clientScript);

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
