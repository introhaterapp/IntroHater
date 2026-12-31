/**
 * IntroHater player v2 (SPEC v2): a player for the user's own
 * library that knows what a TV show is.
 *
 * Home is the catalog and the user's library, not a file list.
 * Streams come only from the user's own sources: their debrid
 * cloud, stream addons they configured, pasted links and magnets,
 * and local files. This shell conducts the shared core in
 * lib/player (catalog, addons, ranker, probe, confidence, binge);
 * playback state lives in this page (SPEC section 3). Web
 * surface: providers are gated (see components/connect.tsx) and
 * state lives in local storage.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fetchSegments, fetchSession, submitAbsenceSession, submitSegmentSession } from './lib/api';
import { baseName, fmtSize, fmtTime, isVideo, parseFilename, isIOSPlatform } from './lib/debrid/parse';
import Hls from 'hls.js';
import {
  parseTorrentioTorbox,
  providerName,
  rdAddLink,
  rdAddMagnetTracked,
  rdCloudRows,
  rdTorrentProgress,
  rdTranscode,
  tbAddLink,
  tbAddMagnetTracked,
  tbCheckCached,
  tbCloudRows,
  tbTorrentProgress,
  tbTranscodeStream,
  tbDownloadLinkForHash,
  type FileRow,
  type PlayResult,
} from './lib/debrid/providers';
import { loadAutoskipPref, saveAutoskipPref, loadDebridKey } from './lib/debrid/store';
import { AddonStore } from './lib/player/addons';
import {
  fetchEpisodesIndividually,
  fetchSeasonSegments,
  fetchShowEpisodes,
  saveContributeDraft,
  searchCatalog,
  searchCatalogDetailed,
  cachedPoster,
} from './lib/player/catalog';
import {
  COPY_B_ACTIONS,
  COPY_C_ACTIONS,
  COPY_C_LINK_WARNING,
  COPY_D_ACTIONS,
  COPY_E_ACTIONS,
  COPY_E_TITLE,
  copyBNoStreams,
  copyCUnplayable,
  copyDCaching,
  copyEExpanded,
  skipPromptText,
  skipToastText,
} from './lib/player/copy';
import { classifySegment, SeekEvidence } from './lib/player/confidence';
import { PlayerEngine, type EngineSegment, type LocalSegmentInput } from './lib/player/engine';
import {
  countEpisodeGroups,
  draftComplete,
  draftSummary,
  evaluateDraft,
  fmtTenths,
  groupEpisodesBySeason,
  listMarkDrafts,
  loadMarkDraft,
  markBuzz,
  newMarkDraftId,
  removeMarkDraft,
  setMarkHapticsEnabled,
  setMarkResume,
  takeMarkResumeDraft,
  upsertMarkDraft,
  type MarkDraft,
  type SeasonEpisodeGroup,
  type SegmentSpan,
  type StoredMarkDraft,
} from './lib/player/marking';
import MarkDock, { SeriesApplyDock, type MarkFeedback } from './components/MarkDock';
import { BingeMachine } from './lib/player/binge';
import { identifyFile } from './lib/player/identify';
import {
  candidatesFromCloudRows,
  durationInBand,
  firstAutoPick,
  ladderStep,
  resolveWithTimeout,
  RESOLVE_TIMEOUT_MS,
  type LadderState,
} from './lib/player/pipeline';
import { beforeDeadline, startStream } from './lib/player/conversion-attempt';
import { watchDirect } from './lib/player/direct';
import { probeUrl } from './lib/player/probe';
import {
  attemptDeadlineAt,
  bufferedEndAt,
  canEnterWholeFile,
  nothingPlayableMessage,
  poolShouldStop,
  sourceLabel,
} from './lib/player/convert-policy';
import {
  defaultVideoRank,
  needsIOSAudioConversion,
  rankCandidates,
  type FailureKind,
  type RankedCandidate,
} from './lib/player/ranker';
import {
  webKV,
  folderKeyOf,
  loadContinueWatching,
  loadFailureMemory,
  loadFolderMemory,
  loadFpsConfirmed,
  loadPlayerSettings,
  loadProbeBadges,
  loadReleaseMemory,
  recordContinueWatching,
  recordFailure,
  clearFailure,
  recordFolderMemory,
  recordFpsConfirmed,
  recordProbeBadge,
  recordReleaseMemory,
  releaseFingerprintKey,
  savePlayerSettings,
  type ContinueEntry,
  type ProbeBadge,
} from './lib/player/state';
import {
  candidateKey,
  fingerprintOf,
  type SeasonSegmentSet,
  type ShowResult,
  type StreamCandidate,
} from './lib/player/types';
import { useDebridConnect, StatusLine, EMPTY_STATUS, type Status } from './components/connect';
import Home from './components/Home';
import ShowPage from './components/ShowPage';
import SettingsPanel from './components/SettingsPanel';
import { AddonModal, ChooserModal, ConnectModal, SourcePickerModal } from './components/Modals';
import type { CloudMatch, PlayTarget, PlayerApi } from './components/shared';
import { videoIdOf } from './components/shared';

type View = { kind: 'home' } | { kind: 'show'; imdbId: string } | { kind: 'settings' } | { kind: 'watch' };

interface PanelDState {
  service: string;
  torrentId: string | number;
  pct: number | null;
  speedBps: number | null;
  etaSec: number | null;
  startedAt: number;
  notify: boolean;
  fileRow: FileRow | null;
  target: PlayTarget;
}


/**
 * Custom player controls: the native <video> element still does
 * all playback, but its built-in scrubber cannot show where the
 * skips are, so the control bar is ours. Seek bar with buffered
 * and played fills, one colored span per segment, a hover tip
 * naming the segment under the pointer, play/pause, ten-second
 * jumps, volume, picture-in-picture and fullscreen. The bar
 * fades out while playing and returns on any pointer activity.
 */
/** Shorten a release filename for status and activity lines. */
function shortName(name: string): string {
  return name.length > 52 ? name.slice(0, 49) + '...' : name;
}

/** Plain-language reason per ladder failure kind, for the activity log. */
const FAILURE_REASON: Partial<Record<FailureKind, string>> = {
  container: 'the browser cannot open this format',
  'no-video': 'loaded, but no picture ever appeared',
  'no-audio': 'no audio the browser can play',
  'media-error': 'the player gave up on this file',
  'duration-band': 'wrong length, looks like a placeholder file',
  'resolve-timeout': 'the link took too long to arrive',
  'metadata-timeout': 'took too long to load',
  'first-frame': 'never showed a first frame',
  declined: 'skipped',
  unknown: 'did not play',
};

