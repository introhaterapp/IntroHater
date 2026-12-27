/**
 * Shared types for the v2 player (SPEC v2). Surface-agnostic: the
 * extension shell today, the web shell later, same shapes.
 */

export interface Coverage {
  episodesWithSkips: number;
  episodesTracked: number;
  /** Season numbers with any coverage, when the backend provides them. */
  seasonsCovered: number[];
}

export interface ShowResult {
  imdbId: string;
  title: string;
  year: string | null;
  type: string;
  poster: string | null;
  coverage: Coverage | null;
  /** Home-grid tiles come from /api/catalog and carry a raw segment total. */
  totalSegments?: number;
  /**
   * False when the title comes from the external metadata provider
   * and is not in the IntroHater catalog yet (open catalog): it can
   * still be opened and played; it just has no skip data.
   */
  inCatalog?: boolean;
}

export interface SkipTime {
  start: number;
  end: number;
}

export interface EpisodeInfo {
  season: number;
  episode: number;
  segmentCount: number;
  labels: string[];
  live: string[];
  inReview: string[];
  /** Per-label {start, end} from the arm33 episodes extension; null until it ships. */
  skipTimes: Record<string, SkipTime> | null;
  runtime: number | null;
  title: string | null;
}

export interface ShowEpisodes {
  imdbId: string;
  title: string | null;
  year: string | null;
  /** 'series' or 'movie' when known; movies have no episode list. */
  type?: string | null;
  totalSegments: number;
  episodes: EpisodeInfo[];
  /** False when the episode list came from external metadata (open catalog). */
  inCatalog?: boolean;
}

export interface SeasonSegmentSet {
  /** episode number -> that episode's segments and reference data */
  byEpisode: Map<
    number,
    {
      segments: EpisodeSegment[];
      referenceDuration: number | null;
      durationObservations: number;
    }
  >;
  /** True when the season endpoint (arm33) answered; false on per-episode fallback. */
  fromSeasonEndpoint: boolean;
  /** True when any part of the set came from a failed request; such sets are never cached. */
  degraded?: boolean;
}

export interface EpisodeSegment {
  start: number;
  end: number;
  label: string;
  referenceDuration?: number | null;
}

export type CandidateSource = 'cloud' | 'addon' | 'paste' | 'local';

export interface ReleaseMeta {
  container: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  /** 2160, 1080, 720, 576, 480 or null when unknown. */
  quality: number | null;
  sourceTag: string | null;
  group: string | null;
  hi10p: boolean;
  dolbyVision: boolean;
  isCam: boolean;
  is3d: boolean;
  isArchiveImage: boolean;
}

export interface StreamCandidate {
  /** Stable local id: source plus a discriminator. Never a URL. */
  id: string;
  source: CandidateSource;
  addonId?: string;
  addonName?: string;
  /** Display title (addon name/title text, or the cloud file name). */
  title: string;
  /** Effective file name used for release parsing. */
  filename: string;
  /** Direct stream URL when the source already has one (addon direct links). */
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  size?: number | null;
  seeders?: number | null;
  bingeGroup?: string | null;
  notWebReady?: boolean;
  /** true = confirmed cached, false = confirmed uncached, null = unknown. */
  cached?: boolean | null;
  durationSec?: number | null;
  meta: ReleaseMeta;
  /** Cloud and paste candidates resolve through the provider at pick time. */
  resolve?: () => Promise<{ url: string; name: string; rdFileId?: string; rdStreamable?: boolean }>;
}

export interface ReleaseFingerprint {
  group: string | null;
  sourceTag: string | null;
  container: string | null;
  videoCodec: string | null;
  addonId: string | null;
}

export function fingerprintOf(c: StreamCandidate): ReleaseFingerprint {
  return {
    group: c.meta.group,
    sourceTag: c.meta.sourceTag,
    container: c.meta.container,
    videoCodec: c.meta.videoCodec,
    addonId: c.addonId ?? null,
  };
}

/** Local key for failure memory: hash when known, else a normalized file name. */
export function candidateKey(c: StreamCandidate): string {
  if (c.infoHash) return 'hash:' + c.infoHash.toLowerCase() + ':' + (c.fileIdx ?? -1);
  return 'name:' + c.filename.toLowerCase().replace(/\s+/g, ' ').trim();
}
