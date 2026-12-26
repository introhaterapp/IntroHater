/**
 * Stremio addon protocol client (SPEC v2 section 8).
 *
 * The user pastes their own addon manifest URLs. Those URLs usually
 * embed the user's debrid key (that is how Stremio addons carry
 * configuration), so every manifest URL is treated as a secret:
 * stored locally only, and redacted from every message this module
 * produces. Nothing here ever logs a URL.
 *
 * Rules implemented, per the spec:
 *   - Manifests cached 24h, stale-while-revalidate; fetch timeout
 *     5s; a failed refresh never invalidates a cached manifest.
 *   - Validation: the manifest must offer the stream resource for
 *     movie/series with IMDb (tt) id prefixes, or it is reported
 *     incompatible with the reason.
 *   - Streams are probed lazily only (clicked episode, resume
 *     episode, next episode during credits). Nothing here bulk
 *     probes; the caller decides when a probe is allowed.
 *   - Requests render at 8s with whatever arrived; hard abort 20s.
 *   - Response limits: 5 MB body, 500 streams parsed per response,
 *     50 carried into ranking. Items are validated one by one; a
 *     malformed item is dropped, never fatal.
 *   - behaviorHints are read before title text; externalUrl is
 *     ignored entirely.
 *   - Failure isolation: allSettled semantics; 3 consecutive
 *     failures pause an addon for 5 minutes, then 30; a 429 honors
 *     Retry-After and stops probing for that addon.
 */
import type { FetchFn } from '../resolver';
import type { StreamCandidate } from './types.ts';

export interface KV {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface AddonManifest {
  id?: string;
  name?: string;
  version?: string;
  resources?: unknown;
  types?: unknown;
  idPrefixes?: unknown;
  [k: string]: unknown;
}

export interface AddonRecord {
  /** Local id: a short hash of the manifest URL. The URL itself is the secret. */
  id: string;
  manifestUrl: string;
  name: string | null;
  manifest: AddonManifest | null;
  manifestAt: number;
  incompatibleReason: string | null;
  consecutiveFailures: number;
  pausedUntil: number;
}

export const MANIFEST_TTL_MS = 24 * 60 * 60 * 1000;
export const MANIFEST_TIMEOUT_MS = 5000;
export const STREAMS_RENDER_MS = 8000;
export const STREAMS_ABORT_MS = 20000;
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_STREAMS_PARSED = 500;
export const MAX_STREAMS_CARRIED = 50;

const ADDONS_KEY = 'ihPlayer.addons';

export function addonIdFor(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i++) h = ((h * 33) ^ url.charCodeAt(i)) >>> 0;
  return 'addon-' + h.toString(36);
}

/** Redact a manifest URL for display: origin plus a tail marker, never the path. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + '/.../manifest.json';
  } catch {
    return 'addon manifest URL';
  }
}

export function validateManifestUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const url = (raw || '').trim();
  if (!url) return { ok: false, error: 'Paste an addon manifest URL first.' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      ok: false,
      error: 'That does not look like a Stremio addon manifest. Paste the URL that ends in manifest.json.',
    };
  }
  if (!/^https?:$/.test(parsed.protocol) || !/\/manifest\.json(\?.*)?$/.test(parsed.pathname + (parsed.search || ''))) {
    if (!parsed.pathname.endsWith('manifest.json')) {
      return {
        ok: false,
        error: 'That does not look like a Stremio addon manifest. Paste the URL that ends in manifest.json.',
      };
    }
  }
  return { ok: true, url };
}

interface ResourceDecl {
  name?: string;
  types?: unknown;
  idPrefixes?: unknown;
}

function resourceDecls(manifest: AddonManifest): ResourceDecl[] {
  const res = manifest.resources;
  if (!Array.isArray(res)) return [];
  return res.map((r) =>
    typeof r === 'string' ? { name: r } : ((r || {}) as ResourceDecl),
  );
}

/**
 * Why an addon cannot serve us streams, or null when it can. Only
 * the stream resource, only movie/series, only IMDb ID prefixes.
 */
