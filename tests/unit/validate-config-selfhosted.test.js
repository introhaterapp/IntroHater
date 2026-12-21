// Real-HTTP regression tests for issue #19 (self-hosted AIOStreams
// "Not valid manifest"). Uses the REAL api router and REAL axios against
// local HTTP servers that serve a valid Stremio manifest in the shapes a
// self-hosted instance actually produces. (The mocked suite cannot see
// these behaviors; the repo root __mocks__/axios.js returns {data:{}}
// for everything, which is why this file unmocks axios.)
process.env.ALLOW_PRIVATE_MANIFEST_URLS = 'true'; // this suite is the self-hosted case (issue #19)
jest.unmock('axios'); // repo root __mocks__/axios.js otherwise auto-applies and returns {data:{}}
const express = require('express');
const http = require('http');
const request = require('supertest');

jest.mock('../../src/middleware/debridAuth', () => ({
    verifyDebridKey: jest.fn(async () => true),
    getProvider: jest.fn(() => ({ name: 'Real-Debrid' }))
}));
jest.mock('../../src/services/skip-service', () => ({}));
jest.mock('../../src/services/catalog', () => ({}));
jest.mock('../../src/services/scraper-health', () => ({ getStatus: jest.fn(() => ({})) }));
jest.mock('../../src/config/swagger-config', () => ({}));
jest.mock('../../src/utils/data-provider', () => ({ searchWithProvider: jest.fn() }));
jest.mock('../../src/routes/stats', () => require('express').Router());
jest.mock('../../src/routes/moderation', () => require('express').Router());
jest.mock('../../src/routes/submissions', () => require('express').Router());

const apiRouter = require('../../src/routes/api');
const app = express();
app.use(express.json());
app.use('/api', apiRouter);

const MANIFEST = JSON.stringify({
    id: 'community.aiostreams',
    name: 'AIOStreams',
    version: '1.0.0',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt']
});

function startServer(handler) {
    return new Promise((resolve) => {
        const srv = http.createServer(handler);
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

async function validate(scraperUrl) {
    const res = await request(app)
        .post('/api/validate-config')
        .send({ provider: 'realdebrid', debridKey: 'k', scraperUrl });
    return res.body.checks.scraper;
}

describe('issue #19: real HTTP shapes vs validate-config', () => {
    const servers = [];
    afterAll(() => servers.forEach((s) => s.close()));

    it('shape A: application/json manifest on a non-standard port', async () => {
        const srv = await startServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(MANIFEST);
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/stremio/manifest.json`);
        console.log('A json/nonstd-port ->', JSON.stringify(r));
        expect(r.ok).toBe(true);
    });

    it('shape B: valid JSON body served as text/plain', async () => {
        const srv = await startServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end(MANIFEST);
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/manifest.json`);
        console.log('B text/plain ->', JSON.stringify(r));
    });

    it('shape C: valid JSON body served as application/octet-stream', async () => {
        const srv = await startServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end(MANIFEST);
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/manifest.json`);
        console.log('C octet-stream ->', JSON.stringify(r));
    });

    it('shape D: 302 redirect to the manifest', async () => {
        const srv = await startServer((req, res) => {
            if (req.url === '/manifest.json') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(MANIFEST);
            } else {
                res.writeHead(302, { Location: '/manifest.json' });
                res.end();
            }
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/go`);
        console.log('D redirect ->', JSON.stringify(r));
    });

    it('shape E: pasted URL has a trailing slash after /manifest.json', async () => {
        const srv = await startServer((req, res) => {
            if (req.url === '/manifest.json') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(MANIFEST);
            } else {
                res.writeHead(404);
                res.end('nope');
            }
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/manifest.json/`);
        console.log('E trailing-slash ->', JSON.stringify(r));
        // After the issue #19 fix, the trailing slash is normalized away.
        expect(r.ok).toBe(true);
    });

    it('shape F: pasted URL has a query string after /manifest.json', async () => {
        const srv = await startServer((req, res) => {
            if (req.url.startsWith('/manifest.json')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(MANIFEST);
            } else {
                res.writeHead(404);
                res.end('nope');
            }
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/manifest.json?x=1`);
        console.log('F query-string ->', JSON.stringify(r));
    });

    it('shape G: base URL without /manifest.json suffix', async () => {
        const srv = await startServer((req, res) => {
            if (req.url === '/stremio/abc/manifest.json') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(MANIFEST);
            } else {
                res.writeHead(404);
                res.end('nope');
            }
        });
        servers.push(srv);
        const r = await validate(`http://127.0.0.1:${srv.address().port}/stremio/abc`);
        console.log('G base-url-append ->', JSON.stringify(r));
    });
});