function PlayerControls(props: {
  videoRef: { current: HTMLVideoElement | null };
  wrapRef: { current: HTMLDivElement | null };
  segments: { label: string; start: number; end: number; cls?: string }[];
  /** True while a streaming conversion is still appending: the
   * element's duration is only the converted-so-far length, so
   * the time readout shows elapsed plus a converting indicator
   * instead of presenting that partial length as the total. */
  converting?: boolean;
  /** Live Mark (arm132): render the Mark button in the row. */
  markAvailable?: boolean;
  onMark?: () => void;
  /** Marking mode is open: the controls never auto-hide. */
  pinned?: boolean;
  /** The in-progress draft region for the seek bar; a null end
   * means the region is still growing with the playhead. */
  draftSeg?: { label: string; start: number; end: number | null } | null;
  /** The episode's other saved drafts (Phase 2), drawn quieter
   * than the active one so every draft is visible on the bar. */
  otherDraftSegs?: { label: string; start: number; end: number | null }[];
}) {
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(0);
  const [buf, setBuf] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [vol, setVol] = useState(1);
  const [visible, setVisible] = useState(true);
  const [hover, setHover] = useState<{ ratio: number; label: string | null } | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const v = props.videoRef.current;
    if (!v) return;
    const sync = () => {
      const time = v.currentTime || 0;
      setT(time);
      setDur(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0);
      setPlaying(!v.paused && !v.ended);
      setMuted(v.muted);
      setVol(v.volume);
      setBuf(bufferedEndAt(v.buffered, time));
    };
    const events = ['emptied', 'loadedmetadata', 'durationchange', 'timeupdate', 'progress', 'volumechange', 'play', 'pause', 'ended'];
    events.forEach(event => v.addEventListener(event, sync));
    sync();
    return () => {
      events.forEach(event => v.removeEventListener(event, sync));
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, [props.videoRef]);

  const poke = () => {
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (props.pinned) return;
    hideTimer.current = setTimeout(() => setVisible(false), 2600);
  };
  useEffect(() => {
    poke();
  }, [playing]);

  const ratioAt = (clientX: number): number => {
    const el = barRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };
  const segAt = (sec: number): string | null => {
    const hit = props.segments.find((sg) => sec >= sg.start && sec <= sg.end);
    return hit ? hit.label : null;
  };
  const toggle = () => {
    const v = props.videoRef.current;
    if (!v) return;
    if (v.paused) void v.play()?.catch(() => {});
    else v.pause();
    poke();
  };
  const jump = (delta: number) => {
    const v = props.videoRef.current;
    if (v) v.currentTime = Math.min(dur || 0, Math.max(0, v.currentTime + delta));
    poke();
  };
  const fullscreen = () => {
    const wrap = props.wrapRef.current as unknown as {
      requestFullscreen?: () => void;
    } | null;
    const v = props.videoRef.current as unknown as {
      webkitEnterFullscreen?: () => void;
    } | null;
    if (wrap && wrap.requestFullscreen) wrap.requestFullscreen();
    else if (v && v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  };
  const pip = () => {
    const v = props.videoRef.current as unknown as {
      requestPictureInPicture?: () => void;
    } | null;
    if (v && v.requestPictureInPicture) void v.requestPictureInPicture();
    poke();
  };

  return (
    <div
      className={'playerControls' + (visible || !playing || props.pinned ? ' show' : '')}
      onMouseMove={poke}
      onTouchStart={poke}
    >
      <div
        className="pcBar"
        ref={barRef}
        role="slider"
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={dur}
        aria-valuenow={Math.min(t, dur)}
        aria-valuetext={fmtTime(t) + (props.converting ? ' elapsed' : ' of ' + fmtTime(dur))}
        tabIndex={dur ? 0 : -1}
        onKeyDown={(e) => {
          if (!dur) return;
          const delta = { ArrowLeft: -10, ArrowDown: -10, ArrowRight: 10, ArrowUp: 10, Home: -dur, End: dur }[e.key];
          if (delta === undefined) return;
          e.preventDefault();
          jump(delta);
        }}
        onClick={(e) => {
          const v = props.videoRef.current;
          if (v && dur) v.currentTime = ratioAt(e.clientX) * dur;
          poke();
        }}
        onMouseMove={(e) => {
          const ratio = ratioAt(e.clientX);
          setHover({ ratio, label: dur ? segAt(ratio * dur) : null });
        }}
        onMouseLeave={() => setHover(null)}
      >
        <div className="pcBuffered" style={{ width: (dur ? Math.min(100, (buf / dur) * 100) : 0) + '%' }} />
        <div className="pcPlayed" style={{ width: (dur ? (t / dur) * 100 : 0) + '%' }} />
        {dur > 0 &&
          props.segments.filter(sg => sg.start < dur).map((sg, i) => (
            <div
              key={i}
              className={'segTlSeg ' + sg.label.toLowerCase() + (sg.cls ? ' ' + sg.cls : '')}
              style={{
                left: (sg.start / dur) * 100 + '%',
                width: Math.min(dur - sg.start, Math.max(0.007 * dur, sg.end - sg.start)) / dur * 100 + '%',
              }}
            />
          ))}
        {dur > 0 &&
          (props.otherDraftSegs ?? []).map((d, i) => (
            <div
              key={'od' + i}
              className={'segTlSeg draft other ' + d.label.toLowerCase()}
              style={{
                left: (d.start / dur) * 100 + '%',
                width:
                  (Math.min(dur, Math.max(d.start, d.end ?? d.start)) - d.start) / dur * 100 +
                  '%',
              }}
            />
          ))}
        {dur > 0 && props.draftSeg && (
          <div
            className={'segTlSeg draft ' + props.draftSeg.label.toLowerCase()}
            style={{
              left: (props.draftSeg.start / dur) * 100 + '%',
              width:
                (Math.min(dur, Math.max(props.draftSeg.start, props.draftSeg.end ?? t)) - props.draftSeg.start) /
                  dur *
                  100 +
                '%',
            }}
          />
        )}
        <div className="pcHead" style={{ left: (dur ? (t / dur) * 100 : 0) + '%' }} />
        {hover && dur > 0 && (
          <div className="pcTip" style={{ left: hover.ratio * 100 + '%' }}>
            {fmtTime(hover.ratio * dur)}
            {hover.label ? ' · ' + hover.label : ''}
          </div>
        )}
      </div>
      <div className="pcRow">
        <button type="button" className="pcBtn" onClick={toggle} title={playing ? 'Pause' : 'Play'}>
          {playing ? (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2" width="4" height="12" rx="1" fill="currentColor" /><rect x="9.5" y="2" width="4" height="12" rx="1" fill="currentColor" /></svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.2v11.6c0 .8.9 1.3 1.6.9l8.4-5.8c.6-.4.6-1.3 0-1.7L5.6 1.3C4.9.9 4 1.4 4 2.2z" fill="currentColor" /></svg>
          )}
        </button>
        <button type="button" className="pcBtn pcJump" onClick={() => jump(-10)} title="Back 10 seconds">-10s</button>
        <button type="button" className="pcBtn pcJump" onClick={() => jump(10)} title="Forward 10 seconds">+10s</button>
        <span className="pcTime">
          {props.converting ? fmtTime(t) + ' · converting' : fmtTime(t) + ' / ' + (dur ? fmtTime(dur) : '0:00')}
        </span>
        <span className="pcSpacer" />
        <button
          type="button"
          className="pcBtn"
          title={muted || vol === 0 ? 'Unmute' : 'Mute'}
          onClick={() => {
            const v = props.videoRef.current;
            if (v) v.muted = !v.muted;
            poke();
          }}
        >
          {muted || vol === 0 ? (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6v4h2.5L9 13.5v-11L4.5 6H2z" fill="currentColor" /><path d="M10.8 6.2l4 3.6M14.8 6.2l-4 3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6v4h2.5L9 13.5v-11L4.5 6H2z" fill="currentColor" /><path d="M11 5.5c1.2 1.4 1.2 3.6 0 5M12.8 4c2 2.3 2 5.7 0 8" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" /></svg>
          )}
        </button>
        <input
          aria-label="Volume"
          className="pcVol"
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={muted ? 0 : vol}
          onInput={(e) => {
            const v = props.videoRef.current;
            const val = parseFloat((e.target as HTMLInputElement).value);
            if (v) {
              v.volume = val;
              v.muted = val === 0;
            }
          }}
        />
        {props.markAvailable && (
          <button
            type="button"
            className="pcBtn pcMarkBtn"
            title="Mark a skip timing"
            onClick={() => {
              props.onMark?.();
              poke();
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 14.5v-12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /><path d="M4 2.6c2-1.3 4 1 6.2 0v4.2c-2.2 1-4.2-1.3-6.2 0z" fill="currentColor" /></svg>
            <span className="pcMarkText">Mark</span>
          </button>
        )}
        <button type="button" className="pcBtn pcJump" onClick={pip} title="Picture in picture">PiP</button>
        <button type="button" className="pcBtn" onClick={fullscreen} title="Fullscreen">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </div>
    </div>
  );
}

export default function App() {
  const kv = useMemo(() => webKV, []);
  const addonStoreRef = useRef<AddonStore | null>(null);
  if (!addonStoreRef.current) addonStoreRef.current = new AddonStore(kv);
  const addonStore = addonStoreRef.current;

  const [view, setView] = useState<View>({ kind: 'home' });
  // Every view switch starts at the top. Without this, opening
  // the player from partway down a long show page left the
  // browser clamped to the bottom of the much shorter watch
  // view (the reported "pressed play and the page snapped to
  // the bottom"), with the player itself scrolled out of sight.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [view]);
  const [addonsVersion, setAddonsVersion] = useState(0);
  const [autoSkip, setAutoSkip] = useState(true);
  const [allow4k, setAllow4k] = useState(false);
  const [haptics, setHaptics] = useState(true);
  const [cwEntries, setCwEntries] = useState<ContinueEntry[]>([]);
  const [cloudMatches, setCloudMatches] = useState<CloudMatch[]>([]);
  const [unsortedRows, setUnsortedRows] = useState<FileRow[]>([]);
  const [cloudKnown, setCloudKnown] = useState(false);
  const [probeBadges, setProbeBadges] = useState<Record<string, ProbeBadge>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ShowResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchPartial, setSearchPartial] = useState(false);

  const [watchTarget, setWatchTarget] = useState<PlayTarget | null>(null);
  const [nowPlaying, setNowPlaying] = useState('');
  const [watchStatus, setWatchStatus] = useState<Status>(EMPTY_STATUS);
  const [uiSegments, setUiSegments] = useState<EngineSegment[]>([]);
  // Live Mark (arm132): in-player segment submission. The dock
  // (components/MarkDock) renders the capture bar and the adjust
  // sheet; this state is the draft it works on, the session probe
  // result, and the submit round trip. Drafts persist per episode
  // in the marking module's store.
  const [mark, setMark] = useState<{ phase: 'capture' | 'adjust'; draft: MarkDraft } | null>(null);
  const [markSession, setMarkSession] = useState<{ status: 'unknown' | 'authed' | 'guest' }>({
    status: 'unknown',
  });
  const [markSending, setMarkSending] = useState(false);
  const [markFeedback, setMarkFeedback] = useState<MarkFeedback | null>(null);
  const [markToast, setMarkToast] = useState<{
    text: string;
    actionLabel?: string;
    action?: () => void;
    key: number;
  } | null>(null);
  const [previewToast, setPreviewToast] = useState<{
    seg: EngineSegment;
    from: number;
    off: boolean;
  } | null>(null);
  const [previewFired, setPreviewFired] = useState(0);
  const [restoredDraft, setRestoredDraft] = useState<StoredMarkDraft | null>(null);
  // Phase 2 (arm137): every stored draft for the current episode
  // (the dock's draft list), this session's absence reports for
  // the skip list, and the absence submit round trip.
  const [markDrafts, setMarkDrafts] = useState<StoredMarkDraft[]>([]);
  const [absenceSending, setAbsenceSending] = useState(false);
  const [myAbsences, setMyAbsences] = useState<{ label: string }[]>([]);
  // Phase 3 (arm138): series apply. The confirm sheet's state:
  // the just-submitted timing it would fan out, the episode list
  // it names (loaded when the sheet opens, so the send stays
  // behind the list), and the round trip's honest outcome.
  const [seriesApply, setSeriesApply] = useState<{
    seg: { label: string; start: number; end: number };
    refDuration: number | null;
    status: 'loading' | 'ready' | 'error';
    groups: SeasonEpisodeGroup[];
    total: number;
    sending: boolean;
    note: string | null;
  } | null>(null);
  // The Contribute page's hand-off (arm137): /play.html?show=tt…&s=&e=
  // opens the player's show page on that season, episode lit.
  const [deepFocus, setDeepFocus] = useState<{ season: number | null; episode: number | null } | null>(
    null,
  );
  const [segsLoadedVid, setSegsLoadedVid] = useState('');
  const [inviteGoneVid, setInviteGoneVid] = useState('');

  // Episode change: marking closes, this session's submissions
  // for the old episode go with it, and the new episode's saved
  // draft (if any) surfaces as the restore line.
  useEffect(() => {
    setMark(null);
    setMarkFeedback(null);
    setMarkSending(false);
    setAbsenceSending(false);
    setSeriesApply(null);
    setMyAbsences([]);
    setPreviewToast(null);
    mineRef.current = [];
    engineRef.current?.setLocalSegments([]);
    if (watchTarget) {
      const drafts = listMarkDrafts(localStorage, videoIdOf(watchTarget));
      setMarkDrafts(drafts);
      setRestoredDraft(drafts[drafts.length - 1] ?? null);
    } else {
      setMarkDrafts([]);
      setRestoredDraft(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchTarget]);

  // The session probe: once per watch-view entry (arm132 spec
  // 5.1). A failed probe reads as a guest.
  const sessionProbedRef = useRef(false);
  useEffect(() => {
    if (view.kind !== 'watch' || sessionProbedRef.current) return;
    sessionProbedRef.current = true;
    void fetchSession().then((s) =>
      setMarkSession({ status: s.authenticated ? 'authed' : 'guest' }),
    );
  }, [view]);

  // Back from the guest sign-in round trip: reopen the sheet in
  // the adjust state with the exact draft the guest was editing
  // untouched (Phase 2: the marker names the draft; the episode's
  // other drafts stay in the list).
  useEffect(() => {
    if (markSession.status !== 'authed' || !watchTarget || mark) return;
    const vid = videoIdOf(watchTarget);
    const resume = takeMarkResumeDraft(localStorage, vid);
    if (resume.took) {
      const drafts = listMarkDrafts(localStorage, vid);
      const d =
        drafts.find((x) => x.id === resume.draftId) ?? drafts[drafts.length - 1] ?? null;
      if (d) {
        setMarkDrafts(drafts);
        setRestoredDraft(null);
        setMark({ phase: draftComplete(d) ? 'adjust' : 'capture', draft: d });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markSession, watchTarget]);

  // The Contribute page's "Mark it in the player" hand-off: a
  // ?show=tt… link (with optional s/e) opens that show's page in
  // the player, on the season, with the episode lit. Read once
  // on mount; the params are then stripped so a later in-app
  // navigation never replays the jump.
  const deepLinkHandledRef = useRef(false);
  useEffect(() => {
    if (deepLinkHandledRef.current) return;
    deepLinkHandledRef.current = true;
    try {
      const params = new URLSearchParams(window.location.search);
      const show = params.get('show');
      if (show && /^tt\d{7,10}$/.test(show)) {
        const s = Number(params.get('s'));
        const e = Number(params.get('e'));
        setDeepFocus({
          season: Number.isInteger(s) && s >= 0 && s <= 999 ? s : null,
          episode: Number.isInteger(e) && e >= 1 && e <= 9999 ? e : null,
        });
        setView({ kind: 'show', imdbId: show });
        params.delete('show');
        params.delete('s');
        params.delete('e');
        const qs = params.toString();
        window.history.replaceState(
          null,
          '',
          window.location.pathname + (qs ? '?' + qs : '') + window.location.hash,
        );
      }
    } catch {
      /* a malformed URL must never break the player */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [undoToast, setUndoToast] = useState<{ seg: EngineSegment } | null>(null);
  const [promptSeg, setPromptSeg] = useState<{ seg: EngineSegment; target: number } | null>(null);
  const [eToast, setEToast] = useState<{ seg: EngineSegment; fileSec: number; refSec: number } | null>(null);
  const [panelB, setPanelB] = useState<{ text: string } | null>(null);
  const [panelC, setPanelC] = useState<{ count: number; ranked: RankedCandidate[]; kinds: string[]; tbPlan?: boolean; convertNote?: string; needsAuth?: 'addon' | 'connected' } | null>(null);
  const [convertUi, setConvertUi] = useState<{ label: string; fraction: number } | null>(null);
  // Streaming conversion lifecycle for the current play:
  // 'converting' while fragments are still appending (the
  // element's duration is only the converted-so-far length),
  // 'done' once the engine reports completion and the duration
  // is the real total. Drives the controls' time readout and
  // the binge note's render gate.
  const [streamState, setStreamState] = useState<'none' | 'converting' | 'done'>('none');
  // The overlay's composed status line: short source label,
  // current stage, elapsed seconds. Set by the attempt
  // machinery at each stage change; the overlay no longer
  // parrots the raw last activity line (full filenames, mid-word
  // truncations and all).
  const [overlayLine, setOverlayLine] = useState<{ label: string; stage: string } | null>(null);
  const [, setOverlayTick] = useState(0);
  // Whether the current play has actually started (the video
  // 'playing' event). Until it has, the overlay state layer on
  // the video surface narrates what the player is doing, per
  // the approved redesign: state lives on the player, not in
  // panels under it.
  const [finding, setFinding] = useState(false);
  const [videoStarted, setVideoStarted] = useState(false);
  const doorAuthRef = useRef<'addon' | 'connected' | null>(null);
  const [panelD, setPanelD] = useState<PanelDState | null>(null);
  const [bingeNote, setBingeNote] = useState('');
  const [hasNext, setHasNext] = useState(false);
  const [nextReady, setNextReady] = useState(false);

  const [connectOpen, setConnectOpen] = useState(false);
  const [addonOpen, setAddonOpen] = useState(false);
  // Set when a Play click could not start because no source is
  // available yet. The watch view renders the source-picker panel
  // from it, so cancelling the connect dialog never strands the
  // episode: the same three options stay on screen.
  const [blockedPlay, setBlockedPlay] = useState<PlayTarget | null>(null);
  const [needsTap, setNeedsTap] = useState(false);
  // Plain-language log of everything the player tries, shown
  // under the video ("What the player is doing"). When playback
  // fails, this is the difference between a dead end and a story
  // the user can act on or send us.
  const [activity, setActivity] = useState<string[]>([]);
  // The activity log is open while a play is loading (that is
  // when it matters) and closes itself once playback starts;
  // the user can reopen it any time.
  const [activityOpen, setActivityOpen] = useState(true);
  const activityListRef = useRef<HTMLOListElement | null>(null);
  useEffect(() => {
    const el = activityListRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activity]);
  const logActivity = (text: string) => {
    // Self-heal the play clock: a play that enters through a
    // path without a reset block still gets elapsed times.
    if (!playStartedAtRef.current) playStartedAtRef.current = Date.now();
    const t0 = playStartedAtRef.current;
    const line = t0 ? Math.max(0, Math.round((Date.now() - t0) / 1000)) + 's · ' + text : text;
    setActivity((prev) => [...prev.slice(-29), line]);
  };
  // The overlay state layer shows while a play is being
  // prepared: the video surface itself says what is happening
  // (the approved redesign), so the status line and the
  // conversion card under the video stand down while it is up.
  const overlayActive =
    !videoStarted &&
    !needsTap &&
    !panelC &&
    watchStatus.kind !== 'err' &&
    !blockedPlay &&
    !!watchTarget &&
    (finding || !!overlayLine || !!convertUi);
  // Tick once a second while the overlay is up so its elapsed
  // seconds stay honest even when no new activity line lands.
  useEffect(() => {
    if (!overlayActive) return;
    const id = setInterval(() => setOverlayTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [overlayActive]);
  const [chooser, setChooser] = useState<{
    filename: string;
    choices: ShowResult[];
    runtimeDemoted: boolean;
    onPick: (s: ShowResult) => void;
  } | null>(null);
  const [picker, setPicker] = useState<{ target: PlayTarget; loading: boolean; ranked: RankedCandidate[] } | null>(null);
  const [pickerFailures, setPickerFailures] = useState<Map<string, string>>(new Map());

  const connect = useDebridConnect();

  /* ---------------- playback machinery refs ---------------- */
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerWrapRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<PlayerEngine | null>(null);
  if (!engineRef.current) engineRef.current = new PlayerEngine();
  const bingeRef = useRef<BingeMachine | null>(null);
  const seekEvidenceRef = useRef(new SeekEvidence());
  const playSeqRef = useRef(0);
  const currentTargetRef = useRef<PlayTarget | null>(null);
  const currentCandidateRef = useRef<StreamCandidate | null>(null);
  const currentRankedRef = useRef<RankedCandidate[]>([]);
  const ladderRef = useRef<LadderState>({ failedKeys: new Set(), failures: [] });
  const seasonSegsRef = useRef<{ key: string; set: SeasonSegmentSet } | null>(null);
  const probeChaptersRef = useRef<{ start: number }[] | null>(null);
  const episodeReads = useRef(new Map<string, Promise<SeasonSegmentSet>>());
  // Stream lists per episode, cached briefly: reopening the
  // picker or replaying an episode inside the window skips the
  // addon round trip entirely.
  const cloudScanRef = useRef(0);
  const streamsCacheRef = useRef(new Map<string, { at: number; candidates: StreamCandidate[] }>());
  // Episodes we have already started a next-episode warm-up
  // from, so it fires once per episode, not per resume.
  const warmedFromRef = useRef(new Set<string>());
  const searchCacheRef = useRef(new Map<string, Promise<ShowResult[]>>());
  const pendingPlayRef = useRef<{ target: PlayTarget; opts?: { seekTo?: number } } | null>(null);
  const pendingCandidateRef = useRef<{ target: PlayTarget; entry: RankedCandidate; ranked: RankedCandidate[] } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Live Mark mirrors: the current marking state for the
  // once-mounted media listeners, this session's submissions for
  // engine injection, and the feature's toast timers.
  const markRef = useRef<{ phase: 'capture' | 'adjust'; draft: MarkDraft } | null>(null);
  const mineRef = useRef<LocalSegmentInput[]>([]);
  const markToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptSegRef = useRef<EngineSegment | null>(null);
  const cwLastRef = useRef(0);
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eShownRef = useRef(new Set<string>());
  const transcodeTriedRef = useRef(false);
  const tbTranscodeTriedRef = useRef(false);
  const tbPlanRef = useRef(false);
  const convertTriedRef = useRef(false);
  const convertFailRef = useRef<'read' | 'large' | 'stalled' | null>(null);
  const convertProgressRef = useRef(0);
  const streamHandleRef = useRef<{ detach(): void } | null>(null);
  // True while a streaming conversion owns the video element:
  // its duration is only the part converted so far, so the
  // metadata verdict and the usual segment setup must not run
  // against it (the conversion path sets segments up itself).
  const streamingRef = useRef(false);
  const streamCompleteRef = useRef(false);
  const pictureRef = useRef(false);
  // Long-lived media and binge listeners need the current account and view.
  const handlers = { view, switchToNext, failAndAdvance, onPicture, gatherCandidates, rankFor, resolveCandidate, provider: connect.provider, markingOpen: !!mark, markingLabel: mark ? mark.draft.label : null, showMarkToast, skipByKey, openMark };
  const latest = useRef(handlers);
  latest.current = handlers;
  markRef.current = mark;
  // True once any streaming conversion for the current target
  // has produced playable media (its first frame fired). From
  // that moment the target is served: whole-file conversion is
  // inadmissible, the pool stops, and a late stream error is
  // only logged, never an excuse to advance the ladder against
  // a picture that is already playing.
  const streamPlayableRef = useRef(false);
  // TorBox door resolutions kicked off ahead of their candidate's
  // turn (see the conversion pool), keyed by candidate. The
  // promise carries the minted link plus the notes the attempt
  // would have logged; side effects (door-auth notes, activity
  // lines) are applied only when the candidate is actually
  // attempted, so a prefetch by itself is invisible.
  const doorPrefetchRef = useRef(
    new Map<
      string,
      Promise<{
        apiUrl: string | null;
        notes: string[];
        authKind: 'addon' | 'connected' | null;
        attempted: boolean;
      }>
    >(),
  );
  const convertAttemptsRef = useRef(0);
  const convertAttemptedRef = useRef<Set<string>>(new Set());
  // When the current play started, for the activity log's
  // elapsed-second prefixes: the log should show where the
  // time went, not just what happened.
  const playStartedAtRef = useRef(0);
  const convertSweepRef = useRef(false);
  const hlsRef = useRef<Hls | null>(null);
  const tbTargetRef = useRef<{ key: string; infoHash: string; filename?: string } | null>(null);
  const panelDRef = useRef<PanelDState | null>(null);
  panelDRef.current = panelD;
  const cloudMatchesRef = useRef<CloudMatch[]>([]);
  cloudMatchesRef.current = cloudMatches;
  const failuresRef = useRef<Map<string, string>>(new Map());
  const videoRankRef = useRef<Promise<(codec: string | null) => number> | null>(null);
  const lastResolveRef = useRef<{
    rdFileId?: string;
    rdStreamable?: boolean;
    tbItemId?: number;
    tbFileId?: number;
  }>({});
  const streamNameRef = useRef('');
  const directRef = useRef<(() => void) | null>(null);
  const expectedRef = useRef<number | null>(null);
  const advancingRef = useRef<number | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const segmentsLoadedForRef = useRef('');
  const nextTargetRef = useRef<PlayTarget | null>(null);
  const lastTimeRef = useRef<number | null>(null);
  const reclassifiedRef = useRef(new Set<string>());

  /* ---------------- init ---------------- */
  useEffect(() => {
    (async () => {
      const [on, settings, badges, failures] = await Promise.all([
        loadAutoskipPref(),
        loadPlayerSettings(kv),
        loadProbeBadges(kv),
        loadFailureMemory(kv),
      ]);
      setAutoSkip(on);
      engineRef.current!.autoSkip = on;
      setAllow4k(settings.allow4k);
      setHaptics(settings.haptics);
      setMarkHapticsEnabled(settings.haptics);
      setProbeBadges(badges);
      failuresRef.current = failures;
      setPickerFailures(failures);
      await addonStore.load();
      setAddonsVersion((v) => v + 1);
      setCwEntries(await loadContinueWatching(kv));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Row closures and cached candidates belong to one account.
    cloudScanRef.current++;
    cloudMatchesRef.current = [];
    setCloudMatches([]);
    setUnsortedRows([]);
    setCloudKnown(false);
    invalidateSources();
    if (!connect.key) return;
    const candidate = pendingCandidateRef.current;
    void scanCloudAndResume();
    if (candidate) {
      pendingCandidateRef.current = null;
      setConnectOpen(false);
      void startCandidate(candidate.target, candidate.entry, candidate.ranked);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connect.key, connect.provider]);

  // The watch subtree stays mounted (display:none) outside the
  // watch view so playback state survives a trip to Settings, but
  // that also means navigating away with the top bar or a search
  // result used to leave the video playing invisibly in the
  // background, advancing Continue Watching on its own. Leaving
  // the watch view always pauses; resuming is one tap on return.
  useEffect(() => {
    if (view.kind !== 'watch') videoRef.current?.pause();
  }, [view.kind]);

  /* ---------------- search ---------------- */
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setSearchFailed(false);
      setSearchPartial(false);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void searchCatalogDetailed(q).then((outcome) => {
        if (live) {
          setResults(outcome.results);
          setSearchFailed(outcome.failed);
          setSearchPartial(outcome.partial);
          setSearchOpen(true);
        }
      });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  function cachedSearch(title: string): Promise<ShowResult[]> {
    const key = title.toLowerCase();
    let p = searchCacheRef.current.get(key);
    if (!p) {
      p = searchCatalog(title);
      searchCacheRef.current.set(key, p);
    }
    return p;
  }

  /* ---------------- cloud scan and matching ---------------- */
  function invalidateSources() {
    streamsCacheRef.current = new Map();
    bingeRef.current?.episodeChanged();
    setPicker(null);
  }

  async function scanCloudAndResume() {
    const pending = pendingPlayRef.current;
    const result = await scanCloud();
    if (result && pending && pendingPlayRef.current === pending) {
      setConnectOpen(false);
      void playEpisode(pending.target, pending.opts);
    }
  }

  async function scanCloud(): Promise<CloudMatch[] | null> {
    const scan = ++cloudScanRef.current;
    const key = connect.key;
    if (!key) {
      setCloudKnown(false);
      return [];
    }
    let rows: FileRow[] = [];
    try {
      rows = connect.provider === 'realdebrid' ? await rdCloudRows(key) : await tbCloudRows(key);
    } catch {
      if (scan !== cloudScanRef.current) return null;
      setCloudKnown(false);
      return cloudMatchesRef.current;
    }
    const matches: CloudMatch[] = [];
    const unsorted: FileRow[] = [];
    for (const row of rows) {
      if (scan !== cloudScanRef.current) return null;
      const parsed = parseFilename(row.title);
      if (parsed.season === null || parsed.episode === null || !parsed.title) {
        unsorted.push(row);
        continue;
      }
      const folderImdb = await loadFolderMemory(kv, folderKeyOf(row.title));
      const ident = await identifyFile({
        filename: row.title,
        search: cachedSearch,
        folderMemoryImdbId: folderImdb,
      });
      if (ident.status === 'matched' && ident.imdbId) {
        const showRes = (await cachedSearch(parsed.title)).find((s) => s.imdbId === ident.imdbId);
        matches.push({
          videoId: `${ident.imdbId}:${parsed.season}:${parsed.episode}`,
          imdbId: ident.imdbId,
          season: parsed.season,
          episode: parsed.episode,
          showTitle: showRes ? showRes.title : parsed.title,
          poster: showRes ? showRes.poster : null,
          row,
          filePath: row.title,
        });
      } else {
        unsorted.push(row);
      }
    }
    if (scan !== cloudScanRef.current) return null;
    streamsCacheRef.current = new Map();
    cloudMatchesRef.current = matches;
    setCloudMatches(matches);
    setUnsortedRows(unsorted);
    setCloudKnown(true);
    return matches;
  }

  /* ---------------- catalog helpers ---------------- */
  const episodesFor = fetchShowEpisodes;

  async function nextEpisodeOf(t: PlayTarget): Promise<PlayTarget | null> {
    const show = await episodesFor(t.imdbId);
    if (!show) return null;
    const idx = show.episodes.findIndex((e) => e.season === t.season && e.episode === t.episode);
    const next = idx >= 0 ? show.episodes[idx + 1] : undefined;
    if (!next) return null;
    return { imdbId: t.imdbId, season: next.season, episode: next.episode, showTitle: t.showTitle, poster: t.poster };
  }

  async function seasonSegmentsFor(t: PlayTarget): Promise<SeasonSegmentSet> {
    const key = t.imdbId + ':' + t.season;
    let set = await fetchSeasonSegments(t.imdbId, t.season);
    if (set.degraded) {
      const vid = videoIdOf(t);
      let single = episodeReads.current.get(vid);
      if (!single) {
        single = fetchEpisodesIndividually(t.imdbId, t.season, [t.episode])
          .finally(() => episodeReads.current.delete(vid));
        episodeReads.current.set(vid, single);
      }
      set = await single;
    }
    if (currentTargetRef.current === t) seasonSegsRef.current = { key, set };
    return set;
  }

  /* ---------------- ranking context ---------------- */
  function getVideoRank(): Promise<(codec: string | null) => number> {
    if (!videoRankRef.current) {
      videoRankRef.current = (async () => {
        const mc = (navigator as unknown as {
          mediaCapabilities?: {
            decodingInfo: (c: unknown) => Promise<{ supported: boolean; smooth: boolean }>;
          };
        }).mediaCapabilities;
        if (!mc) return defaultVideoRank;
        const test = async (contentType: string): Promise<boolean> => {
          try {
            const r = await resolveWithTimeout(mc.decodingInfo({
              type: 'file',
              video: { contentType, width: 1920, height: 1080, bitrate: 8000000, framerate: 30 },
            }));
            return r.supported && r.smooth;
          } catch {
            return false;
          }
        };
        const [hevc, av1] = await Promise.all([
          test('video/mp4; codecs="hvc1.1.6.L120.90"'),
          test('video/mp4; codecs="av01.0.08M.08"'),
        ]);
        return (codec: string | null): number => {
          if (codec === 'hevc') return hevc ? 1 : 3;
          if (codec === 'av1') return av1 ? 1 : 3;
          // Safari has no VP9 in a plain file pipeline; without
          // this the default rank would call VP9 native on iOS.
          if (codec === 'vp9' && isIOSPlatform()) return 3;
          return defaultVideoRank(codec);
        };
      })();
    }
    return videoRankRef.current;
  }

  // The ranking context (episode runtime, release memory,
  // codec ranks) is independent of the candidate fetch, so a
  // play can gather both at once instead of paying them
  // serially.
  async function rankPrep(target: PlayTarget) {
    const [show, memory, videoRank] = await Promise.all([
      episodesFor(target.imdbId), loadReleaseMemory(kv, target.imdbId, target.season), getVideoRank(),
    ]);
    const ep = show
      ? show.episodes.find((e) => e.season === target.season && e.episode === target.episode)
      : undefined;
    return { ep, memory, videoRank };
  }

  async function rankFor(
    target: PlayTarget,
    candidates: StreamCandidate[],
    prep?: Awaited<ReturnType<typeof rankPrep>>,
  ): Promise<RankedCandidate[]> {
    const { ep, memory, videoRank } = prep ?? (await rankPrep(target));
    const segs =
      seasonSegsRef.current && seasonSegsRef.current.key === target.imdbId + ':' + target.season
        ? seasonSegsRef.current.set.byEpisode.get(target.episode)
        : undefined;
    const conn = (navigator as unknown as { connection?: { downlink?: number } }).connection;
    const { ranked } = rankCandidates(candidates, {
      ref: { season: target.season, episode: target.episode, type: 'series' },
      allow4k,
      memory,
      videoRank,
      throughputMbps: conn && typeof conn.downlink === 'number' ? conn.downlink : null,
      runtimeSec: ep && ep.runtime ? ep.runtime : null,
      referenceDuration: segs ? segs.referenceDuration : null,
      failureMemory: failuresRef.current,
    });
    return ranked;
  }

  /* ---------------- candidate gathering (lazy probes only) ---------------- */
  async function gatherCandidates(target: PlayTarget): Promise<StreamCandidate[]> {
    const vid = videoIdOf(target);
    const cache = streamsCacheRef.current;
    const hit = cache.get(vid);
    if (hit && Date.now() - hit.at < 45_000) return hit.candidates;
    const out: StreamCandidate[] = [];
    const matches = cloudMatchesRef.current.filter((m) => m.videoId === vid);
    if (matches.length) {
      out.push(...candidatesFromCloudRows(matches.map((m) => m.row)));
    }
    if (addonStore.list().length) {
      const { candidates, anyRateLimited } = await addonStore.queryStreams('series', vid);
      out.push(...candidates);
      if (anyRateLimited) bingeRef.current?.noteRateLimited(300);
    }
    // TorBox cache probe for hash candidates (the check Real-Debrid no longer has).
    if (connect.provider === 'torbox' && connect.key) {
      const hashes = out.filter((c) => c.infoHash).map((c) => c.infoHash!);
      if (hashes.length) {
        try {
          const cached = await tbCheckCached(connect.key, hashes);
          for (const c of out) {
            if (c.infoHash && cached.has(c.infoHash)) c.cached = cached.get(c.infoHash) ?? null;
          }
        } catch {
          /* unknown stays unknown */
        }
      }
    }
    void recordProbeBadge(kv, vid, out.length > 0).then(async () => {
      setProbeBadges(await loadProbeBadges(kv));
    });
    if (out.length) cache.set(vid, { at: Date.now(), candidates: out });
    return out;
  }

  async function resolveHashCandidate(c: StreamCandidate): Promise<PlayResult> {
    if (!connect.key) throw new Error('connect-needed');
    const magnet = 'magnet:?xt=urn:btih:' + c.infoHash;
    const pick = (rows: FileRow[]): FileRow => {
      if (c.fileIdx != null && rows[c.fileIdx]) return rows[c.fileIdx];
      const byName = rows.find((r) => baseName(r.title) === baseName(c.filename));
      if (byName) return byName;
      const vids = rows.filter((r) => isVideo(r.title));
      if (vids.length) return vids[0];
      throw new Error('No video file came back for that stream.');
    };
    if (connect.provider === 'realdebrid') {
      const { rows } = await rdAddMagnetTracked(connect.key, magnet);
      return pick(rows).play(() => {});
    }
    const { rows } = await tbAddMagnetTracked(connect.key, magnet, () => {});
    return pick(rows).play(() => {});
  }

  /**
   * Next-episode warm-up: while an episode plays, quietly add
   * the next episode's best release to the viewer's debrid
   * account so a cold torrent is already downloaded (or well
   * into it) by the time they get there. Best effort and
   * silent: it never blocks, never errors to the viewer, and
   * fires once per episode. Adding is the same account action
   * as pressing play on that file later; the add call returning
   * is enough, TorBox keeps downloading server-side either way.
   */
  async function warmNextEpisode(fromTarget: PlayTarget): Promise<void> {
    try {
      if (!connect.key) return;
      const fromId = videoIdOf(fromTarget);
      if (warmedFromRef.current.has(fromId)) return;
      warmedFromRef.current.add(fromId);
      const next = await nextEpisodeOf(fromTarget);
      if (!next) return;
      if (!currentTargetRef.current || videoIdOf(currentTargetRef.current) !== fromId) return;
      const candidates = await gatherCandidates(next);
      if (!candidates.length) return;
      const ranked = await rankFor(next, candidates);
      const pick = firstAutoPick(ranked);
      if (!pick || currentTargetRef.current !== fromTarget) return;
      const c = pick.candidate;
      if (!c.infoHash || c.cached === true) return;
      logActivity('Warming up the next episode in the background (' + c.filename + ')');
      const magnet = 'magnet:?xt=urn:btih:' + c.infoHash;
      if (connect.provider === 'realdebrid') {
        await rdAddMagnetTracked(connect.key, magnet);
      } else {
        await tbAddMagnetTracked(connect.key, magnet, () => {});
      }
    } catch {
      /* warm-up is best effort */
    }
  }

  async function resolveCandidate(c: StreamCandidate): Promise<PlayResult> {
    if (c.url) return { url: c.url, name: c.filename };
    if (c.resolve) return resolveWithTimeout(c.resolve());
    if (c.infoHash) return resolveWithTimeout(resolveHashCandidate(c));
    throw new Error('That source cannot be played here.');
  }

  /* ---------------- the ladder ---------------- */
  function stopDirect() {
    setNowPlaying('');
    setVideoStarted(false);
    streamNameRef.current = '';
    pictureRef.current = false;
    directRef.current?.();
    directRef.current = null;
    destroyHls();
    const v = videoRef.current;
    if (v?.hasAttribute('src')) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
  }

  function destroyHls() {
    if (hlsRef.current) {
      const hls = hlsRef.current;
      hlsRef.current = null;
      try {
        hls.destroy();
      } catch {
        /* already detached */
      }
    }
  }

  /**
   * Attach a URL to the video element, routing HLS through
   * hls.js where the browser has no native HLS (Chrome, Firefox).
   * Safari and iOS play playlists natively and never see hls.js.
   */
  function attachSource(url: string, name: string) {
    const v = videoRef.current;
    if (!v) return;
    streamingRef.current = false;
    setStreamState('none');
    if (streamHandleRef.current) {
      streamHandleRef.current.detach();
      streamHandleRef.current = null;
    }
    stopDirect();
    const seq = playSeqRef.current;
    advancingRef.current = null;
    setNeedsTap(false);
    const failed = (kind: FailureKind) => {
      if (seq !== playSeqRef.current || !directRef.current) return;
      if (currentCandidateRef.current && currentTargetRef.current) {
        void failAndAdvance(kind);
      } else {
        stopDirect();
        playSeqRef.current++;
        setNeedsTap(false);
        const msg = shortName(name) + ': ' + FAILURE_REASON[kind] + '. Choose another file.';
        logActivity(msg);
        setWatchStatus({ kind: 'err', msg });
      }
    };
    const cancel = watchDirect(v, failed, () => onPicture(name));
    directRef.current = () => {
      cancel();
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
    };
    const isHls = /\.m3u8($|[?#])/i.test(url);
    if (isHls && !v.canPlayType('application/vnd.apple.mpegurl') && Hls.isSupported()) {
      const hls = new Hls();
      hlsRef.current = hls;
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal && hlsRef.current === hls) failed('media-error');
      });
      hls.loadSource(url);
      hls.attachMedia(v);
    } else {
      v.src = url;
    }
    if (seq !== playSeqRef.current) return;
    void v.play()?.catch((err) => {
      if (seq !== playSeqRef.current || !directRef.current) return;
      if (err.name === 'NotAllowedError') setNeedsTap(true);
      else if (err.name !== 'AbortError') failed('media-error');
    });
  }

  function onPicture(name: string) {
    if (latest.current.view.kind !== 'watch') {
      videoRef.current?.pause();
      setNeedsTap(true);
      return;
    }
    const candidate = currentCandidateRef.current;
    if (candidate && !pictureRef.current) {
      const key = candidateKey(candidate);
      if (failuresRef.current.delete(key)) {
        setPickerFailures(new Map(failuresRef.current));
        void clearFailure(kv, key);
      }
    }
    pictureRef.current = true;
    pendingSeekRef.current = null;
    setNowPlaying(name ? 'Now playing: ' + name : '');
    setNeedsTap(false);
    setActivityOpen(false);
    setVideoStarted(true);
    if (currentTargetRef.current) void warmNextEpisode(currentTargetRef.current);
  }

  async function startCandidate(
    target: PlayTarget,
    entry: RankedCandidate,
    ranked: RankedCandidate[],
    seekTo?: number,
    preloaded?: Awaited<ReturnType<typeof resolveCandidate>>,
  ): Promise<void> {
    const v = videoRef.current;
    if (!v) {
      setWatchStatus({ kind: 'err', msg: 'The player is unavailable. Try opening this episode again.' });
      return;
    }
    stopDirect();
    const seq = ++playSeqRef.current;
    if (seekTo !== undefined) pendingSeekRef.current = seekTo;
    lastResolveRef.current = {};
    probeChaptersRef.current = null;
    segmentsLoadedForRef.current = '';
    engineRef.current!.setSegments([]);
    setUiSegments([]);
    setActivityOpen(true);
    const c = entry.candidate;
    currentCandidateRef.current = c;
    currentRankedRef.current = ranked;
    setWatchStatus({ msg: 'Loading ' + c.filename + ' ...' });
    logActivity('Trying ' + shortName(c.filename));
    setOverlayLine({ label: sourceLabel(c.filename), stage: 'getting the link' });
    // Parse the TorBox target BEFORE the iOS fast-fail below:
    // the failure rungs (transcode, conversion) read this ref,
    // and a fast-failed first candidate must not leave it unset.
    tbTargetRef.current = c.url ? parseTorrentioTorbox(c.url) : null;
    if (
      isIOSPlatform() &&
      c.meta.container &&
      ['mkv', 'avi', 'wmv'].includes(c.meta.container)
    ) {
      // iOS WebKit cannot load these containers at all; do
      // not even spend a resolve on them.
      await failAndAdvance('container');
      return;
    }
    if (
      isIOSPlatform() &&
      c.meta.audioCodec &&
      needsIOSAudioConversion(c.meta.audioCodec)
    ) {
      // iOS WebKit cannot decode this audio either; a direct
      // attempt would only burn the metadata and first-frame
      // timers before failing the same way. Go straight to
      // the rungs, which convert this same file.
      logActivity(
        shortName(c.filename) +
          ': its ' +
          c.meta.audioCodec.toUpperCase() +
          ' audio cannot play in this browser, going straight to conversion',
      );
      await failAndAdvance('no-audio');
      return;
    }
    let resolved: PlayResult;
    try {
      resolved = preloaded ?? await resolveCandidate(c);
    } catch (e) {
      if (seq !== playSeqRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === 'connect-needed') {
        pendingCandidateRef.current = { target, entry, ranked };
        setBlockedPlay(target);
        setConnectOpen(true);
        setWatchStatus({ msg: 'That stream needs a linked debrid account to resolve. Pick a source below.' });
        return;
      }
      await failAndAdvance(msg === 'resolve-timeout' ? 'resolve-timeout' : 'unknown');
      return;
    }
    if (seq !== playSeqRef.current) return;
    lastResolveRef.current = {
      rdFileId: resolved.rdFileId,
      rdStreamable: resolved.rdStreamable,
      tbItemId: resolved.tbItemId,
      tbFileId: resolved.tbFileId,
    };


    segmentsLoadedForRef.current = '';
    setOverlayLine({ label: sourceLabel(c.filename), stage: 'loading the file' });
    attachSource(resolved.url, resolved.name || c.filename);
    setBlockedPlay(null);
    setWatchStatus(EMPTY_STATUS);
    // The expected length is computed in the background too:
    // it needs catalog and segments calls, and making the
    // attach wait on them delayed "Now playing" by seconds on
    // mobile. When it lands, the verdict re-runs against the
    // element's real duration (the post-load verdict in the
    // loadedmetadata handler covers the sub-minute floor in
    // the meantime, which is what placeholders trip).
    void (async () => {
      let exp: number | null = null;
      try {
        const show = await episodesFor(target.imdbId);
        const ep = show
          ? show.episodes.find((e) => e.season === target.season && e.episode === target.episode)
          : undefined;
        exp = ep && ep.runtime ? ep.runtime : null;
        if (!exp) {
          const set = await seasonSegmentsFor(target);
          const epSegs = set.byEpisode.get(target.episode);
          if (epSegs && epSegs.referenceDuration) {
            exp = epSegs.referenceDuration;
          }
        }
      } catch {
        /* exp stays null; the floor still applies */
      }
      if (seq !== playSeqRef.current) return;
      expectedRef.current = exp;
      const vv = videoRef.current;
      if (vv && currentCandidateRef.current && isFinite(vv.duration) && vv.duration > 0) {
        if ((exp && !durationInBand(vv.duration, exp)) || (!exp && vv.duration < 60)) {
          void failAndAdvance('duration-band');
        }
      }
    })();
    // The header probe runs in the background now, never on
    // the critical path: it enriches chapters and codec info,
    // and if it reads a duration that is out of band before
    // the element has loaded, it fails the candidate early.
    // The post-load verdict covers everything else. (The old
    // serial probe-then-play order cost up to ~15 seconds per
    // candidate on mobile networks, which read as a player
    // that never loads.)
    void probeUrl(resolved.url).then((bytes) => {
      if (seq !== playSeqRef.current) return;
      probeChaptersRef.current = bytes.chapters;
      if (bytes.container && !c.meta.container) c.meta = { ...c.meta, container: bytes.container };
      if (bytes.videoCodec && !c.meta.videoCodec) c.meta = { ...c.meta, videoCodec: bytes.videoCodec };
      if (bytes.audioCodec && !bytes.mixedAudio) {
        c.meta = { ...c.meta, audioCodec: bytes.audioCodec };
        // A picture does not establish working audio on WebKit. A
        // confirmed unsupported track belongs on the conversion rung.
        if (isIOSPlatform() && needsIOSAudioConversion(bytes.audioCodec)) {
          void failAndAdvance('no-audio');
          return;
        }
      }
      const vv = videoRef.current;
      if (bytes.durationSec && vv && vv.readyState < 1) {
        const exp = expectedRef.current;
        if ((exp && !durationInBand(bytes.durationSec, exp)) || (!exp && bytes.durationSec < 60)) {
          void failAndAdvance('duration-band');
        }
      }
    });
  }

  async function failAndAdvance(kind: FailureKind): Promise<void> {
    if (advancingRef.current === playSeqRef.current) return;
    setNeedsTap(false);
    const seqAtStart = ++playSeqRef.current;
    const current = () => playSeqRef.current === seqAtStart;
    advancingRef.current = seqAtStart;
    try {
      const target = currentTargetRef.current;
      const cand = currentCandidateRef.current;
      if (!target || !cand) return;
      stopDirect();
      setActivityOpen(true);
      setOverlayLine({ label: sourceLabel(cand.filename), stage: 'checking other options' });
      const key = candidateKey(cand);
      await recordFailure(kv, key, kind);
      if (seqAtStart !== playSeqRef.current) return;
      failuresRef.current.set(key, kind);
      setPickerFailures(new Map(failuresRef.current));
      logActivity(shortName(cand.filename) + ': ' + (FAILURE_REASON[kind] ?? 'did not play'));

      // Real-Debrid transcode rung: a format failure on a streamable
      // RD file tries the provider's converted renditions before
      // the ladder moves on. Presented honestly, never promised.
      const formatKinds: FailureKind[] = ['container', 'no-video', 'no-audio', 'media-error'];

      // In-browser conversion helpers, shared by the conversion
      // rung (the candidate that just failed) and the exhaustion
      // sweep (other sources for the same episode). A conversion
      // pulls the file into the device and repackages it: video
      // copied untouched, only undecodable audio re-encoded,
      // nothing uploaded anywhere.
      const attemptConvert = async (u: string, source: StreamCandidate, door: string, filename = source.filename): Promise<boolean> => {
        if (!current()) return true;
        const label = shortName(filename);
        // Heartbeat: a conversion that goes quiet (a slow
        // source, a heavy file) must still say it is alive.
        // The overlay shows the last log line, so a periodic
        // line here is what the viewer actually watches; the
        // recording that prompted this fix sat through 30
        // silent seconds behind a spinner.
        const attemptStartedAt = Date.now();
        // One absolute deadline for the attempt, shared by
        // every wait inside it (size probe, engine start,
        // demuxer open, first append): the engine nests each
        // of those inside deadlineAt instead of stacking its
        // own serial timers, which is how a candidate whose
        // timers all read "12 to 15s" used to hold the player
        // for 30s and more.
        const deadlineAt = attemptDeadlineAt(attemptStartedAt);
        convertProgressRef.current = 0;
        const heartbeat = setInterval(() => {
          if (!current()) return;
          const secs = Math.round((Date.now() - attemptStartedAt) / 1000);
          const frac = convertProgressRef.current;
          logActivity(
            label +
              ': still converting (' +
              secs +
              's' +
              (frac > 0.01 && frac < 1 ? ', ' + Math.round(frac * 100) + '%' : '') +
              ')',
          );
        }, 8000);
        try {
          return await attemptConvertInner(u, source, filename, door, deadlineAt);
        } finally {
          clearInterval(heartbeat);
        }
      };
      const attemptConvertInner = async (
        u: string,
        source: StreamCandidate,
        filename: string,
        door: string,
        deadlineAt: number,
      ): Promise<boolean> => {
        const label = shortName(filename);
        const olabel = sourceLabel(filename);
        // Streaming conversion first, where the platform has
        // MediaSource: playback starts on the first converted
        // fragment instead of after the whole file. A typed
        // 'stream-unsupported' (or any other pre-start failure
        // that is not a read failure) falls through to the
        // whole file path below; read failures are shared by
        // both paths, so they end the attempt the same way
        // the whole file path would.
        const MS: any = (window as any).MediaSource || (window as any).ManagedMediaSource;
        const vEl = videoRef.current;
        if (MS && vEl) {
          // Declared outside the try so the catch can see
          // whether the stream ever started playing.
          let streamPlaying = false;
          try {
            const { convertToMp4Stream } = await beforeDeadline(import('./lib/player/convert.ts'), deadlineAt);
            if (!current()) return true;
            logActivity('Converting ' + label + ' in your browser, playing as it converts (' + door + ')');
            setWatchStatus({
              msg: 'That file would not play directly, so your browser is converting it. Nothing is uploaded.',
            });
            setConvertUi({ label, fraction: 0 });
            setStreamState('converting');
            setOverlayLine({ label: olabel, stage: 'starting the conversion' });
            destroyHls();
            streamNameRef.current = filename;
            streamCompleteRef.current = false;
            streamingRef.current = true;
            const handle = await startStream(convertToMp4Stream, u, vEl, current, {
              deadlineAt,
              onStage: (s) => {
                logActivity(label + ': ' + s);
                setOverlayLine({ label: olabel, stage: s });
              },
              onProgress: (p) => {
                convertProgressRef.current = p.fraction;
                if (streamPlaying) return;
                // The conversion card is the single owner of
                // progress; the status line no longer repeats
                // the same percentage (the recording showed
                // both, saying the same thing twice).
                setConvertUi({ label, fraction: p.fraction });
              },
              onFirstFrame: () => {
                currentCandidateRef.current = source;
                streamPlaying = true;
                streamPlayableRef.current = true;
                logActivity('The first part of ' + label + ' is ready, the rest is still converting');
                setWatchStatus({
                  msg: 'That file would not play directly, so this is the copy your browser converted.',
                });
                setConvertUi(null);
                // Segments belong to the episode's real length,
                // not the element's partial duration: set them
                // up against the reference duration.
                segmentsLoadedForRef.current = '';
                void setupSegments(videoRef.current?.duration || 0, { streaming: true });
                // Autoplay can be refused without a tap. If the
                // converted copy is sitting paused, offer the
                // big tap target, not just the small controls
                // button.
                setTimeout(() => {
                  const vv = videoRef.current;
                  if (current() && vv && vv.paused && streamHandleRef.current) setNeedsTap(true);
                }, 900);
              },
              onComplete: () => {
                streamCompleteRef.current = true;
                setStreamState('done');
              },
              onError: () => {
                // A late worker error does not supersede a live picture.
                logActivity(label + ': the streaming conversion stopped early');
                setWatchStatus({ kind: 'err', msg: 'Conversion stopped early. If playback stops, switch source.' });
              },
            });
            if (!current()) {
              handle.detach();
              return true;
            }
            streamHandleRef.current = handle;
            return true;
          } catch (e) {
            const msg = e instanceof Error ? e.message : '';
            if (!current() || streamPlaying) return true;
            streamingRef.current = false;
            streamNameRef.current = '';
            setStreamState('none');
            if (msg === 'read-refused') {
              convertFailRef.current = 'read';
              logActivity(label + ': the source would not let the player read the file');
              setConvertUi(null);
              return false;
            }
            if (msg === 'read-stalled') {
              convertFailRef.current = 'stalled';
              logActivity(label + ': conversion stalled and was stopped');
              setConvertUi(null);
              return false;
            }
            if (msg === 'first-frame-timeout') {
              convertFailRef.current = 'stalled';
              logActivity(label + ': ' + nothingPlayableMessage());
              setConvertUi(null);
              return false;
            }
            if (msg === 'too-large') {
              convertFailRef.current = 'large';
              logActivity(label + ': too large to convert on this device');
              setConvertUi(null);
              return false;
            }
            logActivity('Streaming conversion is not available for ' + label + ', converting the whole file instead');
          }
        }
        // Whole-file conversion is the last resort: it is
        // admissible only when no streaming attempt for this
        // target has produced playable media. If a stream did
        // start playing (its first frame fired) yet the attempt
        // still landed here, the converted copy owns the
        // element and converting a whole file against it could
        // only clobber a working picture.
        if (!canEnterWholeFile(streamPlayableRef.current)) {
          return true;
        }
        const fileDeadlineAt = attemptDeadlineAt(Date.now());
        let accepting = true;
        try {
          const { convertToMp4 } = await beforeDeadline(import('./lib/player/convert.ts'), fileDeadlineAt);
          if (!current()) return true;
          logActivity('Converting ' + label + ' in your browser (' + door + ')');
          setWatchStatus({
            msg: 'That file would not play directly, so your browser is converting it. Nothing is uploaded.',
          });
          setConvertUi({ label, fraction: 0 });
          setOverlayLine({ label: olabel, stage: 'converting the whole file' });
          const work = convertToMp4(u, {
            deadlineAt: fileDeadlineAt,
            onProgress: (p) => {
              if (!accepting || !current()) return;
              convertProgressRef.current = p.fraction;
              // The conversion card owns progress; the status
              // line no longer repeats the percentage.
              setConvertUi({ label, fraction: p.fraction });
            },
          });
          void work.then(url => {
            if (!accepting || !current()) URL.revokeObjectURL(url);
          }, () => {});
          const blobUrl = await beforeDeadline(work, fileDeadlineAt);
          const v = videoRef.current;
          if (
            blobUrl &&
            v &&
            playSeqRef.current === seqAtStart &&
            currentTargetRef.current === target
          ) {
            logActivity('Converted ' + label + ', opening the converted copy');
            setWatchStatus({
              msg: 'That file would not play directly, so this is the copy your browser converted.',
            });
            segmentsLoadedForRef.current = '';
            currentCandidateRef.current = source;
            attachSource(blobUrl, filename);
            setConvertUi(null);
            return true;
          }
          URL.revokeObjectURL(blobUrl);
          return !current();
        } catch (e) {
          accepting = false;
          if (!current()) return true;
          const msg = e instanceof Error ? e.message : '';
          if (msg === 'read-refused') {
            convertFailRef.current = 'read';
            logActivity(label + ': the source would not let the player read the file');
          } else if (msg === 'first-frame-timeout') {
            convertFailRef.current = 'stalled';
            logActivity(label + ': ' + nothingPlayableMessage());
          } else if (msg === 'read-stalled') {
            convertFailRef.current = 'stalled';
            logActivity(label + ': conversion stalled and was stopped');
          } else if (msg === 'too-large') {
            convertFailRef.current = 'large';
            logActivity(label + ': too large to convert on this device');
          } else {
            logActivity(label + ': conversion failed');
          }
          setConvertUi(null);
          return false;
        }
      };
      // Two doors into a candidate's file, best first. A TorBox
      // credential (the connected account, or the key the
      // Torrentio URL itself carries) can mint a first-class
      // download link through TorBox's own API, but only for
      // torrents already in the account; the addon's resolve
      // link is the other door. Some hosts will not let a web
      // page read their bytes at all, so each door is tried.
      // Door resolution for one candidate: mint the TorBox
      // download link when a credential and a hash are
      // available. Pure transport: it logs nothing and touches
      // no refs, so the pool can run it ahead of a candidate's
      // turn as a prefetch. The notes the resolution produced
      // (including which key was refused) travel with the
      // result and are applied by the attempt itself, so a
      // prefetch stays invisible until its candidate is
      // actually attempted.
      const resolveDoor = async (
        c2: StreamCandidate,
        tbIds?: { torrentId?: number; fileId?: number },
        prefetch = false,
      ): Promise<{
        apiUrl: string | null;
        notes: string[];
        authKind: 'addon' | 'connected' | null;
        attempted: boolean;
      }> => {
        const tbT = c2.url ? parseTorrentioTorbox(c2.url) : null;
        // The connect state hydrates asynchronously on page
        // open. A play that starts before it lands must not
        // fall back to the addon link's key while a connected
        // TorBox token is already stored on this device, so
        // read the stored token directly when the state has
        // no key yet.
        let connectedKey = connect.provider === 'torbox' && connect.key ? connect.key : '';
        if (!connectedKey) {
          try {
            connectedKey = await loadDebridKey('torbox');
          } catch {
            connectedKey = '';
          }
        }
        const cred = connectedKey ? connectedKey : tbT ? tbT.key : null;
        const infoHash = tbT ? tbT.infoHash : (c2.infoHash ?? undefined);
        const filename = tbT ? tbT.filename : c2.filename;
        const credFromAddon = !connectedKey && !!tbT;
        const notes: string[] = [];
        let authKind: 'addon' | 'connected' | null = null;
        let apiUrl: string | null = null;
        if (cred && infoHash && playSeqRef.current === seqAtStart) {
          const until = Date.now() + RESOLVE_TIMEOUT_MS;
          apiUrl = await resolveWithTimeout(tbDownloadLinkForHash(
            cred,
            {
              torrentId: tbIds?.torrentId,
              fileId: tbIds?.fileId,
              infoHash,
              filename,
              allowAdd: !prefetch && c2.cached !== false,
              active: () => playSeqRef.current === seqAtStart && Date.now() < until,
              credFromAddon,
            },
            undefined,
            (m) => {
              notes.push(m);
              if (m.indexOf('key carried by this addon link was refused') >= 0) authKind = 'addon';
              else if (m.indexOf('TorBox key was refused') >= 0) authKind = 'connected';
            },
          )).catch(() => null);
        }
        return { apiUrl, notes, authKind, attempted: !!(cred && infoHash) };
      };
      // Kick a candidate's door resolution off in the
      // background. Silent by construction (resolveDoor has no
      // side effects); the result is consumed, and its notes
      // applied, when the candidate's turn comes.
      const prefetchDoor = (c2: StreamCandidate): void => {
        const key = candidateKey(c2);
        if (doorPrefetchRef.current.has(key)) return;
        const p = resolveDoor(c2, undefined, true);
        p.catch(() => {
          /* a failed prefetch is retried live at attempt time */
        });
        doorPrefetchRef.current.set(key, p);
      };
      const tryConvertCandidate = async (
        c2: StreamCandidate,
        tbIds?: { torrentId?: number; fileId?: number },
      ): Promise<boolean> => {
        convertAttemptedRef.current.add(candidateKey(c2));
        // Say which source is being worked on the moment work
        // starts on it: resolving its door link and probing it
        // can take seconds, and the overlay's sub-line is the
        // last log line, so silence here reads as a hang.
        logActivity('Checking ' + shortName(c2.filename) + ' as a conversion source');
        setOverlayLine({ label: sourceLabel(c2.filename), stage: 'checking as a conversion source' });
        const doorKey = candidateKey(c2);
        const prefetched = await doorPrefetchRef.current.get(doorKey)?.catch(() => null);
        if (playSeqRef.current !== seqAtStart) return true;
        doorPrefetchRef.current.delete(doorKey);
        const door = prefetched && (prefetched.apiUrl || prefetched.authKind || !prefetched.attempted)
          ? prefetched
          : await resolveDoor(c2, tbIds);
        if (playSeqRef.current !== seqAtStart) return true;
        // Apply the resolution's side effects now that the
        // candidate is actually being attempted (a prefetch
        // applied none of them).
        for (const m of door.notes) logActivity(m);
        if (door.authKind) doorAuthRef.current = door.authKind;
        const apiUrl = door.apiUrl;
        if (apiUrl) logActivity('Got a TorBox link for ' + shortName(c2.filename));
        else if (door.attempted && door.notes.length === 0)
          logActivity('No TorBox link for ' + shortName(c2.filename) + ' (not in your TorBox cloud, or still downloading)');
        // A conversion is minutes of work; never spend it on a
        // file whose length says it is not this episode. The
        // byte probe reads the real duration when the expected
        // length is known; when it is not, or the probe cannot
        // read one, the attempt proceeds as before.
        const bandOk = async (u: string): Promise<boolean> => {
          const exp = expectedRef.current;
          if (!exp) return true;
          const bytes = await probeUrl(u).catch(() => null);
          if (!bytes || !bytes.durationSec) return true;
          return durationInBand(bytes.durationSec, exp);
        };
        if (apiUrl && !/\.m3u8($|\?)/i.test(apiUrl)) {
          if (await bandOk(apiUrl)) {
            if (await attemptConvert(apiUrl, c2, 'TorBox link')) return true;
          } else {
            logActivity(shortName(c2.filename) + ': its length does not match this episode, not converting it');
            return playSeqRef.current !== seqAtStart;
          }
        }
        if (playSeqRef.current !== seqAtStart) return true;
        if (poolShouldStop(streamPlayableRef.current)) return true;
        const resolved = await resolveCandidate(c2).catch(() => null);
        const srcUrl = resolved && resolved.url ? resolved.url : null;
        if (srcUrl && srcUrl !== apiUrl && !/\.m3u8($|\?)/i.test(srcUrl)) {
          if (await bandOk(srcUrl)) {
            if (await attemptConvert(srcUrl, c2, 'addon link', resolved?.name || c2.filename)) return true;
          }
        }
        return playSeqRef.current !== seqAtStart;
      };
      // Conversion pool: work the episode's sources as
      // conversion candidates, best first (already in the
      // user's cloud, then smallest, since conversion time is
      // download time), skipping any already attempted. Shared
      // by the conversion rung, which now runs on the first
      // failure of any kind instead of only after the whole
      // ladder has walked, and by the exhaustion sweep.
      const convertPool = async (): Promise<boolean> => {
        const pool = currentRankedRef.current
          .filter((r) => (!r.manualOnly || r.candidate === cand) && !convertAttemptedRef.current.has(candidateKey(r.candidate)))
          .slice()
          .sort((a, b) => {
            const ca = a.candidate.cached === true ? 0 : 1;
            const cb = b.candidate.cached === true ? 0 : 1;
            if (ca !== cb) return ca - cb;
            return (a.candidate.size ?? Number.MAX_SAFE_INTEGER) - (b.candidate.size ?? Number.MAX_SAFE_INTEGER);
          });
        for (let i = 0; i < pool.length; i++) {
          const entry = pool[i];
          if (convertAttemptsRef.current >= 3) break;
          if (playSeqRef.current !== seqAtStart) return true;
          if (poolShouldStop(streamPlayableRef.current)) return true;
          // Prefetch: while this candidate's conversion runs,
          // resolve the next candidate's door in the
          // background, so a failover does not pay the TorBox
          // mint latency as dead air in front of the viewer.
          const nextEntry = pool[i + 1];
          if (nextEntry) prefetchDoor(nextEntry.candidate);
          convertAttemptsRef.current += 1;
          try {
            const tbIds =
              entry.candidate === cand
                ? { torrentId: lastResolveRef.current.tbItemId, fileId: lastResolveRef.current.tbFileId }
                : undefined;
            if (await tryConvertCandidate(entry.candidate, tbIds)) return true;
          } catch {
            /* try the next source */
          }
          if (poolShouldStop(streamPlayableRef.current)) return true;
        }
        return playSeqRef.current !== seqAtStart;
      };
      if (
        !transcodeTriedRef.current &&
        connect.provider === 'realdebrid' &&
        connect.key &&
        lastResolveRef.current.rdStreamable &&
        lastResolveRef.current.rdFileId &&
        formatKinds.includes(kind)
      ) {
        transcodeTriedRef.current = true;
        try {
          const rends = await resolveWithTimeout(rdTranscode(connect.key, lastResolveRef.current.rdFileId));
          if (playSeqRef.current !== seqAtStart) return;
          const v = videoRef.current;
          const canHls = v ? v.canPlayType('application/vnd.apple.mpegurl') !== '' : false;
          const order = canHls
            ? ['apple', 'liveMP4', 'h264WebM', 'dash']
            : ['liveMP4', 'h264WebM', 'apple', 'dash'];
          const pick = order
            .map((k) => rends.find((r) => r.kind === k))
            .find((r) => r && r.kind !== 'dash');
          if (pick && v) {
            setWatchStatus({
              msg: 'That file would not play directly, so this is the Real-Debrid converted stream for it.',
            });
            segmentsLoadedForRef.current = '';
            attachSource(pick.url, cand.filename);
            return;
          }
        } catch {
          /* fall through to the ladder */
        }
      }

      // TorBox transcode rung: the same idea for TorBox. A format
      // failure on a TorBox file asks TorBox for its converted
      // stream before the ladder moves on. The credential is the
      // connected TorBox account when there is one, otherwise the
      // key the Torrentio URL itself carries (the user's own key,
      // in their own browser, never stored or sent to us).
      if (
        !tbTranscodeTriedRef.current &&
        !tbPlanRef.current &&
        formatKinds.includes(kind) &&
        (lastResolveRef.current.tbItemId != null || tbTargetRef.current)
      ) {
        let storedKey = '';
        if (!(connect.provider === 'torbox' && connect.key)) {
          try {
            storedKey = await loadDebridKey('torbox');
          } catch {
            storedKey = '';
          }
        }
        const cred =
          connect.provider === 'torbox' && connect.key
            ? connect.key
            : storedKey
              ? storedKey
              : tbTargetRef.current
                ? tbTargetRef.current.key
                : null;
        if (cred) {
          tbTranscodeTriedRef.current = true;
          try {
            const out = await resolveWithTimeout(tbTranscodeStream(cred, {
              torrentId: lastResolveRef.current.tbItemId,
              fileId: lastResolveRef.current.tbFileId,
              infoHash: tbTargetRef.current ? tbTargetRef.current.infoHash : cand.infoHash ?? undefined,
              filename: tbTargetRef.current ? tbTargetRef.current.filename : cand.filename,
            }));
            if (playSeqRef.current !== seqAtStart) return;
            if (out && 'error' in out && /plan|restrict|upgrade|subscri/i.test(out.error)) {
              tbPlanRef.current = true;
            }
            const v = videoRef.current;
            if (out && 'url' in out && v) {
              setWatchStatus({
                msg: 'That file would not play directly, so this is the TorBox converted stream for it.',
              });
              segmentsLoadedForRef.current = '';
              attachSource(out.url, cand.filename);
              return;
            }
          } catch {
            /* fall through to the ladder */
          }
        }
      }

      // In-browser conversion rung: on the FIRST failure of
      // any kind, work the conversion pool before the ladder
      // walks on. On iOS most plays end in a conversion
      // anyway, and walking every source first was the long
      // wait; the pool tries the best conversion candidates
      // (cloud-cached, smallest) up to the shared attempt cap.
      // Any failure falls through to the ladder unchanged.
      if (playSeqRef.current !== seqAtStart) return;
      if (!convertTriedRef.current) {
        convertTriedRef.current = true;
        try {
          if (await convertPool()) return;
        } catch {
          /* fall through to the ladder */
        }
      }

      if (playSeqRef.current !== seqAtStart) return;
      const next = ladderStep(ladderRef.current, currentRankedRef.current, cand, kind);
      if (next) {
        await startCandidate(target, next, currentRankedRef.current);
        return;
      }
      const ranked = currentRankedRef.current;
      if (ranked.length && ladderRef.current.failures.length) {
        // Conversion sweep: the rung only tried the candidate
        // that failed first. A different source for the same
        // episode may already sit in the user's TorBox cloud
        // even when the first pick does not, and only a source
        // in the account can be read for conversion. Before
        // giving up, try a few more sources, confirmed-cached
        // and smallest first (conversion time is download time).
        if (!convertSweepRef.current) {
          convertSweepRef.current = true;
          logActivity('No source played directly. Checking the other sources for one your browser can convert.');
          try {
            if (await convertPool()) return;
          } catch {
            /* fall through to the panel */
          }
        }
        setWatchStatus(EMPTY_STATUS);
        setPanelC({
          count: ranked.length,
          ranked,
          kinds: [...new Set(ladderRef.current.failures.map((f) => f.kind as string))],
          tbPlan: tbPlanRef.current || undefined,
          needsAuth: doorAuthRef.current ?? undefined,
          convertNote:
            convertFailRef.current === 'read'
              ? 'The player also tried converting the file in your browser, but the source would not let it read the file.'
              : convertFailRef.current === 'large'
                ? 'The player also tried converting the file in your browser, but it is too large to convert on this device.'
                : convertFailRef.current === 'stalled'
                  ? 'The player also tried converting the file in your browser, but the conversion stalled and was stopped so the player could move on.'
                  : undefined,
        });
      } else {
        await showNoStreams(target);
      }
    } finally {
      if (advancingRef.current === seqAtStart) advancingRef.current = null;
    }
  }

  function checkedSourcesText(): string {
    const parts: string[] = [];
    if (connect.connected) parts.push('your ' + providerName(connect.provider) + ' cloud');
    const n = addonStore.list().length;
    if (n) parts.push(n + (n === 1 ? ' addon' : ' addons'));
    return parts.length ? parts.join(' and ') : 'your connected sources';
  }

  async function showNoStreams(target: PlayTarget): Promise<void> {
    const seq = playSeqRef.current;
    setFinding(false);
    setOverlayLine(null);
    setWatchStatus({ msg: 'No streams found. Checking skip data.' });
    const set = await seasonSegmentsFor(target);
    if (seq !== playSeqRef.current) return;
    const epSegs = set.byEpisode.get(target.episode);
    const intro = epSegs ? epSegs.segments.find((s) => s.label === 'Intro') : undefined;
    const credits = epSegs ? epSegs.segments.find((s) => s.label === 'Credits') : undefined;
    if (intro || credits) {
      setWatchStatus(EMPTY_STATUS);
      setPanelB({
        text: copyBNoStreams({
          introLen: intro ? fmtTime(intro.end - intro.start) : null,
          creditsLen: credits ? fmtTime(credits.end - credits.start) : null,
          live: true,
          checked: checkedSourcesText(),
        }),
      });
    } else {
      setWatchStatus({
        msg: 'No streams found for this episode, and we have no skip data for it either. Checked: ' + checkedSourcesText() + '.',
      });
    }
  }

  /* ---------------- segments and confidence ---------------- */
  async function setupSegments(duration: number, opts?: { streaming?: boolean }): Promise<void> {
    const target = currentTargetRef.current;
    const v = videoRef.current;
    if (!target || !v) return;
    const vid = videoIdOf(target);
    if (segmentsLoadedForRef.current === vid) return;
    const seq = playSeqRef.current;
    segmentsLoadedForRef.current = vid;
    void nextEpisodeOf(target).then(next => {
      if (seq === playSeqRef.current) {
        nextTargetRef.current = next;
        setHasNext(!!next);
      }
    });
    const set = await seasonSegmentsFor(target);
    if (seq !== playSeqRef.current) return;
    const epSegs = set.byEpisode.get(target.episode);
    const segs = epSegs ? epSegs.segments : [];
    // Duration observation for reference medians (Phase 0 write
    // path). A streaming conversion's element duration is only
    // the part converted so far: not an observation, and its
    // segments must be classified against the episode's real
    // (reference) length instead of the partial one.
    if (!opts?.streaming) {
      void fetchSegments(vid, undefined, duration).catch(() => undefined);
    }
    const classifyDur = opts?.streaming ? (epSegs?.referenceDuration ?? expectedRef.current ?? 0) : duration;

    const cand = currentCandidateRef.current;
    const fpKey = cand ? releaseFingerprintKey(fingerprintOf(cand)) : '';
    const fpsSet = await loadFpsConfirmed(kv);
    if (seq !== playSeqRef.current) return;
    const chapters = probeChaptersRef.current;
    const engine = engineRef.current!;
    const classified = segs.map((s) =>
      classifySegment(s, classifyDur, {
        chapters,
        fpsConfirmed: fpsSet.has(fpKey),
        seekOffset: seekEvidenceRef.current.confirmed(s),
      }),
    );
    engine.setSegments(classified);
    setUiSegments(engine.getSegments());
    setSegsLoadedVid(vid);

    // Copy E: a band-driven holdback is announced once per episode.
    const held = classified.find(
      (s) => s.reason === 'band' && s.mode !== 'full' && s.delta !== null && s.referenceDuration,
    );
    if (held && !eShownRef.current.has(vid)) {
      eShownRef.current.add(vid);
      const pub = engine.getSegments().find((g) => g.label === held.label && g.start === held.start);
      setEToast({ seg: pub || (held as EngineSegment), fileSec: classifyDur, refSec: held.referenceDuration! });
    }

    // Sticky release memory: a clean play records its fingerprint
    // after 30 seconds without a ladder failure.
    if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
    const failuresAtStart = ladderRef.current.failures.length;
    releaseTimerRef.current = setTimeout(() => {
      if (
        seq === playSeqRef.current && pictureRef.current && !v.paused &&
        currentTargetRef.current &&
        videoIdOf(currentTargetRef.current) === vid &&
        ladderRef.current.failures.length === failuresAtStart &&
        cand
      ) {
        void recordReleaseMemory(kv, target.imdbId, target.season, fingerprintOf(cand));
      }
    }, 30000);
  }

  /* ---------------- play orchestration ---------------- */
  function resetWatchState() {
    playSeqRef.current++;
    stopDirect();
    setWatchStatus(EMPTY_STATUS);
    setFinding(false);
    setBlockedPlay(null);
    pendingPlayRef.current = null;
    pendingCandidateRef.current = null;
    setChooser(null);
    setPicker(null);
    promptSegRef.current = null;
    bingeRef.current?.episodeChanged();
    nextTargetRef.current = null;
    setHasNext(false);
    lastTimeRef.current = null;
    cwLastRef.current = 0;
    reclassifiedRef.current.clear();
    currentCandidateRef.current = null;
    currentRankedRef.current = [];
    pendingSeekRef.current = null;
    setConvertUi(null);
    setPanelB(null);
    setPanelC(null);
    setPanelD(null);
    setUndoToast(null);
    setPromptSeg(null);
    setEToast(null);
    setMark(null);
    setMarkFeedback(null);
    setPreviewToast(null);
    mineRef.current = [];
    engineRef.current!.setLocalSegments([]);
    engineRef.current!.disarmPreview();
    setUiSegments([]);
    setBingeNote('');
    setNextReady(false);
    ladderRef.current = { failedKeys: new Set(), failures: [] };
    expectedRef.current = null;
    setNeedsTap(false);
    transcodeTriedRef.current = false;
    tbTranscodeTriedRef.current = false;
    tbPlanRef.current = false;
    convertTriedRef.current = false;
    convertFailRef.current = null;
    doorAuthRef.current = null;
    streamingRef.current = false;
    if (streamHandleRef.current) { streamHandleRef.current.detach(); streamHandleRef.current = null; }
    convertAttemptsRef.current = 0;
    convertAttemptedRef.current.clear();
    playStartedAtRef.current = Date.now();
    setVideoStarted(false);
    streamPlayableRef.current = false;
    doorPrefetchRef.current.clear();
    setStreamState('none');
    setOverlayLine(null);
    convertSweepRef.current = false;
    setActivity([]);
    setActivityOpen(true);
    probeChaptersRef.current = null;
    segmentsLoadedForRef.current = '';
    seekEvidenceRef.current = new SeekEvidence();
    engineRef.current!.setSegments([]);
    if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
  }

  async function playEpisode(target: PlayTarget, opts?: { seekTo?: number }): Promise<void> {
    const resolveStart = Date.now();
    currentTargetRef.current = target;
    setWatchTarget(target);
    setView({ kind: 'watch' });
    resetWatchState();
    const seq = playSeqRef.current;
    setFinding(true);
    void seasonSegmentsFor(target);
    // The overlay narrates from the first frame of the watch
    // view: seed the phase lines before any await, and gather
    // candidates and ranking context concurrently instead of
    // paying both round trips serially.
    logActivity('Finding sources for this episode');
    const prepP = rankPrep(target);
    const candidates = await gatherCandidates(target);
    if (seq !== playSeqRef.current) return;
    logActivity('Checking ' + candidates.length + ' sources against this browser');
    if (!candidates.length) {
      setFinding(false);
      const hasAddons = addonStore.list().length > 0;
      if (!connect.key && !hasAddons) {
        pendingPlayRef.current = { target, opts };
        setBlockedPlay(target);
        setConnectOpen(true);
        setWatchStatus({ msg: 'Pick a source to play this episode. Browsing stays free.' });
        return;
      }
      if (connect.key && !hasAddons) {
        pendingPlayRef.current = { target, opts };
        setBlockedPlay(target);
        setAddonOpen(true);
        return;
      }
      await showNoStreams(target);
      return;
    }
    const ranked = await rankFor(target, candidates, await prepP);
    if (seq !== playSeqRef.current) return;
    setFinding(false);
    currentRankedRef.current = ranked;
    logActivity(
      'Found ' + ranked.length + ' sources in ' + Math.max(0, Math.round((Date.now() - resolveStart) / 1000)) + 's',
    );
    // Warm the conversion engine while the first picks are
    // tried directly: stubborn files end at the conversion
    // rung, and engine startup (script + WASM compile) should
    // not come out of that attempt's first-frame budget.
    void import('./lib/player/convert.ts')
      .then((m) => m.preloadConvertEngine())
      .catch(() => {});
    const first = firstAutoPick(ranked);
    if (!first) {
      setWatchStatus({ msg: 'No automatic match. Choose a source or open a local file.' });
      setPicker({ target, loading: false, ranked });
      return;
    }
    await startCandidate(target, first, ranked, opts?.seekTo);
  }

  async function openPicker(target: PlayTarget): Promise<void> {
    const loading = { target, loading: true, ranked: [] };
    setPicker(loading);
    const candidates = await gatherCandidates(target);
    const ranked = await rankFor(target, candidates);
    setPicker(previous => previous === loading ? { target, loading: false, ranked } : previous);
  }

  async function onPickerPick(entry: RankedCandidate): Promise<void> {
    const target = picker ? picker.target : currentTargetRef.current;
    const ranked = picker ? picker.ranked : currentRankedRef.current;
    setPicker(null);
    if (!target) return;
    if (entry.candidate.cached === false && entry.candidate.infoHash) {
      await startCachingFlow(target, entry.candidate);
      return;
    }
    // Switching source for the episode already on screen keeps the
    // viewer's place: carry the position into the new source. The
    // probe in startCandidate still rejects a file whose duration
    // is out of band for this episode, so a wrong cut never
    // inherits a position it cannot honor. A different episode
    // (override) never carries.
    const v = videoRef.current;
    const cur = currentTargetRef.current;
    const carry =
      v && cur && videoIdOf(cur) === videoIdOf(target) && v.currentTime > 5 && !v.ended
        ? v.currentTime
        : undefined;
    currentTargetRef.current = target;
    setWatchTarget(target);
    setView({ kind: 'watch' });
    resetWatchState();
    await startCandidate(target, entry, ranked.length ? ranked : [entry], carry);
  }

  /* ---------------- copy D: uncached pick, caching panel ---------------- */
  async function startCachingFlow(target: PlayTarget, candidate: StreamCandidate): Promise<void> {
    if (!connect.key || !candidate.infoHash) return;
    currentTargetRef.current = target;
    setWatchTarget(target);
    setView({ kind: 'watch' });
    resetWatchState();
    const seq = playSeqRef.current;
    setPanelD({
      service: providerName(connect.provider),
      torrentId: '',
      pct: null,
      speedBps: null,
      etaSec: null,
      startedAt: Date.now(),
      notify: false,
      fileRow: null,
      target,
    });
    const magnet = 'magnet:?xt=urn:btih:' + candidate.infoHash;
    try {
      const pickRow = (rows: FileRow[]): FileRow | null => {
        if (candidate.fileIdx != null && rows[candidate.fileIdx]) return rows[candidate.fileIdx];
        const byName = rows.find((r) => baseName(r.title) === baseName(candidate.filename));
        if (byName) return byName;
        return rows.filter((r) => isVideo(r.title))[0] || null;
      };
      if (connect.provider === 'realdebrid') {
        const { torrentId, rows } = await rdAddMagnetTracked(connect.key, magnet);
        if (seq !== playSeqRef.current) return;
        setPanelD((d) => (d ? { ...d, torrentId, fileRow: pickRow(rows) } : d));
      } else {
        const { torrentId, rows } = await tbAddMagnetTracked(connect.key, magnet, () => {});
        if (seq !== playSeqRef.current) return;
        setPanelD((d) => (d ? { ...d, torrentId, fileRow: pickRow(rows) } : d));
      }
    } catch (e) {
      if (seq !== playSeqRef.current) return;
      setPanelD(null);
      setWatchStatus({ kind: 'err', msg: e instanceof Error ? e.message : String(e) });
    }
  }

  // Poll caching progress every 3 seconds while the panel is open.
  useEffect(() => {
    if (!panelD || panelD.torrentId === '' || !connect.key) return;
    let live = true;
    let polling = false;
    const tick = async () => {
      const d = panelDRef.current;
      if (polling || !d || d.torrentId === '') return;
      polling = true;
      try {
        const p =
          connect.provider === 'realdebrid'
            ? await rdTorrentProgress(connect.key, d.torrentId as string)
            : await tbTorrentProgress(connect.key, d.torrentId as number);
        if (!live) return;
        setPanelD((cur) => (cur ? { ...cur, pct: p.pct, speedBps: p.speedBps, etaSec: p.etaSec } : cur));
        if (p.ready && d.fileRow) {
          const row = d.fileRow;
          setPanelD(null);
          void playRowIntoPlayer(row, d.target);
        }
      } catch {
        /* keep polling; the panel shows the no-data state */
      } finally {
        polling = false;
      }
    };
    const iv = setInterval(() => void tick(), 3000);
    void tick();
    return () => {
      live = false;
      clearInterval(iv);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelD?.torrentId, connect.key, connect.provider]);

  /* ---------------- direct plays: cloud rows, local files ---------------- */
  async function playRowIntoPlayer(row: FileRow, knownTarget?: PlayTarget | null): Promise<void> {
    setView({ kind: 'watch' });
    resetWatchState();
    const seq = playSeqRef.current;
    currentTargetRef.current = knownTarget ?? null;
    setWatchTarget(knownTarget ?? null);
    setWatchStatus({ msg: 'Getting your stream link ...' });
    try {
      const res = await resolveWithTimeout(row.play((m) => {
        if (seq === playSeqRef.current) setWatchStatus({ msg: m });
      }));
      if (seq !== playSeqRef.current) return;
      const v = videoRef.current;
      if (!v) return;
      currentTargetRef.current = knownTarget ?? null;
      segmentsLoadedForRef.current = '';
      attachSource(res.url, res.name);
      lastResolveRef.current = {
        rdFileId: res.rdFileId,
        rdStreamable: res.rdStreamable,
        tbItemId: res.tbItemId,
        tbFileId: res.tbFileId,
      };
      setWatchStatus(EMPTY_STATUS);
      if (!knownTarget) void identifyAndAttach(res.name);
    } catch (e) {
      if (seq !== playSeqRef.current) return;
      playSeqRef.current++;
      if (e instanceof Error && e.message === 'resolve-timeout') {
        setWatchStatus({ kind: 'err', msg: 'The stream link took too long. Try another file.' });
        return;
      }
      setWatchStatus({ kind: 'err', msg: e instanceof Error ? e.message : String(e) });
    }
  }

  async function identifyAndAttach(filename: string): Promise<void> {
    const seq = playSeqRef.current;
    const folderImdb = await loadFolderMemory(kv, folderKeyOf(filename));
    const ident = await identifyFile({ filename, search: cachedSearch, folderMemoryImdbId: folderImdb });
    if (seq !== playSeqRef.current) return;
    const season = ident.season;
    const episode = ident.episode;
    if (ident.status === 'matched' && ident.imdbId && season !== null && episode !== null) {
      const parsed = parseFilename(filename);
      const t: PlayTarget = {
        imdbId: ident.imdbId,
        season,
        episode,
        showTitle: parsed.title || ident.imdbId,
        poster: null,
      };
      currentTargetRef.current = t;
      setWatchTarget(t);
      const v = videoRef.current;
      if (v && v.duration) void setupSegments(v.duration);
      return;
    }
    if (ident.status === 'ambiguous' && season !== null && episode !== null) {
      setChooser({
        filename,
        choices: ident.choices,
        runtimeDemoted: ident.runtimeDemoted,
        onPick: (s) => {
          if (seq !== playSeqRef.current) return;
          void recordFolderMemory(kv, folderKeyOf(filename), s.imdbId);
          const t: PlayTarget = { imdbId: s.imdbId, season, episode, showTitle: s.title, poster: s.poster };
          currentTargetRef.current = t;
          setWatchTarget(t);
          segmentsLoadedForRef.current = '';
          const v = videoRef.current;
          if (v && v.duration) void setupSegments(v.duration);
          setChooser(null);
        },
      });
      return;
    }
    setWatchStatus({ msg: 'No catalog match for that file name, so it plays without skips.' });
  }

  function playLocalFile(file: File): void {
    const url = URL.createObjectURL(file);
    setBlockedPlay(null);
    setView({ kind: 'watch' });
    resetWatchState();
    const v = videoRef.current;
    if (!v) return;
    segmentsLoadedForRef.current = '';
    currentTargetRef.current = null;
    setWatchTarget(null);
    attachSource(url, file.name);
    void identifyAndAttach(file.name);
  }

  async function onPasteAdd(value: string): Promise<string> {
    if (!connect.key) return 'Link a debrid account first. Settings has the debrid panel.';
    const magnet = value.startsWith('magnet:');
    try {
      if (connect.provider === 'realdebrid') {
        if (magnet) {
          const { rows } = await rdAddMagnetTracked(connect.key, value);
          setUnsortedRows((prev) => [...rows, ...prev]);
          return 'Magnet added. Pick the file below.';
        }
        const res = await rdAddLink(connect.key, value);
        void playRowIntoPlayer({ title: res.name, sub: '', play: async () => res });
        return 'Playing your link.';
      }
      if (magnet) {
        const { rows } = await tbAddMagnetTracked(connect.key, value, () => {});
        setUnsortedRows((prev) => [...rows, ...prev]);
        return 'Magnet added. Pick the file below.';
      }
      const res = await tbAddLink(connect.key, value);
      if (res.playNow) {
        const pn = res.playNow;
        void playRowIntoPlayer({ title: pn.name, sub: '', play: async () => pn });
        return 'Playing your link.';
      }
      if (res.rows) setUnsortedRows((prev) => [...(res.rows || []), ...prev]);
      return 'Link added. Pick the file below.';
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /* ---------------- binge machine ---------------- */
  useEffect(() => {
    if (!bingeRef.current) {
      bingeRef.current = new BingeMachine({
        resolveNext: async (generation) => {
          const cur = currentTargetRef.current;
          if (!cur) return null;
          const next = await nextEpisodeOf(cur);
          if (!next || generation !== bingeRef.current?.generation) return null;
          const candidates = await latest.current.gatherCandidates(next);
          if (!candidates.length) return null;
          const ranked = await latest.current.rankFor(next, candidates);
          if (generation !== bingeRef.current?.generation) return null;
          const first = firstAutoPick(ranked);
          if (!first) return null;
          try {
            const resolved = await latest.current.resolveCandidate(first.candidate);
            const probe = await probeUrl(resolved.url);
            if (!probe.ok) return null;
            if (probe.audioCodec && !probe.mixedAudio) first.candidate.meta.audioCodec = probe.audioCodec;
            return {
              ...resolved,
              pick: { entry: first, ranked },
              resolvedAt: Date.now(),
              linkLifetimeMs: latest.current.provider === 'torbox' ? 3 * 3600 * 1000 * 0.85 : 2 * 3600 * 1000,
            };
          } catch {
            return null;
          }
        },
        onState: (s) => {
          if (s === 'READY') {
            setNextReady(true);
            setBingeNote('Next episode is ready.');
          } else if (s === 'RESOLVING' || s === 'PROBING') {
            setBingeNote('Finding the next episode ...');
          } else if (s === 'FAILED') {
            setBingeNote('No stream found for the next episode yet.');
          } else if (s === 'IDLE') {
            setBingeNote('');
            setNextReady(false);
          } else if (s === 'PLAYING') {
            setBingeNote('');
          }
        },
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connect.provider]);

  async function switchToNext(): Promise<void> {
    const binge = bingeRef.current;
    const next = nextTargetRef.current;
    if (!binge || !next) return;
    const taken = binge.takeForSwitch();
    const v = videoRef.current;
    if (taken?.pick && v) {
      resetWatchState();
      currentTargetRef.current = next;
      setWatchTarget(next);
      await startCandidate(next, taken.pick.entry, taken.pick.ranked, undefined, taken);
      void seasonSegmentsFor(next);
      return;
    }
    await playEpisode(next);
  }

  /* ---------------- video element wiring (once) ---------------- */
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const engine = engineRef.current!;
    engine.onUndo = (seg) => {
      if (seg.reason === 'fps-scale') {
        // The undo is counter-evidence: un-confirm the fps ratio
        // for this release fingerprint.
        const cand = currentCandidateRef.current;
        if (cand) {
          const key = releaseFingerprintKey(fingerprintOf(cand));
          void (async () => {
            const set = await loadFpsConfirmed(kv);
            set.delete(key);
            await kv.set('ihPlayer.fpsConfirmed', [...set]);
          })();
        }
      }
    };

    const onTime = () => {
      const t = v.currentTime;
      if (!pictureRef.current || latest.current.view.kind !== 'watch') return;
      const partial = streamingRef.current && !streamCompleteRef.current;
      const d = partial || !Number.isFinite(v.duration) ? 0 : v.duration;
      const actions = engine.tick(t, d || null);
      for (const a of actions) {
        if (a.kind === 'skip') {
          v.currentTime = a.target;
          setUndoToast({ seg: a.segment });
          if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
          undoTimerRef.current = setTimeout(() => setUndoToast(null), 6500);
        } else if (a.kind === 'preview') {
          // Live Mark preview: the draft's one-shot skip fired.
          v.currentTime = a.target;
          if (previewToastTimer.current) clearTimeout(previewToastTimer.current);
          setPreviewToast({
            seg: a.segment,
            from: Math.max(0, a.segment.start - 3),
            off: !engine.autoSkip,
          });
          previewToastTimer.current = setTimeout(() => setPreviewToast(null), 6500);
          setPreviewFired((c) => c + 1);
        } else {
          // While marking, a prompt for the draft's own label
          // would fight the capture flow; other labels prompt as
          // usual, and auto-skips are untouched.
          const suppress =
            latest.current.markingOpen &&
            latest.current.markingLabel !== null &&
            latest.current.markingLabel === a.segment.label &&
            !a.segment.mine;
          if (!suppress) {
            promptSegRef.current = a.segment;
            setPromptSeg({ seg: a.segment, target: a.target });
          }
        }
      }
      if (promptSegRef.current && t > promptSegRef.current.promptEnd + 1) {
        promptSegRef.current = null;
        setPromptSeg(null);
      }
      const target = currentTargetRef.current;
      if (target && (d > 0 || partial)) {
        const credits = engine.getSegments().find((s) => s.label === 'Credits');
        const bufferedEnd = bufferedEndAt(v.buffered, t);
        if (!partial) bingeRef.current?.tick({
          remainingSec: d - t,
          secBeforeCredits: credits ? credits.start - t : null,
          bufferedSec: Math.max(0, bufferedEnd - t),
          bufferedToEnd: bufferedEnd >= d - 1,
          hasNext: !!nextTargetRef.current,
        });
        if (t - cwLastRef.current > 5 || t < cwLastRef.current) {
          cwLastRef.current = t;
          void recordContinueWatching(kv, {
            videoId: videoIdOf(target),
            imdbId: target.imdbId,
            season: target.season,
            episode: target.episode,
            showTitle: target.showTitle,
            poster: target.poster ?? cachedPoster(target.imdbId),
            positionSec: t,
            durationSec: d,
            updatedAt: Date.now(),
          }).then(() => {
            void loadContinueWatching(kv).then(setCwEntries);
          });
        }
      }
    };
    const onLoaded = () => {
      if (!v.readyState || (!directRef.current && !streamingRef.current)) return;
      // Post-load duration verdict: the pre-play probes cannot
      // always read a duration (a debrid redirect chain defeats
      // both), and a placeholder that slips through then plays
      // like a success. The real element always knows its own
      // duration, so judge it here: out of band against the
      // expected length, or under a minute with no reference at
      // all, is a failure like any other.
      if (!streamingRef.current && currentCandidateRef.current && isFinite(v.duration) && v.duration > 0) {
        const exp = expectedRef.current;
        if ((exp && !durationInBand(v.duration, exp)) || (!exp && v.duration < 60)) {
          void latest.current.failAndAdvance('duration-band');
          return;
        }
      }
      // Keep the requested position through failures until a picture plays.
      const seek = pendingSeekRef.current;
      if (seek !== null && !streamingRef.current && Number.isFinite(v.duration)) {
        v.currentTime = Math.min(seek, Math.max(0, v.duration - 1));
      }
      if (v.paused && !streamingRef.current) setNeedsTap(true);
      const target = currentTargetRef.current;
      if (target && v.duration && !streamingRef.current) {
        void setupSegments(v.duration);
      }
    };
    const onSeeked = () => {
      const t = v.currentTime;
      const prev = lastTimeRef.current;
      const seq = playSeqRef.current;
      engine.notifySeeked(t);
      const target = currentTargetRef.current;
      if (target) {
        for (const seg of engine.getSegments()) {
          const confirmed = seekEvidenceRef.current.observe(seg, t);
          if (confirmed !== null && !reclassifiedRef.current.has(seg.label + ':' + seg.start)) {
            reclassifiedRef.current.add(seg.label + ':' + seg.start);
            const set = seasonSegsRef.current;
            if (set && set.key === target.imdbId + ':' + target.season) {
              const epSegs = set.set.byEpisode.get(target.episode);
              if (epSegs) {
                void (async () => {
                  const fps = await loadFpsConfirmed(kv);
                  if (seq !== playSeqRef.current) return;
                  const cand = currentCandidateRef.current;
                  const fpKey = cand ? releaseFingerprintKey(fingerprintOf(cand)) : '';
                  const classified = epSegs.segments.map((s) =>
                    classifySegment(s, streamingRef.current && !streamCompleteRef.current ? epSegs.referenceDuration : v.duration, {
                      chapters: probeChaptersRef.current,
                      fpsConfirmed: fps.has(fpKey),
                      seekOffset: seekEvidenceRef.current.confirmed(s),
                    }),
                  );
                  engine.setSegments(classified);
                  setUiSegments(engine.getSegments());
                })();
              }
            }
          }
        }
      }
      if (prev !== null && t < prev - 2) bingeRef.current?.seekBack();
      const credits = engine.getSegments().find((s) => s.label === 'Credits');
      if (nextTargetRef.current && credits && t >= credits.start && t < credits.end) bingeRef.current?.seekIntoCredits();
      lastTimeRef.current = t;
    };
    const onEnded = () => {
      if (!v.ended || !pictureRef.current) return;
      setNowPlaying('');
      const t = currentTargetRef.current;
      if (
        t &&
        (latest.current.markingOpen || loadMarkDraft(localStorage, videoIdOf(t)))
      ) {
        latest.current.showMarkToast('Episode ended. Your draft is saved on this device.');
      }
      if (latest.current.view.kind === 'watch' && nextTargetRef.current) void latest.current.switchToNext();
    };
    const onStreamError = () => {
      if (!streamingRef.current || !v.error || !streamPlayableRef.current) return;
      setNowPlaying('');
      setNeedsTap(false);
      setWatchStatus({ kind: 'err', msg: 'The converted video stopped. Choose another source.' });
      pictureRef.current = false;
    };
    const onPlaying = () => {
      if (streamingRef.current && v.videoWidth > 0 && !v.paused) latest.current.onPicture(streamNameRef.current);
    };

    v.addEventListener('timeupdate', onTime);
    v.addEventListener('loadedmetadata', onLoaded);
    v.addEventListener('seeked', onSeeked);
    v.addEventListener('ended', onEnded);
    v.addEventListener('error', onStreamError);
    v.addEventListener('playing', onPlaying);
    return () => {
      v.removeEventListener('timeupdate', onTime);
      v.removeEventListener('loadedmetadata', onLoaded);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('ended', onEnded);
      playSeqRef.current++;
      streamHandleRef.current?.detach();
      stopDirect();
      v.removeEventListener('error', onStreamError);
      v.removeEventListener('playing', onPlaying);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------- player actions ---------------- */
  function undoSkip() {
    const v = videoRef.current;
    if (!v || !undoToast) return;
    v.currentTime = engineRef.current!.undo(undoToast.seg);
    setUndoToast(null);
  }

  function confirmPrompt() {
    const v = videoRef.current;
    if (!v || !promptSeg) return;
    const { seg } = promptSeg;
    if (seg.reason === 'fps-scale') {
      const cand = currentCandidateRef.current;
      if (cand) void recordFpsConfirmed(kv, releaseFingerprintKey(fingerprintOf(cand)));
    }
    v.currentTime = engineRef.current!.confirmSkip(seg, streamingRef.current && !streamCompleteRef.current ? null : v.duration || null);
    promptSegRef.current = null;
    setPromptSeg(null);
  }

  function dismissPrompt() {
    // The engine marks a segment prompted once; hiding the button
    // locally is enough, it will not re-fire for this pass.
    promptSegRef.current = null;
    setPromptSeg(null);
  }

  /* ---------------- Keyboard shortcuts (arm134) ----------------
     S skips the segment under the playhead; M opens Live Mark.
     The audit against everything that already owns keys:
     - Live Mark's dock (components/MarkDock) listens for
       Escape, Ctrl+Enter, I and O (capture), [ and ] (nudge),
       , and . (frame step), and P (preview). None of those is
       S or M, and this handler stands down entirely while
       marking is open, so the two maps never compete.
     - The seek slider owns its arrows, Home, and End through
       its own key handler; the video toggles play on click;
       the controls are buttons. None of them uses letters.
     - Modifier combos (Ctrl, Cmd, Alt) always pass through,
       and so does any keystroke aimed at a text field, the
       same typing guard the dock uses. */

  function skipByKey() {
    const v = videoRef.current;
    if (!v || !engineRef.current) return;
    // A prompt on screen is the current segment asking: S is
    // its button, with the button's exact behavior.
    if (promptSeg) {
      confirmPrompt();
      return;
    }
    const t = v.currentTime;
    const segs = engineRef.current.getSegments();
    const seg =
      segs.find((s) => t >= s.start && t < s.end) ||
      segs.find((s) => t >= s.promptStart && t < s.promptEnd);
    if (!seg) return;
    v.currentTime = engineRef.current.confirmSkip(
      seg,
      streamingRef.current && !streamCompleteRef.current ? null : v.duration || null,
    );
  }

  const [keyHint, setKeyHint] = useState(false);
  const keyHintTimer = useRef<number | null>(null);

  function dismissKeyHint() {
    setKeyHint(false);
    try {
      localStorage.setItem('ih-key-hint-v1', '1');
    } catch {
      /* private mode: the chip may show again next time */
    }
    if (keyHintTimer.current) {
      clearTimeout(keyHintTimer.current);
      keyHintTimer.current = null;
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (latest.current.view.kind !== 'watch') return;
      if (latest.current.markingOpen) return;
      const k = e.key;
      if (k === 's' || k === 'S') {
        e.preventDefault();
        latest.current.skipByKey();
        dismissKeyHint();
      } else if (k === 'm' || k === 'M') {
        e.preventDefault();
        latest.current.openMark();
        dismissKeyHint();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The hint chip: the first watch visit on a desktop (fine
  // pointer, room for a keyboard) shows it once, over the
  // picture's lower left, and it dismisses itself after a few
  // seconds or on the first use of either key. Touch devices
  // never see it; the keys are a desktop affordance.
  useEffect(() => {
    if (view.kind !== 'watch') return;
    let seen = true;
    try {
      seen = !!localStorage.getItem('ih-key-hint-v1');
    } catch {
      seen = true;
    }
    if (seen) return;
    const desktop =
      window.matchMedia && window.matchMedia('(min-width: 900px) and (pointer: fine)').matches;
    if (!desktop) return;
    setKeyHint(true);
    keyHintTimer.current = window.setTimeout(dismissKeyHint, 6500);
    return () => {
      if (keyHintTimer.current) clearTimeout(keyHintTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.kind]);

  /* ---------------- Live Mark (arm132) ---------------- */

  function showMarkToast(text: string, action?: { label: string; fn: () => void }) {
    if (markToastTimer.current) clearTimeout(markToastTimer.current);
    setMarkToast({ text, actionLabel: action?.label, action: action?.fn, key: Date.now() });
    markToastTimer.current = setTimeout(() => setMarkToast(null), 6000);
  }

  function openMark(preselectLabel?: string, fresh = false) {
    const v = videoRef.current;
    const target = currentTargetRef.current;
    if (!v || !target) return;
    if (!Number.isFinite(v.duration) || v.duration <= 0) {
      showMarkToast('This stream does not report a total length, so timings cannot be marked on it.');
      return;
    }
    if (markSession.status === 'unknown') {
      void fetchSession().then((s) =>
        setMarkSession({ status: s.authenticated ? 'authed' : 'guest' }),
      );
    }
    const vid = videoIdOf(target);
    setInviteGoneVid(vid);
    // Phase 2: an episode can hold several drafts. A plain open
    // resumes the most recent one; a fresh open (Mark another)
    // starts a parallel draft beside the ones already saved.
    const drafts = listMarkDrafts(localStorage, vid);
    setMarkDrafts(drafts);
    if (!fresh && drafts.length) {
      const latest = drafts[drafts.length - 1];
      setRestoredDraft(null);
      setMark({ phase: draftComplete(latest) ? 'adjust' : 'capture', draft: latest });
      return;
    }
    setMark({
      phase: 'capture',
      draft: { id: newMarkDraftId(), label: preselectLabel || 'Intro', start: null, end: null },
    });
  }

  function handleMarkDraftChange(d: MarkDraft) {
    const target = currentTargetRef.current;
    setMarkFeedback(null);
    if (!target) {
      setMark((m) => (m ? { ...m, draft: d } : m));
      return;
    }
    const stored = upsertMarkDraft(localStorage, videoIdOf(target), d);
    setMark((m) => (m ? { ...m, draft: stored } : m));
    if (stored.start !== null || stored.end !== null) {
      setMarkDrafts(listMarkDrafts(localStorage, videoIdOf(target)));
    }
  }

  /** Switch the sheet to another of this episode's drafts. The
   * outgoing draft is already saved (every change upserts). */
  function switchMarkDraft(d: StoredMarkDraft) {
    setMarkFeedback(null);
    setMark({ phase: draftComplete(d) ? 'adjust' : 'capture', draft: d });
  }

  /** Start a parallel draft beside the saved ones (the sheet's
   * New draft, and the post-submit Mark another in openMark). */
  function newMarkDraft() {
    const current = markRef.current;
    setMarkFeedback(null);
    setMark({
      phase: 'capture',
      draft: {
        id: newMarkDraftId(),
        label: current?.draft.label || 'Intro',
        start: null,
        end: null,
      },
    });
  }

  function discardMark() {
    const target = currentTargetRef.current;
    const current = markRef.current;
    if (!current) return;
    const snapshot = current.draft;
    // Phase 2: discard removes the active draft only; the
    // episode's other drafts stay, and the sheet moves to the
    // most recent of them (or closes when none remain).
    if (target && snapshot.id) {
      removeMarkDraft(localStorage, videoIdOf(target), snapshot.id);
    }
    const remaining = target ? listMarkDrafts(localStorage, videoIdOf(target)) : [];
    setMarkDrafts(remaining);
    if (snapshot.start !== null || snapshot.end !== null) {
      showMarkToast('Draft discarded', {
        label: 'Undo',
        fn: () => {
          if (target) {
            const restored = upsertMarkDraft(localStorage, videoIdOf(target), snapshot);
            setMarkDrafts(listMarkDrafts(localStorage, videoIdOf(target)));
            setMark({
              phase: draftComplete(restored) ? 'adjust' : 'capture',
              draft: restored,
            });
          }
        },
      });
    }
    if (remaining.length) {
      const latest = remaining[remaining.length - 1];
      setRestoredDraft(null);
      setMark({ phase: draftComplete(latest) ? 'adjust' : 'capture', draft: latest });
    } else {
      setRestoredDraft(null);
      setMark(null);
    }
  }

  function useTheirs(seg: SegmentSpan) {
    const target = currentTargetRef.current;
    const current = markRef.current;
    if (target && current?.draft.id) {
      removeMarkDraft(localStorage, videoIdOf(target), current.draft.id);
    }
    const remaining = target ? listMarkDrafts(localStorage, videoIdOf(target)) : [];
    setMarkDrafts(remaining);
    setRestoredDraft(remaining[remaining.length - 1] ?? null);
    setMark(null);
    const v = videoRef.current;
    if (v) v.currentTime = seg.start;
  }

  function startPreview(seg: { start: number; end: number; label: string }) {
    const v = videoRef.current;
    if (!v) return;
    engineRef.current!.previewOnce(seg);
    v.currentTime = Math.max(0, seg.start - 3);
    void v.play()?.catch(() => {});
  }

  function undoPreview() {
    const v = videoRef.current;
    if (v && previewToast) v.currentTime = previewToast.from;
    if (previewToastTimer.current) clearTimeout(previewToastTimer.current);
    setPreviewToast(null);
  }

  function guestSignIn() {
    const target = currentTargetRef.current;
    const m = markRef.current;
    if (!target || !m) return;
    const d = upsertMarkDraft(localStorage, videoIdOf(target), m.draft);
    setMarkResume(localStorage, videoIdOf(target), Date.now(), d.id);
    saveContributeDraft({
      imdbId: target.imdbId,
      season: target.season,
      episode: target.episode,
      label: d.label,
      start: d.start ?? undefined,
      end: d.end ?? undefined,
    });
    window.location.href = '/login?returnTo=' + encodeURIComponent('/play.html');
  }

  async function submitMark() {
    const target = currentTargetRef.current;
    const v = videoRef.current;
    const m = markRef.current;
    if (!target || !m || markSending) return;
    const draft = m.draft;
    if (!draftComplete(draft) || draft.start === null || draft.end === null) return;
    if (markSession.status === 'guest') return;
    if (streamState === 'converting') return;
    // The chip's direct submit obeys the same local duplicate
    // rule as the sheet: on a duplicate, open the sheet, where
    // the block explains itself and Submit is not offered.
    const spans = engineRef
      .current!.getSegments()
      .map((s) => ({ label: s.label, start: s.start, end: s.end }));
    if (evaluateDraft(draft, spans)?.kind === 'duplicate') {
      setMark({ phase: 'adjust', draft });
      return;
    }
    setMarkSending(true);
    setMarkFeedback(null);
    const duration =
      v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null;
    const res = await submitSegmentSession({
      imdbID: target.imdbId,
      season: target.season,
      episode: target.episode,
      start: draft.start,
      end: draft.end,
      label: draft.label,
      sourceDuration: duration,
    });
    setMarkSending(false);
    const vid = videoIdOf(target);
    if (res.kind === 'stored') {
      mineRef.current = [
        ...mineRef.current,
        { start: draft.start, end: draft.end, label: draft.label, referenceDuration: duration },
      ];
      engineRef.current!.setLocalSegments(mineRef.current);
      setUiSegments(engineRef.current!.getSegments());
      // Only the submitted draft leaves the store (Phase 2);
      // the episode's other drafts stay for later.
      if (draft.id) removeMarkDraft(localStorage, vid, draft.id);
      const remaining = listMarkDrafts(localStorage, vid);
      setMarkDrafts(remaining);
      setRestoredDraft(remaining[remaining.length - 1] ?? null);
      setMark(null);
      markBuzz([15, 40, 15]);
      const label = draft.label;
      showMarkToast(
        label +
          ' submitted, ' +
          fmtTenths(draft.start) +
          ' to ' +
          fmtTenths(draft.end) +
          '. It skips for you now and goes to review for everyone else.',
        { label: 'Mark another', fn: () => openMark(label, true) },
      );
    } else if (res.kind === 'duplicate') {
      // The local check raced a segment that landed moments
      // earlier. The existing one already serves; refresh and
      // say so.
      if (draft.id) removeMarkDraft(localStorage, vid, draft.id);
      const remaining = listMarkDrafts(localStorage, vid);
      setMarkDrafts(remaining);
      setRestoredDraft(remaining[remaining.length - 1] ?? null);
      setMark(null);
      showMarkToast('That timing is already on file. Thanks for checking it.');
      if (v && Number.isFinite(v.duration) && v.duration > 0) {
        segmentsLoadedForRef.current = '';
        void setupSegments(v.duration);
      }
    } else if (res.kind === 'invalid') {
      setMark({ phase: 'adjust', draft });
      setMarkFeedback({ kind: 'invalid', message: res.error, at: Date.now() });
    } else if (res.kind === 'rate') {
      setMarkFeedback({ kind: 'rate', at: Date.now() });
    } else if (res.kind === 'auth') {
      setMarkSession({ status: 'guest' });
      setMarkFeedback({ kind: 'auth', at: Date.now() });
    } else {
      showMarkToast('Could not send. Your draft is saved here.');
      setMarkFeedback({ kind: 'network', at: Date.now() });
    }
  }

  /**
   * The absence action (Phase 2): "this episode has no intro",
   * sent through the same session door with the absent shape.
   * The draft's captured points are set aside, never deleted:
   * the draft stays in the store whatever the answer, and Back
   * in the sheet restores the timing flow untouched.
   */
  async function submitAbsence() {
    const target = currentTargetRef.current;
    const m = markRef.current;
    if (!target || !m || absenceSending) return;
    if (markSession.status === 'guest') return;
    const label = m.draft.label;
    setAbsenceSending(true);
    setMarkFeedback(null);
    const res = await submitAbsenceSession({
      imdbID: target.imdbId,
      season: target.season,
      episode: target.episode,
      label,
    });
    setAbsenceSending(false);
    if (res.kind === 'stored') {
      setMyAbsences((prev) => [...prev.filter((a) => a.label !== label), { label }]);
      setMark(null);
      showMarkToast(
        'Noted. This episode is marked as having no ' +
          label.toLowerCase() +
          ', pending review.',
      );
    } else if (res.kind === 'conflict' || res.kind === 'invalid') {
      // The server's message is written for humans; show it
      // plainly in the confirm row and keep the sheet open.
      setMarkFeedback({ kind: 'absence', message: res.error, at: Date.now() });
    } else if (res.kind === 'rate') {
      setMarkFeedback({ kind: 'rate', at: Date.now() });
    } else if (res.kind === 'auth') {
      setMarkSession({ status: 'guest' });
      setMarkFeedback({ kind: 'auth', at: Date.now() });
    } else {
      showMarkToast('Could not send. Your draft is saved here.');
      setMarkFeedback({ kind: 'network', at: Date.now() });
    }
  }

  /**
   * Series apply (Phase 3, spec 8.4): a deliberate action on a
   * timing this viewer just submitted ("This timing fits the
   * whole series" on its skip-list row). Opening it only loads
   * the show's episode list; the confirm sheet names every
   * episode the series timing would cover, and nothing is sent
   * until Apply is pressed there. The send rides the door the
   * server already had: the same POST /api/submit with
   * applyToSeries set, stored as one series timing and held
   * for review before it serves. Cancelling sends nothing, and
   * the action is offered nowhere else: never suggested, never
   * a default.
   */
  function openSeriesApply(seg: EngineSegment) {
    const target = currentTargetRef.current;
    if (!target) return;
    setSeriesApply({
      seg: { label: seg.label, start: seg.start, end: seg.end },
      refDuration: seg.referenceDuration ?? null,
      status: 'loading',
      groups: [],
      total: 0,
      sending: false,
      note: null,
    });
    void (async () => {
      const show = await fetchShowEpisodes(target.imdbId).catch(() => null);
      setSeriesApply((cur) => {
        if (!cur) return cur;
        if (!show) return { ...cur, status: 'error' };
        const groups = groupEpisodesBySeason(show.episodes);
        return { ...cur, status: 'ready', groups, total: countEpisodeGroups(groups) };
      });
    })();
  }

  async function confirmSeriesApply() {
    const target = currentTargetRef.current;
    const cur = seriesApply;
    if (!target || !cur || cur.sending || cur.status !== 'ready' || cur.total <= 1) return;
    setSeriesApply({ ...cur, sending: true, note: null });
    const res = await submitSegmentSession({
      imdbID: target.imdbId,
      season: target.season,
      episode: target.episode,
      start: cur.seg.start,
      end: cur.seg.end,
      label: cur.seg.label,
      sourceDuration: cur.refDuration,
      applyToSeries: true,
    });
    if (res.kind === 'stored') {
      setSeriesApply(null);
      showMarkToast(
        'Series timing sent for ' + target.showTitle + '. It goes to review before it serves.',
      );
    } else if (res.kind === 'duplicate') {
      setSeriesApply(null);
      showMarkToast(
        'A series ' +
          cur.seg.label +
          ' timing like this is already on file for ' +
          target.showTitle +
          '.',
      );
    } else if (res.kind === 'invalid') {
      setSeriesApply((c) => (c ? { ...c, sending: false, note: res.error } : c));
    } else if (res.kind === 'rate') {
      setSeriesApply((c) =>
        c
          ? {
              ...c,
              sending: false,
              note: 'Easy there, that is a lot of timings at once. Wait a few minutes, then send this one.',
            }
          : c,
      );
    } else if (res.kind === 'auth') {
      setSeriesApply((c) => (c ? { ...c, sending: false, note: 'Sign in to send this in.' } : c));
    } else {
      setSeriesApply((c) =>
        c ? { ...c, sending: false, note: 'Could not send. Nothing was applied.' } : c,
      );
    }
  }

  /* ---------------- addon management ---------------- */
  function addonsChanged() {
    invalidateSources();
    setAddonsVersion((v) => v + 1);
  }

  async function onAddAddon(url: string): Promise<string | null> {
    const rec = await addonStore.add(url);
    addonsChanged();
    if (rec.incompatibleReason) return rec.incompatibleReason;
    if (!rec.manifest) return 'The manifest could not be read.';
    return null;
  }

  /* ---------------- views ---------------- */
  const api: PlayerApi = {
    openShow: (imdbId: string) => setView({ kind: 'show', imdbId }),
    playEpisode: (t: PlayTarget, o?: { seekTo?: number }) => void playEpisode(t, o),
    openPicker: (t: PlayTarget) => void openPicker(t),
    playContinue: (e: ContinueEntry) =>
      void playEpisode(
        { imdbId: e.imdbId, season: e.season, episode: e.episode, showTitle: e.showTitle, poster: e.poster },
        { seekTo: e.positionSec },
      ),
    playCloudRow: (row: FileRow) => void playRowIntoPlayer(row),
    playLocalFile,
    refreshCloud: () => void scanCloud(),
  };

  const addonRecords = addonStore.list();
  const pillWarn = addonRecords.some((r) => r.incompatibleReason || addonStore.isPaused(r));
  const continueFor = (imdbId: string) => {
    const e = cwEntries.find((x) => x.imdbId === imdbId);
    return e ? { season: e.season, episode: e.episode, positionSec: e.positionSec } : null;
  };
  const watchedInSeason = (imdbId: string, season: number): Set<number> => {
    const s = new Set<number>();
    for (const e of cwEntries) {
      if (e.imdbId === imdbId && e.season === season && e.durationSec > 0 && e.positionSec / e.durationSec >= 0.9) {
        s.add(e.episode);
      }
    }
    return s;
  };

  return (
    <div className="wrap">
      <div className="topbar">
        <button className="backLink" onClick={() => setView({ kind: 'home' })} title="Back to the player library">
          ← Library
        </button>
        <div className="searchBox">
          <input
            type="text"
            data-ih-search
            placeholder="Search any show"
            value={query}
            // Preact has no React-style change synthesis: onChange is
            // the native change event, which fires on blur, not per
            // keystroke. onInput keeps the search live while typing.
            onInput={(e) => setQuery(e.currentTarget.value)}
            onFocus={() => results.length && setSearchOpen(true)}
            onBlur={() => setTimeout(() => setSearchOpen(false), 200)}
          />
          {searchOpen && (results.length > 0 || searchFailed) && (
            <div className="searchResults">
              {searchFailed && !results.length && (
                <p className="searchNote">Search is unavailable right now. Try again in a moment.</p>
              )}
              {searchPartial && results.length > 0 && (
                <p className="searchNote">One search source did not answer, so this list may be incomplete.</p>
              )}
              {results.map((r) => (
                <button
                  key={r.imdbId}
                  className="searchRow"
                  onClick={() => {
                    setSearchOpen(false);
                    setQuery('');
                    setView({ kind: 'show', imdbId: r.imdbId });
                  }}
                >
                  {r.poster ? (
                    <img
                      src={r.poster}
                      alt=""
                      onError={(ev) => {
                        (ev.target as HTMLImageElement).style.display = 'none';
                      }}
                    />
                  ) : (
                    <span className="ph" />
                  )}
                  <span className="searchRowMain">
                    <span>{r.title}</span>
                    <small>
                      {r.year || ''} {r.type === 'movie' ? '· Movie' : '· Series'}
                    </small>
                  </span>
                  {r.coverage && (
                    <span className="badge">
                      {r.coverage.episodesWithSkips}/{r.coverage.episodesTracked} eps
                    </span>
                  )}
                  {r.inCatalog === false && <span className="badge">No skips yet</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <label className="btn" style={{ cursor: 'pointer' }}>
          Open file
          <input
            type="file"
            accept="video/*,.mkv,.ts,.m2ts"
            className="fileControl"
            onChange={(ev) => {
              const f = ev.currentTarget.files && ev.currentTarget.files[0];
              if (f) playLocalFile(f);
              ev.currentTarget.value = '';
            }}
          />
        </label>
        <button className="pill" onClick={() => setView({ kind: 'settings' })} title="Source and settings">
          <span
            className={
              'dot ' +
              (connect.connected || (addonRecords.length > 0 && !pillWarn) ? 'ok' : 'warn')
            }
          />
          {connect.connected ? providerName(connect.provider) : 'No media source'}
          {' · '}
          {addonRecords.length
            ? addonRecords.length + (addonRecords.length === 1 ? ' addon' : ' addons')
            : 'No addon'}
        </button>
      </div>

      {view.kind === 'home' && (
        <Home
          api={api}
          continueWatching={cwEntries}
          cloudMatches={cloudMatches}
          unsortedRows={unsortedRows}
          cloudKnown={cloudKnown}
          connected={connect.connected}
          busyKey={busyKey}
          onPaste={onPasteAdd}
          onPlayRow={(row, rowKey) => {
            setBusyKey(rowKey);
            void playRowIntoPlayer(row).finally(() => setBusyKey(null));
          }}
        />
      )}
      {view.kind === 'show' && (
        <ShowPage
          key={view.imdbId + ':' + addonsVersion}
          api={api}
          imdbId={view.imdbId}
          cloudMatches={cloudMatches}
          probeBadges={probeBadges}
          cloudConnected={connect.connected}
          onConnectRequest={() => setConnectOpen(true)}
          continueFor={continueFor}
          watchedInSeason={watchedInSeason}
          initialSeason={deepFocus?.season ?? null}
          focusEpisode={deepFocus?.episode ?? null}
        />
      )}
      {view.kind === 'settings' && (
        <div>
          <button className="backLink" onClick={() => setView({ kind: 'home' })}>
            ← Home
          </button>
          <SettingsPanel
            connectPanel={connect.panel}
            addons={addonRecords}
            addonPaused={(rec) => addonStore.isPaused(rec)}
            onAddAddon={onAddAddon}
            onRemoveAddon={(id) => {
              void addonStore.remove(id).then(addonsChanged);
            }}
            onMoveAddon={(id, dir) => {
              void addonStore.move(id, dir).then(addonsChanged);
            }}
            onRetryAddon={(id) => {
              const rec = addonStore.list().find((r) => r.id === id);
              if (rec) void addonStore.refreshManifest(rec).then(addonsChanged);
            }}
            autoSkip={autoSkip}
            onAutoSkip={(on) => {
              setAutoSkip(on);
              engineRef.current!.autoSkip = on;
              void saveAutoskipPref(on);
            }}
            allow4k={allow4k}
            onAllow4k={(on) => {
              setAllow4k(on);
              void (async () => {
                const s = await loadPlayerSettings(kv);
                await savePlayerSettings(kv, { ...s, allow4k: on });
              })();
            }}
            haptics={haptics}
            onHaptics={(on) => {
              setHaptics(on);
              setMarkHapticsEnabled(on);
              void (async () => {
                const s = await loadPlayerSettings(kv);
                await savePlayerSettings(kv, { ...s, haptics: on });
              })();
            }}
          />
        </div>
      )}

      <div style={{ display: view.kind === 'watch' ? 'block' : 'none' }}>
        <button
          className="backLink"
          onClick={() => {
            videoRef.current?.pause();
            if (watchTarget) setView({ kind: 'show', imdbId: watchTarget.imdbId });
            else setView({ kind: 'home' });
          }}
        >
          {watchTarget ? '← Back to ' + watchTarget.showTitle : '← Library'}
        </button>
        {watchTarget && (
          <h2 className="watchTitle">
            {watchTarget.showTitle} · S{watchTarget.season} E{watchTarget.episode}
          </h2>
        )}
        <div className="playerWrap" ref={playerWrapRef}>
          <video
            ref={videoRef}
            playsInline
            onClick={() => {
              const v = videoRef.current;
              if (!v) return;
              if (v.paused) void v.play()?.catch(() => {});
              else v.pause();
            }}
          />
          {undoToast && (
            <div className="undoToast">
              <span>{skipToastText(undoToast.seg.label)}</span>
              <button onClick={undoSkip}>Undo</button>
            </div>
          )}
          {promptSeg && (
            <>
              <button className="promptBtn" onClick={confirmPrompt}>
                {skipPromptText(promptSeg.seg.label, promptSeg.seg.start)}
              </button>
              <button className="promptDismiss" onClick={dismissPrompt} title="Dismiss">
                ×
              </button>
            </>
          )}
          <PlayerControls
            videoRef={videoRef}
            wrapRef={playerWrapRef}
            segments={uiSegments.map((s) => ({
              label: s.label,
              start: s.start,
              end: s.end,
              cls: s.mine ? 'mine' : undefined,
            }))}
            converting={streamState === 'converting'}
            markAvailable={!!watchTarget}
            onMark={() => (mark ? setMark(null) : openMark())}
            pinned={!!mark}
            draftSeg={
              mark && mark.draft.start !== null
                ? { label: mark.draft.label, start: mark.draft.start, end: mark.draft.end }
                : null
            }
            otherDraftSegs={markDrafts
              .filter((d) => d.id !== mark?.draft.id && d.start !== null)
              .map((d) => ({ label: d.label, start: d.start as number, end: d.end }))}
          />
          {markToast && (
            <div className="undoToast markToast" key={markToast.key}>
              <span>{markToast.text}</span>
              {markToast.actionLabel && (
                <button
                  onClick={() => {
                    const fn = markToast.action;
                    setMarkToast(null);
                    if (markToastTimer.current) clearTimeout(markToastTimer.current);
                    fn?.();
                  }}
                >
                  {markToast.actionLabel}
                </button>
              )}
            </div>
          )}
          {previewToast && (
            <div className="undoToast">
              <span>
                {previewToast.off
                  ? 'That is the skip you are about to send.'
                  : skipToastText(previewToast.seg.label)}
              </span>
              <button onClick={undoPreview}>Undo</button>
            </div>
          )}
          {keyHint && !mark && (
            <div className="keyHint" role="status">
              <span>
                <kbd>S</kbd> Skip
              </span>
              <span aria-hidden="true">·</span>
              <span>
                <kbd>M</kbd> Mark
              </span>
            </div>
          )}
          {mark && watchTarget && (
            <MarkDock
              videoRef={videoRef}
              target={watchTarget}
              phase={mark.phase}
              draft={mark.draft}
              session={markSession}
              converting={streamState === 'converting'}
              existing={uiSegments.map((s) => ({
                label: s.label,
                start: s.start,
                end: s.end,
                mine: s.mine,
                suppressed: s.mode === 'suppressed',
              }))}
              chapters={(probeChaptersRef.current ?? []).map((c) => c.start)}
              drafts={markDrafts}
              sending={markSending}
              absenceSending={absenceSending}
              feedback={markFeedback}
              previewFired={previewFired}
              onDraftChange={handleMarkDraftChange}
              onPhase={(p) => setMark((m) => (m ? { ...m, phase: p } : m))}
              onClose={() => setMark(null)}
              onSubmit={() => void submitMark()}
              onSubmitAbsence={() => void submitAbsence()}
              onDiscard={discardMark}
              onSwitchDraft={switchMarkDraft}
              onNewDraft={newMarkDraft}
              onGuestSignIn={guestSignIn}
              onPreview={startPreview}
              onPreviewCancel={() => engineRef.current!.disarmPreview()}
              onUseTheirs={useTheirs}
              notify={(text) => showMarkToast(text)}
            />
          )}
          {seriesApply && watchTarget && (
            <SeriesApplyDock
              showTitle={watchTarget.showTitle}
              seg={seriesApply.seg}
              status={seriesApply.status}
              groups={seriesApply.groups}
              total={seriesApply.total}
              sending={seriesApply.sending}
              note={seriesApply.note}
              onConfirm={() => void confirmSeriesApply()}
              onCancel={() => setSeriesApply(null)}
            />
          )}
          {needsTap && (
            <button
              type="button"
              className="tapPlay"
              onClick={() => {
                const vv = videoRef.current;
                if (vv) void vv.play().catch(() => {});
                setNeedsTap(false);
              }}
            >
              <span className="tapDisc">
                <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
              </span>
              <span className="tapLabel">Tap to play</span>
            </button>
          )}
          {overlayActive && (
            <div
              className="overlayState"
              aria-live="polite"
              style={
                watchTarget?.poster
                  ? {
                      backgroundImage:
                        'linear-gradient(180deg, rgba(10,8,4,0.80), rgba(10,8,4,0.90)), url(' +
                        JSON.stringify(watchTarget.poster) +
                        ')',
                      backgroundSize: 'cover',
                      backgroundPosition: 'center',
                    }
                  : undefined
              }
            >
              <div className="overlaySpinner" aria-hidden="true" />
              <p className="overlayMain">
                {convertUi
                  ? 'Converting in your browser, playing as it converts'
                  : 'Looking for a version your browser can play'}
              </p>
              {(overlayLine || activity.length > 0) && (
                <p className="overlaySub">
                  {overlayLine
                    ? overlayLine.label +
                      ' · ' +
                      overlayLine.stage
                    : activity[activity.length - 1].replace(/^\d+s · /, '')}
                  {overlayLine && <span aria-hidden="true">
                    {' · ' + Math.max(0, Math.round((Date.now() - (playStartedAtRef.current || Date.now())) / 1000)) + 's'}
                  </span>}
                </p>
              )}
              {convertUi && (
                <div className="overlayHairline" aria-hidden="true">
                  <i style={{ width: Math.max(2, Math.round(convertUi.fraction * 100)) + '%' }} />
                </div>
              )}
            </div>
          )}
        </div>
        {nowPlaying && <p className="nowPlaying">{nowPlaying}</p>}
        {!overlayActive && <StatusLine status={watchStatus} />}
        {!overlayActive && convertUi && (
          <div className="convertCard" role="status">
            <p className="convertTitle">
              Converting {convertUi.label} in your browser: {Math.max(1, Math.round(convertUi.fraction * 100))}%
            </p>
            <div className="convertBar">
              <div
                className="convertBarFill"
                style={{ width: Math.max(2, Math.round(convertUi.fraction * 100)) + '%' }}
              />
            </div>
            <p className="convertHint">
              The converted copy plays on its own when this finishes. Nothing is uploaded. Keep this page open while it works.
            </p>
          </div>
        )}
        {activity.length > 0 && (
          <details
            className="activityPanel"
            open={activityOpen}
            onToggle={(e) => setActivityOpen((e.target as HTMLDetailsElement).open)}
          >
            <summary>What the player is doing</summary>
            <ol ref={activityListRef}>
              {activity.map((a, i) => (
                <li key={i}>{a}</li>
              ))}
            </ol>
          </details>
        )}

        {eToast && (
          <div className="panelNote warn">
            <strong>{COPY_E_TITLE}</strong>
            <p>{copyEExpanded({ fileDurationSec: eToast.fileSec, referenceDurationSec: eToast.refSec })}</p>
            <div className="row">
              <button
                className="btn"
                onClick={() => {
                  const v = videoRef.current;
                  if (v) {
                    v.currentTime = engineRef.current!.confirmSkip(eToast.seg, v.duration || null);
                  }
                  setEToast(null);
                }}
              >
                {COPY_E_ACTIONS(eToast.seg.start)[0]}
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  for (const s of engineRef.current!.getSegments()) {
                    if (s.reason === 'band') engineRef.current!.hide(s);
                  }
                  setUiSegments(engineRef.current!.getSegments());
                  setEToast(null);
                }}
              >
                {COPY_E_ACTIONS(eToast.seg.start)[1]}
              </button>
            </div>
          </div>
        )}

        {panelB && (
          <div className="panelNote">
            <p>{panelB.text}</p>
            <div className="row">
              <button className="btn" onClick={() => setAddonOpen(true)}>
                {COPY_B_ACTIONS[0]}
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  setPanelB(null);
                  if (watchTarget) void playEpisode(watchTarget);
                }}
              >
                {COPY_B_ACTIONS[1]}
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  const el = document.getElementById('skipListCard');
                  if (el) el.scrollIntoView({ behavior: 'smooth' });
                }}
              >
                {COPY_B_ACTIONS[2]}
              </button>
            </div>
          </div>
        )}

        {panelC && (
          <div className="panelNote warn">
            <p>{copyCUnplayable(panelC.count, panelC.kinds)}</p>
            {panelC.tbPlan && (
              <p>TorBox can convert files like these into a stream this browser can play, but conversion needs a TorBox Pro plan.</p>
            )}
            {panelC.convertNote && <p>{panelC.convertNote}</p>}
            {panelC.needsAuth && (
              <div className="needsCard">
                <p>
                  <strong>What is needed:</strong>{' '}
                  {panelC.needsAuth === 'addon'
                    ? 'TorBox refused the key inside your addon link, so the player could not fetch a readable copy of any stream. Link TorBox once and the player will use your current key instead.'
                    : 'TorBox refused your linked key, so the player could not fetch a readable copy of any stream. Re-link TorBox and try again.'}
                </p>
                <div className="row">
                  <button className="btn" onClick={() => setConnectOpen(true)}>
                    Link TorBox
                  </button>
                </div>
              </div>
            )}
            <p className="note">{COPY_C_LINK_WARNING}</p>
            <div className="row">
              <button
                className="btn"
                onClick={() => {
                  const withUrl = panelC.ranked.find((r) => r.candidate.url);
                  if (withUrl && withUrl.candidate.url) {
                    void navigator.clipboard?.writeText(withUrl.candidate.url).catch(() => {});
                  }
                }}
              >
                {COPY_C_ACTIONS(panelC.count)[0]}
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  if (watchTarget) setPicker({ target: watchTarget, loading: false, ranked: panelC.ranked });
                }}
              >
                {COPY_C_ACTIONS(panelC.count)[1]}
              </button>
            </div>
          </div>
        )}

        {panelD && (
          <div className="panelNote">
            <p>
              {copyDCaching({
                service: panelD.service,
                pct: panelD.pct,
                speed: panelD.speedBps !== null ? fmtSize(panelD.speedBps) + '/s' : null,
                eta: panelD.etaSec !== null ? fmtTime(panelD.etaSec) : null,
              })}
            </p>
            <div className="row">
              <button
                className="btn"
                onClick={() => setPanelD((d) => (d ? { ...d, notify: true } : d))}
              >
                {COPY_D_ACTIONS[0]}
                {panelD.notify ? ' (on)' : ''}
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  const t = panelD.target;
                  setPanelD(null);
                  void playEpisode(t);
                }}
              >
                {COPY_D_ACTIONS[1]}
              </button>
            </div>
          </div>
        )}

        {blockedPlay && !nowPlaying && (
          <div className="panelNote">
            <p>
              Nothing is playing yet. S{blockedPlay.season} E{blockedPlay.episode} of {blockedPlay.showTitle}{' '}
              starts as soon as it has a source:
            </p>
            <div className="row">
              <label className="btn primary" style={{ cursor: 'pointer' }}>
                Open a local file
                <input
                  type="file"
                  accept="video/*,.mkv,.ts,.m2ts"
                  className="fileControl"
                  onChange={(ev) => {
                    const f = ev.currentTarget.files && ev.currentTarget.files[0];
                    if (f) playLocalFile(f);
                    ev.currentTarget.value = '';
                  }}
                />
              </label>
              <button
                className="btn"
                onClick={() => {
                  pendingPlayRef.current = { target: blockedPlay, opts: undefined };
                  setAddonOpen(true);
                }}
              >
                Use a stream addon
              </button>
              <button
                className="btn"
                onClick={() => {
                  pendingPlayRef.current = { target: blockedPlay, opts: undefined };
                  setConnectOpen(true);
                }}
              >
                Link a cloud source
              </button>
            </div>
          </div>
        )}

        <div className="row watchActions">
          <button className="btn ghost" onClick={() => watchTarget && void openPicker(watchTarget)}>
            Wrong file? Switch source
          </button>
          {hasNext && (
            <button className="btn ghost" onClick={() => void switchToNext()}>
              Next episode{nextReady ? ' (ready)' : ''}
            </button>
          )}
          {bingeNote && videoStarted && !convertUi && streamState !== 'converting' && (
            <span className="bingeNote">{bingeNote}</span>
          )}
        </div>

        {watchTarget && restoredDraft && !mark && (
          <div className="row markRestore">
            <span>Unsubmitted draft: {draftSummary(restoredDraft)}.</span>
            <button
              className="btn ghost"
              onClick={() => {
                setRestoredDraft(null);
                setMark({
                  phase: draftComplete(restoredDraft) ? 'adjust' : 'capture',
                  draft: restoredDraft,
                });
              }}
            >
              Resume
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                removeMarkDraft(localStorage, videoIdOf(watchTarget), restoredDraft.id);
                const remaining = listMarkDrafts(localStorage, videoIdOf(watchTarget));
                setMarkDrafts(remaining);
                setRestoredDraft(remaining[remaining.length - 1] ?? null);
              }}
            >
              Discard
            </button>
          </div>
        )}

        {watchTarget &&
          videoStarted &&
          uiSegments.length === 0 &&
          segsLoadedVid === videoIdOf(watchTarget) &&
          inviteGoneVid !== videoIdOf(watchTarget) && (
            <p className="markInvite">
              No timings for this episode yet. Watching it?{' '}
              <button type="button" className="backLink" onClick={() => openMark()}>
                Mark them
              </button>{' '}
              as you go.
              <button
                type="button"
                className="markInviteX"
                aria-label="Dismiss"
                onClick={() => setInviteGoneVid(videoIdOf(watchTarget))}
              >
                ×
              </button>
            </p>
          )}

        {watchTarget && (
          <div className="markTiming">
            {videoStarted || nowPlaying ? (
              <div className="row">
                <span>Add a skip timing for this episode</span>
                <button
                  className="btn"
                  onClick={() => {
                    playerWrapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    openMark();
                  }}
                >
                  Mark it in the player
                </button>
              </div>
            ) : (
              <div className="panelNote">
                <p>
                  Link a source and play the episode, and you can mark timings right on the player,
                  no typing.
                </p>
                <div className="row">
                  <button
                    className="btn"
                    onClick={() => {
                      pendingPlayRef.current = { target: watchTarget };
                      setConnectOpen(true);
                    }}
                  >
                    Link a cloud source
                  </button>
                  <button
                    className="btn ghost"
                    onClick={() => {
                      pendingPlayRef.current = { target: watchTarget };
                      setAddonOpen(true);
                    }}
                  >
                    Use a stream addon
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {uiSegments.length > 0 && (
          <div className="card" id="skipListCard">
            <h3>Skips for this file</h3>
            {uiSegments.map((s, i) => (
              <div key={i} className="srcRow">
                <span>
                  {s.label} {fmtTime(s.start)} to {fmtTime(s.end)}
                </span>
                <span className="tag">
                  {s.mine
                    ? 'Yours · In review'
                    : s.mode === 'suppressed'
                    ? 'Held back'
                    : s.mode === 'full'
                      ? s.label === 'Credits' || s.label === 'Outro'
                        ? 'Asks first'
                        : autoSkip
                          ? 'Auto'
                          : 'Asks first'
                      : 'Button only'}
                </span>
                {s.mine && (
                  <button
                    type="button"
                    className="seriesApplyBtn"
                    onClick={() => openSeriesApply(s)}
                  >
                    This timing fits the whole series
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {myAbsences.length > 0 && (
          <div className="card">
            <h3>Reported for this episode</h3>
            {myAbsences.map((a) => (
              <div key={a.label} className="srcRow">
                <span>{a.label}: none reported</span>
                <span className="tag">In review</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {connectOpen && (
        <ConnectModal
          connectPanel={connect.panel}
          onLocalFile={(f) => {
            setConnectOpen(false);
            pendingPlayRef.current = null;
            pendingCandidateRef.current = null;
            playLocalFile(f);
          }}
          onUseAddon={() => {
            if (pendingCandidateRef.current) {
              pendingPlayRef.current = { target: pendingCandidateRef.current.target, opts: { seekTo: pendingSeekRef.current ?? undefined } };
              pendingCandidateRef.current = null;
            }
            setConnectOpen(false);
            setAddonOpen(true);
          }}
          onClose={() => {
            setConnectOpen(false);
            pendingPlayRef.current = null;
            pendingCandidateRef.current = null;
          }}
        />
      )}
      {addonOpen && (
        <AddonModal
          onAdd={async (url) => {
            const err = await onAddAddon(url);
            if (!err) {
              setAddonOpen(false);
              if (pendingPlayRef.current) {
                const p = pendingPlayRef.current;
                pendingPlayRef.current = null;
                void playEpisode(p.target, p.opts);
              }
            }
            return err;
          }}
          onCheckCloud={() => {
            setAddonOpen(false);
            void scanCloudAndResume();
          }}
          onClose={() => {
            setAddonOpen(false);
            pendingPlayRef.current = null;
          }}
        />
      )}
      {chooser && (
        <ChooserModal
          filename={chooser.filename}
          choices={chooser.choices}
          runtimeDemoted={chooser.runtimeDemoted}
          onPick={chooser.onPick}
          onClose={() => setChooser(null)}
        />
      )}
      {picker && (
        <SourcePickerModal
          target={picker.target}
          loading={picker.loading}
          ranked={picker.ranked}
          failures={pickerFailures}
          onPick={(entry) => void onPickerPick(entry)}
          onLocalFile={(f) => {
            setPicker(null);
            playLocalFile(f);
          }}
          onOverride={(t) => {
            setPicker(null);
            void playEpisode(t);
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}
