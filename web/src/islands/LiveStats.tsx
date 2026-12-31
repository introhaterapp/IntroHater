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
// arm134: the figures roll up odometer-style the first time the
// strip scrolls into view, once only, inside the motion pass's
// 300ms ceiling, and land exactly on the true values. The roll
// writes textContent directly on the number spans; the
// component's state always holds the true values, so nothing
// mid-roll is ever the rendered value, and a fetch that lands
// before, during, or after the roll still ends on the truth.
// Screen readers never meet the roll at all: the rolling span
// is aria-hidden and a visually hidden sibling carries the
// plain value from the first render. Reduced motion, and
// browsers without IntersectionObserver, skip the roll and
// simply show the numbers.
const FALLBACK = { segments: 581163, shows: 9746, episodes: 182034, skips: 771782 };
const API_TOTAL = 47.6;
const ROLL_MS = 280;

function fmt(n: number) {
    return n.toLocaleString('en-US');
}

export default function LiveStats() {
    const [stats, setStats] = useState(FALLBACK);
    const stripRef = useRef<HTMLDivElement>(null);
    const numRefs = useRef<(HTMLSpanElement | null)[]>([]);
    const statsRef = useRef(stats);
    statsRef.current = stats;
    const rolledRef = useRef(false);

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

    useEffect(() => {
        const strip = stripRef.current;
        if (!strip) return;
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        if (!('IntersectionObserver' in window)) return;
        let raf = 0;
        const io = new IntersectionObserver((entries) => {
            if (!entries.some((e) => e.isIntersecting)) return;
            io.disconnect();
            if (rolledRef.current) return;
            rolledRef.current = true;
            const started = performance.now();
            const step = (now: number) => {
                const t = Math.min(1, (now - started) / ROLL_MS);
                const eased = 1 - Math.pow(1 - t, 3);
                const s = statsRef.current;
                const targets = [s.segments, s.shows, s.episodes, s.skips];
                targets.forEach((v, i) => {
                    const el = numRefs.current[i];
                    if (el) el.textContent = t >= 1 ? fmt(v) : fmt(Math.round(v * eased));
                });
                const apiEl = numRefs.current[4];
                if (apiEl) apiEl.textContent = t >= 1 ? `${API_TOTAL}M` : `${(API_TOTAL * eased).toFixed(1)}M`;
                if (t < 1) raf = requestAnimationFrame(step);
            };
            raf = requestAnimationFrame(step);
        }, { threshold: 0.35 });
        io.observe(strip);
        return () => {
            io.disconnect();
            if (raf) cancelAnimationFrame(raf);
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
        <div class="stats-strip" ref={stripRef}>
            {cells.map((cell, i) => (
                <div class="stat-cell" key={cell.label}>
                    <span
                        class="stat-num"
                        aria-hidden="true"
                        ref={(el: HTMLSpanElement | null) => { numRefs.current[i] = el; }}
                    >
                        {cell.value}
                    </span>
                    <span class="sr-only">{cell.value}</span>
                    <span class="stat-label">{cell.label}</span>
                </div>
            ))}
        </div>
    );
}
