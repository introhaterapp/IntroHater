// The public sitemap (arm110): the site's static pages plus one
// /show/<id> URL per carried catalog show, generated in process
// and cached for six hours.
//
// Before arm110 the sitemap was a hand-kept static file listing
// only the dozen main pages, so the catalog's shows, the part of
// the site with real per-show content, were not in it at all.
// Zero-coverage universe shows are deliberately NOT listed: their
// pages exist and are addressable, but a sitemap is a list of
// pages we vouch for, and a hundred thousand pages whose content
// is "nothing here yet" would vouch for very little. Carried
// shows only.
//
// Generation is a single distinct-ID read over the catalog; the
// six-hour in-process cache means it costs that read a handful
// of times a day at most. A failed read serves the last good
// copy, or the static pages alone when there is none, so the
// sitemap itself never errors.

const catalogRepository = require('../repositories/catalog.repository');
const log = require('../utils/logger').server;

const BASE_URLS = [
    'https://introhater.com/',
    'https://introhater.com/configure.html',
    'https://introhater.com/stremio.html',
    'https://introhater.com/catalog.html',
    'https://introhater.com/leaderboard.html',
    'https://introhater.com/contribute.html',
    'https://introhater.com/review.html',
    'https://introhater.com/faq.html',
    'https://introhater.com/api.html',
    'https://introhater.com/profile.html',
    'https://introhater.com/privacy.html',
    'https://introhater.com/terms.html'
];

const CACHE_MS = 6 * 60 * 60 * 1000;

function buildSitemapXml(showIds) {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
    for (const url of BASE_URLS) lines.push(`  <url><loc>${url}</loc></url>`);
    for (const id of showIds || []) {
        lines.push(`  <url><loc>https://introhater.com/show/${id}</loc></url>`);
    }
    lines.push('</urlset>');
    return lines.join('\n') + '\n';
}

let cache = { xml: null, at: 0 };
let building = null;

async function getSitemap() {
    if (cache.xml && Date.now() - cache.at < CACHE_MS) return cache.xml;
    if (building) return building;
    building = (async () => {
        try {
            const ids = await catalogRepository.listAllImdbIds();
            cache = { xml: buildSitemapXml(ids), at: Date.now() };
            log.info({ shows: ids.length }, 'Sitemap regenerated');
        } catch (e) {
            log.warn({ err: e.message }, 'Sitemap regeneration failed; serving the previous copy');
            if (!cache.xml) cache = { xml: buildSitemapXml([]), at: Date.now() };
        }
        return cache.xml;
    })();
    try {
        return await building;
    } finally {
        building = null;
    }
}

module.exports = { getSitemap, buildSitemapXml, BASE_URLS };
