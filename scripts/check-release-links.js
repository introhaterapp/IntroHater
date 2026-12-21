// Release-link smoke check: every GitHub release URL referenced by the
// homepage or the README must resolve. A renamed release asset 404s
// silently for users - this is the check that catches it (the Kodi zip
// shipped with a wrong filename once). Run: node scripts/check-release-links.js
const fs = require('fs');

const FILES = ['docs/index.html', 'README.md'];
const URL_RE = /https:\/\/github\.com\/introhaterapp\/IntroHater\/releases\/[^\s"'<>)\]]+/g;

async function main() {
    const urls = new Set();
    for (const file of FILES) {
        const text = fs.readFileSync(file, 'utf8');
        for (const m of text.matchAll(URL_RE)) urls.add(m[0]);
    }
    if (urls.size === 0) {
        console.error('No release URLs found - the extractor or the pages changed.');
        process.exit(1);
    }
    let failed = 0;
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
    console.log(`\nAll ${urls.size} release links OK.`);
}

main();
