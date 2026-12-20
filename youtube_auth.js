/**
 * SoundStash — Authentification YouTube intégrée Electron (partition isolée)
 *
 * - Partition dédiée `persist:youtube_auth` (ne touche jamais `session.defaultSession`).
 * - User-Agent Chrome propre + nettoyage `Sec-CH-UA` pour contourner le blocage Google sur Electron.
 * - Export strict au format Netscape 7 colonnes compatible `http.cookiejar.MozillaCookieJar` et `yt-dlp`.
 * - Fenêtre de connexion unique, rafraîchissement discret en arrière-plan (avec timeout garanti) et déconnexion complète.
 */

const YT_AUTH_PARTITION = 'persist:youtube_auth';
const YTM_URL = 'https://music.youtube.com';
const YT_LOGIN_URL = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F';

const ALLOWED_COOKIE_DOMAINS = [
    'youtube.com',
    'google.com',
    'googleusercontent.com',
    'googlevideo.com'
];

const AUTH_PRIMARY_COOKIE_NAMES = new Set([
    'SAPISID',
    '__Secure-3PAPISID',
    '__Secure-1PAPISID',
    'SID',
    '__Secure-1PSID',
    '__Secure-3PSID'
]);

const AUTH_DOMAIN_BASES = ['youtube.com', 'google.com'];

const _configuredSessions = new WeakSet();
let _activeLoginWindow = null;

/**
 * Construit un User-Agent Chrome desktop propre à partir de la version Chromium d'Electron
 * (sans aucun jeton Electron/... ni SoundStash/...).
 */
