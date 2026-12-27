/**
 * Filename and formatting helpers for the debrid web player.
 *
 * Plain-TypeScript port of the working prototype's helpers
 * (~/workspace/introhater-webplayer/prototype.html): same video
 * extension list, same SxxExx / NxNN parsing, same title cleanup.
 * Pure functions only, the node test suite exercises them directly.
 */

export const VIDEO_EXTS = [
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.m2ts', '.ts',
  '.mpg', '.mpeg', '.wmv', '.flv', '.ogv',
];

/**
 * iOS (including iPadOS posing as macOS): WebKit there cannot
 * play MKV/AVI/WMV containers at all, which the ladder and the
 * ranker both need to know.
 */
export function isIOSPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function pad2(n: number): string {
  return (n < 10 ? '0' : '') + n;
}

/** Seconds to m:ss (or h:mm:ss), the prototype's fmtTime. */
export function fmtTime(s: number): string {
  const total = Math.max(0, Math.round(s));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = total % 60;
  return (h > 0 ? h + ':' + pad2(m) : String(m)) + ':' + pad2(ss);
}

export function fmtSize(b: number | null | undefined): string {
  if (b == null) return '';
  if (b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return (b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

export function baseName(p: string | null | undefined): string {
  return (p || '').split('/').pop() || '';
}

export function isVideo(name: string | null | undefined): boolean {
  const n = (name || '').toLowerCase();
  return VIDEO_EXTS.some((ext) => n.slice(-ext.length) === ext);
}

/** Build an application/x-www-form-urlencoded body (Real-Debrid POSTs). */
export function formBody(obj: Record<string, string>): URLSearchParams {
  const p = new URLSearchParams();
  Object.keys(obj).forEach((k) => p.append(k, obj[k]));
  return p;
}

export interface ParsedFilename {
  title: string;
  year: string | null;
  season: number | null;
  episode: number | null;
}

/**
 * Guess title / year / season / episode from a release file name.
 * SxxExx wins over NxNN; the title is cut at the first quality or
 * group tag. A bare file name cannot produce an IMDb ID, the player
 * asks the user for that.
 */
export function parseFilename(name: string): ParsedFilename {
  const base = (name || '')
    .split('/')
    .pop()!
    .replace(/\.[a-z0-9]{2,4}$/i, '');
  let season: number | null = null;
  let episode: number | null = null;
  const m =
    base.match(/S(\d{1,2})[\s._-]*E(\d{1,3})/i) || base.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  if (m) {
    season = parseInt(m[1], 10);
    episode = parseInt(m[2], 10);
  }
  const ym = base.match(/(19|20)\d\d/);
  const title = base
    .replace(/[._]+/g, ' ')
    .replace(/S\d{1,2}E\d{1,3}.*$/i, '')
    .replace(/\b\d{1,2}x\d{1,3}\b.*$/, '')
    .replace(/\b(19|20)\d\d\b.*$/, '')
    .replace(
      /\b(480p|576p|720p|1080p|1440p|2160p|4k|uhd|web|webrip|web-dl|bluray|brrip|hdtv|dvdrip|x264|x265|h264|h265|hevc|avc|aac|ac3|dts|ddp?\d|mp3|amzn|nf|hulu|hbo|proper|repack|extended|remux)\b.*$/i,
      '',
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
  return { title, year: ym ? ym[0] : null, season, episode };
}
