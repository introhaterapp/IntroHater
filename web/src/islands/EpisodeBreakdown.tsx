// Shared per-episode breakdown: the catalog show modal's episode
// view (arm108), extracted in arm110 so the universal show pages
// render the identical breakdown as a full page body. The
// episode list and its live / in-review / unverified / missing
// label sets come from the Contribute worklist endpoint; the
// timings and verified flags come from the served segment list.
// A label the served list already shows is never repeated from
// the worklist sets, and a missing label the show already has is
// never called missing.

export function fmtTime(totalSeconds: number) {
    const t = Math.max(0, Math.round(Number(totalSeconds) || 0));
    const m = Math.floor(t / 60);
    const s = t % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

export const EPISODE_CAP = 500;

export default function EpisodeBreakdown({ showId, episodes, segByVideo, segments, seasonNav = false }: {
    showId: string;
    episodes: any[];
    segByVideo: Map<string, any[]>;
    segments: any[];
    // arm111: show pages pass seasonNav to get a jump row of season
    // anchors above the list (long pages had no in-page navigation).
    // The catalog modal leaves it off, so its behavior is unchanged;
    // the season headings carry anchor ids either way (additive).
    seasonNav?: boolean;
}) {
    const episodeIds = new Set(episodes.map((ep) => `${showId}:${ep.season}:${ep.episode}`));
    const seriesWide = segments.filter((seg) => !episodeIds.has(String(seg.videoId || '')));
    // arm116: numeric (season, episode) order before the season
    // scan and the render loop, so headings and rows can never
    // come out scrambled or split (see CoverageGrid).
    const shown = [...episodes]
        .sort((a, b) => (a.season - b.season) || (a.episode - b.episode))
        .slice(0, EPISODE_CAP);
    const seasons: number[] = [];
    for (const ep of shown) {
        if (!seasons.includes(ep.season)) seasons.push(ep.season);
    }
    let lastSeason: number | null = null;
    return (
        <div>
            {seasonNav && seasons.length > 1 && (
                <nav class="ep-season-nav" aria-label="Jump to a season">
                    <span class="ep-season-nav-label">Seasons</span>
                    {seasons.map((s) => (
                        <a key={s} href={`#season-${s}`}>S{s}</a>
                    ))}
                </nav>
            )}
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
            {shown.map((ep) => {
                const fullId = `${showId}:${ep.season}:${ep.episode}`;
                const served = segByVideo.get(fullId) || [];
                const servedLabels = new Set(served.map((s) => s.label));
                const extra: { label: string; times?: { start: number; end: number }; status: string }[] = [];
                for (const label of ep.live || []) {
                    if (servedLabels.has(label)) continue;
                    const t = ep.skipTimes && ep.skipTimes[label];
                    extra.push({ label, times: t ? { start: t.start, end: t.end } : undefined, status: '' });
                }
                for (const label of ep.inReview || []) {
                    if (!servedLabels.has(label)) extra.push({ label, status: 'In review' });
                }
                for (const label of ep.unverified || []) {
                    if (!servedLabels.has(label)) extra.push({ label, status: 'Unverified' });
                }
                const missing = (ep.missing || []).filter((l: string) => !servedLabels.has(l));
                const seasonBreak = lastSeason !== ep.season;
                lastSeason = ep.season;
                return (
                    <div key={fullId}>
                        {seasonBreak && <h4 class="ep-season" id={`season-${ep.season}`}>Season {ep.season}</h4>}
                        <div class="ep-block">
                            <div class="ep-head"><span class="badge">S{ep.season}E{ep.episode}</span></div>
                            {served.map((seg, i) => (
                                <div class="ep-seg" key={`${fullId}-${i}`}>
                                    <span class="badge">{seg.label || 'Intro'}</span>
                                    <span>{fmtTime(seg.start)} – {fmtTime(seg.end)}</span>
                                    {seg.verified && <span class="badge badge-verified">Verified</span>}
                                </div>
                            ))}
                            {extra.map((row) => (
                                <div class="ep-seg" key={`${fullId}-${row.label}`}>
                                    <span class="badge">{row.label}</span>
                                    {row.times && <span>{fmtTime(row.times.start)} – {fmtTime(row.times.end)}</span>}
                                    {row.status && <span class="text-muted">{row.status}</span>}
                                </div>
                            ))}
                            {missing.length > 0 && <p class="ep-missing">Missing: {missing.join(' · ')}</p>}
                            {served.length === 0 && extra.length === 0 && missing.length === 0 && (
                                <p class="ep-missing">Nothing recorded for this episode yet.</p>
                            )}
                        </div>
                    </div>
                );
            })}
            {episodes.length > EPISODE_CAP && (
                <p class="text-muted">Showing the first {EPISODE_CAP} episodes of {episodes.length.toLocaleString('en-US')}.</p>
            )}
        </div>
    );
}

export function groupSegmentsByVideo(segments: any[]): Map<string, any[]> {
    const map = new Map<string, any[]>();
    for (const seg of segments) {
        const key = String(seg.videoId || '');
        if (!map.has(key)) map.set(key, []);
        map.get(key)!.push(seg);
    }
    return map;
}
