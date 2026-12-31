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
    const [pulse, setPulse] = useState(false);
    const stripRef = useRef<HTMLDivElement>(null);
    const numRefs = useRef<(HTMLSpanElement | null)[]>([]);
    const statsRef = useRef(stats);
    statsRef.current = stats;
    const rolledRef = useRef(false);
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
                    // under a short fade, never a second roll.
                    // The first read is not an update, and an
                    // update that lands before the roll simply
                    // becomes what the roll lands on.
                    if (loadedRef.current && changed && rolledRef.current) {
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
        <div class={pulse ? 'stats-strip is-updated' : 'stats-strip'} ref={stripRef}>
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
