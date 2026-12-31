// The catalog search's starting query (arm118): the homepage
// hero search submits to /catalog.html?q=<term>, and the
// catalog opens with that search already run, so checking a
// show from the front page lands on its results instead of an
// empty search box. Kept as a pure helper so the parsing is
// testable without a DOM.
export function queryFromSearch(search: string): string {
    try {
        return new URLSearchParams(search || '').get('q') || '';
    } catch {
        return '';
    }
}
