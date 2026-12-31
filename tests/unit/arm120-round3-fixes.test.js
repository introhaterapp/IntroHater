// Round 3 audit fixes (arm120). The signed-in layer rounds 1
// and 2 could not reach carried the round's real breakage: the
// Profile page's content shipped with no CSS at all (D1), the
// modal mechanism had no rule that could ever show a dialog
// (D2), disabled review buttons rendered as live amber CTAs
// (D3), and the header had no account presence in either state
// (M1). These tests pin the shipped-source side of each fix;
// the rendered side is proven in the after-arm120 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const header = read('web/src/components/SiteHeader.astro');
const headerJs = read('web/public/js/header.js');
const layout = read('web/src/layouts/BaseLayout.astro');
const profileJs = read('web/public/js/pages/profile.js');
const profileHtml = read('web/src/legacy/profile.html');
const apiKeysJs = read('web/public/js/pages/api-keys.js');
const showApp = read('web/src/islands/ShowApp.tsx');
const playerHome = read('web/src/player/components/Home.tsx');

function ruleFor(selector) {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(esc + '\\s*\\{[^}]*\\}'));
    return m ? m[0] : null;
}

describe('arm120: modal mechanism (D2)', () => {
    test('an .active modal is displayed as a flex overlay', () => {
        const rule = ruleFor('.modal.active');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/display:\s*flex/);
    });

    test('the base modal rule still hides inactive modals', () => {
        const rule = ruleFor('.modal');
        expect(rule).not.toBeNull();
        expect(rule).toMatch(/display:\s*none/);
    });
});

describe('arm120: profile page styling (D1)', () => {
    test.each(['.profile-header', '.profile-avatar', '.stat-grid', '.stat-card', '.badge-grid', '.badge-card'])(
        'global.css styles %s', (selector) => {
            expect(ruleFor(selector)).not.toBeNull();
        });

    test('the avatar is a fixed-size circle, not a full-width block', () => {
        const rule = ruleFor('.profile-avatar');
        expect(rule).toMatch(/width:\s*72px/);
        expect(rule).toMatch(/border-radius:\s*50%/);
    });

    test('the stat grid is a real grid', () => {
        expect(ruleFor('.stat-grid')).toMatch(/display:\s*grid/);
    });
});

describe('arm120: disabled review buttons (D3)', () => {
    test('disabled vote buttons get a not-allowed cursor', () => {
        expect(ruleFor('.rq-btn:disabled')).toMatch(/cursor:\s*not-allowed/);
    });

    test('the disabled confirm button is not filled with the live accent', () => {
        const rule = ruleFor('.rq-btn.confirm:disabled, .rq-btn.outline:disabled');
        expect(rule).not.toBeNull();
        expect(rule).not.toMatch(/background:\s*var\(--accent\)/);
    });
});

describe('arm120: session-aware header (M1)', () => {
    test('the header renders both account slots', () => {
        expect(header).toContain('id="headerAccount"');
        expect(header).toContain('id="drawerAccount"');
    });

    test('the layout loads header.js on every page', () => {
        expect(layout).toContain('/js/header.js');
    });

    test('header.js probes the real session endpoint and offers the existing logout route', () => {
        expect(headerJs).toContain("fetch('/api/auth/session')");
        expect(headerJs).toContain('href="/logout"');
        expect(headerJs).toContain('href="/login"');
        expect(headerJs).toContain('/profile.html');
        expect(headerJs).toContain('/api-keys.html');
    });

    test('initials derive from the name, then the email, never an ID', () => {
        const start = headerJs.indexOf('// [header-initials:start]');
        const end = headerJs.indexOf('// [header-initials:end]');
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const block = headerJs.slice(start, end);
        const ihInitials = new Function(block + '; return ihInitials;')();
        expect(ihInitials('Ada Audit', null)).toBe('AA');
        expect(ihInitials('Ada', null)).toBe('AD');
        expect(ihInitials(null, 'ada.audit@example.com')).toBe('AA');
        expect(ihInitials('', '')).toBe('?');
        expect(ihInitials(null, null)).toBe('?');
    });
});

describe('arm120: profile initials and leaderboard copy (P2, P7)', () => {
    test('profile.js no longer derives initials from the user ID', () => {
        expect(profileJs).not.toContain("(data.userId || 'U').substring(0, 2)");
        expect(profileJs).toContain('ihInitials');
    });

    test('the profile copy describes the leaderboard accurately', () => {
        expect(profileHtml).not.toContain('contributor ID');
        expect(profileHtml).toContain('generated pseudonym');
    });
});

describe('arm120: API console copy and usage row (P1, P6)', () => {
    test('the false separate-login copy is gone', () => {
        expect(apiKeysJs).not.toContain('different from your Profile');
        expect(apiKeysJs).not.toContain('separate Google/GitHub login');
        expect(apiKeysJs).toContain('same IntroHater account');
    });

    test('the usage row prints the call count exactly once', () => {
        const start = apiKeysJs.indexOf('async function loadUsage()');
        const end = apiKeysJs.indexOf('async function createKey()');
        const block = apiKeysJs.slice(start, end);
        // arm127 replaced the relative bar with the 30-day
        // sparkline; the P6 rule still holds in the new shape:
        // one labeled count per key, no second count anywhere
        // (the in-bar duplicate label is gone with the bar).
        const prints = block.match(/calls in the last 30 days/g) || [];
        expect(prints.length).toBe(1);
        expect(block).not.toContain('usage-bar-fill');
        expect(block).toContain("toLocaleString('en-US')");
    });
});

describe('arm120: catalog navigation dedup (P4)', () => {
    test('Catalog appears once in the desktop nav and once in the drawer', () => {
        const occurrences = header.match(/href="\/catalog\.html"/g) || [];
        expect(occurrences.length).toBe(2);
    });

    test('the Community dropdown no longer repeats Catalog', () => {
        const start = header.indexOf('Community</button>');
        const end = header.indexOf('Developers</button>');
        const community = header.slice(start, end);
        expect(community).not.toContain('/catalog.html');
        expect(community).toContain('/contribute.html');
    });
});

describe('arm120: show page exits (M2)', () => {
    test('contribute links deep-link the show through the existing ?imdb= flow', () => {
        expect(showApp).toContain('contribute.html?imdb=${identity.imdbId}');
    });

    test('the show page links its own API record', () => {
        expect(showApp).toContain('/api/v1/universe/${identity.canonicalId}');
        expect(showApp).toContain('View in the API');
    });
});

describe('arm120: one number convention (P3)', () => {
    test('the play grid formats skip counts with thousands separators', () => {
        expect(playerHome).toContain("(s.totalSegments ?? 0).toLocaleString('en-US')");
        expect(playerHome).not.toContain('{s.totalSegments} skips');
    });
});
