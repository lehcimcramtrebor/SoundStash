/**
 * Banc E2E automatisé multi-remotes SoundStash v8.1.0 (PC + Remote Owner + Remote Guest).
 *
 * - 100 % isolé : ports éphémères + sandbox temporaire (zéro lecture/écriture sur la vraie biblio/SQLite/Sas).
 * - 3 BrowserWindow Electron headless sur 3 partitions mémoire distinctes :
 *     1) pcWin    (partition: 'pc-host')      -> http://127.0.0.1:<pcPort>/
 *     2) ownerWin (partition: 'remote-owner') -> http://127.0.0.1:<lanPort>/
 *     3) guestWin (partition: 'remote-guest') -> http://127.0.0.1:<lanPort>/
 * - Couvre les 6 scénarios E2E v8.1.0 avec zéro modification de code applicatif.
 */

const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstash-e2e-v81-'));
const electronUserData = path.join(sandboxRoot, 'electron_userdata');
fs.mkdirSync(electronUserData, { recursive: true });
app.setPath('userData', electronUserData);
app.on('window-all-closed', (e) => e.preventDefault());

const results = [];
const consoleErrors = { pc: [], owner: [], guest: [] };
let allowExpectedOfflineNetworkLogs = false;
const pythonExceptions = [];
const pythonProactorNoise = [];

function recordCheck(scenario, name, ok, detail = '') {
    results.push({ scenario, name, ok: Boolean(ok), detail: String(detail || '') });
    const icon = ok ? '✓ [PASS]' : '✗ [FAIL]';
    console.log(`  ${icon} [S${scenario}] ${name}${detail ? ' — ' + detail : ''}`);
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}

function httpRequest(urlStr, opts = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const method = opts.method || 'GET';
        const headers = Object.assign({}, opts.headers || {});
        let bodyBuf = null;
        if (opts.json !== undefined) {
            bodyBuf = Buffer.from(JSON.stringify(opts.json), 'utf-8');
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = String(bodyBuf.length);
        }
        const req = http.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method,
            headers,
            timeout: opts.timeout || 15000,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks);
                const text = raw.toString('utf-8');
                let json = null;
                try { json = JSON.parse(text); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, raw, text, json });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('HTTP timeout: ' + urlStr)); });
        if (bodyBuf) req.write(bodyBuf);
        req.end();
    });
}

