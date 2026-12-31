/**
 * Live Mark (arm132, Phase 2 in arm137): the in-player segment
 * submission logic.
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
 * what the server will refuse. Phase 2 (arm137) adds boundary
 * snapping (existing segment edges and chapter edges, never on a
 * live capture), the zoom-strip window math, and multiple drafts
 * per episode in the store. Phase 3 (arm138) adds the haptics
 * gate (one flag every vibration call site honors) and the
 * episode grouping behind the series-apply confirm.
 */
import { fmtTime } from '../debrid/parse';

export const MARK_LABELS = ['Intro', 'Recap', 'Credits', 'Preview', 'Outro'] as const;

/** The labels an absence assertion can be made for (the server's
 * ABSENCE_LABELS in src/services/absence-assertions.js). */
export const ABSENCE_LABELS = ['Intro', 'Recap', 'Credits'] as const;

export function isAbsenceLabel(label: string): boolean {
  return (ABSENCE_LABELS as readonly string[]).includes(label);
}

export interface MarkDraft {
  /** Store identity once the draft has been persisted; absent
   * only for a brand-new draft with nothing captured yet. */
  id?: string;
  label: string;
  start: number | null;
  end: number | null;
}

/** A draft as the store hands it back: always identified. */
export interface StoredMarkDraft extends MarkDraft {
  id: string;
}

let markIdCounter = 0;

/** A process-unique draft id (time, counter, and random parts). */
export function newMarkDraftId(): string {
  markIdCounter += 1;
  return (
    'd' +
    Date.now().toString(36) +
    markIdCounter.toString(36) +
    Math.floor(Math.random() * 0xffffff).toString(36)
  );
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

/* ---------------- snapping (Phase 2) ---------------- */

export const SNAP_SEGMENT_SEC = 0.75;
export const SNAP_CHAPTER_SEC = 1.5;

export interface SnapOutcome {
  value: number;
  snappedTo: { kind: 'segment' | 'chapter'; at: number } | null;
}

/**
 * Snap a fine-tuned boundary (nudge, typed entry, or strip drag;
 * never a live capture, whose moment is the truth) to a nearby
 * edge: an existing segment boundary of any label within 0.75s,
 * else a chapter edge within 1.5s. Snapping is always announced
 * by the caller from `snappedTo`, and it is always one step away
 * from undone: when the boundary already sits exactly on an edge
 * (fromValue), no snap is applied, so the next nudge moves off
 * the edge by the full step instead of snapping back onto it.
 */
export function snapBoundary(
  value: number,
  opts: {
    existing: SegmentSpan[];
    chapters?: readonly number[] | null;
    fromValue?: number | null;
  },
): SnapOutcome {
  const edges: number[] = [];
  for (const s of opts.existing) {
    edges.push(s.start, s.end);
  }
  const chapters = opts.chapters ?? [];
  const from = opts.fromValue;
  if (from !== null && from !== undefined) {
    const onEdge =
      edges.some((e) => Math.abs(e - from) < 1e-9) ||
      chapters.some((c) => Math.abs(c - from) < 1e-9);
    if (onEdge) return { value, snappedTo: null };
  }
  let bestSeg: { at: number; d: number } | null = null;
  for (const e of edges) {
    const d = Math.abs(e - value);
    if (d <= SNAP_SEGMENT_SEC && (!bestSeg || d < bestSeg.d)) bestSeg = { at: e, d };
  }
  if (bestSeg) return { value: bestSeg.at, snappedTo: { kind: 'segment', at: bestSeg.at } };
  let bestCh: { at: number; d: number } | null = null;
  for (const c of chapters) {
    const d = Math.abs(c - value);
    if (d <= SNAP_CHAPTER_SEC && (!bestCh || d < bestCh.d)) bestCh = { at: c, d };
  }
  if (bestCh) return { value: bestCh.at, snappedTo: { kind: 'chapter', at: bestCh.at } };
  return { value, snappedTo: null };
}

/* ---------------- zoom strip window math (Phase 2) ---------------- */

/**
 * The visible window of the sheet's zoom strip: `spanSec` wide,
 * centered on `center`, clamped so the window never leaves
 * [0, duration]. When the span covers the whole file the window
 * is the whole file.
 */
export function zoomWindowFor(
  center: number,
  spanSec: number,
  duration: number,
): { from: number; to: number } {
  const total = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const span = Math.max(1, total > 0 ? Math.min(spanSec, total) : spanSec);
  let from = center - span / 2;
  let to = from + span;
  if (from < 0) {
    to -= from;
    from = 0;
  }
  if (total > 0 && to > total) {
    from = Math.max(0, from - (to - total));
    to = total;
  }
  return { from, to };
}

/** Time to a 0..1 fraction across the window (for rendering). */
export function timeToStripX(t: number, win: { from: number; to: number }): number {
  const w = win.to - win.from;
  return w > 0 ? (t - win.from) / w : 0;
}

/** A 0..1 fraction across the window back to a time (for drags). */
export function stripXToTime(x: number, win: { from: number; to: number }): number {
  return win.from + Math.min(1, Math.max(0, x)) * (win.to - win.from);
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/* ---------------- haptics gate (Phase 3) ---------------- */

let markHapticsOn = true;

/**
 * The settings toggle's write side. The pulses themselves (10ms
 * on captures, a double pulse on submit success) shipped in
 * Phase 1 with no setting; Phase 3 puts one flag in front of
 * every call site, defaulting to on, which is the behavior
 * before the toggle existed. The player settings load and the
 * toggle both call this, and the extension's mirrored copy of
 * this module carries the same gate.
 */
export function setMarkHapticsEnabled(on: boolean): void {
  markHapticsOn = !!on;
}

export function markHapticsEnabled(): boolean {
  return markHapticsOn;
}

/** One vibration call, gated by the toggle and safe where the
 * device exposes no vibration API (iOS Safari): a no-op there
 * by design, and a no-op everywhere when the viewer opted out. */
export function markBuzz(pattern: number | number[]): void {
  if (!markHapticsOn) return;
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* no vibration API: a safe no-op by design */
  }
}

/* ---------------- series apply (Phase 3) ---------------- */

export interface SeasonEpisodeGroup {
  season: number;
  episodes: number[];
}

/**
 * Group a show's episode list into seasons for the series-apply
 * confirm. The confirm names exactly what a series timing would
 * cover before anything is sent, so the list it shows is built
 * by this one pure helper: seasons ascending, episodes ascending
 * and de-duplicated, malformed rows dropped.
 */
export function groupEpisodesBySeason(
  episodes: readonly { season: number; episode: number }[],
): SeasonEpisodeGroup[] {
  const bySeason = new Map<number, Set<number>>();
  for (const e of episodes) {
    if (!e || !Number.isFinite(e.season) || !Number.isFinite(e.episode)) continue;
    let set = bySeason.get(e.season);
    if (!set) {
      set = new Set();
      bySeason.set(e.season, set);
    }
    set.add(e.episode);
  }
  return [...bySeason.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, set]) => ({ season, episodes: [...set].sort((a, b) => a - b) }));
}

