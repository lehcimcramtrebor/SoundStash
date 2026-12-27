const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
    getPathForFile: (file) => {
        try {
            return webUtils.getPathForFile(file);
        } catch (e) {
            return file ? file.path || '' : '';
        }
    },
    readClipboard: () => ipcRenderer.invoke('read-clipboard'),
    selectFolder: (initialDir) => ipcRenderer.invoke('select-folder', initialDir),
    selectFiles: (initialDir) => ipcRenderer.invoke('select-files', initialDir),
    trashItem: (targetPath) => ipcRenderer.invoke('trash-item', targetPath),
    openPath: (targetPath) => ipcRenderer.invoke('open-path', targetPath),
    openFolder: (targetPath) => ipcRenderer.invoke('open-folder', targetPath),
    showItemInFolder: (targetPath) => ipcRenderer.invoke('show-item-in-folder', targetPath),
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    updatePlaybackState: (state) => ipcRenderer.send('playback-state-changed', state),
    toggleMiniPlayer: () => ipcRenderer.invoke('mini-player:toggle'),
    closeMiniPlayer: () => ipcRenderer.invoke('mini-player:close'),
    showMainWindow: () => ipcRenderer.invoke('window:show-main'),
    setTraySettings: (opts) => ipcRenderer.invoke('tray:set-settings', opts),
    onPlaybackCommand: (callback) => {
        if (typeof callback !== 'function') return () => {};
        const listener = (event, data) => {
            if (!data) return;
            callback(data.cmd, data.payload);
        };
        ipcRenderer.on('playback-command', listener);
        return () => ipcRenderer.removeListener('playback-command', listener);
    },
    sendMiniCommand: (cmd, payload = null) => ipcRenderer.send('mini-player:command', { cmd, payload }),
    onMiniStateUpdate: (callback) => {
        if (typeof callback !== 'function') return () => {};
        const listener = (event, state) => callback(state);
        ipcRenderer.on('mini-state-update', listener);
        return () => ipcRenderer.removeListener('mini-state-update', listener);
    },
    onMiniPlayerVisibility: (callback) => {
        if (typeof callback !== 'function') return () => {};
        const listener = (event, isOpen) => callback(Boolean(isOpen));
        ipcRenderer.on('mini-player-visibility', listener);
        return () => ipcRenderer.removeListener('mini-player-visibility', listener);
    },
    setDisplayWakeLock: (enable) => ipcRenderer.invoke('set-display-wake-lock', enable),
    minimize: () => ipcRenderer.send('minimize'),
    minimizeToTray: (skipNotice = false) => ipcRenderer.send('minimize-to-tray', { skipNotice: Boolean(skipNotice) }),
    confirmQuit: () => ipcRenderer.send('confirm-quit'),
    installUpdate: (installerPath) => ipcRenderer.invoke('install-update', installerPath),
    toggleFullscreen: () => ipcRenderer.invoke('toggle-fullscreen'),
    isFullscreen: () => ipcRenderer.invoke('is-fullscreen'),
    hardReload: () => ipcRenderer.invoke('hard-reload'),
    markTrayNoticeSeen: () => ipcRenderer.send('mark-tray-notice-seen'),
    setAppLanguage: (lang) => ipcRenderer.send('set-app-language', lang),
    onMediaAction: (callback) => {
        ipcRenderer.on('media-action', (event, action) => callback(action));
    },
    onShowTrayNotice: (callback) => {
        ipcRenderer.on('show-tray-notice', () => callback());
    },
    onShowCloseConfirmModal: (callback) => {
        ipcRenderer.on('show-close-confirm-modal', () => callback());
    },
    onFullscreenChanged: (callback) => {
        ipcRenderer.on('fullscreen-changed', (event, isFs) => callback(isFs));
    },
    onNavigateToTab: (callback) => {
        ipcRenderer.on('navigate-to-tab', (event, tabId) => callback(tabId));
    },
    onNavigateBack: (callback) => {
        ipcRenderer.on('app-navigate-back', () => callback());
    },
    // PHASE 122 — Optimisation GPU : notifications hide/show tray
    onWindowHidden: (callback) => {
        ipcRenderer.on('window-hidden', () => callback());
    },
    onWindowShown: (callback) => {
        ipcRenderer.on('window-shown', () => callback());
    },
    onServerRecovered: (callback) => {
        ipcRenderer.on('server-recovered', () => callback());
    }
});

contextBridge.exposeInMainWorld('soundstashAuth', {
    openYouTubeLogin: () => ipcRenderer.invoke('yt-auth:open-login'),
    refreshYouTubeCookies: () => ipcRenderer.invoke('yt-auth:refresh-cookies'),
    clearYouTubeSession: () => ipcRenderer.invoke('yt-auth:clear-session')
});
