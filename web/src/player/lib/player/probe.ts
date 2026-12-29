/**
 * The pre-play header probe (SPEC v2 section 9).
 *
 * Before committing to the top candidate, the player range
 * fetches its head and parses what is cheaply knowable:
 * container (magic bytes), and for MP4-family files the mvhd
 * duration, codec boxes and the chapter (chpl) box. A detached
 * video element gives the authoritative duration where the
 * surface allows it. A failed probe demotes the candidate; the
 * ladder promotes the next one without user involvement.
 *
 * Everything here is best-effort by design: a moov atom at the
 * end of the file, a CDN that ignores Range, or a container we
 * do not parse yields a partial result, never a throw.
 */
import type { FetchFn } from '../resolver';
import type { ChapterMark } from './confidence.ts';

export interface ProbeResult {
  ok: boolean;
  container: string | null;
  durationSec: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  mixedAudio?: boolean;
  chapters: ChapterMark[] | null;
  error: string | null;
}

export function detectContainer(bytes: Uint8Array): string | null {
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    // EBML: distinguish WebM from Matroska by the DocType string.
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    if (/webm/i.test(head)) return 'webm';
    return 'mkv';
  }
  if (bytes.length >= 8 && new TextDecoder('latin1').decode(bytes.subarray(4, 8)) === 'ftyp') {
    return 'mp4';
  }
  if (bytes.length >= 4 && new TextDecoder('latin1').decode(bytes.subarray(0, 4)) === 'RIFF') {
    return 'avi';
  }
  return null;
}

function u32(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}
function u64(b: Uint8Array, off: number): number {
  return u32(b, off) * 2 ** 32 + u32(b, off + 4);
}
function typeAt(b: Uint8Array, off: number): string {
  return new TextDecoder('latin1').decode(b.subarray(off, off + 4));
}

const VIDEO_BOXES: Record<string, string> = {
  avc1: 'h264',
  avc3: 'h264',
  hev1: 'hevc',
  hvc1: 'hevc',
  av01: 'av1',
  vp09: 'vp9',
  mp4v: 'mpeg4',
};
const AUDIO_BOXES: Record<string, string> = {
  mp4a: 'aac',
  'ac-3': 'ac3',
  'ec-3': 'eac3',
  Opus: 'opus',
  fLaC: 'flac',
};

/**
 * Walk top-level and moov-level MP4 boxes inside the fetched
 * range. Returns whatever was knowable from the bytes present.
 */
