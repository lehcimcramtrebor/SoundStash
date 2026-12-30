'use strict';

/**
 * SoundStash Promo Studio - Serveur HTTP local (Preview & Rendu)
 * - Sert promo_studio/ avec support HTTP Range pour <video> MP4
 * - Expose /api/media-manifest (priorite absolue a assets/custom/ sur assets/captured/)
 * - Expose /api/storyboard (avec overrides optionnels bpm/theme)
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const STUDIO_DIR = __dirname;
const CAPTURED_DIR = path.join(STUDIO_DIR, 'assets', 'captured');
const CUSTOM_DIR = path.join(STUDIO_DIR, 'assets', 'custom');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav'
};

function scanDirIntoManifest(dirPath, webPrefix, manifest) {
    if (!fs.existsSync(dirPath)) return;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    // Priorite dans un meme dossier : video (.mp4/.webm) > image (.png/.jpg/.webp)
    const extPriority = { '.mp4': 5, '.webm': 4, '.png': 3, '.jpg': 2, '.jpeg': 2, '.webp': 1 };

    for (const ent of entries) {
        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!extPriority[ext]) continue;
        const id = path.basename(ent.name, ext);
        const kind = (ext === '.mp4' || ext === '.webm') ? 'video' : 'image';
        const candidate = {
            id,
            kind,
            src: `${webPrefix}/${encodeURIComponent(ent.name)}`,
            source: webPrefix.includes('custom') ? 'custom' : 'captured',
            _prio: extPriority[ext]
        };

        const existing = manifest[id];
        if (!existing) {
            manifest[id] = candidate;
        } else if (candidate.source === 'custom' && existing.source !== 'custom') {
            manifest[id] = candidate;
        } else if (candidate.source === existing.source && candidate._prio > existing._prio) {
            manifest[id] = candidate;
        }
    }
}

function buildMediaManifest() {
    const manifest = {};
    scanDirIntoManifest(CAPTURED_DIR, 'assets/captured', manifest);
    scanDirIntoManifest(CUSTOM_DIR, 'assets/custom', manifest);
    for (const key of Object.keys(manifest)) {
        delete manifest[key]._prio;
    }
    return manifest;
}

function createPromoServer(options = {}) {
    const storyboardPath = path.resolve(options.storyboardPath || path.join(STUDIO_DIR, 'storyboard.json'));
    const bpmOverride = Number(options.bpmOverride) || 0;

    const server = http.createServer((req, res) => {
        try {
            const parsed = new URL(req.url || '/', 'http://127.0.0.1');
            const pathname = decodeURIComponent(parsed.pathname);

            if (pathname === '/api/media-manifest') {
                const body = JSON.stringify(buildMediaManifest());
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store'
                });
                res.end(body);
                return;
            }

            if (pathname === '/api/storyboard') {
                if (!fs.existsSync(storyboardPath)) {
                    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ error: 'Storyboard introuvable' }));
                    return;
                }
                const data = JSON.parse(fs.readFileSync(storyboardPath, 'utf8'));
                if (bpmOverride > 0 && data.meta) {
                    data.meta.bpm = bpmOverride;
                }
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store'
                });
                res.end(JSON.stringify(data));
                return;
            }

            const rel = pathname === '/' ? 'promo.html' : pathname.replace(/^\/+/, '');
            const fullPath = path.resolve(STUDIO_DIR, rel);
            if (!fullPath.startsWith(STUDIO_DIR) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Not Found');
                return;
            }

            const stat = fs.statSync(fullPath);
            const ext = path.extname(fullPath).toLowerCase();
            const contentType = MIME_TYPES[ext] || 'application/octet-stream';
            const rangeHeader = req.headers.range;

            if (rangeHeader) {
                const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
                if (match) {
                    const start = match[1] ? parseInt(match[1], 10) : 0;
                    const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
                    if (start <= end && start < stat.size) {
                        res.writeHead(206, {
                            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                            'Accept-Ranges': 'bytes',
                            'Content-Length': String(end - start + 1),
                            'Content-Type': contentType,
                            'Cache-Control': 'no-store'
                        });
                        fs.createReadStream(fullPath, { start, end }).pipe(res);
                        return;
                    }
                }
            }

            res.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': String(stat.size),
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'no-store'
            });
            fs.createReadStream(fullPath).pipe(res);
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`Internal Error: ${err.message}`);
        }
    });

    return {
        server,
        listen(port = 0) {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', () => {
                    const addr = server.address();
                    resolve({ port: addr.port, url: `http://127.0.0.1:${addr.port}` });
                });
            });
        },
        close() {
            return new Promise((resolve) => server.close(() => resolve()));
        }
    };
}

if (require.main === module) {
    const argv = process.argv.slice(2);
    let storyboardPath = path.join(STUDIO_DIR, 'storyboard.json');
    let port = 4173;
    let bpmOverride = 0;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--storyboard' && argv[i + 1]) storyboardPath = path.resolve(process.cwd(), argv[++i]);
        else if (argv[i] === '--port' && argv[i + 1]) port = parseInt(argv[++i], 10) || 4173;
        else if (argv[i] === '--bpm' && argv[i + 1]) bpmOverride = parseInt(argv[++i], 10) || 0;
    }

    const srv = createPromoServer({ storyboardPath, bpmOverride });
    srv.listen(port).then(({ port: boundPort }) => {
        const previewUrl = `http://127.0.0.1:${boundPort}/promo.html?preview=1&storyboard=/api/storyboard`;
        console.log(`[Preview] Studio Promo pret sur ${previewUrl}`);
        console.log('[Preview] Appuyez sur Ctrl+C pour arreter le serveur.');
    }).catch((err) => {
        // Repli sur port libre aleatoire si 4173 est occupe
        if (err && err.code === 'EADDRINUSE') {
            srv.listen(0).then(({ port: freePort }) => {
                const previewUrl = `http://127.0.0.1:${freePort}/promo.html?preview=1&storyboard=/api/storyboard`;
                console.log(`[Preview] Studio Promo pret sur ${previewUrl}`);
                console.log('[Preview] Appuyez sur Ctrl+C pour arreter le serveur.');
            });
        } else {
            console.error(`[Preview] Erreur serveur: ${err.message}`);
            process.exit(1);
        }
    });
}

module.exports = {
    createPromoServer,
    buildMediaManifest
};
