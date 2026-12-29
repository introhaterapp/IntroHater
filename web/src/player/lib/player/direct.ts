import { bufferedEndAt, directExpired } from './convert-policy';

/** One lifetime per URL, including provider renditions and local blobs.
 * A decoded frame awaiting a gesture is safe. Metadata or enough bytes
 * for future playback alone do not prove the browser started playing. */
export function watchDirect(
  video: HTMLVideoElement,
  fail: (kind: 'first-frame' | 'no-video' | 'media-error') => void,
  started: () => void,
): () => void {
  const start = performance.now();
  let lastGrowth = start;
  let highWater = 0;
  let playable = false;
  let sawPlaying = false;
  const timer = setInterval(check, 500);
  function check() {
    // WebKit can expose dimensions just after the playing event.
    if (sawPlaying && !video.paused && video.readyState >= 2 && video.videoWidth > 0) {
      playing();
      return;
    }
    if (video.paused && video.readyState >= 2 && video.videoWidth > 0) {
      clearInterval(timer);
      return;
    }
    const now = performance.now();
    if (directExpired(start, lastGrowth, now, playable)) {
      stop();
      fail(video.readyState >= 2 && !video.videoWidth ? 'no-video' : 'first-frame');
      return;
    }
    const end = bufferedEndAt(video.buffered, video.currentTime);
    if (end > highWater) {
      highWater = end;
      lastGrowth = now;
    }
  }
  function playing() {
    sawPlaying = !video.paused;
    if (!video.videoWidth || video.readyState < 2 || video.paused) return;
    playable = true;
    clearInterval(timer);
    started();
  }
  function error() {
    if (!video.error) return;
    stop();
    fail('media-error');
  }
  function stop() {
    clearInterval(timer);
    video.removeEventListener('playing', playing);
    video.removeEventListener('error', error);
  }
  video.addEventListener('playing', playing);
  video.addEventListener('error', error);
  return stop;
}
