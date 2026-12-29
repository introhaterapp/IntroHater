// Conversion attempt policy (arm103): the pure budget arithmetic
// and ladder predicates in web/src/player/lib/player/convert-policy.ts.
//
// Before this module, the conversion budgets stacked serially
// (two 8s size probes, a 12s engine start, a 12s demuxer open,
// then a fresh 15s first-frame clock) and nothing capped the
// total, so a dead candidate held the player for 30s and more
// behind a log line naming a 30s budget that no longer existed.
// These tests pin the one-deadline arithmetic, the playable
// gate predicates, the append-race rule, and the generated log
// copy, plus a drift guard keeping the conversion engine's
// private copies of the constants equal to the canonical ones.

const fs = require('fs');
const os = require('os');
const path = require('path');

const POLICY_TS = path.join(
    __dirname,
    '../../web/src/player/lib/player/convert-policy.ts',
);
const IMPL_TS = path.join(
    __dirname,
    '../../web/src/player/lib/player/private/convert.impl.ts',
);
const IMPL_PRESENT = fs.existsSync(IMPL_TS);

let policy = null;

beforeAll(() => {
    const esbuild = require('esbuild');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-policy-'));
    const out = path.join(dir, 'convert-policy.cjs');
    esbuild.buildSync({
        entryPoints: [POLICY_TS],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: out,
        logLevel: 'silent',
    });
    policy = require(out);
});

describe('convert-policy budget constants', () => {
    it('pins the one budget set', () => {
        expect(policy.FIRST_FRAME_BUDGET_MS).toBe(15_000);
        expect(policy.OPEN_DEADLINE_CAP_MS).toBe(10_000);
        expect(policy.WHOLE_FILE_STALL_MS).toBe(12_000);
        expect(policy.STREAM_STALL_PRE_START_MS).toBe(12_000);
        expect(policy.STREAM_STALL_POST_START_MS).toBe(30_000);
        expect(policy.BLOCK_READ_TIMEOUT_MS).toBe(20_000);
        expect(policy.SIZE_PROBE_TIMEOUT_MS).toBe(8_000);
    });

    it('never lets any pre-playable wait exceed the attempt budget', () => {
        expect(policy.OPEN_DEADLINE_CAP_MS).toBeLessThan(policy.FIRST_FRAME_BUDGET_MS);
        expect(policy.STREAM_STALL_PRE_START_MS).toBeLessThan(policy.FIRST_FRAME_BUDGET_MS);
        expect(policy.WHOLE_FILE_STALL_MS).toBeLessThan(policy.FIRST_FRAME_BUDGET_MS);
    });
});

describe('direct attach policy', () => {
    it('requires growth within the budget and caps even continuous growth', () => {
        expect(policy.directExpired(1000, 1000, 15999, false)).toBe(false);
        expect(policy.directExpired(1000, 1000, 16000, false)).toBe(true);
        expect(policy.directExpired(1000, 15000, 16000, false)).toBe(false);
        expect(policy.directExpired(1000, 15000, 30000, false)).toBe(true);
        expect(policy.directExpired(1000, 45999, 46000, false)).toBe(true);
        expect(policy.directExpired(1000, 1000, 90000, true)).toBe(false);
    });

    it('ignores disjoint ranges beyond the playhead', () => {
        const ranges = { length: 2, start: i => [0, 90][i], end: i => [1, 100][i] };
        expect(policy.bufferedEndAt(ranges, 0)).toBe(1);
        expect(policy.bufferedEndAt(ranges, 5)).toBe(0);
        expect(policy.bufferedEndAt(ranges, 95)).toBe(100);
    });
});

describe('convert-policy deadline arithmetic', () => {
    it('attemptDeadlineAt adds the budget to the start stamp', () => {
        expect(policy.attemptDeadlineAt(1_000)).toBe(1_000 + policy.FIRST_FRAME_BUDGET_MS);
    });

    it('msRemaining floors at zero', () => {
        expect(policy.msRemaining(10_000, 4_000)).toBe(6_000);
        expect(policy.msRemaining(10_000, 10_000)).toBe(0);
        expect(policy.msRemaining(10_000, 25_000)).toBe(0);
    });

    it('nestedTimeoutMs takes the smaller of the cap and what is left', () => {
        // No deadline: the nominal cap stands.
        expect(policy.nestedTimeoutMs(8_000, undefined, 0)).toBe(8_000);
        // Plenty of budget left: the cap stands.
        expect(policy.nestedTimeoutMs(8_000, 100_000, 1_000)).toBe(8_000);
        // Little budget left: the remainder governs.
        expect(policy.nestedTimeoutMs(8_000, 10_000, 7_500)).toBe(2_500);
        // Deadline already passed: nothing may wait.
        expect(policy.nestedTimeoutMs(8_000, 10_000, 12_000)).toBe(0);
    });

    it('openDeadlineMs is the open cap nested inside the attempt deadline', () => {
        expect(policy.openDeadlineMs(undefined, 0)).toBe(policy.OPEN_DEADLINE_CAP_MS);
        expect(policy.openDeadlineMs(60_000, 1_000)).toBe(policy.OPEN_DEADLINE_CAP_MS);
        expect(policy.openDeadlineMs(13_000, 10_000)).toBe(3_000);
    });

    it('the size probe, engine start, open, and first append share one envelope', () => {
        // Walk an attempt: probe at t=0, engine at t=3s, open at
        // t=6s. Every wait is bounded by the SAME deadline, so
        // the pre-playable phase can never exceed the budget no
        // matter how the time is divided up.
        const start = 1_000_000;
        const deadlineAt = policy.attemptDeadlineAt(start);
        const probeWait = policy.nestedTimeoutMs(policy.SIZE_PROBE_TIMEOUT_MS, deadlineAt, start);
        expect(probeWait).toBeLessThanOrEqual(policy.FIRST_FRAME_BUDGET_MS);
        const openWait = policy.openDeadlineMs(deadlineAt, start + 6_000);
        expect(openWait).toBe(9_000);
        expect(policy.msRemaining(deadlineAt, start + 6_000)).toBe(9_000);
        expect(policy.msRemaining(deadlineAt, start + 15_000)).toBe(0);
    });
});

