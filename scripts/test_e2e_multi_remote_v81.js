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

        // Avant toute connexion remote (serveur ON, 0 client) : la poignée gauche PC est accessible en permanence (témoin .is-ready, compteur masqué)
        const leftHandleBeforeAuth = await waitFor(async () => pcWin.webContents.executeJavaScript(`
            (function() {
                const tr = document.getElementById('remote-edge-trigger');
                const h = document.getElementById('remote-edge-handle');
                const dot = document.getElementById('remote-edge-dot');
                const cnt = document.getElementById('remote-edge-count');
                if (!tr || !h || !dot || !cnt) return null;
                if (!dot.classList.contains('is-ready')) return null;
                return {
                    visible: !tr.hasAttribute('hidden') && getComputedStyle(tr).visibility === 'visible',
                    enabled: h.disabled === false,
                    dotReady: dot.classList.contains('is-ready'),
                    countHidden: cnt.hasAttribute('hidden')
                };
            })();
        `), { timeoutMs: 6000, label: 'Poignée gauche permanente prête à 0 client' });
        recordCheck(1, 'Avant connexion remote (0 client) : poignée gauche PC #remote-edge-trigger permanente (témoin prêt, sans compteur)',
            Boolean(leftHandleBeforeAuth && leftHandleBeforeAuth.visible && leftHandleBeforeAuth.enabled && leftHandleBeforeAuth.dotReady && leftHandleBeforeAuth.countHidden),
            JSON.stringify(leftHandleBeforeAuth)
        );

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

        // Dès que des remotes sont connectées : la poignée gauche devient visible par-dessus Ambiance, ouvre le tiroir gauche et Échap referme sans quitter Ambiance
        const leftDrawerInteractiveOk = await waitFor(async () => {
            return await pcWin.webContents.executeJavaScript(`
                (function() {
                    const tr = document.getElementById('remote-edge-trigger');
                    const h = document.getElementById('remote-edge-handle');
                    const cnt = document.getElementById('remote-edge-count');
                    if (!tr || tr.hasAttribute('hidden') || !tr.classList.contains('is-active') || !h || h.disabled) return null;
                    if (!cnt || Number(cnt.textContent || '0') < 2) return null;
                    return { visible: true, count: cnt.textContent, zIndex: Number(getComputedStyle(tr).zIndex || 0) };
                })();
            `);
        }, { timeoutMs: 8000, label: 'Poignée gauche visible quand remotes connectées' });

        await pcWin.webContents.executeJavaScript(`document.getElementById('remote-edge-handle').click(); true;`);
        const leftDrawerOpenedState = await waitFor(async () => {
            return await pcWin.webContents.executeJavaScript(`
                (function() {
                    const dr = document.getElementById('remote-drawer');
                    if (!dr || !dr.classList.contains('open')) return null;
                    const qChip = dr.querySelector('#remote-drawer-guests-list .remote-perm-chip[data-perm-key="queue"]');
                    const dpChip = dr.querySelector('#remote-drawer-guests-list .remote-perm-chip[data-perm-key="direct_play"]');
                    const hasAct = Boolean(dr.querySelector('#remote-drawer-section-activity'));
                    const hasSet = Boolean(dr.querySelector('#remote-drawer-section-settings'));
                    if (!qChip || !dpChip || !hasAct || !hasSet) return null;
                    return {
                        open: true,
                        chipsCount: dr.querySelectorAll('#remote-drawer-guests-list .remote-perm-chip').length,
                        hasQueueChip: true,
                        hasDirectPlayChip: true,
                        zDrawer: Number(getComputedStyle(dr).zIndex || 0)
                    };
                })();
            `);
        }, { timeoutMs: 8000, label: 'Tiroir gauche Remote ouvert avec 9 chips dont queue & direct_play' });

        await pcWin.webContents.executeJavaScript(`
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            true;
        `);
        const leftDrawerClosedKeepAmbient = await waitFor(async () => {
            return await pcWin.webContents.executeJavaScript(`
                (function() {
                    const dr = document.getElementById('remote-drawer');
                    const amb = document.getElementById('ambient-mode-overlay');
                    if (!dr || dr.classList.contains('open')) return null;
                    return Boolean(amb && getComputedStyle(amb).display !== 'none');
                })();
            `);
        }, { timeoutMs: 4000, label: 'Fermeture Échap tiroir gauche sans quitter Mode Ambiance' });

        recordCheck(1, 'Poignée gauche PC active si remotes connectées -> Tiroir (Connectés/Restrictions/Journal, 9 droits) & Échap conserve Ambiance',
            Boolean(
                leftDrawerInteractiveOk && leftDrawerInteractiveOk.visible &&
                leftDrawerOpenedState && leftDrawerOpenedState.open && leftDrawerOpenedState.chipsCount === 9 &&
                leftDrawerOpenedState.hasQueueChip && leftDrawerOpenedState.hasDirectPlayChip &&
                leftDrawerClosedKeepAmbient
            ),
            JSON.stringify({ leftDrawerInteractiveOk, leftDrawerOpenedState, leftDrawerClosedKeepAmbient })
        );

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
                    const hasChannelOrPl = texts.some(t => t.includes('Official Channel') || t.includes('Best Of Playlist'));
                    const hasSasBtn = document.querySelectorAll('#online-results-list .online-btn-sas').length > 0;
                    return { count: rows.length, hasVideo, hasChannelOrPl, hasSasBtn, titles: texts };
                })();
            `);
        }, { timeoutMs: 8000, label: 'Résultats recherche en ligne chez Guest' });

        recordCheck(2, 'Recherche Guest dans #pane-online retourne uniquement des résultats audio (0 clip, 0 chaîne/playlist, 0 bouton Sas)',
            searchRenderS2.count >= 2 && !searchRenderS2.hasVideo && !searchRenderS2.hasChannelOrPl && !searchRenderS2.hasSasBtn,
            `rows=${searchRenderS2.count}, hasVideo=${searchRenderS2.hasVideo}, hasChannelOrPl=${searchRenderS2.hasChannelOrPl}, hasSasBtn=${searchRenderS2.hasSasBtn}`
        );

        // Vérifier que /api/stream rejette immédiatement en HTTP 400 tout ID de chaîne UC... ou playlist PL...
        const badStreamChannelRes = await httpRequest(
            `http://127.0.0.1:${pcPort}/api/stream?id=UCDMj9wk7mIpw-s2QZIxyoSw`
        );
        const badStreamPlaylistRes = await httpRequest(
            `http://127.0.0.1:${pcPort}/api/stream?id=PLfakePlaylist12345`
        );
        recordCheck(2, 'Garde-fou /api/stream : ID chaîne (UC...) et playlist (PL...) rejetés en HTTP 400',
            badStreamChannelRes.status === 400 && badStreamPlaylistRes.status === 400,
            `channel=${badStreamChannelRes.status}, playlist=${badStreamPlaylistRes.status}`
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

        // Test D : Remote Admin en vue Paroles plein écran (#remote-lyrics-overlay.visible) reçoit une demande Invité en direct
        // (bannière flottante au-dessus de l'overlay + toast + badge + témoin orange PC), refuse depuis la Remote Admin -> retrait immédiat partout + protection scan QR ?pin=
        await ownerWin.webContents.executeJavaScript(`
            document.getElementById('remote-lyrics-overlay').classList.add('visible');
            true;
        `);
        const dlReqInit = await httpRequest(`http://127.0.0.1:${lanPort}/api/online/download`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: {
                target_type: 'track',
                format: 'original',
                video_id: 'e2eTrk00001',
                title: 'Night Pulse',
                artist: 'Neon Echo',
                origin_album: 'Synthetic Waves',
            },
        });
        const s3DOwnerLiveAlert = await waitFor(async () => {
            const [oAlert, pcAlert] = await Promise.all([
                ownerWin.webContents.executeJavaScript(`
                    (function() {
                        const b = document.getElementById('owner-request-banner');
                        const lyr = document.getElementById('remote-lyrics-overlay');
                        const badge = document.getElementById('owner-pending-badge');
                        const toast = document.getElementById('rm-toast');
                        if (!b || !b.classList.contains('visible') || !lyr) return null;
                        const zBanner = Number(getComputedStyle(b).zIndex || 0);
                        const zLyrics = Number(getComputedStyle(lyr).zIndex || 0);
                        return {
                            visible: true,
                            pos: getComputedStyle(b).position,
                            aboveLyrics: zBanner > zLyrics,
                            badge: badge ? badge.textContent.trim() : '',
                            toast: toast ? toast.textContent.trim() : ''
                        };
                    })();
                `),
                pcWin.webContents.executeJavaScript(`
                    (function() {
                        const b = document.getElementById('remote-request-banner');
                        const dot = document.getElementById('remote-edge-dot');
                        if (!b || b.style.display === 'none' || !dot || !dot.classList.contains('has-pending')) return null;
                        return { pcBanner: true, pcDotOrange: true };
                    })();
                `),
            ]);
            return (oAlert && pcAlert) ? { oAlert, pcAlert } : null;
        }, { timeoutMs: 8000, label: 'Test D alerte live sur Remote Admin au-dessus des paroles + témoin PC orange' });

        await ownerWin.webContents.executeJavaScript(`document.getElementById('owner-req-decline').click(); true;`);
        const s3DOwnerDeclinedSync = await waitFor(async () => {
            const [oClean, pcClean] = await Promise.all([
                ownerWin.webContents.executeJavaScript(`
                    !document.getElementById('owner-request-banner').classList.contains('visible') &&
                    !document.getElementById('owner-pending-badge').classList.contains('visible')
                `),
                pcWin.webContents.executeJavaScript(`
                    document.getElementById('remote-request-banner').style.display === 'none' &&
                    !document.getElementById('remote-edge-dot').classList.contains('has-pending')
                `),
            ]);
            return (oClean && pcClean) ? true : null;
        }, { timeoutMs: 8000, label: 'Test D refus depuis Remote Admin synchronisé sur PC sans demande fantôme' });

        await ownerWin.webContents.executeJavaScript(`
            document.getElementById('remote-lyrics-overlay').classList.remove('visible');
            document.body.classList.remove('has-fullscreen-overlay');
            true;
        `);

        // Vérifier que scanner l'URL QR (?pin=<guestPin>) sur un smartphone déjà authentifié en Owner ne le rétrograde PAS en invité
        await ownerWin.loadURL(`http://127.0.0.1:${lanPort}/?pin=${encodeURIComponent(boot.guestPin)}`);
        const ownerKeptRoleOnQrScan = await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            (function() {
                const rem = document.getElementById('screen-remote');
                const badge = document.getElementById('owner-badge');
                const dot = document.getElementById('conn-dot');
                if (!rem || !rem.classList.contains('active') || !dot || !dot.classList.contains('online')) return null;
                return Boolean(badge && getComputedStyle(badge).display !== 'none' && !window.location.search.includes('pin='));
            })();
        `), { timeoutMs: 8000, label: 'Préservation session Owner lors d\'une ouverture avec ?pin= invité' });

        recordCheck(3, 'Test D — Alerte directe Remote Admin (même sous overlay plein écran), refus synchronisé PC & préservation rôle Owner sur ?pin=',
            Boolean(
                dlReqInit.status === 200 &&
                s3DOwnerLiveAlert && s3DOwnerLiveAlert.oAlert.aboveLyrics && s3DOwnerLiveAlert.oAlert.badge === '1' &&
                s3DOwnerLiveAlert.pcAlert.pcDotOrange &&
                s3DOwnerDeclinedSync &&
                ownerKeptRoleOnQrScan
            ),
            JSON.stringify({ s3DOwnerLiveAlert, s3DOwnerDeclinedSync, ownerKeptRoleOnQrScan })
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

        // Vérifier que le bouton « Téléch. l'album » est présent et que le sélecteur de format est sous les boutons d'action (plus en haut permanent)
        const onlineFmtPlacement = await guestWin.webContents.executeJavaScript(`
            (function() {
                const permBar = document.querySelector('.online-dl-fmt-bar');
                const crumb = document.getElementById('online-album-crumb');
                const acts = document.getElementById('online-album-actions');
                const fmtRow = document.getElementById('online-album-fmt-row');
                const btns = Array.from(document.querySelectorAll('#online-album-actions button'));
                const btnDl = btns.find(b => /Téléch\\. l'album|Download album/i.test(b.textContent || ''));
                return {
                    noPermTopBar: !permBar,
                    fmtInsideCrumb: Boolean(crumb && fmtRow && crumb.contains(fmtRow)),
                    fmtBelowActions: Boolean(acts && fmtRow && fmtRow.getBoundingClientRect().top >= acts.getBoundingClientRect().bottom - 1),
                    hasExplicitBtn: Boolean(btnDl)
                };
            })();
        `);
        recordCheck(4, 'Carte Album En ligne : bouton « Téléch. l\'album » & sélecteur de format sous les actions (retiré du haut permanent)',
            Boolean(onlineFmtPlacement.noPermTopBar && onlineFmtPlacement.fmtInsideCrumb && onlineFmtPlacement.fmtBelowActions && onlineFmtPlacement.hasExplicitBtn),
            JSON.stringify(onlineFmtPlacement)
        );

        // Cliquer sur le 3e bouton d'action d'album (Téléch. l'album / Download album)
        await guestWin.webContents.executeJavaScript(`
            (function() {
                const btns = Array.from(document.querySelectorAll('#online-album-actions button'));
                const btnDl = btns.find(b => /Téléch\\. l'album|Download album|Mobile|Download/i.test(b.textContent || ''));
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

        // 6B. Séparation stricte Admin (pilotage PC uniquement : 0 bouton transfert mobile, 0 sélecteur de format)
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
        ), { timeoutMs: 8000, label: 'Pistes de Local Album affichées chez Owner' });

        const ownerLibStrictCheck = await ownerWin.webContents.executeJavaScript(`
            (function() {
                const noLegacyMode = !document.getElementById('btn-lib-download-mode');
                const dlAlbBtn = document.getElementById('lib-crumb-dl-album');
                const dlAlbHidden = Boolean(!dlAlbBtn || getComputedStyle(dlAlbBtn).display === 'none');
                const fmtRow = document.getElementById('lib-album-fmt-row');
                const fmtHidden = Boolean(!fmtRow || !fmtRow.classList.contains('visible'));
                const playAlbOk = Boolean(document.getElementById('lib-crumb-play-album'));
                const queueAlbOk = Boolean(document.getElementById('lib-crumb-queue-album'));
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row'));
                const tracksOnlyPlayQueue = rows.length >= 1 && rows.every(r =>
                    r.querySelector('.lib-action-btn[data-action="queue"]') &&
                    r.querySelector('.lib-action-btn[data-action="play"]') &&
                    !r.querySelector('.lib-action-btn[data-action="download"]')
                );
                return { noLegacyMode, dlAlbHidden, fmtHidden, playAlbOk, queueAlbOk, tracksOnlyPlayQueue, rowCount: rows.length };
            })();
        `);
        recordCheck(6, 'Séparation Admin Bibliothèque : uniquement Lire & + File (0 transfert mobile, 0 sélecteur de format)',
            Boolean(ownerLibStrictCheck.noLegacyMode && ownerLibStrictCheck.dlAlbHidden && ownerLibStrictCheck.fmtHidden && ownerLibStrictCheck.playAlbOk && ownerLibStrictCheck.queueAlbOk && ownerLibStrictCheck.tracksOnlyPlayQueue),
            JSON.stringify(ownerLibStrictCheck)
        );

        // Vérifier que le clic sur une piste Bibliothèque côté Owner lance réellement la lecture sur PC
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row'));
                const tr = rows.find(r => (r.textContent || '').includes('Local Dawn'));
                if (!tr) throw new Error('Local Dawn introuvable');
                tr.querySelector('.lib-action-btn[data-action="play"]').click();
                return true;
            })();
        `);
        const ownerPlayedLocal = await waitFor(async () => pcWin.webContents.executeJavaScript(`
            (function() {
                const ap = window.AudioPlayer;
                const trk = ap && (typeof ap.getEffectiveCurrentTrack === 'function' ? ap.getEffectiveCurrentTrack() : ap.currentTrack);
                return (trk && (trk.title || '').includes('Local Dawn')) ? trk.title : null;
            })();
        `), { timeoutMs: 8000, label: 'Lecture Local Dawn lancée par Owner sur PC' });
        recordCheck(6, 'Admin Bibliothèque : clic ▶ sur Local Dawn lance immédiatement la lecture sur le PC',
            Boolean(ownerPlayedLocal),
            `pcTrack=${JSON.stringify(ownerPlayedLocal)}`
        );

        // 6B-bis (Lot 3 / A3) : Invité (direct_play=False, online=False) lance un play_now local depuis #pane-library ->
        // #online-pending-card visible (height > 0) et #btn-online-pending-cancel annule immédiatement côté PC et Admin
        const guestMeLot3 = await httpRequest(`http://127.0.0.1:${lanPort}/api/me`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        const guestSidLot3 = guestMeLot3.json && guestMeLot3.json.session_id;
        await httpRequest(`http://127.0.0.1:${lanPort}/api/guests/${guestSidLot3}/permissions`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${ownerToken}` },
            json: { direct_play: false, online: false },
        });
        await waitFor(async () => guestWin.webContents.executeJavaScript(`
            Boolean(document.getElementById('nav-tab-online')?.disabled)
        `), { timeoutMs: 5000, label: 'Permission online=false appliquée sur Guest (Lot 3)' });

        await guestWin.webContents.executeJavaScript(`
            document.querySelector('.bottom-nav .nav-tab[data-tab="library"]').click();
            true;
        `);
        await waitFor(async () => guestWin.webContents.executeJavaScript(`
            document.getElementById('pane-library').classList.contains('active') &&
            document.getElementById('pane-library').textContent.includes('Local Artist')
        `), { timeoutMs: 8000, label: 'Local Artist affiché dans #pane-library Guest (Lot 3)' });

        await guestWin.webContents.executeJavaScript(`
            document.getElementById('lib-tab-albums').click();
            true;
        `);
        await waitFor(async () => guestWin.webContents.executeJavaScript(
            `document.getElementById('pane-library').textContent.includes('Local Album')`
        ), { timeoutMs: 8000, label: 'Local Album affiché dans #pane-library Guest (Lot 3)' });

        const guestLibPlayClickedLot3 = await guestWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row, #lib-list .list-item'));
                const alb = rows.find(r => (r.textContent || '').includes('Local Album'));
                if (!alb) return false;
                (alb.querySelector('.list-item-main') || alb).click();
                return true;
            })();
        `);
        await waitFor(async () => guestWin.webContents.executeJavaScript(`
            Boolean(document.querySelector('#lib-list .lib-action-btn[data-action="play"]'))
        `), { timeoutMs: 8000, label: 'Bouton play piste locale chez Guest (Lot 3)' });

        await guestWin.webContents.executeJavaScript(`
            document.querySelector('#lib-list .lib-action-btn[data-action="play"]').click();
            true;
        `);

        const pendingCardVisibleFromLib = await waitFor(async () => guestWin.webContents.executeJavaScript(`
            (function() {
                const card = document.getElementById('online-pending-card');
                if (!card || !card.classList.contains('visible')) return null;
                const rect = card.getBoundingClientRect();
                const inLib = document.getElementById('pane-library').classList.contains('active');
                return (rect.height > 0 && inLib) ? { height: rect.height, inLib } : null;
            })();
        `), { timeoutMs: 8000, label: '#online-pending-card visible depuis #pane-library (online=False)' });

        await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            Boolean(document.getElementById('owner-request-banner')?.classList.contains('visible'))
        `), { timeoutMs: 8000, label: 'Bannière demande Admin visible sur Owner (Lot 3)' });

        await guestWin.webContents.executeJavaScript(`
            document.getElementById('btn-online-pending-cancel').click();
            true;
        `);

        const pendingCancelledBoth = await waitFor(async () => {
            const gHidden = await guestWin.webContents.executeJavaScript(`
                !document.getElementById('online-pending-card').classList.contains('visible')
            `);
            const oHidden = await ownerWin.webContents.executeJavaScript(`
                !document.getElementById('owner-request-banner').classList.contains('visible')
            `);
            return (gHidden && oHidden) ? { gHidden, oHidden } : null;
        }, { timeoutMs: 8000, label: 'Annulation immédiate côté Guest et Owner (Lot 3)' });

        await httpRequest(`http://127.0.0.1:${lanPort}/api/guests/${guestSidLot3}/permissions`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${ownerToken}` },
            json: { online: true },
        });

        recordCheck(6, 'Lot 3 (A3) : #online-pending-card visible depuis #pane-library (online=False, direct_play=False) et bouton Annuler résout la demande côté Admin',
            Boolean(guestLibPlayClickedLot3 && pendingCardVisibleFromLib && pendingCardVisibleFromLib.height > 0 && pendingCancelledBoth),
            JSON.stringify({ pendingCardVisibleFromLib, pendingCancelledBoth })
        );

        // =========================================================================
        // SCÉNARIO 6C : Paroles synchronisées sur Remote Mobile (plein écran, lecture seule stricte invité & 403 RBAC)
        // =========================================================================
        console.log('\n--- SCÉNARIO 6C : Paroles synchronisées Remote Mobile (Owner vs Guest lecture seule) ---');
        await pcWin.webContents.executeJavaScript(`
            (function() {
                if (window.AudioPlayer) {
                    window.AudioPlayer.isRadioPlaying = false;
                    if (window.AudioPlayer.audio) {
                        window.AudioPlayer.audio.currentTime = 13.0;
                    }
                }
                if (window.LyricsViewer && typeof window.LyricsViewer.setLyricsDataForTesting === 'function') {
                    window.LyricsViewer.setLyricsDataForTesting(
                        { title: 'Local Dawn', artist: 'Local Artist', filepath: 'C:\\\\E2E\\\\01.m4a' },
                        {
                            found: true,
                            synced: true,
                            source: 'lrclib',
                            offset_ms: 0,
                            track_key: 'file:c:\\\\e2e\\\\01.m4a',
                            lines: [
                                { time: 0.0, text: 'First synced verse' },
                                { time: 10.0, text: 'Active chorus line' },
                                { time: 25.0, text: 'Outro verse' }
                            ],
                            plain_text: 'First synced verse\\nActive chorus line\\nOutro verse'
                        }
                    );
                }
                return true;
            })();
        `);

        // Revenir sur l'onglet Lecteur sur Owner & Guest et vérifier que #rm-btn-lyrics apparaît
        await Promise.all([
            ownerWin.webContents.executeJavaScript(`document.querySelector('.bottom-nav .nav-tab[data-tab="player"]').click(); true;`),
            guestWin.webContents.executeJavaScript(`document.querySelector('.bottom-nav .nav-tab[data-tab="player"]').click(); true;`),
        ]);

        const lyricsBtnsVisible = await waitFor(async () => {
            const [oVis, gVis] = await Promise.all([
                ownerWin.webContents.executeJavaScript(`Boolean(document.getElementById('rm-btn-lyrics')?.classList.contains('visible'))`),
                guestWin.webContents.executeJavaScript(`Boolean(document.getElementById('rm-btn-lyrics')?.classList.contains('visible'))`),
            ]);
            return (oVis && gVis) ? true : false;
        }, { timeoutMs: 8000, label: 'Bouton Paroles visible sur Owner et Guest' });

        // Ouvrir la vue plein écran Paroles sur les deux télécommandes
        await Promise.all([
            ownerWin.webContents.executeJavaScript(`document.getElementById('rm-btn-lyrics').click(); true;`),
            guestWin.webContents.executeJavaScript(`document.getElementById('rm-btn-lyrics').click(); true;`),
        ]);

        const [ownerLyrUi, guestLyrUi] = await Promise.all([
            ownerWin.webContents.executeJavaScript(`
                (function() {
                    const ov = document.getElementById('remote-lyrics-overlay');
                    const ownerBar = document.getElementById('rm-lyrics-owner-bar');
                    const backBtn = document.getElementById('btn-rm-lyrics-back');
                    const lines = document.querySelectorAll('#rm-lyrics-body .rm-lyrics-line').length;
                    return {
                        open: Boolean(ov && ov.classList.contains('visible')),
                        hasBack: Boolean(backBtn),
                        ownerBarVisible: Boolean(ownerBar && ownerBar.classList.contains('visible')),
                        lines
                    };
                })();
            `),
            guestWin.webContents.executeJavaScript(`
                (function() {
                    const ov = document.getElementById('remote-lyrics-overlay');
                    const ownerBar = document.getElementById('rm-lyrics-owner-bar');
                    const backBtn = document.getElementById('btn-rm-lyrics-back');
                    const lines = document.querySelectorAll('#rm-lyrics-body .rm-lyrics-line').length;
                    return {
                        open: Boolean(ov && ov.classList.contains('visible')),
                        hasBack: Boolean(backBtn),
                        ownerBarVisible: Boolean(ownerBar && ownerBar.classList.contains('visible')),
                        lines
                    };
                })();
            `),
        ]);

        // Tentative de mutation offset par Guest -> HTTP 403 strict côté backend
        const guestOffsetForb = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/lyrics/offset`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: { offset_ms: 500 },
        });

        // Fermer la vue plein écran via le bouton Retour
        await Promise.all([
            ownerWin.webContents.executeJavaScript(`document.getElementById('btn-rm-lyrics-back').click(); true;`),
            guestWin.webContents.executeJavaScript(`document.getElementById('btn-rm-lyrics-back').click(); true;`),
        ]);

        recordCheck(6, 'Remote Mobile Paroles : bouton disponibilité, vue plein écran synchronisée, Invité lecture seule stricte (0 offset UI + HTTP 403)',
            Boolean(
                lyricsBtnsVisible &&
                ownerLyrUi.open && ownerLyrUi.hasBack && ownerLyrUi.ownerBarVisible && ownerLyrUi.lines === 3 &&
                guestLyrUi.open && guestLyrUi.hasBack && !guestLyrUi.ownerBarVisible && guestLyrUi.lines === 3 &&
                guestOffsetForb.status === 403
            ),
            `owner=${JSON.stringify(ownerLyrUi)}, guest=${JSON.stringify(guestLyrUi)}, guestOffsetHttp=${guestOffsetForb.status}`
        );

        // 6D. Test E2E seek slider (PC #mini-player-seek-bar & Remote #rm-seek) sans retour arrière + recalage paroles
        const pcSeekE2E = await pcWin.webContents.executeJavaScript(`
            (function() {
                const ap = window.AudioPlayer;
                const lv = window.LyricsViewer;
                const slider = document.getElementById('mini-player-seek-bar');
                if (!ap || !lv || !slider) return { ok: false, reason: 'missing_dom' };
                const origAudio = ap.audio;
                const origDur = ap._pendingResumeDuration;
                const origRadio = ap.isRadioPlaying;
                const origSeekGuard = ap._seekGuardUntilMs;
                const origSeekTarget = ap._seekGuardTargetSec;
                const origSeeking = ap.isSeeking;
                try {
                    ap.isRadioPlaying = false;
                    ap.isSeeking = false;
                    ap._seekGuardUntilMs = 0;
                    ap._seekGuardTargetSec = null;
                    const mockDeck = { currentTime: 4, duration: 100, paused: false };
                    ap.audio = mockDeck;
                    lv.setLyricsDataForTesting(
                        { title: 'Seek E2E', artist: 'Local Artist', filepath: 'C:\\\\E2E\\\\seek.m4a' },
                        {
                            found: true,
                            synced: true,
                            source: 'lrclib',
                            offset_ms: 0,
                            track_key: 'file:c:\\\\e2e\\\\seek.m4a',
                            lines: [
                                { time: 0.0, text: 'First synced verse' },
                                { time: 10.0, text: 'Active chorus line' },
                                { time: 25.0, text: 'Outro verse' }
                            ],
                            plain_text: 'First synced verse\\nActive chorus line\\nOutro verse'
                        }
                    );
                    lv.syncTime(4.0, true);
                    slider.dispatchEvent(new Event('pointerdown', { bubbles: true }));
                    slider.value = '35';
                    slider.dispatchEvent(new Event('input', { bubbles: true }));
                    slider.dispatchEvent(new Event('change', { bubbles: true }));
                    const movedSec = mockDeck.currentTime;
                    const lineIdxAfterSeek = lv.activeLineIndex;
                    // Simuler un updateProgressUI retardé avec l'ancienne valeur
                    mockDeck.currentTime = 4;
                    ap.updateProgressUI();
                    const sliderAfterStaleTick = parseFloat(slider.value);
                    mockDeck.currentTime = 35;
                    return {
                        ok: Math.abs(movedSec - 35) < 0.01 && lineIdxAfterSeek === 2 && Math.abs(sliderAfterStaleTick - 35) < 0.01,
                        movedSec,
                        lineIdxAfterSeek,
                        sliderAfterStaleTick
                    };
                } finally {
                    ap.audio = origAudio;
                    ap._pendingResumeDuration = origDur;
                    ap.isRadioPlaying = origRadio;
                    ap.isSeeking = origSeeking;
                    ap._seekGuardUntilMs = origSeekGuard;
                    ap._seekGuardTargetSec = origSeekTarget;
                }
            })();
        `);
        recordCheck(6, 'Seek slider PC (#mini-player-seek-bar) avec paroles actives : avance sans retour arrière & recale la ligne active',
            Boolean(pcSeekE2E && pcSeekE2E.ok),
            JSON.stringify(pcSeekE2E)
        );
        await new Promise((r) => setTimeout(r, 250));

        // =========================================================================
        // SCÉNARIO 4B + 7A : Arrêt gracieux POST /api/system/shutdown -> WAL + temp_guest_exports + overlay instantané app_closed
        // =========================================================================
        // =========================================================================
        // SCÉNARIO 6E : Transfert Bibliothèque libre invité, UI Album « Téléch. l'album » & suivi piste par piste + auto-close 3s
        // =========================================================================
        console.log('\n--- SCÉNARIO 6E : Transfert Bibliothèque libre invité, format déplacé & auto-close 3s ---');
        await guestWin.webContents.executeJavaScript(`
            (function() {
                const tab = document.querySelector('.bottom-nav .nav-tab[data-tab="library"]');
                if (tab) tab.click();
            })();
        `);
        await waitFor(async () => guestWin.webContents.executeJavaScript(
            `document.querySelectorAll('#lib-list .lib-row').length >= 1`
        ), { timeoutMs: 8000, label: 'Vue Artistes Bibliothèque chargée chez Guest' });

        await guestWin.webContents.executeJavaScript(`
            (function() {
                const albTab = document.getElementById('lib-tab-albums');
                if (albTab) albTab.click();
            })();
        `);
        await waitFor(async () => guestWin.webContents.executeJavaScript(
            `document.querySelector('#lib-tab-albums').classList.contains('active') && document.querySelectorAll('#lib-list .lib-row').length >= 1`
        ), { timeoutMs: 8000, label: 'Liste Albums Bibliothèque chargée chez Guest' });

        await guestWin.webContents.executeJavaScript(`
            (function() {
                const first = document.querySelector('#lib-list .lib-row');
                const btn = first ? (first.querySelector('.lib-row-album-main') || first) : null;
                if (btn) btn.click();
            })();
        `);
        await waitFor(async () => guestWin.webContents.executeJavaScript(
            `document.getElementById('lib-breadcrumb').classList.contains('visible') && document.getElementById('lib-album-actions').classList.contains('visible') && document.querySelectorAll('#lib-list .lib-row .lib-action-btn[data-action="download"]').length >= 1`
        ), { timeoutMs: 8000, label: 'Vue détail album Bibliothèque avec les 3 actions unifiées chez Guest' });

        const libUiCheck = await guestWin.webContents.executeJavaScript(`
            (function() {
                const noLegacyModeBtn = !document.getElementById('btn-lib-download-mode') && !document.getElementById('lib-dl-panel');
                const crumb = document.getElementById('lib-breadcrumb');
                const acts = document.getElementById('lib-album-actions');
                const fmtRow = document.getElementById('lib-album-fmt-row');
                const btnPlayAlb = document.getElementById('lib-crumb-play-album');
                const btnQueueAlb = document.getElementById('lib-crumb-queue-album');
                const btnDlAlb = document.getElementById('lib-crumb-dl-album');
                const btnDlLbl = document.getElementById('lib-crumb-dl-label');
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row'));
                const allRowsHave3Actions = rows.length >= 1 && rows.every(r =>
                    r.querySelector('.lib-action-btn[data-action="queue"]') &&
                    r.querySelector('.lib-action-btn[data-action="play"]') &&
                    r.querySelector('.lib-action-btn[data-action="download"]')
                );
                return {
                    noLegacyModeBtn,
                    hasAll3AlbumBtns: Boolean(btnPlayAlb && btnQueueAlb && btnDlAlb && acts && acts.classList.contains('visible')),
                    labelOk: Boolean(btnDlLbl && /Téléch\\. l'album|Download album/i.test(btnDlLbl.textContent || '')),
                    fmtInsideCrumb: Boolean(crumb && fmtRow && crumb.contains(fmtRow)),
                    fmtBelowActions: Boolean(acts && fmtRow && fmtRow.getBoundingClientRect().top >= acts.getBoundingClientRect().bottom - 1),
                    allRowsHave3Actions,
                    rowCount: rows.length
                };
            })();
        `);
        recordCheck(6, 'Parité Bibliothèque Guest : 0 Mode Téléchargement, 3 actions Album (Lire/+File/Téléch.) & 3 actions par piste (+/▶/↓)',
            Boolean(libUiCheck.noLegacyModeBtn && libUiCheck.hasAll3AlbumBtns && libUiCheck.labelOk && libUiCheck.fmtInsideCrumb && libUiCheck.fmtBelowActions && libUiCheck.allRowsHave3Actions),
            JSON.stringify(libUiCheck)
        );

        // Vérifier que le clic sur ▶ dans Bibliothèque en invité (Jukebox) déclenche une demande d'autorisation Admin -> acceptée -> joue sur PC
        await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/jukebox-settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ guest_jukebox_only: true, apply_to_existing: true }),
        });
        await new Promise((r) => setTimeout(r, 250));
        await guestWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#lib-list .lib-row'));
                const target = rows.find(r => (r.textContent || '').includes('Local Dusk')) || rows[0];
                const btn = target ? target.querySelector('.lib-action-btn[data-action="play"]') : null;
                if (!btn) throw new Error('Bouton play piste Bibliothèque introuvable chez Guest');
                btn.click();
                return true;
            })();
        `);
        const libGuestReqBanner = await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            (function() {
                const b = document.getElementById('owner-request-banner');
                const t = document.getElementById('owner-req-track');
                return (b && b.classList.contains('visible') && t && /Local Dawn|Local Dusk/i.test(t.textContent || '')) ? t.textContent.trim() : null;
            })();
        `), { timeoutMs: 8000, label: 'Bannière demande Admin après clic ▶ Bibliothèque Guest' });
        await ownerWin.webContents.executeJavaScript(`
            const acc = document.getElementById('owner-req-accept');
            if (acc) acc.click();
            true;
        `);
        const pcPlayedLibTrack = await waitFor(async () => pcWin.webContents.executeJavaScript(`
            (function() {
                const ap = window.AudioPlayer;
                const trk = ap && (typeof ap.getEffectiveCurrentTrack === 'function' ? ap.getEffectiveCurrentTrack() : ap.currentTrack);
                return (trk && /Local Dawn|Local Dusk/i.test(trk.title || '')) ? trk.title : null;
            })();
        `), { timeoutMs: 8000, label: 'Lecture effective de la piste Bibliothèque sur pcWin après accord Admin' });
        recordCheck(6, 'Bibliothèque Guest clic ▶ -> demande validation Admin -> accord Owner lance la piste sur le PC',
            Boolean(libGuestReqBanner && pcPlayedLibTrack),
            `banner=${JSON.stringify(libGuestReqBanner)}, pcTrack=${JSON.stringify(pcPlayedLibTrack)}`
        );

        // Vérifier le pipeline complet de lecture EN LIGNE depuis Remote Owner + séparation stricte Admin En ligne (0 mobile download, 0 sélecteur format, libellé clair PC Sas)
        await pcWin.webContents.executeJavaScript(`
            (function() {
                window.__e2eOnlineAudioErrors = [];
                window.__e2eOnlineLoaded = false;
                const ap = window.AudioPlayer;
                if (ap && ap.audio) {
                    ap.audio.addEventListener('error', function() {
                        if (String(ap.audio.src || '').includes('/api/stream?id=')) {
                            window.__e2eOnlineAudioErrors.push(ap.audio.error ? ap.audio.error.code : 'err');
                        }
                    });
                    ap.audio.addEventListener('loadeddata', function() {
                        if (String(ap.audio.src || '').includes('/api/stream?id=')) {
                            window.__e2eOnlineLoaded = true;
                        }
                    });
                }
                return true;
            })();
        `);
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const tab = document.querySelector('.bottom-nav .nav-tab[data-tab="online"]');
                if (tab) tab.click();
                const sub = document.getElementById('online-subtab-search');
                if (sub) sub.click();
                const inp = document.getElementById('online-search-input');
                if (inp) { inp.value = 'Synthetic Waves'; inp.dispatchEvent(new Event('input', { bubbles: true })); }
                const go = document.getElementById('online-search-go');
                if (go) go.click();
                return true;
            })();
        `);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            document.querySelectorAll('#online-results-list .lib-row').length >= 1
        `), { timeoutMs: 8000, label: 'Résultats En ligne affichés chez Owner' });

        // Vérifier la séparation stricte Admin En ligne (piste : +, ▶, PC Sas, 0 mobile ↓, 0 barre format) puis lancer la lecture
        const onlineAdminParityAndPlay = await ownerWin.webContents.executeJavaScript(`
            (function() {
                const fmtBar = document.getElementById('online-tracks-fmt-bar');
                const fmtBarHidden = Boolean(!fmtBar || !fmtBar.classList.contains('visible'));
                const rows = Array.from(document.querySelectorAll('#online-results-list .lib-row'));
                const trackRow = rows.find(r => (r.textContent || '').includes('Night Pulse') && !(r.textContent || '').includes('Official Video'));
                if (!trackRow) return { ok: false, reason: 'no_track_row' };
                const hasQ = Boolean(trackRow.querySelector('.lib-action-btn[data-action="queue"]'));
                const hasP = Boolean(trackRow.querySelector('.lib-action-btn[data-action="play"]'));
                const hasPcDl = Boolean(trackRow.querySelector('.lib-action-btn[data-action="download-pc"]'));
                const noMobileDl = !trackRow.querySelector('.lib-action-btn[data-action="download"]');
                if (hasP) trackRow.querySelector('.lib-action-btn[data-action="play"]').click();
                return { ok: fmtBarHidden && hasQ && hasP && hasPcDl && noMobileDl, fmtBarHidden, hasQ, hasP, hasPcDl, noMobileDl };
            })();
        `);
        const pcOnlinePlayback = await waitFor(async () => pcWin.webContents.executeJavaScript(`
            (function() {
                const ap = window.AudioPlayer;
                const src = ap && ap.audio ? String(ap.audio.src || '') : '';
                const loaded = Boolean(window.__e2eOnlineLoaded || (ap && ap.audio && ap.audio.readyState >= 2 && src.includes('/api/stream?id=e2eTrk00001')));
                const errs = Array.isArray(window.__e2eOnlineAudioErrors) ? window.__e2eOnlineAudioErrors : [];
                if (errs.length > 0) return { ok: false, src, loaded, errs };
                if (loaded && src.includes('/api/stream?id=e2eTrk00001') && src.includes('&_t=')) {
                    return { ok: true, src, loaded, readyState: ap.audio.readyState, errs };
                }
                return null;
            })();
        `), { timeoutMs: 10000, label: 'Flux En ligne décodé proprement par <audio> PC (WebM/Opus, 0 erreur)' });
        recordCheck(6, 'Admin En ligne : 0 export mobile/format, bouton PC (Sas) clair + lecture /api/stream décodée sur PC (0 erreur)',
            Boolean(onlineAdminParityAndPlay && onlineAdminParityAndPlay.ok && pcOnlinePlayback && pcOnlinePlayback.ok),
            JSON.stringify({ onlineAdminParityAndPlay, pcOnlinePlayback })
        );

        // Vérifier aussi la fiche album En ligne côté Admin : Lire, + File, Téléch. sur PC (Sas), 0 export mobile, 0 format
        await ownerWin.webContents.executeJavaScript(`
            (function() {
                const rows = Array.from(document.querySelectorAll('#online-results-list .lib-row'));
                const alb = rows.find(r => (r.textContent || '').includes('Synthetic Waves') && (r.textContent || '').includes('Album'));
                if (!alb) throw new Error('Album Synthetic Waves introuvable chez Owner');
                alb.querySelector('.list-item-main').click();
                return true;
            })();
        `);
        await waitFor(async () => ownerWin.webContents.executeJavaScript(
            `document.getElementById('online-album-crumb').classList.contains('visible')`
        ), { timeoutMs: 8000, label: 'Vue détail album Synthetic Waves chez Owner' });
        const ownerOnlineAlbCheck = await ownerWin.webContents.executeJavaScript(`
            (function() {
                const fmtRow = document.getElementById('online-album-fmt-row');
                const fmtHidden = Boolean(!fmtRow || !fmtRow.classList.contains('visible'));
                const acts = document.getElementById('online-album-actions');
                const hasPlay = Boolean(acts && acts.querySelector('[data-action="play-album"]'));
                const hasQueue = Boolean(acts && acts.querySelector('[data-action="queue-album"]'));
                const btnPc = acts ? acts.querySelector('[data-action="download-pc-album"]') : null;
                const noMobileAlb = Boolean(acts && !acts.querySelector('[data-action="download-album"]'));
                return {
                    ok: fmtHidden && hasPlay && hasQueue && Boolean(btnPc) && /PC.*Sas|PC.*Staging/i.test(btnPc ? btnPc.textContent : '') && noMobileAlb,
                    fmtHidden, hasPlay, hasQueue, pcLabel: btnPc ? btnPc.textContent.trim() : '', noMobileAlb
                };
            })();
        `);
        recordCheck(6, 'Admin Fiche Album En ligne : Lire, + File, « Téléch. sur PC (Sas) » uniquement (0 export mobile, 0 format)',
            Boolean(ownerOnlineAlbCheck && ownerOnlineAlbCheck.ok),
            JSON.stringify(ownerOnlineAlbCheck)
        );

        // Vérifier la remontée d'erreur lecture audio PC -> toast Remote (jamais un faux "Lecture lancée")
        await pcWin.webContents.executeJavaScript(`
            if (window.RemoteBridge && typeof window.RemoteBridge.reportPlaybackError === 'function') {
                window.RemoteBridge.reportPlaybackError({ title: 'Broken Stream', artist: 'Test', is_online: true }, 'Impossible de lire ce flux audio (format ou réseau non supporté).');
            }
            true;
        `);
        const remoteErrToast = await waitFor(async () => ownerWin.webContents.executeJavaScript(`
            (function() {
                const t = document.getElementById('rm-toast');
                const txt = t ? (t.textContent || '').trim() : '';
                return /Broken Stream|Impossible de lire/i.test(txt) ? txt : null;
            })();
        `), { timeoutMs: 6000, label: 'Toast erreur lecture PC remonté sur Remote' });
        recordCheck(6, 'Remontée erreur flux PC -> Remote affiche le toast d\'erreur réel',
            Boolean(remoteErrToast),
            `toast=${JSON.stringify(remoteErrToast)}`
        );

        // Revenir en mode normal pour les vérifications suivantes de Guest
        await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/jukebox-settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ guest_jukebox_only: false, apply_to_existing: true }),
        });

        // Vérifier le texte piste par piste et l'auto-fermeture après 3s (export piste locale autorisé sans admin)
        const libTrackDlCheck = await guestWin.webContents.executeJavaScript(`
            (async function() {
                const tok = sessionStorage.getItem('soundstash_remote_token') || localStorage.getItem('soundstash_remote_token') || '';
                const hdrs = tok ? { 'Authorization': 'Bearer ' + tok } : {};
                const albRes = await fetch('/api/library/albums?limit=5', { credentials: 'include', headers: hdrs });
                const albData = await albRes.json();
                const firstAlb = (albData.items || albData.albums || [])[0];
                if (!firstAlb) return { ok: false, reason: 'no_album', status: albRes.status };
                const res = await fetch('/api/library/tracks?album=' + encodeURIComponent(firstAlb.album || '') + '&artist=' + encodeURIComponent(firstAlb.artist || '') + '&limit=10', { credentials: 'include', headers: hdrs });
                const data = await res.json();
                const trk = (data.items || data.tracks || [])[0];
                if (!trk) return { ok: false, reason: 'no_track', status: res.status };
                const prep = await fetch('/api/library/download/prepare', {
                    method: 'POST',
                    credentials: 'include',
                    headers: Object.assign({ 'Content-Type': 'application/json' }, hdrs),
                    body: JSON.stringify({ type: 'track', track_id: trk.id, format: 'original' })
                });
                const pdata = await prep.json();
                return { status: prep.status, ok: pdata.ok, instant: pdata.instant, hasPathLeak: JSON.stringify(pdata).includes(':\\\\') };
            })();
        `);
        recordCheck(6, 'API Bibliothèque Guest : export piste locale autorisé sans validation admin (HTTP 200, zéro chemin Windows)',
            Boolean(libTrackDlCheck.status === 200 && libTrackDlCheck.ok && libTrackDlCheck.instant && !libTrackDlCheck.hasPathLeak),
            JSON.stringify(libTrackDlCheck)
        );

        // Vérifier le clic sur « Téléch. l'album » côté Guest (en mode Android/Desktop non-iOS) -> bannière visible -> auto-fermeture ~3s
        const origGuestUA = guestWin.webContents.getUserAgent();
        const guestZipSavePath = path.join(sandboxRoot, 'guest_local_dl_album.zip');
        const guestWillDlHandler = (_ev, item) => {
            item.setSavePath(guestZipSavePath);
        };
        guestWin.webContents.session.on('will-download', guestWillDlHandler);
        try {
            // Fermer proprement toute ancienne carte résiduelle du Scénario 4 (iOS) avant de tester le mode Android/Desktop
            await guestWin.webContents.executeJavaScript(`
                const oldBtn = document.getElementById('dl-btn-cancel');
                if (oldBtn && document.getElementById('dl-progress-card').classList.contains('visible')) oldBtn.click();
                true;
            `);
            guestWin.webContents.setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36');
            await guestWin.webContents.executeJavaScript(`
                Object.defineProperty(navigator, 'userAgent', {
                    value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36',
                    configurable: true
                });
                document.getElementById('lib-crumb-dl-album').click();
                true;
            `);
            const libCardShown = await waitFor(async () => guestWin.webContents.executeJavaScript(`
                (function() {
                    const card = document.getElementById('dl-progress-card');
                    const sub = document.getElementById('dl-card-sub');
                    if (!card || !card.classList.contains('visible')) return null;
                    return sub ? sub.textContent.trim() : '';
                })();
            `), { timeoutMs: 8000, intervalMs: 50, label: 'Bannière export album Bibliothèque chez Guest' });

            const libCardReadySub = await waitFor(async () => guestWin.webContents.executeJavaScript(`
                (function() {
                    const card = document.getElementById('dl-progress-card');
                    const sub = document.getElementById('dl-card-sub');
                    if (!card) return 'NO_CARD:' + location.href;
                    const txt = sub ? sub.textContent.trim() : '';
                    return /Téléchargement lancé|Download started|Touchez ci-dessous|Tap below|Échec|failed/i.test(txt) ? txt : null;
                })();
            `), { timeoutMs: 8000, intervalMs: 80, label: 'Passage à ready de la bannière export album' });

            const libCardAutoClosed = await waitFor(async () => guestWin.webContents.executeJavaScript(`
                (function() {
                    const card = document.getElementById('dl-progress-card');
                    return Boolean(card && !card.classList.contains('visible'));
                })();
            `), { timeoutMs: 6500, intervalMs: 120, label: 'Auto-fermeture bannière après ~3s sur ready' }).catch(() => false);

            const diagAfter = libCardAutoClosed ? null : await guestWin.webContents.executeJavaScript(`
                (function() {
                    const c = document.getElementById('dl-progress-card');
                    const s = document.getElementById('dl-card-sub');
                    return { href: location.href, cardClass: c ? c.className : null, sub: s ? s.textContent : null, body: (document.body.innerText || '').slice(0, 140) };
                })();
            `);

            recordCheck(6, 'Export album Bibliothèque Guest : statut piste/ZIP ou lancement + auto-fermeture bannière ~3s',
                Boolean(libCardShown && libCardReadySub && !libCardReadySub.startsWith('NO_CARD:') && libCardAutoClosed),
                `shown=${JSON.stringify(libCardShown)}, readySub=${JSON.stringify(libCardReadySub)}, autoClosed=${libCardAutoClosed}, diag=${JSON.stringify(diagAfter)}`
            );
        } finally {
            guestWin.webContents.session.removeListener('will-download', guestWillDlHandler);
            guestWin.webContents.setUserAgent(origGuestUA);
            try { await guestWin.webContents.executeJavaScript(`delete navigator.userAgent; true;`); } catch (_) {}
        }

        // =========================================================================
        // SCÉNARIO 8 : Séparation File (queue) vs Lecture directe (direct_play) depuis le tiroir gauche PC
        // =========================================================================
        console.log('\n--- SCÉNARIO 8 : Séparation File vs Lecture directe depuis tiroir gauche PC ---');
        await pcWin.webContents.executeJavaScript(`document.getElementById('remote-edge-handle').click(); true;`);
        await waitFor(async () => pcWin.webContents.executeJavaScript(
            `Boolean(document.getElementById('remote-drawer').classList.contains('open') && document.querySelector('#remote-drawer-guests-list .remote-perm-chip[data-perm-key="direct_play"]'))`
        ), { timeoutMs: 6000, label: 'Tiroir gauche PC prêt pour test File vs Lecture directe' });

        // Déplier l'accordéon de l'invité s'il est fermé par défaut, puis activer direct_play et couper queue
        await pcWin.webContents.executeJavaScript(`
            (function() {
                const acc = document.querySelector('#remote-drawer-guests-list .remote-guest-accordion-toggle');
                if (acc && acc.getAttribute('aria-expanded') === 'false') acc.click();
                const q = document.querySelector('#remote-drawer-guests-list .remote-perm-chip[data-perm-key="queue"]');
                const dp = document.querySelector('#remote-drawer-guests-list .remote-perm-chip[data-perm-key="direct_play"]');
                if (q && q.getAttribute('data-perm-val') === '1') q.click();
                if (dp && dp.getAttribute('data-perm-val') === '0') dp.click();
            })();
        `);

        const splitPermsVerified = await waitFor(async () => {
            const st = await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/status`);
            const g = st.json && Array.isArray(st.json.guests) ? st.json.guests[0] : null;
            if (!g || !g.permissions) return null;
            if (g.permissions.queue === false && g.permissions.direct_play === true) return g.permissions;
            return null;
        }, { timeoutMs: 6000, label: 'Permissions dissociées queue=false / direct_play=true' });

        const queueDenied = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/command`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: { cmd: 'queue-track', payload: { track_id: 1 } },
        });
        const directPlayAllowed = await httpRequest(`http://127.0.0.1:${lanPort}/api/library/play-now`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: { track_id: 1 },
        });
        const activityRowsCount = await pcWin.webContents.executeJavaScript(
            `document.querySelectorAll('#remote-drawer-activity-list .remote-activity-log-row').length`
        );
        await pcWin.webContents.executeJavaScript(`
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            true;
        `);
        recordCheck(8, 'Droits File (queue) et Lecture directe (direct_play) indépendants + journal en direct dans tiroir gauche PC',
            Boolean(
                splitPermsVerified &&
                queueDenied.status === 403 && queueDenied.json && queueDenied.json.permission === 'queue' &&
                directPlayAllowed.status === 200 && directPlayAllowed.json && directPlayAllowed.json.immediate === true &&
                activityRowsCount >= 1
            ),
            `split=${JSON.stringify(splitPermsVerified)}, queueStatus=${queueDenied.status}, playNow=${JSON.stringify(directPlayAllowed.json)}, actRows=${activityRowsCount}`
        );

        // =========================================================================
        // SCÉNARIO 8B (Lot 6) : PartyLock en pause temps réel, quota album guest_max_queue & déconnexion #btn-logout
        // =========================================================================
        console.log('\n--- SCÉNARIO 8B (Lot 6) : PartyLock en pause, quota album & déconnexion #btn-logout ---');

        // (a) PartyLock activé/désactivé lecteur en pause -> #party-banner + 423 instantanés sur l'invité
        await pcWin.webContents.executeJavaScript(`
            (function() {
                if (window.AudioPlayer && window.AudioPlayer.audio) {
                    try { window.AudioPlayer.audio.pause(); } catch (_) {}
                    window.AudioPlayer.isPlaying = false;
                }
                if (window.PartyLock) {
                    if (!window.PartyLock.hasPin()) window.PartyLock.setPin('1234');
                    window.PartyLock.lock();
                }
                return true;
            })();
        `);
        const guestPartyBannerOn = await waitFor(async () => guestWin.webContents.executeJavaScript(`
            Boolean(document.getElementById('party-banner')?.classList.contains('visible'))
        `), { timeoutMs: 5000, label: '#party-banner visible chez Guest (lecteur en pause)' });

        const guestLocked423 = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/command`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: { cmd: 'volume', payload: 0.5 },
        });

        await pcWin.webContents.executeJavaScript(`
            if (window.PartyLock) window.PartyLock.unlock(false);
            true;
        `);
        const guestPartyBannerOff = await waitFor(async () => guestWin.webContents.executeJavaScript(`
            !document.getElementById('party-banner')?.classList.contains('visible')
        `), { timeoutMs: 5000, label: '#party-banner masqué chez Guest après unlock' });

        // (b) Quota guest_max_queue=3 respecté sur queue-album (album 2 pistes -> 200 puis 429)
        const gMe8b = await httpRequest(`http://127.0.0.1:${lanPort}/api/me`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        const gSid8b = gMe8b.json && gMe8b.json.session_id;
        await httpRequest(`http://127.0.0.1:${lanPort}/api/jukebox/settings`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerToken}` },
            json: { guest_max_queue: 3 },
        });
        await httpRequest(`http://127.0.0.1:${lanPort}/api/guests/${gSid8b}/permissions`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${ownerToken}` },
            json: { queue: true },
        });
        const qaFirst = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/command`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: { cmd: 'queue-album', payload: { album: 'Local Album', artist: 'Local Artist' } },
        });
        const qaSecond = await httpRequest(`http://127.0.0.1:${lanPort}/api/remote/command`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${guestToken}` },
            json: { cmd: 'queue-album', payload: { album: 'Local Album', artist: 'Local Artist' } },
        });

        // (c) Déconnexion invité via #btn-logout -> disparition immédiate de #remote-drawer et de la Remote Admin
        await guestWin.webContents.executeJavaScript(`
            document.getElementById('btn-logout').click();
            true;
        `);
        const guestGoneAfterLogout = await waitFor(async () => {
            const st = await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/status`);
            const guestsArr = (st.json && Array.isArray(st.json.guests)) ? st.json.guests : null;
            if (!guestsArr || guestsArr.length !== 0) return null;
            const pcZero = await pcWin.webContents.executeJavaScript(`
                document.querySelectorAll('#remote-drawer-guests-list .remote-drawer-guest-accordion').length === 0
            `);
            const ownerZero = await ownerWin.webContents.executeJavaScript(`
                document.querySelectorAll('#owner-guests-list .owner-guest-card').length === 0
            `);
            return (pcZero && ownerZero) ? { guests: 0, pcZero, ownerZero } : null;
        }, { timeoutMs: 6000, label: 'Disparition immédiate Guest après #btn-logout' });

        recordCheck(8, 'Lot 6 (A1/A2/A5) : PartyLock en pause temps réel (423), quota album guest_max_queue (200->429) & logout #btn-logout immédiat',
            Boolean(
                guestPartyBannerOn && guestLocked423.status === 423 && guestPartyBannerOff &&
                qaFirst.status === 200 && qaSecond.status === 429 && qaSecond.json && qaSecond.json.error === 'guest_queue_limit' &&
                guestGoneAfterLogout
            ),
            JSON.stringify({
                partyOn: guestPartyBannerOn, locked423: guestLocked423.status, partyOff: guestPartyBannerOff,
                qa1: qaFirst.status, qa2: qaSecond.status, logoutGone: guestGoneAfterLogout
            })
        );

        // Reconnecter proprement Guest avant le Scénario 7A (qui vérifie #session-ended-overlay sur Owner ET Guest)
        const stReauth8b = await httpRequest(`http://127.0.0.1:${pcPort}/api/remote/status`);
        const curGuestPin8b = (stReauth8b.json && stReauth8b.json.pin) || '';
        await waitFor(async () => guestWin.webContents.executeJavaScript(`
            Boolean(document.getElementById('screen-pin')?.classList.contains('active'))
        `), { timeoutMs: 5000, label: 'Écran PIN actif sur Guest après logout' });
        await loginRemote(guestWin, curGuestPin8b, 'InviteAlice');
        await waitFor(async () => guestWin.webContents.executeJavaScript(`
            Boolean(document.getElementById('conn-dot')?.classList.contains('online'))
        `), { timeoutMs: 8000, label: 'Reconnexion WS Guest avant Scénario 7A' });

        // Laisser un court répit pour que l'état interne stabilise avant l'arrêt gracieux
        await new Promise((r) => setTimeout(r, 600));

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

        recordCheck(4, 'Arrêt gracieux POST /api/system/shutdown (<= 1200ms) -> SQLite WAL fermé + temp_guest_exports/ supprimé',
            shutdownRes.status === 200 && guestExportsRemoved && walClean && shutdownElapsedMs <= 1200,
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
    console.log(`\n=== BILAN MULTI-REMOTES v8.1.1 : ${passed}/${results.length} PASS (${failed} FAIL) ===`);
    app.exit(failed === 0 ? 0 : 1);
});
