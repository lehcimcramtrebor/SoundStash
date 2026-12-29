const { app, BrowserWindow, shell, dialog, ipcMain, clipboard, session, screen, Menu, Tray, nativeImage, powerSaveBlocker, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { spawn, exec, execFile } = require('child_process');
const youtubeAuth = require('./youtube_auth');
const { createTrayAndMiniPlayerController } = require('./electron_tray_mini');

// Définir l'identité de l'application
app.name = 'SoundStash';
app.setName('SoundStash');

// Définir l'AppUserModelID pour Windows (indispensable pour l'icône personnalisée dans la barre des tâches)
if (process.platform === 'win32') {
    app.setAppUserModelId('com.soundstash.app');
}

// Autoriser la lecture audio en arrière-plan sans geste utilisateur requis (vital pour le Tray / MediaSession)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Activer le Media Router Chromium pour la diffusion vidéo vers les Smart TVs (LG WebOS, Chromecast, DLNA)
app.commandLine.appendSwitch('enable-features', 'CastMediaRouteProvider');
// Accélération matérielle GPU native complète pour éliminer les latences de survol et de composition
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
// Empêcher Chromium/Windows de brider requestAnimationFrame (Mode Ambiance) lors d'une perte de focus / occlusion
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// Handler IPC pour accès direct au presse-papiers
ipcMain.handle('read-clipboard', () => {
    try {
        return clipboard.readText();
    } catch (e) {
        console.error('Erreur clipboard.readText:', e);
        return '';
    }
});

// Handler IPC pour ouverture du dialogue natif de sélection de dossier
ipcMain.handle('select-folder', async (event, initialDir) => {
    try {
        const isEn = getEffectiveLang() === 'en';
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options = {
            title: isEn ? "Select a folder" : "Sélectionner un dossier",
            properties: ['openDirectory', 'createDirectory']
        };
        if (initialDir && fs.existsSync(initialDir)) {
            options.defaultPath = initialDir;
        }
        const result = win
            ? await dialog.showOpenDialog(win, options)
            : await dialog.showOpenDialog(options);
            
        if (!result.canceled && result.filePaths && result.filePaths.length > 0) {
            return result.filePaths[0];
        }
        return '';
    } catch (e) {
        console.error('Erreur dialog.showOpenDialog:', e);
        return '';
    }
});

// Handler IPC pour sélection de fichiers multimédias multiples
ipcMain.handle('select-files', async (event, initialDir) => {
    try {
        const isEn = getEffectiveLang() === 'en';
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options = {
            title: isEn ? "Select media files to import" : "Sélectionner des fichiers multimédias à importer",
            properties: ['openFile', 'multiSelections'],
            filters: isEn ? [
                { name: 'All Media (Audio & Video)', extensions: ['m4a', 'mp3', 'flac', 'ogg', 'wav', 'aac', 'opus', 'alac', 'mp4', 'mkv', 'webm', 'avi', 'mov'] },
                { name: 'Audio Files', extensions: ['m4a', 'mp3', 'flac', 'ogg', 'wav', 'aac', 'opus', 'alac'] },
                { name: 'Music Videos', extensions: ['mp4', 'mkv', 'webm', 'avi', 'mov'] },
                { name: 'All Files (*.*)', extensions: ['*'] }
            ] : [
                { name: 'Tous les Médias (Audio & Vidéo)', extensions: ['m4a', 'mp3', 'flac', 'ogg', 'wav', 'aac', 'opus', 'alac', 'mp4', 'mkv', 'webm', 'avi', 'mov'] },
                { name: 'Fichiers Audio', extensions: ['m4a', 'mp3', 'flac', 'ogg', 'wav', 'aac', 'opus', 'alac'] },
                { name: 'Clips Vidéo', extensions: ['mp4', 'mkv', 'webm', 'avi', 'mov'] },
                { name: 'Tous les fichiers (*.*)', extensions: ['*'] }
            ]
        };
        if (initialDir && fs.existsSync(initialDir)) {
            options.defaultPath = initialDir;
        }
        const result = win
            ? await dialog.showOpenDialog(win, options)
            : await dialog.showOpenDialog(options);
            
        if (!result.canceled && result.filePaths && result.filePaths.length > 0) {
            return result.filePaths;
        }
        return [];
    } catch (e) {
        console.error('Erreur dialog.showOpenDialog (fichiers):', e);
        return [];
    }
});

// Handler IPC pour suppression sécurisée vers la Corbeille Windows (shell.trashItem)
ipcMain.handle('trash-item', async (event, targetPath) => {
    try {
        if (!targetPath || typeof targetPath !== 'string') {
            return { success: false, error: 'Chemin invalide' };
        }
        if (!fs.existsSync(targetPath)) {
            return { success: false, error: 'Élément introuvable sur le disque' };
        }
        await shell.trashItem(targetPath);
        return { success: true };
    } catch (e) {
        console.error('Erreur shell.trashItem:', e);
        return { success: false, error: e.message || String(e) };
    }
});

function normalizeLocalFsPath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    let cleaned = rawPath.trim();
    if (!cleaned) return '';
    if (process.platform === 'win32') {
        cleaned = cleaned.replace(/\//g, '\\');
        if (/^[a-zA-Z]:$/.test(cleaned)) {
            cleaned += '\\';
        }
    }
    return path.resolve(path.normalize(cleaned));
}

function bringWindowsExplorerToFront(dirPath) {
    if (process.platform !== 'win32' || !dirPath) return;
    try {
        // Active au premier plan une fenêtre Explorateur déjà ouverte sur ce dossier (sans aucune fenêtre console)
        const psScript = [
            '$target = $env:SS_OPEN_DIR;',
            'if (-not $target) { exit 0 }',
            '$normTarget = $target.TrimEnd("\\").ToLowerInvariant();',
            'try {',
            '  $shell = New-Object -ComObject Shell.Application;',
            '  Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class SSWinFocus { [DllImport(\\"user32.dll\\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr hWnd); }" -ErrorAction SilentlyContinue;',
            '  foreach ($w in $shell.Windows()) {',
            '    try {',
            '      $p = $w.Document.Folder.Self.Path;',
            '      if ($p -and $p.TrimEnd("\\").ToLowerInvariant() -eq $normTarget) {',
            '        $h = [IntPtr]$w.HWND;',
            '        [SSWinFocus]::ShowWindowAsync($h, 9) | Out-Null;',
            '        [SSWinFocus]::SetForegroundWindow($h) | Out-Null;',
            '        break;',
            '      }',
            '    } catch {}',
            '  }',
            '} catch {}',
        ].join(' ');
        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
            {
                windowsHide: true,
                timeout: 2500,
                env: Object.assign({}, process.env, { SS_OPEN_DIR: dirPath }),
            },
            () => {}
        );
    } catch (_) {}
}

