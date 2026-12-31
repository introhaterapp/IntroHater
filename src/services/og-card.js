// Per-show share cards (arm128, design audit 4.8 and roadmap
// item 9): a 1200x630 PNG per show, drawn with the system ffmpeg
// the image already ships (the same binary the HLS work uses),
// carrying the show's poster, its coverage percentage, its skip
// count, and the unified amber mark (the built /logo.png tile).
// Text is set in the site's own Source Sans 3, bundled as TTFs
// under src/assets/fonts because ffmpeg's drawtext (FreeType)
// cannot read the WOFF2 webfonts the pages use.
//
// Cards are generated on first request and held in a small
// in-memory LRU; coverage moves slowly, and an hour-old card is
// still an honest card. Any failure in the chain (poster fetch,
// ffmpeg, a missing asset) answers null and the route falls back
// to the site-wide /og.png, so a share never 404s its image.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const { LRUCache } = require('lru-cache');
const log = require('../utils/logger').server;

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const FONT_REGULAR = path.join(FONT_DIR, 'SourceSans3-Regular.ttf');
const FONT_SEMIBOLD = path.join(FONT_DIR, 'SourceSans3-Semibold.ttf');
const FONT_BOLD = path.join(FONT_DIR, 'SourceSans3-Bold.ttf');
const FONT_BLACK = path.join(FONT_DIR, 'SourceSans3-Black.ttf');
const FONT_MONO = path.join(FONT_DIR, 'IBMPlexMono-Medium.ttf');
const LOGO_PATH = path.join(__dirname, '..', '..', 'dist', 'logo.png');

const CARD_W = 1200;
const CARD_H = 630;
const TEXT_X = 428;
const TEXT_MAX_W = CARD_W - TEXT_X - 56; // 716
const POSTER_W = 300;
const POSTER_H = 450;
const POSTER_X = 64;
const POSTER_Y = 128;

const cache = new LRUCache({ max: 256, ttl: 60 * 60 * 1000 });
const inflight = new Map();

// Approximate glyph advances for Source Sans 3, in em, used only
// to choose a title size and wrap point before drawtext renders
// the real thing. Deliberately a touch wide: a title that wraps
// early still looks right, a title that overruns does not.
const NARROW = new Set("iljtfI.,:;!|' ");
const WIDE = new Set('mwMW');
function charEm(ch) {
    if (NARROW.has(ch)) return ch === ' ' ? 0.26 : 0.27;
    if (WIDE.has(ch)) return ch === 'M' || ch === 'W' ? 0.92 : 0.78;
    if (ch >= 'A' && ch <= 'Z') return 0.64;
    if (ch >= '0' && ch <= '9') return 0.56;
    return 0.49;
}
function textWidthEm(text) {
    let w = 0;
    for (const ch of String(text)) w += charEm(ch);
    return w;
}

// Wrap a title into at most two lines that fit TEXT_MAX_W at one
// of the display sizes, largest first. Returns { size, lines }.
function wrapTitle(title, maxWidth = TEXT_MAX_W) {
    const clean = String(title || '').replace(/\s+/g, ' ').trim() || 'Untitled';
    for (const size of [64, 58, 52, 46, 40]) {
        const words = clean.split(' ');
        const lines = [];
        let line = '';
        for (const word of words) {
            const candidate = line ? line + ' ' + word : word;
            if (textWidthEm(candidate) * size <= maxWidth) {
                line = candidate;
            } else {
                lines.push(line);
                line = word;
            }
        }
        if (line) lines.push(line);
        const fits = lines.length <= 2 && lines.every((l) => textWidthEm(l) * size <= maxWidth);
        if (fits) return { size, lines };
    }
    // Pathological single-word titles: hard-clip the second line.
    const size = 40;
    const words = clean.split(' ');
    const lines = [];
    let line = '';
    for (const word of words) {
        const candidate = line ? line + ' ' + word : word;
        if (textWidthEm(candidate) * size <= maxWidth || !line) line = candidate;
        else { lines.push(line); line = word; }
    }
    if (line) lines.push(line);
    const out = lines.slice(0, 2);
    if (lines.length > 2) out[1] = out[1].replace(/[\s\S]{0,3}$/, '') + '…';
    return { size, lines: out };
}

function initialsFor(title) {
    const words = String(title || '').split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
    return (words[0] || '?').slice(0, 2).toUpperCase();
}

function fmt(n) {
    return (Number(n) || 0).toLocaleString('en-US');
}

