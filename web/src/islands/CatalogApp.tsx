import { useEffect, useMemo, useState } from 'preact/hooks';

type Row = [string, string | number, unknown, number, string];

type AnimeEntry = { malId: number; anilistId: number | null; season: number | null; type: string };

function fmtTime(totalSeconds: number) {
    const t = Math.max(0, Math.round(Number(totalSeconds) || 0));
    const m = Math.floor(t / 60);
    const s = t % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

// Per-episode breakdown for the catalog show view (arm108). The
// episode list and its live / in-review / unverified / missing
// label sets come from the Contribute worklist endpoint; the
// timings and verified flags come from the served segment list.
// A label the served list already shows is never repeated from
// the worklist sets, and a missing label the show already has is
// never called missing.
const EPISODE_CAP = 500;

function EpisodeBreakdown({ showId, episodes, segByVideo, segments }: {
    showId: string;
    episodes: any[];
    segByVideo: Map<string, any[]>;
    segments: any[];
}) {
    const episodeIds = new Set(episodes.map((ep) => `${showId}:${ep.season}:${ep.episode}`));
    const seriesWide = segments.filter((seg) => !episodeIds.has(String(seg.videoId || '')));
    const shown = episodes.slice(0, EPISODE_CAP);
    let lastSeason: number | null = null;
    return (
        <div>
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
                        {seasonBreak && <h4 class="ep-season">Season {ep.season}</h4>}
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

export default function CatalogApp() {
    const [query, setQuery] = useState('');
    const [debounced, setDebounced] = useState('');
    const [sort, setSort] = useState('segments');
    const [jump, setJump] = useState('');
    const [page, setPage] = useState(0);
    const [rows, setRows] = useState<Row[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [modal, setModal] = useState<{ title: string; id: string } | null>(null);
    const [segments, setSegments] = useState<any[]>([]);
    const [episodes, setEpisodes] = useState<any[]>([]);
    const [episodesOk, setEpisodesOk] = useState(false);
    const [animeIds, setAnimeIds] = useState<AnimeEntry[]>([]);
    const [segLoading, setSegLoading] = useState(false);
    const pageSize = 25;

    useEffect(() => {
        const t = setTimeout(() => {
            setDebounced(query);
            setPage(0);
        }, 250);
        return () => clearTimeout(t);
    }, [query]);

    const SORT_PARAMS: Record<string, [string, string]> = {
        title: ['0', 'asc'],
        segments: ['2', 'desc'],
        newest: ['1', 'desc'],
        oldest: ['1', 'asc']
    };

    const load = () => {
        setLoading(true);
        setError('');
        const [col, dir] = SORT_PARAMS[sort] || SORT_PARAMS.title;
        const params = new URLSearchParams({
            draw: '1',
            start: String(page * pageSize),
            length: String(pageSize),
            'search[value]': debounced,
            'order[0][column]': col,
            'order[0][dir]': dir
        });
        fetch(`/api/catalog?${params}`)
            .then((r) => {
                if (!r.ok) throw new Error('catalog failed');
                return r.json();
            })
            .then((data) => {
                setRows(data.data || []);
                setTotal(data.recordsFiltered || 0);
            })
            .catch(() => setError('The catalog didn\'t load. Check your connection and try again.'))
            .finally(() => setLoading(false));
    };

    useEffect(() => { load(); }, [page, debounced, sort]);

    const pages = Math.max(1, Math.ceil(total / pageSize));

    const openShow = async (title: string, id: string) => {
        setModal({ title, id });
        setSegLoading(true);
        setAnimeIds([]);
        setEpisodes([]);
        setEpisodesOk(false);
        // Per-episode breakdown (arm108): the Contribute worklist
        // endpoint already computes, per episode, which labels are
        // live, in review, unverified, or missing. Merged with the
        // served segments it drives the episode view; if it fails
        // or the show has no episode list (a movie), the modal
        // falls back to the flat segment list below.
        const epsPromise = fetch(`/api/v1/shows/${id}/episodes`)
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
                if (data && Array.isArray(data.episodes)) {
                    setEpisodes(data.episodes);
                    setEpisodesOk(true);
                }
            })
            .catch(() => { });
        // Anime IDs ride along with the segment fetch: a mapped
        // show shows its MyAnimeList / AniList entries in the
        // modal, and any failure or empty result renders nothing
        // extra, exactly as before this existed.
        const idsPromise = fetch(`/api/catalog/${id}/anime-ids`)
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
                if (data && Array.isArray(data.entries)) setAnimeIds(data.entries);
            })
            .catch(() => { });
        try {
            const res = await fetch(`/api/segments/${id}`);
            const data = res.ok ? await res.json() : [];
            setSegments(Array.isArray(data) ? data : []);
        } catch {
            setSegments([]);
        } finally {
            setSegLoading(false);
        }
        await idsPromise;
        await epsPromise;
    };

    const segByVideo = useMemo(() => {
        const map = new Map<string, any[]>();
        for (const seg of segments) {
            const key = String(seg.videoId || '');
            if (!map.has(key)) map.set(key, []);
            map.get(key)!.push(seg);
        }
        return map;
    }, [segments]);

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

    return (
        <div>
            <div class="catalog-toolbar">
                <input
                    type="search"
                    value={query}
                    onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                    placeholder="e.g. The Office"
                    aria-label="Search the catalog"
                />
                <label class="catalog-sort">
                    Sort
                    <select
                        value={sort}
                        onChange={(e) => { setSort((e.target as HTMLSelectElement).value); setPage(0); }}
                        aria-label="Sort the catalog"
                    >
                        <option value="title">Title A to Z</option>
                        <option value="segments">Most segments</option>
                        <option value="newest">Newest first</option>
                        <option value="oldest">Oldest first</option>
                    </select>
                </label>
            </div>
            {!loading && !error && total > 0 && (
                <p class="catalog-count">
                    Showing {page * pageSize + 1}–{Math.min(total, (page + 1) * pageSize)} of {total.toLocaleString('en-US')} shows with at least one indexed episode
                </p>
            )}
            {loading && (
                <div class="skeleton-rows" role="status" aria-label="Loading the catalog">
                    {Array.from({ length: 8 }, (_, i) => (
                        <div class="skeleton-row" key={i}>
                            <div class="skl" style={{ width: `${34 + ((i * 13) % 26)}%`, height: '14px' }} />
                            <div class="skl" style={{ width: '44px', height: '14px' }} />
                            <div class="skl" style={{ width: '58px', height: '14px', marginLeft: 'auto' }} />
                        </div>
                    ))}
                </div>
            )}
            {error && (
                <div>
                    <p class="text-danger">{error}</p>
                    <button class="btn btn-primary" type="button" onClick={load}>Try again</button>
                </div>
            )}
            {!loading && !error && (
                <>
                    <div class="table-container">
                        <table class="catalog-table">
                            <thead>
                                <tr>
                                    <th>Title</th>
                                    <th>Year</th>
                                    <th>Segments</th>
                                    <th></th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.length === 0 && (
                                    <tr><td colSpan={4}>Nothing in the catalog matches yet. Try a different spelling, or add this show on the Contribute page.</td></tr>
                                )}
                                {rows.map((row) => (
                                    <tr key={row[4]}>
                                        <td>
                                            {row[3] > 0 ? (
                                                <button class="catalog-title-link" type="button" onClick={() => openShow(row[0], row[4])}>
                                                    {row[0]}
                                                </button>
                                            ) : row[0]}
                                        </td>
                                        <td>{row[1] || '—'}</td>
                                        <td>{(row[3] || 0).toLocaleString('en-US')}</td>
                                        <td>
                                            {row[3] > 0 ? (
                                                <button class="btn btn-secondary btn-sm" type="button" onClick={() => openShow(row[0], row[4])}>
                                                    View
                                                </button>
                                            ) : '—'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <div class="catalog-pager">
                        <button class="btn btn-secondary btn-sm" type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
                        <span>Page {page + 1} of {pages}</span>
                        <button class="btn btn-secondary btn-sm" type="button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next</button>
                        {pages > 5 && (
                            <span class="catalog-jump">
                                <input
                                    type="number"
                                    min={1}
                                    max={pages}
                                    value={jump}
                                    onInput={(e) => setJump((e.target as HTMLInputElement).value)}
                                    placeholder="Page #"
                                    aria-label="Jump to page"
                                />
                                <button
                                    class="btn btn-secondary btn-sm"
                                    type="button"
                                    onClick={() => {
                                        const n = parseInt(jump, 10);
                                        if (Number.isFinite(n)) setPage(Math.min(pages, Math.max(1, n)) - 1);
                                        setJump('');
                                    }}
                                >
                                    Go
                                </button>
                            </span>
                        )}
                    </div>
                </>
            )}
            {modal && (
                <div class="modal" style={{ display: 'flex' }} onClick={() => setModal(null)}>
                    <div class="modal-content glass-panel" onClick={(e) => e.stopPropagation()}>
                        <div class="modal-header" style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <h3>{modal.title}</h3>
                            <button class="modal-close" type="button" onClick={() => setModal(null)} aria-label="Close">&times;</button>
                        </div>
                        {animeIds.length > 0 && (
                            <div style={{ margin: '4px 0 10px', fontSize: '0.9rem' }}>
                                <strong>Anime IDs</strong>
                                <ul style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
                                    {animeIds.map((entry) => (
                                        <li key={entry.malId}>
                                            {entry.type === 'TV' ? `Season ${entry.season}: ` : ''}
                                            MyAnimeList{' '}
                                            <a href={`https://myanimelist.net/anime/${entry.malId}`} target="_blank" rel="noreferrer">{entry.malId}</a>
                                            {entry.anilistId != null && (
                                                <>
                                                    {' · '}AniList{' '}
                                                    <a href={`https://anilist.co/anime/${entry.anilistId}`} target="_blank" rel="noreferrer">{entry.anilistId}</a>
                                                </>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        {segLoading && <p class="text-muted">Loading skip times...</p>}
                        {!segLoading && episodesOk && episodes.length > 0 && (
                            <EpisodeBreakdown showId={modal.id} episodes={episodes} segByVideo={segByVideo} segments={segments} />
                        )}
                        {!segLoading && !(episodesOk && episodes.length > 0) && sortedSegments.length === 0 && <p class="text-muted">No segments found.</p>}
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
                        <button class="btn btn-secondary" style={{ width: '100%', marginTop: '16px' }} type="button" onClick={() => setModal(null)}>Close</button>
                    </div>
                </div>
            )}
        </div>
    );
}
