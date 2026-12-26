import { useEffect, useRef, useState } from 'preact/hooks';

const DURATION = 42 * 60 + 10;
const INTRO_START = 2 * 60 + 5;
const INTRO_END = 4 * 60 + 8;

function fmt(total: number) {
    const m = Math.floor(total / 60);
    const s = Math.floor(total % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function SkipDemo() {
    const [time, setTime] = useState(INTRO_START - 8);
    const [playing, setPlaying] = useState(true);
    const [skipped, setSkipped] = useState(false);
    const raf = useRef<number>(0);
    const last = useRef<number>(0);
    const timeRef = useRef(time);
    timeRef.current = time;

    useEffect(() => {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduce) {
            setTime(INTRO_END + 2);
            setSkipped(true);
            setPlaying(false);
            return;
        }
        const tick = (now: number) => {
            if (!last.current) last.current = now;
            const dt = (now - last.current) / 1000;
            last.current = now;
            if (playing) {
                let next = timeRef.current + dt * 8;
                if (next >= INTRO_START && next < INTRO_END) {
                    next = INTRO_END;
                    setSkipped(true);
                }
                if (next >= INTRO_END + 18) {
                    next = INTRO_START - 8;
                    setSkipped(false);
                }
                setTime(next);
            }
            raf.current = requestAnimationFrame(tick);
        };
        raf.current = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf.current);
    }, [playing]);

    const replay = () => {
        setTime(INTRO_START - 8);
        setSkipped(false);
        setPlaying(true);
        last.current = 0;
    };

    const pct = (time / DURATION) * 100;
    const introLeft = (INTRO_START / DURATION) * 100;
    const introWidth = ((INTRO_END - INTRO_START) / DURATION) * 100;

    return (
        <div class="skip-demo" id="skip-demo">
            <div class="skip-screen" aria-hidden="true">
                <div class="show-label">Tonight's episode</div>
                <div class={`skip-badge ${skipped ? 'show' : ''}`}>✓ Intro skipped</div>
            </div>
            <div class="timeline" role="img" aria-label="Playback timeline with a marked intro segment">
                <div class="intro" style={{ left: `${introLeft}%`, width: `${introWidth}%` }} />
                <div class="played" style={{ width: `${pct}%` }} />
                <div class="head" style={{ left: `${pct}%` }} />
            </div>
            <div class="demo-controls">
                <span class="demo-time">{fmt(time)} / {fmt(DURATION)}</span>
                <div style={{ display: 'flex', gap: '8px' }}>
                    <button class="btn btn-secondary btn-sm" type="button" onClick={() => setPlaying(!playing)}>
                        {playing ? 'Pause' : 'Play'}
                    </button>
                    <button class="btn btn-primary btn-sm" type="button" onClick={replay}>
                        Replay skip
                    </button>
                </div>
            </div>
        </div>
    );
}
