/**
 * IntroHater API client — the read path of the extension's
 * lib/api.js, copied for the web player (SPEC v2 section 3:
 * one shared core, thin surface shells). The event-posting paths
 * stay extension-only. Since arm132 the web player writes through
 * exactly one door: POST /api/submit under the site's own session
 * cookie (the identity is the session subject, never a debrid key
 * or any credential the player holds). arm137 added the door's
 * absence shape ({ absent: true, label }) beside segment times.
 * arm138 adds the door's series shape: the same submission with
 * applyToSeries set, which the server stores as one series
 * timing (held for review before it serves, like the door has
 * always treated series submissions).
 *
 * Read paths are KEYLESS against the production API:
 *   GET https://introhater.com/api/stats
 *   GET https://introhater.com/api/v1/segments/<videoId>
 *       -> [{ start, end, label, votes, verified, ... }]
 *
 */
import type { Segment, SegmentType } from './types';
import { requestSignal, type FetchFn } from './resolver';

export const BASE = 'https://introhater.com';

/**
 * API label -> segment type. The stored label set is wider than the
 * submission form's five values: imports carry anime 'OP'/'ED', and
 * variants like 'End Credits' / 'Opening' appear in the data. Keys are
 * normalised (trimmed, lowercased, whitespace collapsed) before lookup.
 */
const LABEL_TO_TYPE: Record<string, SegmentType> = {
  intro: 'Intro',
  op: 'Intro',
  opening: 'Intro',
  'opening credits': 'Intro',
  'title sequence': 'Intro',
  'cold open': 'Intro',
  recap: 'Recap',
  'previously on': 'Recap',
  credits: 'Credits',
  'end credits': 'Credits',
  'closing credits': 'Credits',
  outro: 'Outro',
  ed: 'Outro',
  ending: 'Outro',
  preview: 'Preview',
  'next episode preview': 'Preview',
  trailer: 'Preview',
};

/**
 * Classify a raw API label. v2.0.0 defaulted every unmapped label to
 * 'Intro', so an 'ED' ending (or an 'Outro' stored with stray spacing)
 * announced itself as "Intro skipped" and took the Intro's colour and
 * skip mode. Exact map first, then a word scan, and 'Intro' only as
 * the last resort — the same default the server itself stores.
 */
export function typeForLabel(rawLabel: unknown): SegmentType {
  const key = String(rawLabel ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  if (!key) return 'Intro';
  const mapped = LABEL_TO_TYPE[key];
  if (mapped) return mapped;
  if (/recap|previously/.test(key)) return 'Recap';
  if (/preview|trailer|next episode|coming up/.test(key)) return 'Preview';
  if (/credit/.test(key)) return 'Credits';
  if (/outro|ending|\bed\b|closing/.test(key)) return 'Outro';
  if (/intro|opening|\bop\b|title/.test(key)) return 'Intro';
  return 'Intro';
}

interface RawSegment {
  start?: unknown;
  end?: unknown;
  label?: unknown;
  votes?: unknown;
  verified?: unknown;
  referenceDuration?: unknown;
}

export function normaliseSegment(raw: RawSegment | null | undefined): Segment | null {
  if (!raw || typeof raw.start !== 'number' || typeof raw.end !== 'number') return null;
  if (raw.end <= raw.start) return null;
  return {
    start: raw.start,
    end: raw.end,
    type: typeForLabel(raw.label),
    label: String(raw.label || 'Intro'),
    votes: typeof raw.votes === 'number' ? raw.votes : 0,
    verified: !!raw.verified,
    referenceDuration:
      typeof raw.referenceDuration === 'number' && Number.isFinite(raw.referenceDuration)
        ? raw.referenceDuration
        : null,
  };
}

export interface SessionInfo {
  authenticated: boolean;
  name: string | null;
}

/**
 * The session probe (GET /api/auth/session, the same shape the
 * site header consumes). A failed probe reads as a guest: marking
 * never hard-blocks on a probe result, and a submit attempt then
 * surfaces the server's own 401.
 */
export async function fetchSession(fetchFn?: FetchFn): Promise<SessionInfo> {
  const f = fetchFn || (globalThis.fetch as FetchFn);
  try {
    const res = await f(`${BASE}/api/auth/session`, { credentials: 'same-origin' });
    if (!res || !res.ok) return { authenticated: false, name: null };
    const data = (await res.json()) as {
      authenticated?: unknown;
      user?: { name?: unknown } | null;
    };
    return {
      authenticated: !!data?.authenticated,
      name: typeof data?.user?.name === 'string' ? data.user.name : null,
    };
  } catch {
    return { authenticated: false, name: null };
  }
}

export interface SubmitSegmentPayload {
  imdbID: string;
  season?: number | null;
  episode?: number | null;
  start: number;
  end: number;
  label: string;
  /** The playing file's real duration, when finite. */
  sourceDuration?: number | null;
  /** Series apply (arm138): store this timing as a series
   * timing for the whole show instead of one episode. Only ever
   * set from the series-apply confirm, never by default. */
  applyToSeries?: boolean;
}

export type SubmitSegmentResult =
  | { kind: 'stored'; segment: Segment | null }
  | { kind: 'duplicate' }
  | { kind: 'invalid'; error: string }
  | { kind: 'auth' }
  | { kind: 'rate' }
  | { kind: 'network' };

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Live Mark's one write call: POST /api/submit under the site
 * session. Times go at millisecond precision. The response shapes
 * are the route's own: stored, duplicate (the server's IoU rule
 * fired), 400 with a human-written error that is safe to show,
 * 401 (no session), 429 (the submit limiter). Anything else, and
 * any transport failure, maps to 'network' so the caller keeps
 * the draft and says so.
 */
