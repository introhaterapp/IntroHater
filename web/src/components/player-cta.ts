// Shared markup for the web player call to action.
//
// Astro pages render this through the PlayerCta component. The
// configure page is a legacy raw-HTML body, so configure.astro
// splices this same markup into the page at build time instead of
// keeping a second hand-written copy of the button. Change the
// button here and every surface changes with it.
// The arrow is an inline SVG, not the U+2192 character: that glyph
// has no coverage in the self-hosted fonts' latin subsets, so the
// character depended on OS symbol-font fallback (which a minimal
// browser renders as junk). The Beta pill text is plain ASCII and
// stays exactly as it is.
const ARROW_SVG = '<svg width="15" height="12" viewBox="0 0 15 12" fill="none" aria-hidden="true" focusable="false"><path d="M1 6h12M9 1.5 13.5 6 9 10.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export function playerCtaHtml(label: string, opts: { arrow?: boolean } = {}): string {
    const arrow = opts.arrow ? ` <span class="arr" aria-hidden="true">${ARROW_SVG}</span>` : '';
    return `<a class="btn btn-primary" href="/play.html">${label} <span class="beta-pill">Beta</span>${arrow}</a>`;
}
