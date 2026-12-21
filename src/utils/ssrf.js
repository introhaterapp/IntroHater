'use strict';

// Shared SSRF defenses for every code path that fetches or probes a
// user-supplied URL (HLS proxy, playlist processing, config validation,
// ffprobe). The previous per-file isSafeUrl copies only string-matched a
// few literal prefixes, so a public hostname resolving to a private
// address, CGNAT space, IPv4-mapped IPv6, and redirect-to-private hops
// all sailed through.

const dns = require('dns').promises;
const net = require('net');

// Expands an IPv6 literal (including :: compression and an embedded IPv4
// tail) to its eight 16-bit fields, or null when unparseable.
function expandIpv6(ip) {
    const cleaned = String(ip).toLowerCase().split('%')[0];
    const halves = cleaned.split('::');
    if (halves.length > 2) return null;
    const conv = (groups) => {
        const out = [];
        for (const g of groups) {
            if (g === '') continue;
            if (g.includes('.')) {
                const p = g.split('.').map(Number);
                if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
                out.push((p[0] << 8) | p[1], (p[2] << 8) | p[3]);
            } else {
                const n = parseInt(g, 16);
                if (Number.isNaN(n) || n < 0 || n > 0xffff) return null;
                out.push(n);
            }
        }
        return out;
    };
    const head = conv(halves[0] ? halves[0].split(':') : []);
    if (head === null) return null;
    if (halves.length === 1) return head.length === 8 ? head : null;
    const tail = conv(halves[1] ? halves[1].split(':') : []);
    if (tail === null) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    return [...head, ...new Array(missing).fill(0), ...tail];
}

function isPrivateIpv4(ip) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true;                            // 0.0.0.0/8 "this host"
    if (a === 10) return true;                           // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true;   // CGNAT 100.64.0.0/10
    if (a === 127) return true;                          // loopback
    if (a === 169 && b === 254) return true;             // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;    // RFC1918
    if (a === 192 && b === 0) return true;               // 192.0.0.0/24 + TEST-NET-1 192.0.2.0/24
    if (a === 192 && b === 168) return true;             // RFC1918
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
    if (a === 198 && b === 51) return true;              // TEST-NET-2 198.51.100.0/24
    if (a === 203 && b === 0) return true;               // TEST-NET-3 203.0.113.0/24
    if (a >= 224) return true;                           // multicast + reserved + broadcast
    return false;
}

function isPrivateIp(ip) {
    if (typeof ip !== 'string') return true;
    if (net.isIPv4(ip)) return isPrivateIpv4(ip);
    if (net.isIPv6(ip)) {
        const f = expandIpv6(ip);
        if (!f) return true;
        // ::ffff:a.b.c.d - IPv4-mapped: judge the embedded IPv4 address.
        if (f[0] === 0 && f[1] === 0 && f[2] === 0 && f[3] === 0 && f[4] === 0 && f[5] === 0xffff) {
            return isPrivateIpv4(`${f[6] >> 8}.${f[6] & 0xff}.${f[7] >> 8}.${f[7] & 0xff}`);
        }
        if (f.every((n) => n === 0)) return true;                       // :: unspecified
        if (f.slice(0, 7).every((n) => n === 0) && f[7] === 1) return true; // ::1 loopback
        if ((f[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7 unique local
        if ((f[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10 link-local
        if ((f[0] & 0xff00) === 0xff00) return true;                    // ff00::/8 multicast
        if (f[0] === 0x2001 && f[1] === 0x0db8) return true;            // documentation range
        return false;
    }
    return true; // not an IP literal at all
}

function parseHttpUrl(urlStr) {
    try {
        const url = new URL(urlStr);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url;
    } catch {
        return null;
    }
}

function isLocalHostname(host) {
    return host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || host.endsWith('.internal')
        || host.endsWith('.home.arpa');
}

// Synchronous check: protocol, local hostnames, and IP literals (including
// mapped/encoded forms the URL parser normalizes). A public hostname can
// only be cleared by resolveAndCheck - DNS is async.
function isSafeUrl(urlStr) {
    const url = parseHttpUrl(urlStr);
    if (!url) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (!host || isLocalHostname(host)) return false;
    if (net.isIP(host)) return !isPrivateIp(host);
    return true;
}

// Full check: resolves the hostname and requires EVERY resolved address
// to be public, so a name that resolves to a private address (rebinding
// or a split-horizon record) is rejected.
async function resolveAndCheck(urlStr) {
    const url = parseHttpUrl(urlStr);
    if (!url) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (!host || isLocalHostname(host)) return false;
    if (net.isIP(host)) return !isPrivateIp(host);
    let records;
    try {
        records = await dns.lookup(host, { all: true, verbatim: true });
    } catch {
        return false;
    }
    if (!records || records.length === 0) return false;
    return records.every((r) => !isPrivateIp(r.address));
}

// Fetches with axios following redirects manually, re-running the full
// DNS check at every hop so a public URL cannot bounce the request onto
// a private target. Returns { res, finalUrl }.
async function fetchFollowingSafeRedirects(axios, urlStr, options = {}) {
    const { maxHops = 5, allowPrivate = false, ...axiosOpts } = options;
    let current = urlStr;
    for (let hop = 0; hop <= maxHops; hop++) {
        if (!allowPrivate && !(await resolveAndCheck(current))) {
            const err = new Error(`Refusing to fetch unsafe URL: ${current}`);
            err.code = 'UNSAFE_URL';
            throw err;
        }
        const method = (axiosOpts.method || 'GET').toLowerCase();
        const call = typeof axios[method] === 'function'
            ? axios[method].bind(axios)
            : axios.request.bind(axios);
        const res = await call(current, {
            ...axiosOpts,
            maxRedirects: 0,
            validateStatus: (status) => status >= 200 && status < 400
        });
        if (res.status >= 300 && res.status < 400 && res.headers && res.headers.location) {
            current = new URL(res.headers.location, current).toString();
            continue;
        }
        // Axios instances that followed redirects internally (or mocks that
        // simulate it) report the landing URL on the response; honor it.
        const reported = res.request && res.request.res && res.request.res.responseUrl;
        return { res, finalUrl: reported || current };
    }
    const err = new Error('Too many redirects');
    err.code = 'TOO_MANY_REDIRECTS';
    throw err;
}

module.exports = { isPrivateIp, isSafeUrl, resolveAndCheck, fetchFollowingSafeRedirects };
