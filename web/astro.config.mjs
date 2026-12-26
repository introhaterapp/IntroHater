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
    compressHTML: true
});