// The card's text model, pure so it can be unit-tested without
// ffmpeg or the database. identity is the show-page service's
// resolved identity; coverage is skipService.getShowCoverageFull
// (or null for a show with no IMDb ID to read coverage by).
function buildCardModel(identity, coverage) {
    const title = identity.title || identity.canonicalId || 'Untitled';
    const tracked = coverage ? Number(coverage.episodesTracked) || 0 : Number(identity.trackedEpisodes) || 0;
    const withTimings = coverage ? Number(coverage.episodesWithTimings) || 0 : 0;
    const segments = coverage ? Number(coverage.totalSegments) || 0 : Number(identity.totalSegments) || 0;
    const pct = tracked > 0 ? Math.round((withTimings / tracked) * 100) : 0;
    // Three honest states: a percentage when episode coverage
    // exists, a bare skip count when the show (typically a movie)
    // has timings but no episode grid to percentage, and the
    // not-timed-yet invitation when there is nothing at all.
    const hasPct = tracked > 0 && segments > 0;
    const hasCount = !hasPct && segments > 0;
    const timed = hasPct || hasCount;
    const metaParts = [];
    if (identity.year) metaParts.push(String(identity.year));
    metaParts.push(identity.type === 'movie' ? 'Movie' : 'Series');
    metaParts.push(identity.imdbId || identity.canonicalId || '');
    return {
        title,
        canonicalId: identity.canonicalId,
        posterImdbId: identity.imdbId || null,
        initials: initialsFor(title),
        metaLine: metaParts.filter(Boolean).join('  ·  '),
        timed,
        state: hasPct ? 'pct' : hasCount ? 'count' : 'none',
        pct,
        segments,
        bigText: hasPct ? pct + '%' : hasCount ? fmt(segments) : 'Not timed yet',
        bigSize: timed ? 104 : 62,
        bigLabel: hasPct ? 'of episodes timed' : hasCount ? 'skip times on IntroHater' : 'Be the first to add a timing.',
        detailLine: hasPct
            ? `${fmt(segments)} skip times  ·  ${fmt(withTimings)} of ${fmt(tracked)} episodes timed`
            : hasCount
                ? 'Timed by the people who watch.'
                : 'Every timing on IntroHater is added by a viewer.',
        footerLine: 'introhater.com/show/' + (identity.canonicalId || '')
    };
}

// The og:description line for a show page, in the same three
// states as the card, so a shared link reads the same in text
// as it does in the image.
function describeShow(identity, coverage) {
    const model = buildCardModel(identity, coverage);
    if (model.state === 'pct') {
        return `${model.title} on IntroHater: ${model.pct}% of its episodes are timed, ${fmt(model.segments)} skip times in all. See what is timed and what is still missing.`;
    }
    if (model.state === 'count') {
        return `${model.title} on IntroHater: ${model.bigText} skip times, timed by the people who watch. See the timings and what is still missing.`;
    }
    return `${model.title} on IntroHater: not timed yet. Be the first to add a timing.`;
}

async function fetchPoster(imdbId, dir) {
    if (!imdbId) return null;
    const urls = [
        `https://images.metahub.space/poster/medium/${imdbId}/img.jpg`,
        `https://images.metahub.space/poster/medium/${imdbId}/img`
    ];
    for (const url of urls) {
        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: 4500,
                maxContentLength: 4 * 1024 * 1024,
                headers: { 'User-Agent': 'IntroHater OG card generator' },
                validateStatus: (s) => s === 200
            });
            const buf = Buffer.from(res.data);
            if (buf.length < 2000) continue;
            const file = path.join(dir, 'poster.img');
            fs.writeFileSync(file, buf);
            return file;
        } catch (e) { /* try the next form, then the fallback tile */ }
    }
    return null;
}

function runFfmpeg(args, dir) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        let err = '';
        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            reject(new Error('ffmpeg timed out'));
        }, 12000);
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.stderr.on('data', (c) => { err += c.toString().slice(-2000); });
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error('ffmpeg exited ' + code + ': ' + err.slice(-400)));
        });
    });
}

// One drawtext per string, each fed by a text file so no title
// can ever break the filter graph's escaping, and expansion off
// so a title containing %{...} stays literal text.
function drawtext(font, size, color, x, y, textFileIdx) {
    return `drawtext=fontfile=${font}:textfile=t${textFileIdx}.txt:expansion=none:fontsize=${size}:fontcolor=${color}:x=${x}:y=${y}`;
}

