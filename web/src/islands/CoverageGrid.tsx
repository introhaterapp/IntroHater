import { useState } from 'preact/hooks';
import { fmtTime, EPISODE_CAP } from './EpisodeBreakdown';

// Coverage grid (arm112): the show page's primary episode view.
// The arm110 page rendered the catalog modal's list component as a
// full page, which read as an endless scroll of per-skip rows. The
// grid shows the same data as a map instead: one cell per episode,
// colored by coverage state, grouped by season. Selecting a cell
// expands that episode's detail beneath its season block: the skip
// times drawn on a proportional timeline plus the same labeled
// rows the list showed (label, times, verified / in review /
// unverified), the missing labels, and any confirmed-none labels
// from the arm109 absence flags. Nothing the list showed is lost;
// the per-episode merge below mirrors EpisodeBreakdown exactly
// (a label the served list shows is never repeated from the
// worklist sets, and a missing label the show already has is
// never called missing). Show-page only: the catalog modal keeps
// the list component, untouched.

type SegRow = {
    label: string;
    start?: number;
    end?: number;
    status: '' | 'Verified' | 'In review' | 'Unverified';
};

type EpModel = {
    fullId: string;
    season: number;
    episode: number;
    rows: SegRow[];
    missing: string[];
    absentLabels: string[];
    state: 'complete' | 'partial' | 'missing' | 'none';
    scale: number;
};

const STATE_TEXT: Record<EpModel['state'], string> = {
    complete: 'Fully timed',
    partial: 'Partly timed',
    missing: 'Missing',
    none: 'Confirmed to have none',
};

export function episodeModel(showId: string, ep: any, segByVideo: Map<string, any[]>): EpModel {
    const fullId = `${showId}:${ep.season}:${ep.episode}`;
    const served = segByVideo.get(fullId) || [];
    const servedLabels = new Set(served.map((s) => s.label));
    const rows: SegRow[] = served.map((seg) => ({
        label: seg.label || 'Intro',
        start: seg.start,
        end: seg.end,
        status: seg.verified ? 'Verified' : '',
    }));
    for (const label of ep.live || []) {
        if (servedLabels.has(label)) continue;
        const t = ep.skipTimes && ep.skipTimes[label];
        rows.push({ label, start: t ? t.start : undefined, end: t ? t.end : undefined, status: '' });
    }
    for (const label of ep.inReview || []) {
        if (!servedLabels.has(label)) rows.push({ label, status: 'In review' });
    }
    for (const label of ep.unverified || []) {
        if (!servedLabels.has(label)) rows.push({ label, status: 'Unverified' });
    }
    const missing = (ep.missing || []).filter((l: string) => !servedLabels.has(l));
    const absentLabels = ep.absent ? Object.keys(ep.absent) : [];
    const timed = rows.filter((r) => typeof r.start === 'number' && typeof r.end === 'number');
    const hasPending = rows.some((r) => r.status === 'In review' || r.status === 'Unverified');
    let state: EpModel['state'];
    if (timed.length > 0 && missing.length === 0 && !hasPending) state = 'complete';
    else if (timed.length > 0 || hasPending) state = 'partial';
    else if (absentLabels.length > 0 && missing.length === 0) state = 'none';
    else state = 'missing';
    const maxEnd = timed.reduce((m, r) => Math.max(m, r.end || 0), 0);
    const scale = Math.max(60, maxEnd * 1.02);
    return { fullId, season: ep.season, episode: ep.episode, rows, missing, absentLabels, state, scale };
}

function EpisodeDetail({ model }: { model: EpModel }) {
    const timed = model.rows.filter((r) => typeof r.start === 'number' && typeof r.end === 'number');
    return (
        <div class="cov-detail">
            <div class="cov-detail-head">
                <span class="badge">S{model.season}E{model.episode}</span>
                <span class="cov-detail-state">{STATE_TEXT[model.state]}</span>
            </div>
            {timed.length > 0 && (
                <div>
                    <div class="tl" role="img" aria-label={`Skip timeline for season ${model.season} episode ${model.episode}`}>
                        {timed.map((r, i) => (
                            <span
                                key={i}
                                class={`tl-seg${r.status === 'Verified' ? ' is-verified' : ''}`}
                                style={{
                                    left: `${((r.start || 0) / model.scale) * 100}%`,
                                    width: `${Math.max(1.2, (((r.end || 0) - (r.start || 0)) / model.scale) * 100)}%`,
                                }}
                                title={`${r.label} ${fmtTime(r.start || 0)} – ${fmtTime(r.end || 0)}`}
                            />
                        ))}
                    </div>
                    <div class="tl-axis"><span>0:00</span><span>{fmtTime(model.scale)}</span></div>
                </div>
            )}
            {model.rows.map((row, i) => (
                <div class="ep-seg" key={`${model.fullId}-${row.label}-${i}`}>
                    <span class="badge">{row.label}</span>
                    {typeof row.start === 'number' && typeof row.end === 'number' && (
                        <span>{fmtTime(row.start)} – {fmtTime(row.end)}</span>
                    )}
                    {row.status === 'Verified' && <span class="badge badge-verified">Verified</span>}
                    {row.status && row.status !== 'Verified' && <span class="text-muted">{row.status}</span>}
                </div>
            ))}
            {model.missing.length > 0 && <p class="ep-missing">Missing: {model.missing.join(' · ')}</p>}
            {model.absentLabels.length > 0 && (
                <p class="ep-missing">Confirmed to have none: {model.absentLabels.join(' · ')}</p>
            )}
            {model.rows.length === 0 && model.missing.length === 0 && model.absentLabels.length === 0 && (
                <p class="ep-missing">Nothing recorded for this episode yet.</p>
            )}
        </div>
    );
}