export function parseMp4(bytes: Uint8Array): Omit<ProbeResult, 'ok' | 'error' | 'container'> {
  const out: Omit<ProbeResult, 'ok' | 'error' | 'container'> = {
    durationSec: null,
    videoCodec: null,
    audioCodec: null,
    chapters: null,
  };
  const scan = (start: number, end: number, depth: number): void => {
    let off = start;
    while (off + 8 <= end && off + 8 <= bytes.length) {
      let size = u32(bytes, off);
      const type = typeAt(bytes, off + 4);
      let header = 8;
      if (size === 1 && off + 16 <= bytes.length) {
        size = u64(bytes, off + 8);
        header = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < header) break;
      const boxEnd = Math.min(off + size, bytes.length, end);
      if (type === 'mvhd' && off + header < boxEnd) {
        const version = bytes[off + header];
        const tsOff = off + header + (version === 1 ? 20 : 12);
        const durOff = tsOff + 4;
        if (version <= 1 && durOff + (version === 1 ? 8 : 4) <= boxEnd) {
          const timescale = u32(bytes, tsOff);
          const duration = version === 1 ? u64(bytes, durOff) : u32(bytes, durOff);
          if (timescale > 0 && duration > 0) out.durationSec = duration / timescale;
        }
      } else if (VIDEO_BOXES[type] && !out.videoCodec) {
        out.videoCodec = VIDEO_BOXES[type];
      } else if (AUDIO_BOXES[type]) {
        if (out.audioCodec && out.audioCodec !== AUDIO_BOXES[type]) out.mixedAudio = true;
        out.audioCodec ??= AUDIO_BOXES[type];
      } else if (type === 'stsd' && depth <= 5 && off + header + 8 <= boxEnd) {
        // Sample entries follow the full-box flags and entry count.
        if (u32(bytes, off + header + 4)) scan(off + header + 8, boxEnd, depth + 1);
      } else if (type === 'chpl') {
        out.chapters = parseChpl(bytes, off + header, boxEnd);
      }
      if ((type === 'moov' || type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl') && depth < 5) {
        scan(off + header, Math.min(off + size, end), depth + 1);
      }
      if (off + size > end) break;
      off += size;
    }
  };
  scan(0, bytes.length, 0);
  return out;
}

function parseChpl(bytes: Uint8Array, start: number, end: number): ChapterMark[] | null {
  try {
    let off = start;
    const version = bytes[off];
    off += version === 1 ? 12 : 8; // version/flags + reserved (+ 64-bit count slot)
    if (off + 4 > end) return null;
    const count = u32(bytes, off);
    off += 4;
    const chapters: ChapterMark[] = [];
    for (let i = 0; i < count && off < end; i++) {
      if (off + 8 > bytes.length) break;
      const start100ns = u64(bytes, off);
      off += 8;
      const titleLen = bytes[off];
      off += 1;
      const title = new TextDecoder('utf-8').decode(bytes.subarray(off, off + titleLen));
      off += titleLen;
      chapters.push({ start: start100ns / 1e7, title });
    }
    return chapters.length ? chapters : null;
  } catch {
    return null;
  }
}

/**
 * Range-fetch the head of a URL and parse it. The fetch is
 * aborted once enough bytes arrive; CDNs that ignore Range
 * still work (we simply stop reading).
 */
export async function probeUrl(
  url: string,
  fetchFn?: FetchFn,
  maxBytes: number = 512 * 1024,
): Promise<ProbeResult> {
  const f = fetchFn || (globalThis.fetch as FetchFn | undefined);
  if (!f) return { ok: false, container: null, durationSec: null, videoCodec: null, audioCodec: null, chapters: null, error: 'no-network' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await f(url, { headers: { Range: `bytes=0-${maxBytes - 1}` }, signal: ctrl.signal });
    if (!res.ok && res.status !== 206) {
      return { ok: false, container: null, durationSec: null, videoCodec: null, audioCodec: null, chapters: null, error: 'HTTP ' + res.status };
    }
    let bytes: Uint8Array;
    if (res.body && typeof (res.body as ReadableStream).getReader === 'function') {
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        total += value.length;
        if (total >= maxBytes) break;
      }
      try {
        await reader.cancel();
      } catch {
        /* stream already closed */
      }
      bytes = new Uint8Array(total);
      let at = 0;
      for (const ch of chunks) {
        bytes.set(ch.subarray(0, Math.max(0, maxBytes - at)), at);
        at += ch.length;
        if (at >= maxBytes) break;
      }
    } else {
      const buf = await res.arrayBuffer();
      bytes = new Uint8Array(buf).subarray(0, maxBytes);
    }
    const container = detectContainer(bytes);
    const parsed = container === 'mp4'
      ? parseMp4(bytes)
      : { durationSec: null, videoCodec: null, audioCodec: null, chapters: null };
    return { ok: true, container, ...parsed, error: null };
  } catch (e) {
    return {
      ok: false,
      container: null,
      durationSec: null,
      videoCodec: null,
      audioCodec: null,
      chapters: null,
      error: e instanceof Error ? e.message : 'probe failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Browser-side duration and first-frame truth from a detached
 * video element. Resolves (never rejects) with what was learned
 * before the timeout.
 */
export function probeWithElement(
  url: string,
  timeoutMs: number = 10000,
  makeVideo: () => HTMLVideoElement = () => document.createElement('video'),
): Promise<{ durationSec: number | null; videoWidth: number; error: string | null }> {
  return new Promise((resolve) => {
    const v = makeVideo();
    let settled = false;
    const finish = (out: { durationSec: number | null; videoWidth: number; error: string | null }) => {
      if (settled) return;
      settled = true;
      try {
        v.removeAttribute('src');
        v.load();
      } catch {
        /* detached element; nothing to clean */
      }
      resolve(out);
    };
    const timer = setTimeout(
      () => finish({ durationSec: null, videoWidth: 0, error: 'metadata-timeout' }),
      timeoutMs,
    );
    v.preload = 'metadata';
    v.muted = true;
    v.addEventListener('loadedmetadata', () => {
      clearTimeout(timer);
      finish({
        durationSec: isFinite(v.duration) && v.duration > 0 ? v.duration : null,
        videoWidth: v.videoWidth || 0,
        error: null,
      });
    });
    v.addEventListener('error', () => {
      clearTimeout(timer);
      finish({ durationSec: null, videoWidth: 0, error: 'media-error' });
    });
    try {
      v.src = url;
    } catch {
      clearTimeout(timer);
      finish({ durationSec: null, videoWidth: 0, error: 'media-error' });
    }
  });
}
