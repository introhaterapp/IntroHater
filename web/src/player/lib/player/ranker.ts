/**
 * Stream ranking, probing order and the fallback ladder's choice
 * logic (SPEC v2 section 9). Pure and injectable: browser
 * capabilities and measured throughput arrive as parameters, so
 * the node suite can pin the ordering.
 *
 * Order of business: hard filters drop hopeless candidates before
 * scoring; availability tiers dominate; sticky release memory
 * floats a known-good release shape inside its tier; then audio
 * (the silent-picture trap), video (capability gated), container,
 * quality (4K opt-in only), and bitrate sanity. Uncached
 * candidates are manual-only: auto-picking one starts a long
 * provider fetch, so they are ranked for the picker, never for
 * autoplay.
 */
import type { ReleaseFingerprint, ReleaseMeta, StreamCandidate } from './types.ts';
import { candidateKey } from './types.ts';
import { isIOSPlatform } from '../debrid/parse.ts';

/* ------------------------------------------------------------------ */
/* Release parsing                                                     */
/* ------------------------------------------------------------------ */

export function parseRelease(text: string): ReleaseMeta {
  const t = ' ' + (text || '').toLowerCase().replace(/[._]/g, ' ') + ' ';
  const ext = (text || '').toLowerCase().match(/\.([a-z0-9]{2,4})(?:\s|$)/);
  let container: string | null = null;
  if (/\.mkv\b/.test(text.toLowerCase())) container = 'mkv';
  else if (/\.mp4\b|\bm4v\b/.test(text.toLowerCase())) container = 'mp4';
  else if (/\.webm\b/.test(text.toLowerCase())) container = 'webm';
  else if (/\.avi\b/.test(text.toLowerCase())) container = 'avi';
  else if (/\.wmv\b/.test(text.toLowerCase())) container = 'wmv';
  else if (ext && ['ts', 'm2ts', 'mov'].includes(ext[1])) container = ext[1];

  let videoCodec: string | null = null;
  if (/\b(hi10p|10 ?bit.*(x264|h ?264))\b/.test(t)) videoCodec = 'h264-hi10p';
  else if (/\b(hevc|x265|h ?265)\b/.test(t)) videoCodec = 'hevc';
  else if (/\b(av1)\b/.test(t)) videoCodec = 'av1';
  else if (/\b(vp9)\b/.test(t)) videoCodec = 'vp9';
  else if (/\b(x264|h ?264|avc)\b/.test(t)) videoCodec = 'h264';
  else if (/\b(xvid|divx)\b/.test(t)) videoCodec = 'mpeg4';
  else if (/\bmpeg ?2\b/.test(t)) videoCodec = 'mpeg2';

  let audioCodec: string | null = null;
  if (/\b(truehd|atmos)\b/.test(t)) audioCodec = 'truehd';
  else if (/\bdts\b/.test(t)) audioCodec = 'dts';
  else if (/\b(e[ -]?ac[ -]?3|ec-3|dolby digital plus)\b|\bdd(?:\+|p)/.test(t)) audioCodec = 'eac3';
  else if (/\b(ac[ -]?3|dolby digital)\b/.test(t)) audioCodec = 'ac3';
  else if (/\bflac\b/.test(t)) audioCodec = 'flac';
  else if (/\bopus\b/.test(t)) audioCodec = 'opus';
  else if (/\baac\b/.test(t)) audioCodec = 'aac';
  else if (/\bmp3\b/.test(t)) audioCodec = 'mp3';

  let quality: number | null = null;
  if (/\b(2160p|4k|uhd)\b/.test(t)) quality = 2160;
  else if (/\b1440p\b/.test(t)) quality = 1440;
  else if (/\b1080p\b/.test(t)) quality = 1080;
  else if (/\b720p\b/.test(t)) quality = 720;
  else if (/\b576p\b/.test(t)) quality = 576;
  else if (/\b480p\b/.test(t)) quality = 480;

  let sourceTag: string | null = null;
  if (/\bremux\b/.test(t)) sourceTag = 'REMUX';
  else if (/\b(web ?-?dl|webdl)\b/.test(t)) sourceTag = 'WEB-DL';
  else if (/\bwebrip\b/.test(t)) sourceTag = 'WEBRip';
  else if (/\b(bluray|blu ?ray|bdrip|brrip)\b/.test(t)) sourceTag = 'BluRay';
  else if (/\bhdtv\b/.test(t)) sourceTag = 'HDTV';
  else if (/\bdvdrip\b/.test(t)) sourceTag = 'DVDRip';

  const groupMatch = (text || '').match(/[-.]([A-Za-z0-9]+)(?:\.[a-z0-9]{2,4})?\s*$/) ||
    (text || '').match(/\[([A-Za-z0-9]+)\]/);
  const knownTags = /^(mkv|mp4|webm|avi|x264|x265|h264|h265|hevc|aac|ac3|dts|1080p|720p|2160p|480p|web|dl|bluray|hdtv)$/i;

  return {
    container,
    videoCodec,
    audioCodec,
    quality,
    sourceTag,
    group: groupMatch && !knownTags.test(groupMatch[1]) ? groupMatch[1] : null,
    hi10p: videoCodec === 'h264-hi10p',
    dolbyVision: /\b(dolby vision|dovi|dv)\b/.test(t) && !/\bhdr10\b/.test(t),
    isCam: /\b(cam|ts|telesync|telecine|hdcam|hdts)\b/.test(t),
    is3d: /\b3d\b/.test(t) || /\b(sbs|half ?ou)\b/.test(t),
    isArchiveImage: /\.(iso|rar|zip|7z)\b/i.test(text || '') || /\b(bdmv|video_ts)\b/i.test(text || ''),
  };
}

