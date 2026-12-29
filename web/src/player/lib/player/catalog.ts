/**
 * Catalog client for the v2 player (SPEC v2 section 6).
 *
 * Primary shapes are the arm33 additions:
 *   GET /api/v1/search?q=                  (player-shaped, our catalog only)
 *   GET /api/v1/shows/:imdbId/episodes     (gains skipTimes per episode)
 *   GET /api/v1/segments/:imdbId/:season   (season-at-a-time segments,
 *                                           each with referenceDuration)
 * Those ship separately as arm33. Until they answer, every function
 * here falls back to what production already serves (the unversioned
 * /api/search and the per-episode segments endpoint), so the player
 * works today and gets sharper when arm33 lands. Parsing is
 * defensive: unknown extra fields are ignored, missing fields
 * degrade to nulls, and a malformed payload yields empty results
 * rather than a throw.
 */
import { requestSignal, type FetchFn } from '../resolver';
import { fetchSegments } from '../api.ts';
import type {
  EpisodeInfo,
  EpisodeSegment,
  SeasonSegmentSet,
  ShowEpisodes,
  ShowResult,
  SkipTime,
} from './types.ts';

export const BASE = 'https://introhater.com';

function getFetch(fetchFn?: FetchFn): FetchFn {
  const f = fetchFn || (globalThis.fetch as FetchFn | undefined);
  if (!f) throw new Error('No network stack is available in this context.');
  return f;
}

/**
 * Fetch JSON and report whether the request itself succeeded.
 * Callers that only need the payload use getJson; the search path
 * needs the distinction between "the catalog answered, no matches"
 * and "the request failed (rate limited, server error, offline)",
 * because the two must look different on screen.
 */
async function getJsonDetailed(
  fetchFn: FetchFn | undefined,
  url: string,
): Promise<{ data: unknown | null; ok: boolean; status: number }> {
  try {
    const res = await getFetch(fetchFn)(url, { signal: requestSignal() });
    if (!res || !res.ok) return { data: null, ok: false, status: res ? res.status : 0 };
    return { data: (await res.json()) as unknown, ok: true, status: res.status };
  } catch {
    return { data: null, ok: false, status: 0 };
  }
}

async function getJson(fetchFn: FetchFn | undefined, url: string): Promise<unknown | null> {
  return (await getJsonDetailed(fetchFn, url)).data;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && isFinite(v) ? v : null;
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

function mapV1Result(raw: unknown): ShowResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const imdbId = str(o.imdbId) || str(o.imdbID);
  if (!imdbId || !/^tt\d+$/.test(imdbId)) return null;
  const cov = (o.coverage || null) as Record<string, unknown> | null;
  return {
    imdbId,
    title: str(o.title) || str(o.Title) || imdbId,
    year: str(o.year) || str(o.Year),
    type: str(o.type) || str(o.Type) || 'series',
    poster: str(o.poster) || str(o.Poster),
    inCatalog: true,
    coverage: cov
      ? {
          episodesWithSkips: num(cov.episodesWithSkips) ?? 0,
          episodesTracked: num(cov.episodesTracked) ?? 0,
          seasonsCovered: Array.isArray(cov.seasonsCovered)
            ? (cov.seasonsCovered as unknown[]).filter(
                (n): n is number => typeof n === 'number',
              )
            : [],
        }
      : null,
  };
}

/**
 * Search titles for the player. Kept as the plain-results wrapper
 * over searchCatalogDetailed (open catalog: catalog hits carry
 * coverage, provider-only hits are marked inCatalog: false).
 */
export async function searchCatalog(
  q: string,
  fetchFn?: FetchFn,
): Promise<ShowResult[]> {
  return (await searchCatalogDetailed(q, fetchFn)).results;
}

export interface CatalogSearchOutcome {
  results: ShowResult[];
  /**
   * True only when every request failed (rate limited, server
   * error, or network down), so the caller can say search is
   * unavailable instead of silently showing an empty list. An
   * answered search with no matches is not a failure.
   */
  failed: boolean;
  /**
   * True when some (not all) sources failed, so the caller can
   * warn that results may be incomplete instead of presenting a
   * partial list as the whole answer.
   */
  partial: boolean;
}

