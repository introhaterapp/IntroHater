/**
 * IntroHater API client — the read path of the extension's
 * lib/api.js, copied for the web player (SPEC v2 section 3:
 * one shared core, thin surface shells). The submission and
 * event-posting paths stay extension-only; the web player only
 * reads.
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

