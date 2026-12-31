import { useEffect, useRef, useState } from 'preact/hooks';

type Stats = {
    segments?: number;
    showCount?: number;
    episodeCount?: number;
    skips?: number;
};

// Homepage stats strip (arm108): four headline figures under the
// hero, fed live from GET /api/stats. The baked-in values are the
// production figures at ship time and act as the graceful static
// fallback: if the fetch fails, the strip still shows real numbers
// instead of blanks or a broken line.
//
// arm129: a fifth cell carries the all-time API requests figure.
// It is a static display number (the owner's normalized all-time
// total), so it never joins the live fetch; the four live figures
// behave exactly as before.
//
// arm141: the arm134 count-up roll is gone. The figures render
// at their true values immediately (the baked fallback first,
// then the live fetch as a direct value swap), so no visitor or
// screen reader ever meets an intermediate wrong number. The
// old roll mechanism also duplicated every figure for screen
// readers (an aria-hidden rolling span plus a visually hidden
// sibling carrying the same value); there is now exactly one
// rendered value per cell. The arm136 live polling stays: a
// later read with new numbers swaps them in plainly under the
// short fade.
const FALLBACK = { segments: 581163, shows: 9746, episodes: 182034, skips: 771782 };
const API_TOTAL = 47.6;

function fmt(n: number) {
    return n.toLocaleString('en-US');
}

export default function LiveStats() {
    const [stats, setStats] = useState(FALLBACK);
    const [pulse, setPulse] = useState(false);
    const stripRef = useRef<HTMLDivElement>(null);
    const statsRef = useRef(stats);
    statsRef.current = stats;
    const loadedRef = useRef(false);

    useEffect(() => {
        let cancelled = false;
        let pulseTimer = 0;
        const load = () => {
            fetch('/api/stats')
                .then((r) => (r.ok ? r.json() : null))
                .then((s: Stats | null) => {
                    if (cancelled || !s) return;
                    const next = {
                        segments: Number(s.segments),
                        shows: Number(s.showCount),
                        episodes: Number(s.episodeCount),
                        skips: Number(s.skips)
                    };
                    if (!Object.values(next).every((n) => Number.isFinite(n) && n > 0)) return;
                    const prev = statsRef.current;
                    const changed = prev.segments !== next.segments || prev.shows !== next.shows
                        || prev.episodes !== next.episodes || prev.skips !== next.skips;
                    setStats(next);
                    // Live updates (arm136): a later read that
                    // brings new numbers swaps them in plainly
                    // under a short fade. The first read is not
                    // an update.
                    if (loadedRef.current && changed) {
                        setPulse(true);
                        pulseTimer = window.setTimeout(() => { if (!cancelled) setPulse(false); }, 340);
                    }
                    loadedRef.current = true;
                })
                .catch(() => {});
        };
        load();
        // Poll on a modest interval, only while the tab is
        // visible; a hidden tab fetches nothing, and returning
        // to the tab refreshes at once.
        const timer = window.setInterval(() => {
            if (document.visibilityState === 'visible') load();
        }, 60000);
        const onVisible = () => { if (document.visibilityState === 'visible') load(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            if (pulseTimer) window.clearTimeout(pulseTimer);
            document.removeEventListener('visibilitychange', onVisible);
        };
    }, []);

    const cells: { value: string; label: string }[] = [
        { value: fmt(stats.segments), label: 'Skip times' },
        { value: fmt(stats.shows), label: 'Shows tracked' },
        { value: fmt(stats.episodes), label: 'Episodes' },
        { value: fmt(stats.skips), label: 'Skips served' },
        { value: `${API_TOTAL}M`, label: 'API requests served' }
    ];

    return (
        <div class={pulse ? 'stats-strip is-updated' : 'stats-strip'} ref={stripRef}>
            {cells.map((cell, i) => (
                <div class="stat-cell" key={cell.label}>
                    <span class="stat-num">{cell.value}</span>
                    <span class="stat-label">{cell.label}</span>
                </div>
            ))}
        </div>
    );
}
