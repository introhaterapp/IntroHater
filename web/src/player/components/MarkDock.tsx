/**
 * Live Mark dock (arm132; Phase 2 in arm137): the capture bar
 * and the adjust sheet for in-player segment submission.
 * Rendered inside .playerWrap beside the skip prompt and the
 * undo toast.
 *
 * The dock owns presentation and direct video manipulation
 * (captures, nudges landing the playhead on the chosen frame,
 * boundary play). Everything with a wider blast radius lives in
 * App: the draft store, the submit calls, the engine injection,
 * the toasts. The design contract is
 * ~/workspace/introhater-live-submit-design.md. Phase 2 adds the
 * absence row under the label chips, the zoomed draggable
 * timeline strip, boundary snapping (fine-tuning only, never a
 * live capture), and the per-episode draft list. Phase 3
 * (arm138) routes the capture pulse through the marking
 * module's haptics gate (the settings toggle), adds the
 * shortcut help overlay (?), and adds the series-apply confirm
 * sheet at the bottom of this file.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PlayTarget } from './shared';
import { fmtTime } from '../lib/debrid/parse';
import {
  MARK_LABELS,
  capturePoint,
  draftComplete,
  draftSummary,
  evaluateDraft,
  fmtTenths,
  frameStepSeconds,
  isAbsenceLabel,
  markBuzz,
  nudgeBoundary,
  parseMarkTime,
  snapBoundary,
  stripXToTime,
  timeToStripX,
  zoomWindowFor,
  type MarkDraft,
  type SeasonEpisodeGroup,
  type SegmentSpan,
  type StoredMarkDraft,
} from '../lib/player/marking';

export interface MarkSessionState {
  status: 'unknown' | 'authed' | 'guest';
}

export interface MarkFeedback {
  kind: 'rate' | 'invalid' | 'network' | 'auth' | 'absence';
  message?: string;
  at: number;
}

interface MarkDockProps {
  videoRef: { current: HTMLVideoElement | null };
  target: PlayTarget;
  phase: 'capture' | 'adjust';
  draft: MarkDraft;
  session: MarkSessionState;
  converting: boolean;
  existing: SegmentSpan[];
  /** Chapter start times (seconds) from the playing file, when
   * it carries chapter marks; empty when it does not. */
  chapters: number[];
  /** Every stored draft for this episode, active one included. */
  drafts: StoredMarkDraft[];
  sending: boolean;
  absenceSending: boolean;
  feedback: MarkFeedback | null;
  previewFired: number;
  onDraftChange: (d: MarkDraft) => void;
  onPhase: (p: 'capture' | 'adjust') => void;
  onClose: () => void;
  onSubmit: () => void;
  onSubmitAbsence: () => void;
  onDiscard: () => void;
  onSwitchDraft: (d: StoredMarkDraft) => void;
  onNewDraft: () => void;
  onGuestSignIn: () => void;
  onPreview: (seg: { start: number; end: number; label: string }) => void;
  onPreviewCancel: () => void;
  onUseTheirs: (seg: SegmentSpan) => void;
  notify: (text: string) => void;
}

