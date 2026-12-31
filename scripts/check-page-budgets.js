// Page weight budgets (arm136, item 5): the polish passes
// made the pages richer release after release, and nothing
// watched the scale. This check measures each budgeted page
// the way a browser first receives it: the HTML document plus
// every same-origin asset the document references (stylesheets,
// scripts, icons, images, video), each counted at its gzip
// size, plus the font files the fonts stylesheet names.
// External assets (Metahub posters above all) are not counted:
// they are lazy, shared across pages, and not this site's
// bytes to budget. Assets a page loads later at runtime (the
// player's codec libraries, artwork fetched by islands) are
// likewise outside the document budget; the budget guards the
// document and its declared set, which is what every page view
// pays up front.
//
// arm139: the homepage hero is a film again (the owner's call,
// superseding the arm133 interactive demo), so video is a
// measured type: a page's video sources count at gzip size,
// and the video element's poster counts with them, as part of
// the film's weight. Only the homepage carries video; its
// budget rose by exactly that measured allowance (see the note
// in page-budgets.json). A browser streams one of the two
// encodes, not both; counting both is the conservative
// ceiling, the same treatment the font subsets get.
//
// arm140: the film is removed whole and the hero is a drawn
// animation in the page markup and styles, so no page carries
// video and the home video allowance is gone; the type stays
// measurable here in case a page ever ships a film again.
//
// Budgets live in scripts/page-budgets.json, set from the
// measured arm136 build plus a stated headroom (see that
// file's note). The check runs offline against the built site
// in dist/: CI builds first (npm run build) and the unit suite
// then enforces the budgets; `npm run check:budgets` runs it
// standalone. A breach fails the check and names the page, the
// type, the measured size, and the budget.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DIST = path.join(ROOT, 'dist');
const DEFAULT_BUDGETS = path.join(__dirname, 'page-budgets.json');

function typeOf(ref) {
    const p = ref.split('?')[0].toLowerCase();
    if (p.endsWith('.css')) return 'css';
    if (p.endsWith('.js') || p.endsWith('.mjs')) return 'js';
    if (p.endsWith('.woff2') || p.endsWith('.woff') || p.endsWith('.ttf') || p.endsWith('.otf')) return 'font';
    if (/\.(mp4|webm|mov|m4v)$/.test(p)) return 'video';
    if (/\.(png|jpe?g|svg|ico|webp|avif|gif)$/.test(p)) return 'img';
    return 'other';
}

function gzipSize(buf) {
    return zlib.gzipSync(buf).length;
}

function readDistFile(distRoot, ref) {
    const clean = ref.split('?')[0].split('#')[0];
    const file = path.join(distRoot, decodeURIComponent(clean));
    if (!file.startsWith(distRoot)) return null;
    try {
        return fs.readFileSync(file);
    } catch {
        return null;
    }
}

// Measure one built page: its document plus its referenced
// same-origin set. Returns per-type gzip totals and the asset
// list, or null when the page file is absent.
function measurePage(distRoot, pageFile) {
    const htmlBuf = readDistFile(distRoot, '/' + pageFile);
    if (!htmlBuf) return null;
    const totals = { html: gzipSize(htmlBuf), css: 0, js: 0, img: 0, font: 0, video: 0, other: 0 };
    const assets = [];
    const seen = new Set();
    const html = htmlBuf.toString('utf8');
    // Queue entries carry a forced type for the one reference
    // whose extension does not tell its story: a video element's
    // poster is a still image by extension, but it is part of
    // the film's weight, so the poster attribute's file counts
    // as video (arm139).
    const queue = [];
    for (const m of html.matchAll(/(href|src|poster)="([^"#]+)"/g)) {
        if (m[2].startsWith('/')) queue.push({ ref: m[2], force: m[1] === 'poster' ? 'video' : null });
    }
    while (queue.length) {
        const item = queue.shift();
        const ref = item.ref;
        if (seen.has(ref)) continue;
        seen.add(ref);
        const type = item.force || typeOf(ref);
        if (type === 'other') continue;
        const buf = readDistFile(distRoot, ref);
        if (!buf) continue;
        const size = gzipSize(buf);
        totals[type] += size;
        assets.push({ ref, type, size });
        if (type === 'css' && ref.split('?')[0].endsWith('fonts.css')) {
            for (const m of buf.toString('utf8').matchAll(/url\(([^)]+)\)/g)) {
                let fu = m[1].replace(/["']/g, '');
                if (fu.startsWith('/')) queue.push({ ref: fu, force: null });
                else if (!fu.startsWith('http') && !fu.startsWith('data:')) {
                    queue.push({ ref: ref.split('?')[0].slice(0, ref.lastIndexOf('/') + 1) + fu, force: null });
                }
            }
        }
    }
    const total = Object.values(totals).reduce((a, b) => a + b, 0);
    return { ...totals, total, assets };
}

function loadBudgets(budgetsPath) {
    return JSON.parse(fs.readFileSync(budgetsPath || DEFAULT_BUDGETS, 'utf8'));
}

// Returns { measured, violations } where each violation is
// { page, type, measured, budget }. Pages whose built file is
// missing are skipped and reported in `missing`, so a tree
// without a build does not fail spuriously; CI always builds
// first, so there the full set is enforced.
function checkBudgets(distRoot, budgets) {
    const measured = {};
    const missing = [];
    const violations = [];
    for (const [name, cfg] of Object.entries(budgets.pages)) {
        const m = measurePage(distRoot, cfg.file);
        if (!m) {
            missing.push(name);
            continue;
        }
        measured[name] = m;
        for (const type of ['html', 'css', 'js', 'img', 'font', 'video', 'total']) {
            const budget = cfg.budget[type];
            if (typeof budget === 'number' && m[type] > budget) {
                violations.push({ page: name, type, measured: m[type], budget });
            }
        }
    }
    return { measured, missing, violations };
}

function formatKb(n) {
    return (n / 1024).toFixed(1) + ' KB';
}

function main() {
    const args = process.argv.slice(2);
    const distRoot = args.includes('--dist')
        ? path.resolve(args[args.indexOf('--dist') + 1])
        : DEFAULT_DIST;
    const budgets = loadBudgets();
    const { measured, missing, violations } = checkBudgets(distRoot, budgets);
    for (const [name, m] of Object.entries(measured)) {
        const b = budgets.pages[name].budget;
        console.log(
            `${name.padEnd(10)} html ${formatKb(m.html)}/${formatKb(b.html)}`
            + `  css ${formatKb(m.css)}/${formatKb(b.css)}`
            + `  js ${formatKb(m.js)}/${formatKb(b.js)}`
            + `  img ${formatKb(m.img)}/${formatKb(b.img)}`
            + `  font ${formatKb(m.font)}/${formatKb(b.font)}`
            + (typeof b.video === 'number' ? `  video ${formatKb(m.video)}/${formatKb(b.video)}` : '')
            + `  total ${formatKb(m.total)}/${formatKb(b.total)}`,
        );
    }
    for (const name of missing) console.log(`${name.padEnd(10)} not built, skipped`);
    if (violations.length) {
        for (const v of violations) {
            console.error(`BUDGET BREACH ${v.page} ${v.type}: measured ${v.measured} B, budget ${v.budget} B`);
        }
        process.exit(1);
    }
    console.log('All page budgets hold.');
}

if (require.main === module) main();

module.exports = { measurePage, checkBudgets, loadBudgets, typeOf, DEFAULT_DIST, DEFAULT_BUDGETS };