/**
 * Search, open catalog edition. The versioned player search (our
 * catalog, with coverage) and the site's unversioned /api/search
 * (catalog plus the external metadata provider, with inCatalog
 * flags) run together and merge: catalog hits first with their
 * coverage, then titles only the provider knows, marked
 * inCatalog: false. A title we have no skips for is still a valid
 * result: it opens, plays through the user's addons, and is where
 * new skip timings come from.
 */
export async function searchCatalogDetailed(
  q: string,
  fetchFn?: FetchFn,
): Promise<CatalogSearchOutcome> {
  const query = q.trim();
  if (!query) return { results: [], failed: false, partial: false };
  const [v1, legacy] = await Promise.all([
    searchCatalogV1(query, fetchFn),
    searchCatalogLegacy(query, fetchFn),
  ]);
  const seen = new Set<string>();
  const merged: ShowResult[] = [];
  for (const r of [...v1.results, ...legacy.results]) {
    if (seen.has(r.imdbId)) continue;
    seen.add(r.imdbId);
    merged.push(r);
  }
  for (const r of merged) notePoster(r.imdbId, r.poster);
  // An exact title match outranks everything, including catalog
  // hits: twenty near matches must never bury the show the user
  // typed. Stable sort keeps the catalog-first order otherwise.
  const ql = query.toLowerCase();
  merged.sort((a, b) => {
    const ea = a.title.toLowerCase() === ql ? 0 : 1;
    const eb = b.title.toLowerCase() === ql ? 0 : 1;
    return ea - eb;
  });
  return {
    results: merged.slice(0, 20),
    failed: !merged.length && v1.failed && legacy.failed,
    partial: v1.failed !== legacy.failed,
  };
}

async function searchCatalogV1(
  q: string,
  fetchFn?: FetchFn,
): Promise<{ results: ShowResult[]; failed: boolean }> {
  const { data, ok } = await getJsonDetailed(
    fetchFn,
    `${BASE}/api/v1/search?q=${encodeURIComponent(q)}`,
  );
  if (!data) return { results: [], failed: !ok };
  const list = Array.isArray(data)
    ? data
    : Array.isArray((data as Record<string, unknown>).results)
      ? ((data as Record<string, unknown>).results as unknown[])
      : [];
  return {
    results: list
      .map(mapV1Result)
      .filter((r): r is ShowResult => r !== null)
      .slice(0, 20),
    failed: false,
  };
}

async function searchCatalogLegacy(
  q: string,
  fetchFn?: FetchFn,
): Promise<{ results: ShowResult[]; failed: boolean }> {
  const { data: raw, ok } = await getJsonDetailed(
    fetchFn,
    `${BASE}/api/search?q=${encodeURIComponent(q)}`,
  );
  const data = raw as Record<string, unknown> | null;
  if (!data) return { results: [], failed: !ok };
  const list = Array.isArray(data.Search) ? (data.Search as unknown[]) : [];
  const mapped: { r: ShowResult; inCatalog: boolean }[] = [];
  for (const item of list) {
    const r = mapV1Result(item);
    if (!r) continue;
    const inCatalog = (item as Record<string, unknown>).inCatalog === true;
    // The legacy shape carries no coverage object; catalog hits
    // keep the flag, provider-only hits are the open catalog.
    mapped.push({ r: { ...r, inCatalog, coverage: inCatalog ? r.coverage : null }, inCatalog });
  }
  mapped.sort((a, b) => Number(b.inCatalog) - Number(a.inCatalog));
  return { results: mapped.map((x) => x.r), failed: false };
}

/* ------------------------------------------------------------------ */
/* Home coverage grid                                                  */
/* ------------------------------------------------------------------ */

/**
 * The home grid is coverage, not popularity: /api/catalog's media
 * map, filtered to entries with posters and segments, sorted by
 * segment count. Cached in memory for the session; the endpoint is
 * heavy, so failures quietly yield an empty grid.
 */
let gridCache: ShowResult[] | null = null;