async function waitFor(fn, { timeoutMs = 12000, intervalMs = 120, label = 'condition' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeoutMs) {
        try {
            const val = await fn();
            if (val) return val;
        } catch (e) {
            lastErr = e;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timeout (${timeoutMs}ms) en attente de : ${label}${lastErr ? ' (' + lastErr.message + ')' : ''}`);
}

function walkDirSnapshot(dirPath) {
    const out = {};
    if (!fs.existsSync(dirPath)) return out;
    const walk = (cur) => {
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, ent.name);
            const rel = path.relative(dirPath, full).replace(/\\/g, '/');
            if (ent.isDirectory()) {
                out[rel + '/'] = 'dir';
                walk(full);
            } else {
                const st = fs.statSync(full);
                out[rel] = `${st.size}:${Math.floor(st.mtimeMs)}`;
            }
        }
    };
    walk(dirPath);
    return out;
}

function inspectZipEntriesViaPython(pyCmd, zipBytesBase64) {
    const script = [
        'import base64, io, json, sys, zipfile',
        'raw = base64.b64decode(sys.stdin.read())',
        'zf = zipfile.ZipFile(io.BytesIO(raw))',
        'infos = [{"name": i.filename, "size": i.file_size, "compress_type": i.compress_type} for i in zf.infolist()]',
        'print(json.dumps({"ok": True, "entries": infos}))',
    ].join('\n');
    const out = execFileSync(pyCmd, ['-c', script], { input: zipBytesBase64, encoding: 'utf-8' });
    return JSON.parse(out.trim());
}

function inspectSqliteAlbumViaPython(pyCmd, sqlitePath, albumTitle) {
    const script = [
        'import json, sqlite3, sys',
        'con = sqlite3.connect(sys.argv[1])',
        'cur = con.cursor()',
        'cur.execute("SELECT COUNT(*) FROM albums")',
        'total_albums = cur.fetchone()[0]',
        'cur.execute("SELECT COUNT(*) FROM tracks")',
        'total_tracks = cur.fetchone()[0]',
        'cur.execute("SELECT name, artist, year, genre FROM albums WHERE name = ?", (sys.argv[2],))',
        'row = cur.fetchone()',
        'con.close()',
        'print(json.dumps({"total_albums": total_albums, "total_tracks": total_tracks, "matched": list(row) if row else None}))',
    ].join('\n');
    const out = execFileSync(pyCmd, ['-c', script, sqlitePath, albumTitle], { encoding: 'utf-8' });
    return JSON.parse(out.trim());
}

function readAudioTagsViaPython(pyCmd, folderPath) {
    const script = [
        'import json, sys',
        'sys.path.insert(0, sys.argv[1])',
        'from backend.tagger import get_album_info',
        'info = get_album_info(sys.argv[2])',
        'print(json.dumps({"album": info.get("album"), "artist": info.get("artist"), "year": info.get("year"), "genre": info.get("genre"), "tracks": len(info.get("tracks") or [])}))',
    ].join('\n');
    const out = execFileSync(pyCmd, ['-c', script, projectRoot, folderPath], { encoding: 'utf-8' });
    return JSON.parse(out.trim());
}

function attachWindowLoggers(win, roleKey) {
    win.webContents.on('console-message', (_ev, level, message, line, sourceId) => {
        if (level >= 3) {
            if (
                allowExpectedOfflineNetworkLogs &&
                (
                    /ERR_CONNECTION_REFUSED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_FAILED/i.test(message) ||
                    /^WebSocket connection to 'ws:\/\/127\.0\.0\.1:/i.test(message) ||
                    /^Failed to load resource: net::ERR_/i.test(message)
                )
            ) {
                return;
            }
            consoleErrors[roleKey].push(`${message} (${sourceId}:${line})`);
        }
    });
    win.webContents.on('page-title-updated', (e) => e.preventDefault());
    win.webContents.on('render-process-gone', (_ev, details) => {
        consoleErrors[roleKey].push(`render-process-gone: ${JSON.stringify(details)}`);
    });
}

function createHeadlessWindow(partitionName, width, height, withPreload = false) {
    const ses = session.fromPartition(partitionName, { cache: false });
    // Bloquer tout accès réseau hors 127.0.0.1 pour garantir 0 dépendance Internet
    ses.webRequest.onBeforeRequest({ urls: ['https://*/*', 'http://*/*'] }, (details, cb) => {
        try {
            const u = new URL(details.url);
            if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
                return cb({ cancel: false });
            }
        } catch (_) {}
        return cb({ cancel: true });
    });

    const webPreferences = {
        nodeIntegration: false,
        contextIsolation: true,
        session: ses,
        backgroundThrottling: false,
    };
    if (withPreload) {
        webPreferences.preload = path.join(projectRoot, 'preload.js');
    }
    return new BrowserWindow({
        show: false,
        width,
        height,
        webPreferences,
    });
}

app.whenReady().then(async () => {
    const bundledPython = path.join(projectRoot, 'python_runtime', 'python.exe');
    const pyCmd = fs.existsSync(bundledPython) ? bundledPython : 'python';

    const pcPort = await getFreePort();
    const lanPort = await getFreePort();
    console.log(`[E2E v8.1] Sandbox: ${sandboxRoot}`);
    console.log(`[E2E v8.1] Ports éphémères -> PC: ${pcPort}, LAN: ${lanPort}`);

    // Stubs IPC Electron minimaux pour pcWin (comme test_core_modules.js)
    ipcMain.handle('is-fullscreen', () => false);
    ipcMain.handle('set-display-wake-lock', () => ({ active: false }));
    ipcMain.handle('yt-auth:open-login', async () => ({ ok: false, cancelled: true }));
    ipcMain.handle('yt-auth:refresh-cookies', async () => ({ ok: false, cancelled: true }));
    ipcMain.handle('yt-auth:clear-session', async () => ({ ok: true }));
    ipcMain.handle('tray:set-settings', () => ({ minimizeToTray: false, lang: 'fr' }));
    ipcMain.handle('mini-player:toggle', () => ({ open: false }));
    ipcMain.handle('mini-player:close', () => ({ open: false }));
    ipcMain.handle('window:show-main', () => ({ shown: true }));
    ipcMain.handle('open-folder', () => ({ success: true }));

    const pyProc = spawn(
        pyCmd,
        [
            path.join(projectRoot, 'scripts', '_e2e_v81_sandbox_server.py'),
            '--pc-port', String(pcPort),
            '--lan-port', String(lanPort),
            '--sandbox-root', sandboxRoot,
        ],
        {
            cwd: projectRoot,
            env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1' }),
        }
    );

    pyProc.stderr.on('data', (chunk) => {
        const txt = chunk.toString('utf-8');
        if (txt.includes('_ProactorBasePipeTransport._call_connection_lost') || txt.includes('WinError 10054')) {
            pythonProactorNoise.push(txt.trim());
            return;
        }
        if (txt.includes('Traceback') || txt.includes('ERROR')) {
            pythonExceptions.push(txt.trim());
            console.error('[PY STDERR]', txt.trim());
        }
    });

    let pcWin = null;
    let ownerWin = null;
    let guestWin = null;

    try {
        const bootstrapPath = path.join(sandboxRoot, 'bootstrap.json');
        await waitFor(() => fs.existsSync(bootstrapPath), { timeoutMs: 25000, label: 'bootstrap.json' });
        const boot = JSON.parse(fs.readFileSync(bootstrapPath, 'utf-8'));

        await waitFor(async () => {
            try {
                const r1 = await httpRequest(`http://127.0.0.1:${pcPort}/api/config`, { timeout: 2000 });
                const r2 = await httpRequest(`http://127.0.0.1:${lanPort}/`, { timeout: 2000 });
                return r1.status === 200 && r2.status === 200;
            } catch (_) { return false; }
        }, { timeoutMs: 20000, label: 'Serveurs PC + LAN prêts' });

        console.log(`[E2E v8.1] Serveurs prêts (Guest PIN=${boot.guestPin}, Owner PIN=${boot.ownerPin})`);

        pcWin = createHeadlessWindow('pc-host', 1280, 800, true);
        ownerWin = createHeadlessWindow('remote-owner', 420, 840, false);
        guestWin = createHeadlessWindow('remote-guest', 420, 840, false);
        // Simuler un iPhone Safari sur guestWin pour valider le flux bouton iOS (sans auto-consommation avant le test 403)
        guestWin.webContents.setUserAgent(
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
        );
        attachWindowLoggers(pcWin, 'pc');
        attachWindowLoggers(ownerWin, 'owner');
        attachWindowLoggers(guestWin, 'guest');

        await Promise.all([
            pcWin.loadURL(`http://127.0.0.1:${pcPort}/`),
            ownerWin.loadURL(`http://127.0.0.1:${lanPort}/`),
            guestWin.loadURL(`http://127.0.0.1:${lanPort}/`),
        ]);

        // Attendre que RemoteBridge et AudioPlayer soient initialisés sur pcWin
        await waitFor(async () => {
            return await pcWin.webContents.executeJavaScript(`
                Boolean(window.RemoteBridge && window.AudioPlayer && window.RadioManager && window.ws && window.ws.readyState === 1)
            `);
        }, { timeoutMs: 15000, label: 'pcWin RemoteBridge + WebSocket connecté' });

        // Activer explicitement le Mode Ambiance sur pcWin pour prouver qu'il n'est jamais perturbé
        await pcWin.webContents.executeJavaScript(`
            (function() {
                if (window.AudioPlayer && window.AudioPlayer.audio) {
                    window.AudioPlayer.audio.muted = true;
                }
                const ambOverlay = document.getElementById('ambient-mode-overlay');
                if (ambOverlay && getComputedStyle(ambOverlay).display === 'none') {
                    const btn = document.getElementById('btn-ambient-mode');
                    if (btn) btn.click();
                    if (getComputedStyle(ambOverlay).display === 'none') {
                        ambOverlay.style.display = 'flex';
                        ambOverlay.classList.add('active');
                    }
                }
                if (window.RemoteBridge && typeof window.RemoteBridge.pushState === 'function') {
                    window.RemoteBridge.pushState(true);
                }
            })();
        `);

        // =========================================================================
        // SCÉNARIO 1 : Auth, cookies HttpOnly & séparation visuelle des rôles
        // =========================================================================
        console.log('\n--- SCÉNARIO 1 : Auth, cookies HttpOnly & séparation des rôles ---');

        async function loginRemote(win, pin, nickname) {
            await win.webContents.executeJavaScript(`
                (function() {
                    const nick = document.getElementById('nickname-input');
                    const pinEl = document.getElementById('pin-input');
                    const btn = document.getElementById('pin-submit');
                    if (nick) { nick.value = ${JSON.stringify(nickname)}; nick.dispatchEvent(new Event('input', { bubbles: true })); }
                    if (pinEl) { pinEl.value = ${JSON.stringify(pin)}; pinEl.dispatchEvent(new Event('input', { bubbles: true })); }
                    if (btn) btn.click();
                })();
            `);
            await waitFor(async () => {
                return await win.webContents.executeJavaScript(`
                    Boolean(document.getElementById('screen-remote') && document.getElementById('screen-remote').classList.contains('active'))
                `);
            }, { timeoutMs: 10000, label: `login ${nickname}` });
        }

        await loginRemote(ownerWin, boot.ownerPin, 'AdminHost');
        await loginRemote(guestWin, boot.guestPin, 'InviteAlice');

        // Attendre que les WebSockets des 2 remotes soient connectés
        await waitFor(async () => {
            const st = await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/status`);
            return Boolean(st.json && st.json.connected_clients >= 2 && st.json.owner_clients >= 1 && st.json.guest_clients >= 1);
        }, { timeoutMs: 8000, label: '2 clients LAN enregistrés' });

        // Vérifier cookies HttpOnly dans chaque partition Electron distincte
        const ownerCookies = await ownerWin.webContents.session.cookies.get({ url: `http://127.0.0.1:${lanPort}/` });
        const guestCookies = await guestWin.webContents.session.cookies.get({ url: `http://127.0.0.1:${lanPort}/` });
        const ownerSidCookie = ownerCookies.find((c) => c.name === 'ss_remote_sid');
        const guestSidCookie = guestCookies.find((c) => c.name === 'ss_remote_sid');

        recordCheck(1, 'Cookie HttpOnly ss_remote_sid posé pour Owner et Guest (valeurs distinctes)',
            Boolean(ownerSidCookie && ownerSidCookie.httpOnly && guestSidCookie && guestSidCookie.httpOnly && ownerSidCookie.value !== guestSidCookie.value),
            `ownerHttpOnly=${Boolean(ownerSidCookie && ownerSidCookie.httpOnly)}, guestHttpOnly=${Boolean(guestSidCookie && guestSidCookie.httpOnly)}`
        );

        // Vérifier les 4 onglets + séparation visuelle des rôles dans le DOM réel
        const domCheckS1 = await Promise.all([
            ownerWin.webContents.executeJavaScript(`
                (function() {
                    const tabs = Array.from(document.querySelectorAll('.bottom-nav .nav-tab')).map(b => b.dataset.tab);
                    const vidBtn = document.getElementById('online-filter-videos');
                    const sasSubtab = document.getElementById('online-subtab-sas');
                    const subtabsBox = document.getElementById('online-owner-subtabs');
                    const ownerBadge = document.getElementById('owner-badge');
                    return {
                        ownerBadgeVisible: ownerBadge ? getComputedStyle(ownerBadge).display !== 'none' : false,
                        tabs,
                        vidVisible: vidBtn ? getComputedStyle(vidBtn).display !== 'none' : false,
                        subtabsVisible: subtabsBox ? getComputedStyle(subtabsBox).display !== 'none' : false,
                        sasSubtabExists: Boolean(sasSubtab)
                    };
                })();
            `),
            guestWin.webContents.executeJavaScript(`
                (function() {
                    const tabs = Array.from(document.querySelectorAll('.bottom-nav .nav-tab')).map(b => b.dataset.tab);
                    const vidBtn = document.getElementById('online-filter-videos');
                    const subtabsBox = document.getElementById('online-owner-subtabs');
                    const ownerBadge = document.getElementById('owner-badge');
                    const sasBtns = document.querySelectorAll('.online-btn-sas').length;
                    return {
                        ownerBadgeVisible: ownerBadge ? getComputedStyle(ownerBadge).display !== 'none' : false,
                        tabs,
                        vidVisible: vidBtn ? getComputedStyle(vidBtn).display !== 'none' : false,
                        subtabsVisible: subtabsBox ? getComputedStyle(subtabsBox).display !== 'none' : false,
                        sasBtns
                    };
                })();
            `),
        ]);
        const ownerDom1 = domCheckS1[0];
        const guestDom1 = domCheckS1[1];

        recordCheck(1, '4 onglets visibles dans .bottom-nav (Lecteur, Bibliothèque, En ligne, Radios)',
            JSON.stringify(ownerDom1.tabs) === JSON.stringify(['player', 'library', 'online', 'radios']) &&
            JSON.stringify(guestDom1.tabs) === JSON.stringify(['player', 'library', 'online', 'radios']),
            `owner=${ownerDom1.tabs.join(',')}`
        );
        recordCheck(1, 'Séparation DOM stricte Owner vs Guest (Clips vidéo & Sas PC invisibles pour Guest)',
            ownerDom1.ownerBadgeVisible && ownerDom1.vidVisible && ownerDom1.subtabsVisible && ownerDom1.sasSubtabExists &&
            !guestDom1.ownerBadgeVisible && !guestDom1.vidVisible && !guestDom1.subtabsVisible && guestDom1.sasBtns === 0,
            `owner(badge=${ownerDom1.ownerBadgeVisible},vid=${ownerDom1.vidVisible},sas=${ownerDom1.subtabsVisible}) guest(badge=${guestDom1.ownerBadgeVisible},vid=${guestDom1.vidVisible},sas=${guestDom1.subtabsVisible},btns=${guestDom1.sasBtns})`
        );

        // Placer Guest sur l'onglet En ligne puis couper la permission `online` depuis le tiroir Owner en direct
        await guestWin.webContents.executeJavaScript(`document.getElementById('nav-tab-online').click();`);
        await waitFor(async () => guestWin.webContents.executeJavaScript(
            `document.getElementById('pane-online').classList.contains('active')`
        ), { label: 'Guest sur pane-online' });

        await ownerWin.webContents.executeJavaScript(`document.getElementById('btn-owner-guests').click();`);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `Boolean(document.querySelector('#owner-guests-list [data-perm-key="online"]'))`
        ), { label: 'Bouton permission online dans tiroir Owner' });

        // Cliquer sur le toggle `online` pour le désactiver
        await ownerWin.webContents.executeJavaScript(`
            document.querySelector('#owner-guests-list [data-perm-key="online"]').click();
        `);

        const guestKickedFromOnline = await waitFor(async () => {
            return await guestWin.webContents.executeJavaScript(`
                (function() {
                    const tab = document.getElementById('nav-tab-online');
                    const playerActive = document.getElementById('pane-player').classList.contains('active');
                    const locked = Boolean(tab && (tab.disabled || tab.classList.contains('perm-locked')));
                    return (playerActive && locked) ? { playerActive, locked } : null;
                })();
            `);
        }, { timeoutMs: 8000, label: 'Guest éjecté de En ligne et onglet verrouillé' });
        recordCheck(1, 'Coupure live permission online par Owner -> Guest basculé sur Lecteur + onglet verrouillé',
            Boolean(guestKickedFromOnline && guestKickedFromOnline.playerActive && guestKickedFromOnline.locked)
        );

        // Réactiver `online=True` depuis le tiroir Owner et vérifier déverrouillage
        await ownerWin.webContents.executeJavaScript(`
            document.querySelector('#owner-guests-list [data-perm-key="online"]').click();
        `);
        const guestOnlineRestored = await waitFor(async () => {
            return await guestWin.webContents.executeJavaScript(`
                (function() {
                    const tab = document.getElementById('nav-tab-online');
                    return tab && !tab.disabled && !tab.classList.contains('perm-locked');
                })();
            `);
        }, { timeoutMs: 8000, label: 'Onglet En ligne déverrouillé' });
        await ownerWin.webContents.executeJavaScript(`document.getElementById('owner-drawer-close').click();`);
        recordCheck(1, 'Réactivation live permission online -> onglet En ligne déverrouillé chez Guest', Boolean(guestOnlineRestored));

        // =========================================================================
        // SCÉNARIO 2 : Recherche silencieuse & écoute en ligne sans perturber Ambiance
        // =========================================================================
        console.log('\n--- SCÉNARIO 2 : Recherche silencieuse & écoute en ligne ---');

        await guestWin.webContents.executeJavaScript(`
            (function() {
                document.getElementById('nav-tab-online').click();
                const inp = document.getElementById('online-search-input');
                inp.value = 'Neon Echo';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                document.getElementById('online-search-go').click();
            })();
        `);

        const searchRenderS2 = await waitFor(async () => {
            return await guestWin.webContents.executeJavaScript(`
                (function() {
                    const rows = Array.from(document.querySelectorAll('#online-results-list .lib-row'));
                    if (!rows.length) return null;
                    const texts = rows.map(r => r.textContent || '');
                    const hasVideo = texts.some(t => t.includes('Official Video') || t.includes('Clip'));
                    const hasSasBtn = document.querySelectorAll('#online-results-list .online-btn-sas').length > 0;
                    return { count: rows.length, hasVideo, hasSasBtn, titles: texts };
                })();
            `);
        }, { timeoutMs: 8000, label: 'Résultats recherche en ligne chez Guest' });

        recordCheck(2, 'Recherche Guest dans #pane-online retourne uniquement des résultats audio (0 clip, 0 bouton Sas)',
            searchRenderS2.count >= 2 && !searchRenderS2.hasVideo && !searchRenderS2.hasSasBtn,
            `rows=${searchRenderS2.count}, hasVideo=${searchRenderS2.hasVideo}, hasSasBtn=${searchRenderS2.hasSasBtn}`
        );

        // Tentative directe GET /api/online/search?q=test&type=videos avec jeton Guest -> HTTP 403
        const guestToken = await guestWin.webContents.executeJavaScript(`
            sessionStorage.getItem('soundstash_remote_token') || ''
        `);
        const ownerToken = await ownerWin.webContents.executeJavaScript(`
            localStorage.getItem('soundstash_remote_owner_token') || ''
        `);
        const videoAttempt = await httpRequest(
            `http://127.0.0.1:${lanPort}/api/online/search?q=test&type=videos`,
            { headers: { Authorization: `Bearer ${guestToken}` } }
        );
        recordCheck(2, 'Tentative directe Guest GET /api/online/search?type=videos rejetée en HTTP 403',
            videoAttempt.status === 403,
            `HTTP ${videoAttempt.status}`
        );

        // Guest clique sur « Ajouter à la file » sur la première piste (Night Pulse)
        await guestWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#online-results-list .lib-row'));
                const songRow = rows.find(r => (r.textContent || '').includes('Night Pulse'));
                if (!songRow) throw new Error('Ligne Night Pulse introuvable');
                const btnQ = songRow.querySelector('button[title*="file"], button[title*="queue"]');
                if (!btnQ) throw new Error('Bouton Ajouter à la file introuvable');
                btnQ.click();
            })();
        `);

        const pcQueueCheck = await waitFor(async () => {
            return await pcWin.webContents.executeJavaScript(`
                (function() {
                    const q = (window.AudioPlayer && window.AudioPlayer.userQueue) || [];
                    const found = q.find(t => t && t.video_id === 'e2eTrk00001');
                    if (!found) return null;
                    const ambEl = document.getElementById('ambient-mode-overlay');
                    const ambActive = Boolean(ambEl && getComputedStyle(ambEl).display !== 'none');
                    const workshopOpen = Boolean(document.getElementById('workshop-drawer') && document.getElementById('workshop-drawer').classList.contains('open'));
                    const modalOpen = typeof window.isCustomModalOpen === 'function' ? window.isCustomModalOpen() : false;
                    return { title: found.title, isOnline: Boolean(found.is_online), ambActive, workshopOpen, modalOpen };
                })();
            `);
        }, { timeoutMs: 8000, label: 'Piste en ligne ajoutée dans AudioPlayer.userQueue sur PC' });

        recordCheck(2, 'Ajout à la file PC silencieux (userQueue OK, Mode Ambiance préservé, 0 Atelier/modale)',
            Boolean(pcQueueCheck && pcQueueCheck.isOnline && pcQueueCheck.ambActive && !pcQueueCheck.workshopOpen && !pcQueueCheck.modalOpen),
            JSON.stringify(pcQueueCheck)
        );

        // Vérifier le proxy /api/remote/cover (domaine autorisé i.ytimg.com vs rejet SSRF/domaine non listé)
        await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/state`, {
            method: 'POST',
            json: {
                title: 'Night Pulse',
                artist: 'Neon Echo',
                album: 'Synthetic Waves',
                isPlaying: true,
                cover_remote_url: 'https://i.ytimg.com/vi/e2eTrk00001/hqdefault.jpg',
            },
        });
        const coverAllowed = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/cover?token=${encodeURIComponent(guestToken)}`);
        const isJpeg = coverAllowed.raw.length > 20 && coverAllowed.raw[0] === 0xff && coverAllowed.raw[1] === 0xd8;

        // Rejet SSRF (http://127.0.0.1) et domaine non listé (https://evil.example) -> 204 No Content (URL ignorée)
        await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/state`, {
            method: 'POST',
            json: {
                title: 'Evil Local',
                artist: 'Attacker',
                isPlaying: true,
                cover_remote_url: 'http://127.0.0.1:8000/secret.jpg',
            },
        });
        const coverSsrf = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/cover?token=${encodeURIComponent(guestToken)}`);

        await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/state`, {
            method: 'POST',
            json: {
                title: 'Evil Domain',
                artist: 'Attacker',
                isPlaying: true,
                cover_remote_url: 'https://evil.example/cover.jpg',
            },
        });
        const coverEvil = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/cover?token=${encodeURIComponent(guestToken)}`);

        recordCheck(2, 'Proxy /api/remote/cover sert i.ytimg.com (200 JPEG) et rejette 127.0.0.1 + evil.example (204)',
            coverAllowed.status === 200 && isJpeg && coverSsrf.status === 204 && coverEvil.status === 204,
            `ytimg=${coverAllowed.status}(jpeg=${isJpeg}), ssrf=${coverSsrf.status}, evil=${coverEvil.status}`
        );

        // =========================================================================
        // SCÉNARIO 3 : Synchronisation bidirectionnelle des demandes Admin (TTL 10 min)
        // =========================================================================
        console.log('\n--- SCÉNARIO 3 : Synchronisation bidirectionnelle des demandes Admin ---');

        async function guestClickPlayNow(trackTitle) {
            await guestWin.webContents.executeJavaScript(`
                (function() {
                    const rows = Array.from(document.querySelectorAll('#online-results-list .lib-row'));
                    const songRow = rows.find(r => (r.textContent || '').includes(${JSON.stringify(trackTitle)}));
                    if (!songRow) throw new Error('Ligne introuvable: ' + ${JSON.stringify(trackTitle)});
                    const btns = Array.from(songRow.querySelectorAll('button.lib-action-btn'));
                    // Bouton 0 = Queue, Bouton 1 = Lire maintenant / Demander la lecture
                    const btnPlay = btns[1];
                    if (!btnPlay) throw new Error('Bouton PlayNow introuvable');
                    btnPlay.click();
                })();
            `);
        }

        // Test A : Guest soumet Lire maintenant -> visible partout -> Owner accepte -> PC joue + 409 au second resolve
        await guestClickPlayNow('Night Pulse');

        const s3Visible = await waitFor(async () => {
            const [gCard, pBanner, oBanner] = await Promise.all([
                guestWin.webContents.executeJavaScript(`
                    (function() {
                        const c = document.getElementById('online-pending-card');
                        const cd = document.getElementById('online-pending-cd');
                        return (c && c.classList.contains('visible')) ? { visible: true, cd: cd ? cd.textContent.trim() : '' } : null;
                    })();
                `),
                pcWin.webContents.executeJavaScript(`
                    (function() {
                        const b = document.getElementById('remote-request-banner');
                        const visible = Boolean(b && b.style.display !== 'none');
                        return visible ? { visible } : null;
                    })();
                `),
                ownerWin.webContents.executeJavaScript(`
                    (function() {
                        const b = document.getElementById('owner-request-banner');
                        const badge = document.getElementById('owner-pending-badge');
                        const visible = Boolean(b && b.classList.contains('visible'));
                        return visible ? { visible, badgeText: badge ? badge.textContent.trim() : '', badgeVis: badge ? badge.classList.contains('visible') : false } : null;
                    })();
                `),
            ]);
            return (gCard && pBanner && oBanner) ? { gCard, pBanner, oBanner } : null;
        }, { timeoutMs: 8000, label: 'Demande visible simultanément Guest + PC + Owner' });

        const stBeforeAccept = await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/status`);
        const reqIdA = (stBeforeAccept.json && stBeforeAccept.json.pending_requests && stBeforeAccept.json.pending_requests[0] && stBeforeAccept.json.pending_requests[0].request_id) || '';

        recordCheck(3, 'Test A — Demande Lire maintenant affichée simultanément Guest (~10:00), PC et Owner (bannière + badge)',
            Boolean(s3Visible && s3Visible.gCard.visible && s3Visible.pBanner.visible && s3Visible.oBanner.visible && s3Visible.oBanner.badgeVis && /^(09|10):/.test(s3Visible.gCard.cd) && reqIdA),
            `guestCd=${s3Visible.gCard.cd}, pcReqId=${reqIdA}, ownerBadge=${s3Visible.oBanner.badgeText}`
        );

        // Owner clique Accepter
        await ownerWin.webContents.executeJavaScript(`document.getElementById('owner-req-accept').click();`);

        const s3AAccepted = await waitFor(async () => {
            const [gGone, pGone, oGone, pcPlaying] = await Promise.all([
                guestWin.webContents.executeJavaScript(`!document.getElementById('online-pending-card').classList.contains('visible')`),
                pcWin.webContents.executeJavaScript(`document.getElementById('remote-request-banner').style.display === 'none'`),
                ownerWin.webContents.executeJavaScript(`!document.getElementById('owner-request-banner').classList.contains('visible')`),
                pcWin.webContents.executeJavaScript(`
                    Boolean(window.AudioPlayer && window.AudioPlayer.currentTrack && window.AudioPlayer.currentTrack.video_id === 'e2eTrk00001')
                `),
            ]);
            return (gGone && pGone && oGone && pcPlaying) ? { gGone, pGone, oGone, pcPlaying } : null;
        }, { timeoutMs: 8000, label: 'Acceptation Owner propagée PC + Guest' });

        // Seconde résolution côté PC -> HTTP 409 already_resolved
        const dupResolve = await httpRequest(
            `http://127.0.0.1:${pcPort}/api/remote/requests/${encodeURIComponent(reqIdA)}/resolve`,
            { method: 'POST', json: { decision: 'accept' } }
        );
        recordCheck(3, 'Test A — Validation depuis Owner -> PC joue, bannières effacées partout & 2e résolution PC renvoie 409',
            Boolean(s3AAccepted && dupResolve.status === 409),
            `dupResolve=HTTP ${dupResolve.status} (${dupResolve.text.slice(0, 80)})`
        );

        // Test B : Guest soumet une demande puis clique Annuler -> disparaît immédiatement sur PC et Owner
        await guestClickPlayNow('Solar Drift');
        await waitFor(async () => {
            const [pVis, oVis, gVis] = await Promise.all([
                pcWin.webContents.executeJavaScript(`document.getElementById('remote-request-banner').style.display !== 'none'`),
                ownerWin.webContents.executeJavaScript(`document.getElementById('owner-request-banner').classList.contains('visible')`),
                guestWin.webContents.executeJavaScript(`document.getElementById('online-pending-card').classList.contains('visible')`),
            ]);
            return pVis && oVis && gVis;
        }, { timeoutMs: 8000, label: 'Test B demande visible partout' });

        await guestWin.webContents.executeJavaScript(`document.getElementById('btn-online-pending-cancel').click();`);
        const s3BCancelled = await waitFor(async () => {
            const [gGone, pGone, oGone] = await Promise.all([
                guestWin.webContents.executeJavaScript(`!document.getElementById('online-pending-card').classList.contains('visible')`),
                pcWin.webContents.executeJavaScript(`document.getElementById('remote-request-banner').style.display === 'none'`),
                ownerWin.webContents.executeJavaScript(`!document.getElementById('owner-request-banner').classList.contains('visible')`),
            ]);
            return gGone && pGone && oGone;
        }, { timeoutMs: 8000, label: 'Annulation Guest retirée partout' });
        recordCheck(3, 'Test B — Annulation par Guest -> demande retirée immédiatement sur PC et Owner', Boolean(s3BCancelled));

        // Test C : Guest soumet une demande -> PC la refuse -> disparaît chez Owner et Guest reçoit statut refusé
        await guestClickPlayNow('Solar Drift');
        await waitFor(async () => {
            const [pVis, oVis, gVis] = await Promise.all([
                pcWin.webContents.executeJavaScript(`document.getElementById('remote-request-banner').style.display !== 'none'`),
                ownerWin.webContents.executeJavaScript(`document.getElementById('owner-request-banner').classList.contains('visible')`),
                guestWin.webContents.executeJavaScript(`document.getElementById('online-pending-card').classList.contains('visible')`),
            ]);
            return pVis && oVis && gVis;
        }, { timeoutMs: 8000, label: 'Test C demande visible partout' });

        await pcWin.webContents.executeJavaScript(`document.getElementById('btn-remote-req-decline').click();`);
        const s3CDeclined = await waitFor(async () => {
            const [gGone, pGone, oGone, gToast] = await Promise.all([
                guestWin.webContents.executeJavaScript(`!document.getElementById('online-pending-card').classList.contains('visible')`),
                pcWin.webContents.executeJavaScript(`document.getElementById('remote-request-banner').style.display === 'none'`),
                ownerWin.webContents.executeJavaScript(`!document.getElementById('owner-request-banner').classList.contains('visible')`),
                guestWin.webContents.executeJavaScript(`(document.getElementById('rm-toast') && document.getElementById('rm-toast').textContent) || ''`),
            ]);
            return (gGone && pGone && oGone) ? { gToast } : null;
        }, { timeoutMs: 8000, label: 'Refus PC propagé Owner + Guest' });
        recordCheck(3, 'Test C — Refus depuis PC -> disparaît chez Owner & Guest notifié',
            Boolean(s3CDeclined && /refus|declin/i.test(s3CDeclined.gToast)),
            `guestToast="${s3CDeclined ? s3CDeclined.gToast : ''}"`
        );

        // =========================================================================
        // SCÉNARIO 4 : Téléchargement invité « À emporter » isolé + Cookie HttpOnly + Zéro persistance
        // =========================================================================
        console.log('\n--- SCÉNARIO 4 : Téléchargement invité isolé + Cookie HttpOnly ---');

        // Mettre AudioPlayer en pause avant la capture disque du Scénario 4 (évite les écritures playback_stats.json concurrentes)
        await pcWin.webContents.executeJavaScript(`
            if (window.AudioPlayer && window.AudioPlayer.audio) { window.AudioPlayer.audio.pause(); }
            true;
        `);
        await new Promise((r) => setTimeout(r, 250));

        const tempSnapBefore = walkDirSnapshot(boot.tempDir);
        const libSnapBefore = walkDirSnapshot(boot.libraryDir);
        const sqlBefore = inspectSqliteAlbumViaPython(pyCmd, boot.sqlitePath, 'Synthetic Waves');

        // Guest ouvre l'album "Synthetic Waves" et clique sur « Mobile » (Télécharger album)
        await guestWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#online-results-list .lib-row'));
                const albRow = rows.find(r => (r.textContent || '').includes('Synthetic Waves') && (r.textContent || '').includes('Album'));
                if (!albRow) throw new Error('Album Synthetic Waves introuvable');
                albRow.querySelector('.list-item-main').click();
            })();
        `);

        await waitFor(async () => guestWin.webContents.executeJavaScript(
            `document.getElementById('online-album-crumb').classList.contains('visible') && document.querySelectorAll('#online-album-actions button').length >= 3`
        ), { timeoutMs: 8000, label: 'Vue détail album Synthetic Waves chez Guest' });

        // Cliquer sur le 3e bouton d'action d'album (Mobile / Download)
        await guestWin.webContents.executeJavaScript(`
            (function() {
                const btns = Array.from(document.querySelectorAll('#online-album-actions button'));
                const btnDl = btns.find(b => /Mobile|Download/i.test(b.textContent || ''));
                if (!btnDl) throw new Error('Bouton téléchargement album introuvable');
                btnDl.click();
            })();
        `);

        // Vérifier pending_approval chez Guest + demande visible chez Owner
        await waitFor(async () => {
            const [gPend, oBanner] = await Promise.all([
                guestWin.webContents.executeJavaScript(`document.getElementById('online-pending-card').classList.contains('visible')`),
                ownerWin.webContents.executeJavaScript(`document.getElementById('owner-request-banner').classList.contains('visible')`),
            ]);
            return gPend && oBanner;
        }, { timeoutMs: 8000, label: 'Demande guest_download visible Guest + Owner' });
        recordCheck(4, 'Guest (download=False) déclenche pending_approval visible sur Owner', true);

        // Owner accepte -> job démarre automatiquement sans reclic côté Guest jusqu'à ready
        await ownerWin.webContents.executeJavaScript(`document.getElementById('owner-req-accept').click();`);

        const readyLink = await waitFor(async () => {
            return await guestWin.webContents.executeJavaScript(`
                (function() {
                    const card = document.getElementById('dl-progress-card');
                    const link = document.getElementById('dl-save-link');
                    if (!card || !card.classList.contains('visible')) return null;
                    if (!link || !link.classList.contains('visible')) return null;
                    const href = link.getAttribute('href') || '';
                    return href.includes('/api/library/download/file/') ? href : null;
                })();
            `);
        }, { timeoutMs: 20000, label: 'Job export invité passé automatiquement à ready chez Guest' });
        recordCheck(4, 'Validation Owner démarre automatiquement le job isolé et affiche #dl-save-link chez Guest',
            Boolean(readyLink && readyLink.includes('/api/library/download/file/')),
            readyLink
        );

        const ticketUrl = `http://127.0.0.1:${lanPort}${readyLink}`;

        // Sécurité AVANT consommation : sans cookie -> 403, avec cookie Owner -> 403
        const noCookieRes = await httpRequest(ticketUrl);
        const ownerCookieRes = await httpRequest(ticketUrl, {
            headers: { Cookie: `ss_remote_sid=${ownerSidCookie.value}` },
        });
        recordCheck(4, 'Sécurité ticket HttpOnly : sans cookie -> 403, cookie Owner -> 403',
            noCookieRes.status === 403 && ownerCookieRes.status === 403,
            `noCookie=${noCookieRes.status}, ownerCookie=${ownerCookieRes.status}`
        );

        // Guest télécharge via son vrai cookie HttpOnly depuis le contexte browser guestWin
        const guestZipRes = await guestWin.webContents.executeJavaScript(`
            (async function() {
                const resp = await fetch(${JSON.stringify(readyLink)}, { credentials: 'include' });
                const buf = await resp.arrayBuffer();
                const bytes = new Uint8Array(buf);
                let bin = '';
                for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
                return {
                    status: resp.status,
                    contentType: resp.headers.get('content-type') || '',
                    size: bytes.length,
                    isZipMagic: bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04,
                    b64: btoa(bin)
                };
            })();
        `);
        const zipInfo = guestZipRes.isZipMagic ? inspectZipEntriesViaPython(pyCmd, guestZipRes.b64) : { ok: false, entries: [] };
        const audioEntries = (zipInfo.entries || []).filter((e) => e.name.endsWith('.m4a'));
        const allStored = (zipInfo.entries || []).every((e) => e.compress_type === 0);

        recordCheck(4, 'Guest télécharge le .zip via cookie HttpOnly (200 OK, ZIP_STORED valide, 2 pistes taggées)',
            guestZipRes.status === 200 && guestZipRes.isZipMagic && audioEntries.length === 2 && allStored,
            `HTTP ${guestZipRes.status}, size=${guestZipRes.size}, entries=${(zipInfo.entries || []).map(e => e.name).join(',')}, stored=${allStored}`
        );

        // Attendre brièvement la BackgroundTask de suppression de TEMP_GUEST_EXPORTS_DIR/<job_id>/
        const guestExportPurged = await waitFor(() => {
            if (!fs.existsSync(boot.guestExportsDir)) return true;
            const leftovers = fs.readdirSync(boot.guestExportsDir);
            return leftovers.length === 0;
        }, { timeoutMs: 8000, label: 'Purge post-livraison de temp_guest_exports/<job_id>' });

        const tempSnapAfter = walkDirSnapshot(boot.tempDir);
        const libSnapAfter = walkDirSnapshot(boot.libraryDir);
        const libChangedKeys = Object.keys(Object.assign({}, libSnapBefore, libSnapAfter))
            .filter((k) => libSnapBefore[k] !== libSnapAfter[k]);
        const sqlAfter = inspectSqliteAlbumViaPython(pyCmd, boot.sqlitePath, 'Synthetic Waves');

        recordCheck(4, 'Isolation absolue : 0 écriture dans temp_downloads, library_dir ou SQLite + purge temp_guest_exports/<job_id>',
            guestExportPurged &&
            JSON.stringify(tempSnapBefore) === JSON.stringify(tempSnapAfter) &&
            libChangedKeys.length === 0 &&
            sqlBefore.total_albums === sqlAfter.total_albums &&
            sqlBefore.total_tracks === sqlAfter.total_tracks &&
            sqlAfter.matched === null,
            `purged=${guestExportPurged}, tempUnchanged=${JSON.stringify(tempSnapBefore) === JSON.stringify(tempSnapAfter)}, libChanged=[${libChangedKeys.join(',')}], sqlAlbums=${sqlAfter.total_albums}`
        );

        // =========================================================================
        // SCÉNARIO 5 : Parcours Propriétaire complet (Sas -> Édition -> Intégration)
        // =========================================================================
        console.log('\n--- SCÉNARIO 5 : Parcours Propriétaire complet (Sas -> Édition -> Intégration) ---');

        // Contrôle sécurité : Guest bloqué sur /api/owner/sas (403) + 0 chemin Windows dans JSON Owner
        const guestSasAttempt = await httpRequest(`http://127.0.0.1:${lanPort}/api/owner/sas`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        const ownerSasRaw = await httpRequest(`http://127.0.0.1:${lanPort}/api/owner/sas`, {
            headers: { Authorization: `Bearer ${ownerToken}` },
        });
        const ownerSasAlb = (ownerSasRaw.json && ownerSasRaw.json.albums && ownerSasRaw.json.albums[0]) || null;
        const ownerSasDetailRaw = ownerSasAlb
            ? await httpRequest(`http://127.0.0.1:${lanPort}/api/owner/sas/${encodeURIComponent(ownerSasAlb.sas_id)}`, {
                headers: { Authorization: `Bearer ${ownerToken}` },
            })
            : { status: 0, text: '' };

        const winPathRe = /[A-Za-z]:\\|\\\\|temp_downloads/i;
        const hasPathLeak = winPathRe.test(ownerSasRaw.text) || winPathRe.test(ownerSasDetailRaw.text);

        recordCheck(5, 'Sécurité /api/owner/sas* : Guest -> 403, Owner -> 200 avec sas_id opaque et 0 fuite de chemin Windows',
            guestSasAttempt.status === 403 && ownerSasRaw.status === 200 && Boolean(ownerSasAlb && ownerSasAlb.sas_id) && ownerSasDetailRaw.status === 200 && !hasPathLeak,
            `guest=${guestSasAttempt.status}, owner=${ownerSasRaw.status}, sas_id=${ownerSasAlb ? ownerSasAlb.sas_id : 'none'}, pathLeak=${hasPathLeak}`
        );

        // Owner ouvre En ligne -> sous-onglet Sas PC -> clique l'album Sas Band - Sas Record
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                document.getElementById('nav-tab-online').click();
                document.getElementById('online-subtab-sas').click();
            })();
        `);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.querySelectorAll('#owner-sas-albums .sas-album-card, #owner-sas-albums .lib-row').length > 0`
        ), { timeoutMs: 8000, label: 'Album Sas rendu dans #owner-sas-albums' });

        // Correctif #1 : injecter une valeur résiduelle factice puis vérifier que openOwnerSasEditSheet vide & verrouille le formulaire pendant le chargement
        const modalLoadingGuard = await ownerWin.webContents.executeJavaScript(`
            (function() {
                const albInp = document.getElementById('sas-edit-album');
                if (albInp) albInp.value = 'STALE_PREVIOUS_ALBUM';
                const el = document.querySelector('#owner-sas-albums .sas-album-card, #owner-sas-albums .lib-row');
                if (!el) throw new Error('Carte Sas introuvable');
                el.click();
                return {
                    modalVisible: document.getElementById('owner-sas-edit-modal').classList.contains('visible'),
                    clearedImmediately: albInp ? albInp.value === '' : false,
                    inputDisabled: albInp ? Boolean(albInp.disabled) : false,
                    saveDisabled: Boolean(document.getElementById('btn-sas-save-tags').disabled),
                    integrateDisabled: Boolean(document.getElementById('btn-sas-integrate').disabled)
                };
            })();
        `);
        recordCheck(5, 'Correctif #1 — Fiche Sas vide les champs résiduels et verrouille le formulaire pendant le chargement',
            Boolean(modalLoadingGuard.modalVisible && modalLoadingGuard.clearedImmediately && modalLoadingGuard.inputDisabled && modalLoadingGuard.saveDisabled && modalLoadingGuard.integrateDisabled),
            JSON.stringify(modalLoadingGuard)
        );
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.getElementById('owner-sas-edit-modal').classList.contains('visible') && !document.getElementById('sas-edit-album').disabled && document.getElementById('sas-edit-album').value === 'Sas Record'`
        ), { timeoutMs: 8000, label: 'Fiche édition rapide Sas ouverte, hydratée et déverrouillée' });

        // Modifier Genre -> "Electronic" et Année -> "2024", puis cliquer Enregistrer les tags
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                document.getElementById('sas-edit-genre').value = 'Electronic';
                document.getElementById('sas-edit-year').value = '2024';
                document.getElementById('btn-sas-save-tags').click();
                return true;
            })();
        `);

        const diskTagsPersisted = await waitFor(async () => {
            const btnReady = await ownerWin.webContents.executeJavaScript(`!document.getElementById('btn-sas-save-tags').disabled`);
            const sasFolder = path.join(boot.tempDir, 'Sas Band - Sas Record');
            if (!btnReady || !fs.existsSync(sasFolder)) return null;
            const info = readAudioTagsViaPython(pyCmd, sasFolder);
            return (info.genre === 'Electronic' && String(info.year) === '2024') ? info : null;
        }, { timeoutMs: 12000, label: 'Persistance réelle Genre=Electronic & Année=2024 sur disque' });
        recordCheck(5, 'Édition rapide Sas PC -> Genre="Electronic" et Année="2024" persistés sur disque',
            Boolean(diskTagsPersisted),
            JSON.stringify(diskTagsPersisted)
        );

        // Cliquer « Intégrer dans Ma Collection »
        await ownerWin.webContents.executeJavaScript(`document.getElementById('btn-sas-integrate').click();`);

        const integratedResult = await waitFor(async () => {
            const modalClosed = await ownerWin.webContents.executeJavaScript(
                `!document.getElementById('owner-sas-edit-modal').classList.contains('visible')`
            );
            const sasGone = !fs.existsSync(path.join(boot.tempDir, 'Sas Band - Sas Record'));
            const libPresent = fs.existsSync(path.join(boot.libraryDir, 'Sas Band', 'Sas Record'));
            if (!modalClosed || !sasGone || !libPresent) return null;
            const sqlInfo = inspectSqliteAlbumViaPython(pyCmd, boot.sqlitePath, 'Sas Record');
            if (!sqlInfo.matched) return null;
            const uiSasCount = await ownerWin.webContents.executeJavaScript(
                `document.querySelectorAll('#owner-sas-albums .sas-album-card, #owner-sas-albums .lib-row').length`
            );
            return { sqlInfo, uiSasCount, sasGone, libPresent };
        }, { timeoutMs: 15000, label: 'Intégration Sas -> library_dir + SQLite + rafraîchissement UI' });

        const exportUniformizeCalls = parseInt(
            fs.readFileSync(path.join(sandboxRoot, 'export_uniformize_calls.txt'), 'utf-8').trim() || '0',
            10
        );
        recordCheck(5, 'Correctif #2 — Intégration Sas : 0 double passe uniformize_album dans export_album(), album dans library_dir + SQLite (Electronic/2024)',
            Boolean(integratedResult && exportUniformizeCalls === 0 && integratedResult.uiSasCount === 0 && integratedResult.sqlInfo.matched[2] === '2024' && integratedResult.sqlInfo.matched[3] === 'Electronic'),
            `exportUniformizeCalls=${exportUniformizeCalls}, ` + JSON.stringify(integratedResult)
        );

        // =========================================================================
        // SCÉNARIO 6 : Non-régression fonctionnalités LAN préexistantes
        // =========================================================================
        console.log('\n--- SCÉNARIO 6 : Non-régression Radios Web & Téléchargement local classique ---');

        // 6A. Radios Web (fix v8.0.1) : onglet Radios chargé chez Owner et Guest + lecture relayée vers PC
        await Promise.all([
            ownerWin.webContents.executeJavaScript(`document.querySelector('.bottom-nav .nav-tab[data-tab="radios"]').click(); true;`),
            guestWin.webContents.executeJavaScript(`document.querySelector('.bottom-nav .nav-tab[data-tab="radios"]').click(); true;`),
        ]);

        const radiosVisible = await waitFor(async () => {
            const [oTxt, gTxt] = await Promise.all([
                ownerWin.webContents.executeJavaScript(`document.getElementById('pane-radios').textContent || ''`),
                guestWin.webContents.executeJavaScript(`document.getElementById('pane-radios').textContent || ''`),
            ]);
            return (oTxt.includes('Test FM E2E') && gTxt.includes('Test FM E2E')) ? true : false;
        }, { timeoutMs: 8000, label: 'Station Test FM E2E visible chez Owner et Guest' });

        // Espionner l'appel RadioManager.playStation sur pcWin puis cliquer la radio depuis Owner
        await pcWin.webContents.executeJavaScript(`
            (function() {
                window.__e2eLastPlayedRadio = null;
                if (window.RadioManager && typeof window.RadioManager.playStation === 'function') {
                    const _origPlayRadio = window.RadioManager.playStation.bind(window.RadioManager);
                    window.RadioManager.playStation = function(st) {
                        window.__e2eLastPlayedRadio = st ? (st.name || st.id || 'ok') : 'empty';
                        try { return _origPlayRadio(st); } catch (_) {}
                    };
                }
                return true;
            })();
        `);
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const items = Array.from(document.querySelectorAll('#pane-radios .list-item, #pane-radios .radio-row, #pane-radios .lib-row'));
                const row = items.find(r => (r.textContent || '').includes('Test FM E2E'));
                if (!row) throw new Error('Ligne radio Test FM E2E introuvable');
                const btn = row.querySelector('button') || row;
                btn.click();
                return true;
            })();
        `);
        const radioRelayed = await waitFor(async () => pcWin.webContents.executeJavaScript(
            `window.__e2eLastPlayedRadio`
        ), { timeoutMs: 8000, label: 'Commande play-radio relayée sur pcWin' });

        recordCheck(6, 'Radios Web (v8.0.1) : Test FM E2E chargé chez Owner & Guest + play-radio relayé vers PC',
            Boolean(radiosVisible && radioRelayed === 'Test FM E2E'),
            `relayed="${radioRelayed}"`
        );

        // 6B. Téléchargement local classique par Owner (UA Desktop/Android par défaut) + Correctif #3 (#dl-save-link masqué après auto-download)
        await ownerWin.webContents.executeJavaScript(`
            document.querySelector('.bottom-nav .nav-tab[data-tab="library"]').click();
            true;
        `);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.getElementById('pane-library').textContent.includes('Local Artist')`
        ), { timeoutMs: 8000, label: 'Local Artist affiché dans #pane-library Owner' });
        await ownerWin.webContents.executeJavaScript(`
            document.getElementById('lib-tab-albums').click();
            true;
        `);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.getElementById('pane-library').textContent.includes('Local Album')`
        ), { timeoutMs: 8000, label: 'Local Album affiché dans #pane-library Owner' });

        // Activer le mode téléchargement dans #pane-library (ce qui recharge #lib-list), attendre le rendu, puis ouvrir Local Album
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const dlBtn = document.getElementById('btn-lib-download-mode');
                if (dlBtn && !dlBtn.classList.contains('active')) dlBtn.click();
                return true;
            })();
        `);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.querySelectorAll('#lib-list .lib-row, #lib-list .list-item').length > 0 && document.getElementById('lib-list').textContent.includes('Local Album')`
        ), { timeoutMs: 8000, label: 'Local Album rechargé en mode téléchargement' });

        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row, #lib-list .list-item'));
                const alb = rows.find(r => (r.textContent || '').includes('Local Album'));
                if (!alb) throw new Error('Local Album introuvable');
                (alb.querySelector('.list-item-main') || alb).click();
                return true;
            })();
        `);

        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.getElementById('pane-library').textContent.includes('Local Dawn')`
        ), { timeoutMs: 8000, label: 'Pistes de Local Album affichées' });

        // Capturer le vrai téléchargement Electron (will-download) déclenché par le bouton UI + cookie HttpOnly
        const ownerDlSavePath = path.join(sandboxRoot, 'owner_local_dl_track.m4a');
        const willDownloadPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timeout will-download local track')), 12000);
            ownerWin.webContents.session.once('will-download', (_ev, item) => {
                item.setSavePath(ownerDlSavePath);
                const dlUrl = item.getURL();
                item.once('done', (_e, state) => {
                    clearTimeout(timer);
                    resolve({ state, url: dlUrl, receivedBytes: item.getReceivedBytes(), filename: item.getFilename() });
                });
            });
        });

        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row, #lib-list .list-item'));
                const tr = rows.find(r => (r.textContent || '').includes('Local Dawn'));
                if (!tr) throw new Error('Piste Local Dawn introuvable');
                const btnDl = tr.querySelector('.lib-action-btn.dl-btn, button[title*="Télécharger"], button[title*="Download"]');
                if (!btnDl) throw new Error('Bouton téléchargement local introuvable');
                btnDl.click();
                return true;
            })();
        `);

        const localDlItem = await willDownloadPromise;
        const origLocalSize = fs.statSync(path.join(boot.libraryDir, 'Local Artist', 'Local Album', '01 Local Dawn.m4a')).size;
        const savedLocalSize = fs.existsSync(ownerDlSavePath) ? fs.statSync(ownerDlSavePath).size : 0;
        recordCheck(6, 'Téléchargement local classique par Owner via cookie HttpOnly (200 OK, taille identique)',
            localDlItem.state === 'completed' && savedLocalSize === origLocalSize && localDlItem.url.includes('/api/library/download/file/'),
            `state=${localDlItem.state}, size=${savedLocalSize} (expected ${origLocalSize}), file="${localDlItem.filename}"`
        );

        // Correctif #3 : sur Desktop/Android (!isIosDevice), télécharger un album .zip (job préparé) auto-déclenche le download ET masque #dl-save-link
        const ownerZipSavePath = path.join(sandboxRoot, 'owner_local_album.zip');
        const albumWillDownloadPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timeout will-download album zip')), 15000);
            ownerWin.webContents.session.once('will-download', (_ev, item) => {
                item.setSavePath(ownerZipSavePath);
                item.once('done', (_e, state) => {
                    clearTimeout(timer);
                    resolve({ state, filename: item.getFilename() });
                });
            });
        });
        await ownerWin.webContents.executeJavaScript(`
            document.getElementById('lib-crumb-dl-album').click();
            true;
        `);
        const albumDlItem = await albumWillDownloadPromise;
        const desktopLinkState = await ownerWin.webContents.executeJavaScript(`
            (function() {
                const link = document.getElementById('dl-save-link');
                const sub = document.getElementById('dl-card-sub');
                return {
                    linkVisible: Boolean(link && link.classList.contains('visible')),
                    subText: sub ? sub.textContent.trim() : ''
                };
            })();
        `);
        recordCheck(6, 'Correctif #3 — Auto-téléchargement Desktop/Android masque #dl-save-link et affiche « Téléchargement lancé »',
            albumDlItem.state === 'completed' && !desktopLinkState.linkVisible && /lancé|started/i.test(desktopLinkState.subText),
            `state=${albumDlItem.state}, linkVisible=${desktopLinkState.linkVisible}, sub="${desktopLinkState.subText}"`
        );

        // =========================================================================
        // SCÉNARIO 4B + 7A : Arrêt gracieux POST /api/system/shutdown -> WAL + temp_guest_exports + overlay instantané app_closed
        // =========================================================================
        console.log('\n--- SCÉNARIO 4B & 7A : Arrêt gracieux POST /api/system/shutdown & extinction propre app_closed ---');
        const dummyOrphanDir = path.join(boot.guestExportsDir, 'orphan_crash_residue');
        fs.mkdirSync(dummyOrphanDir, { recursive: true });
        fs.writeFileSync(path.join(dummyOrphanDir, 'residual.tmp'), 'residue-data', 'utf-8');

        const shutdownStartMs = Date.now();
        const shutdownRes = await httpRequest(`http://127.0.0.1:${pcPort}/api/system/shutdown`, { method: 'POST' });
        const shutdownElapsedMs = Date.now() - shutdownStartMs;
        const guestExportsRemoved = !fs.existsSync(boot.guestExportsDir);
        const walPath = boot.sqlitePath + '-wal';
        const walClean = !fs.existsSync(walPath) || fs.statSync(walPath).size === 0;

        recordCheck(4, 'Arrêt gracieux POST /api/system/shutdown (<= 500ms) -> SQLite WAL fermé + temp_guest_exports/ supprimé',
            shutdownRes.status === 200 && guestExportsRemoved && walClean && shutdownElapsedMs <= 500,
            `HTTP ${shutdownRes.status}, elapsed=${shutdownElapsedMs}ms, guestExportsRemoved=${guestExportsRemoved}, walClean=${walClean}`
        );

        // 7A. Vérification immédiate de #session-ended-overlay (app_closed) sur Owner ET Guest + blocage des clics derrière
        const inspectSessionEnded = async (win) => {
            return await win.webContents.executeJavaScript(`
                (function() {
                    const ov = document.getElementById('session-ended-overlay');
                    const title = document.getElementById('session-ended-title');
                    const sub = document.getElementById('session-ended-subtitle');
                    const visible = Boolean(ov && ov.classList.contains('visible') && getComputedStyle(ov).display !== 'none');
                    const reason = ov ? ov.getAttribute('data-reason') : '';
                    const cx = Math.floor(window.innerWidth / 2);
                    const cy = Math.floor(window.innerHeight / 2);
                    const navEl = document.querySelector('.bottom-nav');
                    const navRect = navEl ? navEl.getBoundingClientRect() : null;
                    const navX = navRect ? Math.floor(navRect.left + navRect.width / 2) : cx;
                    const navY = navRect ? Math.min(window.innerHeight - 4, Math.floor(navRect.top + navRect.height / 2)) : Math.max(10, window.innerHeight - 24);
                    const elCenter = document.elementFromPoint(cx, cy);
                    const elNav = document.elementFromPoint(navX, navY);
                    const blocksCenter = Boolean(ov && elCenter && (elCenter === ov || ov.contains(elCenter)));
                    const blocksNav = Boolean(ov && elNav && (elNav === ov || ov.contains(elNav)));
                    return {
                        visible,
                        reason,
                        title: title ? title.textContent.trim() : '',
                        subtitle: sub ? sub.textContent.trim() : '',
                        blocksCenter,
                        blocksNav
                    };
                })();
            `);
        };

        const cleanShutdownCheck = await waitFor(async () => {
            const [oEv, gEv] = await Promise.all([inspectSessionEnded(ownerWin), inspectSessionEnded(guestWin)]);
            return (oEv.visible && gEv.visible) ? { oEv, gEv } : null;
        }, { timeoutMs: 2500, intervalMs: 60, label: 'Overlay Session terminée (app_closed) instantané sur Owner et Guest' });

        // Laisser 400 ms pour prouver qu'aucune boucle de reconnexion / erreur console ne se lance après app_closed
        await new Promise((r) => setTimeout(r, 400));
        const cleanShutdownErrors = consoleErrors.owner.length + consoleErrors.guest.length;

        recordCheck(7, 'Extinction propre (app_closed) : #session-ended-overlay instantané sur Owner & Guest, clics bloqués, 0 erreur console',
            Boolean(
                cleanShutdownCheck &&
                cleanShutdownCheck.oEv.reason === 'app_closed' &&
                cleanShutdownCheck.gEv.reason === 'app_closed' &&
                /Session terminée/i.test(cleanShutdownCheck.oEv.title) &&
                /fermé sur le PC/i.test(cleanShutdownCheck.oEv.subtitle) &&
                /fermé sur le PC/i.test(cleanShutdownCheck.gEv.subtitle) &&
                cleanShutdownCheck.oEv.blocksCenter && cleanShutdownCheck.oEv.blocksNav &&
                cleanShutdownCheck.gEv.blocksCenter && cleanShutdownCheck.gEv.blocksNav &&
                cleanShutdownErrors === 0
            ),
            `owner=${JSON.stringify(cleanShutdownCheck.oEv)}, guest=${JSON.stringify(cleanShutdownCheck.gEv)}, consoleErrs=${cleanShutdownErrors}`
        );

        // =========================================================================
        // SCÉNARIO 7B : Bouton « Reconnecter » (PC hors ligne -> PC revenu : 200 Owner / 401 Guest)
        // =========================================================================
        console.log('\n--- SCÉNARIO 7B : Bouton Reconnecter (hors ligne -> reprise 200 Owner & 401 PIN Guest) ---');
        allowExpectedOfflineNetworkLogs = true;

        // 1) Serveur LAN toujours éteint -> clic Reconnecter affiche feedback discret « PC toujours hors ligne »
        await ownerWin.webContents.executeJavaScript(`document.getElementById('btn-session-reconnect').click(); true;`);
        const stillOfflineFeedback = await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            (function() {
                const ov = document.getElementById('session-ended-overlay');
                const fb = document.getElementById('session-ended-feedback');
                const btn = document.getElementById('btn-session-reconnect');
                if (!ov || !ov.classList.contains('visible') || !fb || !fb.classList.contains('visible') || (btn && btn.disabled)) return null;
                return fb.textContent.trim();
            })();
        `), { timeoutMs: 6000, label: 'Feedback PC toujours hors ligne sur Owner' });

        recordCheck(7, 'Bouton Reconnecter alors que PC éteint -> reste sur overlay avec feedback discret « PC toujours hors ligne »',
            Boolean(stillOfflineFeedback && /hors ligne|offline/i.test(stillOfflineFeedback)),
            `feedback="${stillOfflineFeedback}"`
        );

        // 2) Redémarrer le serveur LAN sur le même port (Owner token persiste -> 200, Guest RAM purgé -> 401)
        const restartLanRes = await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/toggle`, {
            method: 'POST',
            json: { enabled: true, port: lanPort },
        });
        await waitFor(async () => {
            try {
                const r = await httpRequest(`http://127.0.0.1:${lanPort}/api/info`, { timeout: 1500 });
                return r.status === 200;
            } catch (_) { return false; }
        }, { timeoutMs: 6000, label: 'Serveur LAN redémarré' });

        allowExpectedOfflineNetworkLogs = false;

        // Clic Reconnecter sur Owner -> 200 OK -> overlay masqué + WS rétabli
        await ownerWin.webContents.executeJavaScript(`document.getElementById('btn-session-reconnect').click(); true;`);
        const ownerResumed = await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            (function() {
                const ov = document.getElementById('session-ended-overlay');
                const rem = document.getElementById('screen-remote');
                const dot = document.getElementById('conn-dot');
                return Boolean(ov && !ov.classList.contains('visible') && rem && rem.classList.contains('active') && dot && dot.classList.contains('online'));
            })();
        `), { timeoutMs: 8000, label: 'Reprise complète Owner après clic Reconnecter (200)' });

        // Clic Reconnecter sur Guest -> 401 -> overlay masqué + retour écran PIN
        await guestWin.webContents.executeJavaScript(`document.getElementById('btn-session-reconnect').click(); true;`);
        const guestReturnedToPin = await waitFor(async () => guestWin.webContents.executeJavaScript(`
            (function() {
                const ov = document.getElementById('session-ended-overlay');
                const pin = document.getElementById('screen-pin');
                return Boolean(ov && !ov.classList.contains('visible') && pin && pin.classList.contains('active'));
            })();
        `), { timeoutMs: 8000, label: 'Retour écran PIN Guest après clic Reconnecter (401)' });

        recordCheck(7, 'Bouton Reconnecter après redémarrage PC : Owner (200) reprend la session, Guest (401) revient sur l\'écran PIN',
            Boolean(restartLanRes.status === 200 && ownerResumed && guestReturnedToPin),
            `restartLan=${restartLanRes.status}, ownerResumed=${ownerResumed}, guestReturnedToPin=${guestReturnedToPin}`
        );

        // =========================================================================
        // SCÉNARIO 7C : Perte brutale de serveur (kill processus) -> bannière reconnexion -> overlay connection_lost
        // =========================================================================
        console.log('\n--- SCÉNARIO 7C : Perte brutale de connexion (kill serveur) -> bannière grâce -> connection_lost ---');
        allowExpectedOfflineNetworkLogs = true;

        // Tuer brutalement le processus Python (zéro server_shutdown, zéro close 1001)
        try { pyProc.kill(); } catch (_) {}

        // 1) Bannière non bloquante « Reconnexion en cours… » affichée pendant la fenêtre de grâce (overlay pas encore affiché)
        const bannerSeen = await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            (function() {
                const b = document.getElementById('reconnecting-banner');
                const ov = document.getElementById('session-ended-overlay');
                if (!b || !b.classList.contains('visible')) return null;
                return { bannerText: b.textContent.trim(), overlayAlreadyVisible: Boolean(ov && ov.classList.contains('visible')) };
            })();
        `), { timeoutMs: 4000, intervalMs: 60, label: 'Bannière Reconnexion en cours sur Owner' });

        // 2) À l'issue de la fenêtre de grâce (~6.5s) -> bascule sur #session-ended-overlay (connection_lost)
        const brutalLostCheck = await waitFor(async () => {
            const oEv = await inspectSessionEnded(ownerWin);
            return (oEv.visible && oEv.reason === 'connection_lost') ? oEv : null;
        }, { timeoutMs: 12000, intervalMs: 120, label: 'Overlay connection_lost après fenêtre de grâce' });

        // 3) Guest déjà sur l'écran PIN (non authentifié) ne doit PAS être recouvert par l'overlay
        const guestPinUntouched = await guestWin.webContents.executeJavaScript(`
            (function() {
                const ov = document.getElementById('session-ended-overlay');
                const pin = document.getElementById('screen-pin');
                return Boolean(pin && pin.classList.contains('active') && ov && !ov.classList.contains('visible'));
            })();
        `);

        recordCheck(7, 'Perte brutale serveur : bannière « Reconnexion en cours… » -> #session-ended-overlay (connection_lost) sur Owner, écran PIN Guest épargné',
            Boolean(
                bannerSeen && !bannerSeen.overlayAlreadyVisible && /Reconnexion|Reconnecting/i.test(bannerSeen.bannerText) &&
                brutalLostCheck && /Connexion perdue/i.test(brutalLostCheck.title) && /ne répond plus/i.test(brutalLostCheck.subtitle) &&
                guestPinUntouched
            ),
            `banner=${JSON.stringify(bannerSeen)}, lost=${JSON.stringify(brutalLostCheck)}, guestPinUntouched=${guestPinUntouched}`
        );

    } catch (err) {
        console.error('\n[FATAL E2E ERROR]', err && err.stack ? err.stack : err);
        recordCheck(0, 'Exécution globale banc multi-remotes', false, err.message);
    } finally {
        for (const w of [guestWin, ownerWin, pcWin]) {
            try { if (w && !w.isDestroyed()) w.destroy(); } catch (_) {}
        }
        try { pyProc.kill(); } catch (_) {}
        await new Promise((r) => setTimeout(r, 400));
        try { fs.rmSync(sandboxRoot, { recursive: true, force: true }); } catch (_) {}
    }

    // Bilan console & exceptions
    const totalConsoleErrors = consoleErrors.pc.length + consoleErrors.owner.length + consoleErrors.guest.length;
    recordCheck(0, 'Zéro erreur console JS sur PC, Remote Owner et Remote Guest',
        totalConsoleErrors === 0,
        `pc=${consoleErrors.pc.length}, owner=${consoleErrors.owner.length}, guest=${consoleErrors.guest.length}`
    );
    if (totalConsoleErrors > 0) {
        console.error('Console errors:', JSON.stringify(consoleErrors, null, 2));
    }
    recordCheck(0, 'Zéro exception Python applicative dans le backend sandbox',
        pythonExceptions.length === 0,
        `appExceptions=${pythonExceptions.length}, proactorWin10054Noise=${pythonProactorNoise.length}`
    );

    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n=== BILAN MULTI-REMOTES v8.1.0 : ${passed}/${results.length} PASS (${failed} FAIL) ===`);
    app.exit(failed === 0 ? 0 : 1);
});