export function manifestIncompatibility(manifest: AddonManifest | null): string | null {
  if (!manifest) return 'The manifest could not be read.';
  const decls = resourceDecls(manifest);
  const stream = decls.find((d) => d.name === 'stream');
  if (!stream) return 'This addon does not offer streams.';
  const types = (stream.types ?? manifest.types) as unknown;
  if (Array.isArray(types) && types.length && !types.some((t) => t === 'movie' || t === 'series')) {
    return 'This addon does not serve movies or series.';
  }
  const prefixes = (stream.idPrefixes ?? manifest.idPrefixes) as unknown;
  // A prefix list in which no entry can prefix an IMDb ID (tt...)
  // cannot serve us. An absent list means the addon decides.
  if (
    Array.isArray(prefixes) &&
    prefixes.length &&
    !prefixes.some(
      (p) => typeof p === 'string' && p.length > 0 && ('tt'.startsWith(p) || p.startsWith('tt')),
    )
  ) {
    return 'This addon does not serve IMDb IDs.';
  }
  return null;
}

export function streamBaseFromManifest(manifestUrl: string): string {
  return manifestUrl.replace(/\/manifest\.json(\?.*)?$/, '');
}

async function fetchWithTimeout(
  fetchFn: FetchFn,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetchFn(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export class AddonStore {
  private records: AddonRecord[] = [];
  private loaded = false;
  private kv: KV;
  private fetchFn?: FetchFn;
  private now: () => number;

  constructor(kv: KV, fetchFn?: FetchFn, now: () => number = () => Date.now()) {
    this.kv = kv;
    this.fetchFn = fetchFn;
    this.now = now;
  }

  private fetch(fetchFn?: FetchFn): FetchFn {
    const f = fetchFn || this.fetchFn || (globalThis.fetch as FetchFn | undefined);
    if (!f) throw new Error('No network stack is available in this context.');
    return f;
  }

  async load(): Promise<AddonRecord[]> {
    if (this.loaded) return this.records;
    this.loaded = true;
    try {
      const raw = await this.kv.get(ADDONS_KEY);
      if (Array.isArray(raw)) {
        this.records = raw.filter(
          (r): r is AddonRecord =>
            !!r && typeof r === 'object' && typeof (r as AddonRecord).manifestUrl === 'string',
        );
      }
    } catch {
      this.records = [];
    }
    return this.records;
  }

  private async persist(): Promise<void> {
    try {
      await this.kv.set(ADDONS_KEY, this.records);
    } catch {
      /* storage unavailable; addons still work for this session */
    }
  }

  list(): AddonRecord[] {
    return [...this.records];
  }

  async add(manifestUrl: string, fetchFn?: FetchFn): Promise<AddonRecord> {
    const id = addonIdFor(manifestUrl);
    const existing = this.records.find((r) => r.id === id);
    if (existing) return existing;
    const rec: AddonRecord = {
      id,
      manifestUrl,
      name: null,
      manifest: null,
      manifestAt: 0,
      incompatibleReason: null,
      consecutiveFailures: 0,
      pausedUntil: 0,
    };
    this.records.push(rec);
    await this.refreshManifest(rec, fetchFn).catch(() => undefined);
    await this.persist();
    return rec;
  }

  async remove(id: string): Promise<void> {
    this.records = this.records.filter((r) => r.id !== id);
    await this.persist();
  }

  async move(id: string, dir: -1 | 1): Promise<void> {
    const i = this.records.findIndex((r) => r.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= this.records.length) return;
    const [rec] = this.records.splice(i, 1);
    this.records.splice(j, 0, rec);
    await this.persist();
  }

  isPaused(rec: AddonRecord): boolean {
    return rec.pausedUntil > this.now();
  }

  /**
   * Fetch (or revalidate) a manifest. A fresh-enough cached
   * manifest is returned instantly and refreshed in the
   * background; a failed refresh never invalidates the cache.
   */
  async refreshManifest(rec: AddonRecord, fetchFn?: FetchFn): Promise<AddonManifest | null> {
    const stale = !rec.manifest || this.now() - rec.manifestAt > MANIFEST_TTL_MS;
    if (rec.manifest && !stale) return rec.manifest;
    if (rec.manifest && stale) {
      // Stale-while-revalidate: serve the cache, refresh behind.
      void this.fetchManifestNow(rec, fetchFn).catch(() => undefined);
      return rec.manifest;
    }
    return this.fetchManifestNow(rec, fetchFn);
  }

  private async fetchManifestNow(rec: AddonRecord, fetchFn?: FetchFn): Promise<AddonManifest | null> {
    try {
      const res = await fetchWithTimeout(this.fetch(fetchFn), rec.manifestUrl, MANIFEST_TIMEOUT_MS);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      if (text.length > MAX_BODY_BYTES) throw new Error('Manifest too large.');
      const manifest = JSON.parse(text) as AddonManifest;
      rec.manifest = manifest;
      rec.manifestAt = this.now();
      rec.name = typeof manifest.name === 'string' ? manifest.name : rec.name;
      rec.incompatibleReason = manifestIncompatibility(manifest);
      await this.persist();
      return manifest;
    } catch {
      // A failed refresh never invalidates a cached manifest.
      if (!rec.manifest) rec.incompatibleReason = 'The manifest could not be read.';
      return rec.manifest;
    }
  }

  private noteFailure(rec: AddonRecord, retryAfterSec?: number): void {
    rec.consecutiveFailures++;
    if (retryAfterSec && retryAfterSec > 0) {
      rec.pausedUntil = Math.max(rec.pausedUntil, this.now() + retryAfterSec * 1000);
    }
    if (rec.consecutiveFailures >= 3) {
      const backoff = rec.consecutiveFailures >= 4 ? 30 * 60 * 1000 : 5 * 60 * 1000;
      rec.pausedUntil = Math.max(rec.pausedUntil, this.now() + backoff);
    }
    void this.persist();
  }

  private noteSuccess(rec: AddonRecord): void {
    rec.consecutiveFailures = 0;
    void this.persist();
  }

  /**
   * One lazy probe: streams for a single episode or movie from
   * every configured addon, settled independently. Resolves at
   * the render deadline with whatever arrived; anything still in
   * flight is aborted at the hard deadline. Never throws.
   */
  async queryStreams(
    type: 'movie' | 'series',
    id: string,
    fetchFn?: FetchFn,
  ): Promise<{ candidates: StreamCandidate[]; anyRateLimited: boolean }> {
    const f = this.fetch(fetchFn);
    const candidates: StreamCandidate[] = [];
    let anyRateLimited = false;
    const jobs: Promise<void>[] = [];

    for (const rec of this.records) {
      if (this.isPaused(rec)) continue;
      if (rec.incompatibleReason) continue;
      const job = (async () => {
        const manifest = rec.manifest ?? (await this.refreshManifest(rec, fetchFn));
        if (!manifest || rec.incompatibleReason) return;
        const base = streamBaseFromManifest(rec.manifestUrl);
        const url = `${base}/stream/${type}/${encodeURIComponent(id)}.json`;
        const ctrl = new AbortController();
        const hardTimer = setTimeout(() => ctrl.abort(), STREAMS_ABORT_MS);
        try {
          const res = await f(url, { signal: ctrl.signal });
          if (res.status === 429) {
            anyRateLimited = true;
            const ra = Number(res.headers?.get?.('Retry-After')) || undefined;
            this.noteFailure(rec, ra ?? 300);
            return;
          }
          if (!res.ok) {
            this.noteFailure(rec);
            return;
          }
          const text = await res.text();
          if (text.length > MAX_BODY_BYTES) {
            this.noteFailure(rec);
            return;
          }
          const parsed = JSON.parse(text) as { streams?: unknown };
          const items = Array.isArray(parsed.streams) ? parsed.streams.slice(0, MAX_STREAMS_PARSED) : [];
          let carried = 0;
          for (const item of items) {
            if (carried >= MAX_STREAMS_CARRIED) break;
            const c = streamItemToCandidate(item, rec);
            if (c) {
              candidates.push(c);
              carried++;
            }
          }
          this.noteSuccess(rec);
        } catch {
          this.noteFailure(rec);
        } finally {
          clearTimeout(hardTimer);
        }
      })();
      jobs.push(job);
    }

    // Render deadline: return with whatever has arrived by 8s.
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise((r) => setTimeout(r, STREAMS_RENDER_MS)),
    ]);
    return { candidates, anyRateLimited };
  }
}