describe('convert-policy first-frame expiry and the append race', () => {
    it('expires only when nothing has appended by the deadline', () => {
        const deadlineAt = 10_000;
        expect(policy.firstFrameExpired(deadlineAt, 9_999, false)).toBe(false);
        expect(policy.firstFrameExpired(deadlineAt, 10_000, false)).toBe(true);
        expect(policy.firstFrameExpired(deadlineAt, 30_000, false)).toBe(true);
    });

    it('an append that already landed satisfies the deadline permanently', () => {
        const deadlineAt = 10_000;
        expect(policy.firstFrameExpired(deadlineAt, 30_000, true)).toBe(false);
    });

    it('the settle re-check lets an in-flight append rescue the attempt', () => {
        // The deadline fired while the SourceBuffer append chain
        // was still in flight; the append landed during the
        // settle wait, so the attempt must NOT be reported as a
        // first-frame timeout.
        expect(policy.appendSettleSatisfies(true)).toBe(true);
        // Nothing landed even after settling: the timeout stands.
        expect(policy.appendSettleSatisfies(false)).toBe(false);
    });
});

describe('convert-policy playable gate', () => {
    it('whole-file conversion is inadmissible once a stream has played', () => {
        expect(policy.canEnterWholeFile(true)).toBe(false);
        expect(policy.canEnterWholeFile(false)).toBe(true);
    });

    it('the pool stops with success once any attempt has played', () => {
        expect(policy.poolShouldStop(true)).toBe(true);
        expect(policy.poolShouldStop(false)).toBe(false);
    });
});

describe('convert-policy log copy', () => {
    it('generates the nothing-playable line from the budget constant', () => {
        const msg = policy.nothingPlayableMessage();
        expect(msg).toBe(
            Math.round(policy.FIRST_FRAME_BUDGET_MS / 1000) +
                ' seconds passed with nothing playable from the conversion, moving on',
        );
        // The stale hardcoded copy named 30 seconds; the budget
        // is 15, so the generated line must not resurrect it.
        expect(msg).not.toContain('30 seconds');
    });
});

describe('convert-policy sourceLabel', () => {
    it('reads a bracketed group plus resolution', () => {
        expect(policy.sourceLabel('[Erai-raws] Bleach - 169 [1080p DSNP WEB-DL AVC].mkv')).toBe(
            'Erai-raws · 1080p',
        );
    });

    it('reads a trailing scene group plus resolution', () => {
        expect(policy.sourceLabel('Some.Movie.2024.720p.WEB-DL-GRP.mkv')).toBe('GRP · 720p');
    });

    it('does not mistake a trailing resolution for a group', () => {
        expect(policy.sourceLabel('Show - 01 - 1080p.mkv')).toBe('1080p');
    });

    it('falls back to a trimmed stem, never a mid-word slice', () => {
        const label = policy.sourceLabel('Bleach - 169.mkv');
        expect(label).toBe('Bleach - 169');
        const long = policy.sourceLabel(
            'A Very Long Show Name With Many Words - 169.mkv',
        );
        expect(long.length).toBeLessThanOrEqual(28);
    });
});

const describeImpl = IMPL_PRESENT ? describe : describe.skip;

describeImpl('convert-policy drift guard (private engine present)', () => {
    const implSrc = IMPL_PRESENT ? fs.readFileSync(IMPL_TS, 'utf8') : '';

    const implConst = (name) => {
        const m = implSrc.match(new RegExp('const ' + name + ' = ([0-9_]+);'));
        return m ? Number(m[1].replace(/_/g, '')) : null;
    };

    it('the engine keeps its own copies of the budget constants', () => {
        expect(implConst('FIRST_FRAME_BUDGET_MS')).toBe(policy.FIRST_FRAME_BUDGET_MS);
        expect(implConst('OPEN_DEADLINE_CAP_MS')).toBe(policy.OPEN_DEADLINE_CAP_MS);
        expect(implConst('WHOLE_FILE_STALL_MS')).toBe(policy.WHOLE_FILE_STALL_MS);
        expect(implConst('STREAM_STALL_PRE_START_MS')).toBe(policy.STREAM_STALL_PRE_START_MS);
        expect(implConst('STREAM_STALL_POST_START_MS')).toBe(policy.STREAM_STALL_POST_START_MS);
        expect(implConst('BLOCK_READ_TIMEOUT_MS')).toBe(policy.BLOCK_READ_TIMEOUT_MS);
        expect(implConst('SIZE_PROBE_TIMEOUT_MS')).toBe(policy.SIZE_PROBE_TIMEOUT_MS);
    });

    it('the engine entry points accept the attempt deadline', () => {
        expect(implSrc).toContain('deadlineAt?: number');
        expect(implSrc).toContain('onComplete?: () => void');
    });

    it('the engine probes size range-first', () => {
        const sizeFn = implSrc.slice(implSrc.indexOf('async function inputSize'));
        const rangeAt = sizeFn.indexOf("Range: 'bytes=0-0'");
        const headAt = sizeFn.indexOf("method: 'HEAD'");
        expect(rangeAt).toBeGreaterThan(-1);
        expect(headAt).toBeGreaterThan(rangeAt);
    });
});
