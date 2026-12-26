// Build-time stamp for cache-busting first-party public JS URLs.
// Evaluated once when the build loads this module, so every page in a
// single build shares the same value, and every deploy produces fresh
// /js/ URLs that bypass stale browser and CDN caches of the stable paths.
export const ASSET_V = String(Date.now());
