// Loop 1, F6 — the HLS vote/manifest routes must never attribute
// stats or history to the caller-supplied ?user= parameter.

jest.mock('axios');
jest.mock('../../src/services/hls-proxy', () => ({
    getByteOffset: jest.fn(),
    getStreamDetails: jest.fn(),
    getRefinedOffsets: jest.fn(),
    getChapters: jest.fn().mockResolvedValue([]),
    generateFragmentedManifest: jest.fn(),
    generateSmartManifest: jest.fn(),
    smartManifestCoversIntro: jest.fn(),
    generateInterstitialManifest: jest.fn()
}));
jest.mock('../../src/services/interstitial-asset', () => ({
    getInterstitialAssetSegment: jest.fn(),
    buildInterstitialAssetPlaylist: jest.fn()
}));
jest.mock('../../src/utils/ssrf', () => ({
    isSafeUrl: jest.fn(() => true),
    resolveAndCheck: jest.fn(async () => true),
    fetchFollowingSafeRedirects: jest.fn()
}));
jest.mock('../../src/services/skip-service', () => ({
    addSkipSegment: jest.fn().mockResolvedValue({}),
    getSegments: jest.fn().mockResolvedValue([]),
    getSegmentsWithFallback: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/services/user-service', () => ({
    addWatchHistory: jest.fn(),
    updateUserStats: jest.fn()
}));
jest.mock('../../src/services/events', () => ({
    recordFromRequest: jest.fn(),
    visitorHashForActor: jest.fn(() => 'hash')
}));
jest.mock('../../src/services/cache-service', () => ({
    isWatchLogged: jest.fn(() => false),
    logWatch: jest.fn()
}));
jest.mock('../../src/services/debrid-resolver', () => ({}));
jest.mock('../../src/utils/client-detection', () => ({
    detectClient: jest.fn(() => ({ client: 'test' }))
}));
jest.mock('../../src/utils/container-detection', () => ({
    detectContainer: jest.fn(() => 'mp4'),
    canByteRangeSkipOnClient: jest.fn(() => false)
}));
jest.mock('../../src/utils/stream-resolver', () => ({
    resolveToDirectUrl: jest.fn()
}));

const express = require('express');
const request = require('supertest');
const userService = require('../../src/services/user-service');
const hlsRouter = require('../../src/routes/hls');

const app = express();
app.use('/', hlsRouter);

describe('F6 — /vote attribution', () => {
    beforeEach(() => jest.clearAllMocks());

    it('ignores ?user=victim and attributes to anonymous', async () => {
        const res = await request(app)
            .get('/vote/up/tt0903747:1:1')
            .query({ user: 'victim_user', stream: 'https://cdn.example/video.mp4', start: 0, end: 90 });
        expect(res.status).toBe(302);
        expect(userService.updateUserStats).toHaveBeenCalledTimes(1);
        const [actor] = userService.updateUserStats.mock.calls[0];
        expect(actor).toBe('anonymous');
        expect(actor).not.toBe('victim_user');
    });

    it('attributes to the OIDC subject when authenticated', async () => {
        const authed = express();
        authed.use((req, res, next) => {
            req.oidc = { isAuthenticated: () => true, user: { sub: 'auth0|abc123' } };
            next();
        });
        authed.use('/', hlsRouter);
        const res = await request(authed)
            .get('/vote/down/tt0903747:1:1')
            .query({ user: 'victim_user', stream: 'https://cdn.example/video.mp4', start: 0, end: 90 });
        expect(res.status).toBe(302);
        const [actor] = userService.updateUserStats.mock.calls[0];
        expect(actor).toBe('oidc:auth0|abc123');
    });
});
