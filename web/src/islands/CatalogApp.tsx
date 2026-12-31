import { useEffect, useRef, useState } from 'preact/hooks';
import { queryFromSearch } from './catalogQuery';

// Catalog (arm108 table, arm111 ID chips, arm112 title links,
// arm117 quick-look and row posters).
//
// The View pop-up used to be a second episode surface: it waited
// on two full payloads (about 1.36 MB for One Piece) behind a
// bare "Loading skip times..." line, then rendered every episode
// as one flat list (about 5,989 DOM nodes for One Piece) with
// segments out of order and a "Missing:" line under nearly every
// episode (audit round 2, D4). Since arm112 the show page is the
// one episode surface, so arm117 demotes the pop-up to a
// quick-look: it paints instantly from what the catalog row
// already carries (title, year, IMDb ID, skip-time count, poster),
// fills in the four shared coverage figures from the coverage-only
// endpoint (the same derivation the show page and search quote,
// utils/coverage via getShowCoverageFull), and makes the Full
// show page button the primary action. No episode list, no
// segment payload, nothing that can stall on a cold cache.

type Row = [string, string | number, unknown, number, string];

type AnimeEntry = { malId: number; anilistId: number | null; season: number | null; type: string };

type Coverage = {
    episodesTracked: number;
    episodesWithTimings: number;
    seasonsCovered: number;
    totalSegments: number;
};

function tileInitials(title: string): string {
    const words = title.split(/\s+/).filter(Boolean);
    return words.slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('') || '?';
}

// Metahub poster with the arm112 fallback behavior: art that is
// missing or fails to load becomes a designed tile with the
// show's initials, never a broken image. The box has a fixed
// size in CSS, so rows never shift as posters arrive.
function Poster({ id, title, sizeClass }: { id: string; title: string; sizeClass: string }) {
    const [failed, setFailed] = useState(false);
    const usable = /^tt\d+$/.test(id) && !failed;
    return (
        <span class={`poster-box ${sizeClass}`} aria-hidden="true">
            {usable ? (
                <img
                    src={`https://images.metahub.space/poster/medium/${id}/img`}
                    alt=""
                    loading="lazy"
                    onError={() => setFailed(true)}
                />
            ) : (
                <span class="poster-tile">{tileInitials(title)}</span>
            )}
        </span>
    );
}

