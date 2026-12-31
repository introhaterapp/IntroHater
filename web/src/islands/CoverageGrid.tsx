import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fmtTime } from './EpisodeBreakdown';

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
// never called missing). Since arm117 the grid is the only
// episode surface: the catalog modal is a quick-look summary and
// renders no episode list, so every episode the payload carries
// must be reachable here (see the season windowing below).
//
// Long-show collapsing (arm121): on shows over the collapse
// threshold the season blocks start collapsed except the first,
// so a page like One Piece opens as a compact season list
// instead of a very long scroll. The season title is the
// toggle, the jump chips expand the season they name, and
// selecting an episode expands its season first, so the
// collapse never puts anything behind a dead end.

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

// Season windowing (arm117): the grid used to slice the whole
// show at 500 episodes (EPISODE_CAP in EpisodeBreakdown), which
// cut Bleach off partway through season 6 and One Piece (4,006
// tracked episodes) off far earlier, even though the payload
// carried every season. There is no show-wide cap anymore.
// Each season renders its first SEASON_WINDOW cells and offers
// a show-more step of the same size, so every episode stays
// reachable while the initial render stays bounded per season
// instead of per show.
export const SEASON_WINDOW = 250;

export function groupIntoSeasons(models: EpModel[]): { season: number; eps: EpModel[] }[] {
    const seasons: { season: number; eps: EpModel[] }[] = [];
    for (const m of models) {
        const last = seasons[seasons.length - 1];
        if (last && last.season === m.season) last.eps.push(m);
        else seasons.push({ season: m.season, eps: [m] });
    }
    return seasons;
}

export function seasonVisibleCount(total: number, expansions: number): number {
    return Math.min(total, SEASON_WINDOW * (expansions + 1));
}

// Collapse threshold (arm121): more than this many seasons, or
// more than this many tracked episodes, and the grid starts
// with every season but the first collapsed. At or under
// either figure the page renders exactly as it did before.
export const COLLAPSE_SEASON_THRESHOLD = 8;
export const COLLAPSE_EPISODE_THRESHOLD = 1000;

export function collapsesByDefault(seasonCount: number, episodeCount: number): boolean {
    return seasonCount > COLLAPSE_SEASON_THRESHOLD || episodeCount > COLLAPSE_EPISODE_THRESHOLD;
}

export function defaultCollapsedSeasons(
    seasons: { season: number }[],
    episodeCount: number,
): Record<number, boolean> {
    const collapsed: Record<number, boolean> = {};
    if (!collapsesByDefault(seasons.length, episodeCount)) return collapsed;
    for (const s of seasons.slice(1)) collapsed[s.season] = true;
    return collapsed;
}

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
    // Timeline order (arm118): rows with times sort by start, so
    // an episode reads first skip first. The old build order
    // (served segments in store order, then worklist labels) put
    // a late Credits ahead of an early Intro whenever the served
    // list happened to return it first. Rows without times
    // (pending labels) keep their relative order after the timed
    // rows; the sort is stable.
    rows.sort((a, b) => {
        const at = typeof a.start === 'number';
        const bt = typeof b.start === 'number';
        if (at && bt) return (a.start || 0) - (b.start || 0);
        if (at) return -1;
        if (bt) return 1;
        return 0;
    });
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

function segStatusText(r: SegRow): string {
    if (r.status === 'Verified') return 'Verified';
    if (r.status === 'In review') return 'In review, not verified yet';
    if (r.status === 'Unverified') return 'Unverified';
    return 'Not verified yet';
}

