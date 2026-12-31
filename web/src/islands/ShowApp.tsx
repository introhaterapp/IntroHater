import { useEffect, useMemo, useState } from 'preact/hooks';
import { fmtTime, groupSegmentsByVideo } from './EpisodeBreakdown';
import CoverageGrid from './CoverageGrid';
import { fadeImgRef } from './fadeImg';

// Universal show page (arm110), redesigned in arm112. One built
// page serves every /show/<id> URL; this island reads the ID from
// the path and renders the show behind it:
//
// - identity (title, year, every known ID form, carried or not)
//   comes from /api/v1/universe/<id>, the resolver shared with
//   the server route that let the request through;
// - the header carries the show's poster and backdrop artwork
//   (Metahub, the same keyless source the catalog posters use),
//   the ID chips, and a coverage summary, so the state of the
//   show reads in one screen. Art that is missing or fails to
//   load falls back to a designed title tile, never a broken
//   image or an empty hole;
// - a carried show renders the coverage grid (CoverageGrid):
//   one cell per episode colored by state, with the episode's
//   skip times on a timeline one tap away. The flat segment list
//   remains the fallback when the show has no episode list (a
//   movie, or a failed worklist fetch);
// - a show we do not carry yet gets the same header treatment
//   above its work-queue state: what a complete entry needs,
//   stated at the level the data supports (never an invented
//   episode list), with the Contribute path one click away.

type Identity = {
    canonicalId: string;
    imdbId: string | null;
    tmdbId: number | null;
    tvdbId: number | null;
    title: string | null;
    year: number | string | null;
    type: string | null;
    carried: boolean;
    totalSegments: number;
    trackedEpisodes: number;
};

type AnimeEntry = { malId: number; anilistId: number | null; season: number | null; type: string };

function idFromPath(): string {
    const parts = window.location.pathname.split('/').filter(Boolean);
    return parts.length >= 2 ? decodeURIComponent(parts[1]) : '';
}

function tileInitials(title: string): string {
    const words = title.split(/\s+/).filter(Boolean);
    return words.slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('') || '?';
}

