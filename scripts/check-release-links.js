// Release-link smoke check: downloads in the homepage and README must
// ship with the site, or resolve when hosted on GitHub. A renamed release asset 404s
// silently for users - this is the check that catches it (the Kodi zip
// shipped with a wrong filename once). Run: node scripts/check-release-links.js
const fs = require('fs');
const path = require('path');
const DOWNLOAD_RE = /(?:href=["']|\]\()(?:(?:https:\/\/introhater\.com)?(\/downloads\/[^\s"'<>)\]]+))/g;
const FILES = ['web/src/pages/index.astro', 'README.md'];
const URL_RE = /https:\/\/github\.com\/introhaterapp\/IntroHater\/releases\/[^\s"'<>)\]]+/g;

async function main() {
    const urls = new Set();
    const downloads = new Set();
    for (const file of FILES) {
        const text = fs.readFileSync(file, 'utf8');
        for (const m of text.matchAll(URL_RE)) urls.add(m[0]);
        for (const m of text.matchAll(DOWNLOAD_RE)) downloads.add(m[1]);
    }
    if (downloads.size === 0 && urls.size === 0) {
        console.error('No release URLs found - the extractor or the pages changed.');
        process.exit(1);
    }
    let failed = 0;
    for (const url of downloads) {
        const file = path.join('docs', url);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        const ok = stat && stat.isFile() && stat.size > 0;
        console.log(ok ? 'bundled' : 'MISSING', url);
        if (!ok) failed++;
    }
    for (const url of urls) {
        let status;
        try {
            const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
            status = res.status;
        } catch (e) {
            status = 'ERROR ' + e.message;
        }
        console.log(status, url);
        if (status !== 200) failed++;
    }
    if (failed > 0) {
        console.error(`\n${failed} release link(s) broken.`);
        process.exit(1);
    }
    console.log(`\nAll ${downloads.size + urls.size} release links OK.`);
}

main();
