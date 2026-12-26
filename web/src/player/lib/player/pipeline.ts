/**
 * Play pipeline helpers (SPEC v2 sections 9 and 13): turning
 * cloud rows and addon streams into candidates, resolving with a
 * timeout, and driving the fallback ladder. The DOM-facing
 * timers (loadedmetadata, first frame) live in the player page;
 * the decision logic lives here so it can be tested.
 */
import type { FileRow } from '../debrid/providers.ts';
import type { RankedCandidate } from './ranker.ts';
import { nextCandidate, type FailureKind } from './ranker.ts';
import { candidateKey, type StreamCandidate } from './types.ts';

export const RESOLVE_TIMEOUT_MS = 8000;
export const METADATA_TIMEOUT_MS = 10000;
export const FIRST_FRAME_TIMEOUT_MS = 15000;

/** Cloud rows become candidates whose resolve() runs the provider flow at pick time. */
export function candidatesFromCloudRows(
  rows: FileRow[],
  filePathOf: (row: FileRow) => string = (r) => r.title,
): StreamCandidate[] {
  return rows.map((row, i) => ({
    id: 'cloud:' + i + ':' + row.title,
    source: 'cloud' as const,
    title: row.title,
    filename: filePathOf(row),
    cached: true, // it is already the user's file
    meta: { container: null, videoCodec: null, audioCodec: null, quality: null, sourceTag: null, group: null, hi10p: false, dolbyVision: false, isCam: false, is3d: false, isArchiveImage: false },
    resolve: async () => {
      const out = await row.play(() => {});
      return { url: out.url, name: out.name, rdFileId: out.rdFileId, rdStreamable: out.rdStreamable };
    },
  }));
}

/** Resolve with the ladder's 8 second budget. */
export async function resolveWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = RESOLVE_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('resolve-timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The expected-runtime band check from the fallback ladder (50 to 180 percent). */
export function durationInBand(durationSec: number | null, expectedSec: number | null): boolean {
  if (!durationSec || !expectedSec || expectedSec <= 0) return true;
  const ratio = durationSec / expectedSec;
  return ratio >= 0.5 && ratio <= 1.8;
}

export interface LadderState {
  failedKeys: Set<string>;
  failures: { candidate: StreamCandidate; kind: FailureKind }[];
}

/**
 * One ladder step: record a failure and choose the next
 * candidate, which must differ in the property that failed.
 * Failure memory (persisted by the caller) is consulted through
 * the ranked list's knownBad flags.
 */
export function ladderStep(
  state: LadderState,
  ranked: RankedCandidate[],
  failed: StreamCandidate,
  kind: FailureKind,
): RankedCandidate | null {
  state.failedKeys.add(candidateKey(failed));
  state.failures.push({ candidate: failed, kind });
  return nextCandidate(ranked, state.failedKeys, { candidate: failed, kind });
}

/** The auto-pickable head of the ladder: ranked, not manual-only. */
export function firstAutoPick(ranked: RankedCandidate[]): RankedCandidate | null {
  return ranked.find((r) => !r.manualOnly) || null;
}