/** Fill a candidate's release meta from its effective file name (hints first). */
export function withParsedMeta(c: StreamCandidate): StreamCandidate {
  const parsed = parseRelease(c.filename + '\n' + c.title);
  return { ...c, meta: {
    ...parsed,
    container: parsed.container ?? c.meta.container,
    audioCodec: c.meta.audioCodec ?? parsed.audioCodec,
    videoCodec: c.meta.videoCodec ?? parsed.videoCodec,
  } };
}

export function needsIOSAudioConversion(codec: string | null): boolean {
  return !!codec && ['ac3', 'eac3', 'dts', 'truehd', 'flac'].includes(codec);
}

/* ------------------------------------------------------------------ */
/* Hard filters                                                        */
/* ------------------------------------------------------------------ */

export interface EpisodeRef {
  season: number | null;
  episode: number | null;
  type: 'movie' | 'series';
}

export const MIN_EPISODE_BYTES = 80 * 1024 * 1024;
export const MIN_MOVIE_BYTES = 300 * 1024 * 1024;

export function hardFilterReason(c: StreamCandidate, ref: EpisodeRef): string | null {
  const m = withParsedMeta(c).meta;
  if (m.isCam) return 'cam-or-ts';
  if (m.is3d) return '3d';
  if (m.isArchiveImage) return 'archive-or-image';
  if (m.container === 'avi' || m.container === 'wmv') return 'container';
  if (ref.type === 'series' && ref.season !== null && ref.episode !== null) {
    const se = c.filename.match(/S(\d{1,2})[\s._-]*E(\d{1,3})/i);
    if (se && (parseInt(se[1], 10) !== ref.season || parseInt(se[2], 10) !== ref.episode)) {
      return 'wrong-episode';
    }
  }
  if (c.size != null && c.size > 0) {
    const min = ref.type === 'movie' ? MIN_MOVIE_BYTES : MIN_EPISODE_BYTES;
    if (c.size < min) return 'too-small';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

export interface RankContext {
  ref: EpisodeRef;
  allow4k: boolean;
  /** Sticky release memory for this show and season, when one exists. */
  memory?: ReleaseFingerprint | null;
  /** video codec -> rank (lower is better), from mediaCapabilities probing. */
  videoRank?: (codec: string | null) => number;
  /** Measured connection throughput in Mbps, when known. */
  throughputMbps?: number | null;
  /** Expected runtime in seconds, for bitrate sanity. */
  runtimeSec?: number | null;
  /** Reference duration of the episode's skip data, for the duration tie-break. */
  referenceDuration?: number | null;
  /** Fingerprints (candidateKey) known to have failed before. */
  failureMemory?: Map<string, string>;
}

export interface RankedCandidate {
  candidate: StreamCandidate;
  /** Lower sorts first. */
  score: number;
  tier: number;
  manualOnly: boolean;
  needsProbe: boolean;
  knownBad: boolean;
  parts: Record<string, number>;
}

const AUDIO_RANK: Record<string, number> = {
  aac: 0,
  opus: 0,
  mp3: 1,
  ac3: 2,
  eac3: 2,
  dts: 3,
  truehd: 3,
  flac: 3,
};

export function audioRank(codec: string | null): number {
  if (codec == null) return 1; // unknown sits between the safe and the risky
  return AUDIO_RANK[codec] ?? 1;
}

export function defaultVideoRank(codec: string | null): number {
  switch (codec) {
    case 'h264':
      return 0;
    case 'vp9':
      return 1;
    case 'av1':
      return 2;
    case 'hevc':
      return 2;
    case 'h264-hi10p':
      return 4;
    case 'mpeg4':
    case 'mpeg2':
      return 4;
    default:
      return 1; // unknown: middle, the probe decides
  }
}

function qualityRank(c: StreamCandidate, allow4k: boolean): number {
  const q = c.meta.quality;
  const webdl = c.meta.sourceTag === 'WEB-DL' ? 0 : 1;
  if (allow4k) {
    if (q === 2160) return 0 + webdl * 0.1;
    if (q === 1080) return 1 + webdl * 0.1;
    if (q === 720) return 2;
    if (q == null) return 2.5;
    return 3;
  }
  if (q === 1080) return 0 + webdl * 0.1;
  if (q === 720) return 1;
  if (q === 2160) return 2; // 4K is never the silent default
  if (q == null) return 1.5;
  return 3;
}

export function availabilityTier(c: StreamCandidate): number {
  if (c.url && c.cached === true) return 0; // direct URL the addon marks cached
  if (c.cached === true) return 1; // hash confirmed cached
  if (c.source === 'cloud' || c.source === 'local') return 1; // already the user's file
  return 2;
}

export function fingerprintMatches(a: ReleaseFingerprint, b: ReleaseFingerprint): boolean {
  const fields: (keyof ReleaseFingerprint)[] = ['group', 'sourceTag', 'container', 'videoCodec', 'addonId'];
  let compared = 0;
  for (const f of fields) {
    if (a[f] && b[f]) {
      compared++;
      if (a[f] !== b[f]) return false;
    }
  }
  return compared >= 2;
}

export function rankCandidates(
  input: StreamCandidate[],
  ctx: RankContext,
): { ranked: RankedCandidate[]; dropped: { candidate: StreamCandidate; reason: string }[] } {
  const dropped: { candidate: StreamCandidate; reason: string }[] = [];
  const ranked: RankedCandidate[] = [];
  const videoRank = ctx.videoRank || defaultVideoRank;

  for (const raw of input) {
    const c = withParsedMeta(raw);
    const reason = hardFilterReason(c, ctx.ref);
    if (reason) {
      dropped.push({ candidate: c, reason });
      continue;
    }
    const tier = availabilityTier(c);
    const fp: ReleaseFingerprint = {
      group: c.meta.group,
      sourceTag: c.meta.sourceTag,
      container: c.meta.container,
      videoCodec: c.meta.videoCodec,
      addonId: c.addonId ?? null,
    };
    const sticky = ctx.memory && fingerprintMatches(fp, ctx.memory) ? 1 : 0;
    const parts: Record<string, number> = {
      tier,
      sticky: sticky ? -0.5 : 0, // floats within the tier, never across tiers
      audio: audioRank(c.meta.audioCodec),
      video: videoRank(c.meta.videoCodec) + (c.meta.dolbyVision ? 2 : 0),
      container:
        c.meta.container === 'mp4' || c.meta.container === 'webm'
          ? 0
          : c.meta.container === 'mkv'
            ? isIOSPlatform()
              ? 4
              : 1
            : 0.5,
      quality: qualityRank(c, ctx.allow4k),
      notWebReady: c.notWebReady ? 1 : 0,
    };
    // Fully native: a container, video codec and audio codec
    // this browser plays exactly as served, no conversion and
    // no provider transcode. A native candidate wins its tier
    // outright (-30 outweighs every quality, container and
    // bitrate delta inside a tier, but never crosses a tier):
    // an instant start beats a paper quality edge that costs
    // minutes of conversion. The picker still lists the rest
    // for anyone who wants them.
    parts.native =
      (c.meta.container === 'mp4' || c.meta.container === 'webm') &&
      videoRank(c.meta.videoCodec) <= 1 &&
      audioRank(c.meta.audioCodec) <= 1
        ? -30
        : 0;
    // Bitrate sanity: estimate from size over runtime.
    if (c.size && ctx.runtimeSec && ctx.runtimeSec > 0) {
      const mbps = (c.size * 8) / ctx.runtimeSec / 1e6;
      parts.bitrate = mbps < 1 ? 1 : mbps > 25 ? 1 : 0;
      if (ctx.throughputMbps && mbps > 0.6 * ctx.throughputMbps) parts.bitrate += 1;
    } else {
      parts.bitrate = 0;
    }
    // Duration tie-break needs a duration; cloud files may carry one.
    if (ctx.referenceDuration && c.durationSec) {
      parts.durationMatch = Math.min(2, Math.abs(c.durationSec - ctx.referenceDuration) / 30);
    } else {
      parts.durationMatch = 0;
    }
    const score =
      parts.tier * 100 +
      parts.sticky +
      parts.native +
      parts.audio * 10 +
      parts.video * 5 +
      parts.container * 3 +
      parts.quality * 2 +
      parts.notWebReady * 4 +
      parts.bitrate * 2 +
      parts.durationMatch;
    const knownBad = !!ctx.failureMemory?.has(candidateKey(c));
    ranked.push({
      candidate: c,
      score: score + (knownBad ? 1000 : 0),
      tier,
      manualOnly: c.cached === false || knownBad,
      needsProbe: c.meta.container === 'mkv' || c.meta.container == null,
      knownBad,
      parts,
    });
  }

  ranked.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    // Tie-breaks: same bingeGroup or release group as the remembered
    // release first, then seeders.
    const am = ctx.memory && a.candidate.meta.group && a.candidate.meta.group === ctx.memory.group ? 0 : 1;
    const bm = ctx.memory && b.candidate.meta.group && b.candidate.meta.group === ctx.memory.group ? 0 : 1;
    if (am !== bm) return am - bm;
    return (b.candidate.seeders ?? 0) - (a.candidate.seeders ?? 0);
  });
  return { ranked, dropped };
}

