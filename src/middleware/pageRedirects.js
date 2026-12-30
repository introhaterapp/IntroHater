const fs = require('fs');

// Extensionless page redirects (arm108).
//
// The site's pages are built files (catalog.html, contribute.html,
// and so on), and for most of the site's life the bare path
// (/catalog) answered the branded 404 even though the page exists.
// This middleware 301s a bare single-segment path to its built page
// when one exists. The page set is read from the built dist folder
// at startup, so a page added to the site gains its redirect
// automatically.
//
// Guards, in order:
// - Only GET and HEAD are redirected.
// - /api and /api/* are never touched (API namespace, JSON 404s).
// - Only single-segment paths without a dot are considered, so file
//   URLs (manifest.json, icon.svg), token links (/t/<token>) and
//   addon routes (/<config>/stream/...) can never match.
// - Slugs with live server routes are reserved and never redirect:
//   /configure and /install are the addon setup routes, /login,
//   /logout and /callback belong to the OIDC flow.
// - /play is both the player page and the HLS resolver endpoint:
//   the resolver form carries ?url= and passes through untouched;
//   the bare path (which today answers 400 "Missing url
//   parameter") redirects to the player page.
const RESERVED_SLUGS = new Set(['configure', 'install', 'login', 'logout', 'callback']);

function loadPageSlugs(distDir) {
    try {
        const slugs = new Set(
            fs.readdirSync(distDir)
                .filter((f) => f.endsWith('.html'))
                .map((f) => f.slice(0, -'.html'.length))
        );
        slugs.delete('404');
        for (const reserved of RESERVED_SLUGS) slugs.delete(reserved);
        return slugs;
    } catch {
        return new Set();
    }
}

function createPageRedirects(distDir, slugsOverride) {
    const pages = slugsOverride || loadPageSlugs(distDir);
    return function pageRedirects(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        if (req.path === '/api' || req.path.startsWith('/api/')) return next();
        const match = /^\/([A-Za-z0-9_-]+)\/?$/.exec(req.path);
        if (!match) return next();
        const slug = match[1];
        if (slug === 'index') return res.redirect(301, '/');
        if (RESERVED_SLUGS.has(slug)) return next();
        if (!pages.has(slug)) return next();
        if (slug === 'play' && req.query && req.query.url) return next();
        const qs = req.originalUrl.includes('?')
            ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
            : '';
        return res.redirect(301, `/${slug}.html${qs}`);
    };
}

module.exports = { createPageRedirects, loadPageSlugs, RESERVED_SLUGS };