export default function CatalogApp() {
    // The homepage hero search lands here with ?q=<term>
    // (arm118): open with that search already run. Both states
    // start from the URL so the first fetch carries the term
    // instead of flashing the unfiltered catalog first.
    const [query, setQuery] = useState(() => queryFromSearch(typeof window !== 'undefined' ? window.location.search : ''));
    const [debounced, setDebounced] = useState(() => queryFromSearch(typeof window !== 'undefined' ? window.location.search : ''));
    const [sort, setSort] = useState('segments');
    const [jump, setJump] = useState('');
    const [page, setPage] = useState(0);
    const [rows, setRows] = useState<Row[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [modal, setModal] = useState<{ title: string; id: string; year: string | number; segments: number } | null>(null);
    const [coverage, setCoverage] = useState<Coverage | null>(null);
    const [coverageFailed, setCoverageFailed] = useState(false);
    const [animeIds, setAnimeIds] = useState<AnimeEntry[]>([]);
    const openSeq = useRef(0);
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

    // The empty state's path to Contribute (arm122, audit round 4
    // P1): the sentence used to name the page without linking it.
    // The contribute flow accepts an IMDb ID prefill, so an ID
    // search carries its ID into the form; anything else lands on
    // the plain page.
    const trimmedQuery = debounced.trim();
    const contributeHref = /^tt\d+$/i.test(trimmedQuery)
        ? `/contribute.html?imdb=${trimmedQuery.toLowerCase()}`
        : '/contribute.html';

    // Quick-look open: everything the first paint needs is already
    // on the row, so the pop-up renders in the same frame as the
    // click. Two small fetches follow: the coverage figures (one
    // tiny payload, the shared derivation) and the anime ID
    // entries (arm106; a mapped show shows its MyAnimeList /
    // AniList entries, and any failure renders nothing extra).
    // The sequence counter keeps a slow answer for a show the
    // visitor already clicked away from from landing in the
    // pop-up now showing a different show.
    const openShow = (row: Row) => {
        const seq = ++openSeq.current;
        setModal({ title: row[0], id: row[4], year: row[1], segments: row[3] || 0 });
        setCoverage(null);
        setCoverageFailed(false);
        setAnimeIds([]);
        fetch(`/api/v1/shows/${row[4]}/coverage`)
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
                if (openSeq.current !== seq) return;
                if (data && data.coverage) setCoverage(data.coverage);
                else setCoverageFailed(true);
            })
            .catch(() => { if (openSeq.current === seq) setCoverageFailed(true); });
        fetch(`/api/catalog/${row[4]}/anime-ids`)
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
                if (openSeq.current === seq && data && Array.isArray(data.entries)) setAnimeIds(data.entries);
            })
            .catch(() => { });
    };

    const closeModal = () => {
        openSeq.current++;
        setModal(null);
    };

    const coveragePct = coverage && coverage.episodesTracked > 0
        ? Math.round((coverage.episodesWithTimings / coverage.episodesTracked) * 100)
        : 0;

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
                                    <th><span class="sr-only">Poster</span></th>
                                    <th>Title</th>
                                    <th>Year</th>
                                    <th>Segments</th>
                                    <th></th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.length === 0 && (
                                    <tr><td colSpan={5}>Nothing in the catalog matches yet. Try a different spelling, or add this show on the <a href={contributeHref}>Contribute page</a>.</td></tr>
                                )}
                                {rows.map((row) => (
                                    <tr key={row[4]}>
                                        <td class="catalog-poster-cell">
                                            <Poster id={row[4]} title={row[0]} sizeClass="poster-row" />
                                        </td>
                                        <td>
                                            {/* arm112: the title links to the show's own
                                                page; the View button opens the quick-look,
                                                so both paths stay one click away. */}
                                            <a class="catalog-title-link" href={`/show/${row[4]}`}>{row[0]}</a>
                                            {/* arm111: same-title rows (the two One Piece
                                                entries, the two Dragon Ball Z entries) were
                                                indistinguishable; the IMDb ID chip tells
                                                them apart alongside the year column. */}
                                            <span class="badge catalog-id-chip">{row[4]}</span>
                                        </td>
                                        <td>{row[1] || '—'}</td>
                                        <td>{(row[3] || 0).toLocaleString('en-US')}</td>
                                        <td>
                                            {row[3] > 0 ? (
                                                <button class="btn btn-secondary btn-sm" type="button" onClick={() => openShow(row)}>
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
                <div class="modal" style={{ display: 'flex' }} onClick={closeModal}>
                    <div class="modal-content glass-panel" onClick={(e) => e.stopPropagation()}>
                        <div class="modal-header" style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <h3>{modal.title}</h3>
                            <button class="modal-close" type="button" onClick={closeModal} aria-label="Close">&times;</button>
                        </div>
                        <div class="ql-head">
                            <Poster id={modal.id} title={modal.title} sizeClass="poster-ql" />
                            <div class="ql-id">
                                <p class="ql-sub">
                                    {[modal.year ? String(modal.year) : null, `${modal.segments.toLocaleString('en-US')} skip times recorded`]
                                        .filter(Boolean)
                                        .join(' · ')}
                                </p>
                                <span class="badge catalog-id-chip">{modal.id}</span>
                            </div>
                        </div>
                        {!coverage && !coverageFailed && (
                            <div class="show-stats ql-stats" role="status" aria-label="Loading coverage">
                                {Array.from({ length: 4 }, (_, i) => (
                                    <div class="show-stat" key={i}>
                                        <div class="skl" style={{ width: '58px', height: '26px' }} />
                                        <div class="skl" style={{ width: '86px', height: '13px', marginTop: '5px' }} />
                                    </div>
                                ))}
                            </div>
                        )}
                        {coverageFailed && (
                            <p class="text-muted">Coverage details did not load. The full show page has everything.</p>
                        )}
                        {coverage && (
                            <div class="show-stats ql-stats">
                                <div class="show-stat">
                                    <span class="show-stat-num">{coverage.episodesTracked.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">episodes tracked</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{coverage.episodesWithTimings.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">episodes with timings</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{coverage.seasonsCovered.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">seasons covered</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{coverage.totalSegments.toLocaleString('en-US')}</span>
                                    <span class="show-stat-label">skip times</span>
                                </div>
                                <div class="show-stat">
                                    <span class="show-stat-num">{coveragePct}%</span>
                                    <span class="show-stat-label">of episodes timed</span>
                                </div>
                            </div>
                        )}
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
                        <a class="btn btn-primary" style={{ display: 'block', width: '100%', marginTop: '16px', textAlign: 'center' }} href={`/show/${modal.id}`}>Full show page</a>
                        <button class="btn btn-secondary" style={{ width: '100%', marginTop: '10px' }} type="button" onClick={closeModal}>Close</button>
                    </div>
                </div>
            )}
        </div>
    );
}
