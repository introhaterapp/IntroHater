/**
 * Live Mark (arm132): the in-player segment submission logic.
 *
 * Pure pieces of the marking flow, kept out of the components so
 * the state machine can be tested headlessly: capture with the
 * swap and minimum-length rules, boundary nudges with the spec's
 * clamps, typed timecodes in the Contribute form's grammar, the
 * duplicate and near checks computed with the server's own IoU
 * rule, and the per-episode draft store.
 *
 * The duplicate rule mirrors segmentIoU and the 0.6 threshold in
 * src/services/skip-service.js exactly, so the UI never promises
 * what the server will refuse. Snapping is Phase 2 and is
 * deliberately absent here.
 */
import { fmtTime } from '../debrid/parse';

export const MARK_LABELS = ['Intro', 'Recap', 'Credits', 'Preview', 'Outro'] as const;

export interface MarkDraft {
  label: string;
  start: number | null;
  end: number | null;
}

export interface SegmentSpan {
  label: string;
  start: number;
  end: number;
  mine?: boolean;
  suppressed?: boolean;
}

export const MIN_SEGMENT_SEC = 1.0;

/** Intersection-over-union, the server's exact formula. */
export function segmentIoU(
  a: { start: number; end: number },
  b: { start: number; end: number },
): number {
  const inter = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
  const union = Math.max(a.end, b.end) - Math.min(a.start, b.start);
  return union > 0 ? inter / union : 0;
}

export type CaptureEvent = 'set' | 'moved' | 'swapped' | 'too-short';

function clampToDuration(t: number, duration: number): number {
  let v = Math.max(0, t);
  if (Number.isFinite(duration) && duration > 0) v = Math.min(v, duration);
  return v;
}

/**
 * Record one captured point. There is no required order: when the
 * second point lands before the first, the two swap so start is
 * always the earlier time. A pair closer than a second is refused
 * (the draft is returned unchanged) so the caller can say why.
 * Re-capturing a point that is already set reports 'moved'.
 */
export function capturePoint(
  draft: MarkDraft,
  which: 'start' | 'end',
  t: number,
  duration: number,
): { draft: MarkDraft; event: CaptureEvent } {
  const wasSet = draft[which] !== null;
  const next: MarkDraft = { ...draft, [which]: clampToDuration(t, duration) };
  let swapped = false;
  if (next.start !== null && next.end !== null) {
    if (next.end < next.start) {
      const s = next.start;
      next.start = next.end;
      next.end = s;
      swapped = true;
    }
    if (next.end - next.start < MIN_SEGMENT_SEC) {
      return { draft, event: 'too-short' };
    }
  }
  return { draft: next, event: swapped ? 'swapped' : wasSet ? 'moved' : 'set' };
}

/**
 * Move one boundary by a signed delta, clamped so a segment can
 * never invert or shrink under the minimum length: start stays in
 * [0, end - 1s], end stays in [start + 1s, duration].
 */
export function nudgeBoundary(
  draft: MarkDraft,
  which: 'start' | 'end',
  delta: number,
  duration: number,
): MarkDraft {
  const cur = draft[which];
  if (cur === null) return draft;
  let v = cur + delta;
  v = Math.max(0, v);
  if (Number.isFinite(duration) && duration > 0) v = Math.min(v, duration);
  if (which === 'start' && draft.end !== null) v = Math.min(v, draft.end - MIN_SEGMENT_SEC);
  if (which === 'end' && draft.start !== null) v = Math.max(v, draft.start + MIN_SEGMENT_SEC);
  v = Math.max(0, v);
  return { ...draft, [which]: v };
}

/**
 * The Contribute form's time grammar (parseTime in
 * web/public/js/pages/contribute.js), mirrored exactly: bare
 * seconds ("85", "85.5"), m:ss ("1:25"), h:mm:ss ("1:02:03");
 * minute and second parts must stay under 60. Returns null for
 * anything else. The two implementations must not drift.
 */
export function parseMarkTime(text: string): number | null {
  const parts = String(text).split(':').map((x) => x.trim());
  if (parts.length > 3) return null;
  if (parts.some((p) => p === '' || isNaN(Number(p)))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0)) return null;
  if (nums.slice(1).some((n) => n >= 60)) return null;
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return nums[0];
}

/**
 * Apply a typed timecode to one boundary: parse, then clamp into
 * the same legal range the nudges use. Unparseable input leaves
 * the draft untouched and reports ok: false.
 */
export function applyTypedTime(
  draft: MarkDraft,
  which: 'start' | 'end',
  text: string,
  duration: number,
): { draft: MarkDraft; ok: boolean } {
  const parsed = parseMarkTime(text);
  if (parsed === null) return { draft, ok: false };
  const withValue: MarkDraft = { ...draft, [which]: parsed };
  // Route through the nudge clamps by nudging from the typed value
  // itself: set the boundary, then apply a zero delta against the
  // other boundary's constraint.
  const clamped = nudgeBoundary({ ...withValue, [which]: parsed }, which, 0, duration);
  return { draft: clamped, ok: true };
}

/** "1:25.4": fmtTime of the whole seconds (fmtTime rounds, so
 * the floor is taken first) plus the tenths figure. */
export function fmtTenths(t: number): string {
  const whole = Math.floor(Math.max(0, t));
  const tenth = Math.floor((t - whole) * 10 + 1e-6);
  return fmtTime(whole) + '.' + tenth;
}

export function draftComplete(draft: MarkDraft): boolean {
  return draft.start !== null && draft.end !== null;
}

/** The draft chip and restore-line wording for a draft. */
export function draftSummary(draft: MarkDraft): string {
  if (draft.start !== null && draft.end !== null) {
    return draft.label + ' ' + fmtTenths(draft.start) + ' to ' + fmtTenths(draft.end);
  }
  if (draft.start !== null) return draft.label + ' starting at ' + fmtTenths(draft.start);
  if (draft.end !== null) return draft.label + ' ending at ' + fmtTenths(draft.end);
  return draft.label;
}