function EpisodeDetail({ model, highlight }: { model: EpModel; highlight?: boolean }) {
    const timed = model.rows.filter((r) => typeof r.start === 'number' && typeof r.end === 'number');
    // Timeline popovers (arm134): hovering, focusing, or
    // tapping a segment opens a small card with the facts the
    // bar alone cannot say (label, start and end, length,
    // verified state). The segments are keyboard-focusable,
    // Escape closes the card, and the card is clamped inside
    // the detail panel so a phone never clips it. The full
    // facts also ride on each segment's aria-label, so the
    // popover is never the only way to read them.
    // Hover (and focus) opens transiently; a click or tap
    // pins the card open, and a second click closes it. The
    // two are kept apart because a tap fires mouseenter
    // before click, which would otherwise open and instantly
    // close the card it meant to pin.
    const [hoverSeg, setHoverSeg] = useState<number | null>(null);
    const [pinSeg, setPinSeg] = useState<number | null>(null);
    const openSeg = pinSeg !== null ? pinSeg : hoverSeg;
    const openRow = openSeg !== null ? timed[openSeg] : null;
    const closeAll = () => { setHoverSeg(null); setPinSeg(null); };
    // Escape also closes the card when it was opened by
    // hover, where focus sits on the page rather than on the
    // segment, so the wrap's own keydown never sees the press.
    useEffect(() => {
        if (openSeg === null) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeAll(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [openSeg]);
    return (
        <div class={highlight ? 'cov-detail is-deeplink' : 'cov-detail'}>
            <div class="cov-detail-head">
                <span class="badge">S{model.season}E{model.episode}</span>
                <span class="cov-detail-state">{STATE_TEXT[model.state]}</span>
            </div>
            {timed.length > 0 && (
                <div>
                    <div
                        class="tl-wrap"
                        onMouseLeave={() => setHoverSeg(null)}
                        onKeyDown={(e: KeyboardEvent) => {
                            if (e.key === 'Escape') closeAll();
                        }}
                    >
                        <div class="tl" role="img" aria-label={`Skip timeline for season ${model.season} episode ${model.episode}`}>
                            {timed.map((r, i) => (
                                <span
                                    key={i}
                                    class={`tl-seg${r.status === 'Verified' ? ' is-verified' : ''}`}
                                    style={{
                                        left: `${((r.start || 0) / model.scale) * 100}%`,
                                        width: `${Math.max(1.2, (((r.end || 0) - (r.start || 0)) / model.scale) * 100)}%`,
                                    }}
                                    tabIndex={0}
                                    aria-label={`${r.label}, ${fmtTime(r.start || 0)} to ${fmtTime(r.end || 0)}, ${fmtTime((r.end || 0) - (r.start || 0))} long, ${segStatusText(r).toLowerCase()}`}
                                    onMouseEnter={() => setHoverSeg(i)}
                                    onFocus={() => setHoverSeg(i)}
                                    onBlur={() => setHoverSeg(null)}
                                    onClick={() => setPinSeg(pinSeg === i ? null : i)}
                                />
                            ))}
                        </div>
                        {openRow && (
                            <div
                                class="tl-pop"
                                role="tooltip"
                                style={{
                                    left: `clamp(84px, ${((((openRow.start || 0) + (openRow.end || 0)) / 2) / model.scale) * 100}%, calc(100% - 84px))`,
                                }}
                            >
                                <strong>{openRow.label}</strong>{' '}
                                {fmtTime(openRow.start || 0)} – {fmtTime(openRow.end || 0)}
                                <span class="tl-pop-meta">
                                    {fmtTime((openRow.end || 0) - (openRow.start || 0))} long · {segStatusText(openRow)}
                                </span>
                            </div>
                        )}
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

export default function CoverageGrid({ showId, episodes, segByVideo, segments, deepLink }: {
    showId: string;
    episodes: any[];
    segByVideo: Map<string, any[]>;
    segments: any[];
    deepLink?: { season: number; episode: number } | null;
}) {
    const [openId, setOpenId] = useState<string | null>(null);
    const deepAppliedRef = useRef(false);
    const [highlightId, setHighlightId] = useState<string | null>(null);
    const [expansions, setExpansions] = useState<Record<number, number>>({});
    const [collapseOverrides, setCollapseOverrides] = useState<Record<number, boolean>>({});
    const episodeIds = new Set(episodes.map((ep) => `${showId}:${ep.season}:${ep.episode}`));
    const seriesWide = segments
        .filter((seg) => !episodeIds.has(String(seg.videoId || '')))
        .sort((a, b) => (a.start || 0) - (b.start || 0));
    // arm116: sort numerically by season, then episode, before
    // grouping. The grouping below assumes ascending order; a
    // payload that arrives out of order (the audit caught cells
    // reading 1, 2, 7, 10, 12 ... 3, 8, 11) must not scramble
    // the grid or split one season into two blocks.
    // arm117: no show-wide slice. Every episode gets a model and
    // a season block; the windowing happens per season at render
    // time (seasonVisibleCount), so the whole show is reachable.
    // Memoized: at One Piece scale (4,006 episodes) rebuilding
    // every model on each cell click would make the grid lag.
    const seasons = useMemo(() => {
        const models = [...episodes]
            .sort((a, b) => (a.season - b.season) || (a.episode - b.episode))
            .map((ep) => episodeModel(showId, ep, segByVideo));
        return groupIntoSeasons(models);
    }, [episodes, segByVideo, showId]);
    const defaultCollapsed = useMemo(
        () => defaultCollapsedSeasons(seasons, episodes.length),
        [seasons, episodes],
    );
    const isCollapsed = (season: number): boolean =>
        collapseOverrides[season] !== undefined ? collapseOverrides[season] : !!defaultCollapsed[season];
    const setCollapsed = (season: number, collapsed: boolean) =>
        setCollapseOverrides((prev) => ({ ...prev, [season]: collapsed }));
    // Episode deep link (arm136): a ?s=&e= target is applied
    // once, when the season models exist. Applying it means
    // the season uncollapses (the arm121 collapse never hides
    // the target), the season window grows until the episode's
    // cell is rendered, and the episode opens with a brief
    // highlight while the page scrolls it into view. A target
    // the show does not have applies nothing: the page is the
    // plain show page. No deep link, no state changes at all.
    useEffect(() => {
        if (!deepLink || deepAppliedRef.current || !seasons.length) return;
        deepAppliedRef.current = true;
        const group = seasons.find((s) => s.season === deepLink.season);
        if (!group) return;
        const idx = group.eps.findIndex((m) => m.episode === deepLink.episode);
        if (idx < 0) return;
        const model = group.eps[idx];
        setCollapseOverrides((prev) => ({ ...prev, [model.season]: false }));
        setExpansions((prev) => ({
            ...prev,
            [model.season]: Math.max(prev[model.season] || 0, Math.floor(idx / SEASON_WINDOW)),
        }));
        setOpenId(model.fullId);
        setHighlightId(model.fullId);
    }, [deepLink, seasons]);
    useEffect(() => {
        if (!highlightId) return;
        const scrollTimer = setTimeout(() => {
            const el = document.querySelector('.cov-detail.is-deeplink');
            if (el) {
                const reduced = typeof window !== 'undefined' && window.matchMedia
                    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                el.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
            }
        }, 80);
        const clearTimer = setTimeout(() => setHighlightId(null), 2400);
        return () => { clearTimeout(scrollTimer); clearTimeout(clearTimer); };
    }, [highlightId]);
    // Arrow-key navigation through a season's episode cells
    // (arm128, design audit 4.7): the cells are buttons in a
    // wrapping grid, so Left and Right walk the row in DOM order
    // and Up and Down move to the cell nearest above or below in
    // the same season's grid, measured from the rendered layout
    // rather than a fixed column count (the column count changes
    // with the viewport). Home and End jump to the grid's ends.
    // Clicks, expansion, and the season toggles are untouched.
    const onGridKeyDown = (e: { key: string; target: EventTarget | null; preventDefault: () => void }) => {
        const cell = (e.target as HTMLElement | null)?.closest?.('.cov-cell') as HTMLElement | null;
        if (!cell) return;
        const grid = cell.closest('.cov-grid');
        if (!grid) return;
        const cells = Array.from(grid.querySelectorAll('.cov-cell')) as HTMLElement[];
        const idx = cells.indexOf(cell);
        if (idx < 0) return;
        let next = -1;
        if (e.key === 'ArrowRight') next = Math.min(idx + 1, cells.length - 1);
        else if (e.key === 'ArrowLeft') next = Math.max(idx - 1, 0);
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = cells.length - 1;
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const dir = e.key === 'ArrowDown' ? 1 : -1;
            const myTop = cell.offsetTop;
            const rows = new Map<number, HTMLElement[]>();
            for (const c of cells) {
                const row = rows.get(c.offsetTop) || [];
                row.push(c);
                rows.set(c.offsetTop, row);
            }
            const tops = [...rows.keys()].sort((a, b) => a - b);
            const targetTop = tops[tops.indexOf(myTop) + dir];
            if (targetTop !== undefined) {
                const rowCells = rows.get(targetTop) || [];
                let best = rowCells[0];
                for (const c of rowCells) {
                    if (Math.abs(c.offsetLeft - cell.offsetLeft) < Math.abs(best.offsetLeft - cell.offsetLeft)) best = c;
                }
                if (best) next = cells.indexOf(best);
            }
        }
        if (next >= 0 && next !== idx) {
            e.preventDefault();
            cells[next].focus();
        }
    };
    return (
        <div onKeyDown={onGridKeyDown}>
            {seasons.length > 1 && (
                <nav class="ep-season-nav" aria-label="Jump to a season">
                    <span class="ep-season-nav-label">Seasons</span>
                    {seasons.map((s) => (
                        <a key={s.season} href={`#season-${s.season}`} onClick={() => setCollapsed(s.season, false)}>S{s.season}</a>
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
                const visible = seasonVisibleCount(s.eps.length, expansions[s.season] || 0);
                const visibleEps = s.eps.slice(0, visible);
                const collapsed = isCollapsed(s.season);
                return (
                    <section key={s.season} class="cov-season" id={`season-${s.season}`}>
                        <h4 class="ep-season cov-season-title">
                            <button
                                type="button"
                                class="cov-season-toggle"
                                aria-expanded={!collapsed}
                                onClick={() => setCollapsed(s.season, !collapsed)}
                            >
                                Season {s.season}
                                <span class={`cov-season-caret${collapsed ? ' is-collapsed' : ''}`} aria-hidden="true" />
                            </button>
                            <span class="cov-season-count">{s.eps.length} episodes · {timedCount} with timings</span>
                        </h4>
                        {!collapsed && (
                        <>
                        <div class="cov-grid">
                            {visibleEps.map((m) => (
                                <button
                                    key={m.fullId}
                                    type="button"
                                    class={`cov-cell cov-${m.state}${openId === m.fullId ? ' is-open' : ''}${highlightId === m.fullId ? ' is-deeplink' : ''}`}
                                    aria-expanded={openId === m.fullId}
                                    aria-label={`Season ${m.season} episode ${m.episode}: ${STATE_TEXT[m.state]}`}
                                    onClick={() => {
                                        setCollapsed(m.season, false);
                                        setOpenId(openId === m.fullId ? null : m.fullId);
                                    }}
                                >
                                    {m.episode}
                                </button>
                            ))}
                        </div>
                        {visible < s.eps.length && (
                            <button
                                class="btn btn-secondary btn-sm cov-more"
                                type="button"
                                onClick={() => setExpansions((prev) => ({ ...prev, [s.season]: (prev[s.season] || 0) + 1 }))}
                            >
                                Show more episodes ({(s.eps.length - visible).toLocaleString('en-US')} more in this season)
                            </button>
                        )}
                        {open && <EpisodeDetail model={open} highlight={highlightId === open.fullId} />}
                        </>
                        )}
                    </section>
                );
            })}
        </div>
    );
}
