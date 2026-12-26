const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const http = require('http');

const PORT = 8032;

// Isolation totale dans os.tmpdir() — zéro pollution des données utilisateur
const testSandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstash-usb-e2e-'));
const testConfigDir = path.join(testSandboxRoot, 'config');
const testTempDir = path.join(testSandboxRoot, 'temp_downloads');
const testUserDataDir = path.join(testSandboxRoot, 'electron_userdata');
const testSrcDir = path.join(testSandboxRoot, 'src_media');
const testUsbTargetDir = path.join(testSandboxRoot, 'fake_usb_root');

[testConfigDir, testTempDir, testUserDataDir, testSrcDir, testUsbTargetDir].forEach(d => {
    fs.mkdirSync(d, { recursive: true });
});
// Pré-écrire un config.json isolé pour empêcher tout repli vers le config.json réel de l'utilisateur
fs.writeFileSync(path.join(testConfigDir, 'config.json'), JSON.stringify({
    library_dir: '',
    video_library_dir: '',
    video_export_dir: '',
    first_run_completed: true
}, null, 2), 'utf-8');
app.setPath('userData', testUserDataDir);

// Captures visuelles temporaires hors dépôt Git (conservées dans os.tmpdir() pour inspection visuelle)
const darkScreenshotPath = path.join(os.tmpdir(), 'soundstash_usb_export_dark.png');
const lightScreenshotPath = path.join(os.tmpdir(), 'soundstash_usb_export_light.png');

function cleanupSandbox() {
    try {
        fs.rmSync(testSandboxRoot, { recursive: true, force: true });
    } catch (_) {}
}

function waitForServer(port, maxTries = 40) {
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
            if (count >= maxTries) reject(new Error('Serveur FastAPI E2E non prêt'));
            else setTimeout(check, 300);
        };
        check();
    });
}

function createMediaFixtures(projectRoot) {
    const ffmpegBin = path.join(projectRoot, 'bin', 'ffmpeg.exe');
    if (!fs.existsSync(ffmpegBin)) {
        throw new Error(`FFmpeg introuvable : ${ffmpegBin}`);
    }

    const albDir = path.join(testSrcDir, 'Daft Punk', 'Découverte');
    const vidDir = path.join(testSrcDir, 'Videos');
    fs.mkdirSync(albDir, { recursive: true });
    fs.mkdirSync(vidDir, { recursive: true });

    // 1. Piste audio WAV (~2s, titre accentué + ligature + apostrophe typographique + tiret long)
    const wavPath = path.join(albDir, '01 Cœur d’Or — Été.wav');
    execFileSync(ffmpegBin, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.0',
        '-ar', '44100', '-ac', '2', wavPath
    ], { stdio: 'ignore' });

    // 2. Clip vidéo MP4 hybride (~1.2s vidéo + audio AAC)
    const mp4Path = path.join(vidDir, 'Autour du Monde.mp4');
    execFileSync(ffmpegBin, [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=1.2',
        '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1.2',
        '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', '-b:a', '128k',
        mp4Path
    ], { stdio: 'ignore' });

    // 3. Fichier personnel tiers intouchable dans la destination USB
    const foreignPdfPath = path.join(testUsbTargetDir, 'mon_doc.pdf');
    const foreignContent = '%PDF-1.4 document personnel intouchable E2E';
    fs.writeFileSync(foreignPdfPath, foreignContent, 'utf-8');

    return { wavPath, mp4Path, foreignPdfPath, foreignContent };
}