function FlagIcon(props: { filled?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 14.5v-12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path
        d="M4 2.6c2-1.3 4 1 6.2 0v4.2c-2.2 1-4.2-1.3-6.2 0z"
        fill={props.filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function NudgeButton(props: { label: string; onStep: () => void }) {
  const timers = useRef<{ delay?: ReturnType<typeof setTimeout>; interval?: ReturnType<typeof setInterval> }>({});
  const stop = () => {
    if (timers.current.delay) clearTimeout(timers.current.delay);
    if (timers.current.interval) clearInterval(timers.current.interval);
    timers.current = {};
  };
  useEffect(() => stop, []);
  return (
    <button
      type="button"
      className="markNudgeBtn"
      onPointerDown={(e) => {
        e.preventDefault();
        props.onStep();
        timers.current.delay = setTimeout(() => {
          timers.current.interval = setInterval(props.onStep, 125);
        }, 350);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(e) => e.preventDefault()}
    >
      {props.label}
    </button>
  );
}

const ZOOM_SPANS = [15, 30, 60, 120, 300];

/**
 * The Phase 2 zoom strip: a window of the episode (60 seconds by
 * default) centered on the active boundary, at a scale where a
 * boundary can be dragged by hand. Dragging a handle scrubs the
 * video frame by frame as it moves (the parent lands the
 * playhead on the dragged time); releasing applies the snap.
 * Existing segment edges show in their label colors, chapter
 * marks tick below the line. Zoom by the buttons, the wheel, or
 * a two-finger pinch. The nudge clusters stay for coarse work
 * and for anyone not dragging.
 */
function ZoomStrip(props: {
  draft: MarkDraft;
  duration: number;
  existing: SegmentSpan[];
  chapters: number[];
  active: 'start' | 'end';
  videoRef: { current: HTMLVideoElement | null };
  onGrab: (which: 'start' | 'end') => void;
  onMove: (which: 'start' | 'end', value: number, done: boolean) => void;
}) {
  const [spanIdx, setSpanIdx] = useState(2);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    which: 'start' | 'end';
    pointerId: number;
    last: number;
    grabOffset: number;
  } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ dist: number; idx: number } | null>(null);

  const { draft, duration } = props;
  const span = ZOOM_SPANS[spanIdx];
  const activeValue = draft[props.active] ?? draft.start ?? 0;
  const win = zoomWindowFor(activeValue, span, duration);
  const winRef = useRef(win);
  winRef.current = win;

  /* The playhead line tracks the video on the same cadence as
   * the seek bar's head, by direct style writes (no re-render). */
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const v = props.videoRef.current;
      const el = headRef.current;
      if (v && el) {
        const w = winRef.current;
        el.style.left = timeToStripX(v.currentTime, w) * 100 + '%';
        el.style.display = v.currentTime >= w.from && v.currentTime <= w.to ? 'block' : 'none';
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const timeAt = (clientX: number): number | null => {
    const el = trackRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return stripXToTime((clientX - rect.left) / rect.width, winRef.current);
  };

  const onPointerDown = (which: 'start' | 'end') => (e: PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const t = timeAt(e.clientX);
    const current = draft[which] ?? 0;
    dragRef.current = {
      which,
      pointerId: e.pointerId,
      last: current,
      grabOffset: t !== null ? current - t : 0,
    };
    props.onGrab(which);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (!pinchRef.current) {
        pinchRef.current = { dist, idx: spanIdx };
      } else if (Math.abs(dist - pinchRef.current.dist) > 28) {
        const dir = dist > pinchRef.current.dist ? -1 : 1;
        const next = Math.min(
          ZOOM_SPANS.length - 1,
          Math.max(0, pinchRef.current.idx + dir),
        );
        if (next !== spanIdx) setSpanIdx(next);
        pinchRef.current = { dist, idx: next };
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const t = timeAt(e.clientX);
    if (t === null) return;
    drag.last = t + drag.grabOffset;
    props.onMove(drag.which, drag.last, false);
  };

  const onPointerUp = (e: PointerEvent) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    props.onMove(drag.which, drag.last, true);
  };

  const tickStep = span <= 30 ? 1 : span <= 120 ? 5 : 15;
  const ticks: number[] = [];
  for (let t = Math.ceil(win.from / tickStep) * tickStep; t <= win.to; t += tickStep) {
    ticks.push(t);
  }

  const handle = (which: 'start' | 'end') => {
    const value = draft[which];
    if (value === null) return null;
    return (
      <div
        className={
          'markZoomHandle ' + which + (props.active === which ? ' active' : '')
        }
        style={{ left: timeToStripX(value, win) * 100 + '%' }}
        role="slider"
        aria-label={which === 'start' ? 'Draft start handle' : 'Draft end handle'}
        aria-valuetext={fmtTenths(value)}
        onPointerDown={onPointerDown(which)}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <span className="markZoomHandleTab">{which === 'start' ? 'S' : 'E'}</span>
      </div>
    );
  };

  return (
    <div className="markZoom">
      <div className="markZoomHead">
        <span className="markZoomTitle">Zoom</span>
        <span className="markZoomSpan">
          {fmtTime(win.from)} to {fmtTime(win.to)}
        </span>
        <span className="markBoundSpacer" />
        <button
          type="button"
          className="markNudgeBtn"
          aria-label="Zoom in"
          disabled={spanIdx === 0}
          onClick={() => setSpanIdx((i) => Math.max(0, i - 1))}
        >
          −
        </button>
        <button
          type="button"
          className="markNudgeBtn"
          aria-label="Zoom out"
          disabled={spanIdx === ZOOM_SPANS.length - 1}
          onClick={() => setSpanIdx((i) => Math.min(ZOOM_SPANS.length - 1, i + 1))}
        >
          +
        </button>
      </div>
      <div
        className="markZoomTrack"
        ref={trackRef}
        onWheel={(e) => {
          setSpanIdx((i) =>
            Math.min(ZOOM_SPANS.length - 1, Math.max(0, i + (e.deltaY > 0 ? 1 : -1))),
          );
        }}
      >
        {ticks.map((t) => (
          <span
            key={'t' + t}
            className="markZoomTick"
            style={{ left: timeToStripX(t, win) * 100 + '%' }}
          />
        ))}
        {props.existing.map((s, i) => {
          const from = Math.max(s.start, win.from);
          const to = Math.min(s.end, win.to);
          if (to <= from) return null;
          return (
            <span
              key={'s' + i}
              className={'markZoomSeg ' + s.label.toLowerCase() + (s.mine ? ' mine' : '')}
              style={{
                left: timeToStripX(from, win) * 100 + '%',
                width: Math.max(0.6, timeToStripX(to, win) * 100 - timeToStripX(from, win) * 100) + '%',
              }}
            />
          );
        })}
        {draft.start !== null && draft.end !== null && (
          <span
            className={'markZoomSeg draftSeg ' + draft.label.toLowerCase()}
            style={{
              left: timeToStripX(Math.max(draft.start, win.from), win) * 100 + '%',
              width:
                Math.max(
                  0.6,
                  timeToStripX(Math.min(draft.end, win.to), win) * 100 -
                    timeToStripX(Math.max(draft.start, win.from), win) * 100,
                ) + '%',
            }}
          />
        )}
        {props.chapters
          .filter((c) => c >= win.from && c <= win.to)
          .map((c) => (
            <span
              key={'c' + c}
              className="markZoomChap"
              style={{ left: timeToStripX(c, win) * 100 + '%' }}
            />
          ))}
        <div className="markZoomHead2" ref={headRef} aria-hidden="true" />
        {handle('start')}
        {handle('end')}
      </div>
      <p className="markZoomHint">Drag a handle to fine-tune. It snaps to segment and chapter edges.</p>
    </div>
  );
}

export default function MarkDock(props: MarkDockProps) {
  const { draft, phase } = props;
  const videoRef = props.videoRef;
  const [duration, setDuration] = useState(0);
  const [helpNote, setHelpNote] = useState<string | null>(null);
  const [shakeEnd, setShakeEnd] = useState(false);
  const [activeBoundary, setActiveBoundary] = useState<'start' | 'end'>('start');
  const [editing, setEditing] = useState<{ which: 'start' | 'end'; text: string } | null>(null);
  const [fieldError, setFieldError] = useState<'start' | 'end' | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewed, setPreviewed] = useState(false);
  const [rateBlocked, setRateBlocked] = useState(false);
  const [endClamped, setEndClamped] = useState(false);
  const [fps, setFps] = useState<number | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const playTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startTimeBtnRef = useRef<HTMLButtonElement | null>(null);

  const complete = draftComplete(draft);
  const verdict = complete ? evaluateDraft(draft, props.existing) : null;
  const guest = props.session.status === 'guest';

  /* Duration: read from the element and kept current. */
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const sync = () => setDuration(Number.isFinite(v.duration) ? v.duration : 0);
    const events = ['loadedmetadata', 'durationchange'];
    events.forEach((e) => v.addEventListener(e, sync));
    sync();
    return () => events.forEach((e) => v.removeEventListener(e, sync));
  }, [videoRef]);

  /* A mark that landed beyond the file's final duration (the
   * converted estimate shrank) clamps to the real end, and the
   * sheet says so. Skipped while converting, when the duration
   * only ever grows. */
  useEffect(() => {
    if (props.converting || !(duration > 0)) return;
    if (draft.end !== null && draft.end > duration) {
      props.onDraftChange({ ...draft, end: duration });
      setEndClamped(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duration]);

  /* Frame-rate estimate from requestVideoFrameCallback metadata,
   * when the browser offers it: the frame step then matches the
   * file instead of assuming 24. */
  useEffect(() => {
    const v = videoRef.current as
      | (HTMLVideoElement & {
          requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number; presentedFrames: number }) => void) => number;
          cancelVideoFrameCallback?: (h: number) => void;
        })
      | null;
    if (!v || typeof v.requestVideoFrameCallback !== 'function') return;
    let last: { mt: number; frames: number } | null = null;
    let handle = 0;
    let stopped = false;
    const cb = (_now: number, meta: { mediaTime: number; presentedFrames: number }) => {
      if (stopped) return;
      if (last && meta.mediaTime > last.mt) {
        const df = meta.presentedFrames - last.frames;
        const dt = meta.mediaTime - last.mt;
        if (df >= 15 && dt > 0) {
          const raw = df / dt;
          const common = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
          const snap = common.find((c) => Math.abs(c - raw) < 0.75);
          setFps(snap ?? Math.round(raw * 100) / 100);
          last = { mt: meta.mediaTime, frames: meta.presentedFrames };
        }
      } else if (!last) {
        last = { mt: meta.mediaTime, frames: meta.presentedFrames };
      }
      handle = v.requestVideoFrameCallback!(cb);
    };
    handle = v.requestVideoFrameCallback(cb);
    return () => {
      stopped = true;
      if (v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle);
    };
  }, [videoRef]);

  /* Any boundary or label change spends the preview check and
   * lifts a rate-limit block: the user edited, so they may send. */
  useEffect(() => {
    setPreviewed(false);
    setRateBlocked(false);
  }, [draft.start, draft.end, draft.label]);

  /* The preview jump fired in the engine: after a beat, fold the
   * mini-bar back into the sheet and mark the preview done. */
  const firstFire = useRef(true);
  useEffect(() => {
    if (firstFire.current) {
      firstFire.current = false;
      return;
    }
    setPreviewed(true);
    if (previewing) {
      const id = setTimeout(() => setPreviewing(false), 700);
      return () => clearTimeout(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.previewFired]);

  /* Rate-limit feedback blocks the button for 60 seconds. */
  useEffect(() => {
    if (props.feedback?.kind !== 'rate') return;
    setRateBlocked(true);
    const id = setTimeout(() => setRateBlocked(false), 60000);
    return () => clearTimeout(id);
  }, [props.feedback]);

  useEffect(
    () => () => {
      if (playTimer.current) clearTimeout(playTimer.current);
    },
    [],
  );

  const clearPlayTimer = () => {
    if (playTimer.current) {
      clearTimeout(playTimer.current);
      playTimer.current = null;
    }
  };

  const capture = (which: 'start' | 'end') => {
    const v = videoRef.current;
    if (!v) return;
    const res = capturePoint(draft, which, v.currentTime, duration);
    if (res.event === 'too-short') {
      setHelpNote('A segment needs at least a second.');
      setShakeEnd(true);
      setTimeout(() => setShakeEnd(false), 450);
      return;
    }
    setHelpNote(null);
    setSnapNote(null);
    markBuzz(10);
    props.onDraftChange(res.draft);
    setActiveBoundary(which);
    if (res.event === 'swapped') {
      props.notify('End was before the start, so we swapped them.');
    } else if (res.event === 'moved') {
      const val = res.draft[which];
      props.notify((which === 'start' ? 'Start' : 'End') + ' moved to ' + (val !== null ? fmtTenths(val) : ''));
    }
    if (draftComplete(res.draft)) props.onPhase('adjust');
  };

  const [snapNote, setSnapNote] = useState<string | null>(null);
  const [absenceAsk, setAbsenceAsk] = useState(false);

  /* Switching drafts or changing the label closes the absence
   * confirm and clears the last snap note: both belong to the
   * draft and label they were made on. */
  useEffect(() => {
    setAbsenceAsk(false);
    setSnapNote(null);
  }, [draft.id, draft.label]);

  /**
   * Move one boundary to an absolute time through the shared
   * clamps, landing the playhead on the exact frame chosen. The
   * fine-tuning routes (nudge, typed entry, strip drag) snap to
   * a nearby segment or chapter edge and say so; a live capture
   * and the frame step never snap, and a boundary already
   * sitting on an edge never snaps back onto it. A snap is
   * accepted only when the snapped value survives the clamps
   * unchanged.
   */
  const moveBoundaryTo = (which: 'start' | 'end', rawValue: number, allowSnap: boolean) => {
    const cur = draft[which];
    if (cur === null) return;
    let value = rawValue;
    let note: string | null = null;
    if (allowSnap) {
      const s = snapBoundary(rawValue, {
        existing: props.existing,
        chapters: props.chapters,
        fromValue: cur,
      });
      if (s.snappedTo) {
        const test = nudgeBoundary(draft, which, s.value - cur, duration);
        if (test[which] === s.value) {
          value = s.value;
          note =
            (s.snappedTo.kind === 'segment'
              ? 'Snapped to the existing edge at '
              : 'Snapped to a chapter edge at ') +
            fmtTenths(s.snappedTo.at) +
            '.';
        }
      }
    }
    const next = nudgeBoundary(draft, which, value - cur, duration);
    const val = next[which];
    if (val === null || val === cur) return;
    setSnapNote(note);
    props.onDraftChange(next);
    setActiveBoundary(which);
    const v = videoRef.current;
    if (v) {
      if (!v.paused) v.pause();
      v.currentTime = val;
    }
  };

  const nudge = (which: 'start' | 'end', delta: number) => {
    const cur = draft[which];
    if (cur === null) return;
    moveBoundaryTo(which, cur + delta, true);
  };

  const frameStep = (dir: 1 | -1) => {
    const step = frameStepSeconds(fps) * dir;
    if (phase === 'adjust') {
      const cur = draft[activeBoundary];
      if (cur !== null) moveBoundaryTo(activeBoundary, cur + step, false);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (!v.paused) v.pause();
    v.currentTime = Math.max(0, v.currentTime + step);
  };

  const commitTyped = () => {
    if (!editing) return;
    const { which, text } = editing;
    const parsed = parseMarkTime(text);
    setEditing(null);
    if (parsed === null) {
      setFieldError(which);
      return;
    }
    setFieldError(null);
    moveBoundaryTo(which, parsed, true);
  };

  const playBoundary = (which: 'start' | 'end') => {
    const v = videoRef.current;
    const point = draft[which];
    if (!v || point === null) return;
    clearPlayTimer();
    const wasPaused = v.paused;
    if (which === 'start') {
      v.currentTime = point;
      void v.play()?.catch(() => {});
      if (wasPaused) {
        playTimer.current = setTimeout(() => v.pause(), 3000);
      }
    } else {
      v.currentTime = Math.max(0, point - 3);
      void v.play()?.catch(() => {});
      if (wasPaused) {
        const remain = (point + 0.5 - v.currentTime) / (v.playbackRate || 1);
        playTimer.current = setTimeout(() => v.pause(), Math.max(0, remain * 1000));
      }
    }
  };

  const doPreview = () => {
    if (!complete || draft.start === null || draft.end === null) return;
    setPreviewing(true);
    props.onPreview({ start: draft.start, end: draft.end, label: draft.label });
  };

  /* Keyboard: active while marking mode is open and focus is not
   * in a text field. I/O capture, [ ] nudge, , . frame step,
   * P preview, Ctrl+Enter submit, Esc folds then exits. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const k = e.key;
      if (k === 'Escape') {
        e.preventDefault();
        if (helpOpen) {
          setHelpOpen(false);
          return;
        }
        if (phase === 'adjust') props.onPhase('capture');
        else props.onClose();
        return;
      }
      if (k === '?') {
        e.preventDefault();
        setHelpOpen((o) => !o);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && k === 'Enter') {
        if (phase === 'adjust' && complete && verdict?.kind !== 'duplicate' && !guest && !props.converting) {
          e.preventDefault();
          props.onSubmit();
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (k === 'i' || k === 'I') {
        e.preventDefault();
        capture('start');
      } else if (k === 'o' || k === 'O') {
        e.preventDefault();
        capture('end');
      } else if (k === '[' || k === ']') {
        if (phase !== 'adjust') return;
        e.preventDefault();
        nudge(activeBoundary, (k === ']' ? 1 : -1) * (e.shiftKey ? 1 : 0.1));
      } else if (k === ',' || k === '.') {
        e.preventDefault();
        frameStep(k === '.' ? 1 : -1);
      } else if (k === 'p' || k === 'P') {
        if (phase === 'adjust' && complete) {
          e.preventDefault();
          doPreview();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, draft, activeBoundary, duration, verdict, guest, props.converting, previewing, fps, helpOpen]);

  /* ---------------- capture bar ---------------- */
  if (phase === 'capture' || !complete) {
    const helper =
      helpNote ||
      (draft.start !== null && draft.end === null
        ? 'Playing inside your segment. Tap Set end where it finishes.'
        : 'Play to where the part starts, tap Set start. Play to where it ends, tap Set end.');
    return (
      <div className="markBar" role="region" aria-label="Mark a skip timing">
        <div className="markBarTop">
          <span className="markBarEp">
            {props.target.showTitle}
            <span className="markBarEpNum">
              {' · S'}
              {props.target.season}
              {' E'}
              {props.target.episode}
            </span>
          </span>
          <button type="button" className="markBarClose" aria-label="Close marking" onClick={props.onClose}>
            ×
          </button>
        </div>
        {complete ? (
          <div className="markChipRow">
            <span className="markChipText">
              {draft.label} {fmtTenths(draft.start!)} to {fmtTenths(draft.end!)}
            </span>
            <button type="button" className="btn ghost markChipBtn" onClick={() => props.onPhase('adjust')}>
              Edit
            </button>
            {guest ? (
              <button type="button" className="btn primary markChipBtn" onClick={props.onGuestSignIn}>
                Sign in to submit
              </button>
            ) : (
              <button
                type="button"
                className="btn primary markChipBtn"
                disabled={props.sending}
                onClick={props.onSubmit}
              >
                {props.sending ? 'Sending' : 'Submit'}
              </button>
            )}
          </div>
        ) : (
          <>
            <p className="markBarHelp">{helper}</p>
            {guest && (
              <p className="markBarGuest">
                You can mark now. Sign in to send it in, and your times stay saved on this device.
              </p>
            )}
            <div className="markBarBtns">
              <button
                type="button"
                className={'markSetBtn' + (draft.start !== null ? ' isSet' : '')}
                onClick={() => capture('start')}
              >
                <FlagIcon filled={draft.start !== null} />
                {draft.start !== null ? 'Start ' + fmtTenths(draft.start) + ' · Set again' : 'Set start'}
              </button>
              <button
                type="button"
                className={
                  'markSetBtn' + (draft.end !== null ? ' isSet' : '') + (shakeEnd ? ' shake' : '')
                }
                onClick={() => capture('end')}
              >
                <FlagIcon filled={draft.end !== null} />
                {draft.end !== null ? 'End ' + fmtTenths(draft.end) + ' · Set again' : 'Set end'}
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  /* ---------------- adjust sheet ---------------- */
  const start = draft.start!;
  const end = draft.end!;
  const frameLabel = fps ? String(Math.round(1000 / fps) / 1000) + 's' : '0.04s';
  const runsToEnd = duration > 0 && Math.abs(end - duration) < 0.05;

  const boundaryBlock = (which: 'start' | 'end') => {
    const value = which === 'start' ? start : end;
    const isEditing = editing?.which === which;
    return (
      <div className="markBound">
        <div className="markBoundHead">
          <span className="markBoundName">{which === 'start' ? 'Start' : 'End'}</span>
          {isEditing ? (
            <input
              className="markTimeInput"
              value={editing.text}
              inputMode="decimal"
              aria-label={which === 'start' ? 'Start time' : 'End time'}
              onInput={(e) => setEditing({ which, text: (e.target as HTMLInputElement).value })}
              onBlur={commitTyped}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitTyped();
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  setEditing(null);
                }
              }}
              ref={(el) => {
                if (el) {
                  el.focus();
                  el.select();
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="markTimeBtn"
              ref={which === 'start' ? startTimeBtnRef : undefined}
              onClick={() => {
                setFieldError(null);
                setEditing({ which, text: fmtTenths(value) });
              }}
            >
              {fmtTenths(value)}
            </button>
          )}
          {which === 'end' && runsToEnd && <span className="tag">Runs to the end</span>}
          <span className="markBoundSpacer" />
          <button type="button" className="btn ghost markPlayBtn" onClick={() => playBoundary(which)}>
            {which === 'start' ? 'Play start' : 'Play end'}
          </button>
        </div>
        {fieldError === which && (
          <p className="markFieldErr">Use seconds, or minutes and seconds like 1:25.</p>
        )}
        <div className="markNudge">
          <NudgeButton label="−1s" onStep={() => nudge(which, -1)} />
          <NudgeButton label="−0.1s" onStep={() => nudge(which, -0.1)} />
          <NudgeButton label="+0.1s" onStep={() => nudge(which, 0.1)} />
          <NudgeButton label="+1s" onStep={() => nudge(which, 1)} />
        </div>
      </div>
    );
  };

  return (
    <div className={'markSheet' + (previewing ? ' mini' : '')} role="dialog" aria-label="Adjust your timing">
      <div className="markMiniBar">
        <span>Previewing</span>
        <button
          type="button"
          className="btn ghost"
          onClick={() => {
            setPreviewing(false);
            props.onPreviewCancel();
          }}
        >
          Back to timing
        </button>
      </div>
      <div className="markSheetBody">
        <div className="markSheetHandle" aria-hidden="true" />
        <div className="markSheetHead">
          <span className="markSheetSummary">
            {draft.label.toUpperCase()} · {fmtTenths(start)} to {fmtTenths(end)} · {fmtTenths(end - start)} long
          </span>
          <button type="button" className="markTextBtn" onClick={props.onDiscard}>
            Discard
          </button>
          <button type="button" className="markTextBtn" onClick={() => props.onPhase('capture')}>
            Done
          </button>
        </div>

        {helpOpen && (
          <div className="markHelp" role="note" aria-label="Keyboard shortcuts">
            <div className="markHelpHead">
              <span>Keys while marking</span>
              <button type="button" className="markTextBtn" onClick={() => setHelpOpen(false)}>
                Close
              </button>
            </div>
            <ul>
              <li><b>I</b> set start at the playhead</li>
              <li><b>O</b> set end at the playhead</li>
              <li><b>[</b> and <b>]</b> nudge the active edge (Shift for a full second)</li>
              <li><b>,</b> and <b>.</b> step one frame</li>
              <li><b>P</b> preview the skip</li>
              <li><b>Ctrl+Enter</b> submit</li>
              <li><b>Esc</b> fold the sheet, then close marking</li>
            </ul>
          </div>
        )}

        {props.drafts.length > 0 && (
          <div className="markDraftList" aria-label="Your drafts for this episode">
            {props.drafts.map((d) => (
              <button
                key={d.id}
                type="button"
                className={'markDraftChip' + (draft.id === d.id ? ' on' : '')}
                aria-pressed={draft.id === d.id}
                onClick={() => props.onSwitchDraft(d)}
              >
                {draftSummary(d)}
              </button>
            ))}
            <button type="button" className="markTextBtn" onClick={props.onNewDraft}>
              New draft
            </button>
          </div>
        )}

        {duration > 0 && (
          <div className="markStrip" aria-hidden="true">
            {props.existing.map((s, i) => (
              <span
                key={i}
                className={
                  'markStripSeg ' +
                  s.label.toLowerCase() +
                  (s.mine ? ' mine' : '') +
                  (s.suppressed ? ' held' : '')
                }
                style={{
                  left: (s.start / duration) * 100 + '%',
                  width: Math.max(0.4, ((s.end - s.start) / duration) * 100) + '%',
                }}
              />
            ))}
            <span
              className="markStripSeg draftSeg"
              style={{
                left: (start / duration) * 100 + '%',
                width: Math.max(0.4, ((end - start) / duration) * 100) + '%',
              }}
            />
          </div>
        )}

        {duration > 0 && (
          <ZoomStrip
            draft={draft}
            duration={duration}
            existing={props.existing}
            chapters={props.chapters}
            active={activeBoundary}
            videoRef={videoRef}
            onGrab={(which) => setActiveBoundary(which)}
            onMove={(which, value, done) => moveBoundaryTo(which, value, done)}
          />
        )}

        {duration > 0 && duration < 30 && (
          <p className="markSheetNote">This file is very short. Timings usually belong to a full episode.</p>
        )}
        {endClamped && <p className="markSheetNote">End moved to the real end of the file.</p>}

        <p className="markLabelQ">What is it?</p>
        <div className="markChips">
          {MARK_LABELS.map((label) => (
            <button
              key={label}
              type="button"
              className={'markChip ' + label.toLowerCase() + (draft.label === label ? ' on' : '')}
              aria-pressed={draft.label === label}
              onClick={() => {
                props.onDraftChange({ ...draft, label });
              }}
            >
              <span className="markChipDot" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>

        {isAbsenceLabel(draft.label) && !absenceAsk && (
          <button type="button" className="markAbsenceRow" onClick={() => setAbsenceAsk(true)}>
            No {draft.label.toLowerCase()} in this episode instead
          </button>
        )}

        {boundaryBlock('start')}
        <div className="markFrameRow">
          <button type="button" className="markNudgeBtn" onClick={() => frameStep(-1)}>
            Frame back · {frameLabel}
          </button>
          <button type="button" className="markNudgeBtn" onClick={() => frameStep(1)}>
            Frame forward · {frameLabel}
          </button>
        </div>
        {boundaryBlock('end')}
        {snapNote && <p className="markSnapNote">{snapNote}</p>}

        <button
          type="button"
          className={'btn markPreviewBtn' + (previewed ? ' isDone' : '')}
          onClick={doPreview}
        >
          {previewed ? 'Previewed' : 'Preview skip'}
        </button>

        {absenceAsk ? (
          <div className="markAbsenceConfirm">
            <p>
              Send: this episode has no {draft.label.toLowerCase()}. Reviewers check these too.
            </p>
            {props.feedback?.kind === 'absence' && (
              <p className="markSubmitErr">{props.feedback.message}</p>
            )}
            {props.feedback?.kind === 'rate' && (
              <p className="markSubmitErr">
                Easy there, that is a lot of timings at once. Wait a few minutes, then send this one.
              </p>
            )}
            {props.feedback?.kind === 'auth' && (
              <p className="markSubmitErr">Sign in to send this in.</p>
            )}
            <div className="row">
              {guest ? (
                <button type="button" className="btn primary" onClick={props.onGuestSignIn}>
                  Sign in to submit
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={props.absenceSending}
                  onClick={props.onSubmitAbsence}
                >
                  {props.absenceSending ? 'Sending' : 'Send'}
                </button>
              )}
              <button type="button" className="btn ghost" onClick={() => setAbsenceAsk(false)}>
                Back
              </button>
            </div>
          </div>
        ) : verdict?.kind === 'duplicate' ? (
          <div className="markDup">
            <p>
              Already covered. An {verdict.seg.label} at {fmtTenths(verdict.seg.start)} to{' '}
              {fmtTenths(verdict.seg.end)} is already on file, so this would not be sent.
            </p>
            <div className="row">
              <button type="button" className="btn" onClick={() => props.onUseTheirs(verdict.seg)}>
                Use theirs
              </button>
              <button
                type="button"
                className="btn ghost"
                onClick={() => startTimeBtnRef.current?.focus()}
              >
                Keep editing
              </button>
            </div>
          </div>
        ) : props.converting ? (
          <p className="markSubmitNote">Still converting. Sending unlocks when the full length is known.</p>
        ) : guest ? (
          <>
            <p className="markSubmitNote">
              You are marking as a guest. Sign in to send it in, and your times stay saved on this device.
            </p>
            <button type="button" className="btn primary markSubmit" onClick={props.onGuestSignIn}>
              Sign in to submit
            </button>
          </>
        ) : (
          <>
            {verdict?.kind === 'near' && (
              <p className="markRefLine">
                Close to the community {verdict.seg.label}, {fmtTenths(verdict.seg.start)} to{' '}
                {fmtTenths(verdict.seg.end)}.{' '}
                <button
                  type="button"
                  className="markTextBtn"
                  onClick={() => {
                    const v = videoRef.current;
                    if (!v) return;
                    clearPlayTimer();
                    const wasPaused = v.paused;
                    v.currentTime = verdict.seg.start;
                    void v.play()?.catch(() => {});
                    if (wasPaused) {
                      const remain =
                        (verdict.seg.end - v.currentTime) / (v.playbackRate || 1);
                      playTimer.current = setTimeout(
                        () => v.pause(),
                        Math.max(0, remain * 1000),
                      );
                    }
                  }}
                >
                  Peek
                </button>
              </p>
            )}
            {verdict?.kind === 'other-label' && (
              <p className="markRefLine">This span already has a {verdict.seg.label} timing.</p>
            )}
            {props.feedback?.kind === 'invalid' && (
              <p className="markSubmitErr">{props.feedback.message}</p>
            )}
            {props.feedback?.kind === 'auth' && <p className="markSubmitErr">Sign in to send this in.</p>}
            {props.feedback?.kind === 'rate' && (
              <p className="markSubmitErr">
                Easy there, that is a lot of timings at once. Wait a few minutes, then send this one.
              </p>
            )}
            <p className="markSubmitNote">Goes to review. It skips for you right away.</p>
            <div className="markSubmitRow">
              <button
                type="button"
                className="btn primary markSubmit"
                disabled={props.sending || rateBlocked}
                aria-label={'Submit ' + draft.label + ', ' + fmtTime(start) + ' to ' + fmtTime(end)}
                onClick={props.onSubmit}
              >
                {props.sending ? (
                  <>
                    <span className="markSpinner" aria-hidden="true" /> Sending
                  </>
                ) : (
                  'Submit timing'
                )}
              </button>
              {props.feedback?.kind === 'network' && (
                <button type="button" className="btn ghost" onClick={props.onSubmit}>
                  Try again
                </button>
              )}
            </div>
          </>
        )}

        <p className="markKeys">I start · O end · [ ] nudge · P preview · Esc close · ? keys</p>
      </div>
    </div>
  );
}

/**
 * Series apply (Phase 3, spec 8.4): the deliberate, confirmed
 * action behind "This timing fits the whole series". It opens
 * only from a timing the viewer just submitted, it is never
 * suggested anywhere else, and nothing is sent until the
 * confirm button is pressed with the episode list on screen:
 * the list is the consequence, named in full. The send itself
 * is App's (one POST /api/submit with applyToSeries set, the
 * door the server already had); this sheet owns the naming.
 */
export function SeriesApplyDock(props: {
  showTitle: string;
  seg: { label: string; start: number; end: number };
  status: 'loading' | 'ready' | 'error';
  groups: SeasonEpisodeGroup[];
  total: number;
  sending: boolean;
  note: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { seg } = props;
  const onlyOne = props.status === 'ready' && props.total <= 1;
  return (
    <div className="markSheet seriesSheet" role="dialog" aria-label="Apply this timing to the whole series">
      <div className="markSheetBody">
        <div className="markSheetHandle" aria-hidden="true" />
        <div className="markSheetHead">
          <span className="markSheetSummary">
            {seg.label.toUpperCase()} · {fmtTenths(seg.start)} to {fmtTenths(seg.end)}
          </span>
          <button type="button" className="markTextBtn" onClick={props.onCancel}>
            Back
          </button>
        </div>
        <p className="seriesTitle">This timing fits the whole series</p>
        <p className="markSheetNote">
          Send this same {seg.label} timing as one series timing for {props.showTitle}. A series
          timing is held for review first. If it is approved, it counts for every episode listed
          here.
        </p>
        {props.status === 'loading' && (
          <p className="markSheetNote">Loading the episode list.</p>
        )}
        {props.status === 'error' && (
          <p className="markSubmitErr">
            The episode list could not be loaded, so nothing can be sent yet. Close this and try
            again from the skip list.
          </p>
        )}
        {props.status === 'ready' && !onlyOne && (
          <div className="seriesList" aria-label="Episodes this timing would cover">
            {props.groups.map((g) => (
              <p key={g.season} className="seriesSeason">
                <b>Season {g.season}</b>{' '}
                <span>{g.episodes.map((e) => 'E' + e).join(', ')}</span>
              </p>
            ))}
            <p className="markSheetNote">{props.total} episodes in all.</p>
          </div>
        )}
        {onlyOne && (
          <p className="markSheetNote">
            This show has only one episode, so there is nothing more to apply it to.
          </p>
        )}
        {props.note && <p className="markSubmitErr">{props.note}</p>}
        <div className="seriesRow">
          <button
            type="button"
            className="btn primary"
            disabled={props.status !== 'ready' || onlyOne || props.sending}
            onClick={props.onConfirm}
          >
            {props.sending ? 'Sending' : 'Apply to the whole series'}
          </button>
          <button type="button" className="btn ghost" onClick={props.onCancel}>
            Back
          </button>
        </div>
      </div>
    </div>
  );
}
