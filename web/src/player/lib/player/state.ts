/**
 * Player-local state (SPEC v2 sections 9, 12, 13): continue
 * watching, sticky release memory, failure memory, per-folder
 * identification memory, and lazy-probe caches. All of it lives
 * in this browser's local storage on the user's machine.
 * Fingerprints and viewing state never leave the device.
 *
 * The KV backend is injectable so the node suite can use an
 * in-memory map; the player page passes the web-backed one.
 */
import type { KV } from './addons.ts';
import type { ReleaseFingerprint } from './types.ts';

export const webKV: KV = {
  async get(key) {
    try {
      const raw = globalThis.localStorage ? globalThis.localStorage.getItem(key) : null;
      if (raw === null) return undefined;
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  },
  async set(key, value) {
    try {
      if (globalThis.localStorage) globalThis.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* non-fatal */
    }
  },
  async remove(key) {
    try {
      if (globalThis.localStorage) globalThis.localStorage.removeItem(key);
    } catch {
      /* non-fatal */
    }
  },
};

export function memoryKV(): KV & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Continue watching                                                   */
/* ------------------------------------------------------------------ */

export interface ContinueEntry {
  videoId: string;
  imdbId: string;
  season: number;
  episode: number;
  showTitle: string;
  poster: string | null;
  positionSec: number;
  durationSec: number;
  updatedAt: number;
}

const CW_KEY = 'ihPlayer.continueWatching';
const CW_CAP = 20;

export async function loadContinueWatching(kv: KV): Promise<ContinueEntry[]> {
  const raw = await kv.get(CW_KEY);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is ContinueEntry => !!e && typeof e === 'object' && typeof (e as ContinueEntry).videoId === 'string')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, CW_CAP);
}

export async function recordContinueWatching(kv: KV, entry: ContinueEntry): Promise<void> {
  const list = await loadContinueWatching(kv);
  const rest = list.filter((e) => e.videoId !== entry.videoId);
  // Finished episodes (past 95%) drop off the rail.
  const next = entry.durationSec > 0 && entry.positionSec / entry.durationSec > 0.95
    ? rest
    : [entry, ...rest].slice(0, CW_CAP);
  await kv.set(CW_KEY, next);
}

export async function continueEntryFor(kv: KV, videoId: string): Promise<ContinueEntry | null> {
  const list = await loadContinueWatching(kv);
  return list.find((e) => e.videoId === videoId) || null;
}

/* ------------------------------------------------------------------ */
/* Release memory (sticky) and failure memory                          */
/* ------------------------------------------------------------------ */

const RELEASE_KEY = 'ihPlayer.releaseMemory';
const FAILURE_KEY = 'ihPlayer.failureMemory';

type ReleaseMap = Record<string, ReleaseFingerprint & { at: number }>;
type FailureMap = Record<string, { reason: string; at: number }>;

export async function loadReleaseMemory(
  kv: KV,
  imdbId: string,
  season: number,
): Promise<ReleaseFingerprint | null> {
  const raw = (await kv.get(RELEASE_KEY)) as ReleaseMap | undefined;
  const hit = raw ? raw[imdbId + ':' + season] : undefined;
  return hit || null;
}

export async function recordReleaseMemory(
  kv: KV,
  imdbId: string,
  season: number,
  fp: ReleaseFingerprint,
  now: number = Date.now(),
): Promise<void> {
  const raw = ((await kv.get(RELEASE_KEY)) as ReleaseMap | undefined) || {};
  raw[imdbId + ':' + season] = { ...fp, at: now };
  await kv.set(RELEASE_KEY, raw);
}

export async function loadFailureMemory(kv: KV): Promise<Map<string, string>> {
  const raw = (await kv.get(FAILURE_KEY)) as FailureMap | undefined;
  const out = new Map<string, string>();
  if (raw) for (const [k, v] of Object.entries(raw)) out.set(k, v.reason);
  return out;
}

export async function recordFailure(
  kv: KV,
  candidateKey: string,
  reason: string,
  now: number = Date.now(),
): Promise<void> {
  const raw = ((await kv.get(FAILURE_KEY)) as FailureMap | undefined) || {};
  raw[candidateKey] = { reason, at: now };
  await kv.set(FAILURE_KEY, raw);
}