function buildCleanChromeUserAgent(chromeVersion, platform) {
    const rawVer = String(chromeVersion || (process && process.versions && process.versions.chrome) || '130.0.0.0');
    const cleanVer = rawVer.replace(/[^0-9.]/g, '') || '130.0.0.0';
    const plat = platform || (typeof process !== 'undefined' ? process.platform : 'win32');

    let osToken = 'Windows NT 10.0; Win64; x64';
    if (plat === 'darwin') {
        osToken = 'Macintosh; Intel Mac OS X 10_15_7';
    } else if (plat === 'linux') {
        osToken = 'X11; Linux x86_64';
    }

    return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${cleanVer} Safari/537.36`;
}

/**
 * Construit un en-tête Sec-CH-UA standard Chrome sans exposer Electron.
 */
function buildCleanSecChUa(chromeVersion) {
    const rawVer = String(chromeVersion || (process && process.versions && process.versions.chrome) || '130.0.0.0');
    const major = (rawVer.split('.')[0] || '130').replace(/[^0-9]/g, '') || '130';
    return `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="99"`;
}

/**
 * Vérifie si un domaine cookie appartient aux domaines YouTube / Google autorisés.
 */
function isAllowedYouTubeDomain(domain) {
    if (!domain || typeof domain !== 'string') return false;
    const clean = domain.trim().toLowerCase().replace(/^\.+/, '');
    if (!clean) return false;
    for (const base of ALLOWED_COOKIE_DOMAINS) {
        if (clean === base || clean.endsWith('.' + base)) {
            return true;
        }
    }
    return false;
}

/**
 * Nettoie une valeur de champ Netscape (retire tabulations et retours ligne).
 */
function sanitizeNetscapeField(val) {
    return String(val == null ? '' : val).replace(/[\t\r\n]/g, '');
}

/**
 * Détermine si un ensemble de cookies Electron contient une session Google / YouTube authentifiée.
 */
function isAuthenticatedCookies(cookies, nowEpochSec) {
    if (!Array.isArray(cookies) || cookies.length === 0) return false;
    const now = typeof nowEpochSec === 'number' ? nowEpochSec : Math.floor(Date.now() / 1000);

    for (const c of cookies) {
        if (!c || !c.name || !c.value) continue;
        if (!AUTH_PRIMARY_COOKIE_NAMES.has(c.name)) continue;

        const cleanDomain = String(c.domain || '').trim().toLowerCase().replace(/^\.+/, '');
        const isAuthDomain = AUTH_DOMAIN_BASES.some(
            (base) => cleanDomain === base || cleanDomain.endsWith('.' + base)
        );
        if (!isAuthDomain) continue;

        // Ignorer les cookies explicitement expirés
        if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate) && c.expirationDate > 0) {
            if (Math.floor(c.expirationDate) <= now) continue;
        }

        if (String(c.value).trim().length > 0) {
            return true;
        }
    }
    return false;
}

/**
 * Formate une liste de cookies Electron au format Netscape HTTP Cookie File (7 colonnes séparées par \t).
 *
 * Remarque de compatibilité critique :
 * - N'utilise PAS le préfixe `#HttpOnly_` devant le domaine, car `http.cookiejar.MozillaCookieJar`
 *   (utilisé par le backend Python pour valider la session) ignore toutes les lignes commençant par `#`.
 * - Assure la cohérence stricte entre le point initial du domaine et le flag `includeSubdomains`
 *   (`TRUE` <=> domaine commençant par `.`, `FALSE` <=> cookie host-only sans point initial).
 * - Expiration entière en secondes Unix, avec repli propre `0` pour les cookies de session.
 */
function formatNetscapeCookies(cookies, nowEpochSec) {
    const input = Array.isArray(cookies) ? cookies : [];
    const filtered = [];
    const seen = new Map();

    for (const c of input) {
        if (!c || typeof c.domain !== 'string' || typeof c.name !== 'string') continue;
        if (!isAllowedYouTubeDomain(c.domain)) continue;

        const rawDomain = sanitizeNetscapeField(c.domain.trim());
        const name = sanitizeNetscapeField(c.name.trim());
        if (!rawDomain || !name) continue;

        const isHostOnly = typeof c.hostOnly === 'boolean'
            ? c.hostOnly
            : !rawDomain.startsWith('.');

        const cleanNoDot = rawDomain.replace(/^\.+/, '');
        if (!cleanNoDot) continue;

        const domainField = isHostOnly ? cleanNoDot : ('.' + cleanNoDot);
        const includeSubdomains = isHostOnly ? 'FALSE' : 'TRUE';
        const pathField = sanitizeNetscapeField(c.path || '/') || '/';
        const secureField = c.secure ? 'TRUE' : 'FALSE';

        let expiryField = '0';
        if (!c.session && typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate) && c.expirationDate > 0) {
            expiryField = String(Math.floor(c.expirationDate));
        } else if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate) && c.expirationDate > 0) {
            expiryField = String(Math.floor(c.expirationDate));
        }

        const valueField = sanitizeNetscapeField(c.value != null ? c.value : '');

        const dedupKey = `${domainField.toLowerCase()}\t${pathField}\t${name}`;
        const entry = {
            raw: c,
            line: `${domainField}\t${includeSubdomains}\t${pathField}\t${secureField}\t${expiryField}\t${name}\t${valueField}`
        };

        if (seen.has(dedupKey)) {
            filtered[seen.get(dedupKey)] = entry;
        } else {
            seen.set(dedupKey, filtered.length);
            filtered.push(entry);
        }
    }

    const headerLines = [
        '# Netscape HTTP Cookie File',
        '# https://curl.se/docs/http-cookies.html',
        '# This file was generated by SoundStash Electron YouTube Auth.'
    ];

    const bodyLines = filtered.map((e) => e.line);
    const netscapeContent = [...headerLines, ...bodyLines].join('\n') + '\n';
    const authenticated = isAuthenticatedCookies(filtered.map((e) => e.raw), nowEpochSec);

    return {
        netscapeContent,
        cookieCount: bodyLines.length,
        authenticated
    };
}

/**
 * Configure la session isolée `persist:youtube_auth` avec un UA Chrome propre et des en-têtes Sec-CH-UA nettoyés.
 * Ne modifie jamais `session.defaultSession`.
 */
function configureYouTubeAuthSession(authSession) {
    if (!authSession || _configuredSessions.has(authSession)) return;
    _configuredSessions.add(authSession);

    const cleanUA = buildCleanChromeUserAgent();
    const cleanSecChUa = buildCleanSecChUa();

    try {
        authSession.setUserAgent(cleanUA);
    } catch (e) {
        console.warn('[YouTubeAuth] setUserAgent warning:', e);
    }

    try {
        authSession.webRequest.onBeforeSendHeaders((details, callback) => {
            const headers = Object.assign({}, details.requestHeaders || {});

            // Remplacer User-Agent (insensible à la casse)
            for (const key of Object.keys(headers)) {
                const low = key.toLowerCase();
                if (low === 'user-agent') {
                    delete headers[key];
                } else if (low === 'sec-ch-ua') {
                    delete headers[key];
                } else if (low === 'sec-ch-ua-full-version-list') {
                    const val = String(headers[key] || '');
                    if (/electron|soundstash/i.test(val)) {
                        delete headers[key];
                    }
                }
            }
            headers['User-Agent'] = cleanUA;
            headers['Sec-CH-UA'] = cleanSecChUa;

            callback({ requestHeaders: headers });
        });
    } catch (e) {
        console.warn('[YouTubeAuth] onBeforeSendHeaders warning:', e);
    }
}

