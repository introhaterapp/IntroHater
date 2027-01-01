// Homepage hero (arm119 to arm132: a video loop; arm133: an
// interactive model; arm139: a stock film in the player's own
// frame; arm140: a drawn animation, "Nine Lives"; arm142: a
// drawn animation, "The Stylus Vault"). The arm139 film stayed
// removed whole in arm140 and stays removed: files, markup,
// script, and styles. Nine Lives (arm140) is now replaced whole
// in its turn: the owner cooled on it and picked "The Stylus
// Vault", the Gemini lane's entry from hero concept round 2
// (Dec 31, 2026), the same day. A brass record needle playhead
// rides three noisy repeating intro film frames, lifts off, and
// arcs into the calm widescreen show; the Intro skipped stamp
// lands at 42 percent of the 8 second loop and holds to 84
// percent, about 3.4 seconds. The concept is pure CSS, so no
// JavaScript animates the hero and no video file ships. These
// pins hold the drawing, the port, the reduced-motion still,
// and the removals.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const indexAstro = read('web/src/pages/index.astro');
const css = read('web/src/styles/global.css');

describe('homepage hero animation (arm142)', () => {
    test('the film files are gone and nothing references them', () => {
        for (const f of ['hero-player.mp4', 'hero-player.webm', 'hero-player-poster.jpg']) {
            expect(fs.existsSync(path.join(root, 'web', 'public', 'media', f))).toBe(false);
        }
        expect(indexAstro).not.toContain('hero-player');
        expect(indexAstro).not.toContain('heroVideo');
        expect(indexAstro).not.toContain('data-hv-');
        expect(indexAstro).not.toContain('<video');
    });

    test('the arm119 clip stays retired', () => {
        expect(fs.existsSync(path.join(root, 'web', 'public', 'media', 'intro-skip-demo.mp4'))).toBe(false);
        expect(indexAstro).not.toContain('intro-skip-demo');
    });

    test('the hero carries the drawn Stylus Vault SVG in the same frame', () => {
        expect(indexAstro).toContain('class="hero-anim"');
        expect(indexAstro).toContain('viewBox="0 0 486 274"');
        expect(indexAstro).toContain('id="svName"');
        expect(indexAstro).toContain('id="svDesc"');
        // The payoff pill group, the needle group, the intro
        // filmstrip frames, and the widescreen show frame.
        expect(indexAstro).toContain('class="sv-payoff-pill"');
        expect(indexAstro).toContain('class="sv-ph-vis"');
        expect(indexAstro).toContain('url(#sv-clip-f1)');
        expect(indexAstro).toContain('url(#sv-clip-show)');
        expect(css).toMatch(/\.hero-anim \{[^}]*aspect-ratio: 16 \/ 9/);
    });

    test('Nine Lives is gone: no ha- artwork, keyframes, or 972 by 548 viewBox', () => {
        expect(indexAstro).not.toContain('ha-notice');
        expect(indexAstro).not.toContain('ha-playhead');
        expect(indexAstro).not.toContain('viewBox="0 0 972 548"');
        expect(css).not.toContain('@keyframes ha-');
        expect(css).not.toContain('.ha-');
    });

    test('the stamp says Intro skipped and holds at least 2 seconds', () => {
        expect(indexAstro).toContain('Intro skipped');
        expect(css).toContain('@keyframes sv-pill-hold');
        const pill = css.match(/@keyframes sv-pill-hold \{([\s\S]*?)\n\}/)[1];
        const full = [...pill.matchAll(/(\d+(?:\.\d+)?)%\s*\{[^}]*opacity: 1/g)].map((x) => parseFloat(x[1]));
        const dwell = ((Math.max(...full) - Math.min(...full)) / 100) * 8;
        expect(dwell).toBeGreaterThanOrEqual(2);
        expect(dwell).toBeCloseTo(3.36, 2);
    });

    test('no script animates the hero: the motion is CSS only', () => {
        expect(indexAstro).not.toContain('Hero film (arm139)');
        expect(indexAstro).not.toContain('requestAnimationFrame');
        expect(css).toContain('animation: sv-ph-x-move 8s');
        expect(css).toContain('animation: sv-pill-hold 8s');
    });

    test('reduced motion rests on the designed still, by media query alone', () => {
        const heroBlock = css.slice(css.indexOf('/* The drawn hero (arm142'), css.indexOf('/* The row tops its children'));
        const media = heroBlock.slice(heroBlock.indexOf('@media (prefers-reduced-motion: reduce)'));
        expect(media).toContain('.hero-anim * { animation: none !important;');
        // The still is the settled frame: stamp showing, needle
        // landed in the show, intro veiled, show veil lifted.
        expect(media).toContain('.sv-payoff-pill');
        expect(media).toContain('opacity: 1');
        expect(media).toContain('.sv-intro-veil');
        expect(media).toContain('opacity: 0.62');
        expect(media).toContain('.sv-show-veil');
    });

    test('the film styles and the arm133 model stay gone', () => {
        expect(css).not.toContain('.hero-video');
        expect(css).not.toContain('.hv-');
        expect(indexAstro).not.toContain('skip-demo');
        expect(indexAstro).not.toContain('skipDemo');
        expect(css).not.toContain('.skip-demo');
        expect(css).not.toContain('.sd-');
    });

    test('the rest of the hero is untouched: headline, buttons, beta tag, caption, search', () => {
        expect(indexAstro).toContain('<h1>Skip the intro. Get to the show.</h1>');
        expect(indexAstro).toContain('beta-corner-tag');
        expect(indexAstro).toContain('<p class="hero-cta-note">Your files never leave your device.</p>');
        expect(indexAstro).toContain('data-ih-search');
    });
});
