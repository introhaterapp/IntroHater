const path = require('path');
const fs = require('fs');
const os = require('os');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-media-'));
const base = path.resolve(__dirname, '../../web/src/player/lib/player');
require('esbuild').buildSync({
    entryPoints: ['probe', 'ranker'].map(file => path.join(base, file + '.ts')),
    platform: 'node', bundle: true, outdir: dir,
});
const { parseMp4 } = require(path.join(dir, 'probe.js'));
const { parseRelease, needsIOSAudioConversion, nextCandidate, rankCandidates } = require(path.join(dir, 'ranker.js'));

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