export async function fetchCoverageGrid(fetchFn?: FetchFn): Promise<ShowResult[]> {
  if (gridCache) return gridCache;
  // Ask the server for its own biggest-first page: the endpoint is
  // a DataTables feed whose default page is 25 title-sorted rows,
  // so an unparameterized fetch sorted only that alphabetical
  // sample and the "biggest first" grid topped out at whatever
  // happened to start with A. Column 2 is totalSegments.
  const data = (await getJson(
    fetchFn,
    `${BASE}/api/catalog?start=0&length=100&order%5B0%5D%5Bcolumn%5D=2&order%5B0%5D%5Bdir%5D=desc`,
  )) as Record<string, unknown> | null;
  const media = data && typeof data.media === 'object' ? (data.media as Record<string, unknown>) : null;
  if (!media) return [];
  const out: ShowResult[] = [];
  for (const raw of Object.values(media)) {
    if (!raw || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    const imdbId = str(o.imdbId);
    const poster = str(o.poster);
    const total = num(o.totalSegments) ?? 0;
    if (!imdbId || !poster || poster === 'N/A' || total <= 0) continue;
    out.push({
      imdbId,
      title: str(o.title) || imdbId,
      year: str(o.year),
      type: str(o.type) || 'series',
      poster,
      coverage: null,
      totalSegments: total,
    });
  }
  out.sort((a, b) => (b.totalSegments ?? 0) - (a.totalSegments ?? 0));
  for (const r of out) notePoster(r.imdbId, r.poster);
  gridCache = out.slice(0, 24);
  return gridCache;
}

/* ------------------------------------------------------------------ */
/* Episodes                                                            */
/* ------------------------------------------------------------------ */

function mapSkipTimes(raw: unknown): Record<string, SkipTime> | null {
  if (!raw) return null;
  const out: Record<string, SkipTime> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      const label = str(o.label);
      const start = num(o.start);
      const end = num(o.end);
      if (label && start !== null && end !== null && end > start) out[label] = { start, end };
    }
  } else if (typeof raw === 'object') {
    for (const [label, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const o = v as Record<string, unknown>;
      const start = num(o.start);
      const end = num(o.end);
      if (start !== null && end !== null && end > start) out[label] = { start, end };
    }
  }
  return Object.keys(out).length ? out : null;
}

export function mapEpisodesPayload(data: unknown, imdbId: string): ShowEpisodes | null {
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  const list = Array.isArray(o.episodes) ? (o.episodes as unknown[]) : [];
  const episodes: EpisodeInfo[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as Record<string, unknown>;
    const season = num(e.season);
    const episode = num(e.episode);
    if (season === null || episode === null) continue;
    const strList = (v: unknown): string[] =>
      Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    episodes.push({
      season,
      episode,
      segmentCount: num(e.segmentCount) ?? 0,
      labels: strList(e.labels),
      live: strList(e.live),
      inReview: strList(e.inReview),
      skipTimes: mapSkipTimes(e.skipTimes),
      runtime: num(e.runtime),
      title: str(e.title),
    });
  }
  episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return {
    imdbId: str(o.imdbId) || imdbId,
    title: str(o.title),
    year: str(o.year),
    type: str(o.type),
    totalSegments: num(o.totalSegments) ?? episodes.reduce((n, e) => n + e.segmentCount, 0),
    episodes,
    inCatalog: true,
  };
}

// Reuse the show page read during Play and concurrent ranking, but
// never pin a failed response (Retry must make a new request).
const shows = new Map<string, { at: number; result: Promise<ShowEpisodes | null> }>();

export function fetchShowEpisodes(imdbId: string, fetchFn?: FetchFn): Promise<ShowEpisodes | null> {
  if (fetchFn) return readShow(imdbId, fetchFn);
  const hit = shows.get(imdbId);
  if (hit && Date.now() - hit.at < 45_000) return hit.result;
  const result = readShow(imdbId).catch(() => null);
  shows.set(imdbId, { at: Date.now(), result });
  void result.then(show => {
    if (!show && shows.get(imdbId)?.result === result) shows.delete(imdbId);
  });
  return result;
}

