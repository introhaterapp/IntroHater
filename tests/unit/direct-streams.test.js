// Regression tests for issue #20: "Direct streams do not show on TV
// (Fire Stick)". Two root causes:
//  1. buildStreamOutputs only emitted the Direct variant inside the
//     bare-URL path, so streams carrying an infoHash (the usual
//     Comet/TorBox shape) never got one.
//  2. detectClient only recognised three Fire TV model tokens, so other
//     Fire TV devices were classified as desktop.

jest.mock('../../src/services/skip-service', () => ({}));
jest.mock('../../src/middleware/debridAuth', () => ({
    parseConfig: jest.fn(),
    getProvider: jest.fn()
}));

const { buildStreamOutputs } = require('../../src/routes/addon');
const { detectClient } = require('../../src/utils/client-detection');

const FIRE_TV = detectClient('Mozilla/5.0 (Linux; Android 11; AFTKM Build) ExoPlayer', '');
const DESKTOP = detectClient('Stremio/4.4.168 (Windows NT 10.0)', '');
const SKIP = { start: 10, end: 70 };
const HASH = 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3';

const titles = (outputs) => outputs.map(o => o.title);

describe('buildStreamOutputs — Direct variant (issue #20)', () => {
    it('emits Direct for an infoHash+URL stream on a constrained client', () => {
        const s = { name: 'IH', title: 'Show', url: 'https://debrid.example/file.mkv', infoHash: HASH };
        const outputs = buildStreamOutputs(s, SKIP, FIRE_TV, 'https://ih.example', 'tt1:1:1', 'key12345', 'RD');

        expect(outputs).toHaveLength(2);
        expect(titles(outputs)[0]).toContain('🎯 Skip');
        expect(titles(outputs)[1]).toContain('📺 Direct');
        expect(outputs[1].url).toBe('https://debrid.example/file.mkv');
    });

    it('emits an infoHash Direct stream when the stream has no URL', () => {
        const s = { name: 'IH', title: 'Show', infoHash: HASH, fileIdx: 2 };
        const outputs = buildStreamOutputs(s, SKIP, FIRE_TV, 'https://ih.example', 'tt1:1:1', 'key12345', 'RD');

        const direct = outputs.find(o => o.title.includes('📺 Direct'));
        expect(direct).toBeDefined();
        expect(direct.infoHash).toBe(HASH);
        expect(direct.fileIdx).toBe(2);
        expect(direct.url).toBeUndefined();
    });

    it('still emits Direct for a bare-URL stream on a constrained client', () => {
        const s = { name: 'IH', title: 'Show', url: 'https://debrid.example/file.mp4' };
        const outputs = buildStreamOutputs(s, SKIP, FIRE_TV, 'https://ih.example', 'tt1:1:1', 'key12345', 'RD');

        expect(outputs).toHaveLength(2);
        expect(titles(outputs)[1]).toContain('📺 Direct');
    });

    it('does not emit Direct on desktop', () => {
        const s = { name: 'IH', title: 'Show', url: 'https://debrid.example/file.mkv', infoHash: HASH };
        const outputs = buildStreamOutputs(s, SKIP, DESKTOP, 'https://ih.example', 'tt1:1:1', 'key12345', 'RD');

        expect(outputs).toHaveLength(1);
        expect(titles(outputs)[0]).toContain('🎯 Skip');
    });
});

describe('detectClient — Fire TV family (issue #20)', () => {
    it.each(['AFTM', 'AFTB', 'AFTT', 'AFTS', 'AFTR', 'AFTKM', 'AFTSS', 'AFTX'])(
        'classifies the %s Fire TV token as fire-tv',
        (token) => {
            const info = detectClient(`Mozilla/5.0 (Linux; Android 11; ${token} Build) ExoPlayer`, '');
            expect(info.client).toBe('fire-tv');
            expect(info.needsConstrainedPlayer).toBe(true);
        }
    );

    it('classifies Silk browser on Fire TV as fire-tv', () => {
        const info = detectClient('Mozilla/5.0 (Linux; Android) Silk/120.0 like Chrome', '');
        expect(info.client).toBe('fire-tv');
    });

    it('classifies an HbbTV smart TV as constrained', () => {
        const info = detectClient('Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) HbbTV/1.6.1', '');
        expect(info.needsConstrainedPlayer).toBe(true);
    });

    it('keeps plain desktop as desktop', () => {
        const info = detectClient('Stremio/4.4.168 (Windows NT 10.0)', '');
        expect(info.client).toBe('desktop');
        expect(info.needsConstrainedPlayer).toBe(false);
    });
});
