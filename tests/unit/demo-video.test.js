// Homepage demo video (arm119) — the near-black alley scene that
// opened the loop is cut. The file is binary, so this pins the one
// property that proves the cut landed: the running time, read from
// the mvhd atom with no external tools. The original cut ran 9.0s
// (about 2.8s of it the dark scene); the trimmed loop is the bright
// scene only, about 6.2s.
const fs = require('fs');
const path = require('path');

function mp4DurationSeconds(buf) {
    const idx = buf.indexOf('mvhd');
    if (idx < 0) return null;
    const version = buf[idx + 4];
    let timescale; let duration;
    if (version === 1) {
        timescale = buf.readUInt32BE(idx + 24);
        duration = Number(buf.readBigUInt64BE(idx + 28));
    } else {
        timescale = buf.readUInt32BE(idx + 16);
        duration = buf.readUInt32BE(idx + 20);
    }
    if (!timescale || !duration) return null;
    return duration / timescale;
}

describe('homepage demo video (arm119)', () => {
    test('the dark opening scene is cut (bright scene only remains)', () => {
        const buf = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'public', 'media', 'intro-skip-demo.mp4'));
        const seconds = mp4DurationSeconds(buf);
        expect(seconds).not.toBeNull();
        expect(seconds).toBeGreaterThan(5);
        expect(seconds).toBeLessThan(7.5);
    });
});
