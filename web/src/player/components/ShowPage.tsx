/**
 * Show and season screen (SPEC v2 section 4): compact header,
 * season pills, the All | In Cloud | Has Skips filter, and compact
 * episode rows with concrete skip chips. Availability badges come
 * only from our database and one cached cloud call; addon probing
 * never happens here (the lazy probing rule, section 8). Probe
 * results cached from earlier plays may add a Stream badge.
 */
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { contributePageUrl, fetchShowEpisodes, posterForImdb, saveContributeDraft } from '../lib/player/catalog';
import type { EpisodeInfo, ShowEpisodes } from '../lib/player/types';
import type { ProbeBadge } from '../lib/player/state';
import { fmtTime } from '../lib/debrid/parse';
import type { CloudMatch, PlayTarget, PlayerApi } from './shared';
import { videoIdOf } from './shared';

interface ShowPageProps {
  api: PlayerApi;
  imdbId: string;
  cloudMatches: CloudMatch[];
  probeBadges: Record<string, ProbeBadge>;
  cloudConnected: boolean;
  onConnectRequest: () => void;
  continueFor: (imdbId: string) => { season: number; episode: number; positionSec: number } | null;
  watchedInSeason: (imdbId: string, season: number) => Set<number>;
  /** The Contribute hand-off (arm137): open on this season. */
  initialSeason?: number | null;
  /** The Contribute hand-off: light this episode up and scroll
   * it into view once the list renders. */
  focusEpisode?: number | null;
}

type Filter = 'all' | 'cloud' | 'skips';

function skipChips(ep: EpisodeInfo): ComponentChildren {
  // Three tiers, kept visually distinct: live timings (solid),
  // timings still in review (dashed, labeled), and none. A pending
  // timing must never render as if it were already serving.
  if (!ep.labels.length && !ep.live.length && !ep.inReview.length)
    return <span className="skipChip none">No skips</span>;
  const chips: ComponentChildren[] = [];
  for (const label of ep.live) {
    const t = ep.skipTimes ? ep.skipTimes[label] : undefined;
    chips.push(
      <span className="skipChip" key={label} title={t ? label + ', ' + fmtTime(t.end - t.start) + ' long' : label}>
        {label}
        {t ? ' ' + fmtTime(t.end - t.start) : ''}
      </span>,
    );
  }
  for (const label of ep.inReview) {
    if (ep.live.includes(label)) continue;
    chips.push(
      <span className="skipChip pending" key={'rev-' + label} title={label + ' timing is in review, not live yet'}>
        {label} · in review
      </span>,
    );
  }
  if (!chips.length) return <span className="skipChip none">No skips</span>;
  return chips;
}