export default function CoverageGrid({ showId, episodes, segByVideo, segments }: {
    showId: string;
    episodes: any[];
    segByVideo: Map<string, any[]>;
    segments: any[];
}) {
    const [openId, setOpenId] = useState<string | null>(null);
    const episodeIds = new Set(episodes.map((ep) => `${showId}:${ep.season}:${ep.episode}`));
    const seriesWide = segments.filter((seg) => !episodeIds.has(String(seg.videoId || '')));
    // arm116: sort numerically by season, then episode, before
    // grouping. The grouping below assumes ascending order; a
    // payload that arrives out of order (the audit caught cells
    // reading 1, 2, 7, 10, 12 ... 3, 8, 11) must not scramble
    // the grid or split one season into two blocks.
    const shown = [...episodes]
        .sort((a, b) => (a.season - b.season) || (a.episode - b.episode))
        .slice(0, EPISODE_CAP);
    const models = shown.map((ep) => episodeModel(showId, ep, segByVideo));
    const seasons: { season: number; eps: EpModel[] }[] = [];
    for (const m of models) {
        const last = seasons[seasons.length - 1];
        if (last && last.season === m.season) last.eps.push(m);
        else seasons.push({ season: m.season, eps: [m] });
    }
    return (
        <div>
            {seasons.length > 1 && (
                <nav class="ep-season-nav" aria-label="Jump to a season">
                    <span class="ep-season-nav-label">Seasons</span>
                    {seasons.map((s) => (
                        <a key={s.season} href={`#season-${s.season}`}>S{s.season}</a>
                    ))}
                </nav>
            )}
            <div class="cov-legend" aria-hidden="true">
                <span><span class="cov-swatch cov-complete" /> Timed</span>
                <span><span class="cov-swatch cov-partial" /> Partly timed</span>
                <span><span class="cov-swatch cov-missing" /> Missing</span>
                <span><span class="cov-swatch cov-none" /> Confirmed none</span>
                <span class="cov-legend-note">Select an episode for its skip times.</span>
            </div>
            {seriesWide.length > 0 && (
                <div class="ep-block">
                    <div class="ep-head"><span class="badge">Series-wide</span></div>
                    {seriesWide.map((seg, i) => (
                        <div class="ep-seg" key={`sw-${i}`}>
                            <span class="badge">{seg.label || 'Intro'}</span>
                            <span>{fmtTime(seg.start)} – {fmtTime(seg.end)}</span>
                            {seg.verified && <span class="badge badge-verified">Verified</span>}
                        </div>
                    ))}
                </div>
            )}
            {seasons.map((s) => {
                const timedCount = s.eps.filter((m) => m.state === 'complete' || m.state === 'partial').length;
                const open = s.eps.find((m) => m.fullId === openId) || null;
                return (
                    <section key={s.season} class="cov-season" id={`season-${s.season}`}>
                        <h4 class="ep-season cov-season-title">
                            Season {s.season}
                            <span class="cov-season-count">{s.eps.length} episodes · {timedCount} with timings</span>
                        </h4>
                        <div class="cov-grid">
                            {s.eps.map((m) => (
                                <button
                                    key={m.fullId}
                                    type="button"
                                    class={`cov-cell cov-${m.state}${openId === m.fullId ? ' is-open' : ''}`}
                                    aria-expanded={openId === m.fullId}
                                    aria-label={`Season ${m.season} episode ${m.episode}: ${STATE_TEXT[m.state]}`}
                                    onClick={() => setOpenId(openId === m.fullId ? null : m.fullId)}
                                >
                                    {m.episode}
                                </button>
                            ))}
                        </div>
                        {open && <EpisodeDetail model={open} />}
                    </section>
                );
            })}
            {episodes.length > EPISODE_CAP && (
                <p class="text-muted">Showing the first {EPISODE_CAP} episodes of {episodes.length.toLocaleString('en-US')}.</p>
            )}
        </div>
    );
}