async function readShow(
  imdbId: string,
  fetchFn?: FetchFn,
): Promise<ShowEpisodes | null> {
  // The Cinemeta document is needed in two of the three
  // outcomes (name enrichment, and the not-in-catalog
  // fallback), so start it now and let it race the catalog
  // call instead of paying both serially.
  const metaP = fetchMetaShow(imdbId, fetchFn).catch(() => null);
  const { data, ok, status } = await getJsonDetailed(
    fetchFn,
    `${BASE}/api/v1/shows/${encodeURIComponent(imdbId)}/episodes`,
  );
  if (ok) {
    const show = mapEpisodesPayload(data, imdbId);
    // A payload with no episodes and no title is an empty shell,
    // not a catalog show: it must not block the metadata fallback.
    if (show && (show.episodes.length || show.title)) {
      // Our catalog stores timings, not episode names, so catalog
      // rows used to render as bare "Episode 1", "Episode 2" while
      // non-catalog shows got real titles from Cinemeta. Borrow the
      // names (and runtimes) from the same Cinemeta document the
      // fallback uses; a failed lookup just leaves the numbers.
      if (show.episodes.some((e) => !e.title)) {
        const meta = await metaP;
        if (meta) {
          const byKey = new Map(meta.episodes.map((e) => [e.season + ':' + e.episode, e]));
          for (const ep of show.episodes) {
            const m = byKey.get(ep.season + ':' + ep.episode);
            if (!m) continue;
            if (!ep.title && m.title) ep.title = m.title;
            if (ep.runtime === null && m.runtime !== null) ep.runtime = m.runtime;
          }
        }
      }
      return show;
    }
  } else if (status !== 404) {
    // Rate limited, server error, or offline: that is a load
    // failure, not proof the title is absent. Returning null puts
    // the page in its Retry state instead of dressing the failure
    // up as a zero-skip show from the metadata fallback.
    return null;
  }
  // Open catalog: the title is not in our database yet. Build the
  // episode list from public metadata (Cinemeta, Stremio's official
  // metadata addon) so the show still opens and plays; every label
  // is missing, which is exactly what the page should say.
  return metaP;
}

/* ------------------------------------------------------------------ */
/* External metadata fallback (open catalog)                           */
/* ------------------------------------------------------------------ */

export const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';

function parseRuntimeSec(v: unknown): number | null {
  if (typeof v === 'number' && isFinite(v) && v > 0) return v;
  if (typeof v === 'string') {
    const m = v.match(/(\d+)\s*min/);
    if (m) return parseInt(m[1], 10) * 60;
  }
  return null;
}

/**
 * Episode list for a title our catalog does not carry, from
 * Cinemeta's meta document (videos array for series). Movies have
 * no episode list anywhere in this player (catalog movies behave
 * the same), so a movie meta yields an empty episode list with the
 * show header filled in.
 */
