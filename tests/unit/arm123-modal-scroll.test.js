// arm123: dialog scroll mechanics. The owner's phone screenshot
// showed the contribute submit dialog cut off at both ends on
// mobile with no way to scroll to the top: the panel was capped in
// vh (the layout viewport, taller than the visible screen while
// mobile browser chrome is up), the panel itself was the scroll
// region so its corner close button scrolled away, and nothing
// stopped the page behind from scrolling. These tests pin the
// shipped-source side of the fix; the rendered side is proven in
// the after-arm123 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const playerCss = read('web/src/player/player.css');
const siteJs = read('web/public/js/site.js');
const contributeHtml = read('web/src/legacy/contribute.html');
const profileHtml = read('web/src/legacy/profile.html');

function ruleFor(selector, source) {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = (source || css).match(new RegExp(esc + '\\s*\\{[^}]*\\}'));
    return m ? m[0] : null;
}

describe('arm123: dialogs fit the visible viewport', () => {
    test('the modal overlay is sized to the dynamic viewport', () => {
        const rule = ruleFor('.modal');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/height:\s*100dvh/);
        expect(rule).toMatch(/overscroll-behavior:\s*contain/);
    });

    test('dialog panels are capped in dvh, with the vh fallback kept', () => {
        const rule = ruleFor('.modal-content, .premium-modal');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/max-height:\s*90vh/);
        expect(rule).toMatch(/max-height:\s*calc\(100dvh - 40px\)/);
    });

    test('the player backdrop is sized to the dynamic viewport too', () => {
        const rule = ruleFor('.ihp .modalBack', playerCss);
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/height:\s*100dvh/);
    });

    test('the API keys dialog panels are capped and scrollable', () => {
        const rule = ruleFor('#modal-container > .glass-panel, #success-modal > .glass-panel');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/max-height:\s*calc\(100dvh - 40px\)/);
        expect(rule).toMatch(/overflow-y:\s*auto/);
    });
});

describe('arm123: the close button cannot scroll away', () => {
    test('premium panels are a non-scrolling frame', () => {
        // The standalone rule, not the combined .modal-content, .premium-modal one.
        const m = css.match(/(?:^|\n)\.premium-modal\s*\{[^}]*\}/);
        const rule = m ? m[0] : null;
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/display:\s*flex/);
        expect(rule).toMatch(/overflow:\s*hidden/);
    });

    test('the inner scroll region carries the scrolling', () => {
        const rule = ruleFor('.modal-scroll');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/overflow-y:\s*auto/);
        expect(rule).toMatch(/min-height:\s*0/);
    });

    test.each([
        ['contribute submit', contributeHtml, 'closeSubmitX'],
        ['profile refine', profileHtml, 'closeRefineX']
    ])('the %s dialog wraps its form in .modal-scroll', (_name, html, closeId) => {
        const btn = html.indexOf(`id="${closeId}"`);
        const wrap = html.indexOf('class="modal-scroll"');
        expect(btn).toBeGreaterThan(-1);
        expect(wrap).toBeGreaterThan(btn);
    });

    test('the profile login overlay panel anchors its close button', () => {
        const rule = ruleFor('.login-overlay-panel');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/position:\s*relative/);
    });
});

describe('arm123: the page behind a dialog cannot scroll', () => {
    test('the body lock class fixes the body in place', () => {
        const rule = ruleFor('body.scroll-locked');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/position:\s*fixed/);
    });

    test('the content layer lifts above the sticky header while locked', () => {
        const rule = ruleFor('body.scroll-locked .page-main');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/z-index:\s*60/);
    });

    test('site.js watches dialog open states and toggles the lock', () => {
        expect(siteJs).toMatch(/scroll-locked/);
        expect(siteJs).toMatch(/MutationObserver/);
        expect(siteJs).toMatch(/anyDialogOpen/);
        // The offset is saved on lock and restored on unlock.
        expect(siteJs).toMatch(/window\.scrollTo\(0, savedY\)/);
    });
});
