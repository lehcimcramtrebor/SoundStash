/**
 * SoundStash — Authentification YouTube via navigateur Chromium système + CDP local
 *
 * - Lance le vrai navigateur Chromium installé sur le PC (Chrome, Edge ou Brave)
 *   dans un profil isolé (`<userData>/youtube-auth-profile`) sans AUCUN drapeau d'automatisation
 *   (`navigator.webdriver` absent, zéro blocage Google « navigateur non sécurisé »).
 * - Client CDP minimal 100 % natif Node.js (zéro dépendance npm) : `globalThis.WebSocket`
 *   ou fallback WebSocket RFC 6455 sur `net`/`crypto`.
 * - Export strict au format Netscape 7 colonnes compatible `http.cookiejar.MozillaCookieJar` et `yt-dlp`.
 * - Contrat IPC strictement préservé : `openYouTubeLogin`, `refreshYouTubeCookies`, `clearYouTubeSession`.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const YT_AUTH_PARTITION = 'persist:youtube_auth';
const YT_AUTH_PROFILE_DIRNAME = 'youtube-auth-profile';
const YTM_URL = 'https://music.youtube.com';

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

let _isAuthBusy = false;
let _activeBrowserProc = null;
let _activeCdpClient = null;

/**
 * Construit la liste ordonnée des emplacements standards Chromium sur le système.
 */
function getCandidateBrowserPaths(env = process.env, platform = process.platform) {
    const candidates = [];
    const seen = new Set();

    const push = (name, filePath) => {
        if (!filePath || typeof filePath !== 'string') return;
        const trimmed = filePath.trim();
        if (!trimmed) return;
        const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ name, path: trimmed });
    };

    if (env && env.SOUNDSTASH_BROWSER_PATH) {
        push(path.basename(env.SOUNDSTASH_BROWSER_PATH), env.SOUNDSTASH_BROWSER_PATH);
    }

    if (platform === 'win32') {
        const roots = [
            env && env.PROGRAMFILES,
            env && env['PROGRAMFILES(X86)'],
            env && env.LOCALAPPDATA
        ].filter(Boolean);

        // Ordre prioritaire : Google Chrome -> Microsoft Edge -> Brave
        const rels = [
            ['Google Chrome', path.join('Google', 'Chrome', 'Application', 'chrome.exe')],
            ['Microsoft Edge', path.join('Microsoft', 'Edge', 'Application', 'msedge.exe')],
            ['Brave', path.join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')]
        ];

        for (const [name, rel] of rels) {
            for (const root of roots) {
                push(name, path.join(root, rel));
            }
        }
    } else if (platform === 'darwin') {
        push('Google Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
        push('Microsoft Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
        push('Brave', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
    } else {
        push('Google Chrome', '/usr/bin/google-chrome');
        push('Google Chrome', '/usr/bin/google-chrome-stable');
        push('Microsoft Edge', '/usr/bin/microsoft-edge');
        push('Brave', '/usr/bin/brave-browser');
        push('Chromium', '/usr/bin/chromium');
        push('Chromium', '/usr/bin/chromium-browser');
    }

    return candidates;
}

/**
 * Détecte le vrai navigateur Chromium installé sur le PC (Chrome, Edge ou Brave),
 * avec surcharge optionnelle via `SOUNDSTASH_BROWSER_PATH`.
 * Retourne `{ name, path }` ou `null` si aucun navigateur supporté n'est trouvé.
 */
function findSystemChromiumBinary(opts = {}) {
    const env = opts.env || process.env;
    const platform = opts.platform || process.platform;
    const existsFn = opts.existsFn || ((p) => {
        try {
            return fs.existsSync(p) && fs.statSync(p).isFile();
        } catch {
            return false;
        }
    });

    const candidates = getCandidateBrowserPaths(env, platform);
    for (const c of candidates) {
        if (existsFn(c.path)) {
            return c;
        }
    }
    return null;
}

/**
 * Résout le chemin du profil isolé dédié (`<userData>/youtube-auth-profile`).
 * Ne touche jamais au profil navigateur principal de l'utilisateur.
 */
function getAuthProfileDir(electron, userDataPath) {
    let baseDir = userDataPath;
    if (!baseDir && electron && electron.app && typeof electron.app.getPath === 'function') {
        baseDir = electron.app.getPath('userData');
    }
    if (!baseDir) {
        throw new Error('Impossible de résoudre le dossier userData pour le profil YouTube isolé');
    }
    return path.join(baseDir, YT_AUTH_PROFILE_DIRNAME);
}

/**
 * Vérifie si le dossier de profil isolé a déjà été initialisé par une connexion précédente.
 */
function hasInitializedAuthProfile(profileDir) {
    if (!profileDir || !fs.existsSync(profileDir)) return false;
    try {
        const localState = path.join(profileDir, 'Local State');
        const defaultDir = path.join(profileDir, 'Default');
        return fs.existsSync(localState) || fs.existsSync(defaultDir);
    } catch {
        return false;
    }
}

/**
 * Alloue un port TCP libre sur `127.0.0.1`.
 */
function allocateFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            const port = addr && typeof addr === 'object' ? addr.port : 0;
            server.close((err) => {
                if (err) reject(err);
                else resolve(port);
            });
        });
    });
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
 * Détermine si un ensemble de cookies contient une session Google / YouTube authentifiée.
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
 * Convertit le tableau de cookies retourné par CDP (`Storage.getCookies` / `Network.getAllCookies`)
 * vers le format attendu par `formatNetscapeCookies()`.
 */