// Handler IPC pour ouvrir un fichier vidéo/audio avec le lecteur système par défaut (permettant la diffusion TV LG / DLNA)
const ALLOWED_OPEN_PATH_EXTENSIONS = new Set([
    '.mp4', '.mkv', '.webm', '.avi', '.mov',
    '.m4a', '.mp3', '.flac', '.ogg', '.wav', '.aac', '.opus', '.alac'
]);
ipcMain.handle('open-path', async (event, targetPath) => {
    try {
        const resolved = normalizeLocalFsPath(targetPath);
        if (!resolved) {
            return { success: false, ok: false, error: 'Chemin invalide' };
        }
        if (!fs.existsSync(resolved)) {
            return { success: false, ok: false, error: 'Fichier introuvable sur le disque' };
        }
        const stat = fs.statSync(resolved);
        if (!stat.isDirectory()) {
            const ext = path.extname(resolved).toLowerCase();
            if (!ALLOWED_OPEN_PATH_EXTENSIONS.has(ext)) {
                return { success: false, ok: false, error: 'Extension de fichier non autorisée' };
            }
        }
        const errMsg = await shell.openPath(resolved);
        if (errMsg) {
            return { success: false, ok: false, error: errMsg };
        }
        return { success: true, ok: true, path: resolved };
    } catch (e) {
        console.error('Erreur shell.openPath:', e);
        return { success: false, ok: false, error: e.message || String(e) };
    }
});

// Handler IPC dédié à l'ouverture d'un dossier dans l'Explorateur Windows au premier plan
ipcMain.handle('open-folder', async (event, targetPath) => {
    try {
        const resolved = normalizeLocalFsPath(targetPath);
        if (!resolved) {
            return { success: false, ok: false, error: 'Chemin de dossier invalide' };
        }
        if (!fs.existsSync(resolved)) {
            return { success: false, ok: false, error: 'Dossier introuvable sur le disque' };
        }
        const stat = fs.statSync(resolved);
        const dirPath = stat.isDirectory() ? resolved : path.dirname(resolved);
        const errMsg = await shell.openPath(dirPath);
        if (errMsg) {
            if (process.platform === 'win32') {
                execFile('explorer.exe', [dirPath], { windowsHide: true }, () => {});
            } else {
                return { success: false, ok: false, error: errMsg };
            }
        }
        if (process.platform === 'win32') {
            setTimeout(() => bringWindowsExplorerToFront(dirPath), 180);
        }
        return { success: true, ok: true, path: dirPath };
    } catch (e) {
        console.error('Erreur open-folder:', e);
        return { success: false, ok: false, error: e.message || String(e) };
    }
});

// Handler IPC pour afficher et sélectionner le fichier dans l'Explorateur Windows
ipcMain.handle('show-item-in-folder', async (event, targetPath) => {
    try {
        if (!targetPath || typeof targetPath !== 'string') {
            return { success: false, error: 'Chemin invalide' };
        }
        if (!fs.existsSync(targetPath)) {
            return { success: false, error: 'Fichier introuvable sur le disque' };
        }
        shell.showItemInFolder(targetPath);
        return { success: true };
    } catch (e) {
        console.error('Erreur shell.showItemInFolder:', e);
        return { success: false, error: e.message || String(e) };
    }
});

function isSafeExternalUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

// Handler IPC pour ouvrir un lien externe dans le navigateur Web par défaut
ipcMain.handle('open-external', async (event, url) => {
    try {
        if (!isSafeExternalUrl(url)) return { success: false, error: 'URL invalide ou protocole non autorisé' };
        await shell.openExternal(url);
        return { success: true };
    } catch (e) {
        console.error('Erreur shell.openExternal:', e);
        return { success: false, error: e.message || String(e) };
    }
});

// Verrou d'instance unique (empêche de lancer plusieurs fois l'application)
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
    process.exit(0);
}

let mainWindow = null;
let pythonProcess = null;
let serverPort = 8000;
let isQuitting = false;
let isSuspending = false;
let pythonCrashCount = 0;
let lastPythonCrashTime = 0;
let isRestartingPython = false;

// Détermination des chemins d'exécution
const isPackaged = app.isPackaged;
const projectRoot = isPackaged ? process.resourcesPath : __dirname;