/** The total episode count across a grouping. */
export function countEpisodeGroups(groups: readonly SeasonEpisodeGroup[]): number {
  return groups.reduce((n, g) => n + g.episodes.length, 0);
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

interface StoredDraftEntry {
  id: string;
  label: string;
  start: number | null;
  end: number | null;
  savedAt: number;
}

function normalizeEntry(raw: unknown): StoredDraftEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Partial<StoredDraftEntry>;
  if (typeof d.savedAt !== 'number') return null;
  return {
    id: typeof d.id === 'string' && d.id ? d.id : newMarkDraftId(),
    label: typeof d.label === 'string' ? d.label : 'Intro',
    start: typeof d.start === 'number' ? d.start : null,
    end: typeof d.end === 'number' ? d.end : null,
    savedAt: d.savedAt,
  };
}

/**
 * The store holds a LIST of drafts per episode (Phase 2). The
 * on-disk record under MARK_DRAFTS_KEY maps each episode's full
 * ID to an array of entries; a Phase 1 record (a single object
 * per episode) is read as a one-draft list and rewritten in the
 * new shape on the next write, so drafts saved before Phase 2
 * survive the upgrade.
 */
function readDraftLists(storage: MarkStorage): Record<string, StoredDraftEntry[]> {
  try {
    const raw = storage.getItem(MARK_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, StoredDraftEntry[]> = {};
    for (const [key, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) {
        const list = v
          .map(normalizeEntry)
          .filter((e): e is StoredDraftEntry => e !== null);
        if (list.length) out[key] = list;
      } else {
        const one = normalizeEntry(v);
        if (one) out[key] = [one];
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeDraftLists(storage: MarkStorage, lists: Record<string, StoredDraftEntry[]>): void {
  try {
    const out: Record<string, StoredDraftEntry[]> = {};
    for (const [key, list] of Object.entries(lists)) {
      if (list.length) out[key] = list;
    }
    storage.setItem(MARK_DRAFTS_KEY, JSON.stringify(out));
  } catch {
    /* storage unavailable (private mode, quota): marking still works, it just does not persist */
  }
}

function pruneList(list: StoredDraftEntry[], now: number): StoredDraftEntry[] {
  return list.filter((d) => now - d.savedAt < DRAFT_TTL_MS);
}

/** Every live draft for one episode, oldest first. Reading
 * prunes expired drafts (30 days, per draft) as a side effect. */
export function listMarkDrafts(
  storage: MarkStorage,
  fullId: string,
  now: number = Date.now(),
): StoredMarkDraft[] {
  const lists = readDraftLists(storage);
  const list = lists[fullId];
  if (!list) return [];
  const live = pruneList(list, now);
  if (live.length !== list.length) {
    lists[fullId] = live;
    writeDraftLists(storage, lists);
  }
  return live
    .slice()
    .sort((a, b) => a.savedAt - b.savedAt)
    .map((d) => ({ id: d.id, label: d.label, start: d.start, end: d.end }));
}

/**
 * Insert or replace one draft in its episode's list, keyed by
 * the draft's id (one is assigned when the draft has none yet).
 * Returns the stored draft, id included. A draft with no points
 * is never stored.
 */
export function upsertMarkDraft(
  storage: MarkStorage,
  fullId: string,
  draft: MarkDraft,
  now: number = Date.now(),
): StoredMarkDraft {
  const withId: StoredMarkDraft = { ...draft, id: draft.id ?? newMarkDraftId() };
  if (draft.start === null && draft.end === null) return withId;
  const lists = readDraftLists(storage);
  const list = pruneList(lists[fullId] ?? [], now);
  const entry: StoredDraftEntry = {
    id: withId.id,
    label: draft.label,
    start: draft.start,
    end: draft.end,
    savedAt: now,
  };
  const at = list.findIndex((d) => d.id === withId.id);
  if (at >= 0) list[at] = entry;
  else list.push(entry);
  lists[fullId] = list;
  writeDraftLists(storage, lists);
  return withId;
}

/** Remove one draft from its episode's list by id. */
export function removeMarkDraft(storage: MarkStorage, fullId: string, id: string): void {
  const lists = readDraftLists(storage);
  const list = lists[fullId];
  if (!list) return;
  lists[fullId] = list.filter((d) => d.id !== id);
  writeDraftLists(storage, lists);
}

/** Persist a draft under its episode's full ID (tt0903747:1:105). */
export function saveMarkDraft(
  storage: MarkStorage,
  fullId: string,
  draft: MarkDraft,
  now: number = Date.now(),
): void {
  upsertMarkDraft(storage, fullId, draft, now);
}

/** The most recent draft for an episode, id stripped (the
 * Phase 1 single-draft read the restore line still uses). */
export function loadMarkDraft(
  storage: MarkStorage,
  fullId: string,
  now: number = Date.now(),
): MarkDraft | null {
  const list = listMarkDrafts(storage, fullId, now);
  const d = list[list.length - 1];
  if (!d) return null;
  return { label: d.label, start: d.start, end: d.end };
}

/** Remove every draft for an episode. */
export function clearMarkDraft(storage: MarkStorage, fullId: string): void {
  const lists = readDraftLists(storage);
  if (fullId in lists) {
    delete lists[fullId];
    writeDraftLists(storage, lists);
  }
}

/**
 * The guest sign-in round trip: when a guest taps "Sign in to
 * submit", the draft is already in the draft store; this marker
 * remembers which episode to reopen in the adjust state when the
 * user comes back signed in.
 */
export function setMarkResume(
  storage: MarkStorage,
  fullId: string,
  now: number = Date.now(),
  draftId?: string,
): void {
  try {
    storage.setItem(
      MARK_RESUME_KEY,
      JSON.stringify({ fullId, savedAt: now, ...(draftId ? { draftId } : {}) }),
    );
  } catch {
    /* the draft itself is still saved; only the auto-reopen is lost */
  }
}

/**
 * The Phase 2 form of the resume read: consumes the marker and
 * also reports which draft the guest was editing, so the round
 * trip reopens that exact draft (the others stay in the list).
 * `took` is false when no live marker names this episode.
 */
export function takeMarkResumeDraft(
  storage: MarkStorage,
  fullId: string,
  now: number = Date.now(),
): { took: boolean; draftId: string | null } {
  try {
    const raw = storage.getItem(MARK_RESUME_KEY);
    if (!raw) return { took: false, draftId: null };
    const parsed = JSON.parse(raw) as { fullId?: string; savedAt?: number; draftId?: string };
    storage.removeItem(MARK_RESUME_KEY);
    const took =
      parsed.fullId === fullId &&
      typeof parsed.savedAt === 'number' &&
      now - parsed.savedAt < DRAFT_TTL_MS;
    return { took, draftId: took && typeof parsed.draftId === 'string' ? parsed.draftId : null };
  } catch {
    return { took: false, draftId: null };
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