function mapCdpCookiesToElectronFormat(cdpCookies) {
    if (!Array.isArray(cdpCookies)) return [];
    return cdpCookies.map((c) => {
        const domain = String((c && c.domain) || '');
        const isSession = Boolean(
            !c ||
            c.session === true ||
            typeof c.expires !== 'number' ||
            !Number.isFinite(c.expires) ||
            c.expires <= 0
        );
        return {
            name: c && c.name,
            value: c && c.value,
            domain,
            hostOnly: !domain.startsWith('.'),
            path: (c && c.path) || '/',
            secure: Boolean(c && c.secure),
            httpOnly: Boolean(c && c.httpOnly),
            session: isSession,
            expirationDate: isSession ? undefined : c.expires
        };
    });
}

/**
 * Formate une liste de cookies au format Netscape HTTP Cookie File (7 colonnes séparées par \t).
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
 * Requête HTTP GET JSON locale (127.0.0.1 CDP).
 */
function httpGetJson(url, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode} sur ${url}`));
                return;
            }
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                try {
                    const text = Buffer.concat(chunks).toString('utf8');
                    resolve(JSON.parse(text));
                } catch (err) {
                    reject(err);
                }
            });
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Timeout HTTP sur ${url}`));
        });
    });
}

function delay(ms, abortPromise = null) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        if (abortPromise && typeof abortPromise.then === 'function') {
            abortPromise.then(finish, finish);
        }
    });
}

/**
 * Écriture atomique d'un fichier de cookies/headers sur disque (.tmp + fsync + rename),
 * avec court retry Windows et nettoyage garanti du temporaire en cas d'échec.
 */
function writeFileAtomicSync(filePath, content) {
    const absPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
    let fd = null;
    try {
        fd = fs.openSync(tmpPath, 'w', 0o600);
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;

        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                fs.renameSync(tmpPath, absPath);
                return absPath;
            } catch (err) {
                const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
                if (!retryable || attempt === 4) throw err;
                const until = Date.now() + 50 * (attempt + 1);
                while (Date.now() < until) { /* attente courte synchrone Windows */ }
            }
        }
    } catch (err) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (_) {}
        }
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch (_) {}
        throw err;
    }
}

/**
 * Attend que l'endpoint `/json/version` du navigateur CDP soit prêt et renvoie `webSocketDebuggerUrl`.
 */
async function waitForCdpVersion(port, timeoutMs = 12000, isAbortedFn = null) {
    const deadline = Date.now() + timeoutMs;
    const url = `http://127.0.0.1:${port}/json/version`;
    let lastErr = null;

    while (Date.now() < deadline) {
        if (typeof isAbortedFn === 'function' && isAbortedFn()) {
            throw new Error('browser_exited');
        }
        try {
            const info = await httpGetJson(url, Math.min(1500, Math.max(300, deadline - Date.now())));
            if (info && typeof info.webSocketDebuggerUrl === 'string' && info.webSocketDebuggerUrl) {
                return info;
            }
        } catch (err) {
            lastErr = err;
        }
        await delay(200);
    }
    throw lastErr || new Error('Timeout démarrage CDP (/json/version)');
}

/**
 * Liste les cibles actives (onglets) via `/json/list`.
 */
