// Homepage hero (arm119 to arm132: a video loop; arm133: an
// interactive model; arm139: a stock film in the player's own
// frame; arm140: a drawn animation). The arm139 film is removed
// whole: files, markup, script, and styles. What stands in the
// hero now is "Nine Lives", the Astra lane's concept from the
// owner's three-lane hero round (Dec 31, 2026), picked after
// Claude web re-judged the round on rendered frames. Its 8.4
// second choreography is ported from the concept's script
// driver to CSS keyframes, so no JavaScript animates the hero
// and no video file ships. These pins hold the drawing, the
// port, the reduced-motion still, and the removals.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const indexAstro = read('web/src/pages/index.astro');
const css = read('web/src/styles/global.css');

describe('homepage hero animation (arm140)', () => {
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

    test('the hero carries the drawn Nine Lives SVG in the same frame', () => {
        expect(indexAstro).toContain('class="hero-anim"');
        expect(indexAstro).toContain('viewBox="0 0 972 548"');
        expect(indexAstro).toContain('IntroHater skips the opening titles of Nine Lives');
        expect(indexAstro).toContain('id="ha-notice"');
        expect(indexAstro).toContain('id="ha-playhead"');
        expect(indexAstro).toContain('mask="url(#ha-wipe)"');
        expect(indexAstro).toContain('mask="url(#ha-iris)"');
        expect(css).toMatch(/\.hero-anim \{[^}]*aspect-ratio: 16 \/ 9/);
    });

    test('the badge tells the story: Skip intro, then Intro skipped', () => {
        expect(indexAstro).toContain('Skip intro');
        expect(indexAstro).toContain('Intro skipped');
        expect(css).toContain('@keyframes ha-notice');
        expect(css).toContain('@keyframes ha-wipe');
        expect(css).toContain('@keyframes ha-playhead');
    });

    test('no script animates the hero: the motion is CSS only', () => {
        // The hero film's driver (arm139) is removed with the
        // film; what remains of the page's scripts is the
        // member strip and the rails, neither of which touches
        // the hero.
        expect(indexAstro).not.toContain('Hero film (arm139)');
        expect(indexAstro).not.toContain('requestAnimationFrame');
        expect(css).toContain('animation: ha-titles 8.4s infinite');
        expect(css).toContain('animation: ha-cat 8.4s infinite');
    });

    test('reduced motion rests on the designed still, by media query alone', () => {
        const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
        expect(block).toContain('.hero-anim * { animation: none !important; }');
        // The still is the split moment: wipe half-swept, badge
        // landed on Intro skipped, the cat mid-reveal.
        expect(block).toContain('.ha-wipe { transform: translateX(600px); }');
        expect(block).toContain('.ha-notice { transform: translate(551px, 340px) scale(1.034); }');
        expect(block).toContain('.ha-before { opacity: 0; }');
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
