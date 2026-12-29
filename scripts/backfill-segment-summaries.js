// Backfill (and rebuild) the per-show segment summaries the
// episodes and season routes read instead of aggregating the
// skips collection on a cold cache. Modeled on
// scripts/bulk-bake-catalog.js, with the operational properties
// a full pass over ~10k shows against the production database
// needs:
//
// - Enumeration streams the skips collection projecting only
//   fullId (plus the catalog's imdbIds), so memory stays flat.
// - Shows are built with a small worker pool (default 2 in
//   flight): each build is one aggregation, and the point is to
//   stop paying that cost per reader, not to hammer Atlas with
//   hundreds of them at once.
// - Resumable: a show with a completed summary is skipped
//   unless --force is passed, so an interrupted run picks up
//   where it left off. Per-episode write hooks keep summaries
//   fresh in the meantime; this script is the bulk catch-up and
//   the repair tool after out-of-band data changes (direct-DB
//   purges bypass the app hooks, exactly like the catalog bake).
// - --verify N: after building, deep-compare the summary-fed
//   fold against the live-rows fold for N sampled shows and
//   report any mismatch. The sample always includes Bleach
//   (tt0434665) when present.
//
// Usage: node scripts/backfill-segment-summaries.js [--force]
//        [--concurrency 2] [--shows tt0434665,tt0388629]
//        [--verify 25] [--delay 50]
require('dotenv').config();
const mongoService = require('../src/services/mongodb');
const skipService = require('../src/services/skip-service');
const skipRepository = require('../src/repositories/skip.repository');
const segmentSummaryRepository = require('../src/repositories/segment-summary.repository');
const { foldShowSegmentRows, mapsFromSegmentSummary } = require('../src/utils/segment-summary');
const { parseFullId } = require('../src/utils/validate');
const { performance } = require('perf_hooks');

function argValue(name, fallback) {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    if (hit) return hit.split('=')[1];
    const idx = process.argv.indexOf(`--${name}`);
    if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
    return fallback;
}

const FORCE = process.argv.includes('--force');
const CONCURRENCY = Math.max(1, parseInt(argValue('concurrency', '2'), 10) || 2);
const DELAY_MS = Math.max(0, parseInt(argValue('delay', '50'), 10) || 0);
const VERIFY_N = Math.max(0, parseInt(argValue('verify', '0'), 10) || 0);
const ONLY = (argValue('shows', '') || '').split(',').map(s => s.trim()).filter(Boolean);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function enumerateShows() {
    if (ONLY.length) return [...new Set(ONLY)];
    const ids = new Set();
    const skips = await mongoService.getCollection('skips');
    const cursor = skips.find({}, { projection: { fullId: 1 } }).batchSize(1000);
    for await (const doc of cursor) {
        const seriesId = parseFullId(doc && doc.fullId).seriesId;
        if (seriesId && /^tt\d+$/.test(seriesId)) ids.add(seriesId);
    }
    const catalog = await mongoService.getCollection('catalog');
    const catCursor = catalog.find({}, { projection: { imdbId: 1 } }).batchSize(1000);
    for await (const doc of catCursor) {
        if (doc && /^tt\d+$/.test(doc.imdbId || '')) ids.add(doc.imdbId);
    }
    return [...ids].sort();
}

// Maps -> one comparable plain object: videoId -> label ->
// {verified, community, any, serving}. Key order normalized by
// construction (sorted inserts), so JSON.stringify equality is
// a true deep equality for this shape.
function normalizeMaps({ byEpisode, servingByEpisode }) {
    const out = {};
    for (const videoId of [...byEpisode.keys()].sort()) {
        const labels = {};
        for (const label of [...byEpisode.get(videoId).keys()].sort()) {
            const st = byEpisode.get(videoId).get(label);
            const entry = { verified: !!st.verified, community: !!st.community, any: !!st.any };
            const sv = servingByEpisode.get(videoId) && servingByEpisode.get(videoId).get(label);
            if (sv) entry.serving = { start: sv.start, end: sv.end, votes: sv.votes || 0 };
            labels[label] = entry;
        }
        out[videoId] = labels;
    }
    return out;
}

