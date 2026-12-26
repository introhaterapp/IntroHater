/**
 * Skip engine for the debrid web player, a framework-free port of
 * the prototype's playhead watch (SPEC.md section 6), structured so
 * the node test suite can drive it with a fake playhead.
 *
 * Rules:
 *   - Crossing rule: an auto-skip fires only when playback naturally
 *     crosses a segment's start (previous sample before the start,
 *     within 2 seconds of it; current sample inside the segment).
 *   - A manual seek into the middle of a segment prompts instead of
 *     yanking the viewer out, for every label.
 *   - Intro, Recap and Preview auto-skip on crossing. Credits and
 *     Outro only ever prompt (they often sit over real content).
 *   - Auto-skip toggle off: everything prompts, nothing jumps. (The
 *     spec's wording; the prototype page went fully quiet when off.)
 *   - Seek safety: a skip never targets past duration minus 0.5s;
 *     segments with end at or before start are dropped on load; a
 *     segment that fired is done and only re-arms once the playhead
 *     goes back to before its start minus 2 seconds. Loops are
 *     impossible by construction.
 */

export interface PlayerSegment {
  start: number;
  end: number;
  /** Canonical label: Intro, Recap, Credits, Outro or Preview. */
  label: string;
}

interface SegState extends PlayerSegment {
  done: boolean;
  prompted: boolean;
}

export const AUTO_LABELS: ReadonlySet<string> = new Set(['Intro', 'Recap', 'Preview']);

export type SkipAction =
  | { kind: 'skip'; segment: PlayerSegment; target: number }
  | { kind: 'prompt'; segment: PlayerSegment };

function plain(seg: SegState): PlayerSegment {
  return { start: seg.start, end: seg.end, label: seg.label };
}

export class SkipEngine {
  private segments: SegState[] = [];
  private prevTime = 0;
  /** When false, auto labels prompt instead of jumping. */
  autoSkip = true;

  setSegments(segs: PlayerSegment[]): void {
    this.segments = segs
      .filter(
        (s) =>
          typeof s.start === 'number' &&
          typeof s.end === 'number' &&
          isFinite(s.start) &&
          isFinite(s.end) &&
          s.end > s.start,
      )
      .sort((a, b) => a.start - b.start)
      .map((s) => ({ start: s.start, end: s.end, label: s.label, done: false, prompted: false }));
    this.prevTime = 0;
  }

  getSegments(): PlayerSegment[] {
    return this.segments.map(plain);
  }

  /** Call from the video element's `seeked` event. */
  notifySeeked(t: number): void {
    this.prevTime = t;
  }

  /** Where a skip of this segment lands, clamped to the file's end. */
  skipTarget(seg: PlayerSegment, duration: number | null): number {
    if (duration != null && isFinite(duration) && duration > 0) {
      return Math.min(seg.end, duration - 0.5);
    }
    return seg.end;
  }

  /** The viewer accepted a prompt: mark done and say where to land. */
  confirmSkip(seg: PlayerSegment, duration: number | null): number {
    const st = this.segments.find(
      (s) => s.start === seg.start && s.end === seg.end && s.label === seg.label,
    );
    if (st) st.done = true;
    return this.skipTarget(seg, duration);
  }

  /**
   * One playhead sample (the video element's timeupdate). Returns the
   * actions to perform: at most one skip or prompt per segment per
   * arming. While the user is dragging the seek bar the caller simply
   * does not call this.
   */
  tick(t: number, duration: number | null): SkipAction[] {
    const actions: SkipAction[] = [];
    for (const seg of this.segments) {
      if (t >= seg.start && t < seg.end - 0.3) {
        const crossed = this.prevTime < seg.start && this.prevTime >= seg.start - 2;
        if (AUTO_LABELS.has(seg.label) && crossed && !seg.done && this.autoSkip) {
          seg.done = true;
          actions.push({ kind: 'skip', segment: plain(seg), target: this.skipTarget(seg, duration) });
        } else if (!seg.done && !seg.prompted) {
          seg.prompted = true;
          actions.push({ kind: 'prompt', segment: plain(seg) });
        }
      }
      if (t < seg.start - 2) {
        seg.done = false;
        seg.prompted = false;
      }
    }
    this.prevTime = t;
    return actions;
  }
}