async function generateCard(model) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-og-'));
    try {
        const texts = [];
        const dt = (font, size, color, x, y, text) => {
            texts.push(String(text));
            return drawtext(font, size, color, x, y, texts.length - 1);
        };

        const posterPath = await fetchPoster(model.posterImdbId, dir);
        const hasLogo = fs.existsSync(LOGO_PATH);

        const inputs = ['-f', 'lavfi', '-i', `color=c=0xf7f4ee:s=${CARD_W}x${CARD_H}:r=1`];
        let posterIdx = -1;
        let logoIdx = -1;
        if (posterPath) { posterIdx = 1; inputs.push('-i', posterPath); }
        if (hasLogo) { logoIdx = posterIdx === 1 ? 2 : 1; inputs.push('-i', LOGO_PATH); }

        // The graph is a ladder of labeled chains: base, then the
        // poster (or its fallback tile), then the mark, then one
        // chain of drawtext calls and the amber foot strip.
        const steps = ['[0:v]format=rgb24[base]'];
        let cur = 'base';
        let n = 0;
        const next = (label) => { const l = label || ('s' + (++n)); const prev = cur; cur = l; return prev; };
        if (posterIdx > -1) {
            steps.push(`[${posterIdx}:v]scale=${POSTER_W}:${POSTER_H}:force_original_aspect_ratio=increase,crop=${POSTER_W}:${POSTER_H},pad=${POSTER_W + 6}:${POSTER_H + 6}:3:3:color=0xe3ded4,format=rgb24[poster]`);
            const prev = next('withposter');
            steps.push(`[${prev}][poster]overlay=${POSTER_X - 3}:${POSTER_Y - 3}[${cur}]`);
        } else {
            // Fallback tile: the poster's slot in paper tones with
            // the show's initials, the same fallback the rails use.
            const prev = next('withtile');
            steps.push(`[${prev}]drawbox=x=${POSTER_X}:y=${POSTER_Y}:w=${POSTER_W}:h=${POSTER_H}:color=0xefe9da:t=fill,drawtext=fontfile=${FONT_BLACK}:textfile=t${texts.length}.txt:expansion=none:fontsize=110:fontcolor=0xb97f14:x=${POSTER_X}+(${POSTER_W}-text_w)/2:y=${POSTER_Y}+(${POSTER_H}-text_h)/2[${cur}]`);
            texts.push(model.initials);
        }
        if (logoIdx > -1) {
            steps.push(`[${logoIdx}:v]scale=84:84[logo]`);
            const prev = next('withlogo');
            steps.push(`[${prev}][logo]overlay=64:48[${cur}]`);
        }

        const textSteps = [];
        textSteps.push(dt(FONT_BLACK, 40, '0x1d1a16', 168, 68, 'IntroHater'));
        const wrapped = wrapTitle(model.title);
        wrapped.lines.forEach((line, i) => {
            textSteps.push(dt(FONT_BLACK, wrapped.size, '0x1d1a16', TEXT_X, 168 + Math.round(i * wrapped.size * 1.14), line));
        });
        const metaY = 168 + Math.round(wrapped.lines.length * wrapped.size * 1.14) + 16;
        textSteps.push(dt(FONT_SEMIBOLD, 29, '0x6f6a61', TEXT_X, metaY, model.metaLine));
        textSteps.push(dt(FONT_BLACK, model.bigSize, model.timed ? '0xb97f14' : '0x1d1a16', TEXT_X, 388, model.bigText));
        textSteps.push(dt(FONT_SEMIBOLD, 30, '0x1d1a16', TEXT_X, 388 + model.bigSize + 14, model.bigLabel));
        textSteps.push(dt(FONT_REGULAR, 28, '0x6f6a61', TEXT_X, 388 + model.bigSize + 58, model.detailLine));
        textSteps.push(dt(FONT_MONO, 23, '0x6f6a61', TEXT_X, 578, model.footerLine));
        steps.push(`[${cur}]` + textSteps.join(',') + ',drawbox=x=0:y=622:w=1200:h=8:color=0xe3a93c:t=fill[vout]');

        texts.forEach((t, i) => fs.writeFileSync(path.join(dir, `t${i}.txt`), t, 'utf8'));

        const args = [
            '-hide_banner', '-loglevel', 'error', '-y',
            ...inputs,
            '-filter_complex', steps.join(';'),
            '-map', '[vout]', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', 'pipe:1'
        ];
        // drawtext textfile paths are relative to the process cwd;
        // run inside the job dir so the graph stays path-clean.
        const png = await runFfmpeg(args, dir);
        if (!png || png.length < 5000) throw new Error('card render came back empty');
        return png;
    } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* temp dir cleanup is best-effort */ }
    }
}

async function getShowCard(identity) {
    const key = identity.canonicalId;
    const hit = cache.get(key);
    if (hit) return hit;
    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
        let coverage = null;
        if (identity.imdbId) {
            try {
                const skipService = require('./skip-service');
                coverage = await skipService.getShowCoverageFull(identity.imdbId);
            } catch (e) {
                log.warn({ err: e.message, id: key }, 'OG card: coverage read failed');
            }
        }
        const model = buildCardModel(identity, coverage);
        const png = await generateCard(model);
        cache.set(key, png);
        return png;
    })();
    inflight.set(key, job);
    try {
        return await job;
    } finally {
        inflight.delete(key);
    }
}

module.exports = { getShowCard, generateCard, buildCardModel, describeShow, wrapTitle, textWidthEm, FONT_DIR };
