import { defineConfig } from 'astro/config';
import preact from '@astrojs/preact';

export default defineConfig({
    outDir: '../dist',
    integrations: [preact()],
    build: {
        format: 'file',
        assets: '_assets'
    },
    trailingSlash: 'never',
    compressHTML: true,
    // Prefetch (arm134): ordinary page links warm on hover or
    // focus (Astro's own prefetch, no client router), so a
    // navigation, including the poster morph into a show page,
    // starts from a warm cache. Anchors that must never be
    // prefetched (the sign-in and sign-out routes, file
    // downloads, the API record link) carry
    // data-astro-prefetch="false" where they are written, and
    // the server does not count a prefetch as a page view
    // (src/services/daily-stats.js, isPrefetchRequest).
    prefetch: {
        prefetchAll: true,
        defaultStrategy: 'hover'
    }
});
