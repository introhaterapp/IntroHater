const express = require('express');
const request = require('supertest');
const axios = require('axios');

// This suite exercises validate-config BEHAVIOR across many cases on
// one shared app; the route's rate limiter (arch item 5, covered
// directly in server-security.test.js) is raised out of the way here
// via its env override so case N is not throttled by cases 1..N-1.
process.env.VALIDATE_CONFIG_RATE_LIMIT_MAX = '1000';

jest.mock('axios');

// The SSRF gate has its own suite (ssrf.test.js); here it is stubbed open so
// the mocked axios drives the validation behavior under test.
jest.mock('../../src/utils/ssrf', () => ({
    resolveAndCheck: jest.fn(async () => true),
    fetchFollowingSafeRedirects: jest.fn(async (axios, url, opts = {}) => {
        const method = (opts.method || 'GET').toLowerCase();
        const res = await axios[method](url, opts);
        return { res, finalUrl: url };
    })
}));

jest.mock('../../src/middleware/debridAuth', () => ({
    verifyDebridKey: jest.fn(),
    getProvider: jest.fn(() => ({ name: 'Real-Debrid' }))
}));

jest.mock('../../src/services/skip-service', () => ({}));
jest.mock('../../src/services/catalog', () => ({}));
jest.mock('../../src/services/scraper-health', () => ({
    getStatus: jest.fn(() => ({}))
}));
jest.mock('../../src/config/swagger-config', () => ({}));
jest.mock('../../src/utils/data-provider', () => ({
    searchWithProvider: jest.fn()
}));
jest.mock('../../src/routes/stats', () => require('express').Router());
jest.mock('../../src/routes/moderation', () => require('express').Router());
jest.mock('../../src/routes/submissions', () => require('express').Router());

const { verifyDebridKey } = require('../../src/middleware/debridAuth');
const apiRouter = require('../../src/routes/api');

const app = express();
app.use(express.json());
app.use('/api', apiRouter);

