// Title ranking shared by every search surface (arm122, audit
// round 4 P2): titles that start with the query rank ahead of
// titles that merely contain it, and each class is alphabetical,
// so a franchise query puts the main series ahead of its own
// specials and spin-offs ("Frieren" returns "Frieren: Beyond
// Journey's End" ahead of "Frieren: Beyond Journey's End
// Original Mini-Anime") on the catalog search, the v1 search,
// and /api/search alike. Pure: input order does not matter and
// nothing is mutated. getTitle extracts the title from an item;
// it defaults to the item's `title` field (pass a getter for the
// OMDB-shaped `Title` field /api/search merges).
function rankByTitleQuery(items, query, getTitle) {
    const needle = String(query || '').trim().toLowerCase();
    const list = Array.isArray(items) ? items.slice() : [];
    if (!needle) return list;
    const titleOf = (item) => String((getTitle ? getTitle(item) : item && item.title) || '');
    return list.sort((a, b) => {
        const ta = titleOf(a);
        const tb = titleOf(b);
        const pa = ta.toLowerCase().startsWith(needle) ? 0 : 1;
        const pb = tb.toLowerCase().startsWith(needle) ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return ta.localeCompare(tb);
    });
}

module.exports = { rankByTitleQuery };
