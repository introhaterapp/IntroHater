import { useEffect, useState } from 'preact/hooks';

type Stats = {
    submissions?: number;
    segments?: number;
    episodesTracked?: number;
    episodeCount?: number;
    mediaTracked?: number;
    showCount?: number;
    skips?: number;
};

function fmt(n: number) {
    return n.toLocaleString('en-US');
}

export default function LiveStats() {
    const [line, setLine] = useState('Community skip times, updated as people contribute.');

    useEffect(() => {
        fetch('/api/stats')
            .then((r) => (r.ok ? r.json() : null))
            .then((s: Stats | null) => {
                if (!s) return;
                const segments = Number(s.submissions || s.segments);
                const episodes = Number(s.episodesTracked || s.episodeCount);
                const shows = Number(s.mediaTracked || s.showCount);
                const skips = Number(s.skips);
                const parts = [];
                if (Number.isFinite(shows) && shows > 0) parts.push(`${fmt(shows)} shows`);
                if (Number.isFinite(episodes) && episodes > 0) parts.push(`${fmt(episodes)} episodes`);
                if (Number.isFinite(segments) && segments > 0) parts.push(`${fmt(segments)} skip times`);
                if (Number.isFinite(skips) && skips > 0) parts.push(`${fmt(skips)} skips served`);
                if (parts.length) setLine(parts.join(' · '));
            })
            .catch(() => {});
    }, []);

    return <p class="stats-line" id="live-stats">{line}</p>;
}
