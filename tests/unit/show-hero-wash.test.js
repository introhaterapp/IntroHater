// Show header backdrop wash (arm119) — the paper gradient over the
// backdrop art in .show-hero-inner. The left edge stays near-opaque
// so the header text keeps its contrast; the right edge is open
// enough that the artwork reads as artwork, not a flat color field
// (the Bleach case from the round 2 audit).
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'src', 'styles', 'global.css'), 'utf8');
const rule = css.match(/\.show-hero-inner\s*\{[^}]*\}/);
const bgDecl = rule && rule[0].match(/background:\s*([^;]+);/);
const alphas = bgDecl
    ? [...bgDecl[1].matchAll(/rgba\(\s*247,\s*244,\s*238,\s*([0-9.]+)\s*\)/g)].map((m) => parseFloat(m[1]))
    : [];

describe('show hero backdrop wash (arm119)', () => {
    test('the hero inner rule carries a three-stop paper gradient', () => {
        expect(rule).not.toBeNull();
        expect(alphas.length).toBeGreaterThanOrEqual(3);
    });

    test('the left stop stays near-opaque for text contrast', () => {
        expect(alphas[0]).toBeGreaterThanOrEqual(0.95);
    });

    test('the right stop is open enough for the art to read first', () => {
        expect(alphas[alphas.length - 1]).toBeLessThanOrEqual(0.45);
    });
});
