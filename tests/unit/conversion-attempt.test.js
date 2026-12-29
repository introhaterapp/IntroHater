const path = require('path');
const fs = require('fs');
const os = require('os');
const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ih-start-')), 'attempt.cjs');
require('esbuild').buildSync({
    entryPoints: [path.resolve(__dirname, '../../web/src/player/lib/player/conversion-attempt.ts')],
    platform: 'node', bundle: true, outfile,
});
const { beforeDeadline, startStream } = require(outfile);
const never = new Promise(() => {});
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('a stalled import or worker cannot outlive the remaining budget', async () => {
    const result = beforeDeadline(never, Date.now() + 200);
    jest.advanceTimersByTime(200);
    await expect(result).rejects.toThrow('first-frame-timeout');
});

test('expired startup cannot claim the replacement element or publish a late callback', async () => {
    const video = { src: 'new', play: jest.fn() };
    const opts = { deadlineAt: Date.now() + 100, onFirstFrame: jest.fn() };
    let late;
    const work = startStream((url, guarded, cb) => {
        late = () => {
            cb.onFirstFrame();
            guarded.play();
            guarded.src = 'blob:old';
        };
        return never;
    }, 'old', video, () => true, opts);
    jest.advanceTimersByTime(100);
    await expect(work).rejects.toThrow('first-frame-timeout');
    expect(late).toThrow('source-replaced');
    expect(opts.onFirstFrame).not.toHaveBeenCalled();
    expect(video.src).toBe('new');
    expect(video.play).not.toHaveBeenCalled();
});

test('an attached in-flight append can settle, and late failure only notifies its owner', async () => {
    const video = { src: '' };
    const opts = { deadlineAt: Date.now() + 100, onError: jest.fn(), onFirstFrame: jest.fn() };
    let cb;
    const detach = jest.fn();
    const work = startStream((url, guarded, callbacks) => {
        cb = callbacks;
        guarded.src = 'blob:stream';
        return new Promise(resolve => setTimeout(() => {
            callbacks.onFirstFrame();
            resolve({ detach });
        }, 110));
    }, 'stream', video, () => true, opts);
    await jest.advanceTimersByTimeAsync(1000);
    const handle = await work;
    cb.onError(new Error('late'));
    handle.detach();
    cb.onError(new Error('obsolete'));
    expect(opts.onFirstFrame).toHaveBeenCalledTimes(1);
    expect(opts.onError).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);
});

test('a missing updateend cannot hold the ladder and a late handle detaches', async () => {
    const video = { src: '', removeAttribute: jest.fn(), load: jest.fn() };
    const detach = jest.fn();
    let finish;
    const work = startStream((url, guarded) => {
        guarded.src = 'blob:stream';
        return new Promise(resolve => { finish = resolve; });
    }, 'stream', video, () => true, { deadlineAt: Date.now() + 100 });
    jest.advanceTimersByTime(350);
    await expect(work).rejects.toThrow('first-frame-timeout');
    expect(video.load).toHaveBeenCalled();
    finish({ detach });
    await Promise.resolve();
    expect(detach).toHaveBeenCalled();
});