// Résolution universelle du chemin de l'icône de l'application (.ico / .png)
function getAppIconPath() {
    const candidates = [
        path.join(__dirname, 'build', 'icon.ico'),
        path.join(projectRoot, 'build', 'icon.ico'),
        path.join(process.resourcesPath || '', 'build', 'icon.ico'),
        path.join(__dirname, 'build', 'icon.png'),
        path.join(projectRoot, 'build', 'icon.png'),
        path.join(process.resourcesPath || '', 'build', 'icon.png')
    ];
    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

let pythonExe = path.join(projectRoot, 'python_runtime', 'python.exe');
if (!fs.existsSync(pythonExe)) {
    // Fallback sur le python système si le runtime embarqué n'est pas trouvé
    pythonExe = 'python';
}

// Dossier temporaire sécurisé (UserData en packagé pour éviter les restrictions de droits d'écriture)
const tempDir = isPackaged
    ? path.join(app.getPath('userData'), 'temp_downloads')
    : path.join(projectRoot, 'temp_downloads');

if (!fs.existsSync(tempDir)) {
    try {
        fs.mkdirSync(tempDir, { recursive: true });
    } catch (e) {
        console.error('Impossible de créer le dossier temp:', e);
    }
}

// Dossier de logs persistant
const logDir = isPackaged
    ? path.join(app.getPath('userData'), 'logs')
    : path.join(projectRoot, 'logs');

if (!fs.existsSync(logDir)) {
    try {
        fs.mkdirSync(logDir, { recursive: true });
    } catch (e) {
        console.error('Impossible de créer le dossier logs:', e);
    }
}

// Dossier de configuration persistant (UserData en packagé pour garantir la persistance et les droits d'écriture)
const configDir = isPackaged
    ? app.getPath('userData')
    : projectRoot;

if (!fs.existsSync(configDir)) {
    try {
        fs.mkdirSync(configDir, { recursive: true });
    } catch (e) {
        console.error('Impossible de créer le dossier config:', e);
    }
}

// Dossier de cache persistant (pour aperçus et pochettes)
const cacheDir = isPackaged
    ? path.join(app.getPath('userData'), 'cache')
    : path.join(projectRoot, '.cache');

if (!fs.existsSync(cacheDir)) {
    try {
        fs.mkdirSync(cacheDir, { recursive: true });
    } catch (e) {
        console.error('Impossible de créer le dossier cache:', e);
    }
}

// Si en mode packagé, copier le config.json initial (ou config.example.json) s'il n'existe pas encore dans userData
if (isPackaged) {
    const targetConfig = path.join(configDir, 'config.json');
    const seedConfig = [
        path.join(projectRoot, 'config.json'),
        path.join(projectRoot, 'config.example.json')
    ].find((candidate) => fs.existsSync(candidate));
    if (!fs.existsSync(targetConfig) && seedConfig) {
        try {
            const rawSeed = fs.readFileSync(seedConfig, 'utf8');
            const parsedSeed = JSON.parse(rawSeed);
            const desktopDir = app.getPath('desktop');
            if (!parsedSeed.temp_download_dir || typeof parsedSeed.temp_download_dir !== 'string' || !path.isAbsolute(parsedSeed.temp_download_dir)) {
                parsedSeed.temp_download_dir = tempDir;
            }
            if (!parsedSeed.export_dir || typeof parsedSeed.export_dir !== 'string' || !path.isAbsolute(parsedSeed.export_dir)) {
                parsedSeed.export_dir = path.join(desktopDir, 'Musique SoundStash');
            }
            if (!parsedSeed.video_export_dir || typeof parsedSeed.video_export_dir !== 'string' || !path.isAbsolute(parsedSeed.video_export_dir)) {
                parsedSeed.video_export_dir = path.join(desktopDir, 'Vidéos SoundStash');
            }
            fs.writeFileSync(targetConfig, JSON.stringify(parsedSeed, null, 2), 'utf8');
            console.log('[Electron] Configuration initiale copiée vers userData:', targetConfig);
        } catch (e) {
            console.error('[Electron] Erreur copie configuration initiale:', e);
        }
    }
}

// Lecture et mise à jour de la configuration applicative pour Electron
function getAppConfig() {
    try {
        const configFile = path.join(configDir, 'config.json');
        if (fs.existsSync(configFile)) {
            const raw = fs.readFileSync(configFile, 'utf8');
            return JSON.parse(raw);
        }
    } catch (e) {
        console.warn('[Electron] Erreur lecture config.json:', e.message);
    }
    return {
        minimize_to_tray_on_close: true,
        minimize_to_tray_on_minimize: true,
        has_seen_tray_notice: false,
        start_in_fullscreen: true
    };
}

function updateAppConfigField(key, value) {
    try {
        const configFile = path.join(configDir, 'config.json');
        let data = {};
        if (fs.existsSync(configFile)) {
            data = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        }
        data[key] = value;
        const tmpFile = `${configFile}.tmp`;
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmpFile, configFile);
        if (pythonProcess && !isQuitting && serverPort) {
            const payload = JSON.stringify({ [key]: value });
            const req = http.request({
                hostname: '127.0.0.1',
                port: serverPort,
                path: '/api/config',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                },
                timeout: 1500
            }, (res) => { res.resume(); });
            req.on('error', () => {});
            req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
            req.write(payload);
            req.end();
        }
    } catch (e) {
        console.warn('[Electron] Erreur mise à jour config.json:', e.message);
    }
}

function getEffectiveLang() {
    try {
        const cfg = getAppConfig();
        const pref = String(cfg.language || 'auto').trim().toLowerCase();
        if (pref === 'en' || pref === 'fr') return pref;
    } catch (e) {}
    try {
        const sysLocale = String((app.isReady() ? app.getLocale() : '') || Intl.DateTimeFormat().resolvedOptions().locale || 'fr').toLowerCase();
        return sysLocale.startsWith('fr') ? 'fr' : 'en';
    } catch (e) {
        return 'fr';
    }
}

// Trouver un port libre
function findFreePort(startPort) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.listen(startPort, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
        srv.on('error', () => {
            resolve(findFreePort(startPort + 1));
        });
    });
}

