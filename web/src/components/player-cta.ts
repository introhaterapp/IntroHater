// Shared markup for the web player call to action.
//
// Astro pages render this through the PlayerCta component. The
// configure page is a legacy raw-HTML body, so configure.astro
// splices this same markup into the page at build time instead of
// keeping a second hand-written copy of the button. Change the
// button here and every surface changes with it.
export function playerCtaHtml(label: string, opts: { arrow?: boolean } = {}): string {
    const arrow = opts.arrow ? ' <span class="arr" aria-hidden="true">→</span>' : '';
    return `<a class="btn btn-primary" href="/play.html">${label} <span class="beta-pill">Beta</span>${arrow}</a>`;
}