export type DraftVerdict =
  | { kind: 'duplicate'; seg: SegmentSpan }
  | { kind: 'near'; seg: SegmentSpan }
  | { kind: 'other-label'; seg: SegmentSpan }
  | null;

/**
 * Instant conflict feedback against the segments the player
 * already holds (plus this session's own pending submissions,
 * which the caller includes in the list):
 *
 *   duplicate  same label, IoU at or above 0.6 (the server rule);
 *              submit must not be offered in this state.
 *   near       same label, IoU in [0.25, 0.6), or a boundary
 *              within 5 seconds of the matching boundary.
 *   other-label the draft fully contains, or is fully contained
 *              by, a segment of a different label.
 */
export function evaluateDraft(draft: MarkDraft, existing: SegmentSpan[]): DraftVerdict {
  if (draft.start === null || draft.end === null) return null;
  const span = { start: draft.start, end: draft.end };
  let near: SegmentSpan | null = null;
  let nearScore = -1;
  let other: SegmentSpan | null = null;
  for (const seg of existing) {
    if (seg.label === draft.label) {
      const iou = segmentIoU(span, seg);
      if (iou >= 0.6) return { kind: 'duplicate', seg };
      const boundaryClose =
        Math.abs(seg.start - span.start) <= 5 || Math.abs(seg.end - span.end) <= 5;
      if ((iou >= 0.25 || boundaryClose) && iou > nearScore) {
        near = seg;
        nearScore = iou;
      }
    } else if (!other) {
      const contains = span.start <= seg.start && span.end >= seg.end;
      const containedBy = seg.start <= span.start && seg.end >= span.end;
      if (contains || containedBy) other = seg;
    }
  }
  if (near) return { kind: 'near', seg: near };
  if (other) return { kind: 'other-label', seg: other };
  return null;
}

/** Frame step: the file's implied rate when known, else 1/24s. */
export function frameStepSeconds(fps: number | null | undefined): number {
  return fps && Number.isFinite(fps) && fps > 0 ? 1 / fps : 1 / 24;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/* ---------------- draft store ---------------- */

export interface MarkStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const MARK_DRAFTS_KEY = 'ih-mark-drafts:v1';
export const MARK_RESUME_KEY = 'ih-mark-resume:v1';
export const DRAFT_TTL_MS = 30 * 24 * 3600 * 1000;

interface StoredDraft {
  label: string;
  start: number | null;
  end: number | null;
  savedAt: number;
}

function readDrafts(storage: MarkStorage): Record<string, StoredDraft> {
  try {
    const raw = storage.getItem(MARK_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, StoredDraft>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeDrafts(storage: MarkStorage, drafts: Record<string, StoredDraft>): void {
  try {
    storage.setItem(MARK_DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    /* storage unavailable (private mode, quota): marking still works, it just does not persist */
  }
}

function pruneExpired(drafts: Record<string, StoredDraft>, now: number): Record<string, StoredDraft> {
  const out: Record<string, StoredDraft> = {};
  for (const [key, d] of Object.entries(drafts)) {
    if (d && typeof d.savedAt === 'number' && now - d.savedAt < DRAFT_TTL_MS) out[key] = d;
  }
  return out;
}

/** Persist a draft under its episode's full ID (tt0903747:1:105). */
export function saveMarkDraft(
  storage: MarkStorage,
  fullId: string,
  draft: MarkDraft,
  now: number = Date.now(),
): void {
  if (draft.start === null && draft.end === null) return;
  const drafts = pruneExpired(readDrafts(storage), now);
  drafts[fullId] = { label: draft.label, start: draft.start, end: draft.end, savedAt: now };
  writeDrafts(storage, drafts);
}

export function loadMarkDraft(
  storage: MarkStorage,
  fullId: string,
  now: number = Date.now(),
): MarkDraft | null {
  const drafts = readDrafts(storage);
  const d = drafts[fullId];
  if (!d) return null;
  if (typeof d.savedAt !== 'number' || now - d.savedAt >= DRAFT_TTL_MS) {
    delete drafts[fullId];
    writeDrafts(storage, drafts);
    return null;
  }
  return {
    label: typeof d.label === 'string' ? d.label : 'Intro',
    start: typeof d.start === 'number' ? d.start : null,
    end: typeof d.end === 'number' ? d.end : null,
  };
}

export function clearMarkDraft(storage: MarkStorage, fullId: string): void {
  const drafts = readDrafts(storage);
  if (fullId in drafts) {
    delete drafts[fullId];
    writeDrafts(storage, drafts);
  }
}

/**
 * The guest sign-in round trip: when a guest taps "Sign in to
 * submit", the draft is already in the draft store; this marker
 * remembers which episode to reopen in the adjust state when the
 * user comes back signed in.
 */
export function setMarkResume(storage: MarkStorage, fullId: string, now: number = Date.now()): void {
  try {
    storage.setItem(MARK_RESUME_KEY, JSON.stringify({ fullId, savedAt: now }));
  } catch {
    /* the draft itself is still saved; only the auto-reopen is lost */
  }
}

export function takeMarkResume(
  storage: MarkStorage,
  fullId: string,
  now: number = Date.now(),
): boolean {
  try {
    const raw = storage.getItem(MARK_RESUME_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { fullId?: string; savedAt?: number };
    storage.removeItem(MARK_RESUME_KEY);
    return (
      parsed.fullId === fullId &&
      typeof parsed.savedAt === 'number' &&
      now - parsed.savedAt < DRAFT_TTL_MS
    );
  } catch {
    return false;
  }
}