/**
 * Vérifie si une URL correspond à la destination YouTube / YouTube Music (hors page de connexion Google).
 */
function isYouTubeAppUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        return host === 'music.youtube.com' || host === 'www.youtube.com' || host === 'youtube.com';
    } catch {
        return false;
    }
}

/**
 * Vérifie si une URL correspond à une page de connexion Google (signe de session expirée lors d'un refresh).
 */
function isGoogleSignInUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        if (host !== 'accounts.google.com') return false;
        const p = parsed.pathname.toLowerCase();
        return p.includes('signin') || p.includes('servicelogin') || p.includes('accountchooser');
    } catch {
        return false;
    }
}

/**
 * Extrait les cookies Netscape depuis la partition `persist:youtube_auth`.
 */
async function extractYouTubeCookiesFromSession(authSession) {
    const allCookies = await authSession.cookies.get({});
    return formatNetscapeCookies(allCookies);
}

/**
 * Ouvre la fenêtre Electron intégrée de connexion YouTube Music dans la partition `persist:youtube_auth`.
 */
async function openYouTubeLogin({ electron, parentWindow, iconPath, lang }) {
    const { BrowserWindow, session } = electron;

    if (_activeLoginWindow && !_activeLoginWindow.isDestroyed()) {
        try {
            if (_activeLoginWindow.isMinimized()) _activeLoginWindow.restore();
            _activeLoginWindow.focus();
        } catch (_) {}
        return {
            ok: false,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: false,
            reason: 'already_open'
        };
    }

    const authSession = session.fromPartition(YT_AUTH_PARTITION);
    configureYouTubeAuthSession(authSession);
    const cleanUA = buildCleanChromeUserAgent();

    // Déterminer l'URL de départ : si déjà connecté dans la partition, charger music.youtube.com, sinon page login Google -> YTM
    let initiallyAuthenticated = false;
    try {
        const preCookies = await authSession.cookies.get({});
        initiallyAuthenticated = isAuthenticatedCookies(preCookies);
    } catch (_) {}

    const isEn = lang === 'en';
    const hasParent = Boolean(parentWindow && !parentWindow.isDestroyed());

    const win = new BrowserWindow({
        width: 980,
        height: 740,
        minWidth: 640,
        minHeight: 520,
        parent: hasParent ? parentWindow : undefined,
        modal: false,
        show: true,
        autoHideMenuBar: true,
        backgroundColor: '#0f1115',
        icon: iconPath || undefined,
        title: isEn ? 'Sign in to YouTube Music — SoundStash' : 'Connexion YouTube Music — SoundStash',
        webPreferences: {
            partition: YT_AUTH_PARTITION,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
        }
    });

    _activeLoginWindow = win;

    // Autoriser les popups Google/YouTube dans la même partition sécurisée (ex: OAuth / 2FA)
    win.webContents.setWindowOpenHandler(({ url }) => {
        try {
            const parsed = new URL(url);
            const host = parsed.hostname.toLowerCase();
            if (
                host === 'accounts.google.com' ||
                host.endsWith('.google.com') ||
                host === 'youtube.com' ||
                host.endsWith('.youtube.com')
            ) {
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: {
                        width: 600,
                        height: 700,
                        autoHideMenuBar: true,
                        webPreferences: {
                            partition: YT_AUTH_PARTITION,
                            nodeIntegration: false,
                            contextIsolation: true,
                            sandbox: true
                        }
                    }
                };
            }
        } catch (_) {}
        return { action: 'deny' };
    });

    return new Promise((resolve) => {
        let settled = false;
        let autoCloseTimer = null;
        let pollInterval = null;
        let checkInFlight = false;

        const cleanupTimers = () => {
            if (autoCloseTimer) {
                clearTimeout(autoCloseTimer);
                autoCloseTimer = null;
            }
            if (pollInterval) {
                clearInterval(pollInterval);
                pollInterval = null;
            }
        };

        const finalize = async (cancelledByClose) => {
            if (settled) return;
            settled = true;
            cleanupTimers();
            if (_activeLoginWindow === win) {
                _activeLoginWindow = null;
            }

            try {
                const extracted = await extractYouTubeCookiesFromSession(authSession);
                resolve({
                    ok: true,
                    authenticated: extracted.authenticated,
                    netscapeContent: extracted.authenticated ? extracted.netscapeContent : '',
                    cookieCount: extracted.cookieCount,
                    cancelled: Boolean(cancelledByClose && !extracted.authenticated)
                });
            } catch (err) {
                console.error('[YouTubeAuth] Erreur extraction cookies:', err);
                resolve({
                    ok: false,
                    authenticated: false,
                    netscapeContent: '',
                    cookieCount: 0,
                    cancelled: Boolean(cancelledByClose),
                    reason: err.message || String(err)
                });
            }
        };

        const checkIfSignedInAndAutoClose = async () => {
            if (settled || checkInFlight || autoCloseTimer || win.isDestroyed()) return;
            checkInFlight = true;
            try {
                const currentUrl = win.webContents.getURL() || '';
                if (!isYouTubeAppUrl(currentUrl)) return;

                const cookies = await authSession.cookies.get({});
                if (isAuthenticatedCookies(cookies)) {
                    // Laisser 1,5 s à YouTube Music pour poser ses cookies complémentaires (.youtube.com)
                    autoCloseTimer = setTimeout(() => {
                        if (!settled && !win.isDestroyed()) {
                            win.close();
                        }
                    }, 1500);
                }
            } catch (_) {
                // Ignorer les erreurs transitoires pendant la navigation
            } finally {
                checkInFlight = false;
            }
        };

        win.webContents.on('did-finish-load', () => {
            checkIfSignedInAndAutoClose();
        });
        win.webContents.on('did-navigate', () => {
            checkIfSignedInAndAutoClose();
        });
        win.webContents.on('did-navigate-in-page', () => {
            checkIfSignedInAndAutoClose();
        });

        // Sondage léger en filet de sécurité pour les redirections SPA
        pollInterval = setInterval(() => {
            checkIfSignedInAndAutoClose();
        }, 1500);

        win.on('closed', () => {
            finalize(true);
        });

        const startUrl = initiallyAuthenticated ? YTM_URL : YT_LOGIN_URL;
        win.loadURL(startUrl, { userAgent: cleanUA }).catch((err) => {
            console.warn('[YouTubeAuth] Erreur chargement fenêtre de connexion:', err);
        });
    });
}