export default function ShowPage(props: ShowPageProps) {
  const { api, imdbId } = props;
  const [show, setShow] = useState<ShowEpisodes | null>(null);
  const [poster, setPoster] = useState<string | null>(null);
  const [season, setSeason] = useState<number | null>(props.initialSeason ?? null);
  const [filter, setFilter] = useState<Filter>('all');
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let live = true;
    setShow(null);
    setPoster(null);
    setFailed(false);
    void fetchShowEpisodes(imdbId).then((s) => {
      if (!live) return;
      if (!s) {
        setFailed(true);
        return;
      }
      setShow(s);
      const seasons = [...new Set(s.episodes.map((e) => e.season))].sort((a, b) => a - b);
      const resume = props.continueFor(imdbId);
      // The Contribute hand-off names its season explicitly and
      // wins over the continue-watching resume.
      const wanted = props.initialSeason;
      setSeason(
        wanted !== null && wanted !== undefined && seasons.includes(wanted)
          ? wanted
          : resume && seasons.includes(resume.season)
            ? resume.season
            : seasons[0] ?? 1,
      );
    });
    void posterForImdb(imdbId).then((p) => {
      if (live) setPoster(p);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imdbId, reloadKey]);

  /* The Contribute hand-off: once the episode list renders,
   * bring the named episode into view (its row carries the
   * focus id and the lit-up class). */
  useEffect(() => {
    if (!show || !props.focusEpisode) return;
    const el = document.getElementById('ep-focus');
    if (el) el.scrollIntoView({ block: 'center' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show]);

  const cloudSet = useMemo(
    () => new Set(props.cloudMatches.filter((m) => m.imdbId === imdbId).map((m) => m.videoId)),
    [props.cloudMatches, imdbId],
  );
  const seasonIndex = useMemo(() => {
    const groups = new Map<number, EpisodeInfo[]>();
    let intros = 0;
    for (const ep of show?.episodes ?? []) {
      const group = groups.get(ep.season) ?? [];
      group.push(ep);
      groups.set(ep.season, group);
      if (ep.live.includes('Intro')) intros++;
    }
    return { groups, seasons: [...groups.keys()].sort((a, b) => a - b), intros };
  }, [show]);

  if (failed) {
    return (
      <div>
        <p className="status err">That show could not be loaded right now.</p>
        <div className="row">
          <button className="btn" onClick={() => setReloadKey((k) => k + 1)}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (!show)
    return (
      <div role="status" aria-label="Loading the show">
        <div className="showHead">
          <div className="skl sklPoster" style={{ width: 92 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="skl sklLine" style={{ width: '55%' }} />
            <div className="skl sklLine" style={{ width: '38%' }} />
            <div className="skl sklLine" style={{ width: '46%' }} />
          </div>
        </div>
        <div className="skl sklLine" style={{ width: '100%', marginTop: 22 }} />
        <div className="skl sklLine" style={{ width: '92%' }} />
        <div className="skl sklLine" style={{ width: '96%' }} />
      </div>
    );

  if (!show.episodes.length) {
    return (
      <div>
        <h2 style={{ fontSize: '1.3rem', margin: '2px 0 4px' }}>{show.title || imdbId}</h2>
        <p className="muted">
          {show.type === 'movie'
            ? 'This title is a movie. The player is built around series episodes, so there is nothing to play here yet.'
            : 'No episodes are listed for this title yet.'}
        </p>
      </div>
    );
  }

  const { groups, seasons, intros: withIntro } = seasonIndex;
  const activeSeason = season !== null && seasons.includes(season) ? season : seasons[0];
  const seasonEps = groups.get(activeSeason) ?? [];
  const resume = props.continueFor(imdbId);
  const watched = props.watchedInSeason(imdbId, activeSeason);

  const target = (ep: EpisodeInfo): PlayTarget => ({
    imdbId,
    season: ep.season,
    episode: ep.episode,
    showTitle: show.title || imdbId,
    poster,
  });

  const firstEp = show.episodes[0];
  const ctaTarget: PlayTarget | null = resume
    ? { imdbId, season: resume.season, episode: resume.episode, showTitle: show.title || imdbId, poster }
    : firstEp
      ? target(firstEp)
      : null;

  const visible = seasonEps.filter((ep) => {
    if (filter === 'cloud') return cloudSet.has(videoIdOf(target(ep)));
    if (filter === 'skips') return ep.segmentCount > 0;
    return true;
  });

  return (
    <div>
      <div className="showHead">
        {poster ? (
          <img src={poster} alt="" onError={() => setPoster(null)} />
        ) : (
          <div
            style={{
              width: 92,
              aspectRatio: '2/3',
              background: 'var(--panel2)',
              borderRadius: 10,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 8,
              textAlign: 'center',
              fontSize: '0.8rem',
              color: 'var(--muted)',
            }}
          >
            {show.title || imdbId}
          </div>
        )}
        <div>
          <h2 style={{ fontSize: '1.3rem', margin: '2px 0 4px' }}>{show.title || imdbId}</h2>
          <div className="muted">
            {show.inCatalog === false
              ? (show.year || '') + ' · Not in the IntroHater database yet'
              : (show.year || '') + ' · ' + show.totalSegments + ' skip segments in the database'}
          </div>
          <div style={{ marginTop: 6 }}>
            {show.inCatalog === false
              ? 'No skip data yet. Play an episode, then add its timing.'
              : withIntro + ' of ' + show.episodes.length + ' episodes have intro skips'}
          </div>
          {ctaTarget && (
            <div className="row" style={{ marginTop: 12 }}>
              <button
                className="btn primary"
                onClick={() => api.playEpisode(ctaTarget, resume ? { seekTo: resume.positionSec } : undefined)}
              >
                {resume ? `Resume S${resume.season} E${resume.episode}` : `Play S${firstEp.season} E${firstEp.episode}`}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="seasonPills">
        {seasons.map((s) => {
          const eps = groups.get(s)!;
          const anySkips = eps.some((e) => e.segmentCount > 0);
          const seen = props.watchedInSeason(imdbId, s).size;
          return (
            <button
              key={s}
              className={'pill' + (s === activeSeason ? ' active' : '') + (!anySkips ? ' mutedSeason' : '')}
              aria-pressed={s === activeSeason}
              onClick={() => setSeason(s)}
            >
              Season {s}
              {seen > 0 ? ` · ${seen}/${eps.length}` : ''}
            </button>
          );
        })}
      </div>

      <div className="filterLine">
        <button
          className={filter === 'all' ? 'active' : ''}
          aria-pressed={filter === 'all'}
          onClick={() => setFilter('all')}
        >
          All
        </button>
        <button
          className={filter === 'cloud' ? 'active' : ''}
          aria-pressed={filter === 'cloud'}
          onClick={() => setFilter('cloud')}
        >
          In Cloud
        </button>
        <button
          className={filter === 'skips' ? 'active' : ''}
          aria-pressed={filter === 'skips'}
          onClick={() => setFilter('skips')}
        >
          Has Skips
        </button>
        <span className="muted">
          {visible.length} episode{visible.length === 1 ? '' : 's'}
        </span>
      </div>

      <div>
        {visible.map((ep) => {
          const t = target(ep);
          const vid = videoIdOf(t);
          const badge = props.probeBadges[vid];
          return (
            <div
              className={'epRow' + (props.focusEpisode === ep.episode ? ' focusEp' : '')}
              id={props.focusEpisode === ep.episode ? 'ep-focus' : undefined}
              key={vid}
            >
              <button
                type="button"
                className="epPlay"
                aria-label={'Play S' + ep.season + ' E' + ep.episode + (ep.title ? ': ' + ep.title : '')}
                onClick={() => api.playEpisode(t)}
              >
                <span className="epNum">{ep.episode}</span>
                <span className="epMain">
                  <span>{ep.title || 'Episode ' + ep.episode}</span>
                  {ep.runtime ? <span className="muted">{fmtTime(ep.runtime)}</span> : null}
                  {skipChips(ep)}
                  {cloudSet.has(vid) && (
                    <span className="badge amber" title="A file in your cloud matches this episode. Playback is not guaranteed until it starts.">
                      In Cloud
                    </span>
                  )}
                  {badge && badge.hasStream && (
                    <span
                      className="badge"
                      title={
                        'A stream was found for this episode on ' +
                        new Date(badge.at).toLocaleDateString() +
                        '. Availability can change.'
                      }
                    >
                      Stream
                    </span>
                  )}
                  {watched.has(ep.episode) && <span className="badge">Watched</span>}
                </span>
                <span className="playChip">Play</span>
              </button>
              {!ep.live.includes('Intro') && (
                <a
                  className="addTiming"
                  href={contributePageUrl()}
                  target="_blank"
                  rel="noreferrer"
                  title="Add the intro timing for this episode"
                  onClick={() =>
                    saveContributeDraft({ imdbId, season: ep.season, episode: ep.episode, label: 'Intro' })
                  }
                >
                  Add timing
                </a>
              )}
              <button
                type="button"
                className="iconBtn"
                title="Sources"
                aria-label={'Sources for S' + ep.season + ' E' + ep.episode}
                onClick={() => api.openPicker(t)}
              >
                ...
              </button>
            </div>
          );
        })}
        {!visible.length && filter === 'cloud' && !props.cloudConnected && (
          <div className="panelNote">
            <p>No cloud source is linked, so nothing can match this filter yet.</p>
            <div className="row">
              <button className="btn" onClick={props.onConnectRequest}>
                Link a cloud source
              </button>
              <button className="btn ghost" onClick={() => setFilter('all')}>
                Show all episodes
              </button>
            </div>
          </div>
        )}
        {!visible.length && filter === 'cloud' && props.cloudConnected && (
          <p className="muted">No episodes from this season are in your cloud.</p>
        )}
        {!visible.length && filter === 'skips' && (
          <p className="muted">No episodes in this season have skip timings yet.</p>
        )}
        {!visible.length && filter === 'all' && <p className="muted">No episodes match this filter.</p>}
      </div>
    </div>
  );
}
