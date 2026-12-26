#!/usr/bin/env node
/**
 * One-shot extractor: pull page bodies, inline styles, and inline scripts
 * out of the hand-maintained docs/*.html files so Astro pages can wrap them
 * in the shared layout. Safe to re-run.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const LEGACY = path.join(ROOT, 'web', 'src', 'legacy');
const SCRIPTS = path.join(ROOT, 'web', 'public', 'js', 'pages');

const PAGES = [
    'configure', 'stremio', 'catalog', 'contribute', 'review', 'profile',
    'leaderboard', 'faq', 'api', 'api-keys', 'privacy', 'terms',
    'admin', 'admin-keys', 'admin-analytics', '404'
];

function rootRelative(html) {
    return html
        .replace(/\b(href|src)=["'](?!https?:|\/|#|mailto:|stremio:|data:)([^"']+)["']/gi, (_, attr, url) => {
            const clean = url.replace(/^\.\//, '');
            return `${attr}="/${clean}"`;
        })
        .replace(/url\((['"]?)(?!https?:|\/|data:)([^'")]+)\1\)/gi, (_, q, url) => `url(${q}/${url}${q})`);
}

function meta(html, name) {
    const re = new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']+)["']`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+name=["']${name}["']`, 'i');
    return (html.match(re) || html.match(re2) || [])[1] || '';
}

function titleOf(html) {
    return ((html.match(/<title>([^<]*)<\/title>/i) || [])[1] || 'IntroHater').trim();
}

function stylesOf(html) {
    const styles = [];
    const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
    let m;
    while ((m = re.exec(html))) styles.push(m[1].trim());
    return styles.join('\n\n');
}

function inlineScripts(html) {
    const scripts = [];
    const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
        const body = m[1].trim();
        if (body) scripts.push(body);
    }
    return scripts;
}

function stripChrome(html) {
    let body = html;
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    if (bodyMatch) body = bodyMatch[1];

    body = body.replace(/<header[\s\S]*?<\/header>/gi, '');
    body = body.replace(/<div class="topbar"[\s\S]*?<\/div>/gi, '');
    body = body.replace(/<nav class="menu-panel"[\s\S]*?<\/nav>/gi, '');
    body = body.replace(/<footer[\s\S]*?<\/footer>/gi, '');
    body = body.replace(/<script[\s\S]*?<\/script>/gi, '');
    body = body.replace(/<link[^>]+jquery[^>]*>/gi, '');
    body = body.replace(/<link[^>]+datatables[^>]*>/gi, '');
    return body.trim();
}

function main() {
    fs.mkdirSync(LEGACY, { recursive: true });
    fs.mkdirSync(SCRIPTS, { recursive: true });

    const manifest = {};
    for (const name of PAGES) {
        const file = path.join(DOCS, `${name}.html`);
        const html = fs.readFileSync(file, 'utf8');
        const body = rootRelative(stripChrome(html));
        const styles = rootRelative(stylesOf(html));
        const scripts = inlineScripts(html).map(rootRelative);
        fs.writeFileSync(path.join(LEGACY, `${name}.html`), body + '\n');
        if (styles) fs.writeFileSync(path.join(LEGACY, `${name}.css`), styles + '\n');
        if (scripts.length) {
            const wrapped = scripts.map((s, i) => `/* extracted from docs/${name}.html script ${i + 1} */\n${s}`).join('\n\n');
            fs.writeFileSync(path.join(SCRIPTS, `${name}.js`), wrapped + '\n');
        }
        manifest[name] = {
            title: titleOf(html),
            description: meta(html, 'description'),
            robots: meta(html, 'robots'),
            hasStyles: Boolean(styles),
            hasScripts: scripts.length > 0
        };
        console.log('extracted', name, manifest[name]);
    }
    fs.writeFileSync(path.join(LEGACY, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

main();