/**
 * Rafraîchit discrètement les cookies de session YouTube via une fenêtre cachée sur `persist:youtube_auth`.
 * Garantit le timeout (15 s par défaut) et la destruction de la fenêtre dans `finally`.
 */
async function refreshYouTubeCookies({ electron, timeoutMs = 15000 }) {
    const { BrowserWindow, session } = electron;
    const authSession = session.fromPartition(YT_AUTH_PARTITION);
    configureYouTubeAuthSession(authSession);

    // 1. Vérifier d'abord la présence d'une session dans la partition
    let initialCookies = [];
    try {
        initialCookies = await authSession.cookies.get({});
    } catch (err) {
        return {
            ok: false,
            authenticated: false,
            reason: 'cookie_read_error',
            error: err.message || String(err),
            netscapeContent: '',
            cookieCount: 0
        };
    }

    if (!isAuthenticatedCookies(initialCookies)) {
        return {
            ok: false,
            authenticated: false,
            reason: 'not_logged_in',
            netscapeContent: '',
            cookieCount: 0
        };
    }

    const cleanUA = buildCleanChromeUserAgent();
    let hiddenWin = null;
    let safetyTimer = null;
    let settleDelayTimer = null;

    try {
        hiddenWin = new BrowserWindow({
            width: 1024,
            height: 700,
            show: false,
            webPreferences: {
                partition: YT_AUTH_PARTITION,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true
            }
        });

        try {
            hiddenWin.webContents.setAudioMuted(true);
        } catch (_) {}

        let redirectedToSignIn = false;

        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                if (safetyTimer) {
                    clearTimeout(safetyTimer);
                    safetyTimer = null;
                }
                if (settleDelayTimer) {
                    clearTimeout(settleDelayTimer);
                    settleDelayTimer = null;
                }
                resolve();
            };

            safetyTimer = setTimeout(finish, timeoutMs);

            hiddenWin.webContents.on('did-navigate', (_e, url) => {
                if (isGoogleSignInUrl(url)) {
                    redirectedToSignIn = true;
                    finish();
                }
            });

            hiddenWin.webContents.on('did-finish-load', () => {
                const currentUrl = hiddenWin && !hiddenWin.isDestroyed() ? hiddenWin.webContents.getURL() : '';
                if (isGoogleSignInUrl(currentUrl)) {
                    redirectedToSignIn = true;
                    finish();
                    return;
                }
                // Attendre 1,5 s pour laisser YouTube Music rafraîchir ses jetons rotatifs
                settleDelayTimer = setTimeout(finish, 1500);
            });

            hiddenWin.webContents.on('did-fail-load', () => {
                finish();
            });

            hiddenWin.loadURL(YTM_URL, { userAgent: cleanUA }).catch(() => {
                finish();
            });
        });

        if (redirectedToSignIn) {
            return {
                ok: false,
                authenticated: false,
                reason: 'not_logged_in',
                netscapeContent: '',
                cookieCount: 0
            };
        }

        const extracted = await extractYouTubeCookiesFromSession(authSession);
        if (!extracted.authenticated) {
            return {
                ok: false,
                authenticated: false,
                reason: 'not_logged_in',
                netscapeContent: '',
                cookieCount: 0
            };
        }

        return {
            ok: true,
            authenticated: true,
            netscapeContent: extracted.netscapeContent,
            cookieCount: extracted.cookieCount
        };
    } catch (err) {
        console.error('[YouTubeAuth] Erreur rafraîchissement cookies:', err);
        return {
            ok: false,
            authenticated: false,
            reason: 'refresh_error',
            error: err.message || String(err),
            netscapeContent: '',
            cookieCount: 0
        };
    } finally {
        if (safetyTimer) clearTimeout(safetyTimer);
        if (settleDelayTimer) clearTimeout(settleDelayTimer);
        if (hiddenWin && !hiddenWin.isDestroyed()) {
            try {
                hiddenWin.destroy();
            } catch (_) {}
        }
    }
}