async function fetchCdpTargets(port, timeoutMs = 2000) {
    try {
        const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`, timeoutMs);
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

/**
 * Encode une trame WebSocket RFC 6455 client -> serveur (obligatoirement masquée).
 */
function encodeWsClientFrame(opcode, payloadBuf) {
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
    const len = payload.length;
    const maskKey = crypto.randomBytes(4);

    let headerLen = 2;
    if (len >= 126 && len <= 65535) headerLen = 4;
    else if (len > 65535) headerLen = 10;

    const frame = Buffer.allocUnsafe(headerLen + 4 + len);
    frame[0] = 0x80 | (opcode & 0x0f); // FIN=1

    let offset = 2;
    if (len < 126) {
        frame[1] = 0x80 | len;
    } else if (len <= 65535) {
        frame[1] = 0x80 | 126;
        frame.writeUInt16BE(len, 2);
        offset = 4;
    } else {
        frame[1] = 0x80 | 127;
        frame.writeBigUInt64BE(BigInt(len), 2);
        offset = 10;
    }

    maskKey.copy(frame, offset);
    offset += 4;

    for (let i = 0; i < len; i++) {
        frame[offset + i] = payload[i] ^ maskKey[i & 3];
    }
    return frame;
}

/**
 * Client WebSocket RFC 6455 minimal 100 % natif Node.js (`net` + `crypto`) :
 * - Handshake HTTP Upgrade + validation `Sec-WebSocket-Accept`.
 * - Décodage des trames texte, fragmentation (continuation 0x0), longueurs 7/16/64 bits.
 * - Gestion automatique des trames `ping` (0x9 -> `pong` 0xA) et `close` (0x8).
 */
class MinimalWebSocketClient {
    constructor() {
        this._socket = null;
        this._buffer = Buffer.alloc(0);
        this._handshakeDone = false;
        this._closed = false;
        this._fragOpcode = 0;
        this._fragChunks = [];
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
    }

    connect(wsUrl, timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            let parsed;
            try {
                parsed = new URL(wsUrl);
            } catch (err) {
                reject(err);
                return;
            }

            const host = parsed.hostname || '127.0.0.1';
            const port = parsed.port ? parseInt(parsed.port, 10) : 80;
            const resource = (parsed.pathname || '/') + (parsed.search || '');
            const wsKey = crypto.randomBytes(16).toString('base64');
            const expectedAccept = crypto
                .createHash('sha1')
                .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
                .digest('base64');

            let settled = false;
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    this.close();
                    reject(new Error(`Timeout connexion WebSocket CDP (${wsUrl})`));
                }
            }, timeoutMs);

            const sock = net.createConnection({ host, port }, () => {
                const reqLines = [
                    `GET ${resource} HTTP/1.1`,
                    `Host: ${host}:${port}`,
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    `Sec-WebSocket-Key: ${wsKey}`,
                    'Sec-WebSocket-Version: 13',
                    '',
                    ''
                ];
                sock.write(reqLines.join('\r\n'));
            });
            this._socket = sock;

            sock.on('data', (chunk) => {
                this._buffer = Buffer.concat([this._buffer, chunk]);

                if (!this._handshakeDone) {
                    const sepIdx = this._buffer.indexOf('\r\n\r\n');
                    if (sepIdx === -1) return;

                    const headerStr = this._buffer.slice(0, sepIdx).toString('utf8');
                    this._buffer = this._buffer.slice(sepIdx + 4);

                    const statusLine = headerStr.split('\r\n')[0] || '';
                    const acceptMatch = headerStr.match(/sec-websocket-accept:\s*([^\r\n]+)/i);
                    const actualAccept = acceptMatch ? acceptMatch[1].trim() : '';

                    if (!statusLine.includes('101') || actualAccept !== expectedAccept) {
                        if (!settled) {
                            settled = true;
                            clearTimeout(timer);
                            this.close();
                            reject(new Error(`Échec handshake WebSocket CDP (${statusLine})`));
                        }
                        return;
                    }

                    this._handshakeDone = true;
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve();
                    }
                }

                this._drainFrames();
            });

            sock.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                } else if (typeof this.onerror === 'function') {
                    this.onerror(err);
                }
            });

            sock.on('close', () => {
                this._closed = true;
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error('Socket WebSocket CDP fermé avant handshake'));
                }
                if (typeof this.onclose === 'function') {
                    this.onclose();
                }
            });
        });
    }

    _drainFrames() {
        while (this._buffer.length >= 2) {
            const b0 = this._buffer[0];
            const b1 = this._buffer[1];
            const fin = Boolean(b0 & 0x80);
            const opcode = b0 & 0x0f;
            const masked = Boolean(b1 & 0x80);
            let payloadLen = b1 & 0x7f;
            let offset = 2;

            if (payloadLen === 126) {
                if (this._buffer.length < 4) return;
                payloadLen = this._buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this._buffer.length < 10) return;
                const bigLen = this._buffer.readBigUInt64BE(2);
                payloadLen = Number(bigLen);
                offset = 10;
            }

            const maskLen = masked ? 4 : 0;
            if (this._buffer.length < offset + maskLen + payloadLen) {
                return;
            }

            let maskKey = null;
            if (masked) {
                maskKey = this._buffer.slice(offset, offset + 4);
                offset += 4;
            }

            const payload = Buffer.from(this._buffer.slice(offset, offset + payloadLen));
            this._buffer = this._buffer.slice(offset + payloadLen);

            if (maskKey) {
                for (let i = 0; i < payload.length; i++) {
                    payload[i] ^= maskKey[i & 3];
                }
            }

            // Trames de contrôle (peuvent arriver au milieu d'un message fragmenté)
            if (opcode === 0x09) {
                // Ping -> Pong immédiat
                this._sendRawFrame(0x0a, payload);
                continue;
            }
            if (opcode === 0x0a) {
                // Pong -> ignorer
                continue;
            }
            if (opcode === 0x08) {
                // Close -> répondre Close et fermer
                this._sendRawFrame(0x08, Buffer.alloc(0));
                this.close();
                return;
            }

            // Trames de données (texte / binaire / continuation)
            if (opcode === 0x01 || opcode === 0x02) {
                if (fin) {
                    this._emitMessage(opcode, payload);
                } else {
                    this._fragOpcode = opcode;
                    this._fragChunks = [payload];
                }
            } else if (opcode === 0x00 && this._fragOpcode) {
                this._fragChunks.push(payload);
                if (fin) {
                    const combined = Buffer.concat(this._fragChunks);
                    const finalOpcode = this._fragOpcode;
                    this._fragOpcode = 0;
                    this._fragChunks = [];
                    this._emitMessage(finalOpcode, combined);
                }
            }
        }
    }

    _emitMessage(opcode, payload) {
        if (opcode === 0x01 && typeof this.onmessage === 'function') {
            this.onmessage(payload.toString('utf8'));
        }
    }

    _sendRawFrame(opcode, payloadBuf) {
        if (this._closed || !this._socket || this._socket.destroyed) return;
        try {
            this._socket.write(encodeWsClientFrame(opcode, payloadBuf));
        } catch (_) {}
    }

    sendText(text) {
        if (this._closed || !this._socket || this._socket.destroyed) {
            throw new Error('WebSocket CDP fermé');
        }
        this._socket.write(encodeWsClientFrame(0x01, Buffer.from(String(text), 'utf8')));
    }

    close() {
        if (this._closed) return;
        this._closed = true;
        const sock = this._socket;
        this._socket = null;
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
        if (sock && !sock.destroyed) {
            try {
                sock.removeAllListeners();
            } catch (_) {}
            try {
                sock.write(encodeWsClientFrame(0x08, Buffer.alloc(0)));
            } catch (_) {}
            try {
                sock.end();
                sock.destroy();
            } catch (_) {}
        }
    }
}

/**
 * Client CDP JSON-RPC minimal (utilise `globalThis.WebSocket` si présent, sinon `MinimalWebSocketClient`).
 */
class CdpClient {
    constructor(opts = {}) {
        this._forceMinimalWs = Boolean(opts.forceMinimalWs);
        this._ws = null;
        this._isNativeWs = false;
        this._nextId = 1;
        this._pending = new Map();
        this._closed = false;
    }

    async connect(wsUrl, timeoutMs = 5000) {
        const useNative = !this._forceMinimalWs && typeof globalThis.WebSocket === 'function';

        if (useNative) {
            this._isNativeWs = true;
            await new Promise((resolve, reject) => {
                let settled = false;
                const timer = setTimeout(() => {
                    if (!settled) {
                        settled = true;
                        try { ws.close(); } catch (_) {}
                        reject(new Error(`Timeout connexion WebSocket CDP (${wsUrl})`));
                    }
                }, timeoutMs);

                const ws = new globalThis.WebSocket(wsUrl);
                this._ws = ws;

                ws.onopen = () => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve();
                    }
                };
                ws.onerror = (evt) => {
                    const err = new Error((evt && evt.message) || 'Erreur WebSocket CDP');
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        reject(err);
                    }
                };
                ws.onclose = () => {
                    this._handleDisconnect();
                };
                ws.onmessage = (evt) => {
                    const raw = evt && evt.data != null ? String(evt.data) : '';
                    this._handleMessage(raw);
                };
            });
            return;
        }

        this._isNativeWs = false;
        const ws = new MinimalWebSocketClient();
        this._ws = ws;
        ws.onmessage = (raw) => this._handleMessage(raw);
        ws.onclose = () => this._handleDisconnect();
        await ws.connect(wsUrl, timeoutMs);
    }

    _handleMessage(rawText) {
        let msg;
        try {
            msg = JSON.parse(rawText);
        } catch {
            return;
        }
        if (msg && typeof msg.id === 'number' && this._pending.has(msg.id)) {
            const entry = this._pending.get(msg.id);
            this._pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
                entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
                entry.resolve(msg.result || {});
            }
        }
    }

    _handleDisconnect() {
        this._closed = true;
        for (const [, entry] of this._pending.entries()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('Connexion WebSocket CDP fermée'));
        }
        this._pending.clear();
    }

    send(method, params = {}, timeoutMs = 6000) {
        if (this._closed || !this._ws) {
            return Promise.reject(new Error('Client CDP non connecté'));
        }
        const id = this._nextId++;
        const payload = JSON.stringify({ id, method, params });

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this._pending.has(id)) {
                    this._pending.delete(id);
                    reject(new Error(`Timeout commande CDP ${method}`));
                }
            }, timeoutMs);

            this._pending.set(id, { resolve, reject, timer });

            try {
                if (this._isNativeWs) {
                    this._ws.send(payload);
                } else {
                    this._ws.sendText(payload);
                }
            } catch (err) {
                this._pending.delete(id);
                clearTimeout(timer);
                reject(err);
            }
        });
    }

    close() {
        this._handleDisconnect();
        if (this._ws) {
            try {
                if (this._isNativeWs) {
                    this._ws.onopen = null;
                    this._ws.onerror = null;
                    this._ws.onclose = null;
                    this._ws.onmessage = null;
                }
                this._ws.close();
            } catch (_) {}
            this._ws = null;
        }
    }
}

/**
 * Lit les cookies déchiffrés en mémoire via CDP (`Storage.getCookies`, avec repli `Network.getAllCookies` sur cible page).
 */
async function readCookiesViaCdp(browserCdp, port) {
    try {
        const res = await browserCdp.send('Storage.getCookies', {}, 5000);
        if (res && Array.isArray(res.cookies)) {
            return res.cookies;
        }
    } catch (_) {
        // Repli ci-dessous via une cible page
    }

    const targets = await fetchCdpTargets(port, 2000);
    const pageTarget = targets.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) return [];

    const pageCdp = new CdpClient();
    try {
        await pageCdp.connect(pageTarget.webSocketDebuggerUrl, 4000);
        const res = await pageCdp.send('Network.getAllCookies', {}, 5000);
        return (res && Array.isArray(res.cookies)) ? res.cookies : [];
    } catch {
        return [];
    } finally {
        pageCdp.close();
    }
}

/**
 * Vérifie si une URL correspond à YouTube Music (hors pages de connexion Google).
 */
function isYouTubeMusicUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.hostname.toLowerCase() === 'music.youtube.com';
    } catch {
        return false;
    }
}

/**
 * Vérifie si une URL correspond à une page de connexion Google.
 */
function isGoogleSignInUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        if (host !== 'accounts.google.com') return false;
        const p = parsed.pathname.toLowerCase();
        return p.includes('signin') || p.includes('servicelogin') || p.includes('accountchooser') || p.includes('v3/');
    } catch {
        return false;
    }
}

/**
 * Ferme proprement le processus navigateur (Browser.close CDP d'abord pour flusher le profil sur disque,
 * puis kill en filet de sécurité si le processus ne s'arrête pas dans les délais).
 */
async function closeBrowserProcess(proc, cdp) {
    if (cdp) {
        try {
            await cdp.send('Browser.close', {}, 2000);
        } catch (_) {}
        try {
            cdp.close();
        } catch (_) {}
    }

    if (!proc || proc.exitCode !== null || proc.killed) return;

    await new Promise((resolve) => {
        let finished = false;
        let killDoneTimer = null;
        const done = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (killDoneTimer) clearTimeout(killDoneTimer);
            try {
                proc.removeListener('exit', done);
                proc.removeListener('close', done);
            } catch (_) {}
            resolve();
        };
        const timer = setTimeout(() => {
            if (proc.exitCode === null && !proc.killed) {
                try {
                    proc.kill();
                } catch (_) {}
            }
            killDoneTimer = setTimeout(done, 400);
        }, 2500);

        proc.once('exit', done);
        proc.once('close', done);
    });
}

/**
 * Lance le vrai navigateur Chromium système dans le profil isolé pour la connexion YouTube Music,
 * sonde les cibles et cookies via CDP local, puis ferme proprement dès authentification.
 */
async function openYouTubeLogin({ electron, userDataPath, timeoutMs = 600000 } = {}) {
    if (_isAuthBusy) {
        return {
            ok: false,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: false,
            reason: 'already_open'
        };
    }

    const browser = findSystemChromiumBinary();
    if (!browser) {
        return {
            ok: false,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: false,
            reason: 'no_supported_browser'
        };
    }

    let profileDir;
    try {
        profileDir = getAuthProfileDir(electron, userDataPath);
        fs.mkdirSync(profileDir, { recursive: true });
    } catch (err) {
        return {
            ok: false,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: false,
            reason: err.message || 'profile_dir_error'
        };
    }

    _isAuthBusy = true;
    let proc = null;
    let cdp = null;
    let onProcEnd = null;

    try {
        const safeTimeoutMs = Math.max(15000, Math.min(1800000, Number(timeoutMs) || 600000));
        const loginDeadline = Date.now() + safeTimeoutMs;
        const port = await allocateFreePort();
        const args = [
            `--user-data-dir=${profileDir}`,
            `--remote-debugging-port=${port}`,
            '--remote-allow-origins=*',
            '--no-first-run',
            '--no-default-browser-check',
            '--new-window',
            YTM_URL
        ];

        let procExited = false;
        proc = spawn(browser.path, args, {
            detached: false,
            windowsHide: false,
            stdio: 'ignore'
        });
        _activeBrowserProc = proc;

        const exitPromise = new Promise((resolve) => {
            onProcEnd = () => {
                procExited = true;
                resolve();
            };
            proc.once('exit', onProcEnd);
            proc.once('close', onProcEnd);
            proc.once('error', onProcEnd);
        });

        const versionInfo = await waitForCdpVersion(port, 15000, () => procExited);
        cdp = new CdpClient();
        _activeCdpClient = cdp;
        await cdp.connect(versionInfo.webSocketDebuggerUrl, 6000);

        let lastAuthSnapshot = null;

        // Boucle de sondage CDP (1,5 s) tant que le navigateur est ouvert et dans la limite de timeout
        while (!procExited && Date.now() < loginDeadline) {
            try {
                const rawCookies = await readCookiesViaCdp(cdp, port);
                const mapped = mapCdpCookiesToElectronFormat(rawCookies);
                const formatted = formatNetscapeCookies(mapped);

                if (formatted.authenticated) {
                    lastAuthSnapshot = formatted;
                }

                const targets = await fetchCdpTargets(port, 1500);
                const pageUrls = targets
                    .filter((t) => t && t.type === 'page' && typeof t.url === 'string')
                    .map((t) => t.url);

                const onYtm = pageUrls.some((u) => isYouTubeMusicUrl(u));
                const onGoogleAccounts = pageUrls.some((u) => {
                    try {
                        return new URL(u).hostname.toLowerCase() === 'accounts.google.com';
                    } catch {
                        return false;
                    }
                });

                if (formatted.authenticated && onYtm && !onGoogleAccounts) {
                    // Laisser 1,5 s à YouTube Music pour poser tous ses cookies complémentaires
                    await delay(1500, exitPromise);
                    let finalExtracted = formatted;
                    if (!procExited) {
                        try {
                            const freshRaw = await readCookiesViaCdp(cdp, port);
                            const freshFmt = formatNetscapeCookies(mapCdpCookiesToElectronFormat(freshRaw));
                            if (freshFmt.authenticated) {
                                finalExtracted = freshFmt;
                            }
                        } catch (_) {}
                    }

                    await closeBrowserProcess(proc, cdp);
                    cdp = null;
                    proc = null;

                    return {
                        ok: true,
                        authenticated: true,
                        netscapeContent: finalExtracted.netscapeContent,
                        cookieCount: finalExtracted.cookieCount,
                        cancelled: false
                    };
                }
            } catch (_) {
                // Peut survenir si l'utilisateur vient de fermer le navigateur
                if (procExited) break;
            }

            await delay(1500, exitPromise);
        }

        // L'utilisateur a fermé la fenêtre manuellement ou timeout global atteint
        if (lastAuthSnapshot && lastAuthSnapshot.authenticated) {
            return {
                ok: true,
                authenticated: true,
                netscapeContent: lastAuthSnapshot.netscapeContent,
                cookieCount: lastAuthSnapshot.cookieCount,
                cancelled: false
            };
        }

        if (!procExited && Date.now() >= loginDeadline) {
            return {
                ok: false,
                authenticated: false,
                netscapeContent: '',
                cookieCount: 0,
                cancelled: false,
                reason: 'login_timeout'
            };
        }

        return {
            ok: true,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: true
        };
    } catch (err) {
        if (err && err.message === 'browser_exited') {
            return {
                ok: true,
                authenticated: false,
                netscapeContent: '',
                cookieCount: 0,
                cancelled: true
            };
        }
        console.error('[YouTubeAuth] Erreur openYouTubeLogin:', err);
        return {
            ok: false,
            authenticated: false,
            netscapeContent: '',
            cookieCount: 0,
            cancelled: false,
            reason: (err && err.message) || String(err)
        };
    } finally {
        if (proc && onProcEnd) {
            try {
                proc.removeListener('exit', onProcEnd);
                proc.removeListener('close', onProcEnd);
                proc.removeListener('error', onProcEnd);
            } catch (_) {}
        }
        await closeBrowserProcess(proc, cdp);
        _activeCdpClient = null;
        _activeBrowserProc = null;
        _isAuthBusy = false;
    }
}

/**
 * Rafraîchit discrètement les cookies YouTube en relançant le navigateur système en `--headless=new`
 * sur le même profil isolé (`<userData>/youtube-auth-profile`), avec timeout et fermeture garantis.
 */
async function refreshYouTubeCookies({ electron, userDataPath, timeoutMs = 15000 } = {}) {
    if (_isAuthBusy) {
        return {
            ok: false,
            authenticated: false,
            reason: 'already_open',
            netscapeContent: '',
            cookieCount: 0
        };
    }

    let profileDir;
    try {
        profileDir = getAuthProfileDir(electron, userDataPath);
    } catch (err) {
        return {
            ok: false,
            authenticated: false,
            reason: 'not_logged_in',
            netscapeContent: '',
            cookieCount: 0
        };
    }

    if (!hasInitializedAuthProfile(profileDir)) {
        return {
            ok: false,
            authenticated: false,
            reason: 'not_logged_in',
            netscapeContent: '',
            cookieCount: 0
        };
    }

    const browser = findSystemChromiumBinary();
    if (!browser) {
        return {
            ok: false,
            authenticated: false,
            reason: 'no_supported_browser',
            netscapeContent: '',
            cookieCount: 0
        };
    }

    _isAuthBusy = true;
    let proc = null;
    let cdp = null;
    let onRefreshProcEnd = null;

    try {
        const safeTimeoutMs = Math.max(1000, Math.min(60000, Number(timeoutMs) || 15000));
        const deadline = Date.now() + safeTimeoutMs;
        const port = await allocateFreePort();
        const args = [
            '--headless=new',
            `--user-data-dir=${profileDir}`,
            `--remote-debugging-port=${port}`,
            '--remote-allow-origins=*',
            '--no-first-run',
            '--no-default-browser-check',
            '--mute-audio',
            YTM_URL
        ];

        let procExited = false;
        proc = spawn(browser.path, args, {
            detached: false,
            windowsHide: true,
            stdio: 'ignore'
        });
        _activeBrowserProc = proc;
        const exitPromise = new Promise((resolve) => {
            onRefreshProcEnd = () => {
                procExited = true;
                resolve();
            };
            proc.once('exit', onRefreshProcEnd);
            proc.once('close', onRefreshProcEnd);
            proc.once('error', onRefreshProcEnd);
        });

        const cdpWaitMs = Math.max(1500, Math.min(10000, deadline - Date.now()));
        const versionInfo = await waitForCdpVersion(port, cdpWaitMs, () => procExited);

        cdp = new CdpClient();
        _activeCdpClient = cdp;
        await cdp.connect(versionInfo.webSocketDebuggerUrl, Math.min(4000, Math.max(1000, deadline - Date.now())));

        let redirectedToSignIn = false;
        let landedOnYtm = false;

        while (Date.now() < deadline - 1500 && !procExited) {
            const targets = await fetchCdpTargets(port, 1200);
            const pageUrls = targets
                .filter((t) => t && t.type === 'page' && typeof t.url === 'string')
                .map((t) => t.url);

            if (pageUrls.some((u) => isGoogleSignInUrl(u))) {
                redirectedToSignIn = true;
                break;
            }
            if (pageUrls.some((u) => isYouTubeMusicUrl(u))) {
                landedOnYtm = true;
                break;
            }
            await delay(300, exitPromise);
        }

        if (redirectedToSignIn) {
            return {
                ok: false,
                authenticated: false,
                reason: 'not_logged_in',
                netscapeContent: '',
                cookieCount: 0
            };
        }

        if (landedOnYtm && !procExited) {
            const settleMs = Math.min(1800, Math.max(300, deadline - Date.now() - 800));
            if (settleMs > 0) await delay(settleMs, exitPromise);
        }

        const rawCookies = await readCookiesViaCdp(cdp, port);
        const formatted = formatNetscapeCookies(mapCdpCookiesToElectronFormat(rawCookies));

        if (!formatted.authenticated) {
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
            netscapeContent: formatted.netscapeContent,
            cookieCount: formatted.cookieCount
        };
    } catch (err) {
        console.error('[YouTubeAuth] Erreur refreshYouTubeCookies:', err);
        return {
            ok: false,
            authenticated: false,
            reason: 'refresh_error',
            error: (err && err.message) || String(err),
            netscapeContent: '',
            cookieCount: 0
        };
    } finally {
        if (proc && onRefreshProcEnd) {
            try {
                proc.removeListener('exit', onRefreshProcEnd);
                proc.removeListener('close', onRefreshProcEnd);
                proc.removeListener('error', onRefreshProcEnd);
            } catch (_) {}
        }
        await closeBrowserProcess(proc, cdp);
        _activeCdpClient = null;
        _activeBrowserProc = null;
        _isAuthBusy = false;
    }
}

/**
 * Supprime intégralement le profil navigateur isolé (`<userData>/youtube-auth-profile`)
 * ainsi que l'éventuelle ancienne partition Electron `persist:youtube_auth`.
 */
async function clearYouTubeSession({ electron, userDataPath } = {}) {
    if (_activeBrowserProc || _activeCdpClient) {
        await closeBrowserProcess(_activeBrowserProc, _activeCdpClient);
        _activeCdpClient = null;
        _activeBrowserProc = null;
        _isAuthBusy = false;
    }

    try {
        const profileDir = getAuthProfileDir(electron, userDataPath);
        if (fs.existsSync(profileDir)) {
            fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
        }
    } catch (err) {
        console.warn('[YouTubeAuth] Nettoyage profil isolé warning:', err);
    }

    // Nettoyage hérité si l'ancienne partition Electron avait été utilisée
    if (electron && electron.session && typeof electron.session.fromPartition === 'function') {
        try {
            const legacySession = electron.session.fromPartition(YT_AUTH_PARTITION);
            await legacySession.clearStorageData();
            await legacySession.clearCache();
        } catch (_) {}
    }

    return { ok: true };
}

module.exports = {
    YT_AUTH_PARTITION,
    YT_AUTH_PROFILE_DIRNAME,
    ALLOWED_COOKIE_DOMAINS,
    getCandidateBrowserPaths,
    findSystemChromiumBinary,
    getAuthProfileDir,
    hasInitializedAuthProfile,
    allocateFreePort,
    isAllowedYouTubeDomain,
    isAuthenticatedCookies,
    mapCdpCookiesToElectronFormat,
    formatNetscapeCookies,
    encodeWsClientFrame,
    writeFileAtomicSync,
    MinimalWebSocketClient,
    CdpClient,
    openYouTubeLogin,
    refreshYouTubeCookies,
    clearYouTubeSession
};
