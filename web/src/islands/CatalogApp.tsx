import { useEffect, useRef, useState } from 'preact/hooks';
import { queryFromSearch } from './catalogQuery';
import { fadeImgRef } from './fadeImg';

// Catalog (arm108 table, arm111 ID chips, arm112 title links,
// arm117 quick-look and row posters, arm125 poster grid default
// with the table kept as a toggle, a designed sort menu in place
// of the native select, and coverage bars fed by the shared
// derivation's figures in the row payload).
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

// Row shape from the DataTables form of /api/catalog: title,
// year, coverage (arm125: the shared derivation's figures for
// this show, or null when the server could not enrich the row),
// total segments, canonical ID.
type Row = [string, string | number, Coverage | null, number, string];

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
// size in CSS, so rows never shift as posters arrive. arm134:
// the image also blur-up fades over the box's paper placeholder
// (fadeImg.ts), unless it is already cached, in which case it
// simply shows.
function Poster({ id, title, sizeClass }: { id: string; title: string; sizeClass: string }) {
    const [failed, setFailed] = useState(false);
    const usable = /^tt\d+$/.test(id) && !failed;
    return (
        <span class={`poster-box ${sizeClass}`} aria-hidden="true">
            {usable ? (
                <img
                    class="ih-fade-img"
                    ref={fadeImgRef}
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

// The coverage bar (arm125, design audit roadmap item 3): a
// thin track under a show's title, filled to the share of its
// tracked episodes that carry timings. The figures are the
// server's shared derivation (utils/coverage), the same numbers
// the show page and the quick-look quote, so the bar can never
// tell a different story from the page it links to. A row the
// server did not enrich renders no bar rather than a wrong one.
function CoverageBar({ coverage }: { coverage: Coverage | null }) {
    if (!coverage) return null;
    const pct = coverage.episodesTracked > 0
        ? Math.round((coverage.episodesWithTimings / coverage.episodesTracked) * 100)
        : 0;
    return (
        <span class="cov">
            <span class="cov-bar" role="img" aria-label={`${pct}% of tracked episodes have timings`}>
                <span class="cov-fill" style={{ width: `${pct}%` }} />
            </span>
            <span class="cov-text">
                {coverage.episodesWithTimings.toLocaleString('en-US')} of {coverage.episodesTracked.toLocaleString('en-US')} episodes timed
            </span>
        </span>
    );
}

// Poster morph arming (arm134): a click on a grid card's
// poster names that one poster for the cross-page transition
// and leaves the show's ID for the show page to match against
// (site.js owns the helper; the CSS and the show page own the
// rest). Any failure here, or a browser without cross-page
// transitions, leaves an ordinary navigation.
function armMorph(e: Event, id: string) {
    const w = window as unknown as { ihArmPosterMorph?: (img: Element | null, showId: string) => void };
    if (typeof w.ihArmPosterMorph !== 'function') return;
    const link = e.currentTarget as HTMLElement | null;
    w.ihArmPosterMorph(link ? link.querySelector('img') : null, id);
}

// Recent searches (arm136): the visitor's last few catalog
// searches, kept in their browser only (site.js owns the
// store, window.ihRecentSearches), offered back as chips while
// the search box is empty. Nothing is sent anywhere; the chips
// only ever set the search box. Guarded the same way as the
// morph helper above: no store, no chips, no error.
type RecentSearchStore = {
    list: () => string[];
    add: (q: string) => void;
    remove: (q: string) => void;
};
function recentSearchStore(): RecentSearchStore | null {
    const w = window as unknown as { ihRecentSearches?: RecentSearchStore };
    return typeof window !== 'undefined' && w.ihRecentSearches ? w.ihRecentSearches : null;
}

const SORT_OPTIONS: { key: string; label: string }[] = [
    { key: 'title', label: 'Title A to Z' },
    { key: 'segments', label: 'Most segments' },
    { key: 'weekly', label: 'Most skipped this week' },
    { key: 'newest', label: 'Newest first' },
    { key: 'oldest', label: 'Oldest first' }
];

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
    const [universeRow, setUniverseRow] = useState(false);
    // Poster grid by default (arm125, design audit roadmap item
    // 3): the play page's grid proved the visual form of this
    // data, so the catalog opens with it and keeps the table one
    // toggle away for power users. The choice is remembered.
    const [view, setView] = useState<'grid' | 'table'>(() => {
        try {
            return typeof window !== 'undefined' && window.localStorage.getItem('ih-catalog-view') === 'table' ? 'table' : 'grid';
        } catch { return 'grid'; }
    });
    const [sortOpen, setSortOpen] = useState(false);
    const sortWrapRef = useRef<HTMLDivElement>(null);
    const [recents, setRecents] = useState<string[]>(() => {
        try { return recentSearchStore()?.list() || []; } catch { return []; }
    });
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

    // A search that stayed put for a beat counts as a search
    // the visitor actually made (arm136): record it locally so
    // the chips and the palette can offer it back. Keystroke
    // debris never settles long enough to be recorded, and a
    // query the hero search already recorded dedupes in the
    // store.
    useEffect(() => {
        const q = debounced.trim();
        if (q.length < 3) return;
        const t = setTimeout(() => {
            const store = recentSearchStore();
            if (store) {
                store.add(q);
                setRecents(store.list());
            }
        }, 1200);
        return () => clearTimeout(t);
    }, [debounced]);

    // The chips show while the box is empty; refresh them when
    // the visitor clears back to empty, in case another surface
    // (the palette) changed the list meanwhile.
    useEffect(() => {
        if (!debounced.trim()) {
            const store = recentSearchStore();
            if (store) setRecents(store.list());
        }
    }, [debounced]);

    const SORT_PARAMS: Record<string, [string, string]> = {
        title: ['0', 'asc'],
        segments: ['2', 'desc'],
        // Column 3 is the server's weekly-skips ranking (arm127,
        // design audit 4.3): skip events clients reported in the
        // last 7 days, counted per show.
        weekly: ['3', 'desc'],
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
                setUniverseRow(data.universeRow === true);
            })
            .catch(() => setError('The catalog didn\'t load. Check your connection and try again.'))
            .finally(() => setLoading(false));
    };

    useEffect(() => { load(); }, [page, debounced, sort]);

    const chooseView = (v: 'grid' | 'table') => {
        setView(v);
        try { window.localStorage.setItem('ih-catalog-view', v); } catch { /* private mode */ }
    };

    // The sort menu closes the way menus do: picking an option,
    // pressing Escape, or clicking anywhere else on the page.
    useEffect(() => {
        if (!sortOpen) return;
        const onDoc = (e: MouseEvent) => {
            if (sortWrapRef.current && !sortWrapRef.current.contains(e.target as Node)) setSortOpen(false);
        };
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSortOpen(false); };
        document.addEventListener('mousedown', onDoc);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDoc);
            document.removeEventListener('keydown', onKey);
        };
    }, [sortOpen]);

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
                    data-ih-search
                    value={query}
                    onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                    placeholder="e.g. The Office"
                    aria-label="Search the catalog"
                />
                {/* The native select retires here (arm125, design
                    audit section 2): it was the one visibly dated
                    control on the site. The sort is a menu in the
                    site's own component language instead, over the
                    same four orderings. */}
                <div class="catalog-sort">
                    <span id="catalog-sort-label">Sort</span>
                    <div class="catalog-sort-wrap" ref={sortWrapRef}>
                        <button
                            type="button"
                            class="catalog-sort-btn"
                            aria-haspopup="listbox"
                            aria-expanded={sortOpen}
                            aria-labelledby="catalog-sort-label"
                            onClick={() => setSortOpen(!sortOpen)}
                        >
                            {SORT_OPTIONS.find((o) => o.key === sort)?.label}
                            <span class="catalog-sort-caret" aria-hidden="true">▾</span>
                        </button>
                        {sortOpen && (
                            <ul class="catalog-sort-menu" role="listbox" aria-labelledby="catalog-sort-label">
                                {SORT_OPTIONS.map((o) => (
                                    <li key={o.key}>
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={sort === o.key}
                                            class={sort === o.key ? 'catalog-sort-option active' : 'catalog-sort-option'}
                                            onClick={() => { setSort(o.key); setPage(0); setSortOpen(false); }}
                                        >
                                            {o.label}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </div>
                <div class="catalog-view-toggle" role="group" aria-label="Catalog view">
                    <button
                        type="button"
                        class={view === 'grid' ? 'active' : ''}
                        aria-pressed={view === 'grid'}
                        onClick={() => chooseView('grid')}
                    >
                        Grid
                    </button>
                    <button
                        type="button"
                        class={view === 'table' ? 'active' : ''}
                        aria-pressed={view === 'table'}
                        onClick={() => chooseView('table')}
                    >
                        Table
                    </button>
                </div>
            </div>
            {!debounced.trim() && recents.length > 0 && (
                <div class="catalog-recents" aria-label="Your recent searches">
                    <span class="catalog-recents-label">Recent</span>
                    {recents.map((q) => (
                        <span class="recent-chip" key={q}>
                            <button type="button" class="recent-chip-main" onClick={() => setQuery(q)}>{q}</button>
                            <button
                                type="button"
                                class="recent-chip-remove"
                                aria-label={`Remove ${q} from recent searches`}
                                onClick={() => {
                                    const store = recentSearchStore();
                                    if (store) {
                                        store.remove(q);
                                        setRecents(store.list());
                                    }
                                }}
                            >
                                <svg class="icon" aria-hidden="true"><use href="/icons.svg#i-close"></use></svg>
                            </button>
                        </span>
                    ))}
                </div>
            )}
            {!loading && !error && total > 0 && (
                <p class="catalog-count">
                    {/* The count caption (arm131, closing the
                        arm122 wording residual): two sentences,
                        one per case, each strictly true. The
                        carried listing counts shows with at
                        least one indexed episode and says so.
                        The universe fallback page's single row
                        is a show with no indexed episodes yet,
                        and the filtered count (which the service
                        reports as 1 for that row) does not
                        describe it, so it gets its own sentence
                        instead of a count it is not part of. */}
                    {universeRow
                        ? <>Showing {rows.length} show{rows.length === 1 ? '' : 's'} with no indexed episodes yet</>
                        : <>Showing {page * pageSize + 1}–{Math.min(total, (page + 1) * pageSize)} of {total.toLocaleString('en-US')} shows with at least one indexed episode</>}
                </p>
            )}
            {loading && view === 'grid' && (
                <div class="catalog-grid" role="status" aria-label="Loading the catalog">
                    {Array.from({ length: 10 }, (_, i) => (
                        <div class="catalog-card catalog-card-skeleton" key={i}>
                            <div class="skl catalog-card-poster-skl" />
                            <div class="catalog-card-body">
                                <div class="skl" style={{ width: '72%', height: '14px' }} />
                                <div class="skl" style={{ width: '46%', height: '12px', marginTop: '8px' }} />
                            </div>
                        </div>
                    ))}
                </div>
            )}
            {loading && view === 'table' && (
                <div class="skeleton-rows" role="status" aria-label="Loading the catalog">
                    {Array.from({ length: 8 }, (_, i) => (
                        <div class="skeleton-row" key={i}>
                            {/* arm126: the poster block joins the
                                lines, so the loading rows carry the
                                same rhythm as the rows they become. */}
                            <div class="skl skeleton-poster" />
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
                    {view === 'grid' && (
                        <div class="catalog-grid">
                            {rows.length === 0 && (
                                <p class="catalog-grid-empty">Nothing in the catalog matches yet. Try a different spelling, or add this show on the <a href={contributeHref}>Contribute page</a>.</p>
                            )}
                            {rows.map((row) => (
                                <article class="catalog-card" key={row[4]}>
                                    <a class="catalog-card-poster" href={`/show/${row[4]}`} aria-label={row[0]} onClick={(e) => armMorph(e, row[4])}>
                                        <Poster id={row[4]} title={row[0]} sizeClass="poster-card" />
                                    </a>
                                    <div class="catalog-card-body">
                                        <div class="catalog-card-title">
                                            <a class="catalog-title-link" href={`/show/${row[4]}`}>{row[0]}</a>
                                            <span class="badge catalog-id-chip">{row[4]}</span>
                                        </div>
                                        <p class="catalog-card-meta">
                                            {[row[1] ? String(row[1]) : null, `${(row[3] || 0).toLocaleString('en-US')} skip times`]
                                                .filter(Boolean)
                                                .join(' · ')}
                                        </p>
                                        <CoverageBar coverage={row[2]} />
                                        {/* arm133: no View button on
                                            the grid card. The poster
                                            and the title already link
                                            to the show page, as in
                                            the play grid; the button
                                            was a leftover from the
                                            table. The table view
                                            keeps its View button and
                                            the quick-look behind it. */}
                                    </div>
                                </article>
                            ))}
                        </div>
                    )}
                    {view === 'table' && (
                    <div class="table-container">
                        <table class="catalog-table">
                            <colgroup>
                                <col class="catalog-col-poster" />
                                <col class="catalog-col-title" />
                                <col class="catalog-col-year" />
                                <col class="catalog-col-segments" />
                                <col class="catalog-col-action" />
                            </colgroup>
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
                                            <CoverageBar coverage={row[2]} />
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
                    )}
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
