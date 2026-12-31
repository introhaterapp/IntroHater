// Typo-tolerant title matching (arm136, the reach pass).
//
// The search surfaces have always matched titles by substring:
// a query either appears inside a title or it finds nothing, so
// one wrong or missing letter ("brkng bad") dead-ended a search
// for a show we carry. This module scores how close a query is
// to a title when the exact machinery found nothing. It is a
// fallback only: the callers run it solely when the exact,
// prefix, substring, and ID paths returned no results at all,
// so a query that is an exact title or a valid ID form keeps
// returning exactly what it returned before, in the same order,
// and fuzzy hits can never outrank or displace a real match.
//
// Scoring is token based. Every query token must find a partner
// token in the title; a token scores by the best of three
// measures against each title token: exact or prefix equality,
// subsequence containment (the query token's letters appear in
// order inside the title token, the classic dropped-letter
// typo), and Levenshtein similarity (substituted letters). A
// title's score is the mean of its query tokens' best scores,
// and titles below the floor are not matches at all. Short
// tokens (under three letters) only count exact or prefix
// partners, so a stray "a" or "of" can never glue a query to
// an unrelated title.

function normalizeTitleText(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

function titleTokens(value) {
    const normalized = normalizeTitleText(value);
    return normalized ? normalized.split(' ') : [];
}

// Letters of `needle` appearing in order inside `word`, the
// share of adjacent needle pairs that stay adjacent in `word`
// reported alongside: a run of kept-together letters is a much
// stronger sign than the same letters scattered.
function subsequenceMatch(needle, word) {
    let ni = 0;
    let lastPos = -1;
    let adjacent = 0;
    for (let wi = 0; wi < word.length && ni < needle.length; wi++) {
        if (word[wi] === needle[ni]) {
            if (lastPos >= 0 && wi === lastPos + 1) adjacent++;
            lastPos = wi;
            ni++;
        }
    }
    if (ni < needle.length) return null;
    const pairs = needle.length - 1;
    return { contiguity: pairs > 0 ? adjacent / pairs : 1 };
}

function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        prev = cur;
    }
    return prev[b.length];
}

function tokenScore(needle, word) {
    if (!needle || !word) return 0;
    if (needle === word) return 1;
    if (needle.length < 3 || word.length < 3) {
        // Short tokens carry too little signal for fuzzy
        // measures, and a long token that merely starts with
        // a two-letter word ("ofice" over "of") is not a
        // match at all. Exact equality already returned 1
        // above; nothing else counts.
        return 0;
    }
    let best = 0;
    if (word.startsWith(needle) || needle.startsWith(word)) best = 0.92;
    const sub = subsequenceMatch(needle, word);
    if (sub) best = Math.max(best, 0.6 + 0.4 * sub.contiguity);
    const maxLen = Math.max(needle.length, word.length);
    const dist = levenshtein(needle, word);
    if (dist <= Math.max(1, Math.floor(maxLen / 3))) {
        best = Math.max(best, 1 - dist / maxLen);
    }
    return best;
}

const TOKEN_FLOOR = 0.55;
const TITLE_FLOOR = 0.62;

// 0 when any query token finds no plausible partner in the
// title; otherwise the mean of the per-token best scores.
function fuzzyTitleScore(query, title) {
    const qTokens = titleTokens(query);
    const tTokens = titleTokens(title);
    if (!qTokens.length || !tTokens.length) return 0;
    let sum = 0;
    for (const qt of qTokens) {
        let best = 0;
        for (const tt of tTokens) {
            const s = tokenScore(qt, tt);
            if (s > best) best = s;
            if (best === 1) break;
        }
        if (best < TOKEN_FLOOR) return 0;
        sum += best;
    }
    return sum / qTokens.length;
}

// Score every item, keep those at or over the floor, best
// first; ties break alphabetically by title so the order is
// deterministic. Returns [{ item, score }]. Pure: the input
// array and its items are not mutated.
function rankFuzzyTitles(items, query, getTitle, options) {
    const opts = options || {};
    const floor = typeof opts.minScore === 'number' ? opts.minScore : TITLE_FLOOR;
    const limit = typeof opts.limit === 'number' ? opts.limit : 20;
    const titleOf = (item) => String((getTitle ? getTitle(item) : item && item.title) || '');
    const scored = [];
    for (const item of Array.isArray(items) ? items : []) {
        const score = fuzzyTitleScore(query, titleOf(item));
        if (score >= floor) scored.push({ item, score, title: titleOf(item) });
    }
    scored.sort((a, b) => (b.score - a.score) || a.title.localeCompare(b.title));
    return scored.slice(0, Math.max(0, limit)).map(({ item, score }) => ({ item, score }));
}

module.exports = {
    normalizeTitleText,
    titleTokens,
    tokenScore,
    fuzzyTitleScore,
    rankFuzzyTitles,
    TOKEN_FLOOR,
    TITLE_FLOOR,
};