/* ------------------------------------------------------------------ */
/* The fallback ladder's choice                                        */
/* ------------------------------------------------------------------ */

export type FailureKind =
  | 'resolve-timeout'
  | 'metadata-timeout'
  | 'first-frame'
  | 'media-error'
  | 'no-video'
  | 'no-audio'
  | 'container'
  | 'duration-band'
  | 'declined'
  | 'unknown';

const FAILED_PROPERTY: Partial<Record<FailureKind, keyof ReleaseMeta>> = {
  'no-audio': 'audioCodec',
  container: 'container',
  'no-video': 'videoCodec',
};

/**
 * The next candidate after a failure must differ in the property
 * that failed: a different audio codec after an audio failure, a
 * different container after a container failure. Near-identical
 * retries are wasted time.
 */
export function nextCandidate(
  ranked: RankedCandidate[],
  failedKeys: Set<string>,
  lastFailure: { candidate: StreamCandidate; kind: FailureKind } | null,
): RankedCandidate | null {
  const prop = lastFailure ? FAILED_PROPERTY[lastFailure.kind] : undefined;
  const failedValue = lastFailure && prop ? lastFailure.candidate.meta[prop] : undefined;
  for (const r of ranked) {
    if (r.manualOnly) continue;
    const key = candidateKey(r.candidate);
    if (failedKeys.has(key)) continue;
    if (prop && failedValue != null && r.candidate.meta[prop] === failedValue) continue;
    return r;
  }
  return null;
}

/** Which copy-C tag a candidate earns: audio risk, video risk, or neither. */
export function failureTag(c: StreamCandidate): 'Audio may fail' | 'Video may fail' | null {
  if (audioRank(c.meta.audioCodec) >= 2) return 'Audio may fail';
  if (c.meta.videoCodec === 'hevc' || c.meta.videoCodec === 'h264-hi10p' || c.meta.dolbyVision) {
    return 'Video may fail';
  }
  return null;
}
