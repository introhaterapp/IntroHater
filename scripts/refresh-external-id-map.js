// Rebuild the external ID map (the externalIdMap collection:
// TMDB and TVDB IDs translated to IMDb IDs) from its two
// cross-reference sources, the community anime ID dataset and
// Wikidata. The server keeps the map fresh on its own (boot
// prewarm plus a daily staleness check), so this script is the
// manual route: seed a fresh database, force a rebuild after
// source fixes, or verify what the current sources produce
// before it lands.
//
// Usage: node scripts/refresh-external-id-map.js [--dry-run]
//   --dry-run  build the entries and print counts and a few
//              samples without writing to the database.

require('dotenv').config();

const externalIdMap = require('../src/services/external-id-map');
const repository = require('../src/repositories/external-id-map.repository');
const mongoService = require('../src/services/mongodb');
const axios = require('axios');

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    if (dryRun) {
        // Same fetch the refresh performs, minus the write.
        const fribbRes = await axios.get(externalIdMap.FRIBB_URL, {
            timeout: 30000,
            maxContentLength: 64 * 1024 * 1024
        });
        const wikidata = [];
        for (const q of externalIdMap.SPARQL_QUERIES) {
            // One page per property is enough for a sample count.
            const query = `SELECT ?imdb ?x WHERE { ?item wdt:P345 ?imdb; wdt:${q.property} ?x. } ORDER BY ?item LIMIT 25000 OFFSET 0`;
            const res = await axios.get(externalIdMap.SPARQL_URL, {
                params: { query, format: 'json' },
                timeout: 90000,
                maxContentLength: 64 * 1024 * 1024,
                headers: { 'User-Agent': 'IntroHaterExternalIdMap/1.0 (https://introhater.com)', Accept: 'application/sparql-results+json' }
            });
            for (const b of res.data.results.bindings) {
                const externalId = parseInt(b.x.value, 10);
                if (/^tt\d{7,10}$/.test(b.imdb.value) && Number.isInteger(externalId) && externalId > 0) {
                    wikidata.push({ provider: q.provider, mediaType: q.mediaType, externalId, imdbId: b.imdb.value });
                }
            }
        }
        const docs = externalIdMap.buildEntries({ fribb: fribbRes.data, wikidata });
        console.log(`Map docs after the strict build rules (first SPARQL page per property): ${docs.length}`);
        console.log(`  tmdb show entries: ${docs.filter(d => d.provider === 'tmdb' && d.kind === 'show').length}`);
        console.log(`  tvdb show entries: ${docs.filter(d => d.provider === 'tvdb' && d.kind === 'show').length}`);
        console.log(`  season entries: ${docs.filter(d => d.kind === 'season').length}`);
        for (const probe of [['tmdb', 30984], ['tmdb', 71446], ['tvdb', 121361], ['tvdb', 75682]]) {
            const hit = docs.find(d => d.provider === probe[0] && d.externalId === probe[1] && d.kind === 'show');
            console.log(`  ${probe[0]} ${probe[1]}: ${hit ? hit.imdbId : 'not mapped'}`);
        }
        return;
    }
    const count = await externalIdMap.refresh();
    const stored = await repository.countEntries();
    const meta = await repository.getMeta();
    console.log(`External ID map rebuilt: ${count} entries built, ${stored} stored.`);
    if (meta && meta.counts) console.log('Counts:', JSON.stringify(meta.counts));
}

main()
    .then(async () => {
        await mongoService.close();
        process.exit(0);
    })
    .catch(async (e) => {
        console.error('External ID map refresh failed:', e.message);
        await mongoService.close().catch(() => { });
        process.exit(1);
    });
