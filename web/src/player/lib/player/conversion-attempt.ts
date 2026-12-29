import type { ConvertStreamCallbacks, ConvertStreamHandle } from './convert';
import { APPEND_SETTLE_MS, msRemaining } from './convert-policy';

/** Bound waits outside the engine's read loop too, including dynamic
 * imports, script load, sourceopen, pending appends and final flush. */
export async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number,
  settling?: () => boolean,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      const expire = () => reject(new Error('first-frame-timeout'));
      timer = setTimeout(() => {
        if (settling?.()) timer = setTimeout(expire, APPEND_SETTLE_MS);
        else expire();
      }, msRemaining(deadline, Date.now()));
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The engine attaches media before returning a detachable handle.
 * Guard that write as well as callbacks during the ownership gap. */
export async function startStream(
  convert: typeof import('./convert').convertToMp4Stream,
  url: string,
  video: HTMLVideoElement,
  current: () => boolean,
  opts: ConvertStreamCallbacks & { deadlineAt: number },
): Promise<ConvertStreamHandle> {
  let closed = false;
  let started = false;
  let attached = '';
  const active = () => !closed && current();
  const guarded = new Proxy(video, {
    set(target, key, value) {
      if (!active()) {
        if (key === 'src') URL.revokeObjectURL(value);
        throw new Error('source-replaced');
      }
      if (key === 'src') attached = value;
      return Reflect.set(target, key, value, target);
    },
    get(target, key) {
      if (key === 'play') return () => active() ? target.play() : Promise.resolve();
      return Reflect.get(target, key, target);
    },
  });
  let rejectStart!: (e: Error) => void;
  const failure = new Promise<never>((_, reject) => { rejectStart = reject; });
  const work = convert(url, guarded, {
    deadlineAt: opts.deadlineAt,
    onStage: s => { if (active()) opts.onStage?.(s); },
    onProgress: p => { if (active()) opts.onProgress?.(p); },
    onComplete: () => { if (active()) opts.onComplete?.(); },
    onFirstFrame: () => {
      if (!active()) return;
      started = true;
      opts.onFirstFrame?.();
    },
    onError: e => {
      if (!active()) return;
      if (started) opts.onError?.(e);
      else rejectStart(e);
    },
  });
  try {
    const handle = await beforeDeadline(Promise.race([work, failure]), opts.deadlineAt, () => !!attached);
    return { detach() { closed = true; handle.detach(); } };
  } catch (error) {
    closed = true;
    void work.then(handle => handle.detach(), () => {});
    if (attached) {
      URL.revokeObjectURL(attached);
      if (current() && video.src === attached) {
        video.removeAttribute('src');
        video.load();
      }
    }
    throw error;
  }
}