app.whenReady().then(async () => {
    console.log('[USB E2E] Préparation des médias de test dans os.tmpdir()...');
    const projectRoot = path.resolve(__dirname, '..');
    const fixtures = createMediaFixtures(projectRoot);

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

    const results = [];
    const assertE2E = (name, cond, details = '') => {
        results.push({ name, pass: Boolean(cond), details });
    };

    try {
        await waitForServer(PORT);
        console.log('[USB E2E] Backend FastAPI isolé prêt.');

        ipcMain.handle('is-fullscreen', () => false);
        ipcMain.handle('set-display-wake-lock', () => ({ active: false }));

        const win = new BrowserWindow({
            width: 1360,
            height: 920,
            show: false,
            webPreferences: {
                preload: path.join(projectRoot, 'preload.js'),
                nodeIntegration: false,
                contextIsolation: true
            }
        });

        const consoleErrors = [];
        win.webContents.on('console-message', (event, level, message, line, sourceId) => {
            if (level >= 3) {
                consoleErrors.push({ message, line, sourceId });
            }
        });

        await win.loadURL(`http://127.0.0.1:${PORT}/`);
        await new Promise(r => setTimeout(r, 900));

        // -------------------------------------------------------------
        // ÉTAPE 1 : Détection USB (mock Z:\ USB_TEST) & Jauge dynamique
        // -------------------------------------------------------------
        const step1Res = await win.webContents.executeJavaScript(`(async () => {
            const wait = (ms) => new Promise(r => setTimeout(r, ms));
            const origFetch = window.fetch;
            window.__e2eOrigFetch = origFetch;
            window.__e2eOpenedFolders = [];

            // Créer une vraie playlist hybride dans le backend isolé
            const plCreateRes = await origFetch('/api/playlists', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: 'Roadtrip Été',
                    description: 'Test E2E USB',
                    items: [
                        { type: 'audio', path: ${JSON.stringify(fixtures.wavPath)}, title: 'Cœur d’Or — Été', artist: 'Daft Punk', duration: 2 },
                        { type: 'video', path: ${JSON.stringify(fixtures.mp4Path)}, title: 'Autour du Monde', artist: 'Daft Punk', duration: 1 }
                    ]
                })
            });
            const plData = await plCreateRes.json();
            const plId = plData?.playlist?.id || plData?.id || '';
            window.__e2ePlaylistId = plId;

            // Mock GET /api/export/removable-drives & POST /api/export/open-folder (pas d'Explorer Windows réel)
            window.fetch = async (url, init) => {
                if (typeof url === 'string' && url.includes('/api/export/removable-drives')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            drives: [{
                                path: 'Z:\\\\',
                                drive_letter: 'Z:',
                                label: 'USB_TEST',
                                filesystem: 'FAT32',
                                free_bytes: 15247133900,
                                total_bytes: 16000000000,
                                free_gb: 14.2,
                                total_gb: 14.9
                            }]
                        })
                    };
                }
                if (typeof url === 'string' && url.includes('/api/export/open-folder')) {
                    const body = JSON.parse((init && init.body) || '{}');
                    window.__e2eOpenedFolders.push(body.folder_path || '');
                    return { ok: true, status: 200, json: async () => ({ success: true }) };
                }
                return origFetch(url, init);
            };

            // Fermer l'assistant d'accueil (profil vierge du sandbox)
            if (typeof window.closeWelcomeWizard === 'function') {
                window.closeWelcomeWizard();
            }
            const wizBackdrop = document.getElementById('welcome-wizard-backdrop');
            if (wizBackdrop) {
                wizBackdrop.classList.remove('active');
                wizBackdrop.style.display = 'none';
            }

            // Ouvrir l'onglet Export USB dans l'Atelier
            if (typeof window.openWorkshopDrawer === 'function') {
                window.openWorkshopDrawer('tab-export');
            }
            await wait(150);

            // Cliquer sur Actualiser USB -> vérifie apparition pilule Z:\ USB_TEST -> clic -> remplit destination
            const refreshUsbBtn = document.getElementById('export-refresh-drives-btn');
            if (refreshUsbBtn) refreshUsbBtn.click();
            await wait(180);

            const usbPill = Array.from(document.querySelectorAll('#export-usb-drives-list .export-usb-drive-pill'))
                .find(el => el.getAttribute('data-drive-path') === 'Z:\\\\');
            const pillVisible = Boolean(usbPill && usbPill.textContent.includes('USB_TEST'));
            if (usbPill) usbPill.click();
            await wait(120);

            const destInput = document.getElementById('export-dest-input');
            const destFilledByPill = Boolean(destInput && destInput.value === 'Z:\\\\');

            // Ajouter la playlist hybride au panier et pointer vers le dossier temporaire réel
            window.clearExportCart();
            await window.Exporter.addPlaylistToExport(plId, { openExportTab: true });
            destInput.value = ${JSON.stringify(testUsbTargetDir)};
            destInput.dispatchEvent(new Event('input'));
            await wait(250);

            // Basculer entre Autoradio Universel et Qualité Originale et observer la jauge
            document.getElementById('export-profile-autoradio').click();
            await wait(350);
            const carMeta = document.getElementById('export-storage-capacity-meta')?.textContent || '';
            const carWidth = document.getElementById('export-storage-bar-fill')?.style.width || '';

            document.getElementById('export-profile-original').click();
            await wait(350);
            const origMeta = document.getElementById('export-storage-capacity-meta')?.textContent || '';
            const origWidth = document.getElementById('export-storage-bar-fill')?.style.width || '';

            // Revenir sur Autoradio Universel pour l'export 2 passes
            document.getElementById('export-profile-autoradio').click();
            await wait(350);

            return {
                plId,
                pillVisible,
                destFilledByPill,
                carMeta,
                carWidth,
                origMeta,
                origWidth,
                launchDisabled: Boolean(document.getElementById('export-launch-btn')?.disabled)
            };
        })()`);

        assertE2E(
            '1. Détection USB mockée (Z:\\ USB_TEST), clic pilule & jauge dynamique Autoradio vs Original',
            step1Res.pillVisible
                && step1Res.destFilledByPill
                && Boolean(step1Res.carMeta)
                && Boolean(step1Res.origMeta)
                && step1Res.carMeta !== step1Res.origMeta
                && !step1Res.launchDisabled,
            JSON.stringify(step1Res)
        );

        // -------------------------------------------------------------
        // ÉTAPE 2 : Parcours complet 2 passes depuis l'UI
        // -------------------------------------------------------------
        const runPassFromUI = async () => {
            return await win.webContents.executeJavaScript(`(async () => {
                const wait = (ms) => new Promise(r => setTimeout(r, ms));
                const modal = document.getElementById('export-result-modal-backdrop');
                if (modal) {
                    modal.classList.remove('active');
                    modal.style.display = 'none';
                }
                const launchBtn = document.getElementById('export-launch-btn');
                launchBtn.click();

                const deadline = Date.now() + 25000;
                while (Date.now() < deadline) {
                    if (modal && modal.classList.contains('active')) break;
                    await wait(120);
                }

                const modalShown = Boolean(modal && modal.classList.contains('active'));
                const summary = document.getElementById('export-result-modal-summary')?.textContent || '';
                const destShown = document.getElementById('export-result-modal-dest')?.textContent || '';
                const openFolderBtn = document.getElementById('export-result-open-folder-btn');
                const prevOpenCount = window.__e2eOpenedFolders.length;
                if (openFolderBtn) {
                    openFolderBtn.click();
                    await wait(120);
                }
                const openFolderClickedOk = window.__e2eOpenedFolders.length === prevOpenCount + 1
                    && window.__e2eOpenedFolders[window.__e2eOpenedFolders.length - 1] === destShown;

                const statusRes = await window.__e2eOrigFetch('/api/export/status').then(r => r.json());
                const closeBtn = document.getElementById('export-result-modal-close-btn');
                if (closeBtn) closeBtn.click();
                await wait(260);

                return { modalShown, summary, destShown, openFolderClickedOk, statusRes };
            })()`);
        };

        // Passe 1
        const pass1 = await runPassFromUI();
        const filesPass1 = fs.readdirSync(testUsbTargetDir);
        const f1Exists = fs.existsSync(path.join(testUsbTargetDir, "001 - Daft Punk - Coeur d'Or - Ete.mp3"));
        const f2Exists = fs.existsSync(path.join(testUsbTargetDir, "002 - Daft Punk - Autour du Monde.mp3"));
        const m3uPath = path.join(testUsbTargetDir, "Roadtrip Ete.m3u");
        const m3uExists = fs.existsSync(m3uPath);
        const m3uText = m3uExists ? fs.readFileSync(m3uPath, 'utf-8') : '';
        const noAudioWrapper = !fs.existsSync(path.join(testUsbTargetDir, 'Audio'));
        const manifestExists = fs.existsSync(path.join(testUsbTargetDir, '.soundstash_usb_manifest.json'));
        const pdfIntactP1 = fs.existsSync(fixtures.foreignPdfPath)
            && fs.readFileSync(fixtures.foreignPdfPath, 'utf-8') === fixtures.foreignContent;

        assertE2E(
            '2A. Passe 1 UI — modale fin, Ouvrir le dossier, 001/002 .mp3 + .m3u à la racine & mon_doc.pdf intact',
            pass1.modalShown
                && pass1.openFolderClickedOk
                && pass1.statusRes.status === 'completed'
                && pass1.statusRes.audio_exported_count === 2
                && pass1.statusRes.skipped_count === 0
                && f1Exists && f2Exists && m3uExists
                && m3uText.includes('#EXTINF:')
                && noAudioWrapper && manifestExists && pdfIntactP1,
            `summary='${pass1.summary}', files=${JSON.stringify(filesPass1)}, openBtn=${pass1.openFolderClickedOk}, pdfIntact=${pdfIntactP1}`
        );

        // Passe 2 immédiate (incrémental -> skipped == 2)
        const pass2 = await runPassFromUI();
        const pdfIntactP2 = fs.existsSync(fixtures.foreignPdfPath)
            && fs.readFileSync(fixtures.foreignPdfPath, 'utf-8') === fixtures.foreignContent;

        assertE2E(
            '2B. Passe 2 UI immédiate — incrémental saute les 2 pistes (skipped=2) & mon_doc.pdf toujours intact',
            pass2.modalShown
                && pass2.statusRes.status === 'completed'
                && pass2.statusRes.skipped_count === 2
                && pass2.summary.includes('2 déjà à jour')
                && pdfIntactP2,
            `summary='${pass2.summary}', skipped=${pass2.statusRes.skipped_count}, pdfIntact=${pdfIntactP2}`
        );

        // -------------------------------------------------------------
        // ÉTAPE 3 : Contrôle visuel Dark & Light + 2 screenshots temporaires
        // -------------------------------------------------------------
        const checkThemeAndCapture = async (themeName, outPngPath) => {
            const audit = await win.webContents.executeJavaScript(`(async () => {
                const wait = (ms) => new Promise(r => setTimeout(r, ms));
                document.documentElement.setAttribute('data-theme', ${JSON.stringify(themeName)});
                document.body.classList.toggle('light-mode', ${JSON.stringify(themeName)} === 'light');
                const tab = document.getElementById('tab-export');
                const drawerBody = document.querySelector('#workshop-drawer .workshop-drawer-body');
                if (drawerBody) drawerBody.scrollTop = 0;
                await wait(160);

                const keyIds = [
                    'export-scope-cart-btn',
                    'export-scope-library-btn',
                    'export-open-picker-btn',
                    'export-profile-autoradio',
                    'export-profile-original',
                    'export-profile-custom',
                    'export-dest-input',
                    'export-advanced-toggle-btn',
                    'export-launch-btn'
                ];
                const issues = [];
                keyIds.forEach(id => {
                    const el = document.getElementById(id);
                    if (!el) { issues.push(id + ':missing'); return; }
                    const st = window.getComputedStyle(el);
                    const rect = el.getBoundingClientRect();
                    if (parseFloat(st.opacity) < 0.8 || rect.width <= 0 || rect.height <= 0) {
                        issues.push(id + ':invisible');
                    }
                    if (st.color === st.backgroundColor && st.backgroundColor !== 'rgba(0, 0, 0, 0)') {
                        issues.push(id + ':same-fg-bg');
                    }
                });

                const overflowPx = tab ? Math.max(0, tab.scrollWidth - tab.clientWidth) : 999;
                return { issues, overflowPx };
            })()`);

            const image = await win.webContents.capturePage();
            fs.writeFileSync(outPngPath, image.toPNG());
            return { audit, exists: fs.existsSync(outPngPath), sizeBytes: fs.statSync(outPngPath).size };
        };

        const visDark = await checkThemeAndCapture('dark', darkScreenshotPath);
        const visLight = await checkThemeAndCapture('light', lightScreenshotPath);

        assertE2E(
            '3A. Contrôle visuel Dark — 0 élément invisible, 0 débordement horizontal & capture PNG générée',
            visDark.audit.issues.length === 0 && visDark.audit.overflowPx <= 2 && visDark.exists && visDark.sizeBytes > 10000,
            `issues=${JSON.stringify(visDark.audit.issues)}, overflow=${visDark.audit.overflowPx}px, png=${darkScreenshotPath} (${visDark.sizeBytes}B)`
        );

        assertE2E(
            '3B. Contrôle visuel Light — 0 élément invisible, 0 débordement horizontal & capture PNG générée',
            visLight.audit.issues.length === 0 && visLight.audit.overflowPx <= 2 && visLight.exists && visLight.sizeBytes > 10000,
            `issues=${JSON.stringify(visLight.audit.issues)}, overflow=${visLight.audit.overflowPx}px, png=${lightScreenshotPath} (${visLight.sizeBytes}B)`
        );

        console.log('\n=== RÉSULTATS E2E EXPORT USB ELECTRON ===');
        let failed = 0;
        results.forEach(r => {
            if (r.pass) {
                console.log(`  ✓ [PASS] ${r.name}`);
            } else {
                console.error(`  ✗ [FAIL] ${r.name} (${r.details})`);
                failed++;
            }
        });

        console.log(`\nCAPTURES VISUELLES TEMPORAIRES (hors dépôt Git) :`);
        console.log(`  - Dark  : ${darkScreenshotPath}`);
        console.log(`  - Light : ${lightScreenshotPath}`);

        if (consoleErrors.length > 0) {
            console.error('\n=== ERREURS CONSOLE JS ===');
            consoleErrors.forEach(e => console.error(`  [CONSOLE ERROR] ${e.message} (${e.sourceId}:${e.line})`));
        } else {
            console.log('\n  ✓ Aucune erreur console JavaScript.');
        }

        console.log(`\nBILAN E2E USB : ${results.length - failed}/${results.length} tests réussis.`);
        process.exitCode = (failed === 0 && consoleErrors.length === 0) ? 0 : 1;
    } catch (err) {
        console.error('[USB E2E CRASH]', err);
        process.exitCode = 1;
    } finally {
        try { pyProcess.kill(); } catch (_) {}
        await new Promise(r => setTimeout(r, 350));
        cleanupSandbox();
        app.quit();
    }
});

process.on('exit', cleanupSandbox);