describe('POST /api/validate-config', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('returns invalid when the debrid key is missing, even with no scraper URL', async () => {
        const res = await request(app)
            .post('/api/validate-config')
            .send({});

        expect(res.statusCode).toBe(200);
        expect(res.body.valid).toBe(false);
        expect(res.body.checks.debrid.ok).toBe(false);
        // No scraper URL is not a failure — it selects the built-in sources.
        expect(res.body.checks.scraper.ok).toBe(true);
    });

    it('returns valid with a good debrid key and no scraper URL (built-in sources)', async () => {
        verifyDebridKey.mockResolvedValue(true);

        const res = await request(app)
            .post('/api/validate-config')
            .send({ provider: 'realdebrid', debridKey: 'test-key' });

        expect(res.statusCode).toBe(200);
        expect(res.body.valid).toBe(true);
        expect(res.body.checks.debrid.ok).toBe(true);
        expect(res.body.checks.scraper.ok).toBe(true);
        expect(res.body.checks.scraper.message).toBe(
            'Using built-in stream sources (Torrentio, Comet, MediaFusion)'
        );
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('treats an empty-string scraper URL the same as no scraper URL', async () => {
        verifyDebridKey.mockResolvedValue(true);

        const res = await request(app)
            .post('/api/validate-config')
            .send({ provider: 'realdebrid', debridKey: 'test-key', scraperUrl: '   ' });

        expect(res.body.valid).toBe(true);
        expect(res.body.checks.scraper.ok).toBe(true);
        expect(res.body.checks.scraper.message).toBe(
            'Using built-in stream sources (Torrentio, Comet, MediaFusion)'
        );
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('still fails when a provided scraper URL is invalid', async () => {
        verifyDebridKey.mockResolvedValue(true);

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'not a url at all'
            });

        expect(res.body.valid).toBe(false);
        expect(res.body.checks.debrid.ok).toBe(true);
        expect(res.body.checks.scraper.ok).toBe(false);
    });

    it('returns valid when debrid key and scraper manifest both pass', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({
            data: { id: 'org.aiostreams', name: 'AIOStreams' }
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://aiostreams.example.com/manifest.json'
            });

        expect(res.statusCode).toBe(200);
        expect(res.body.valid).toBe(true);
        expect(res.body.checks.debrid.ok).toBe(true);
        expect(res.body.checks.scraper.ok).toBe(true);
        expect(verifyDebridKey).toHaveBeenCalledWith('realdebrid', 'test-key');
        expect(axios.get).toHaveBeenCalledWith(
            'https://aiostreams.example.com/manifest.json',
            expect.objectContaining({ timeout: 8000 })
        );
    });

    it('returns invalid when debrid key fails verification', async () => {
        verifyDebridKey.mockResolvedValue(false);
        axios.get.mockResolvedValue({
            data: { id: 'org.aiostreams', name: 'AIOStreams' }
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'bad-key',
                scraperUrl: 'https://aiostreams.example.com'
            });

        expect(res.body.valid).toBe(false);
        expect(res.body.checks.debrid.ok).toBe(false);
        expect(res.body.checks.scraper.ok).toBe(true);
    });

    it('returns invalid when scraper URL is unreachable', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockRejectedValue(new Error('Network error'));

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://aiostreams.example.com/manifest.json'
            });

        expect(res.body.valid).toBe(false);
        expect(res.body.checks.debrid.ok).toBe(true);
        expect(res.body.checks.scraper.ok).toBe(false);
        expect(res.body.checks.scraper.message).toBe(
            "We couldn't open that link. Check you copied the whole AIOstreams link (it ends with /manifest.json), then try again."
        );
    });

    it('uses plain-language messages when key and URL are missing', async () => {
        const res = await request(app)
            .post('/api/validate-config')
            .send({});

        expect(res.body.checks.debrid.message).toBe(
            'No API key entered — paste the key from your Real-Debrid account.'
        );
        expect(res.body.checks.scraper.message).toBe(
            'Using built-in stream sources (Torrentio, Comet, MediaFusion)'
        );
        expect(res.body.warnings).toEqual([]);
    });

    it('uses plain-language messages for a bad key and for passing checks', async () => {
        verifyDebridKey.mockResolvedValue(false);
        axios.get.mockResolvedValue({
            data: { id: 'org.aiostreams', name: 'AIOStreams' }
        });

        const bad = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'bad-key',
                scraperUrl: 'https://aiostreams.example.com/manifest.json'
            });

        expect(bad.body.checks.debrid.message).toBe(
            "That key didn't work. Make sure you picked the right service, then copy the key again from your Real-Debrid account page and paste it here."
        );
        expect(bad.body.checks.scraper.message).toBe(
            "Connected to AIOStreams. That's your stream source — ready."
        );

        verifyDebridKey.mockResolvedValue(true);
        const good = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://aiostreams.example.com/manifest.json'
            });

        expect(good.body.checks.debrid.message).toBe('Real-Debrid key works.');
    });

    it('rejects a link that does not start with http in plain language', async () => {
        verifyDebridKey.mockResolvedValue(true);

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'aiostreams.example.com/manifest.json'
            });

        expect(res.body.checks.scraper.ok).toBe(false);
        expect(res.body.checks.scraper.message).toBe(
            "That link doesn't look right — it should start with https:// and end with /manifest.json. Copy it again from AIOstreams."
        );
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('explains when the link opens but is not a Stremio addon manifest', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({ data: { hello: 'world' } });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://example.com/manifest.json'
            });

        expect(res.body.checks.scraper.ok).toBe(false);
        expect(res.body.checks.scraper.message).toBe(
            "That link opened, but it isn't a Stremio addon link. In AIOstreams, copy the link that ends with /manifest.json."
        );
    });

    it('accepts a pasted stremio:// install link by converting it to https://', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({
            data: { id: 'org.aiostreams', name: 'AIOStreams' }
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'stremio://aiostreams.example.com/manifest.json'
            });

        expect(res.body.valid).toBe(true);
        expect(res.body.checks.scraper.ok).toBe(true);
        expect(axios.get).toHaveBeenCalledWith(
            'https://aiostreams.example.com/manifest.json',
            expect.objectContaining({ timeout: 8000 })
        );
    });

    it('normalizes a pasted trailing slash instead of doubling /manifest.json (issue #19)', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({
            data: { id: 'org.aiostreams', name: 'AIOStreams' }
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'http://192.168.1.50:3000/stremio/manifest.json/'
            });

        expect(res.body.checks.scraper.ok).toBe(true);
        expect(axios.get).toHaveBeenCalledWith(
            'http://192.168.1.50:3000/stremio/manifest.json',
            expect.objectContaining({ timeout: 8000 })
        );
    });

    it('explains the real reason when the link points inside the home network (issue #19)', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockRejectedValue(new Error('connect ECONNREFUSED 192.168.1.50:3000'));

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'http://192.168.1.50:3000/stremio/manifest.json'
            });

        expect(res.body.checks.scraper.ok).toBe(false);
        expect(res.body.checks.scraper.message).toContain('inside your home network');
    });

    it('explains self-signed certificate failures in plain language (issue #19)', async () => {
        verifyDebridKey.mockResolvedValue(true);
        const tlsErr = new Error('self-signed certificate');
        tlsErr.code = 'DEPTH_ZERO_SELF_SIGNED_CERT';
        axios.get.mockRejectedValue(tlsErr);

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://nas.example.com:8443/stremio/manifest.json'
            });

        expect(res.body.checks.scraper.ok).toBe(false);
        expect(res.body.checks.scraper.message).toContain('certificate');
    });

    it('names the HTTP status when the link answers with an error (issue #19)', async () => {
        verifyDebridKey.mockResolvedValue(true);
        const httpErr = new Error('Request failed with status code 404');
        httpErr.response = { status: 404 };
        axios.get.mockRejectedValue(httpErr);

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://example.com/wrong/manifest.json'
            });

        expect(res.body.checks.scraper.ok).toBe(false);
        expect(res.body.checks.scraper.message).toContain('404');
    });

    it('accepts a manifest that arrives as a JSON string body (issue #19)', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({
            data: JSON.stringify({ id: 'org.aiostreams', name: 'AIOStreams' })
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'realdebrid',
                debridKey: 'test-key',
                scraperUrl: 'https://aiostreams.example.com/manifest.json'
            });

        expect(res.body.checks.scraper.ok).toBe(true);
    });

    it('warns about TorBox transcoded playback when the provider is torbox', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({
            data: { id: 'org.aiostreams', name: 'AIOStreams' }
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'torbox',
                debridKey: 'test-key',
                scraperUrl: 'https://aiostreams.example.com/manifest.json'
            });

        expect(res.body.warnings).toHaveLength(1);
        expect(res.body.warnings[0].key).toBe('torbox-transcode');
        expect(res.body.warnings[0].message).toContain('TorBox converts');
    });

    it('warns about TorBox transcoded playback when the manifest is TorBox (deduped)', async () => {
        verifyDebridKey.mockResolvedValue(true);
        axios.get.mockResolvedValue({
            data: { id: 'app.torbox.streams', name: 'TorBox Streams' }
        });

        const res = await request(app)
            .post('/api/validate-config')
            .send({
                provider: 'torbox',
                debridKey: 'test-key',
                scraperUrl: 'https://torbox.example.com/manifest.json'
            });

        // Both the provider and the manifest point at TorBox — still one warning.
        expect(res.body.warnings).toHaveLength(1);
        expect(res.body.warnings[0].key).toBe('torbox-transcode');
    });
});
