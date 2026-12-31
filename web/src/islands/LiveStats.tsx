import { useEffect, useState } from 'preact/hooks';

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
const FALLBACK = { segments: 581163, shows: 9746, episodes: 182034, skips: 771782 };

function fmt(n: number) {
    return n.toLocaleString('en-US');
}

export default function LiveStats() {
    const [stats, setStats] = useState(FALLBACK);

    useEffect(() => {
        fetch('/api/stats')
            .then((r) => (r.ok ? r.json() : null))
            .then((s: Stats | null) => {
                if (!s) return;
                const next = {
                    segments: Number(s.segments),
                    shows: Number(s.showCount),
                    episodes: Number(s.episodeCount),
                    skips: Number(s.skips)
                };
                if (Object.values(next).every((n) => Number.isFinite(n) && n > 0)) setStats(next);
            })
            .catch(() => {});
    }, []);

    return (
        <div class="stats-strip">
            <div class="stat-cell">
                <span class="stat-num">{fmt(stats.segments)}</span>
                <span class="stat-label">Skip times</span>
            </div>
            <div class="stat-cell">
                <span class="stat-num">{fmt(stats.shows)}</span>
                <span class="stat-label">Shows tracked</span>
            </div>
            <div class="stat-cell">
                <span class="stat-num">{fmt(stats.episodes)}</span>
                <span class="stat-label">Episodes</span>
            </div>
            <div class="stat-cell">
                <span class="stat-num">{fmt(stats.skips)}</span>
                <span class="stat-label">Skips served</span>
            </div>
            <div class="stat-cell">
                <span class="stat-num">47.6M</span>
                <span class="stat-label">API requests served</span>
            </div>
        </div>
    );
}
