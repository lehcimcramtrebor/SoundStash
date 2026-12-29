// =========================================================
// SoundStash v8.0 - Module Electron Main :
// 1. System Tray Windows (menu contextuel FR/EN sans emoji, tooltip dynamique)
// 2. Boutons barre des tâches Windows (setThumbarButtons via bitmaps RGBA purs)
// 3. Mini-lecteur flottant compact (BrowserWindow alwaysOnTop synchronisé IPC)
// =========================================================

const fs = require('fs');
const path = require('path');

const MINI_WIDTH = 360;
const MINI_HEIGHT = 112;

/**
 * Génère un buffer bitmap RGBA/BGRA 24x24 (ou size x size) pur sans dépendance externe
 * pour Win32 HICON (setThumbarButtons). Rendu net garanti sur Windows.
 */
function createThumbarBitmap(kind, size = 24) {
    const buf = Buffer.alloc(size * size * 4, 0);

    const setPixel = (x, y, r, g, b, a) => {
        if (x < 0 || y < 0 || x >= size || y >= size) return;
        const idx = (y * size + x) * 4;
        // Electron nativeImage.createFromBitmap attend BGRA sur Windows
        buf[idx] = b;
        buf[idx + 1] = g;
        buf[idx + 2] = r;
        buf[idx + 3] = a;
    };

    const fillRect = (x0, y0, x1, y1) => {
        for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
            for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
                setPixel(x, y, 255, 255, 255, 255);
            }
        }
    };

    const fillTriangleRight = (xLeft, xRight, yTop, yBottom) => {
        const midY = (yTop + yBottom) / 2;
        const halfH = Math.max(1, (yBottom - yTop) / 2);
        const width = Math.max(1, xRight - xLeft);
        for (let y = Math.floor(yTop); y <= Math.ceil(yBottom); y++) {
            const dy = Math.abs(y - midY);
            if (dy > halfH) continue;
            const span = width * (1 - dy / halfH);
            const maxX = xLeft + span;
            for (let x = Math.floor(xLeft); x <= Math.ceil(maxX); x++) {
                setPixel(x, y, 255, 255, 255, 255);
            }
        }
    };

    const fillTriangleLeft = (xLeft, xRight, yTop, yBottom) => {
        const midY = (yTop + yBottom) / 2;
        const halfH = Math.max(1, (yBottom - yTop) / 2);
        const width = Math.max(1, xRight - xLeft);
        for (let y = Math.floor(yTop); y <= Math.ceil(yBottom); y++) {
            const dy = Math.abs(y - midY);
            if (dy > halfH) continue;
            const span = width * (1 - dy / halfH);
            const minX = xRight - span;
            for (let x = Math.floor(minX); x <= Math.ceil(xRight); x++) {
                setPixel(x, y, 255, 255, 255, 255);
            }
        }
    };

    const s = size / 24;
    if (kind === 'play') {
        fillTriangleRight(7 * s, 19 * s, 5 * s, 19 * s);
    } else if (kind === 'pause') {
        fillRect(6 * s, 5 * s, 10 * s, 19 * s);
        fillRect(14 * s, 5 * s, 18 * s, 19 * s);
    } else if (kind === 'prev') {
        fillRect(5 * s, 5 * s, 8 * s, 19 * s);
        fillTriangleLeft(9 * s, 19 * s, 5 * s, 19 * s);
    } else if (kind === 'next') {
        fillTriangleRight(5 * s, 15 * s, 5 * s, 19 * s);
        fillRect(16 * s, 5 * s, 19 * s, 19 * s);
    }

    // Liseré sombre discret (1px) autour des pixels blancs pour lisibilité sur barre claire & sombre
    const outline = Buffer.from(buf);
    for (let y = 1; y < size - 1; y++) {
        for (let x = 1; x < size - 1; x++) {
            const idx = (y * size + x) * 4;
            if (buf[idx + 3] > 0) continue;
            const hasNeighbor =
                buf[((y - 1) * size + x) * 4 + 3] > 0 ||
                buf[((y + 1) * size + x) * 4 + 3] > 0 ||
                buf[(y * size + (x - 1)) * 4 + 3] > 0 ||
                buf[(y * size + (x + 1)) * 4 + 3] > 0;
            if (hasNeighbor) {
                outline[idx] = 28;
                outline[idx + 1] = 24;
                outline[idx + 2] = 20;
                outline[idx + 3] = 170;
            }
        }
    }

    return { buffer: outline, width: size, height: size };
}