export async function submitSegmentSession(
  payload: SubmitSegmentPayload,
  fetchFn?: FetchFn,
): Promise<SubmitSegmentResult> {
  const f = fetchFn || (globalThis.fetch as FetchFn);
  const body: Record<string, unknown> = {
    imdbID: payload.imdbID,
    start: round3(payload.start),
    end: round3(payload.end),
    label: payload.label,
  };
  if (typeof payload.season === 'number' && typeof payload.episode === 'number') {
    body.season = payload.season;
    body.episode = payload.episode;
  }
  if (
    typeof payload.sourceDuration === 'number' &&
    Number.isFinite(payload.sourceDuration) &&
    payload.sourceDuration > 0
  ) {
    body.sourceDuration = round3(payload.sourceDuration);
  }
  if (payload.applyToSeries === true) {
    body.applyToSeries = true;
  }
  let res: Awaited<ReturnType<FetchFn>> | null = null;
  try {
    res = await f(`${BASE}/api/submit`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { kind: 'network' };
  }
  if (!res) return { kind: 'network' };
  if (res.status === 401) return { kind: 'auth' };
  if (res.status === 429) return { kind: 'rate' };
  interface SubmitResponse {
    success?: unknown;
    duplicate?: unknown;
    segment?: RawSegment | null;
    error?: unknown;
  }
  let data: SubmitResponse | null = null;
  try {
    data = (await res.json()) as SubmitResponse;
  } catch {
    data = null;
  }
  if (res.status === 400) {
    return {
      kind: 'invalid',
      error:
        typeof data?.error === 'string' && data.error
          ? data.error
          : 'The server could not take that timing.',
    };
  }
  if (res.ok && data?.success === true) {
    if (data.duplicate === true) return { kind: 'duplicate' };
    return { kind: 'stored', segment: normaliseSegment(data.segment ?? null) };
  }
  return { kind: 'network' };
}

export interface SubmitAbsencePayload {
  imdbID: string;
  season: number;
  episode: number;
  label: string;
}

export type SubmitAbsenceResult =
  | { kind: 'stored' }
  | { kind: 'conflict'; conflict: 'duplicate' | 'verified-exists'; error: string }
  | { kind: 'invalid'; error: string }
  | { kind: 'auth' }
  | { kind: 'rate' }
  | { kind: 'network' };

/**
 * Live Mark Phase 2's second write through the same door: an
 * absence assertion ("this episode has no intro") posted to
 * POST /api/submit as { imdbID, season, episode, absent: true,
 * label }, the shape the device and API-key doors of
 * POST /api/v1/segments already take. The session door answers
 * 201 when the assertion lands pending, 409 when a verified
 * segment exists or an assertion is already on file (the body's
 * own message is written for humans and safe to show), 400 for a
 * malformed report, 401 without a session, 429 from the submit
 * limiter. Anything else maps to 'network' so the caller keeps
 * the draft and says so.
 */
export async function submitAbsenceSession(
  payload: SubmitAbsencePayload,
  fetchFn?: FetchFn,
): Promise<SubmitAbsenceResult> {
  const f = fetchFn || (globalThis.fetch as FetchFn);
  const body: Record<string, unknown> = {
    imdbID: payload.imdbID,
    season: payload.season,
    episode: payload.episode,
    absent: true,
    label: payload.label,
  };
  let res: Awaited<ReturnType<FetchFn>> | null = null;
  try {
    res = await f(`${BASE}/api/submit`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { kind: 'network' };
  }
  if (!res) return { kind: 'network' };
  if (res.status === 401) return { kind: 'auth' };
  if (res.status === 429) return { kind: 'rate' };
  interface AbsenceResponse {
    success?: unknown;
    conflict?: unknown;
    error?: unknown;
  }
  let data: AbsenceResponse | null = null;
  try {
    data = (await res.json()) as AbsenceResponse;
  } catch {
    data = null;
  }
  if (res.status === 409) {
    const conflict = data?.conflict === 'verified-exists' ? 'verified-exists' : 'duplicate';
    return {
      kind: 'conflict',
      conflict,
      error:
        typeof data?.error === 'string' && data.error
          ? data.error
          : conflict === 'verified-exists'
            ? `A verified ${payload.label} already exists for this episode.`
            : 'Someone already reported that. Thanks.',
    };
  }
  if (res.status === 400) {
    return {
      kind: 'invalid',
      error:
        typeof data?.error === 'string' && data.error
          ? data.error
          : 'The server could not take that report.',
    };
  }
  if (res.ok && data?.success === true) return { kind: 'stored' };
  return { kind: 'network' };
}

export async function fetchSegments(
  videoId: string,
  fetchFn?: FetchFn,
  fileDuration?: number,
): Promise<Segment[]> {
  const f = fetchFn || (globalThis.fetch as FetchFn);
  // Duration capture (Phase 0): when the caller knows the playing
  // file's duration, report it so the server can record which release
  // durations exist for this episode. Purely observational; the
  // response is the same either way.
  const init =
    typeof fileDuration === 'number' && isFinite(fileDuration) && fileDuration > 0
      ? { headers: { 'X-IH-File-Duration': String(Math.round(fileDuration * 10) / 10) } }
      : undefined;
  const res = await f(`${BASE}/api/v1/segments/${encodeURIComponent(videoId)}`, { ...init, signal: requestSignal() });
  if (!res || !res.ok) return [];
  const data = (await res.json()) as RawSegment[];
  if (!Array.isArray(data)) return [];
  return data
    .map(normaliseSegment)
    .filter((s): s is Segment => s !== null)
    .sort((a, b) => a.start - b.start);
}

