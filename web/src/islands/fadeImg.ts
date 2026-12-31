// Blur-up posters (arm134): the island half of the contract
// that web/public/js/site.js keeps for the plain-script
// surfaces. A poster image carries .ih-fade-img, which starts
// it transparent over its box's paper placeholder (the fixed
// 2:3 boxes the poster surfaces already keep, so nothing
// shifts as art arrives). When the image loads it gains
// .is-in and fades in; an image that is already cached at
// attach time gains .is-in.is-cached and shows at once, with
// no fade. The ref callback runs at commit, before paint, so
// the cached check sees the true state of the cache.

export function fadeImgRef(node: HTMLImageElement | null): void {
    if (!node) return;
    if (node.complete && node.naturalWidth > 0) {
        node.classList.add('is-in', 'is-cached');
        return;
    }
    node.addEventListener('load', () => node.classList.add('is-in'), { once: true });
    node.addEventListener('error', () => node.classList.add('is-in'), { once: true });
}

export function fadeImgLoaded(e: Event): void {
    (e.currentTarget as HTMLImageElement).classList.add('is-in');
}
