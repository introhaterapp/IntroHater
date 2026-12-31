/**
 * Live Mark dock (arm132): the capture bar and the adjust sheet
 * for in-player segment submission. Rendered inside .playerWrap
 * beside the skip prompt and the undo toast.
 *
 * The dock owns presentation and direct video manipulation
 * (captures, nudges landing the playhead on the chosen frame,
 * boundary play). Everything with a wider blast radius lives in
 * App: the draft store, the submit call, the engine injection,
 * the toasts. The design contract is
 * ~/workspace/introhater-live-submit-design.md; the absence
 * action is Phase 2 and has no row here.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PlayTarget } from './shared';
import { fmtTime } from '../lib/debrid/parse';
import {
  MARK_LABELS,
  applyTypedTime,
  capturePoint,
  draftComplete,
  evaluateDraft,
  fmtTenths,
  frameStepSeconds,
  nudgeBoundary,
  type MarkDraft,
  type SegmentSpan,
} from '../lib/player/marking';

export interface MarkSessionState {
  status: 'unknown' | 'authed' | 'guest';
}

export interface MarkFeedback {
  kind: 'rate' | 'invalid' | 'network' | 'auth';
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
  sending: boolean;
  feedback: MarkFeedback | null;
  previewFired: number;
  onDraftChange: (d: MarkDraft) => void;
  onPhase: (p: 'capture' | 'adjust') => void;
  onClose: () => void;
  onSubmit: () => void;
  onDiscard: () => void;
  onGuestSignIn: () => void;
  onPreview: (seg: { start: number; end: number; label: string }) => void;
  onPreviewCancel: () => void;
  onUseTheirs: (seg: SegmentSpan) => void;
  notify: (text: string) => void;
}

function buzz(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* no vibration API (iOS Safari): a safe no-op by design */
  }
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
    buzz(10);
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

  const nudge = (which: 'start' | 'end', delta: number) => {
    const next = nudgeBoundary(draft, which, delta, duration);
    const val = next[which];
    if (val === null || val === draft[which]) return;
    props.onDraftChange(next);
    setActiveBoundary(which);
    const v = videoRef.current;
    if (v) {
      if (!v.paused) v.pause();
      v.currentTime = val;
    }
  };

  const frameStep = (dir: 1 | -1) => {
    const step = frameStepSeconds(fps) * dir;
    if (phase === 'adjust') {
      nudge(activeBoundary, step);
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
    const res = applyTypedTime(draft, which, text, duration);
    setEditing(null);
    if (!res.ok) {
      setFieldError(which);
      return;
    }
    setFieldError(null);
    props.onDraftChange(res.draft);
    setActiveBoundary(which);
    const v = videoRef.current;
    const val = res.draft[which];
    if (v && val !== null) {
      if (!v.paused) v.pause();
      v.currentTime = val;
    }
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
        if (phase === 'adjust') props.onPhase('capture');
        else props.onClose();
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
  }, [phase, draft, activeBoundary, duration, verdict, guest, props.converting, previewing, fps]);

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

        <button
          type="button"
          className={'btn markPreviewBtn' + (previewed ? ' isDone' : '')}
          onClick={doPreview}
        >
          {previewed ? 'Previewed' : 'Preview skip'}
        </button>

        {verdict?.kind === 'duplicate' ? (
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

        <p className="markKeys">I start · O end · [ ] nudge · P preview · Esc close</p>
      </div>
    </div>
  );
}
