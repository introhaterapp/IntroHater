// Rebuild the anime ID map (the animeIdMap collection) from the
// community anime ID cross-reference dataset. The server keeps
// the map fresh on its own (boot prewarm plus a daily staleness
// check), so this script is the manual route: seed a fresh
// database, force a rebuild after dataset fixes, or verify what
// the current dataset produces before it lands.
//
// Usage: node scripts/refresh-anime-id-map.js [--dry-run]
//   --dry-run  build the entries and print the count and a few
//              samples without writing to the database.

require('dotenv').config();

const animeIdMap = require('../src/services/anime-id-map');
const repository = require('../src/repositories/anime-id-map.repository');
const mongoService = require('../src/services/mongodb');
const axios = require('axios');

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    if (dryRun) {
        const res = await axios.get(animeIdMap.DATASET_URL, {
            timeout: 30000,
            maxContentLength: 64 * 1024 * 1024
        });
        const entries = animeIdMap.buildEntries(res.data);
        console.log(`Dataset entries after the strict build rules: ${entries.length}`);
        for (const probe of [52991, 40748, 51009, 16498, 25777]) {
            const hit = entries.find(e => e.malId === probe);
            console.log(`  mal ${probe}: ${hit ? `${hit.imdbId} season ${hit.season} (${hit.type})` : 'not mapped'}`);
        }
        return;
    }
    const count = await animeIdMap.refresh();
    const stored = await repository.countEntries();
    console.log(`Anime ID map rebuilt: ${count} entries built, ${stored} stored.`);
}

main()
    .then(async () => {
        await mongoService.close();
        process.exit(0);
    })
    .catch(async (e) => {
        console.error('Anime ID map refresh failed:', e.message);
        await mongoService.close().catch(() => { });
        process.exit(1);
    });
