#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LEGACY = path.join(ROOT, 'web', 'src', 'legacy');
const PAGES = path.join(ROOT, 'web', 'src', 'pages');
const manifest = JSON.parse(fs.readFileSync(path.join(LEGACY, 'manifest.json'), 'utf8'));

const islands = new Set(['stremio', 'contribute', 'review', 'profile', 'api-keys', 'admin', 'admin-keys', 'admin-analytics']);
const helpers = new Set(['stremio', 'contribute', 'review', 'profile', 'leaderboard', 'api', 'api-keys']);
const skipCss = new Set(['faq']);
const darkCss = {
    'admin-analytics': true
};

function pageSource(name) {
    const meta = manifest[name];
    const cssFile = path.join(LEGACY, `${name}.css`);
    // Legacy page CSS still carries the old light palette. Cinema Dark
    // lives in global.css, so only layout-only admin rules are kept.
    const hasCss = name === 'admin' && fs.existsSync(cssFile);
    const script = fs.existsSync(path.join(ROOT, 'web', 'public', 'js', 'pages', `${name}.js`));
    const island = islands.has(name);
    const robots = meta.robots ? `\n    robots="${meta.robots}"` : '';
    const extra = hasCss ? `\n    extraCss={css}` : (darkCss[name] ? '' : '');
    const imports = [
        `import BaseLayout from '../layouts/BaseLayout.astro';`,
        `import body from '../legacy/${name}.html?raw';`
    ];
    if (hasCss) imports.push(`import css from '../legacy/${name}.css?raw';`);
    if (island) imports.push(`import PageIsland from '../islands/PageIsland.tsx';`);

    const wrapOpen = island ? `<PageIsland client:load name="${name}">` : '';
    const wrapClose = island ? `</PageIsland>` : '';
    const scripts = [];
    if (helpers.has(name) || script) {
        scripts.push(`<Fragment slot="scripts">`);
        if (script && name !== 'faq' && name !== 'catalog') {
            scripts.push(`    <script is:inline defer src="/js/pages/${name}.js"></script>`);
        }
        scripts.push(`</Fragment>`);
    }

    return `---
${imports.join('\n')}
---
<BaseLayout
    title=${JSON.stringify(meta.title)}
    description=${JSON.stringify(meta.description || 'IntroHater')}${robots}${extra}
>
    ${wrapOpen}
    <div class="legacy-page" set:html={body} />
    ${wrapClose}
    ${scripts.join('\n    ')}
</BaseLayout>
`;
}

for (const name of Object.keys(manifest)) {
    if (name === 'catalog' || name === 'faq' || name === '404') continue;
    const file = name === '404' ? '404.astro' : `${name}.astro`;
    fs.writeFileSync(path.join(PAGES, file), pageSource(name));
    console.log('wrote', file);
}
