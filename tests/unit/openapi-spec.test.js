// Guards the OpenAPI spec: it is generated from @swagger annotations in
// src/routes/*.js via src/config/swagger-config.js. If an annotation is
// dropped or broken, this suite fails instead of the docs silently
// losing endpoints (which is how the spec previously shrank to only
// the /api/v1 routes).

const spec = require('../../src/config/swagger-config');

const INTEGRATOR_PATHS = [
    '/api/segments/{videoId}',   // unauthenticated segment lookup
    '/api/stats',                // global stats
    '/api/catalog',              // catalog browse
    '/api/search',               // title search
    '/api/submit',               // segment submission
    '/api/v1/segments/{videoId}',
    '/api/v1/skipSegments',     // SponsorBlock-shaped read endpoint
    '/api/v1/segments',
    '/api/v1/stats'
];

describe('OpenAPI spec (generated)', () => {
    it('is OpenAPI 3 with the expected info block', () => {
        expect(spec.openapi).toMatch(/^3\./);
        expect(spec.info.title).toBe('IntroHater API');
    });

    it('documents at least 30 paths across v1, unversioned api, keys and admin', () => {
        const paths = Object.keys(spec.paths);
        expect(paths.length).toBeGreaterThanOrEqual(30);
        expect(paths.some(p => p.startsWith('/api/v1/'))).toBe(true);
        expect(paths.some(p => p.startsWith('/api/keys'))).toBe(true);
        expect(paths.some(p => p.startsWith('/api/admin/'))).toBe(true);
    });

    it.each(INTEGRATOR_PATHS)('documents integrator endpoint %s', (p) => {
        expect(spec.paths[p]).toBeDefined();
    });

    it('has working auth schemes for both API styles', () => {
        const schemes = spec.components.securitySchemes;
        expect(schemes.ApiKeyAuth).toMatchObject({ type: 'apiKey', in: 'header', name: 'X-API-Key' });
        expect(schemes.SessionAuth).toBeDefined();
    });

    it('every $ref points at a defined schema', () => {
        const refs = new Set();
        const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            for (const [k, v] of Object.entries(node)) {
                if (k === '$ref' && typeof v === 'string') refs.add(v);
                else walk(v);
            }
        };
        walk(spec.paths);
        expect(refs.size).toBeGreaterThan(0);
        for (const ref of refs) {
            const m = ref.match(/^#\/components\/schemas\/(.+)$/);
            expect(m).not.toBeNull();
            expect(spec.components.schemas[m[1]]).toBeDefined();
        }
    });
});