// Lancer le serveur Python FastAPI (Uvicorn)
function startPythonServer(port) {
    return new Promise((resolve, reject) => {
        const binDir = path.join(projectRoot, 'bin');
        const kid3Dir = path.join(binDir, 'kid3');

        const env = Object.assign({}, process.env, {
            YTM_PROJECT_ROOT: projectRoot,
            YTM_CONFIG_DIR: configDir,
            YTM_CACHE_DIR: cacheDir,
            YTM_TEMP_DIR: tempDir,
            YTM_LOG_DIR: logDir,
            PATH: `${binDir};${kid3Dir};${process.env.PATH || ''}`,
            PYTHONUNBUFFERED: '1',
            PYTHONOPTIMIZE: '1',
            PYTHONDONTWRITEBYTECODE: '0'
        });

        const args = [
            '-m', 'uvicorn',
            'backend.app:app',
            '--host', '127.0.0.1',
            '--port', String(port),
            '--log-level', 'info'
        ];

        console.log(`[Electron] Lancement Python: ${pythonExe} dans ${projectRoot}`);
        let settled = false;
        pythonProcess = spawn(pythonExe, args, {
            cwd: projectRoot,
            env: env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        pythonProcess.once('spawn', () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        });

        pythonProcess.stdout.on('data', (data) => {
            console.log(`[Python] ${data.toString().trim()}`);
        });

        pythonProcess.stderr.on('data', (data) => {
            console.error(`[Python Err] ${data.toString().trim()}`);
        });

        pythonProcess.on('error', (err) => {
            console.error('[Electron] Erreur au démarrage du processus Python:', err);
            if (!settled) {
                settled = true;
                reject(err);
            }
        });

        pythonProcess.on('exit', async (code, signal) => {
            console.log(`[Electron] Processus Python terminé (code: ${code}, signal: ${signal})`);
            pythonProcess = null;

            if (!settled) {
                settled = true;
                reject(new Error(`Le processus Python s'est terminé prématurément (code: ${code}, signal: ${signal})`));
                return;
            }

            // 1. Si fermeture ordonnée de l'application, ignorer
            if (isQuitting) return;

            // 2. Si le PC est en suspension/veille, ne pas afficher d'erreur : reprise gérée au 'resume'
            if (isSuspending) {
                console.log('[Electron] Sortie du processus Python liée à la mise en veille. Reprise différée au réveil.');
                return;
            }

            if (isRestartingPython) return;

            // 3. Tenter une auto-récupération transparente si l'application est active
            const now = Date.now();
            if (now - lastPythonCrashTime < 20000) {
                pythonCrashCount++;
            } else {
                pythonCrashCount = 1;
            }
            lastPythonCrashTime = now;

            if (pythonCrashCount <= 3 && mainWindow && !mainWindow.isDestroyed()) {
                console.warn(`[Electron] Tentative de relance transparente du serveur Python (${pythonCrashCount}/3)...`);
                isRestartingPython = true;
                try {
                    await startPythonServer(serverPort);
                    await waitForServer(serverPort, 15000);
                    console.log('[Electron] Serveur Python récupéré avec succès.');
                    isRestartingPython = false;
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('server-recovered');
                    }
                    return;
                } catch (recovErr) {
                    console.error('[Electron] Échec de la récupération transparente du serveur Python:', recovErr);
                    isRestartingPython = false;
                }
            }

            // 4. En cas d'échecs critiques répétés uniquement
            if (mainWindow && !mainWindow.isDestroyed()) {
                const { dialog } = require('electron');
                const isEn = getEffectiveLang() === 'en';
                dialog.showMessageBoxSync(mainWindow, {
                    type: 'error',
                    title: isEn ? 'Server Error' : 'Erreur Serveur',
                    message: isEn
                        ? 'The local server stopped and could not restart automatically. The application will now restart.'
                        : 'Le serveur local s\'est interrompu et n\'a pas pu redémarrer automatiquement. L\'application va redémarrer.',
                    buttons: ['OK']
                });
                app.relaunch();
                app.exit(0);
            }
        });
    });
}

// Attendre que le serveur FastAPI réponde au ping
function waitForServer(port, timeoutMs = 25000) {
    const startTime = Date.now();
    return new Promise((resolve, reject) => {
        function check() {
            const req = http.get(`http://127.0.0.1:${port}/api/config`, (res) => {
                if (res.statusCode === 200) {
                    resolve();
                } else {
                    retry();
                }
            });

            req.on('error', () => retry());
            req.setTimeout(1000, () => {
                req.destroy();
                retry();
            });
        }

        function retry() {
            if (Date.now() - startTime > timeoutMs) {
                reject(new Error(`Délai d'attente dépassé pour le serveur sur le port ${port}`));
            } else {
                setTimeout(check, 300);
            }
        }

        check();
    });
}

// Fichier de persistance de l'état de la fenêtre (taille, position, maximisation)
const windowStatePath = path.join(configDir, 'window-state.json');
const DEFAULT_WINDOW_STATE = {
    width: 1180,
    height: 880,
    isMaximized: false
};
const MIN_WINDOW_WIDTH = 1100;
const MIN_WINDOW_HEIGHT = 680;

function loadWindowState() {
    try {
        if (fs.existsSync(windowStatePath)) {
            const raw = fs.readFileSync(windowStatePath, 'utf8');
            const state = JSON.parse(raw);
            if (state && typeof state.width === 'number' && typeof state.height === 'number') {
                let x = state.x;
                let y = state.y;

                // Vérifier si la position est toujours dans les limites d'un écran actuellement connecté
                if (typeof x === 'number' && typeof y === 'number') {
                    const displays = screen.getAllDisplays();
                    const isVisible = displays.some(display => {
                        const b = display.bounds;
                        return (
                            x >= b.x - 20 &&
                            y >= b.y - 20 &&
                            x < b.x + b.width - 50 &&
                            y < b.y + b.height - 50
                        );
                    });
                    if (!isVisible) {
                        x = undefined;
                        y = undefined;
                    }
                }

                return {
                    width: Math.max(MIN_WINDOW_WIDTH, state.width),
                    height: Math.max(MIN_WINDOW_HEIGHT, state.height),
                    x,
                    y,
                    isMaximized: Boolean(state.isMaximized),
                    isFullScreen: Boolean(state.isFullScreen)
                };
            }
        }
    } catch (e) {
        console.warn('[Electron] Erreur lecture window-state.json:', e.message);
    }
    return Object.assign({}, DEFAULT_WINDOW_STATE);
}