async function verifySample(ids) {
    if (!VERIFY_N) return 0;
    const sample = new Set();
    if (ids.includes('tt0434665')) sample.add('tt0434665');
    const step = Math.max(1, Math.floor(ids.length / VERIFY_N));
    for (let i = 0; i < ids.length && sample.size < VERIFY_N; i += step) sample.add(ids[i]);
    let mismatches = 0;
    for (const imdbId of sample) {
        const summary = await skipService.getShowSegmentSummary(imdbId);
        if (!summary) {
            console.log(`VERIFY ${imdbId}: NO SUMMARY (skipped)`);
            mismatches++;
            continue;
        }
        const rows = await skipService.getShowSegmentRows(imdbId);
        const fromRows = normalizeMaps(foldShowSegmentRows(rows));
        const fromSummary = normalizeMaps(mapsFromSegmentSummary(imdbId, summary));
        const a = JSON.stringify(fromRows);
        const b = JSON.stringify(fromSummary);
        if (a === b) {
            console.log(`VERIFY ${imdbId}: MATCH (${Object.keys(fromSummary).length} episodes)`);
        } else {
            mismatches++;
            console.log(`VERIFY ${imdbId}: MISMATCH rows=${a.length}B summary=${b.length}B`);
            const rowKeys = Object.keys(fromRows);
            for (const k of rowKeys) {
                if (JSON.stringify(fromRows[k]) !== JSON.stringify(fromSummary[k])) {
                    console.log(`  first differing episode ${k}: rows=${JSON.stringify(fromRows[k])} summary=${JSON.stringify(fromSummary[k])}`);
                    break;
                }
            }
        }
    }
    return mismatches;
}

async function main() {
    const start = performance.now();
    const ids = await enumerateShows();
    console.log(`Segment summary backfill: ${ids.length} shows, force=${FORCE}, concurrency=${CONCURRENCY}`);

    let built = 0;
    let skipped = 0;
    let failed = 0;
    const failures = [];
    let cursor = 0;

    async function worker() {
        for (;;) {
            const idx = cursor++;
            if (idx >= ids.length) return;
            const imdbId = ids[idx];
            try {
                if (!FORCE) {
                    const existing = await segmentSummaryRepository.findByImdbId(imdbId);
                    if (existing && existing.complete) { skipped++; continue; }
                }
                const summary = await skipService.buildShowSegmentSummary(imdbId);
                if (summary) built++; else { failed++; failures.push(imdbId); }
            } catch (e) {
                failed++;
                failures.push(imdbId);
                console.error(`BUILD ${imdbId} failed: ${e.message}`);
            }
            const done = built + skipped + failed;
            if (done % 25 === 0) {
                const secs = ((performance.now() - start) / 1000).toFixed(0);
                console.log(`Progress: ${done}/${ids.length} (built ${built}, skipped ${skipped}, failed ${failed}) in ${secs}s`);
            }
            if (DELAY_MS) await sleep(DELAY_MS);
        }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    const secs = ((performance.now() - start) / 1000).toFixed(1);
    console.log(`Backfill done in ${secs}s: built ${built}, skipped ${skipped}, failed ${failed}`);
    if (failures.length) console.log(`Failed shows: ${failures.slice(0, 20).join(', ')}${failures.length > 20 ? ' ...' : ''}`);

    const mismatches = await verifySample(ids);
    if (VERIFY_N) console.log(`Verify: ${mismatches} mismatch(es) in sample`);
    process.exit(failed > 0 || mismatches > 0 ? 1 : 0);
}

main().catch(e => {
    console.error('Backfill failed:', e);
    process.exit(1);
});