export default function ShowApp() {
    const [phase, setPhase] = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading');
    const [identity, setIdentity] = useState<Identity | null>(null);
    const [segments, setSegments] = useState<any[]>([]);
    const [episodes, setEpisodes] = useState<any[]>([]);
    const [episodesOk, setEpisodesOk] = useState(false);
    const [epsSettled, setEpsSettled] = useState(false);
    const [animeIds, setAnimeIds] = useState<AnimeEntry[]>([]);
    const [segLoading, setSegLoading] = useState(false);
    const [posterOk, setPosterOk] = useState(true);
    const [bgOk, setBgOk] = useState(true);
    const [ctaDismissed, setCtaDismissed] = useState(false);

    useEffect(() => {
        const id = idFromPath();
        if (!id) { setPhase('notfound'); return; }
        let cancelled = false;
        (async () => {
            let ident: Identity | null = null;
            try {
                const res = await fetch(`/api/v1/universe/${encodeURIComponent(id)}`);
                if (res.status === 404 || res.status === 400) { if (!cancelled) setPhase('notfound'); return; }
                if (!res.ok) throw new Error('universe failed');
                ident = await res.json();
            } catch {
                if (!cancelled) setPhase('error');
                return;
            }
            if (cancelled || !ident) return;
            setIdentity(ident);
            setPhase('ready');
            const title = ident.title || 'Untitled show';
            document.title = `${title} · IntroHater`;
            const canonical = document.querySelector('link[rel="canonical"]');
            if (canonical) canonical.setAttribute('href', `https://introhater.com/show/${ident.canonicalId}`);
            if (!ident.imdbId) return;
            setSegLoading(true);
            const showId = ident.imdbId;
            const epsPromise = fetch(`/api/v1/shows/${showId}/episodes`)
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => {
                    if (!cancelled && data && Array.isArray(data.episodes)) {
                        setEpisodes(data.episodes);
                        setEpisodesOk(true);
                    }
                })
                .catch(() => { })
                .then(() => { if (!cancelled) setEpsSettled(true); });
            const idsPromise = fetch(`/api/catalog/${showId}/anime-ids`)
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => {
                    if (!cancelled && data && Array.isArray(data.entries)) setAnimeIds(data.entries);
                })
                .catch(() => { });
            try {
                const res = await fetch(`/api/segments/${showId}`);
                const data = res.ok ? await res.json() : [];
                if (!cancelled) setSegments(Array.isArray(data) ? data : []);
            } catch {
                if (!cancelled) setSegments([]);
            } finally {
                if (!cancelled) setSegLoading(false);
            }
            await epsPromise;
            await idsPromise;
        })();
        return () => { cancelled = true; };
    }, []);

    const segByVideo = useMemo(() => groupSegmentsByVideo(segments), [segments]);

    // Episode deep link (arm136): /show/<id>?s=2&e=5 names one
    // episode. The grid owns the expansion and scrolling; this
    // only parses. Both parameters must be present and in
    // range-shaped (season 0 or up, episode 1 or up); anything
    // else, and any link without parameters, leaves the page
    // exactly as it was. Whether the episode exists is the
    // grid's call: an out-of-range target degrades to the
    // plain show page there.
    const deepLink = useMemo(() => {
        if (typeof window === 'undefined') return null;
        try {
            const params = new URLSearchParams(window.location.search);
            const sRaw = params.get('s');
            const eRaw = params.get('e');
            if (sRaw === null || eRaw === null) return null;
            const season = parseInt(sRaw, 10);
            const episode = parseInt(eRaw, 10);
            if (!Number.isFinite(season) || !Number.isFinite(episode)) return null;
            if (season < 0 || episode < 1) return null;
            return { season, episode };
        } catch { return null; }
    }, []);

    const sortedSegments = useMemo(() => {
        return [...segments].sort((a, b) => {
            const parse = (vid: string) => {
                const parts = String(vid || '').split(':');
                return { s: parseInt(parts[1], 10) || 0, e: parseInt(parts[2], 10) || 0 };
            };
            const A = parse(a.videoId);
            const B = parse(b.videoId);
            if (A.s !== B.s) return A.s - B.s;
            if (A.e !== B.e) return A.e - B.e;
            return (a.start || 0) - (b.start || 0);
        }).slice(0, 500);
    }, [segments]);

    if (phase === 'loading') {
        return (
            <div class="show-app" role="status" aria-label="Loading the show">
                <div class="show-hero">
                    <div class="show-hero-inner">
                        <div class="skl show-poster-skl" />
                        <div style={{ flex: 1 }}>
                            <div class="skl" style={{ width: '38%', height: '34px' }} />
                            <div class="skl" style={{ width: '55%', height: '16px', marginTop: '12px' }} />
                        </div>
                    </div>
                </div>
                <div class="skeleton-rows">
                    {Array.from({ length: 5 }, (_, i) => (
                        <div class="skeleton-row" key={i}>
                            <div class="skl" style={{ width: `${30 + ((i * 11) % 24)}%`, height: '14px' }} />
                            <div class="skl" style={{ width: '52px', height: '14px', marginLeft: 'auto' }} />
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    if (phase === 'notfound') {
        return (
            <div class="show-app">
                <div class="page-hero">
                    <p class="eyebrow">Show page</p>
                    <h1 class="page-hero-title">We do not know this show yet</h1>
                    <p class="page-hero-subtitle">No catalog entry and no cross-reference record matches that ID. It may be mistyped, or the show may not be in the public cross-reference data yet.</p>
                </div>
                <div class="glass-panel">
                    <p>Browse the shows we do carry, or add a show yourself:</p>
                    <div class="show-cta-row">
                        <a class="btn btn-primary" href="/catalog.html">Browse the catalog</a>
                        <a class="btn btn-secondary" href="/contribute.html">Contribute a show</a>
                    </div>
                </div>
            </div>
        );
    }

    if (phase === 'error' || !identity) {
        return (
            <div class="show-app">
                <div class="page-hero">
                    <p class="eyebrow">Show page</p>
                    <h1 class="page-hero-title">This page did not load</h1>
                    <p class="page-hero-subtitle">Check your connection and try again.</p>
                </div>
                <button class="btn btn-primary" type="button" onClick={() => window.location.reload()}>Try again</button>
            </div>
        );
    }

    const title = identity.title || 'Untitled show';
    const isMovie = identity.type === 'movie';
    const coveredEpisodes = episodesOk
        ? episodes.filter((ep) => (ep.live || []).length > 0).length
        : 0;
    const absentRows = episodesOk
        ? episodes.filter((ep) => ep.absent && Object.keys(ep.absent).length > 0)
        : [];
    const coveragePct = episodesOk && episodes.length > 0
        ? Math.round((coveredEpisodes / episodes.length) * 100)
        : 0;
    const posterUrl = identity.imdbId
        ? `https://images.metahub.space/poster/medium/${identity.imdbId}/img`
        : null;
    const backdropUrl = identity.imdbId
        ? `https://images.metahub.space/background/medium/${identity.imdbId}/img`
        : null;

    return (
        <div class={ctaDismissed ? 'show-app' : 'show-app has-mobile-cta'}>
            <div class="show-hero">
                {backdropUrl && bgOk && (
                    <img class="show-hero-bg" src={backdropUrl} alt="" onError={() => setBgOk(false)} />
                )}
                <div class="show-hero-inner">
                    <div class="show-poster">
                        {posterUrl && posterOk ? (
                            <img class="ih-fade-img" ref={fadeImgRef} src={posterUrl} alt={`${title} poster`} onError={() => setPosterOk(false)} />
                        ) : (
                            <div class="show-tile" role="img" aria-label={`${title} poster placeholder`}>
                                <span class="show-tile-mono">{tileInitials(title)}</span>
                                <span class="show-tile-title">{title}</span>
                            </div>
                        )}
                    </div>
                    <div class="show-hero-main">
                        <p class="eyebrow">{identity.carried ? 'Show page' : 'Show page · in the work queue'}</p>
                        <h1 class="page-hero-title">{title}</h1>
                        <p class="page-hero-subtitle">
                            {[identity.year ? String(identity.year) : null, isMovie ? 'Movie' : 'Series']
                                .filter(Boolean)
                                .join(' · ')}
                            {identity.carried && identity.totalSegments > 0
                                ? ` · ${identity.totalSegments.toLocaleString('en-US')} skip times recorded`
                                : ''}
                        </p>
                        <div class="show-ids">
                            {identity.imdbId && (
                                <a class="badge" href={`https://www.imdb.com/title/${identity.imdbId}/`} target="_blank" rel="noreferrer">IMDb {identity.imdbId}</a>
                            )}
                            {identity.tmdbId && !isMovie && (
                                <a class="badge" href={`https://www.themoviedb.org/tv/${identity.tmdbId}`} target="_blank" rel="noreferrer">TMDB {identity.tmdbId}</a>
                            )}
                            {identity.tmdbId && isMovie && <span class="badge">TMDB {identity.tmdbId}</span>}
                            {identity.tvdbId && <span class="badge">TVDB {identity.tvdbId}</span>}
                        </div>
                        {identity.carried && episodesOk && episodes.length > 0 && (
                            <div class="show-stats">
                                <div class="show-stat">
                                    <span class="show-stat-num">{episodes.length.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">episodes tracked</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{coveredEpisodes.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">episodes with timings</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{identity.totalSegments.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">skip times</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{coveragePct}%</span>
                                    <span class="show-stat-label">of episodes timed</span>
                                </div>
                            </div>
                        )}
                        {identity.carried && !episodesOk && !epsSettled && (
                            <div class="show-stats" aria-hidden="true">
                                <div class="show-stat">
                                    <span class="skl" style={{ width: '46px', height: '24px' }} />
                                    <span class="show-stat-label">episodes tracked</span>
                                </div>
                                <div class="show-stat">
                                    <span class="skl" style={{ width: '46px', height: '24px' }} />
                                    <span class="show-stat-label">episodes with timings</span>
                                </div>
                                <div class="show-stat">
                                    <span class="skl" style={{ width: '46px', height: '24px' }} />
                                    <span class="show-stat-label">skip times</span>
                                </div>
                                <div class="show-stat">
                                    <span class="skl" style={{ width: '46px', height: '24px' }} />
                                    <span class="show-stat-label">of episodes timed</span>
                                </div>
                            </div>
                        )}
                        {identity.carried && epsSettled && !(episodesOk && episodes.length > 0) && identity.totalSegments > 0 && (
                            <div class="show-stats">
                                <div class="show-stat">
                                    <span class="show-stat-num">{identity.totalSegments.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">skip times</span>
                                </div>
                            </div>
                        )}
                        {/* arm118: no hero state line for queue shows.
                            The eyebrow already says "in the work
                            queue" and the card below leads with
                            "No skip times yet"; the old line said
                            both again between them. */}
                        {/* arm120 (round 3 M2): the hero now carries
                            the two ways off this page that match why
                            someone is here: add a timing for THIS
                            show (the contribute flow's ?imdb= deep
                            link, the same one the panels below use),
                            and this show's API record for anyone
                            reading the ID chips above as a developer. */}
                        <div class="show-cta-row">
                            <a class="btn btn-primary" href={identity.imdbId ? `/contribute.html?imdb=${identity.imdbId}` : '/contribute.html'}>
                                {identity.carried ? 'Add a timing for this show' : 'Add the first timing'}
                            </a>
                            <a class="btn btn-secondary" href={`/api/v1/universe/${identity.canonicalId}`} target="_blank" rel="noreferrer" data-astro-prefetch="false">View in the API</a>
                            {/* Native sharing (arm136): the
                                device's share sheet where the
                                browser offers one, a copied link
                                with a toast where it does not
                                (site.js owns ihShare). */}
                            <button
                                class="btn btn-secondary"
                                type="button"
                                onClick={() => {
                                    const w = window as unknown as { ihShare?: (d: { title: string; url: string }) => void };
                                    if (typeof w.ihShare === 'function') {
                                        w.ihShare({
                                            title: `${title} · IntroHater`,
                                            url: `https://introhater.com/show/${identity.canonicalId}`,
                                        });
                                    }
                                }}
                            >
                                Share
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {animeIds.length > 0 && (
                /* arm127 (design audit section 2, Show pages): the
                   anime IDs are data, so they wear the same mono
                   chip row as the IMDb, TMDB, and TVDB IDs in the
                   hero instead of a bulleted body-text list. */
                <div class="show-ids anime-ids">
                    <span class="anime-ids-label">Anime IDs</span>
                    {animeIds.map((entry) => (
                        <span class="badge" key={entry.malId}>
                            {entry.type === 'TV' ? `S${entry.season} · ` : ''}
                            MAL{' '}
                            <a href={`https://myanimelist.net/anime/${entry.malId}`} target="_blank" rel="noreferrer">{entry.malId}</a>
                            {entry.anilistId != null && (
                                <>
                                    {' · '}AniList{' '}
                                    <a href={`https://anilist.co/anime/${entry.anilistId}`} target="_blank" rel="noreferrer">{entry.anilistId}</a>
                                </>
                            )}
                        </span>
                    ))}
                </div>
            )}

            {identity.carried && (
                <div>
                    {segLoading && (
                        <div class="skeleton-rows" role="status" aria-label="Loading skip times">
                            {Array.from({ length: 4 }, (_, i) => (
                                <div class="skeleton-row" key={i}>
                                    <div class="skl" style={{ width: `${26 + ((i * 13) % 22)}%`, height: '14px' }} />
                                    <div class="skl" style={{ width: '52px', height: '14px', marginLeft: 'auto' }} />
                                </div>
                            ))}
                        </div>
                    )}
                    {!segLoading && episodesOk && episodes.length > 0 && identity.imdbId && (
                        <CoverageGrid showId={identity.imdbId} episodes={episodes} segByVideo={segByVideo} segments={segments} deepLink={deepLink} />
                    )}
                    {!segLoading && !(episodesOk && episodes.length > 0) && sortedSegments.length === 0 && (
                        <p class="text-muted">No segments found.</p>
                    )}
                    {!segLoading && !(episodesOk && episodes.length > 0) && sortedSegments.length > 0 && (
                        <div class="table-container">
                            <table>
                                <thead><tr><th>Episode</th><th>Time</th></tr></thead>
                                <tbody>
                                    {sortedSegments.map((seg, i) => {
                                        const parts = String(seg.videoId || '').split(':');
                                        const label = parts.length >= 3 ? `S${parts[1]}E${parts[2]}` : 'Global';
                                        return (
                                            <tr key={`${seg.videoId}-${i}`}>
                                                <td><span class="badge">{label}</span></td>
                                                <td>{fmtTime(seg.start)} – {fmtTime(seg.end)}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                    {absentRows.length > 0 && (
                        <div class="show-absent">
                            <h3>Confirmed to have none</h3>
                            <p class="text-muted">A moderator has confirmed these episodes genuinely lack the segment, so they are not missing work:</p>
                            {absentRows.slice(0, 100).map((ep) => (
                                <p class="ep-seg" key={`${ep.season}:${ep.episode}`}>
                                    <span class="badge">S{ep.season}E{ep.episode}</span>
                                    <span>{Object.keys(ep.absent).join(' · ')}</span>
                                </p>
                            ))}
                        </div>
                    )}
                    <div class="glass-panel show-cta-panel">
                        <p>Something missing? Timings are added by the people who watch.</p>
                        <div class="show-cta-row">
                            <a class="btn btn-primary" href={identity.imdbId ? `/contribute.html?imdb=${identity.imdbId}` : '/contribute.html'}>Add a timing</a>
                            <a class="btn btn-secondary" href="/catalog.html">Browse the catalog</a>
                        </div>
                    </div>
                </div>
            )}

            {!identity.carried && (
                <div class="glass-panel show-queue">
                    <h2 class="show-queue-title">No skip times yet</h2>
                    {/* arm111: the explanation and the needs list sit side
                        by side (see .show-queue-grid) instead of the text
                        running down a narrow measure in a wide empty card.
                        The words themselves are unchanged. */}
                    <div class="show-queue-grid">
                        <div>
                            {isMovie ? (
                                <p>This movie is in the public work queue. Nobody has timed its intro, recap, or credits yet, so players have nothing to skip. The first timing added goes through review and then appears here.</p>
                            ) : (
                                <p>This show is in the public work queue. Nobody has timed an episode yet: every episode still needs its intro, recap, and credits times, and each one added goes through review before it appears here. There is no episode list on this page because we do not track this show's episodes yet; the list appears with the first timings.</p>
                            )}
                        </div>
                        <ul class="show-queue-needs">
                            <li class="needs-head">A complete entry needs</li>
                            <li>Intro times</li>
                            <li>Recap times</li>
                            <li>Credits times</li>
                            <li>Review, then it appears here</li>
                        </ul>
                    </div>
                    <div class="show-cta-row">
                        <a class="btn btn-primary" href={identity.imdbId ? `/contribute.html?imdb=${identity.imdbId}` : '/contribute.html'}>Add the first timing</a>
                        <a class="btn btn-secondary" href="/catalog.html">Browse shows with timings</a>
                    </div>
                </div>
            )}

            {/* arm127 (design audit section 6): on a phone, the one
                action this page exists for sits under the thumb,
                sticky at the bottom of the screen. It is
                dismissible, rendered only at phone widths (the CSS
                keeps it off larger screens), and the page pads its
                foot so it never covers the coverage grid's own
                controls or the panels below. */}
            {!ctaDismissed && (
                <div class="show-mobile-cta">
                    <a class="btn btn-primary" href={identity.imdbId ? `/contribute.html?imdb=${identity.imdbId}` : '/contribute.html'}>
                        {identity.carried ? 'Add a timing for this show' : 'Add the first timing'}
                    </a>
                    <button type="button" class="show-mobile-cta-close" aria-label="Dismiss" onClick={() => setCtaDismissed(true)}>
                        <svg class="icon" aria-hidden="true"><use href="/icons.svg#i-close"></use></svg>
                    </button>
                </div>
            )}
        </div>
    );
}