function saveWindowState() {
    if (!mainWindow) return;
    try {
        const existing = loadWindowState();
        const isMinimized = mainWindow.isMinimized();
        const isFullScreen = isMinimized ? Boolean(existing.isFullScreen) : mainWindow.isFullScreen();
        const isMaximized = (isMinimized || isFullScreen) ? Boolean(existing.isMaximized) : mainWindow.isMaximized();
        let stateToSave = { isFullScreen, isMaximized };

        if (!isFullScreen && !isMaximized && !isMinimized) {
            const bounds = mainWindow.getBounds();
            stateToSave.width = bounds.width;
            stateToSave.height = bounds.height;
            stateToSave.x = bounds.x;
            stateToSave.y = bounds.y;
        } else {
            // Si la fenêtre est plein écran, maximisée ou minimisée, préserver la dernière taille normale mémorisée
            stateToSave.width = existing.width || DEFAULT_WINDOW_STATE.width;
            stateToSave.height = existing.height || DEFAULT_WINDOW_STATE.height;
            stateToSave.x = existing.x;
            stateToSave.y = existing.y;
        }

        fs.writeFileSync(windowStatePath, JSON.stringify(stateToSave, null, 2), 'utf8');
    } catch (e) {
        console.warn('[Electron] Erreur sauvegarde window-state.json:', e.message);
    }
}

// Contrôleur natif Windows v8.0 : System Tray, Thumbar (bitmaps RGBA) & Mini-lecteur flottant
const trayMini = createTrayAndMiniPlayerController({
    BrowserWindow,
    Menu,
    Tray,
    nativeImage,
    screen,
    ipcMain,
    getMainWindow: () => mainWindow,
    getServerPort: () => serverPort,
    getAppIconPath: () => getAppIconPath(),
    getEffectiveLang: () => getEffectiveLang(),
    getUserDataPath: () => app.getPath('userData'),
    onRequestQuit: () => checkAndQuit(),
    onSettingsChanged: (settings) => {
        if (settings && typeof settings.minimizeToTray === 'boolean') {
            updateAppConfigField('minimize_to_tray', settings.minimizeToTray);
        }
        if (settings && (settings.lang === 'auto' || settings.lang === 'fr' || settings.lang === 'en')) {
            updateAppConfigField('language', settings.lang);
        }
    }
});
trayMini.registerIpcHandlers();

function updateThumbarButtons(isPlaying) {
    trayMini.updateThumbarButtons(isPlaying);
}

function createTray() {
    const cfg = getAppConfig();
    trayMini.setTraySettings({
        minimizeToTray: Boolean(cfg.minimize_to_tray === true),
        lang: cfg.language || 'auto'
    });
    trayMini.createTray();
}

function updateTrayMenu() {
    trayMini.updateTrayMenu();
}

// Fonction centrale pour fermer proprement l'application
async function doQuit() {
    isQuitting = true;
    if (displayWakeLockId !== null && powerSaveBlocker.isStarted(displayWakeLockId)) {
        try {
            powerSaveBlocker.stop(displayWakeLockId);
            console.log('[PowerSaveBlocker] Maintien écran libéré à la fermeture');
        } catch (e) {}
        displayWakeLockId = null;
    }
    await shutdownAndKillPythonServer(1500);
    trayMini.destroyAll();
    app.quit();
}

// Vérifie si le backend exécute des opérations de fichiers avant de fermer
function checkAndQuit() {
    if (!serverPort) {
        doQuit();
        return;
    }
    const http = require('http');
    const req = http.get(`http://127.0.0.1:${serverPort}/api/system/busy-status`, (res) => {
        let rawData = '';
        res.on('data', chunk => rawData += chunk);
        res.on('end', () => {
            try {
                const data = JSON.parse(rawData);
                if (data.busy) {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        trayMini.showMainWindow();
                        mainWindow.webContents.send('show-close-confirm-modal');
                        return;
                    }
                }
            } catch (e) {}
            doQuit();
        });
    });
    req.on('error', () => {
        doQuit();
    });
    req.setTimeout(800, () => {
        req.destroy();
        doQuit();
    });
}

// Handlers IPC pour la zone de notification (Systray) & Fermeture / Minimisation
ipcMain.on('minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        const cfg = getAppConfig();
        if (cfg.minimize_to_tray_on_minimize !== false) {
            hideToTrayWithNotice();
        } else {
            mainWindow.minimize();
        }
    }
});

function hideToTrayWithNotice(skipNotice = false) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // Garantir que l'icône System Tray existe et est visible avant de masquer la fenêtre
    const activeTray = trayMini.createTray();
    if (!activeTray) {
        console.warn('[Electron] System Tray indisponible : maintien de la fenêtre principale visible.');
        return;
    }
    const cfg = getAppConfig();
    if (!skipNotice && !cfg.has_seen_tray_notice) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send('show-tray-notice');
        return;
    }
    if (skipNotice && !cfg.has_seen_tray_notice) {
        updateAppConfigField('has_seen_tray_notice', true);
    }
    trayMini.hideMainToTray();
}

ipcMain.on('minimize-to-tray', (event, opts) => {
    hideToTrayWithNotice(Boolean(opts && opts.skipNotice));
});

ipcMain.on('mark-tray-notice-seen', () => {
    updateAppConfigField('has_seen_tray_notice', true);
});

ipcMain.on('set-app-language', (event, lang) => {
    const clean = String(lang || 'auto').trim().toLowerCase();
    if (clean === 'auto' || clean === 'fr' || clean === 'en') {
        trayMini.setTraySettings({ lang: clean });
    }
});

