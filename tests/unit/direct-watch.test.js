const path = require('path');
const fs = require('fs');
const os = require('os');

let watchDirect;
beforeAll(() => {
    const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ih-direct-')), 'direct.cjs');
    require('esbuild').buildSync({
        entryPoints: [path.resolve(__dirname, '../../web/src/player/lib/player/direct.ts')],
        platform: 'node', bundle: true, outfile,
    });
    ({ watchDirect } = require(outfile));
});

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function media() {
    return Object.assign(new EventTarget(), {
        readyState: 3, paused: false, videoWidth: 1920, currentTime: 0,
        buffered: { length: 0 }, error: null,
    });
}

test('ready state alone cannot strand an attach and a late playing event is ignored', () => {
    const v = media(), fail = jest.fn(), started = jest.fn();
    watchDirect(v, fail, started);
    jest.advanceTimersByTime(15000);
    v.dispatchEvent(new Event('playing'));
    expect(fail).toHaveBeenCalledWith('first-frame');
    expect(started).not.toHaveBeenCalled();
});

test('replacement publishes only the name of the file that actually plays', () => {
    const v = media(), publish = jest.fn();
    const cancel = watchDirect(v, jest.fn(), () => publish('first'));
    cancel();
    const stop = watchDirect(v, jest.fn(), () => publish('second'));
    v.paused = true;
    v.dispatchEvent(new Event('playing'));
    jest.advanceTimersByTime(50000);
    expect(publish).not.toHaveBeenCalled();
    v.paused = false;
    v.dispatchEvent(new Event('playing'));
    expect(publish.mock.calls).toEqual([['second']]);
    stop();
});

test('growing buffer can extend only to 45 seconds', () => {
    const v = media(), fail = jest.fn();
    v.buffered = { length: 1, start: () => 0, end: () => performance.now() / 1000 };
    watchDirect(v, fail, jest.fn());
    jest.advanceTimersByTime(44999);
    expect(fail).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(fail).toHaveBeenCalledTimes(1);
});

test('dimensions arriving after playing establish playback without a second event', () => {
    const v = media(), fail = jest.fn(), started = jest.fn();
    const stop = watchDirect(v, fail, started);
    v.videoWidth = 0;
    v.dispatchEvent(new Event('playing'));
    expect(started).not.toHaveBeenCalled();
    v.videoWidth = 1920;
    jest.advanceTimersByTime(60000);
    expect(started).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
    stop();
});

test('a picture permanently stops the clock, including after rebuffering', () => {
    const v = media(), fail = jest.fn(), started = jest.fn();
    const stop = watchDirect(v, fail, started);
    v.dispatchEvent(new Event('playing'));
    v.readyState = 1;
    jest.advanceTimersByTime(90000);
    expect(fail).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledTimes(1);
    stop();
});

test('fast error wins once, and audio-only playing never establishes a picture', () => {
    const v = media(), fail = jest.fn(), started = jest.fn();
    v.videoWidth = 0;
    watchDirect(v, fail, started);
    v.dispatchEvent(new Event('playing'));
    v.error = {};
    v.dispatchEvent(new Event('error'));
    expect(fail).toHaveBeenCalledWith('media-error');
    jest.advanceTimersByTime(60000);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(started).not.toHaveBeenCalled();
});
