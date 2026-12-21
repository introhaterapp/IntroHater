function freshLive() {
    jest.resetModules();
    return require('../../src/services/live-activity');
}

const NOW = Date.parse('2026-12-17T22:00:00Z');
const MIN = 60 * 1000;

describe('live-activity', () => {
    it('counts requests and serves inside the windows', () => {
        const live = freshLive();
        live.record('GET', '/', { ip: '1.2.3.4' }, NOW);
        live.record('GET', '/api/stats', { ip: '1.2.3.4' }, NOW);
        live.record('GET', '/cfg123/stream/series/tt0063929:1:1.json', {}, NOW);
        const snap = live.snapshot(NOW + MIN);
        expect(snap.requests5m).toBe(3);
        expect(snap.requests15m).toBe(3);
        expect(snap.segmentServes5m).toBe(1);
    });

    it('expires events older than the window', () => {
        const live = freshLive();
        live.record('GET', '/', { ip: '1.2.3.4' }, NOW - 20 * MIN);
        live.record('GET', '/', { ip: '1.2.3.4' }, NOW - 2 * MIN);
        const snap = live.snapshot(NOW);
        expect(snap.requests15m).toBe(1);
        expect(snap.requests5m).toBe(1);
    });

    it('counts distinct addon users by config, not by request', () => {
        const live = freshLive();
        live.record('GET', '/cfgAAA/manifest.json', {}, NOW);
        live.record('GET', '/cfgAAA/stream/series/tt1:1:1.json', {}, NOW);
        live.record('GET', '/cfgBBB/manifest.json', {}, NOW);
        const snap = live.snapshot(NOW + MIN);
        expect(snap.activeAddonUsers15m).toBe(2);
    });

    it('counts distinct API clients by key id when present', () => {
        const live = freshLive();
        const req = { apiKey: { _id: 'key-1' }, ip: '9.9.9.9' };
        live.record('GET', '/api/v1/segments/tt0063929', req, NOW);
        live.record('GET', '/api/v1/segments/tt0063929', req, NOW);
        live.record('GET', '/api/v1/segments/tt0063929', { apiKey: { _id: 'key-2' } }, NOW);
        const snap = live.snapshot(NOW + MIN);
        expect(snap.activeApiClients15m).toBe(2);
    });

    it('ignores admin traffic entirely', () => {
        const live = freshLive();
        live.record('GET', '/api/admin/analytics', { ip: '1.2.3.4' }, NOW);
        const snap = live.snapshot(NOW + MIN);
        expect(snap.requests15m).toBe(0);
    });
});

describe('analytics readPattern', () => {
    const { readPattern } = require('../../src/services/analytics');

    it('flags a one-pass sweep', () => {
        const read = readPattern({ calls: 6000, distinctPaths: 5900, activeDays: 27, exportCalls: 0 });
        expect(read).toMatch(/sweep/i);
    });

    it('recognizes a steady service', () => {
        const read = readPattern({ calls: 46000, distinctPaths: 3000, activeDays: 232, exportCalls: 0 });
        expect(read).toMatch(/live service/i);
    });

    it('notes bulk export use', () => {
        const read = readPattern({ calls: 100, distinctPaths: 90, activeDays: 10, exportCalls: 3 });
        expect(read).toMatch(/export/i);
    });
});
