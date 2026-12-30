'use strict';

/**
 * SoundStash Promo Studio - Compilateur MP4 frame-par-frame (Electron -> FFmpeg stdin)
 *
 * Options :
 *   --storyboard <path>   Chemin du storyboard JSON (defaut: promo_studio/storyboard.json)
 *   --draft               1280x720, 30 fps, preset ultrafast, CRF 24
 *   --final               1920x1080, 60 fps, preset slow, CRF 18, yuv420p +faststart
 *   --audio <path>        Piste audio MP3/WAV/FLAC (sinon meta.audio dans promo_studio/)
 *   --bpm <int>           Surcharge du tempo BPM
 *   --duration <sec>      Limite de duree (utile pour smoke test)
 *   --out <path>          Chemin du fichier MP4 de sortie
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const { createPromoServer } = require('./preview_server');

const STUDIO_DIR = __dirname;
const PROJECT_ROOT = path.resolve(STUDIO_DIR, '..');
const OUT_DIR = path.join(STUDIO_DIR, 'out');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstash-promo-render-'));
app.setPath('userData', tempUserData);

function parseArgs(argv) {
    const opts = {
        storyboard: path.join(STUDIO_DIR, 'storyboard.json'),
        mode: 'draft',
        audio: '',
        bpm: 0,
        duration: 0,
        out: ''
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--storyboard' && argv[i + 1]) {
            opts.storyboard = path.resolve(process.cwd(), argv[++i]);
        } else if (arg.startsWith('--storyboard=')) {
            opts.storyboard = path.resolve(process.cwd(), arg.slice('--storyboard='.length));
        } else if (arg === '--draft') {
            opts.mode = 'draft';
        } else if (arg === '--final') {
            opts.mode = 'final';
        } else if (arg === '--audio' && argv[i + 1]) {
            opts.audio = path.resolve(process.cwd(), argv[++i]);
        } else if (arg.startsWith('--audio=')) {
            opts.audio = path.resolve(process.cwd(), arg.slice('--audio='.length));
        } else if (arg === '--bpm' && argv[i + 1]) {
            opts.bpm = parseInt(argv[++i], 10) || 0;
        } else if (arg.startsWith('--bpm=')) {
            opts.bpm = parseInt(arg.slice('--bpm='.length), 10) || 0;
        } else if (arg === '--duration' && argv[i + 1]) {
            opts.duration = parseFloat(argv[++i]) || 0;
        } else if (arg.startsWith('--duration=')) {
            opts.duration = parseFloat(arg.slice('--duration='.length)) || 0;
        } else if (arg === '--out' && argv[i + 1]) {
            opts.out = path.resolve(process.cwd(), argv[++i]);
        } else if (arg.startsWith('--out=')) {
            opts.out = path.resolve(process.cwd(), arg.slice('--out='.length));
        }
    }
    return opts;
}

function resolveFfmpegPath() {
    const bundled = path.join(PROJECT_ROOT, 'bin', 'ffmpeg.exe');
    if (fs.existsSync(bundled)) return bundled;
    return 'ffmpeg';
}

function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
    const s = Math.ceil(seconds);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function sanitizeTag(str) {
    return String(str || 'v0').replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function resolveAudioPath(opts, storyboardMeta) {
    if (opts.audio) {
        if (fs.existsSync(opts.audio)) return opts.audio;
        console.warn(`[Render] Piste audio specifiee introuvable : ${opts.audio}`);
        return null;
    }
    const metaAudio = storyboardMeta && storyboardMeta.audio ? String(storyboardMeta.audio).trim() : '';
    if (!metaAudio) return null;

    const candidates = [
        path.resolve(STUDIO_DIR, metaAudio),
        path.resolve(path.dirname(opts.storyboard), metaAudio)
    ];
    for (const c of candidates) {
        if (fs.existsSync(c)) return c;
    }
    return null;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(opts.storyboard)) {
        console.error(`[Render] Storyboard introuvable : ${opts.storyboard}`);
        process.exitCode = 1;
        return;
    }

    const storyboard = JSON.parse(fs.readFileSync(opts.storyboard, 'utf8'));
    const isFinal = opts.mode === 'final';
    const width = isFinal ? 1920 : 1280;
    const height = isFinal ? 1080 : 720;
    const fps = isFinal ? 60 : 30;
    const preset = isFinal ? 'slow' : 'ultrafast';
    const crf = isFinal ? '18' : '24';
    const renderScale = width / 1920;

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const versionTag = sanitizeTag(storyboard.meta && storyboard.meta.version ? storyboard.meta.version : 'promo');
    const outPath = opts.out || path.join(OUT_DIR, `soundstash_${versionTag}_${opts.mode}.mp4`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    const audioPath = resolveAudioPath(opts, storyboard.meta || {});
    const ffmpegExe = resolveFfmpegPath();

    const srv = createPromoServer({
        storyboardPath: opts.storyboard,
        bpmOverride: opts.bpm
    });

    let win = null;
    let ff = null;

    try {
        const { url } = await srv.listen(0);

        win = new BrowserWindow({
            width,
            height,
            useContentSize: true,
            frame: false,
            show: false,
            resizable: false,
            enableLargerThanScreen: true,
            backgroundColor: '#000000',
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                backgroundThrottling: false
            }
        });

        win.setContentSize(width, height);
        win.webContents.setAudioMuted(true);

        const pageUrl = `${url}/promo.html?storyboard=/api/storyboard&scale=${renderScale.toFixed(6)}`;
        await win.loadURL(pageUrl);

        const meta = await win.webContents.executeJavaScript('window.PROMO_READY');
        if (!meta || !meta.totalDuration) {
            throw new Error('window.PROMO_META indisponible apres initialisation de promo_engine.js');
        }

        const effectiveDuration = opts.duration > 0
            ? Math.min(opts.duration, meta.totalDuration)
            : meta.totalDuration;
        const totalFrames = Math.max(1, Math.round(effectiveDuration * fps));

        console.log(`[Render] Mode=${opts.mode} | ${width}x${height} @ ${fps}fps | Duree=${effectiveDuration.toFixed(2)}s (${totalFrames} frames)`);
        console.log(`[Render] Sortie : ${path.relative(PROJECT_ROOT, outPath)}`);
        if (audioPath) {
            console.log(`[Render] Audio  : ${path.relative(PROJECT_ROOT, audioPath)} (AAC 256k, fondu in 0.5s / out 2.0s)`);
        } else {
            console.log('[Render] Audio  : aucun fichier audio detecte (rendu video seul)');
        }

        const ffArgs = [
            '-y',
            '-f', 'image2pipe',
            '-vcodec', 'png',
            '-framerate', String(fps),
            '-i', '-'
        ];

        if (audioPath) {
            ffArgs.push('-stream_loop', '-1', '-i', audioPath);
        }

        ffArgs.push(
            '-map', '0:v:0',
            '-c:v', 'libx264',
            '-preset', preset,
            '-crf', crf,
            '-pix_fmt', 'yuv420p',
            '-r', String(fps)
        );

        if (audioPath) {
            const fadeInDur = Math.min(0.5, effectiveDuration * 0.25);
            const fadeOutDur = Math.min(2.0, Math.max(0.25, effectiveDuration * 0.4));
            const fadeOutStart = Math.max(0, effectiveDuration - fadeOutDur);
            ffArgs.push(
                '-map', '1:a:0',
                '-af', `afade=t=in:st=0:d=${fadeInDur.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutDur.toFixed(3)}`,
                '-c:a', 'aac',
                '-b:a', '256k',
                '-shortest'
            );
        }

        ffArgs.push(
            '-t', effectiveDuration.toFixed(3),
            '-movflags', '+faststart',
            outPath
        );

        ff = spawn(ffmpegExe, ffArgs, {
            windowsHide: true,
            stdio: ['pipe', 'ignore', 'pipe']
        });

        let ffErr = '';
        ff.stderr.on('data', (chunk) => {
            ffErr += chunk.toString();
        });

        const startMs = Date.now();
        const reportEvery = Math.max(1, Math.round(fps / 2));

        for (let frame = 0; frame < totalFrames; frame++) {
            const tSec = frame / fps;
            await win.webContents.executeJavaScript(`window.renderAt(${tSec.toFixed(6)})`);
            const img = await win.webContents.capturePage();
            const png = img.toPNG();

            if (!ff.stdin.write(png)) {
                await once(ff.stdin, 'drain');
            }

            if (frame === 0 || (frame + 1) % reportEvery === 0 || frame === totalFrames - 1) {
                const done = frame + 1;
                const pct = ((done / totalFrames) * 100).toFixed(1);
                const elapsedSec = (Date.now() - startMs) / 1000;
                const fpsAvg = done / Math.max(0.05, elapsedSec);
                const etaSec = (totalFrames - done) / Math.max(0.05, fpsAvg);
                console.log(`Frame ${done}/${totalFrames} - ${pct}% - ETA ${formatEta(etaSec)}`);
            }
        }

        ff.stdin.end();
        const [exitCode] = await once(ff, 'close');
        if (exitCode !== 0) {
            throw new Error(`FFmpeg a echoue (code ${exitCode}): ${ffErr.slice(-500)}`);
        }

        const sizeBytes = fs.statSync(outPath).size;
        console.log(`[Render] Video compilee avec succes : ${path.relative(PROJECT_ROOT, outPath)} (${Math.round(sizeBytes / 1024)} Ko)`);
    } catch (err) {
        console.error(`[Render] Erreur : ${err.message}`);
        process.exitCode = 1;
    } finally {
        if (ff && ff.exitCode === null && !ff.killed) {
            try { ff.kill('SIGTERM'); } catch (_) {}
        }
        if (win && !win.isDestroyed()) {
            try { win.destroy(); } catch (_) {}
        }
        await srv.close();
        try {
            fs.rmSync(tempUserData, { recursive: true, force: true });
        } catch (_) {}
    }
}

app.whenReady().then(async () => {
    await main();
    app.exit(process.exitCode || 0);
});