// Confirmation de fermeture définitive demandée depuis la modale
ipcMain.on('confirm-quit', () => {
    doQuit();
});

// Lancement propre et autonome de la mise à jour
ipcMain.handle('install-update', async (event, installerPath) => {
    console.log('[Updater] Demande d\'installation de mise à jour reçue:', installerPath);
    const resolvedInstaller = normalizeLocalFsPath(installerPath);
    if (!resolvedInstaller || !fs.existsSync(resolvedInstaller)) {
        console.error('[Updater] Fichier d\'installation introuvable:', installerPath);
        return { success: false, error: 'Fichier d\'installation introuvable sur le disque' };
    }
    const normalizedLower = resolvedInstaller.toLowerCase();
    const pathParts = normalizedLower.split(path.sep);
    if (!normalizedLower.endsWith('.exe') || !pathParts.includes('updates')) {
        console.error('[Updater] Chemin d\'installation refusé (hors dossier updates ou non-.exe):', resolvedInstaller);
        return { success: false, error: 'Chemin d\'installation non autorisé' };
    }

    isQuitting = true;

    // 1. Débloquer la fermeture de la fenêtre pour que taskkill / WM_CLOSE ne soit jamais intercepté
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.removeAllListeners('close');
        mainWindow.hide();
    }

    // 2. Libérer le verrou d'écran
    if (displayWakeLockId !== null && powerSaveBlocker.isStarted(displayWakeLockId)) {
        try { powerSaveBlocker.stop(displayWakeLockId); } catch (e) {}
        displayWakeLockId = null;
    }

    // 3. Fermer proprement le backend Python (checkpoint WAL <= 1500ms puis taskkill) pour libérer TOUS les fichiers
    await shutdownAndKillPythonServer(1500);

    // 4. Détruire le Systray et le Mini-lecteur
    trayMini.destroyAll();

    // 5. Lancer l'installeur Windows de manière 100% autonome et détachée
    try {
        const { spawn } = require('child_process');
        const child = spawn(resolvedInstaller, [], {
            detached: true,
            stdio: 'ignore'
        });
        child.once('error', () => {
            shell.openPath(resolvedInstaller);
        });
        child.unref();
        console.log('[Updater] Installeur détaché démarré avec succès');
    } catch (err) {
        console.error('[Updater] Erreur spawn détaché, tentative via shell.openPath:', err);
        shell.openPath(resolvedInstaller);
    }

    // 6. Quitter définitivement Electron après un bref délai pour laisser la commande cmd se lancer
    setTimeout(() => {
        app.exit(0);
    }, 400);

    return { success: true };
});

// Bascule et état du plein écran
ipcMain.handle('toggle-fullscreen', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const nextState = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(nextState);
    return nextState;
});

ipcMain.handle('is-fullscreen', () => {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow.isFullScreen() : false;
});

// Rafraîchissement dur sans cache (équivalent direct CTRL+F5)
ipcMain.handle('hard-reload', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            await session.defaultSession.clearCache();
        } catch (_) {}
        mainWindow.webContents.reloadIgnoringCache();
        return true;
    }
    return false;
});

// Gestion native du maintien de l'écran éveillé (anti-veille d'écran Windows)
let displayWakeLockId = null;

function setDisplayWakeLock(enable) {
    try {
        if (enable) {
            if (displayWakeLockId === null || !powerSaveBlocker.isStarted(displayWakeLockId)) {
                displayWakeLockId = powerSaveBlocker.start('prevent-display-sleep');
                console.log(`[PowerSaveBlocker] Maintien écran éveillé activé (id=${displayWakeLockId})`);
            }
            return { active: true, id: displayWakeLockId };
        } else {
            if (displayWakeLockId !== null && powerSaveBlocker.isStarted(displayWakeLockId)) {
                powerSaveBlocker.stop(displayWakeLockId);
                console.log(`[PowerSaveBlocker] Maintien écran éveillé désactivé (id=${displayWakeLockId})`);
            }
            displayWakeLockId = null;
            return { active: false };
        }
    } catch (e) {
        console.error('[PowerSaveBlocker] Erreur setDisplayWakeLock:', e);
        return { active: false, error: e.message };
    }
}

ipcMain.handle('set-display-wake-lock', (event, enable) => {
    return setDisplayWakeLock(Boolean(enable));
});

// Authentification YouTube via navigateur Chromium système + CDP local (profil isolé)
ipcMain.handle('yt-auth:open-login', async () => {
    return youtubeAuth.openYouTubeLogin({
        electron: { app, BrowserWindow, session }
    });
});

ipcMain.handle('yt-auth:refresh-cookies', async () => {
    return youtubeAuth.refreshYouTubeCookies({
        electron: { app, BrowserWindow, session },
        timeoutMs: 15000
    });
});

ipcMain.handle('yt-auth:clear-session', async () => {
    return youtubeAuth.clearYouTubeSession({
        electron: { app, session }
    });
});

// Handler IPC pour mise à jour de l'état multimédia depuis le frontend
ipcMain.on('playback-state-changed', (event, state) => {
    if (!state) return;
    trayMini.updatePlaybackState(state);
});

