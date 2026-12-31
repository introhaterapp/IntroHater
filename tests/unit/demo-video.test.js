// Homepage hero film (arm119 to arm132: a trimmed video loop;
// arm133: an interactive model; arm139: a stock film in the
// player's own frame, the owner's direct call). The arm133
// model is removed whole: markup, script, and styles. What
// stands in the hero now is a short stock film ("Couple
// Laughing While Watching" by Tima Miroshnichenko, Pexels
// License) dressed as the shipped player, with one intro
// marked on its seek bar that prompts, skips, and lands the
// player's toast. These pins hold the film's files, the
// player's language in the markup and styles, the behavior
// rules, and the removal of the model. The arm119 clip stays
// retired.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const indexAstro = read('web/src/pages/index.astro');
const css = read('web/src/styles/global.css');

describe('homepage hero film (arm139)', () => {
    test('the film and its poster ship in web/public/media', () => {
        for (const f of ['hero-player.mp4', 'hero-player.webm', 'hero-player-poster.jpg']) {
            expect(fs.existsSync(path.join(root, 'web', 'public', 'media', f))).toBe(true);
        }
    });

    test('the arm119 clip stays retired', () => {
        expect(fs.existsSync(path.join(root, 'web', 'public', 'media', 'intro-skip-demo.mp4'))).toBe(false);
        expect(fs.existsSync(path.join(root, 'web', 'public', 'media', 'intro-skip-demo-poster.jpg'))).toBe(false);
        expect(indexAstro).not.toContain('intro-skip-demo');
    });

    test('the hero carries the film, poster first, muted and looping', () => {
        expect(indexAstro).toContain('class="hero-video"');
        expect(indexAstro).toContain('poster="/media/hero-player-poster.jpg"');
        expect(indexAstro).toContain('src="/media/hero-player.webm"');
        expect(indexAstro).toContain('src="/media/hero-player.mp4"');
        expect(indexAstro).toMatch(/<video[^>]*preload="metadata"[^>]*muted[^>]*loop[^>]*playsinline/);
        // The script owns the play call, so a reduced-motion
        // visitor is never handed motion before it can run.
        expect(indexAstro).not.toMatch(/<video[^>]*autoplay/);
    });

    test('the credits ride in the hero comment', () => {
        expect(indexAstro).toContain('Couple Laughing While Watching');
        expect(indexAstro).toContain('Tima Miroshnichenko');
        expect(indexAstro).toContain('https://www.pexels.com/video/couple-laughing-while-watching-6336590/');
        expect(indexAstro).toContain('Pexels License');
    });

    test('the controls speak the player language', () => {
        expect(indexAstro).toContain('data-hv-prompt');
        expect(indexAstro).toContain('Skip intro? ~0:06');
        expect(indexAstro).toContain('data-hv-toast');
        expect(indexAstro).toContain('Intro skipped');
        expect(indexAstro).toContain('data-hv-undo');
        expect(indexAstro).toContain('data-hv-back');
        expect(indexAstro).toContain('data-hv-fwd');
        expect(css).toContain('.hero-video');
        expect(css).toMatch(/\.hero-video \{[^}]*aspect-ratio: 16 \/ 9/);
        expect(css).toContain('.hv-prompt');
        expect(css).toContain('.hv-toast');
    });

    test('the intro is marked at 0:08 to 0:14 and the auto-skip beat sits inside it', () => {
        expect(indexAstro).toContain('INTRO_START = 8, INTRO_END = 14, AUTO_AT = 11');
    });

    test('the readout rounds like the player fmtTime, and the hidden toggle glyph stays hidden', () => {
        expect(indexAstro).toContain('Math.max(0, Math.round(v))');
        // The base sheet paints svg as block, which outranks
        // the UA [hidden] rule; without this rule both toggle
        // glyphs would paint at once (seen in the first
        // after-arm139 render and fixed in this release).
        expect(css).toContain('.hv-btn svg[hidden] { display: none; }');
    });

    test('reduced motion gets the poster and a play button, never autoplay', () => {
        expect(indexAstro).toContain('prefers-reduced-motion: reduce');
        expect(indexAstro).toContain('data-hv-bigplay');
    });

    test('the film pauses off screen and on a hidden tab', () => {
        expect(indexAstro).toContain('IntersectionObserver');
        expect(indexAstro).toContain('visibilitychange');
    });

    test('the arm133 model is gone, markup, script, and styles', () => {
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
