// Homepage demo (arm119 to arm132: a trimmed video loop;
// arm133: retired). The loop and its poster are gone from
// web/public/media, replaced by the interactive skip demo in
// index.astro: a working model of a skip that weighs a few
// kilobytes instead of a 1.4 MB autoplay file. This file's old
// pin (the trimmed clip's running time, read from its mvhd
// atom) is superseded by the retirement; what it pins now is
// that the retirement is real and the model stands in its
// place. The demo's own pins live in
// arm133-leftover-fixes.test.js.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('homepage demo (arm133: the video loop is retired)', () => {
    test('the clip and its poster no longer ship', () => {
        expect(fs.existsSync(path.join(root, 'web', 'public', 'media', 'intro-skip-demo.mp4'))).toBe(false);
        expect(fs.existsSync(path.join(root, 'web', 'public', 'media', 'intro-skip-demo-poster.jpg'))).toBe(false);
    });

    test('the hero carries the interactive skip demo instead', () => {
        const indexAstro = read('web/src/pages/index.astro');
        expect(indexAstro).toContain('class="skip-demo"');
        expect(indexAstro).not.toContain('intro-skip-demo');
        expect(indexAstro).not.toContain('<video');
    });
});