// Créer la fenêtre principale Electron
function createMainWindow(port) {
    const iconPath = getAppIconPath();
    const appIcon = iconPath ? nativeImage.createFromPath(iconPath) : null;
    const state = loadWindowState();

    const winOptions = {
        width: state.width,
        height: state.height,
        minWidth: MIN_WINDOW_WIDTH,
        minHeight: MIN_WINDOW_HEIGHT,
        title: "SoundStash by Helmicretro",
        backgroundColor: '#0f1115',
        autoHideMenuBar: true,
        icon: (appIcon && !appIcon.isEmpty()) ? appIcon : (iconPath || undefined),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            backgroundThrottling: false
        }
    };

    if (typeof state.x === 'number' && typeof state.y === 'number') {
        winOptions.x = state.x;
        winOptions.y = state.y;
    }

    mainWindow = new BrowserWindow(winOptions);

    if (appIcon && !appIcon.isEmpty()) {
        try {
            mainWindow.setIcon(appIcon);
        } catch (e) {
            console.warn('[Electron] Erreur setIcon:', e);
        }
    }

    const cfg = getAppConfig();
    const shouldStartFullScreen = cfg.start_in_fullscreen === false
        ? false
        : (cfg.start_in_fullscreen !== false || state.isFullScreen);

    if (shouldStartFullScreen) {
        mainWindow.setFullScreen(true);
    } else if (state.isMaximized) {
        mainWindow.maximize();
    }

    // Persistance dynamique avec temporisation (debounce)
    let saveTimeout = null;
    const scheduleSave = () => {
        clearTimeout(saveTimeout);
        saveTimeout = setTimeout(saveWindowState, 400);
    };

    mainWindow.on('resize', scheduleSave);
    mainWindow.on('move', scheduleSave);

    // Événements plein écran pour synchroniser l'icône flottante frontend
    mainWindow.on('enter-full-screen', () => {
        scheduleSave();
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('fullscreen-changed', true);
        }
    });

    mainWindow.on('leave-full-screen', () => {
        scheduleSave();
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('fullscreen-changed', false);
        }
    });

    // Réduction vers la zone de notification (près de l'horloge)
    mainWindow.on('minimize', (event) => {
        const cfg = getAppConfig();
        if (cfg.minimize_to_tray_on_minimize !== false) {
            event.preventDefault();
            hideToTrayWithNotice();
        }
    });

    // PHASE 122 — Notifier le renderer quand la fenêtre est cachée/restaurée (tray)
    mainWindow.on('hide', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('window-hidden');
        }
    });
    mainWindow.on('show', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('window-shown');
            mainWindow.webContents.send('fullscreen-changed', mainWindow.isFullScreen());
        }
    });
    mainWindow.on('restore', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('fullscreen-changed', mainWindow.isFullScreen());
        }
    });

    // Fermeture avec la croix rouge (✕) : réduction directe dans le Tray si minimize_to_tray est actif, sinon modale
    mainWindow.on('close', (event) => {
        if (isQuitting) {
            clearTimeout(saveTimeout);
            saveWindowState();
            return;
        }

        event.preventDefault();
        clearTimeout(saveTimeout);
        saveWindowState();

        if (trayMini.getTraySettings().minimizeToTray) {
            hideToTrayWithNotice(true);
            return;
        }

        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send('show-close-confirm-modal');
    });

    if (port) {
        mainWindow.loadURL(`http://127.0.0.1:${port}`, {
            extraHeaders: 'pragma: no-cache\ncache-control: no-cache'
        });
    } else {
        const isEn = getEffectiveLang() === 'en';
        const subText = isEn ? 'Initializing standalone music studio...' : 'Initialisation du studio musical autonome...';
        const loadingHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;background:#0f1115;color:#cdd6f4;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;user-select:none;flex-direction:column;}.title{font-size:1.6rem;font-weight:700;color:#ff2a4b;margin-bottom:8px;letter-spacing:-0.02em;}.sub{font-size:0.85rem;color:#6c7086;}</style></head><body><div class="title">SoundStash</div><div class="sub">${subText}</div></body></html>`;
        mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(loadingHtml)}`);
    }

    // Boutons souris Précédent / Suivant : browser-backward dédié exclusivement au retour du lecteur vers la collection
    mainWindow.on('app-command', (e, cmd) => {
        if (cmd === 'browser-backward') {
            e.preventDefault();
            mainWindow.webContents.send('app-navigate-back');
        } else if (cmd === 'browser-forward') {
            e.preventDefault();
        }
    });

    // Raccourcis clavier : F5 ou Ctrl+R pour recharger sans cache, et blocage navigation Alt+Flèches
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
            mainWindow.webContents.reloadIgnoringCache();
            event.preventDefault();
        }
        if (input.alt && (input.key === 'ArrowLeft' || input.key === 'ArrowRight')) {
            event.preventDefault();
        }
    });

    // Purge de l'historique dès que l'application est chargée (supprime l'écran d'attente de la pile)
    mainWindow.webContents.on('did-finish-load', () => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.canGoBack()) {
            mainWindow.webContents.clearHistory();
        }
    });

    // Bloquer toute navigation intempestive hors de l'origine locale
    mainWindow.webContents.on('will-navigate', (event, navUrl) => {
        const localOrigin = `http://127.0.0.1:${serverPort}`;
        if (!navUrl.startsWith(localOrigin)) {
            event.preventDefault();
            if (isSafeExternalUrl(navUrl)) {
                shell.openExternal(navUrl);
            }
        }
    });

    // Ouvrir les liens externes vers le navigateur système
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (isSafeExternalUrl(url)) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

let _gracefulShutdownSent = false;
let _gracefulShutdownDone = false;

// Pré-arrêt gracieux du backend (checkpoint SQLite WAL TRUNCATE, plafond 1500 ms)
function requestGracefulBackendShutdown(timeoutMs = 1500) {
    if (_gracefulShutdownSent || !pythonProcess || !serverPort) {
        return Promise.resolve(false);
    }
    _gracefulShutdownSent = true;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ok);
        };
        const effTimeout = Math.max(100, Math.min(1500, Number(timeoutMs) || 1500));
        const timer = setTimeout(() => finish(false), effTimeout);
        if (typeof timer.unref === 'function') timer.unref();
        try {
            const req = http.request({
                hostname: '127.0.0.1',
                port: serverPort,
                path: '/api/system/shutdown',
                method: 'POST',
                headers: { 'Content-Length': '0' },
                timeout: effTimeout
            }, (res) => {
                res.resume();
                res.on('end', () => finish(res.statusCode === 200));
            });
            req.on('error', () => finish(false));
            req.on('timeout', () => {
                try { req.destroy(); } catch (_) {}
                finish(false);
            });
            req.end();
        } catch (_) {
            finish(false);
        }
    });
}