export async function clearFailure(kv: KV, candidateKey: string): Promise<void> {
  const raw = ((await kv.get(FAILURE_KEY)) as FailureMap | undefined) || {};
  delete raw[candidateKey];
  await kv.set(FAILURE_KEY, raw);
}

/* ------------------------------------------------------------------ */
/* Per-folder identification memory                                    */
/* ------------------------------------------------------------------ */

const FOLDER_KEY = 'ihPlayer.folderMemory';

/** The folder or pack a file came from: its parent path, or the pack name. */
export function folderKeyOf(filePath: string): string {
  const parts = (filePath || '').split('/').filter(Boolean);
  if (parts.length >= 2) return parts.slice(0, -1).join('/').toLowerCase();
  return (parts[0] || '').replace(/\.[a-z0-9]{2,4}$/i, '').toLowerCase();
}

export async function loadFolderMemory(kv: KV, folderKey: string): Promise<string | null> {
  const raw = (await kv.get(FOLDER_KEY)) as Record<string, string> | undefined;
  return raw ? raw[folderKey] || null : null;
}

export async function recordFolderMemory(kv: KV, folderKey: string, imdbId: string): Promise<void> {
  const raw = ((await kv.get(FOLDER_KEY)) as Record<string, string> | undefined) || {};
  raw[folderKey] = imdbId;
  await kv.set(FOLDER_KEY, raw);
}

/* ------------------------------------------------------------------ */
/* Lazy-probe cache: stream badges fill in as the user watches        */
/* ------------------------------------------------------------------ */

const PROBE_KEY = 'ihPlayer.probeCache';

export interface ProbeBadge {
  at: number;
  hasStream: boolean;
}

export async function loadProbeBadges(kv: KV): Promise<Record<string, ProbeBadge>> {
  const raw = await kv.get(PROBE_KEY);
  return raw && typeof raw === 'object' ? (raw as Record<string, ProbeBadge>) : {};
}

export async function recordProbeBadge(
  kv: KV,
  videoId: string,
  hasStream: boolean,
  now: number = Date.now(),
): Promise<void> {
  const raw = await loadProbeBadges(kv);
  raw[videoId] = { at: now, hasStream };
  await kv.set(PROBE_KEY, raw);
}

/* ------------------------------------------------------------------ */
/* Player settings                                                     */
/* ------------------------------------------------------------------ */

const SETTINGS_KEY = 'ihPlayer.settings';

export interface PlayerSettings {
  allow4k: boolean;
  /** Live Mark haptics (arm138): on unless the viewer turned
   * them off. Settings files saved before the toggle existed
   * have no field and read as on, matching the behavior those
   * viewers already had. */
  haptics: boolean;
}

export async function loadPlayerSettings(kv: KV): Promise<PlayerSettings> {
  const raw = (await kv.get(SETTINGS_KEY)) as Partial<PlayerSettings> | undefined;
  return { allow4k: raw?.allow4k === true, haptics: raw?.haptics !== false };
}

export async function savePlayerSettings(kv: KV, s: PlayerSettings): Promise<void> {
  await kv.set(SETTINGS_KEY, s);
}

/** Confirmed fps-scaling fingerprints (section 12: confirm once, remember). */
const FPS_KEY = 'ihPlayer.fpsConfirmed';

export async function loadFpsConfirmed(kv: KV): Promise<Set<string>> {
  const raw = await kv.get(FPS_KEY);
  return new Set(Array.isArray(raw) ? (raw as string[]) : []);
}

export async function recordFpsConfirmed(kv: KV, fingerprint: string): Promise<void> {
  const set = await loadFpsConfirmed(kv);
  set.add(fingerprint);
  await kv.set(FPS_KEY, [...set]);
}

export function releaseFingerprintKey(fp: ReleaseFingerprint): string {
  return [fp.group || '', fp.sourceTag || '', fp.container || '', fp.videoCodec || '', fp.addonId || ''].join('|');
}
