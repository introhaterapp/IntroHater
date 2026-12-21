const { createHash } = require('crypto');

/**
 * B-8: conditional-response helper for the segment/catalog read APIs.
 * Sends `payload` as JSON with a strong ETag (sha256 of the body) and, when
 * `lastModified` is given, a Last-Modified header. Honors If-None-Match
 * (preferred) and If-Modified-Since with 304 responses so sync clients can
 * poll cheaply instead of re-downloading unchanged data.
 */
function sendJsonWithETag(req, res, payload, lastModified = null, etagBasis = null) {
    const body = JSON.stringify(payload);
    // etagBasis lets callers exclude volatile envelope fields (e.g. a
    // generatedAt timestamp) from the validator so it stays stable while
    // the underlying data is unchanged.
    const etag = `"${createHash('sha256').update(etagBasis ?? body).digest('hex')}"`;

    res.set('ETag', etag);
    let lastModDate = null;
    if (lastModified) {
        lastModDate = new Date(lastModified);
        if (!isNaN(lastModDate)) {
            res.set('Last-Modified', lastModDate.toUTCString());
        } else {
            lastModDate = null;
        }
    }

    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch) {
        const candidates = ifNoneMatch.split(',').map(s => s.trim().replace(/^W\//, ''));
        if (candidates.includes('*') || candidates.includes(etag)) {
            return res.status(304).end();
        }
    } else if (lastModDate && req.headers['if-modified-since']) {
        const since = new Date(req.headers['if-modified-since']);
        if (!isNaN(since) && lastModDate <= since) {
            return res.status(304).end();
        }
    }

    return res.type('application/json').send(body);
}

module.exports = { sendJsonWithETag };
