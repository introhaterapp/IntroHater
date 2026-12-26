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
}

interface SegState extends EngineSegment {
  done: boolean;
  prompted: boolean;
}

export type EngineAction =
  | { kind: 'skip'; segment: EngineSegment; target: number }
  | { kind: 'prompt'; segment: EngineSegment; target: number };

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
  };
}

export class PlayerEngine {
  private segments: SegState[] = [];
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

  getSegments(): EngineSegment[] {
    return this.segments.map(pub);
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
    return this.segments.find(
      (s) => s.start === seg.start && s.end === seg.end && s.label === seg.label,
    );
  }

  tick(t: number, duration: number | null): EngineAction[] {
    const actions: EngineAction[] = [];
    for (const seg of this.segments) {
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
