'use strict';

/**
 * SoundStash Promo Studio - Moteur de rendu 16:9 deterministe + Mode Studio Interactif
 *
 * API exposee pour render_video.js (Electron) :
 * - window.PROMO_READY : Promise resolue lorsque le storyboard et les medias sont prets.
 * - window.PROMO_META  : { appName, version, theme, bpm, totalDuration, width, height, scenes }
 * - async window.renderAt(timeSec) : rendu 100 % deterministe sans Date.now()
 */

(function () {
    const STAGE_W = 1920;
    const STAGE_H = 1080;

    const urlParams = new URLSearchParams(window.location.search);
    const IS_PREVIEW = urlParams.get('preview') === '1';
    const STORYBOARD_PARAM = urlParams.get('storyboard') || 'storyboard.json';
    const RENDER_SCALE = parseFloat(urlParams.get('scale') || '1') || 1;

    const bgCanvas = document.getElementById('bg-canvas');
    const bgCtx = bgCanvas.getContext('2d');
    const stageEl = document.getElementById('promo-stage');
    const viewportEl = document.getElementById('stage-viewport');
    const sceneLayerEl = document.getElementById('scene-layer');
    const transitionEl = document.getElementById('transition-overlay');

    let storyboard = null;
    let mediaManifest = {};
    let timeline = [];
    let totalDuration = 0;
    let mountedSceneKey = '';
    let selectedSceneIndex = 0;
    let currentTimeSec = 0;
    let isPlaying = false;
    let playStartRealMs = 0;
    let playStartSceneSec = 0;
    let rafId = null;

    // Particules deterministes pre-calculees (zero Math.random() pendant le rendu)
    const PARTICLES = (() => {
        const list = [];
        let seed = 133742;
        function nextRand() {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 4294967296;
        }
        for (let i = 0; i < 84; i++) {
            list.push({
                x: nextRand(),
                y: nextRand(),
                size: 1.5 + nextRand() * 3.5,
                speed: 0.015 + nextRand() * 0.045,
                phase: nextRand() * Math.PI * 2,
                hueShift: nextRand()
            });
        }
        return list;
    })();

    function clamp(v, lo, hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    function easeOutCubic(x) {
        const t = clamp(x, 0, 1);
        return 1 - Math.pow(1 - t, 3);
    }

    function easeInOutQuad(x) {
        const t = clamp(x, 0, 1);
        return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatMediaLabel(rawId, customLabel) {
        if (customLabel && String(customLabel).trim()) {
            return String(customLabel).trim();
        }
        const base = String(rawId || '')
            .split(/[\\/]/).pop()
            .replace(/\.[a-z0-9]+$/i, '')
            .replace(/[_-]+/g, ' ')
            .trim();
        if (!base) return 'Aperçu';
        return base.replace(/\b\w/g, (ch) => ch.toUpperCase());
    }

    function formatBalancedTitleHtml(title) {
        const safe = escapeHtml(title || '');
        return safe.replace(/(CD\s*\d+\s*\/\s*CD\s*\d+|CD\s*\d+\s*&amp;\s*CD\s*\d+)/gi, '<span class="nowrap-group">$1</span>');
    }

    function formatTimecode(sec) {
        const s = Math.max(0, Number(sec) || 0);
        const mins = Math.floor(s / 60);
        const rem = s - mins * 60;
        const whole = Math.floor(rem);
        const hundredths = Math.floor((rem - whole) * 100);
        return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
    }

    function computeSceneDuration(scene, bpm) {
        const safeBpm = Math.max(40, Number(bpm) || 118);
        if (scene && Number(scene.beats) > 0) {
            return Number(((Number(scene.beats) * 60) / safeBpm).toFixed(3));
        }
        const d = Number(scene && scene.durationSec);
        return Number.isFinite(d) && d > 0.2 ? d : 4.0;
    }

    function rebuildTimeline() {
        const meta = (storyboard && storyboard.meta) || {};
        const bpm = Number(meta.bpm) || 118;
        const scenes = Array.isArray(storyboard && storyboard.scenes) ? storyboard.scenes : [];
        let cursor = 0;
        timeline = [];

        for (let i = 0; i < scenes.length; i++) {
            const sc = scenes[i];
            if (!sc || sc.enabled === false) continue;
            const durationSec = computeSceneDuration(sc, bpm);
            timeline.push({
                index: i,
                scene: sc,
                startSec: cursor,
                endSec: cursor + durationSec,
                durationSec
            });
            cursor += durationSec;
        }

        totalDuration = Math.max(0.5, Number(cursor.toFixed(3)));
        document.body.setAttribute('data-promo-theme', meta.theme || 'outrun');

        window.PROMO_META = {
            appName: meta.appName || 'SoundStash',
            version: meta.version || 'v8.3.4',
            tagline: meta.tagline || '',
            theme: meta.theme || 'outrun',
            bpm,
            defaultTransition: meta.defaultTransition || 'glitch',
            totalDuration,
            width: STAGE_W,
            height: STAGE_H,
            scenes: timeline.map((entry) => ({
                id: entry.scene.id,
                template: entry.scene.template,
                title: entry.scene.title,
                startSec: entry.startSec,
                endSec: entry.endSec,
                durationSec: entry.durationSec
            }))
        };
    }

    function resolveMediaEntry(ref) {
        if (!ref) return null;
        const clean = String(ref).trim();
        if (!clean) return null;

        if (mediaManifest && mediaManifest[clean]) {
            return mediaManifest[clean];
        }

        // Chemin explicite (ex: assets/custom/demo.png)
        if (clean.includes('/') || clean.includes('\\') || /\.(mp4|webm|png|jpg|jpeg|webp)$/i.test(clean)) {
            const isVideo = /\.(mp4|webm)$/i.test(clean);
            return {
                src: clean.replace(/\\/g, '/'),
                kind: isVideo ? 'video' : 'image',
                id: clean
            };
        }

        // Repli par defaut vers assets/captured/<id>.png
        return {
            src: `assets/captured/${clean}.png`,
            kind: 'image',
            id: clean
        };
    }

    function resolveMediaWithFallback(refs, preferVideo = true) {
        const list = Array.isArray(refs) ? refs : [];
        let fallbackImage = null;
        let primaryVideo = null;

        for (const ref of list) {
            const item = resolveMediaEntry(ref);
            if (!item) continue;
            if (item.kind === 'video' && !primaryVideo) {
                primaryVideo = item;
            } else if (item.kind === 'image' && !fallbackImage) {
                fallbackImage = item;
            }
        }

        if (preferVideo && primaryVideo) {
            return { primary: primaryVideo, fallback: fallbackImage };
        }
        return { primary: fallbackImage || primaryVideo, fallback: fallbackImage };
    }

    function buildMediaMarkup(refOrRefs, opts = {}) {
        const preferVideo = opts.preferVideo !== false;
        const slotId = opts.slotId || 'main';
        const refs = Array.isArray(refOrRefs) ? refOrRefs : [refOrRefs];
        const resolved = resolveMediaWithFallback(refs, preferVideo);
        const primary = resolved.primary;
        const fallback = resolved.fallback;
        const label = refs[0] || 'capture';

        if (!primary) {
            return `
                <div class="media-box" data-slot="${escapeHtml(slotId)}">
                    <div class="media-placeholder">
                        <strong>${escapeHtml(label)}</strong>
                        <span>Capture attendue dans assets/captured/ ou assets/custom/</span>
                    </div>
                </div>
            `;
        }

        if (primary.kind === 'video') {
            const fbSrc = fallback ? fallback.src : '';
            return `
                <div class="media-box" data-slot="${escapeHtml(slotId)}">
                    <video
                        class="promo-media-el promo-video"
                        src="${escapeHtml(primary.src)}"
                        muted
                        playsinline
                        preload="auto"
                        data-fallback-src="${escapeHtml(fbSrc)}"
                        data-label="${escapeHtml(label)}"
                    ></video>
                    ${fbSrc ? `<img class="promo-media-el promo-fallback-img" src="${escapeHtml(fbSrc)}" alt="" style="display:none;">` : ''}
                </div>
            `;
        }

        return `
            <div class="media-box" data-slot="${escapeHtml(slotId)}">
                <img
                    class="promo-media-el promo-image"
                    src="${escapeHtml(primary.src)}"
                    alt="${escapeHtml(label)}"
                    data-label="${escapeHtml(label)}"
                >
            </div>
        `;
    }

    function attachMediaErrorFallbacks(container) {
        container.querySelectorAll('video.promo-video').forEach((vid) => {
            vid.addEventListener('error', () => {
                vid.dataset.failed = '1';
                vid.style.display = 'none';
                const fb = vid.parentElement && vid.parentElement.querySelector('.promo-fallback-img');
                if (fb) {
                    fb.style.display = 'block';
                } else if (vid.parentElement) {
                    vid.parentElement.innerHTML = `
                        <div class="media-placeholder">
                            <strong>${escapeHtml(vid.dataset.label || 'clip')}</strong>
                            <span>Media indisponible (repli actif)</span>
                        </div>
                    `;
                }
            });
        });
        container.querySelectorAll('img.promo-image, img.promo-fallback-img').forEach((img) => {
            img.addEventListener('error', () => {
                img.dataset.failed = '1';
                const box = img.closest('.media-box');
                if (box && !box.querySelector('.media-placeholder')) {
                    box.innerHTML = `
                        <div class="media-placeholder">
                            <strong>${escapeHtml(img.dataset.label || 'image')}</strong>
                            <span>Lancez capture_app.js ou deposez un visuel dans assets/custom/</span>
                        </div>
                    `;
                }
            });
        });
    }

    function buildBadgesMarkup(badges) {
        const arr = Array.isArray(badges) ? badges.filter(Boolean) : [];
        if (!arr.length) return '';
        return `<div class="badges-row">${arr.map((b, idx) => `<span class="promo-badge" data-badge-idx="${idx}">${escapeHtml(b)}</span>`).join('')}</div>`;
    }

    function buildSoundStashLogoSvg() {
        return `
            <svg viewBox="0 0 512 512" fill="none" aria-hidden="true">
                <circle cx="256" cy="256" r="172" stroke="#ffffff" stroke-opacity="0.32" stroke-width="20"/>
                <path d="M 144 190 A 136 136 0 0 0 144 322" stroke="#ffffff" stroke-width="36" stroke-linecap="round"/>
                <path d="M 368 190 A 136 136 0 0 1 368 322" stroke="#ffffff" stroke-width="36" stroke-linecap="round"/>
                <circle cx="256" cy="256" r="95" stroke="#ffffff" stroke-width="28"/>
                <circle cx="256" cy="256" r="34" fill="#ffffff"/>
            </svg>
        `;
    }

    function mountSceneDOM(entry) {
        const sc = entry.scene;
        const tpl = sc.template || 'intro-hero';
        const media = Array.isArray(sc.media) ? sc.media : [];
        const accentStyle = sc.accentColor ? `--scene-accent:${escapeHtml(sc.accentColor)};` : '';
        const kickerHtml = sc.kicker
            ? `<div class="kicker-pill anim-kicker"><span class="kicker-dot"></span><span>${escapeHtml(sc.kicker)}</span></div>`
            : '';
        const badgesHtml = buildBadgesMarkup(sc.badges);
        const versionTag = (storyboard && storyboard.meta && storyboard.meta.version) || 'v8.3.4';

        let html = '';

        if (tpl === 'intro-hero') {
            html = `
                <div class="scene-root tpl-intro-hero" style="${accentStyle}">
                    ${media[0] ? `<div class="intro-backdrop-card anim-bg-card">${buildMediaMarkup(media[0], { preferVideo: false, slotId: 'bg' })}</div>` : ''}
                    <div class="intro-emblem anim-emblem">${buildSoundStashLogoSvg()}</div>
                    ${kickerHtml}
                    <h1 class="hero-title anim-title">${escapeHtml(sc.title || 'SOUNDSTASH')}</h1>
                    <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                    ${badgesHtml}
                </div>
            `;
        } else if (tpl === 'laptop-3d') {
            html = `
                <div class="scene-root tpl-laptop-3d" style="${accentStyle}">
                    <div class="laptop-copy">
                        ${kickerHtml}
                        <h1 class="hero-title anim-title">${escapeHtml(sc.title || '')}</h1>
                        <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                        ${badgesHtml}
                    </div>
                    <div class="laptop-stage-3d">
                        <div class="laptop-rig anim-laptop">
                            <div class="laptop-lid">
                                <div class="laptop-camera-dot"></div>
                                <div class="laptop-screen">
                                    ${buildMediaMarkup(media.length ? media : ['collection'], { preferVideo: true, slotId: 'laptop' })}
                                </div>
                            </div>
                            <div class="laptop-base"><div class="laptop-notch"></div></div>
                        </div>
                    </div>
                </div>
            `;
        } else if (tpl === 'zoom-feature') {
            html = `
                <div class="scene-root tpl-zoom-feature" style="${accentStyle}">
                    <div class="zoom-media-panel anim-zoom-frame">
                        <div class="window-chrome-bar">
                            <span class="chrome-dot"></span>
                            <span class="chrome-dot"></span>
                            <span class="chrome-dot"></span>
                            <span class="chrome-label">SoundStash ${escapeHtml(versionTag)}</span>
                        </div>
                        ${buildMediaMarkup(media.length ? media : ['rip_cd'], { preferVideo: true, slotId: 'zoom' })}
                    </div>
                    <div class="zoom-copy-panel">
                        ${kickerHtml}
                        <h1 class="hero-title anim-title">${escapeHtml(sc.title || '')}</h1>
                        <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                        ${badgesHtml}
                    </div>
                </div>
            `;
        } else if (tpl === 'split-cards') {
            const m0 = media[0] || 'editor_multidisc';
            const m1 = media[1] || media[0] || 'album_lyrics';
            const labels = Array.isArray(sc.mediaLabels) ? sc.mediaLabels : [];
            const label0 = formatMediaLabel(m0, labels[0]);
            const label1 = formatMediaLabel(m1, labels[1]);
            html = `
                <div class="scene-root tpl-split-cards" style="${accentStyle}">
                    <div class="split-header">
                        <div class="split-header-left">
                            ${kickerHtml}
                            <h1 class="hero-title anim-title">${formatBalancedTitleHtml(sc.title || '')}</h1>
                            <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                        </div>
                        ${badgesHtml}
                    </div>
                    <div class="split-cards-grid">
                        <div class="split-card anim-card-left">
                            <div class="split-card-caption">
                                <span>Vue 01</span>
                                <span class="split-card-tag">${escapeHtml(label0)}</span>
                            </div>
                            ${buildMediaMarkup(m0, { preferVideo: true, slotId: 'left' })}
                        </div>
                        <div class="split-card anim-card-right">
                            <div class="split-card-caption">
                                <span>Vue 02</span>
                                <span class="split-card-tag">${escapeHtml(label1)}</span>
                            </div>
                            ${buildMediaMarkup(m1, { preferVideo: true, slotId: 'right' })}
                        </div>
                    </div>
                </div>
            `;
        } else if (tpl === 'fullscreen-split') {
            // Gauche : clip_ambient ou ambient_dark ; Droite (volet diagonal) : ambient_light
            const leftRefs = media.length >= 2 ? [media[0], media[1]] : [media[0] || 'ambient_dark'];
            const rightRef = media[2] || media[1] || media[0] || 'ambient_light';
            html = `
                <div class="scene-root tpl-fullscreen-split" style="${accentStyle}">
                    <div class="fs-layer fs-layer-left">
                        ${buildMediaMarkup(leftRefs, { preferVideo: true, slotId: 'fs-left' })}
                    </div>
                    <div class="fs-layer fs-layer-right anim-fs-reveal">
                        ${buildMediaMarkup(rightRef, { preferVideo: false, slotId: 'fs-right' })}
                    </div>
                    <div class="fs-split-divider anim-fs-divider"></div>
                    <div class="fs-mode-pill left">THÈME SOMBRE</div>
                    <div class="fs-mode-pill right">THÈME CLAIR</div>
                    <div class="fs-lower-third anim-lower-third">
                        <div class="fs-lower-third-copy">
                            ${kickerHtml}
                            <h1 class="hero-title anim-title">${escapeHtml(sc.title || '')}</h1>
                            <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                        </div>
                        ${badgesHtml}
                    </div>
                </div>
            `;
        } else if (tpl === 'dual-showcase') {
            const m0 = media[0] || 'workshop_search';
            const m1 = media[1] || media[0] || 'lan_remote';
            const labels = Array.isArray(sc.mediaLabels) ? sc.mediaLabels : [];
            const label0 = formatMediaLabel(m0, labels[0] || 'Atelier SoundStash');
            const label1 = formatMediaLabel(m1, labels[1] || 'Télécommande LAN');
            html = `
                <div class="scene-root tpl-dual-showcase" style="${accentStyle}">
                    <div class="dual-header">
                        ${kickerHtml}
                        <h1 class="hero-title anim-title">${escapeHtml(sc.title || '')}</h1>
                        <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                    </div>
                    <div class="dual-stage">
                        <div class="dual-primary-frame anim-dual-left">
                            <div class="window-chrome-bar">
                                <span class="chrome-dot"></span>
                                <span class="chrome-dot"></span>
                                <span class="chrome-dot"></span>
                                <span class="chrome-label">${escapeHtml(label0)}</span>
                            </div>
                            ${buildMediaMarkup(m0, { preferVideo: true, slotId: 'dual-left' })}
                        </div>
                        <div class="dual-secondary-frame anim-dual-right">
                            <div class="window-chrome-bar">
                                <span class="chrome-dot"></span>
                                <span class="chrome-dot"></span>
                                <span class="chrome-dot"></span>
                                <span class="chrome-label">${escapeHtml(label1)}</span>
                            </div>
                            ${buildMediaMarkup(m1, { preferVideo: true, slotId: 'dual-right' })}
                        </div>
                    </div>
                    ${badgesHtml}
                </div>
            `;
        } else {
            // outro-thumbnail
            const m0 = media[0] || 'collection';
            const m1 = media[1] || m0;
            const m2 = media[2] || m1;
            html = `
                <div class="scene-root tpl-outro-thumbnail" style="${accentStyle}">
                    <div class="outro-mosaic">
                        <div class="outro-mosaic-card card-a anim-mosaic-a">${buildMediaMarkup(m0, { preferVideo: false, slotId: 'out-a' })}</div>
                        <div class="outro-mosaic-card card-b anim-mosaic-b">${buildMediaMarkup(m1, { preferVideo: false, slotId: 'out-b' })}</div>
                        <div class="outro-mosaic-card card-c anim-mosaic-c">${buildMediaMarkup(m2, { preferVideo: false, slotId: 'out-c' })}</div>
                    </div>
                    <div class="outro-center-card anim-outro-card">
                        <div class="intro-emblem anim-emblem">${buildSoundStashLogoSvg()}</div>
                        ${kickerHtml}
                        <h1 class="hero-title anim-title">${escapeHtml(sc.title || 'SOUNDSTASH')}</h1>
                        <p class="hero-subtitle anim-subtitle">${escapeHtml(sc.subtitle || '')}</p>
                        ${badgesHtml}
                    </div>
                </div>
            `;
        }

        sceneLayerEl.innerHTML = html;
        attachMediaErrorFallbacks(sceneLayerEl);
    }

    // =========================================================================
    // Arriere-plan Canvas 100 % deterministe pour les 4 themes
    // =========================================================================

    function drawBackground(theme, timeSec, beatPulse, accentHex) {
        const ctx = bgCtx;
        const w = STAGE_W;
        const h = STAGE_H;
        ctx.clearRect(0, 0, w, h);

        if (theme === 'clean-light') {
            const grad = ctx.createLinearGradient(0, 0, w, h);
            grad.addColorStop(0, '#f8fafc');
            grad.addColorStop(0.55, '#eef2ff');
            grad.addColorStop(1, '#e0f2fe');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);

            // Halos pastel animes deterministes
            const blobs = [
                { cx: w * (0.22 + 0.06 * Math.sin(timeSec * 0.45)), cy: h * 0.25, r: 460 + beatPulse * 42, color: 'rgba(225, 29, 72, 0.10)' },
                { cx: w * (0.78 + 0.05 * Math.cos(timeSec * 0.38)), cy: h * 0.72, r: 520 + beatPulse * 48, color: 'rgba(2, 132, 199, 0.11)' },
                { cx: w * 0.52, cy: h * (0.5 + 0.05 * Math.sin(timeSec * 0.6)), r: 380, color: 'rgba(99, 102, 241, 0.08)' }
            ];
            for (const b of blobs) {
                const rg = ctx.createRadialGradient(b.cx, b.cy, 0, b.cx, b.cy, b.r);
                rg.addColorStop(0, b.color);
                rg.addColorStop(1, 'rgba(255, 255, 255, 0)');
                ctx.fillStyle = rg;
                ctx.fillRect(0, 0, w, h);
            }

            // Grille editoriale fine
            ctx.strokeStyle = 'rgba(15, 23, 42, 0.045)';
            ctx.lineWidth = 1;
            const step = 64;
            const offset = (timeSec * 14) % step;
            for (let x = -step + offset; x < w + step; x += step) {
                ctx.beginPath();
                ctx.moveTo(x, 0);
                ctx.lineTo(x, h);
                ctx.stroke();
            }
            for (let y = 0; y < h; y += step) {
                ctx.beginPath();
                ctx.moveTo(0, y);
                ctx.lineTo(w, y);
                ctx.stroke();
            }
            return;
        }

        if (theme === 'minimal-dark') {
            const grad = ctx.createLinearGradient(0, 0, w, h);
            grad.addColorStop(0, '#090b10');
            grad.addColorStop(0.5, '#10141f');
            grad.addColorStop(1, '#080a0f');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);

            // Faisceaux architecturaux discrets
            const beamX = w * (0.3 + 0.4 * (0.5 + 0.5 * Math.sin(timeSec * 0.35)));
            const rg1 = ctx.createRadialGradient(beamX, h * 0.12, 0, beamX, h * 0.12, 760 + beatPulse * 60);
            rg1.addColorStop(0, 'rgba(255, 42, 75, 0.16)');
            rg1.addColorStop(1, 'rgba(0, 0, 0, 0)');
            ctx.fillStyle = rg1;
            ctx.fillRect(0, 0, w, h);

            const rg2 = ctx.createRadialGradient(w - beamX, h * 0.88, 0, w - beamX, h * 0.88, 680);
            rg2.addColorStop(0, 'rgba(56, 189, 248, 0.12)');
            rg2.addColorStop(1, 'rgba(0, 0, 0, 0)');
            ctx.fillStyle = rg2;
            ctx.fillRect(0, 0, w, h);

            // Lignes de grille studio tres fines
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
            ctx.lineWidth = 1;
            for (let x = 0; x < w; x += 120) {
                ctx.beginPath();
                ctx.moveTo(x, 0);
                ctx.lineTo(x, h);
                ctx.stroke();
            }
            for (let y = 0; y < h; y += 120) {
                ctx.beginPath();
                ctx.moveTo(0, y);
                ctx.lineTo(w, y);
                ctx.stroke();
            }

            // Particules flottantes
            for (const p of PARTICLES) {
                const px = ((p.x + timeSec * p.speed * 0.4) % 1) * w;
                const py = ((p.y - timeSec * p.speed * 0.25 + 10) % 1) * h;
                const alpha = 0.16 + 0.18 * Math.sin(timeSec * 1.4 + p.phase);
                ctx.fillStyle = `rgba(226, 232, 240, ${alpha.toFixed(3)})`;
                ctx.beginPath();
                ctx.arc(px, py, p.size * 0.7, 0, Math.PI * 2);
                ctx.fill();
            }
            return;
        }

        if (theme === 'retro-crt') {
            ctx.fillStyle = '#040a07';
            ctx.fillRect(0, 0, w, h);

            const glow = ctx.createRadialGradient(w * 0.5, h * 0.5, 80, w * 0.5, h * 0.5, 980);
            glow.addColorStop(0, `rgba(56, 248, 157, ${(0.11 + beatPulse * 0.06).toFixed(3)})`);
            glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
            ctx.fillStyle = glow;
            ctx.fillRect(0, 0, w, h);

            // Grille phosphore
            ctx.strokeStyle = 'rgba(56, 248, 157, 0.08)';
            ctx.lineWidth = 1;
            const gStep = 80;
            for (let x = 0; x < w; x += gStep) {
                ctx.beginPath();
                ctx.moveTo(x, 0);
                ctx.lineTo(x, h);
                ctx.stroke();
            }
            for (let y = 0; y < h; y += gStep) {
                ctx.beginPath();
                ctx.moveTo(0, y);
                ctx.lineTo(w, y);
                ctx.stroke();
            }

            // Double oscilloscope synchronise sur le tempo
            const waves = [
                { color: 'rgba(56, 248, 157, 0.42)', amp: 56 + beatPulse * 34, freq: 0.0065, speed: 3.2, yOff: h * 0.54 },
                { color: 'rgba(251, 191, 36, 0.24)', amp: 38 + beatPulse * 20, freq: 0.011, speed: -2.4, yOff: h * 0.56 }
            ];
            for (const wv of waves) {
                ctx.strokeStyle = wv.color;
                ctx.lineWidth = 2.5;
                ctx.beginPath();
                for (let x = 0; x <= w; x += 12) {
                    const env = Math.sin((x / w) * Math.PI);
                    const y = wv.yOff + Math.sin(x * wv.freq + timeSec * wv.speed) * wv.amp * env;
                    if (x === 0) ctx.moveTo(x, y);
                    else ctx.lineTo(x, y);
                }
                ctx.stroke();
            }
            return;
        }

        // Theme par defaut : outrun (grille perspective neon, soleil retro, particules)
        const sky = ctx.createLinearGradient(0, 0, 0, h);
        sky.addColorStop(0, '#070415');
        sky.addColorStop(0.52, '#1a0938');
        sky.addColorStop(0.66, '#3b0c4f');
        sky.addColorStop(0.68, '#0c061d');
        sky.addColorStop(1, '#05020d');
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, w, h);

        const horizonY = Math.round(h * 0.65);

        // Etoiles / particules dans le ciel
        for (const p of PARTICLES) {
            const px = ((p.x + timeSec * p.speed * 0.12) % 1) * w;
            const py = p.y * (horizonY - 30);
            const twinkle = 0.28 + 0.55 * (0.5 + 0.5 * Math.sin(timeSec * 2.4 + p.phase));
            ctx.fillStyle = p.hueShift > 0.6
                ? `rgba(5, 217, 232, ${twinkle.toFixed(3)})`
                : `rgba(255, 220, 245, ${twinkle.toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(px, py, p.size * 0.72, 0, Math.PI * 2);
            ctx.fill();
        }

        // Halo solaire derriere l'horizon
        const sunRadius = 205 + beatPulse * 14;
        const sunX = w * 0.5;
        const sunY = horizonY - 34;
        const sunGlow = ctx.createRadialGradient(sunX, sunY, sunRadius * 0.3, sunX, sunY, sunRadius * 2.5);
        sunGlow.addColorStop(0, 'rgba(255, 42, 109, 0.38)');
        sunGlow.addColorStop(0.5, 'rgba(249, 200, 14, 0.12)');
        sunGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = sunGlow;
        ctx.fillRect(0, 0, w, horizonY + 140);

        // Soleil retro a tranches horizontales
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, w, horizonY);
        ctx.clip();

        const sunGrad = ctx.createLinearGradient(sunX, sunY - sunRadius, sunX, sunY + sunRadius);
        sunGrad.addColorStop(0, '#ffe45e');
        sunGrad.addColorStop(0.45, '#ff7b00');
        sunGrad.addColorStop(1, accentHex || '#ff2a6d');
        ctx.fillStyle = sunGrad;
        ctx.beginPath();
        ctx.arc(sunX, sunY, sunRadius, 0, Math.PI * 2);
        ctx.fill();

        // Decoupes horizontales synthwave dans la moitie basse du soleil
        ctx.fillStyle = '#250a40';
        for (let i = 0; i < 6; i++) {
            const bandY = sunY + 14 + i * 24;
            const bandH = 4 + i * 2.4;
            ctx.fillRect(sunX - sunRadius - 10, bandY, sunRadius * 2 + 20, bandH);
        }
        ctx.restore();

        // Ligne d'horizon lumineuse
        ctx.strokeStyle = 'rgba(5, 217, 232, 0.85)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(0, horizonY);
        ctx.lineTo(w, horizonY);
        ctx.stroke();

        // Grille perspective neon defilante (deterministe sur timeSec)
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, horizonY, w, h - horizonY);
        ctx.clip();

        const gridAlpha = 0.34 + beatPulse * 0.22;
        ctx.strokeStyle = `rgba(5, 217, 232, ${gridAlpha.toFixed(3)})`;
        ctx.lineWidth = 1.8;

        // Lignes fuyantes
        const numCols = 22;
        for (let i = -numCols; i <= numCols; i++) {
            const xBottom = w * 0.5 + i * 195;
            ctx.beginPath();
            ctx.moveTo(w * 0.5 + i * 18, horizonY);
            ctx.lineTo(xBottom, h + 40);
            ctx.stroke();
        }

        // Lignes horizontales en perspective exponentielle
        const speed = 1.25;
        const rows = 14;
        const scrollFrac = (timeSec * speed) % 1;
        for (let r = 0; r < rows; r++) {
            const depth = (r + scrollFrac) / rows;
            const y = horizonY + Math.pow(depth, 2.35) * (h - horizonY);
            ctx.strokeStyle = `rgba(255, 42, 109, ${(0.18 + depth * 0.42).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();
        }
        ctx.restore();
    }

    // =========================================================================
    // Animation deterministe de la scene active + synchronisation <video>
    // =========================================================================

    function applySceneMotion(entry, localTime, progress, beatPulse) {
        const root = sceneLayerEl.querySelector('.scene-root');
        if (!root) return;

        const enter = easeOutCubic(localTime / 0.55);
        const exit = easeOutCubic((entry.durationSec - localTime) / 0.35);
        const vis = Math.min(enter, exit);

        const title = root.querySelector('.anim-title');
        const subtitle = root.querySelector('.anim-subtitle');
        const kicker = root.querySelector('.anim-kicker');
        const emblem = root.querySelector('.anim-emblem');

        if (kicker) {
            const k = easeOutCubic((localTime - 0.05) / 0.45);
            kicker.style.opacity = String(k);
            kicker.style.transform = `translate3d(0, ${((1 - k) * 26).toFixed(2)}px, 0)`;
        }
        if (title) {
            const t = easeOutCubic((localTime - 0.1) / 0.52);
            title.style.opacity = String(t);
            title.style.transform = `translate3d(0, ${((1 - t) * 34).toFixed(2)}px, 0)`;
        }
        if (subtitle) {
            const s = easeOutCubic((localTime - 0.2) / 0.55);
            subtitle.style.opacity = String(s);
            subtitle.style.transform = `translate3d(0, ${((1 - s) * 28).toFixed(2)}px, 0)`;
        }
        if (emblem) {
            const e = easeOutCubic(localTime / 0.5);
            const scale = (0.82 + 0.18 * e) + beatPulse * 0.045;
            emblem.style.opacity = String(e);
            emblem.style.transform = `scale(${scale.toFixed(4)})`;
        }

        root.querySelectorAll('.promo-badge').forEach((badge, idx) => {
            const b = easeOutCubic((localTime - 0.28 - idx * 0.07) / 0.4);
            badge.style.opacity = String(b);
            badge.style.transform = `translate3d(0, ${((1 - b) * 18).toFixed(2)}px, 0)`;
        });

        // Repli / zoom leger automatique sur images statiques (toujours net)
        root.querySelectorAll('img.promo-image, img.promo-fallback-img').forEach((img) => {
            const kenBurns = 1.0 + progress * 0.045;
            img.style.transform = `scale(${kenBurns.toFixed(4)})`;
        });

        const tpl = entry.scene.template;

        if (tpl === 'laptop-3d') {
            const laptop = root.querySelector('.anim-laptop');
            if (laptop) {
                const rotY = -14 + progress * 10;
                const rotX = 5 - progress * 2.5;
                const floatY = Math.sin(progress * Math.PI * 2) * 8;
                const sc = 0.94 + 0.06 * enter + beatPulse * 0.008;
                laptop.style.opacity = String(enter);
                laptop.style.transform = `translate3d(${((1 - enter) * 80).toFixed(1)}px, ${floatY.toFixed(1)}px, 0) rotateY(${rotY.toFixed(2)}deg) rotateX(${rotX.toFixed(2)}deg) scale(${sc.toFixed(4)})`;
            }
        } else if (tpl === 'zoom-feature') {
            const frame = root.querySelector('.anim-zoom-frame');
            if (frame) {
                const sc = 0.92 + 0.08 * enter + progress * 0.025;
                frame.style.opacity = String(enter);
                frame.style.transform = `translate3d(${((1 - enter) * -56).toFixed(1)}px, 0, 0) scale(${sc.toFixed(4)})`;
            }
        } else if (tpl === 'split-cards') {
            const left = root.querySelector('.anim-card-left');
            const right = root.querySelector('.anim-card-right');
            const c1 = easeOutCubic((localTime - 0.14) / 0.55);
            const c2 = easeOutCubic((localTime - 0.28) / 0.55);
            if (left) {
                left.style.opacity = String(c1);
                left.style.transform = `translate3d(${((1 - c1) * -60).toFixed(1)}px, ${(Math.sin(progress * Math.PI) * -6).toFixed(1)}px, 0)`;
            }
            if (right) {
                right.style.opacity = String(c2);
                right.style.transform = `translate3d(${((1 - c2) * 60).toFixed(1)}px, ${(Math.sin(progress * Math.PI) * 6).toFixed(1)}px, 0)`;
            }
        } else if (tpl === 'fullscreen-split') {
            const reveal = root.querySelector('.anim-fs-reveal');
            const divider = root.querySelector('.anim-fs-divider');
            const lower = root.querySelector('.anim-lower-third');
            // Volet diagonal fluide entre theme sombre (gauche) et theme clair (droite)
            const sweep = easeInOutQuad(clamp((progress - 0.12) / 0.72, 0, 1));
            const splitPct = 66 - sweep * 32; // de 66% a 34%
            const topPct = splitPct + 6;
            const botPct = splitPct - 6;
            if (reveal) {
                reveal.style.clipPath = `polygon(${topPct.toFixed(2)}% 0%, 100% 0%, 100% 100%, ${botPct.toFixed(2)}% 100%)`;
            }
            if (divider) {
                divider.style.left = `${splitPct.toFixed(2)}%`;
            }
            if (lower) {
                const l = easeOutCubic((localTime - 0.16) / 0.5);
                lower.style.opacity = String(l);
                lower.style.transform = `translate3d(0, ${((1 - l) * 44).toFixed(1)}px, 0)`;
            }
        } else if (tpl === 'dual-showcase') {
            const dLeft = root.querySelector('.anim-dual-left');
            const dRight = root.querySelector('.anim-dual-right');
            const l = easeOutCubic((localTime - 0.12) / 0.5);
            const r = easeOutCubic((localTime - 0.24) / 0.5);
            if (dLeft) {
                dLeft.style.opacity = String(l);
                dLeft.style.transform = `translate3d(${((1 - l) * -54).toFixed(1)}px, 0, 0)`;
            }
            if (dRight) {
                dRight.style.opacity = String(r);
                dRight.style.transform = `translate3d(${((1 - r) * 54).toFixed(1)}px, ${(beatPulse * -4).toFixed(1)}px, 0)`;
            }
        } else if (tpl === 'outro-thumbnail') {
            const center = root.querySelector('.anim-outro-card');
            const cardA = root.querySelector('.anim-mosaic-a');
            const cardB = root.querySelector('.anim-mosaic-b');
            const cardC = root.querySelector('.anim-mosaic-c');
            if (center) {
                const sc = 0.9 + 0.1 * enter + beatPulse * 0.015;
                center.style.opacity = String(enter);
                center.style.transform = `scale(${sc.toFixed(4)})`;
            }
            if (cardA) cardA.style.transform = `rotate(-7deg) translate3d(${(progress * 26).toFixed(1)}px, 0, 0)`;
            if (cardB) cardB.style.transform = `rotate(6deg) translate3d(${(-progress * 26).toFixed(1)}px, 0, 0)`;
            if (cardC) cardC.style.transform = `rotate(8deg) translate3d(${(-progress * 18).toFixed(1)}px, ${(progress * 14).toFixed(1)}px, 0)`;
        }

        root.style.opacity = String(clamp(vis * 1.15, 0, 1));
    }

    function applyTransitionEffect(entry, localTime) {
        const defaultTr = (storyboard && storyboard.meta && storyboard.meta.defaultTransition) || 'glitch';
        const tr = entry.scene.transition || defaultTr;
        const winSec = 0.32;

        if (entry.startSec <= 0 || tr === 'cut' || localTime >= winSec) {
            transitionEl.style.opacity = '0';
            transitionEl.style.background = 'none';
            sceneLayerEl.style.transform = 'none';
            return;
        }

        const k = 1 - clamp(localTime / winSec, 0, 1); // 1 -> 0

        if (tr === 'slide') {
            sceneLayerEl.style.transform = `translate3d(${(k * 140).toFixed(1)}px, 0, 0)`;
            transitionEl.style.opacity = (k * 0.35).toFixed(3);
            transitionEl.style.background = 'linear-gradient(90deg, rgba(5,217,232,0.5), transparent 45%)';
            return;
        }

        if (tr === 'zoom') {
            const sc = 1 + k * 0.14;
            sceneLayerEl.style.transform = `scale(${sc.toFixed(4)})`;
            transitionEl.style.opacity = (k * 0.42).toFixed(3);
            transitionEl.style.background = 'radial-gradient(circle, rgba(255,255,255,0.45) 0%, rgba(0,0,0,0.4) 100%)';
            return;
        }

        // glitch (deterministe sur localTime)
        const jitterX = Math.sin(localTime * 110) * 18 * k;
        sceneLayerEl.style.transform = `translate3d(${jitterX.toFixed(1)}px, 0, 0)`;
        transitionEl.style.opacity = (k * 0.65).toFixed(3);
        const bandA = Math.round(20 + ((localTime * 280) % 60));
        const bandB = Math.round(55 + ((localTime * 190) % 35));
        transitionEl.style.background = `linear-gradient(180deg,
            transparent 0%,
            transparent ${bandA}%,
            rgba(255, 42, 109, 0.55) ${bandA + 1}%,
            rgba(5, 217, 232, 0.55) ${bandA + 4}%,
            transparent ${bandA + 6}%,
            transparent ${bandB}%,
            rgba(255, 255, 255, 0.42) ${bandB + 1}%,
            transparent ${bandB + 4}%
        )`;
    }

    async function syncVideosDeterministic(localTime) {
        const videos = Array.from(sceneLayerEl.querySelectorAll('video.promo-video'));
        if (!videos.length) return;

        await Promise.all(videos.map((vid) => new Promise((resolve) => {
            if (vid.dataset.failed === '1') {
                resolve();
                return;
            }

            const finalizeSeek = () => {
                vid.pause();
                const dur = Number(vid.duration);
                if (!Number.isFinite(dur) || dur <= 0.05) {
                    resolve();
                    return;
                }
                const target = Math.min(dur - 0.03, localTime % dur);
                if (Math.abs(vid.currentTime - target) < 0.008) {
                    resolve();
                    return;
                }
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    vid.removeEventListener('seeked', finish);
                    vid.removeEventListener('error', finish);
                    resolve();
                };
                vid.addEventListener('seeked', finish, { once: true });
                vid.addEventListener('error', finish, { once: true });
                try {
                    vid.currentTime = Math.max(0, target);
                } catch (_) {
                    finish();
                }
                setTimeout(finish, 450);
            };

            if (vid.readyState >= 1) {
                finalizeSeek();
            } else {
                let loaded = false;
                const onMeta = () => {
                    if (loaded) return;
                    loaded = true;
                    vid.removeEventListener('loadedmetadata', onMeta);
                    vid.removeEventListener('error', onErr);
                    finalizeSeek();
                };
                const onErr = () => {
                    if (loaded) return;
                    loaded = true;
                    vid.dataset.failed = '1';
                    vid.style.display = 'none';
                    const fb = vid.parentElement && vid.parentElement.querySelector('.promo-fallback-img');
                    if (fb) fb.style.display = 'block';
                    resolve();
                };
                vid.addEventListener('loadedmetadata', onMeta, { once: true });
                vid.addEventListener('error', onErr, { once: true });
                setTimeout(onMeta, 700);
            }
        })));
    }

    function findEntryAt(timeSec) {
        if (!timeline.length) return null;
        for (let i = 0; i < timeline.length; i++) {
            const entry = timeline[i];
            if (timeSec < entry.endSec || i === timeline.length - 1) {
                return entry;
            }
        }
        return timeline[timeline.length - 1];
    }

    async function renderAt(timeSec) {
        if (!storyboard) return;
        const clamped = clamp(Number(timeSec) || 0, 0, totalDuration);
        currentTimeSec = clamped;

        const meta = storyboard.meta || {};
        const bpm = Number(meta.bpm) || 118;
        const theme = meta.theme || 'outrun';
        const beatPhase = ((clamped * bpm) / 60) % 1;
        const beatPulse = Math.pow(Math.max(0, 1 - beatPhase * 2.5), 2);

        const entry = findEntryAt(clamped);
        if (!entry) {
            drawBackground(theme, clamped, beatPulse, null);
            sceneLayerEl.innerHTML = '';
            return;
        }

        const sceneKey = `${entry.index}:${entry.scene.id}:${entry.scene.template}:${JSON.stringify(entry.scene.media || [])}:${entry.scene.title}:${entry.scene.subtitle}:${entry.scene.kicker}:${JSON.stringify(entry.scene.badges || [])}:${entry.scene.accentColor || ''}`;
        if (mountedSceneKey !== sceneKey) {
            mountSceneDOM(entry);
            mountedSceneKey = sceneKey;
        }

        const localTime = clamp(clamped - entry.startSec, 0, entry.durationSec);
        const progress = entry.durationSec > 0 ? clamp(localTime / entry.durationSec, 0, 1) : 0;

        drawBackground(theme, clamped, beatPulse, entry.scene.accentColor || null);
        applySceneMotion(entry, localTime, progress, beatPulse);
        applyTransitionEffect(entry, localTime);
        await syncVideosDeterministic(localTime);

        if (IS_PREVIEW) {
            updatePreviewReadout(entry);
        }

        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }

    window.renderAt = renderAt;

    // =========================================================================
    // Mise a l'echelle de la scene 16:9 (rendu draft scale ou studio preview)
    // =========================================================================

    function fitStageToViewport() {
        if (!IS_PREVIEW) {
            if (RENDER_SCALE !== 1) {
                stageEl.style.transform = `scale(${RENDER_SCALE})`;
            } else {
                stageEl.style.transform = 'none';
            }
            return;
        }
        const rect = viewportEl.getBoundingClientRect();
        const availW = Math.max(320, rect.width - 36);
        const availH = Math.max(180, rect.height - 36);
        const scale = Math.min(availW / STAGE_W, availH / STAGE_H);
        stageEl.style.transformOrigin = 'center center';
        stageEl.style.transform = `scale(${scale.toFixed(4)})`;
    }

    // =========================================================================
    // Mode Studio Interactif (?preview=1)
    // =========================================================================

    function updatePreviewReadout(activeEntry) {
        const scrubber = document.getElementById('timeline-scrubber');
        const tc = document.getElementById('timecode-display');
        const fd = document.getElementById('frame-display');
        if (scrubber) {
            scrubber.max = String(totalDuration);
            scrubber.value = String(currentTimeSec.toFixed(2));
        }
        if (tc) {
            tc.textContent = `${formatTimecode(currentTimeSec)} / ${formatTimecode(totalDuration)}`;
        }
        if (fd) {
            fd.textContent = `Frame ${Math.round(currentTimeSec * 60)} @ 60fps`;
        }
        document.querySelectorAll('.scene-jump-chip').forEach((chip) => {
            const idx = parseInt(chip.dataset.sceneIndex, 10);
            chip.classList.toggle('active', Boolean(activeEntry && activeEntry.index === idx));
        });
    }

    function refreshStudioUI() {
        if (!IS_PREVIEW || !storyboard) return;
        const meta = storyboard.meta || {};
        const scenes = Array.isArray(storyboard.scenes) ? storyboard.scenes : [];

        document.getElementById('ctrl-theme').value = meta.theme || 'outrun';
        document.getElementById('ctrl-default-transition').value = meta.defaultTransition || 'glitch';
        document.getElementById('ctrl-version').value = meta.version || 'v8.3.4';
        document.getElementById('ctrl-bpm').value = String(meta.bpm || 118);
        document.getElementById('studio-meta-badge').textContent = `${meta.version || ''} • ${totalDuration.toFixed(1)}s • ${meta.bpm || 118} BPM`;

        // Barre de saut par scene
        const jumpBar = document.getElementById('scene-jump-bar');
        jumpBar.innerHTML = timeline.map((entry, idx) => `
            <button type="button" class="scene-jump-chip" data-scene-index="${entry.index}" data-start="${entry.startSec}">
                ${idx + 1}. ${escapeHtml(entry.scene.id || entry.scene.template)} (${entry.durationSec.toFixed(1)}s)
            </button>
        `).join('');
        jumpBar.querySelectorAll('.scene-jump-chip').forEach((btn) => {
            btn.addEventListener('click', () => {
                const start = parseFloat(btn.dataset.start) || 0;
                selectedSceneIndex = parseInt(btn.dataset.sceneIndex, 10) || 0;
                populateSceneEditor();
                refreshSceneListHighlight();
                stopPlayback();
                renderAt(start + 0.45);
            });
        });

        // Liste laterale des scenes avec activation/desactivation
        const listEl = document.getElementById('sidebar-scene-list');
        listEl.innerHTML = scenes.map((sc, idx) => `
            <div class="sidebar-scene-item ${idx === selectedSceneIndex ? 'selected' : ''} ${sc.enabled === false ? 'disabled' : ''}" data-idx="${idx}">
                <input type="checkbox" class="scene-enable-toggle" data-idx="${idx}" ${sc.enabled !== false ? 'checked' : ''} title="Activer / desactiver la scene">
                <div class="sidebar-scene-info">
                    <span class="sidebar-scene-title">${idx + 1}. ${escapeHtml(sc.title || sc.id)}</span>
                    <span class="sidebar-scene-meta">${escapeHtml(sc.template)} • ${computeSceneDuration(sc, meta.bpm).toFixed(2)}s</span>
                </div>
            </div>
        `).join('');

        listEl.querySelectorAll('.scene-enable-toggle').forEach((cb) => {
            cb.addEventListener('click', (e) => e.stopPropagation());
            cb.addEventListener('change', () => {
                const idx = parseInt(cb.dataset.idx, 10);
                scenes[idx].enabled = cb.checked;
                rebuildTimeline();
                refreshStudioUI();
                renderAt(Math.min(currentTimeSec, totalDuration));
            });
        });

        listEl.querySelectorAll('.sidebar-scene-item').forEach((row) => {
            row.addEventListener('click', () => {
                selectedSceneIndex = parseInt(row.dataset.idx, 10) || 0;
                populateSceneEditor();
                refreshSceneListHighlight();
                const entry = timeline.find((e) => e.index === selectedSceneIndex);
                if (entry) {
                    stopPlayback();
                    renderAt(entry.startSec + 0.45);
                }
            });
        });

        populateSceneEditor();
    }

    function refreshSceneListHighlight() {
        document.querySelectorAll('.sidebar-scene-item').forEach((row) => {
            row.classList.toggle('selected', parseInt(row.dataset.idx, 10) === selectedSceneIndex);
        });
    }

    function populateSceneEditor() {
        const scenes = (storyboard && storyboard.scenes) || [];
        const sc = scenes[selectedSceneIndex];
        if (!sc) return;

        document.getElementById('ctrl-scene-template').value = sc.template || 'intro-hero';
        document.getElementById('ctrl-scene-transition').value = sc.transition || '';
        document.getElementById('ctrl-scene-duration').value = String(sc.durationSec || 4.5);
        document.getElementById('ctrl-scene-accent').value = sc.accentColor || '';
        document.getElementById('ctrl-scene-kicker').value = sc.kicker || '';
        document.getElementById('ctrl-scene-title').value = sc.title || '';
        document.getElementById('ctrl-scene-subtitle').value = sc.subtitle || '';
        document.getElementById('ctrl-scene-badges').value = (sc.badges || []).join(', ');
        document.getElementById('ctrl-scene-media').value = (sc.media || []).join(', ');
    }

    function stopPlayback() {
        isPlaying = false;
        if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        const btn = document.getElementById('btn-play-pause');
        if (btn) btn.textContent = 'Lecture';
    }

    function startPlayback() {
        if (isPlaying) return;
        isPlaying = true;
        if (currentTimeSec >= totalDuration - 0.05) {
            currentTimeSec = 0;
        }
        playStartRealMs = performance.now();
        playStartSceneSec = currentTimeSec;
        const btn = document.getElementById('btn-play-pause');
        if (btn) btn.textContent = 'Pause';

        const tick = async () => {
            if (!isPlaying) return;
            const elapsed = (performance.now() - playStartRealMs) / 1000;
            const nextSec = playStartSceneSec + elapsed;
            if (nextSec >= totalDuration) {
                await renderAt(totalDuration);
                stopPlayback();
                return;
            }
            await renderAt(nextSec);
            if (isPlaying) {
                rafId = requestAnimationFrame(tick);
            }
        };
        rafId = requestAnimationFrame(tick);
    }

    function bindStudioControls() {
        if (!IS_PREVIEW) return;
        document.body.classList.add('studio-preview');

        document.getElementById('btn-play-pause').addEventListener('click', () => {
            if (isPlaying) stopPlayback();
            else startPlayback();
        });

        document.getElementById('btn-reset-time').addEventListener('click', () => {
            stopPlayback();
            renderAt(0);
        });

        document.getElementById('timeline-scrubber').addEventListener('input', (e) => {
            stopPlayback();
            renderAt(parseFloat(e.target.value) || 0);
        });

        document.getElementById('btn-download-storyboard').addEventListener('click', () => {
            const blob = new Blob([JSON.stringify(storyboard, null, 2)], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'storyboard.json';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            const status = document.getElementById('studio-status-text');
            if (status) status.textContent = 'storyboard.json telecharge';
        });

        // Controles globaux
        document.getElementById('ctrl-theme').addEventListener('change', (e) => {
            storyboard.meta.theme = e.target.value;
            rebuildTimeline();
            renderAt(currentTimeSec);
        });
        document.getElementById('ctrl-default-transition').addEventListener('change', (e) => {
            storyboard.meta.defaultTransition = e.target.value;
            rebuildTimeline();
            renderAt(currentTimeSec);
        });
        document.getElementById('ctrl-version').addEventListener('input', (e) => {
            storyboard.meta.version = e.target.value;
            rebuildTimeline();
            mountedSceneKey = '';
            refreshStudioUI();
            renderAt(currentTimeSec);
        });
        document.getElementById('ctrl-bpm').addEventListener('input', (e) => {
            storyboard.meta.bpm = Math.max(40, parseInt(e.target.value, 10) || 118);
            rebuildTimeline();
            refreshStudioUI();
            renderAt(currentTimeSec);
        });

        // Edition live de la scene selectionnee
        const updateSelected = (mutator) => {
            const sc = storyboard.scenes[selectedSceneIndex];
            if (!sc) return;
            mutator(sc);
            rebuildTimeline();
            mountedSceneKey = '';
            refreshStudioUI();
            renderAt(Math.min(currentTimeSec, totalDuration));
        };

        document.getElementById('ctrl-scene-template').addEventListener('change', (e) => {
            updateSelected((sc) => { sc.template = e.target.value; });
        });
        document.getElementById('ctrl-scene-transition').addEventListener('change', (e) => {
            updateSelected((sc) => {
                if (e.target.value) sc.transition = e.target.value;
                else delete sc.transition;
            });
        });
        document.getElementById('ctrl-scene-duration').addEventListener('input', (e) => {
            updateSelected((sc) => {
                delete sc.beats;
                sc.durationSec = Math.max(0.5, parseFloat(e.target.value) || 4.0);
            });
        });
        document.getElementById('ctrl-scene-accent').addEventListener('input', (e) => {
            updateSelected((sc) => { sc.accentColor = e.target.value.trim(); });
        });
        document.getElementById('ctrl-scene-kicker').addEventListener('input', (e) => {
            updateSelected((sc) => { sc.kicker = e.target.value; });
        });
        document.getElementById('ctrl-scene-title').addEventListener('input', (e) => {
            updateSelected((sc) => { sc.title = e.target.value; });
        });
        document.getElementById('ctrl-scene-subtitle').addEventListener('input', (e) => {
            updateSelected((sc) => { sc.subtitle = e.target.value; });
        });
        document.getElementById('ctrl-scene-badges').addEventListener('input', (e) => {
            updateSelected((sc) => {
                sc.badges = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
            });
        });
        document.getElementById('ctrl-scene-media').addEventListener('input', (e) => {
            updateSelected((sc) => {
                sc.media = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
            });
        });

        window.addEventListener('resize', fitStageToViewport);
        window.addEventListener('keydown', (e) => {
            if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement && document.activeElement.tagName)) return;
            if (e.code === 'Space') {
                e.preventDefault();
                if (isPlaying) stopPlayback();
                else startPlayback();
            }
        });
    }

    // =========================================================================
    // Initialisation asynchrone
    // =========================================================================

    async function bootstrap() {
        bindStudioControls();

        if (window.__PROMO_MEDIA_MAP__ && typeof window.__PROMO_MEDIA_MAP__ === 'object') {
            mediaManifest = window.__PROMO_MEDIA_MAP__;
        } else if (window.location.protocol.startsWith('http')) {
            try {
                const res = await fetch('/api/media-manifest', { cache: 'no-store' });
                if (res.ok) {
                    mediaManifest = await res.json();
                }
            } catch (_) {}
        }

        if (window.__INJECTED_STORYBOARD__ && typeof window.__INJECTED_STORYBOARD__ === 'object') {
            storyboard = window.__INJECTED_STORYBOARD__;
        } else {
            const res = await fetch(STORYBOARD_PARAM, { cache: 'no-store' });
            if (!res.ok) {
                throw new Error(`Impossible de charger ${STORYBOARD_PARAM} (HTTP ${res.status})`);
            }
            storyboard = await res.json();
        }

        rebuildTimeline();
        fitStageToViewport();
        refreshStudioUI();
        await renderAt(0);
        return window.PROMO_META;
    }

    window.PROMO_READY = bootstrap();
})();