// Fermeture forcée du backend Python (et de tout son arbre de sous-processus yt-dlp/ffmpeg)
function killPythonServer() {
    _gracefulShutdownDone = true;
    if (pythonProcess && pythonProcess.pid) {
        const pid = pythonProcess.pid;
        pythonProcess = null;
        console.log(`[Electron] Arrêt de l'arbre serveur Python (PID ${pid})...`);
        try {
            if (process.platform === 'win32') {
                const { execSync } = require('child_process');
                try {
                    execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore', windowsHide: true, timeout: 4000 });
                } catch (err) {
                    // Processus déjà terminé
                }
            } else {
                process.kill(pid, 'SIGTERM');
            }
        } catch (e) {
            console.error('[Electron] Erreur arrêt Python:', e);
        }
    }
    // Filet de sécurité : supprimer d'éventuels verrous NSIS orphelins après arrêt forcé
    const orphanLocks = [
        path.join(app.getPath('temp'), 'soundstash_download.lock'),
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'SoundStash', 'download.lock') : ''
    ].filter(Boolean);
    for (const lockFile of orphanLocks) {
        try {
            if (fs.existsSync(lockFile)) {
                fs.unlinkSync(lockFile);
            }
        } catch (_) {}
    }
}

async function shutdownAndKillPythonServer(timeoutMs = 1500) {
    try {
        await requestGracefulBackendShutdown(timeoutMs);
    } catch (_) {}
    killPythonServer();
}

// Cycle de vie Electron
app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        trayMini.showMainWindow();
    }
});

app.whenReady().then(async () => {
    try {
        // 1. Création immédiate de la fenêtre (Zero-Wait UX : affichage en < 200ms)
        createMainWindow();
        createTray();

        // 2. Définition des permissions et des en-têtes
        session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
            if (
                permission === 'clipboard-read' || 
                permission === 'clipboard-sanitized-write' || 
                permission === 'speaker-selection' || 
                permission === 'media'
            ) {
                return callback(true);
            }
            callback(false);
        });

        // Vider le cache HTTP résiduel à chaque démarrage pour garantir l'affichage immédiat des jaquettes à jour
        session.defaultSession.clearCache().catch(() => {});

        session.defaultSession.webRequest.onBeforeSendHeaders(
            { urls: ['*://*.googleusercontent.com/*', '*://*.ytimg.com/*', '*://*.ggpht.com/*'] },
            (details, callback) => {
                delete details.requestHeaders['Referer'];
                delete details.requestHeaders['referer'];
                callback({ requestHeaders: details.requestHeaders });
            }
        );

        // Forcer la validation immédiate des jaquettes servies par le backend local (aucun cache périmé)
        session.defaultSession.webRequest.onHeadersReceived(
            { urls: ['http://127.0.0.1:*/api/audio/cover*', 'http://127.0.0.1:*/api/cover*'] },
            (details, callback) => {
                const responseHeaders = { ...details.responseHeaders };
                responseHeaders['Cache-Control'] = ['no-cache, must-revalidate'];
                responseHeaders['Pragma'] = ['no-cache'];
                callback({ responseHeaders });
            }
        );

        session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
            if (
                permission === 'clipboard-read' || 
                permission === 'clipboard-sanitized-write' || 
                permission === 'speaker-selection' || 
                permission === 'media'
            ) {
                return true;
            }
            return false;
        });

        // 3. Port & Démarrage Python en arrière-plan
        serverPort = await findFreePort(8000);
        console.log(`[Electron] Port attribué : ${serverPort}`);

        await startPythonServer(serverPort);
        await waitForServer(serverPort);

        // 4. Chargement de l'application dès que le serveur local est prêt
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.loadURL(`http://127.0.0.1:${serverPort}`, {
                extraHeaders: 'pragma: no-cache\ncache-control: no-cache'
            });
            updateThumbarButtons();
        }
    } catch (err) {
        console.error('[Electron] Erreur critique au démarrage :', err);
        const isEn = getEffectiveLang() === 'en';
        dialog.showErrorBox(
            isEn ? "Startup Error" : "Erreur de démarrage",
            isEn
                ? `Failed to start the local SoundStash server:\n\n${err.message}`
                : `Impossible de démarrer le serveur local SoundStash :\n\n${err.message}`
        );
        app.quit();
    }
});

// Surveillance de la mise en veille et reprise de session Windows
powerMonitor.on('suspend', () => {
    isSuspending = true;
    console.log('[PowerMonitor] Mise en veille système détectée (suspend).');
});

powerMonitor.on('resume', async () => {
    isSuspending = false;
    console.log('[PowerMonitor] Sortie de veille détectée (resume).');
    if (!pythonProcess && !isQuitting && serverPort) {
        console.log('[PowerMonitor] Relance automatique du serveur Python suite au réveil du PC...');
        try {
            await startPythonServer(serverPort);
            await waitForServer(serverPort, 20000);
            console.log('[PowerMonitor] Serveur Python reconnecté avec succès après réveil.');
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('server-recovered');
            }
        } catch (e) {
            console.error('[PowerMonitor] Erreur relance post-veille:', e);
        }
    }
});

app.on('window-all-closed', () => {
    trayMini.destroyAll();
    if (process.platform !== 'darwin') {
        app.quit();
    } else {
        killPythonServer();
    }
});

app.on('before-quit', (event) => {
    isQuitting = true;
    if (pythonProcess && !_gracefulShutdownDone) {
        event.preventDefault();
        shutdownAndKillPythonServer(1500).finally(() => {
            trayMini.destroyAll();
            app.quit();
        });
        return;
    }
    killPythonServer();
    trayMini.destroyAll();
});
