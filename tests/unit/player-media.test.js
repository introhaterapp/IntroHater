const path = require('path');
const fs = require('fs');
const os = require('os');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-media-'));
const base = path.resolve(__dirname, '../../web/src/player/lib/player');
require('esbuild').buildSync({
    entryPoints: ['probe', 'ranker', 'catalog', 'pipeline'].map(file => path.join(base, file + '.ts')),
    platform: 'node', bundle: true, outdir: dir,
});
const { parseMp4 } = require(path.join(dir, 'probe.js'));
const { candidatesFromCloudRows } = require(path.join(dir, 'pipeline.js'));
const { fetchSeasonSegments } = require(path.join(dir, 'catalog.js'));
const { parseRelease, needsIOSAudioConversion, nextCandidate, rankCandidates } = require(path.join(dir, 'ranker.js'));

test('cloud candidates keep provider file ids for the fallback ladder', async () => {
    const result = { name: 'Episode.mp4', url: 'https://media.invalid/episode', tbItemId: 12, tbFileId: 0 };
    const play = jest.fn(async () => result);
    const [candidate] = candidatesFromCloudRows([{ title: result.name, play }]);
    expect(play).not.toHaveBeenCalled();
    await expect(candidate.resolve()).resolves.toEqual(result);
    expect(play).toHaveBeenCalledTimes(1);
});

function box(name, ...data) {
    const bytes = Buffer.concat([Buffer.alloc(8), ...data]);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(name, 4);
    return bytes;
}

function track(codec) {
    const flags = Buffer.alloc(8);
    flags.writeUInt32BE(1, 4);
    return ['stbl', 'minf', 'mdia', 'trak'].reduce((child, parent) => box(parent, child),
        box('stsd', flags, box(codec, Buffer.alloc(28))));
}

test.each([0, 1])('reads mvhd version %i without confusing duration and timescale', version => {
    const data = Buffer.alloc(100);
    data[0] = version;
    data.writeUInt32BE(1000, version ? 20 : 12);
    data.writeUInt32BE(1400000, version ? 28 : 16);
    expect(parseMp4(box('moov', box('mvhd', data))).durationSec).toBe(1400);
});

test('parallel readers share a grouped v1 season response without episode fan-out', async () => {
    const read = jest.fn(async () => ({ ok: true, json: async () => ({ episodes: {
        2: { Credits: [{ start: 1300, end: 1400, referenceDuration: 1400, durationObservations: 1399 }],
            Intro: [{ start: 10, end: 90 }] }
    } }) }));
    const [one, two] = await Promise.all([1, 2].map(() => fetchSeasonSegments('tt100', 1, read)));
    expect(read).toHaveBeenCalledTimes(1);
    expect(one).toBe(two);
    const ep = one.byEpisode.get(2);
    expect(ep.segments.map(s => s.label)).toEqual(['Intro', 'Credits']);
    expect(ep.referenceDuration).toBe(1400);
    expect(ep.durationObservations).toBe(1399);
});

test('failure is retryable and a valid empty response does not trigger a catalog sweep', async () => {
    const read = jest.fn().mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ ok: true, json: async () => ({ episodes: {} }) });
    expect((await fetchSeasonSegments('tt101', 0, read)).degraded).toBe(true);
    expect((await fetchSeasonSegments('tt101', 0, read)).fromSeasonEndpoint).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
});

test.each([['ac-3', 'ac3'], ['ec-3', 'eac3'], ['mp4a', 'aac']])(
    'reads %s within actual MP4 sample description nesting', (code, codec) => {
        const result = parseMp4(box('moov', track('avc1'), track(code)));
        expect(result.videoCodec).toBe('h264');
        expect(result.audioCodec).toBe(codec);
        expect(needsIOSAudioConversion(codec)).toBe(codec !== 'aac');
    });

test('distinguishes mixed audio and ignores codec-like data outside sample entries', () => {
    expect(parseMp4(box('moov', track('ac-3'), track('mp4a'))).mixedAudio).toBe(true);
    expect(parseMp4(box('mdat', box('ec-3'))).audioCodec).toBeNull();
    expect(parseMp4(box('moov', track('ac-3')).subarray(0, 45)).audioCodec).toBeNull();
});

test('audio failure keeps another MP4 eligible and probe metadata survives ranking', () => {
    const picks = ['unknown', 'AAC', 'E-AC-3', 'DD+', 'AC-3'].map((tag, id) => {
        const filename = 'Sample.H264.' + tag + '.mp4';
        const meta = parseRelease(filename);
        if (!id) meta.audioCodec = 'ac3';
        return { filename, title: filename, meta, id: String(id), cached: true, source: 'cloud' };
    });
    expect(picks.map(p => p.meta.audioCodec)).toEqual(['ac3', 'aac', 'eac3', 'eac3', 'ac3']);
    const { ranked } = rankCandidates(picks, { ref: { type: 'movie' }, allow4k: false });
    expect(ranked[0].candidate.meta.audioCodec).toBe('aac');
    expect(ranked.find(r => r.candidate.id === '0').candidate.meta.audioCodec).toBe('ac3');
    expect(nextCandidate(ranked, new Set(), { candidate: picks[0], kind: 'no-audio' })).toBe(ranked[0]);
});