function buildThumbarIcons(nativeImage) {
    const kinds = ['play', 'pause', 'prev', 'next'];
    const icons = {};
    for (const kind of kinds) {
        try {
            const { buffer, width, height } = createThumbarBitmap(kind, 24);
            icons[kind] = nativeImage.createFromBitmap(buffer, { width, height });
        } catch (e) {
            icons[kind] = nativeImage.createEmpty();
        }
    }
    return icons;
}

function createTrayAndMiniPlayerController(deps) {
    const {
        BrowserWindow,
        Menu,
        Tray,
        nativeImage,
        screen,
        ipcMain,
        getMainWindow,
        getServerPort,
        getAppIconPath,
        getEffectiveLang,
        getUserDataPath,
        onRequestQuit,
        onSettingsChanged,
    } = deps;

    const thumbarIcons = buildThumbarIcons(nativeImage);
    const miniStateFile = path.join(getUserDataPath(), 'mini-player-state.json');

    let tray = null;
    let miniWindow = null;
    let lastThumbarSig = '';
    let lastTrayMenuSig = '';
    let lastTooltip = '';
    let thumbarApplyCount = 0;
    let trayMenuApplyCount = 0;
    let traySettings = {
        minimizeToTray: false,
        lang: 'auto',
    };

    let playbackState = {
        title: '',
        artist: '',
        album: '',
        coverUrl: '',
        isPlaying: false,
        isRadio: false,
        currentTime: 0,
        duration: 0,
        theme: 'dark',
        lang: 'fr',
    };

    function resolveLang() {
        if (traySettings.lang === 'en' || traySettings.lang === 'fr') {
            return traySettings.lang;
        }
        if (playbackState.lang === 'en' || playbackState.lang === 'fr') {
            return playbackState.lang;
        }
        try {
            return getEffectiveLang() === 'en' ? 'en' : 'fr';
        } catch (e) {
            return 'fr';
        }
    }

    function sendCommandToMain(cmd, payload = null) {
        const mw = getMainWindow();
        if (mw && !mw.isDestroyed()) {
            mw.webContents.send('playback-command', { cmd, payload });
        }
    }

    function notifyMiniVisibility(isOpen) {
        const mw = getMainWindow();
        if (mw && !mw.isDestroyed()) {
            try {
                mw.webContents.send('mini-player-visibility', Boolean(isOpen));
            } catch (e) {}
        }
    }

    function hideMainWindowSafe() {
        const mw = getMainWindow();
        if (mw && !mw.isDestroyed()) {
            try {
                if (mw.isVisible()) mw.hide();
            } catch (e) {}
        }
    }

    function _closeMiniWindowInternal() {
        if (miniWindow && !miniWindow.isDestroyed()) {
            const winToClose = miniWindow;
            miniWindow = null;
            try {
                saveMiniPosition(winToClose);
                winToClose.close();
            } catch (e) {}
            notifyMiniVisibility(false);
            return true;
        }
        miniWindow = null;
        return false;
    }

    function showMainWindow() {
        // Bascule strictement exclusive : fermer le Mini-lecteur avant de réafficher la fenêtre principale
        _closeMiniWindowInternal();
        const mw = getMainWindow();
        if (!mw || mw.isDestroyed()) return false;
        if (mw.isMinimized()) mw.restore();
        mw.show();
        mw.focus();
        lastThumbarSig = '';
        updateThumbarButtons();
        updateTrayMenu();
        return true;
    }

    function hideMainToTray() {
        const activeTray = createTray();
        if (!activeTray) {
            return false;
        }
        _closeMiniWindowInternal();
        hideMainWindowSafe();
        updateTrayMenu();
        return true;
    }

    function toggleMainWindowVisibility() {
        const mw = getMainWindow();
        if (!mw || mw.isDestroyed()) return;
        if (mw.isVisible() && !mw.isMinimized()) {
            hideMainToTray();
        } else {
            showMainWindow();
        }
    }

    function updateThumbarButtons(isPlayingOverride) {
        const mw = getMainWindow();
        if (!mw || mw.isDestroyed()) return;
        if (process.platform !== 'win32') return;

        const isPlaying = typeof isPlayingOverride === 'boolean' ? isPlayingOverride : Boolean(playbackState.isPlaying);
        const isEn = resolveLang() === 'en';
        const isRadio = Boolean(playbackState.isRadio);
        const sig = `${isPlaying}|${isRadio}|${isEn ? 'en' : 'fr'}`;
        if (sig === lastThumbarSig) return;
        lastThumbarSig = sig;
        thumbarApplyCount += 1;

        try {
            if (isRadio) {
                mw.setThumbarButtons([
                    {
                        tooltip: isEn ? 'Rewind 15s (Live)' : 'Reculer de 15 s (Direct)',
                        icon: thumbarIcons.prev,
                        click() {
                            sendCommandToMain('prev');
                        },
                    },
                    {
                        tooltip: isPlaying
                            ? (isEn ? 'Pause live stream' : 'Mettre en pause le direct')
                            : (isEn ? 'Resume live stream' : 'Reprendre le direct'),
                        icon: isPlaying ? thumbarIcons.pause : thumbarIcons.play,
                        click() {
                            sendCommandToMain('play-pause');
                        },
                    },
                    {
                        tooltip: isEn ? 'Jump to Live' : 'Revenir au direct',
                        icon: thumbarIcons.next,
                        click() {
                            sendCommandToMain('next');
                        },
                    },
                ]);
            } else {
                mw.setThumbarButtons([
                    {
                        tooltip: isEn ? 'Previous track' : 'Piste précédente',
                        icon: thumbarIcons.prev,
                        click() {
                            sendCommandToMain('prev');
                        },
                    },
                    {
                        tooltip: isPlaying ? (isEn ? 'Pause' : 'Pause') : (isEn ? 'Play' : 'Lecture'),
                        icon: isPlaying ? thumbarIcons.pause : thumbarIcons.play,
                        click() {
                            sendCommandToMain('play-pause');
                        },
                    },
                    {
                        tooltip: isEn ? 'Next track' : 'Piste suivante',
                        icon: thumbarIcons.next,
                        click() {
                            sendCommandToMain('next');
                        },
                    },
                ]);
            }
        } catch (e) {
            console.warn('[Electron] setThumbarButtons error:', e.message);
        }
    }

    function computeTooltip() {
        const title = String(playbackState.title || '').trim();
        const artist = String(playbackState.artist || '').trim();
        if (!title || !playbackState.isPlaying) {
            if (title && playbackState.isPlaying) {
                return `SoundStash — ${artist ? `${artist} - ${title}` : title}`;
            }
            return 'SoundStash';
        }
        const raw = artist ? `SoundStash — ${artist} - ${title}` : `SoundStash — ${title}`;
        return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
    }

    function updateTrayMenu() {
        if (!tray) return;

        const isEn = resolveLang() === 'en';
        const isPlaying = Boolean(playbackState.isPlaying);
        const isRadio = Boolean(playbackState.isRadio);
        const mw = getMainWindow();
        const isMainVisible = Boolean(mw && !mw.isDestroyed() && mw.isVisible() && !mw.isMinimized());
        const isMiniOpen = Boolean(miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible());

        const tooltip = computeTooltip();
        if (tooltip !== lastTooltip) {
            lastTooltip = tooltip;
            try {
                tray.setToolTip(tooltip);
            } catch (e) {}
        }

        const title = String(playbackState.title || '').trim();
        const artist = String(playbackState.artist || '').trim();
        const menuSig = `${isEn}|${isPlaying}|${isRadio}|${isMainVisible}|${isMiniOpen}|${title}|${artist}`;
        if (menuSig === lastTrayMenuSig) return;
        lastTrayMenuSig = menuSig;
        trayMenuApplyCount += 1;
        const trackHeader = title
            ? (artist ? `${artist} - ${title}` : title)
            : (isEn ? 'SoundStash — Idle' : 'SoundStash — Prêt');

        const menuItems = [
            { label: trackHeader.length > 52 ? `${trackHeader.slice(0, 49)}...` : trackHeader, enabled: false },
            { type: 'separator' },
            {
                label: isPlaying
                    ? (isEn ? 'Pause' : 'Pause')
                    : (isEn ? 'Play' : 'Lecture'),
                click: () => sendCommandToMain('play-pause'),
            },
            {
                label: isRadio
                    ? (isEn ? 'Rewind 15s' : 'Reculer de 15 s')
                    : (isEn ? 'Previous' : 'Précédent'),
                click: () => sendCommandToMain('prev'),
            },
            {
                label: isRadio
                    ? (isEn ? 'Jump to Live' : 'Revenir au direct')
                    : (isEn ? 'Next' : 'Suivant'),
                click: () => sendCommandToMain('next'),
            },
            { type: 'separator' },
            {
                label: isMiniOpen
                    ? (isEn ? 'Close Mini-Player' : 'Fermer le Mini-lecteur')
                    : (isEn ? 'Open Mini-Player' : 'Ouvrir le Mini-lecteur'),
                click: () => toggleMiniPlayer(),
            },
            {
                label: isMainVisible
                    ? (isEn ? 'Hide SoundStash' : 'Masquer SoundStash')
                    : (isEn ? 'Show SoundStash' : 'Afficher SoundStash'),
                click: () => toggleMainWindowVisibility(),
            },
            {
                label: isEn ? 'Settings' : 'Paramètres',
                click: () => {
                    showMainWindow();
                    const w = getMainWindow();
                    if (w && !w.isDestroyed()) {
                        w.webContents.send('navigate-to-tab', 'tab-settings');
                    }
                },
            },
            { type: 'separator' },
            {
                label: isEn ? 'Quit' : 'Quitter',
                click: () => {
                    if (typeof onRequestQuit === 'function') {
                        onRequestQuit();
                    }
                },
            },
        ];

        try {
            tray.setContextMenu(Menu.buildFromTemplate(menuItems));
        } catch (e) {
            console.warn('[Electron] updateTrayMenu error:', e.message);
        }
    }

    function createTray() {
        if (tray) return tray;
        const iconPath = getAppIconPath();
        if (!iconPath) return null;

        try {
            tray = new Tray(iconPath);
            lastTrayMenuSig = '';
            lastTooltip = '';
            tray.setToolTip('SoundStash');
            lastTooltip = 'SoundStash';
            tray.on('click', () => showMainWindow());
            tray.on('double-click', () => showMainWindow());
            updateTrayMenu();
            return tray;
        } catch (e) {
            console.warn('[Electron] Erreur création Tray:', e.message);
            return null;
        }
    }

    function loadMiniPosition() {
        try {
            if (fs.existsSync(miniStateFile)) {
                const parsed = JSON.parse(fs.readFileSync(miniStateFile, 'utf8'));
                if (parsed && typeof parsed.x === 'number' && typeof parsed.y === 'number') {
                    const displays = screen.getAllDisplays();
                    const visible = displays.some((d) => {
                        const b = d.workArea || d.bounds;
                        return (
                            parsed.x >= b.x - 40 &&
                            parsed.y >= b.y - 40 &&
                            parsed.x < b.x + b.width - 60 &&
                            parsed.y < b.y + b.height - 40
                        );
                    });
                    if (visible) {
                        return { x: Math.round(parsed.x), y: Math.round(parsed.y) };
                    }
                }
            }
        } catch (e) {}

        try {
            const wa = screen.getPrimaryDisplay().workArea;
            return {
                x: Math.round(wa.x + wa.width - MINI_WIDTH - 18),
                y: Math.round(wa.y + wa.height - MINI_HEIGHT - 18),
            };
        } catch (e) {
            return { x: 80, y: 80 };
        }
    }

    function saveMiniPosition(targetWin = miniWindow) {
        if (!targetWin || targetWin.isDestroyed()) return;
        try {
            const b = targetWin.getBounds();
            fs.writeFileSync(miniStateFile, JSON.stringify({ x: b.x, y: b.y }, null, 2), 'utf8');
        } catch (e) {}
    }

    function pushStateToMini() {
        if (miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) {
            try {
                miniWindow.webContents.send('mini-state-update', {
                    ...playbackState,
                    lang: resolveLang(),
                });
            } catch (e) {}
        }
    }

    function openMiniPlayer() {
        // S'assurer que le System Tray est actif avant de masquer la fenêtre principale
        createTray();

        if (miniWindow && !miniWindow.isDestroyed()) {
            miniWindow.show();
            miniWindow.focus();
            hideMainWindowSafe();
            notifyMiniVisibility(true);
            pushStateToMini();
            updateTrayMenu();
            return true;
        }

        const port = getServerPort();
        if (!port) return false;

        const pos = loadMiniPosition();
        const iconPath = getAppIconPath();

        miniWindow = new BrowserWindow({
            width: MINI_WIDTH,
            height: MINI_HEIGHT,
            x: pos.x,
            y: pos.y,
            frame: false,
            alwaysOnTop: true,
            resizable: false,
            maximizable: false,
            minimizable: false,
            fullscreenable: false,
            skipTaskbar: true,
            show: false,
            backgroundColor: playbackState.theme === 'light' ? '#f8fafc' : '#12151e',
            icon: iconPath || undefined,
            webPreferences: {
                preload: path.join(__dirname, 'preload.js'),
                nodeIntegration: false,
                contextIsolation: true,
                backgroundThrottling: false,
            },
        });

        let moveTimer = null;
        miniWindow.on('moved', () => {
            clearTimeout(moveTimer);
            moveTimer = setTimeout(() => saveMiniPosition(miniWindow), 300);
        });

        miniWindow.once('ready-to-show', () => {
            if (miniWindow && !miniWindow.isDestroyed()) {
                miniWindow.show();
                // Bascule strictement exclusive : masquer la fenêtre principale dès l'affichage du Mini-lecteur
                hideMainWindowSafe();
                notifyMiniVisibility(true);
                pushStateToMini();
                updateTrayMenu();
            }
        });

        miniWindow.webContents.on('did-finish-load', () => {
            pushStateToMini();
        });

        miniWindow.webContents.on('will-navigate', (event, navUrl) => {
            const localOrigin = `http://127.0.0.1:${port}`;
            if (!navUrl.startsWith(localOrigin)) {
                event.preventDefault();
                if (navUrl.startsWith('http://') || navUrl.startsWith('https://')) {
                    try { require('electron').shell.openExternal(navUrl); } catch (_) {}
                }
            }
        });

        miniWindow.on('closed', () => {
            clearTimeout(moveTimer);
            miniWindow = null;
            notifyMiniVisibility(false);
            updateTrayMenu();
        });

        miniWindow.loadURL(`http://127.0.0.1:${port}/static/mini_player.html?v=8.1.1`, {
            extraHeaders: 'pragma: no-cache\ncache-control: no-cache',
        });

        return true;
    }

    function closeMiniPlayer() {
        const hadMini = _closeMiniWindowInternal();
        // Laisser l'application en arrière-plan dans le System Tray ; repli sur la fenêtre principale si le Tray est indisponible
        const activeTray = createTray();
        if (!activeTray) {
            const mw = getMainWindow();
            if (mw && !mw.isDestroyed()) {
                if (mw.isMinimized()) mw.restore();
                mw.show();
                mw.focus();
            }
        }
        updateTrayMenu();
        return hadMini;
    }

    function toggleMiniPlayer() {
        if (miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) {
            closeMiniPlayer();
            return { open: false };
        }
        const ok = openMiniPlayer();
        return { open: ok };
    }

    function updatePlaybackState(state) {
        if (!state || typeof state !== 'object') return;
        const prevPlaying = playbackState.isPlaying;
        const prevTitle = playbackState.title;
        const prevArtist = playbackState.artist;
        const prevRadio = playbackState.isRadio;

        playbackState = {
            ...playbackState,
            isPlaying: state.isPlaying !== undefined ? Boolean(state.isPlaying) : playbackState.isPlaying,
            isRadio: state.isRadio !== undefined ? Boolean(state.isRadio) : playbackState.isRadio,
            title: state.title !== undefined ? String(state.title || '') : playbackState.title,
            artist: state.artist !== undefined ? String(state.artist || '') : playbackState.artist,
            album: state.album !== undefined ? String(state.album || '') : playbackState.album,
            coverUrl: state.coverUrl !== undefined ? String(state.coverUrl || '') : playbackState.coverUrl,
            currentTime: typeof state.currentTime === 'number' && Number.isFinite(state.currentTime) ? state.currentTime : playbackState.currentTime,
            duration: typeof state.duration === 'number' && Number.isFinite(state.duration) ? state.duration : playbackState.duration,
            theme: state.theme === 'light' || state.theme === 'dark' ? state.theme : playbackState.theme,
            lang: state.lang === 'en' || state.lang === 'fr' ? state.lang : playbackState.lang,
        };

        if (
            prevPlaying !== playbackState.isPlaying ||
            prevRadio !== playbackState.isRadio
        ) {
            updateThumbarButtons(playbackState.isPlaying);
        }
        if (
            prevPlaying !== playbackState.isPlaying ||
            prevTitle !== playbackState.title ||
            prevArtist !== playbackState.artist ||
            prevRadio !== playbackState.isRadio
        ) {
            updateTrayMenu();
        }
        pushStateToMini();
    }

    function setTraySettings(opts = {}) {
        if (!opts || typeof opts !== 'object') return { ...traySettings };
        if (typeof opts.minimizeToTray === 'boolean') {
            traySettings.minimizeToTray = opts.minimizeToTray;
        }
        if (typeof opts.lang === 'string') {
            const clean = opts.lang.trim().toLowerCase();
            if (clean === 'auto' || clean === 'fr' || clean === 'en') {
                traySettings.lang = clean;
            }
        }
        if (typeof onSettingsChanged === 'function') {
            try { onSettingsChanged({ ...traySettings }); } catch (e) {}
        }
        updateThumbarButtons(playbackState.isPlaying);
        updateTrayMenu();
        pushStateToMini();
        return { ...traySettings };
    }

    function getTraySettings() {
        return { ...traySettings };
    }

    function destroyAll() {
        if (miniWindow && !miniWindow.isDestroyed()) {
            try {
                saveMiniPosition();
                miniWindow.removeAllListeners('close');
                miniWindow.destroy();
            } catch (e) {}
            miniWindow = null;
        }
        if (tray) {
            try {
                tray.destroy();
            } catch (e) {}
            tray = null;
        }
    }

    function registerIpcHandlers() {
        ipcMain.handle('mini-player:toggle', () => toggleMiniPlayer());
        ipcMain.handle('mini-player:close', () => {
            closeMiniPlayer();
            return { open: false };
        });
        ipcMain.handle('window:show-main', () => {
            showMainWindow();
            return { shown: true };
        });
        ipcMain.handle('tray:set-settings', (event, opts) => setTraySettings(opts));
        ipcMain.on('mini-player:command', (event, data) => {
            if (!data || !data.cmd) return;
            if (data.cmd === 'show-main') {
                showMainWindow();
                return;
            }
            if (data.cmd === 'close-mini') {
                closeMiniPlayer();
                return;
            }
            sendCommandToMain(data.cmd, data.payload !== undefined ? data.payload : null);
        });
    }

    function getDiagnostics() {
        return {
            hasTray: Boolean(tray),
            isMiniOpen: Boolean(miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()),
            thumbarApplyCount,
            trayMenuApplyCount,
            lastThumbarSig,
            lastTrayMenuSig,
        };
    }

    return {
        createTray,
        updateTrayMenu,
        updateThumbarButtons,
        updatePlaybackState,
        toggleMiniPlayer,
        openMiniPlayer,
        closeMiniPlayer,
        showMainWindow,
        hideMainToTray,
        setTraySettings,
        getTraySettings,
        getDiagnostics,
        destroyAll,
        registerIpcHandlers,
    };
}

module.exports = {
    createThumbarBitmap,
    buildThumbarIcons,
    createTrayAndMiniPlayerController,
};