export async function fetchMetaShow(
  imdbId: string,
  fetchFn?: FetchFn,
): Promise<ShowEpisodes | null> {
  for (const type of ['series', 'movie']) {
    const data = (await getJson(
      fetchFn,
      `${CINEMETA_BASE}/meta/${type}/${encodeURIComponent(imdbId)}.json`,
    )) as Record<string, unknown> | null;
    const meta = data && typeof data.meta === 'object' ? (data.meta as Record<string, unknown>) : null;
    if (!meta) continue;
    const videos = Array.isArray(meta.videos) ? (meta.videos as unknown[]) : [];
    const episodes: EpisodeInfo[] = [];
    for (const raw of videos) {
      if (!raw || typeof raw !== 'object') continue;
      const v = raw as Record<string, unknown>;
      const season = num(v.season);
      const episode = num(v.episode);
      if (season === null || episode === null) continue;
      episodes.push({
        season,
        episode,
        segmentCount: 0,
        labels: [],
        live: [],
        inReview: [],
        skipTimes: null,
        runtime: parseRuntimeSec(v.runtime),
        title: str(v.name) || str(v.title),
      });
    }
    episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
    const released = str(meta.released);
    return {
      imdbId,
      title: str(meta.name) || str(meta.title),
      year: str(meta.year) || (released ? released.slice(0, 4) : null),
      type,
      totalSegments: 0,
      episodes,
      inCatalog: false,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Contribute hand-off (open catalog submissions)                      */
/* ------------------------------------------------------------------ */

export interface ContributeDraft {
  imdbId: string;
  season?: number;
  episode?: number;
  label?: string;
  start?: number;
  end?: number;
}

export const CONTRIBUTE_DRAFT_KEY = 'ihContributeDraft';

/**
 * The contribute hand-off, same-origin edition. The player never
 * submits directly: the contribute form owns identity (site
 * sign-in) and the moderation queue. The draft rides localStorage
 * instead of the URL, so episode and timing details never land in
 * browser history, server logs, or analytics, and the draft
 * survives the sign-in round trip on this device: contribute.js
 * restores it after login and clears it only once a submission is
 * accepted. Times are plain seconds, the form's accepted format.
 */
export function saveContributeDraft(d: ContributeDraft): void {
  try {
    localStorage.setItem(
      CONTRIBUTE_DRAFT_KEY,
      JSON.stringify({
        imdb: d.imdbId,
        season: d.season ?? null,
        episode: d.episode ?? null,
        label: d.label ?? null,
        start: d.start !== undefined ? Math.round(d.start * 10) / 10 : null,
        end: d.end !== undefined ? Math.round(d.end * 10) / 10 : null,
        savedAt: Date.now(),
      }),
    );
  } catch {
    /* storage unavailable (private mode, quota): the form still opens, unfilled */
  }
}

export function contributePageUrl(): string {
  return `${BASE}/contribute.html`;
}

/**
 * The contribute page, prefilled by URL. Kept for surfaces that
 * cannot share storage with the site (the extension player lives
 * on its own origin) and for older links. The web player uses
 * saveContributeDraft instead.
 */
export function buildContributeUrl(args: {
  imdbId: string;
  season?: number;
  episode?: number;
  label?: string;
  start?: number;
  end?: number;
}): string {
  const p = new URLSearchParams();
  p.set('imdb', args.imdbId);
  if (args.season !== undefined) p.set('season', String(args.season));
  if (args.episode !== undefined) p.set('episode', String(args.episode));
  if (args.label) p.set('label', args.label);
  if (args.start !== undefined) p.set('start', String(Math.round(args.start * 10) / 10));
  if (args.end !== undefined) p.set('end', String(Math.round(args.end * 10) / 10));
  return `${BASE}/contribute.html?${p.toString()}`;
}

/* ------------------------------------------------------------------ */
/* Season segments                                                     */
/* ------------------------------------------------------------------ */

function mapSegmentList(raw: unknown): EpisodeSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: EpisodeSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const start = num(o.start);
    const end = num(o.end);
    if (start === null || end === null || end <= start) continue;
    out.push({
      start,
      end,
      label: typeof o.label === 'string' ? o.label : 'Intro',
      referenceDuration: num(o.referenceDuration),
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Parse a season-endpoint payload in any of the shapes the arm33
 * addition plausibly takes: an episodes array of per-episode
 * objects, an episodes map keyed by episode number, or a flat
 * segment list carrying videoIds. Returns null when nothing usable
 * is present.
 */
export function parseSeasonPayload(data: unknown): SeasonSegmentSet | null {
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  const byEpisode: SeasonSegmentSet['byEpisode'] = new Map();

  const takeEpisode = (ep: number, value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const v = value as Record<string, unknown>;
    // v1 returns { Intro: [...], Credits: [...] } per episode.
    // Keep compatibility with the earlier { segments: [...] } shape.
    const rows = Array.isArray(v.segments) ? v.segments : Object.entries(v).flatMap(([label, group]) =>
      Array.isArray(group) ? group.map(row => ({ label, ...row })) : []);
    const segments = mapSegmentList(rows);
    if (!segments.length && !Array.isArray(v.segments)) return;
    byEpisode.set(ep, {
      segments,
      referenceDuration: num(v.referenceDuration) ?? segments.find(s => s.referenceDuration)?.referenceDuration ?? null,
      durationObservations: num(v.durationObservations) ?? num(rows[0]?.durationObservations) ?? 0,
    });
  };

  if (Array.isArray(o.episodes)) {
    for (const item of o.episodes) {
      if (!item || typeof item !== 'object') continue;
      const ep = num((item as Record<string, unknown>).episode);
      if (ep !== null) takeEpisode(ep, item);
    }
  } else if (o.episodes && typeof o.episodes === 'object') {
    for (const [k, v] of Object.entries(o.episodes as Record<string, unknown>)) {
      const ep = parseInt(k, 10);
      if (isFinite(ep)) takeEpisode(ep, v);
    }
  } else if (Array.isArray(o.segments)) {
    // Flat list: group by the episode number in each videoId.
    for (const item of o.segments as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const s = item as Record<string, unknown>;
      const vid = str(s.videoId) || '';
      const m = vid.match(/:(\d+):(\d+)$/);
      if (!m) continue;
      const ep = parseInt(m[2], 10);
      const cur = byEpisode.get(ep) || { segments: [], referenceDuration: null, durationObservations: 0 };
      cur.segments.push(...mapSegmentList([item]));
      if (cur.referenceDuration === null) cur.referenceDuration = num(s.referenceDuration);
      byEpisode.set(ep, cur);
    }
  }
  if (!byEpisode.size && !(o.episodes && typeof o.episodes === 'object' && !Object.keys(o.episodes).length)) return null;
  return { byEpisode, fromSeasonEndpoint: true };
}

const seasonCache = new Map<string, { at: number; set: SeasonSegmentSet }>();
export const SEASON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Coalesce the parallel warm, duration check and segment setup. A
// failed season read falls back only for the active episode in App.
const seasonReads = new Map<string, Promise<SeasonSegmentSet>>();

export async function fetchSeasonSegments(
  imdbId: string,
  season: number,
  fetchFn?: FetchFn,
  now: number = Date.now(),
): Promise<SeasonSegmentSet> {
  const key = imdbId + ':' + season;
  const hit = seasonCache.get(key);
  if (hit && now - hit.at < SEASON_CACHE_TTL_MS) return hit.set;
  const pending = seasonReads.get(key);
  if (pending) return pending;
  const read = getJson(fetchFn, `${BASE}/api/v1/segments/${encodeURIComponent(imdbId)}/${season}`)
    .then(data => {
      const parsed = parseSeasonPayload(data);
      if (parsed) seasonCache.set(key, { at: now, set: parsed });
      return parsed ?? { byEpisode: new Map(), fromSeasonEndpoint: false, degraded: true };
    }).finally(() => seasonReads.delete(key));
  seasonReads.set(key, read);
  return read;
}

export async function fetchEpisodesIndividually(
  imdbId: string,
  season: number,
  episodeNumbers: number[],
  fetchFn?: FetchFn,
): Promise<SeasonSegmentSet> {
  const byEpisode: SeasonSegmentSet['byEpisode'] = new Map();
  let degraded = false;
  // Bounded fan-out: at most 4 episode reads in flight, so opening
  // a long season does not fire dozens of concurrent requests.
  const queue = [...episodeNumbers];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (;;) {
      const ep = queue.shift();
      if (ep === undefined) return;
      try {
        const segs = await fetchSegments(`${imdbId}:${season}:${ep}`, fetchFn);
        const refDur = segs.find((s) => s.referenceDuration != null)?.referenceDuration ?? null;
        byEpisode.set(ep, {
          segments: segs.map((s) => ({
            start: s.start,
            end: s.end,
            label: s.type,
            referenceDuration: s.referenceDuration ?? null,
          })),
          referenceDuration: refDur,
          durationObservations: 0,
        });
      } catch {
        degraded = true;
        byEpisode.set(ep, { segments: [], referenceDuration: null, durationObservations: 0 });
      }
    }
  });
  await Promise.all(workers);
  return { byEpisode, fromSeasonEndpoint: false, degraded };
}

/* ------------------------------------------------------------------ */
/* Posters from public metadata                                        */
/* ------------------------------------------------------------------ */

/**
 * Poster for an IMDb ID from the IMDb suggestion endpoint (the
 * extension already holds its host permission; metadata is
 * decoration and this never blocks playback).
 */
/**
 * Posters the app has already seen (search results, the coverage
 * grid) are the most reliable poster source there is: the API
 * served them moments ago. The show page checks this cache before
 * asking anyone else, because the IMDb suggestion endpoint it used
 * to rely on alone frequently returns nothing for series, which
 * left popular shows (Breaking Bad) with a blank placeholder box
 * while other pages on the same site showed the real poster.
 */
const posterCache = new Map<string, string>();

export function notePoster(imdbId: string, poster: string | null | undefined): void {
  if (imdbId && poster) posterCache.set(imdbId, poster);
}

export function cachedPoster(imdbId: string): string | null {
  return posterCache.get(imdbId) ?? null;
}

export async function posterForImdb(imdbId: string, fetchFn?: FetchFn): Promise<string | null> {
  const cached = cachedPoster(imdbId);
  if (cached) return cached;
  const first = imdbId.charAt(2) || 't';
  const data = (await getJson(
    fetchFn,
    `https://v3.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(imdbId)}.json`,
  )) as Record<string, unknown> | null;
  const list = data && Array.isArray(data.d) ? (data.d as unknown[]) : [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    if (o.id !== imdbId) continue;
    const img = o.i as Record<string, unknown> | undefined;
    const url = img ? str(img.imageUrl) : null;
    if (url) {
      notePoster(imdbId, url);
      return url;
    }
  }
  // Last resort: the metahub poster pattern our own API uses for
  // catalog posters. If it 404s, the img onError in the page drops
  // back to the title placeholder, so returning it is safe.
  return `https://images.metahub.space/poster/small/${encodeURIComponent(imdbId)}/img`;
}
