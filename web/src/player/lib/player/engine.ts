/**
 * Skip engine v2 (SPEC v2 section 12). The v1 playhead rules,
 * kept, plus the confidence model:
 *
 *   - Crossing rule: an auto-skip fires only when playback
 *     naturally crosses a segment start.
 *   - A manual seek into a segment prompts instead.
 *   - Intro, Recap and Preview auto-skip on crossing; Credits
 *     and Outro prompt only, always.
 *   - Confidence modes gate everything: 'full' may auto-skip;
 *     'padded' prompts with a window padded 2s on both ends;
 *     'button' prompts; 'suppressed' never fires (it stays
 *     visible in the skip list only).
 *   - An undo demotes the segment to button-only for this file
 *     and is reported so the caller can record it as evidence.
 *   - Seek safety from v1: targets clamp to duration minus 0.5s;
 *     fired segments re-arm only after the playhead returns to
 *     before start minus 2s; loops are impossible by construction.
 */
import { AUTO_LABELS } from '../debrid/skipEngine.ts';
import type { ClassifiedSegment } from './confidence.ts';

export interface EngineSegment extends ClassifiedSegment {
  /** Prompt window (padded mode widens the raw window). */
  promptStart: number;
  promptEnd: number;
  /** True for segments the viewer submitted from this player in
   * this session (Live Mark): they render in the yours-pending
   * style and carry the "Yours · In review" tag in the list. */
  mine?: boolean;
}

/** A locally submitted segment, before engine bookkeeping. */
export interface LocalSegmentInput {
  start: number;
  end: number;
  label: string;
  referenceDuration?: number | null;
}

interface SegState extends EngineSegment {
  done: boolean;
  prompted: boolean;
}

export type EngineAction =
  | { kind: 'skip'; segment: EngineSegment; target: number }
  | { kind: 'prompt'; segment: EngineSegment; target: number }
  | { kind: 'preview'; segment: EngineSegment; target: number };

function pub(seg: SegState): EngineSegment {
  return {
    start: seg.start,
    end: seg.end,
    label: seg.label,
    mode: seg.mode,
    delta: seg.delta,
    referenceDuration: seg.referenceDuration,
    reason: seg.reason,
    scale: seg.scale,
    offset: seg.offset,
    promptStart: seg.promptStart,
    promptEnd: seg.promptEnd,
    mine: seg.mine,
  };
}

export class PlayerEngine {
  private segments: SegState[] = [];
  /** This session's own submissions (Live Mark). Kept apart from
   * the fetched set so a reclassification pass over the fetched
   * segments never drops them; they merge back in getSegments
   * and tick. */
  private local: SegState[] = [];
  /** The armed one-shot preview segment (Live Mark), if any. */
  private preview: SegState | null = null;
  private prevTime = 0;
  autoSkip = true;
  /** Fired when a segment is undone; the caller records the evidence. */
  onUndo: ((seg: EngineSegment) => void) | null = null;

  setSegments(segs: ClassifiedSegment[]): void {
    this.segments = segs
      .filter((s) => isFinite(s.start) && isFinite(s.end) && s.end > s.start)
      .sort((a, b) => a.start - b.start)
      .map((s) => ({
        ...s,
        promptStart: s.mode === 'padded' ? Math.max(0, s.start - 2) : s.start,
        promptEnd: s.mode === 'padded' ? s.end + 2 : s.end,
        done: false,
        prompted: false,
      }));
    this.prevTime = 0;
  }

  /**
   * Replace this session's own submissions. They classify as
   * exact against the file they were marked on, so they skip (or
   * prompt, per label) for their author immediately; everyone
   * else gets them only after review, through the fetched set.
   */
  setLocalSegments(segs: LocalSegmentInput[]): void {
    this.local = segs
      .filter((s) => isFinite(s.start) && isFinite(s.end) && s.end > s.start)
      .sort((a, b) => a.start - b.start)
      .map((s) => ({
        start: s.start,
        end: s.end,
        label: s.label,
        mode: 'full' as const,
        delta: 0,
        referenceDuration: s.referenceDuration ?? null,
        reason: 'exact' as const,
        scale: 1,
        offset: 0,
        promptStart: s.start,
        promptEnd: s.end,
        mine: true,
        done: false,
        prompted: false,
      }));
  }