/**
 * Vide intégralement la partition isolée `persist:youtube_auth` (cookies + storage + cache).
 */
async function clearYouTubeSession({ electron }) {
    const { session } = electron;

    if (_activeLoginWindow && !_activeLoginWindow.isDestroyed()) {
        try {
            _activeLoginWindow.close();
        } catch (_) {}
        _activeLoginWindow = null;
    }

    const authSession = session.fromPartition(YT_AUTH_PARTITION);
    try {
        await authSession.clearStorageData();
    } catch (e) {
        console.warn('[YouTubeAuth] clearStorageData warning:', e);
    }
    try {
        await authSession.clearCache();
    } catch (e) {
        console.warn('[YouTubeAuth] clearCache warning:', e);
    }

    // Nettoyage explicite de tout cookie résiduel
    try {
        const remaining = await authSession.cookies.get({});
        for (const c of remaining) {
            const proto = c.secure ? 'https://' : 'http://';
            const host = String(c.domain || '').replace(/^\.+/, '');
            const cookiePath = c.path || '/';
            if (host && c.name) {
                await authSession.cookies.remove(`${proto}${host}${cookiePath}`, c.name).catch(() => {});
            }
        }
    } catch (e) {
        console.warn('[YouTubeAuth] cookie cleanup warning:', e);
    }

    return { ok: true };
}

module.exports = {
    YT_AUTH_PARTITION,
    ALLOWED_COOKIE_DOMAINS,
    buildCleanChromeUserAgent,
    buildCleanSecChUa,
    isAllowedYouTubeDomain,
    isAuthenticatedCookies,
    formatNetscapeCookies,
    configureYouTubeAuthSession,
    openYouTubeLogin,
    refreshYouTubeCookies,
    clearYouTubeSession
};
