/**
 * Skip confidence model (SPEC v2 section 12).
 *
 * A segment is timed against a reference file. The playing file is
 * rarely that exact file, so every segment is classified before
 * the engine sees it:
 *
 *   full        auto-skip allowed (label rules still apply)
 *   padded      button only, offered window padded 2s on both ends
 *   button      button only
 *   suppressed  never offered during playback; visible in the list
 *
 * Evidence that upgrades a segment: a frame-rate ratio (25 fps vs
 * 23.976 fps) explains the whole delta by scaling; chapter
 * boundaries in the playing file reveal a constant offset; two
 * consistent manual seeks suggest the same offset. An undo is
 * evidence against the mapping and demotes the segment.
 */

export interface ClassifiableSegment {
  start: number;
  end: number;
  label: string;
  referenceDuration?: number | null;
}

export interface ChapterMark {
  start: number;
  end?: number;
  title?: string;
}

export type ConfidenceMode = 'full' | 'padded' | 'button' | 'suppressed';

export interface ClassifiedSegment {
  /** Adjusted (possibly scaled or shifted) window. */
  start: number;
  end: number;
  label: string;
  mode: ConfidenceMode;
  /** file duration minus reference duration, seconds; null when unknown. */
  delta: number | null;
  /** The reference duration the classification used, when known. */
  referenceDuration: number | null;
  reason: 'exact' | 'fps-scale' | 'chapter-offset' | 'seek-offset' | 'band' | 'no-reference';
  /** Scale or shift evidence, for the UI and for release memory. */
  scale: number;
  offset: number;
}

export const FPS_RATIOS = [1.0427, 0.959];
const FPS_TOLERANCE = 0.004;
const CHAPTER_TOLERANCE = 1.5;

export function bandFor(deltaAbs: number, label: string): ConfidenceMode {
  if (deltaAbs <= 2) return 'full';
  if (deltaAbs <= 10) return 'padded';
  if (deltaAbs <= 45) return label === 'Intro' || label === 'Credits' ? 'button' : 'suppressed';
  return 'suppressed';
}

/**
 * Detect a constant offset from chapter boundaries: chapters near
 * BOTH the segment start and end, shifted by the same delta within
 * tolerance. Returns the offset or null.
 */
export function chapterOffset(chapters: ChapterMark[] | null | undefined, seg: ClassifiableSegment): number | null {
  if (!chapters || chapters.length < 2) return null;
  for (const c of chapters) {
    const d = c.start - seg.start;
    if (Math.abs(d) < 0.75 || Math.abs(d) > 60) continue;
    const endMark = chapters.some(
      (o) => Math.abs(o.start - (seg.end + d)) <= CHAPTER_TOLERANCE,
    );
    if (endMark) return d;
  }
  return null;
}

/**
 * Tracks manual seeks that land near a segment end. Two consistent
 * observations of the same offset (within 1.5s) are required
 * before seek evidence may move a segment.
 */
export class SeekEvidence {
  private buckets = new Map<string, { offset: number; count: number }>();

  private keyFor(seg: ClassifiableSegment): string {
    return seg.label + ':' + Math.round(seg.start);
  }

  /** Record a seek landing at time t while seg is the nearby segment. Returns the confirmed offset, if any. */
  observe(seg: ClassifiableSegment, seekTo: number): number | null {
    const offset = seekTo - seg.end;
    if (Math.abs(offset) > 45 || Math.abs(offset) < 0.75) return null;
    if (seekTo < seg.start - 5 || seekTo > seg.end + 30) return null;
    const key = this.keyFor(seg);
    const cur = this.buckets.get(key);
    if (cur && Math.abs(cur.offset - offset) <= CHAPTER_TOLERANCE) {
      cur.offset = (cur.offset * cur.count + offset) / (cur.count + 1);
      cur.count++;
      return cur.count >= 2 ? cur.offset : null;
    }
    this.buckets.set(key, { offset, count: 1 });
    return null;
  }

  confirmed(seg: ClassifiableSegment): number | null {
    const cur = this.buckets.get(this.keyFor(seg));
    return cur && cur.count >= 2 ? cur.offset : null;
  }
}

export interface ClassifyOptions {
  chapters?: ChapterMark[] | null;
  /** The release fingerprint was confirmed for fps scaling before. */
  fpsConfirmed?: boolean;
  /** A confirmed constant offset from seek evidence, when one exists. */
  seekOffset?: number | null;
}

export function classifySegment(
  seg: ClassifiableSegment,
  fileDuration: number | null,
  opts: ClassifyOptions = {},
): ClassifiedSegment {
  const ref = seg.referenceDuration ?? null;
  const base: ClassifiedSegment = {
    start: seg.start,
    end: seg.end,
    label: seg.label,
    mode: 'full',
    delta: null,
    referenceDuration: ref,
    reason: 'no-reference',
    scale: 1,
    offset: 0,
  };
  if (ref === null || fileDuration === null || !(ref > 0) || !(fileDuration > 0)) {
    return base;
  }
  const delta = fileDuration - ref;
  base.delta = delta;

  // Frame-rate conversion explains the whole delta by scaling.
  const ratio = fileDuration / ref;
  for (const r of FPS_RATIOS) {
    if (Math.abs(ratio - r) <= FPS_TOLERANCE) {
      return {
        ...base,
        start: seg.start * r,
        end: seg.end * r,
        mode: opts.fpsConfirmed ? 'full' : 'button',
        reason: 'fps-scale',
        scale: r,
      };
    }
  }

  // A constant offset, proven by the file's own chapters.
  const dCh = chapterOffset(opts.chapters, seg);
  if (dCh !== null) {
    return {
      ...base,
      start: seg.start + dCh,
      end: seg.end + dCh,
      mode: 'full',
      reason: 'chapter-offset',
      offset: dCh,
    };
  }

  // A constant offset suggested by two consistent manual seeks.
  if (opts.seekOffset != null && Math.abs(opts.seekOffset) > 0.75 && Math.abs(opts.seekOffset) <= 45) {
    return {
      ...base,
      start: seg.start + opts.seekOffset,
      end: seg.end + opts.seekOffset,
      mode: 'full',
      reason: 'seek-offset',
      offset: opts.seekOffset,
    };
  }

  // Plain duration bands. Delta alone never shifts a segment: a
  // longer file is usually a different cut, not a shifted one.
  return { ...base, mode: bandFor(Math.abs(delta), seg.label), reason: 'band' };
}

export function classifySegments(
  segs: ClassifiableSegment[],
  fileDuration: number | null,
  opts: ClassifyOptions = {},
): ClassifiedSegment[] {
  return segs.map((s) => classifySegment(s, fileDuration, opts));
}