  /**
   * Arm a one-shot preview of a draft segment: nothing happens
   * when the playhead crosses its start; when it reaches the
   * end, tick emits one 'preview' action targeting the end,
   * exactly as a real skip would land, and the registration is
   * spent. The draft never joins the segment list.
   */
  previewOnce(seg: { start: number; end: number; label: string }): void {
    if (!isFinite(seg.start) || !isFinite(seg.end) || seg.end <= seg.start) return;
    this.preview = {
      start: seg.start,
      end: seg.end,
      label: seg.label,
      mode: 'full',
      delta: 0,
      referenceDuration: null,
      reason: 'exact',
      scale: 1,
      offset: 0,
      promptStart: seg.start,
      promptEnd: seg.end,
      done: false,
      prompted: false,
    };
  }

  disarmPreview(): void {
    this.preview = null;
  }

  getSegments(): EngineSegment[] {
    return [...this.segments, ...this.local].sort((a, b) => a.start - b.start).map(pub);
  }

  notifySeeked(t: number): void {
    this.prevTime = t;
  }

  skipTarget(seg: EngineSegment, duration: number | null): number {
    const end = seg.mode === 'padded' ? seg.promptEnd : seg.end;
    if (duration != null && isFinite(duration) && duration > 0) {
      return Math.min(end, duration - 0.5);
    }
    return end;
  }

  confirmSkip(seg: EngineSegment, duration: number | null): number {
    const st = this.find(seg);
    if (st) st.done = true;
    return this.skipTarget(seg, duration);
  }

  /**
   * The viewer undid a skip: demote the segment to button-only
   * for this file and say where playback should resume (just
   * before the segment start).
   */
  undo(seg: EngineSegment): number {
    const st = this.find(seg);
    if (st) {
      st.mode = 'button';
      st.done = false;
      st.prompted = true;
      if (this.onUndo) this.onUndo(pub(st));
      return Math.max(0, st.start - 0.5);
    }
    return Math.max(0, seg.start - 0.5);
  }

  /** Suppress a segment for this episode (copy E's "Hide for this episode"). */
  hide(seg: EngineSegment): void {
    const st = this.find(seg);
    if (st) {
      st.mode = 'suppressed';
      st.done = true;
    }
  }

  private find(seg: EngineSegment): SegState | undefined {
    return [...this.segments, ...this.local].find(
      (s) => s.start === seg.start && s.end === seg.end && s.label === seg.label,
    );
  }

  tick(t: number, duration: number | null): EngineAction[] {
    const actions: EngineAction[] = [];
    if (this.preview) {
      const p = this.preview;
      if (this.prevTime < p.end && t >= p.end) {
        this.preview = null;
        actions.push({ kind: 'preview', segment: pub(p), target: this.skipTarget(pub(p), duration) });
      }
    }
    for (const seg of [...this.segments, ...this.local]) {
      if (seg.mode === 'suppressed') continue;
      const winStart = seg.promptStart;
      const winEnd = seg.promptEnd;
      if (t >= winStart && t < winEnd - 0.3) {
        const crossed = this.prevTime < seg.start && this.prevTime >= seg.start - 2;
        const canAuto =
          seg.mode === 'full' && AUTO_LABELS.has(seg.label) && crossed && this.autoSkip;
        if (canAuto && !seg.done) {
          seg.done = true;
          actions.push({ kind: 'skip', segment: pub(seg), target: this.skipTarget(seg, duration) });
        } else if (!seg.done && !seg.prompted) {
          seg.prompted = true;
          actions.push({ kind: 'prompt', segment: pub(seg), target: this.skipTarget(seg, duration) });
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
