'use strict';

// Log redaction for URLs. Addon config URLs and several API calls carry
// debrid keys and tokens in the query string, and the request/error
// loggers print originalUrl verbatim - so credentials were landing in
// plaintext in the server logs.

const SENSITIVE_PARAMS = new Set([
    'rdkey', 'debridkey', 'debrid_key', 'token', 'access_token', 'api_key',
    'apikey', 'api-key', 'key', 'auth', 'password', 'secret', 'tbkey',
    'torboxkey', 'premiumizekey', 'alldebridkey'
]);

function redactUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return rawUrl;
    try {
        const url = new URL(rawUrl, 'http://log.invalid');
        let changed = false;
        for (const name of [...url.searchParams.keys()]) {
            if (SENSITIVE_PARAMS.has(name.toLowerCase())) {
                url.searchParams.set(name, '***');
                changed = true;
            }
        }
        const out = url.pathname + (url.search ? url.search : '');
        return (changed ? out : rawUrl).slice(0, 300);
    } catch {
        return rawUrl.slice(0, 300);
    }
}

module.exports = { redactUrl };
