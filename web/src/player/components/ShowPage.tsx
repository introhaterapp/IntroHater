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
import { buildContributeUrl, fetchShowEpisodes, posterForImdb } from '../lib/player/catalog';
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
  continueFor: (imdbId: string) => { season: number; episode: number; positionSec: number } | null;
  watchedInSeason: (imdbId: string, season: number) => Set<number>;
}

type Filter = 'all' | 'cloud' | 'skips';

function skipChips(ep: EpisodeInfo): ComponentChildren {
  const labels = ep.live.length ? ep.live : ep.labels;
  if (!labels.length) return <span className="skipChip none">No skips</span>;
  return labels.map((label) => {
    const t = ep.skipTimes ? ep.skipTimes[label] : undefined;
    return (
      <span className="skipChip" key={label}>
        {label}
        {t ? ' ' + fmtTime(t.end - t.start) : ''}
      </span>
    );
  });
}

export default function ShowPage(props: ShowPageProps) {
  const { api, imdbId } = props;
  const [show, setShow] = useState<ShowEpisodes | null>(null);
  const [poster, setPoster] = useState<string | null>(null);
  const [season, setSeason] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setShow(null);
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
      setSeason(resume && seasons.includes(resume.season) ? resume.season : seasons[0] ?? 1);
    });
    void posterForImdb(imdbId).then((p) => {
      if (live) setPoster(p);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imdbId]);

  const cloudSet = useMemo(
    () => new Set(props.cloudMatches.filter((m) => m.imdbId === imdbId).map((m) => m.videoId)),
    [props.cloudMatches, imdbId],
  );

  if (failed) {
    return (
      <div>
        <p className="status err">That show could not be loaded right now.</p>
      </div>
    );
  }
  if (!show) return <p className="muted">Loading the show ...</p>;

  const seasons = [...new Set(show.episodes.map((e) => e.season))].sort((a, b) => a - b);
  const activeSeason = season !== null && seasons.includes(season) ? season : seasons[0];
  const seasonEps = show.episodes.filter((e) => e.season === activeSeason);
  const withIntro = show.episodes.filter((e) => e.live.includes('Intro')).length;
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
        {poster ? <img src={poster} alt="" /> : <div style={{ width: 92, aspectRatio: '2/3', background: 'var(--panel2)', borderRadius: 10 }} />}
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
          const eps = show.episodes.filter((e) => e.season === s);
          const anySkips = eps.some((e) => e.segmentCount > 0);
          const seen = props.watchedInSeason(imdbId, s).size;
          return (
            <button
              key={s}
              className={'pill' + (s === activeSeason ? ' active' : '') + (!anySkips ? ' mutedSeason' : '')}
              onClick={() => setSeason(s)}
            >
              Season {s}
              {seen > 0 ? ` · ${seen}/${eps.length}` : ''}
            </button>
          );
        })}
      </div>

      <div className="filterLine">
        <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>
          All
        </button>
        <button className={filter === 'cloud' ? 'active' : ''} onClick={() => setFilter('cloud')}>
          In Cloud
        </button>
        <button className={filter === 'skips' ? 'active' : ''} onClick={() => setFilter('skips')}>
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
            <div className="epRow" key={vid} role="button" tabIndex={0} onClick={() => api.playEpisode(t)}>
              <span className="epNum">{ep.episode}</span>
              <span className="epMain">
                <span>{ep.title || 'Episode ' + ep.episode}</span>
                {ep.runtime ? <span className="muted">{fmtTime(ep.runtime)}</span> : null}
                {skipChips(ep)}
                {cloudSet.has(vid) && <span className="badge amber">In Cloud</span>}
                {badge && badge.hasStream && <span className="badge">Stream</span>}
                {watched.has(ep.episode) && <span className="badge">Watched</span>}
              </span>
              {!ep.live.includes('Intro') && (
                <a
                  className="addTiming"
                  href={buildContributeUrl({ imdbId, season: ep.season, episode: ep.episode, label: 'Intro' })}
                  target="_blank"
                  rel="noreferrer"
                  title="Add the intro timing for this episode"
                  onClick={(ev) => ev.stopPropagation()}
                >
                  Add timing
                </a>
              )}
              <button
                className="iconBtn"
                title="Sources"
                onClick={(ev) => {
                  ev.stopPropagation();
                  api.openPicker(t);
                }}
              >
                ...
              </button>
            </div>
          );
        })}
        {!visible.length && <p className="muted">No episodes match this filter.</p>}
      </div>
    </div>
  );
}