/* ------------------------------------------------------------------ */
/* Stream item validation                                              */
/* ------------------------------------------------------------------ */

interface RawStreamItem {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  url?: unknown;
  infoHash?: unknown;
  fileIdx?: unknown;
  externalUrl?: unknown;
  behaviorHints?: {
    filename?: unknown;
    videoSize?: unknown;
    bingeGroup?: unknown;
    notWebReady?: unknown;
  };
}

function cachedFromText(text: string): boolean | null {
  if (/⚡/.test(text)) return true;
  if (/\bcached\b/i.test(text)) return true;
  if (/\[(RD|TB|AD|PM)\+\]/i.test(text)) return true;
  if (/\b(RD|TB)\+/.test(text)) return true;
  return null;
}

/**
 * One addon stream item -> candidate, or null when the item is
 * malformed or cannot be played in the player (externalUrl-only
 * items are ignored entirely, per the spec). Addon text is
 * untrusted; it is carried as data and rendered with textContent
 * semantics by the UI.
 */
export function streamItemToCandidate(item: unknown, rec: AddonRecord): StreamCandidate | null {
  if (!item || typeof item !== 'object') return null;
  const o = item as RawStreamItem;
  const url = typeof o.url === 'string' && /^https?:\/\//.test(o.url) ? o.url : undefined;
  const infoHash =
    typeof o.infoHash === 'string' && /^[a-f0-9]{40}$/i.test(o.infoHash)
      ? o.infoHash.toLowerCase()
      : undefined;
  if (!url && !infoHash) return null;
  const hints = o.behaviorHints || {};
  const titleText = [o.name, o.title, o.description]
    .filter((x): x is string => typeof x === 'string')
    .join('\n');
  const filename =
    (typeof hints.filename === 'string' && hints.filename) ||
    titleText.split('\n').map((s) => s.trim()).filter(Boolean).pop() ||
    'stream';
  const seedersMatch = titleText.match(/👤\s*(\d+)/) || titleText.match(/[Ss]eeders?\D{0,4}(\d+)/);
  return {
    id: 'addon:' + rec.id + ':' + (infoHash ?? '') + ':' + (o.fileIdx ?? '') + ':' + (url ? 'u' : 'h'),
    source: 'addon',
    addonId: rec.id,
    addonName: rec.name || 'Addon',
    title: titleText || filename,
    filename,
    url,
    infoHash,
    fileIdx: typeof o.fileIdx === 'number' ? o.fileIdx : undefined,
    size: typeof hints.videoSize === 'number' ? hints.videoSize : null,
    seeders: seedersMatch ? parseInt(seedersMatch[1], 10) : null,
    bingeGroup: typeof hints.bingeGroup === 'string' ? hints.bingeGroup : null,
    notWebReady: hints.notWebReady === true,
    cached: cachedFromText(titleText),
    meta: { container: null, videoCodec: null, audioCodec: null, quality: null, sourceTag: null, group: null, hi10p: false, dolbyVision: false, isCam: false, is3d: false, isArchiveImage: false },
  };
}
