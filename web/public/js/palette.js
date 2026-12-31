/* Command palette (arm128, design audit 4.1 and 4.7, roadmap
   item 8). One search surface for the whole site: Ctrl+K or
   Cmd+K (or the header's Search button) opens it from anywhere,
   it searches shows through the v1 search (the arm116/arm122
   resolver: names, IMDb, TMDB, and TVDB IDs, universe shows
   included) with poster thumbs and coverage, and it carries a
   short list of page and action entries underneath. Keyboard
   first: arrows move, Enter opens, Escape closes. Recent picks
   are remembered locally. The same script owns the "/" shortcut
   (audit 4.7): on pages with a marked search field, "/" focuses
   it instead of typing a slash into the page. */
(function () {
    'use strict';

    var RECENT_KEY = 'ih-palette-recent-v1';
    var PAGES = [
        { t: 'Watch in the player', h: '/play.html', k: 'watch player play video' },
        { t: 'Catalog', h: '/catalog.html', k: 'catalog browse shows all' },
        { t: 'Contribute a timing', h: '/contribute.html', k: 'contribute add timing submit new' },
        { t: 'Review queue', h: '/review.html', k: 'review queue vote check' },
        { t: 'Leaderboard', h: '/leaderboard.html', k: 'leaderboard top contributors rank' },
        { t: 'Get an API key', h: '/api-keys.html', k: 'api key console developer token' },
        { t: 'Install IntroHater', h: '/configure.html', k: 'install setup stremio jellyfin emby kodi mpv extension' },
        { t: 'API docs', h: '/api-docs/', k: 'api docs reference developer' },
        { t: 'Your profile', h: '/profile.html', k: 'profile account badges' },
        { t: 'FAQ', h: '/faq.html', k: 'faq help questions' }
    ];

    function escHtml(v) {
        if (typeof window.esc === 'function') return window.esc(v);
        return String(v == null ? '' : v).replace(/[&<>\"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function initials(title) {
        var words = String(title || '').split(/\s+/).filter(Boolean);
        if (words.length >= 2) return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
        return (words[0] || '?').slice(0, 2).toUpperCase();
    }

    var overlay = null;
    var input = null;
    var resultsEl = null;
    var items = []; // flat list of {el, href} in render order
    var activeIdx = -1;
    var seq = 0;
    var lastQuery = '';
    var debounce = null;
    var lastFocus = null;
    var built = false;

    function build() {
        if (built) return;
        built = true;
        overlay = document.createElement('div');
        overlay.className = 'ih-palette';
        overlay.id = 'ih-palette';
        overlay.hidden = true;
        overlay.innerHTML =
            '<div class="palette-panel" role="dialog" aria-modal="true" aria-label="Search IntroHater">' +
            '<div class="palette-input-row">' +
            '<svg class="icon" aria-hidden="true"><use href="/icons.svg#i-search"></use></svg>' +
            '<input id="ih-palette-input" class="palette-input" type="search" placeholder="Search shows by name or ID (tt…, tmdb:…, tvdb:…)" autocomplete="off" spellcheck="false" aria-label="Search shows" aria-expanded="true" aria-controls="ih-palette-results" />' +
            '<kbd class="palette-esc" aria-hidden="true">esc</kbd>' +
            '</div>' +
            '<div id="ih-palette-results" class="palette-results" role="listbox" aria-label="Results"></div>' +
            '<div class="palette-foot" aria-hidden="true"><span>↑↓ move</span><span>Enter opens</span><span>Esc closes</span></div>' +
            '</div>';
        document.body.appendChild(overlay);
        input = overlay.querySelector('#ih-palette-input');
        resultsEl = overlay.querySelector('#ih-palette-results');
        overlay.addEventListener('mousedown', function (e) {
            if (e.target === overlay) close();
        });
        input.addEventListener('input', function () {
            var q = input.value.trim();
            if (debounce) clearTimeout(debounce);
            if (!q) { renderHome(); return; }
            debounce = setTimeout(function () { runSearch(q); }, 160);
        });
        input.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
                e.preventDefault(); setActive(activeIdx + 1);
            } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
                e.preventDefault(); setActive(activeIdx - 1);
            } else if (e.key === 'Enter') {
                var it = items[activeIdx];
                if (it) { e.preventDefault(); activate(it); }
            } else if (e.key === 'Escape') {
                e.preventDefault(); close();
            }
        });
    }

    function readRecents() {
        try {
            var raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
            return Array.isArray(raw) ? raw.filter(function (r) { return r && r.t && r.h; }).slice(0, 5) : [];
        } catch (e) { return []; }
    }

    function saveRecent(entry) {
        try {
            var list = readRecents().filter(function (r) { return r.h !== entry.h; });
            list.unshift(entry);
            localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 5)));
        } catch (e) { /* private mode: recents are a nicety */ }
    }

    function setActive(idx) {
        if (!items.length) { activeIdx = -1; return; }
        activeIdx = ((idx % items.length) + items.length) % items.length;
        items.forEach(function (it, i) {
            it.el.classList.toggle('is-active', i === activeIdx);
            it.el.setAttribute('aria-selected', i === activeIdx ? 'true' : 'false');
        });
        var el = items[activeIdx].el;
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
        if (input && items[activeIdx].el.id) input.setAttribute('aria-activedescendant', items[activeIdx].el.id);
    }

    function activate(it) {
        // Recent searches (arm136): choosing a past search
        // re-runs it in place instead of navigating.
        if (it.search != null) {
            input.value = it.search;
            input.focus();
            runSearch(it.search);
            return;
        }
        if (it.recent) saveRecent(it.recent);
        // Recent searches (arm136): a search that ended in a
        // pick was a search worth keeping. Recorded locally
        // only (site.js owns the store); never sent anywhere.
        if (it.recent && lastQuery && typeof window.ihRecentSearches === 'object' && window.ihRecentSearches) {
            window.ihRecentSearches.add(lastQuery);
        }
        // Poster morph (arm134): opening a show result names
        // its thumbnail for the cross-page transition into the
        // show page, the same arming the catalog and the rails
        // do (site.js owns the helper). Page entries have no
        // poster and skip this; anything failing here leaves
        // an ordinary navigation.
        var showMatch = /^\/show\/([^/?#]+)/.exec(it.href || '');
        if (showMatch && typeof window.ihArmPosterMorph === 'function') {
            window.ihArmPosterMorph(it.el ? it.el.querySelector('.palette-thumb img') : null, decodeURIComponent(showMatch[1]));
        }
        close();
        window.location.href = it.href;
    }

    function groupHtml(label) {
        return '<div class="palette-group" aria-hidden="true">' + escHtml(label) + '</div>';
    }

    function pageItem(page) {
        return '<div class="palette-item palette-item-page" role="option" data-href="' + escHtml(page.h) + '">' +
            '<span class="palette-page-icon"><svg class="icon" aria-hidden="true"><use href="/icons.svg#i-arrow"></use></svg></span>' +
            '<a class="palette-main" href="' + escHtml(page.h) + '" tabindex="-1"><span class="palette-title">' + escHtml(page.t) + '</span></a>' +
            '</div>';
    }

    function recentSearchItem(q) {
        return '<div class="palette-item palette-item-search" role="option" data-search="' + escHtml(q) + '">' +
            '<span class="palette-thumb palette-thumb-initials" aria-hidden="true"><svg class="icon" aria-hidden="true"><use href="/icons.svg#i-search"></use></svg></span>' +
            '<a class="palette-main" href="#" tabindex="-1"><span class="palette-title">' + escHtml(q) + '</span>' +
            '<span class="palette-meta">Recent search</span></a>' +
            '<button type="button" class="palette-recent-remove" data-remove-search="' + escHtml(q) + '" aria-label="Remove “' + escHtml(q) + '” from recent searches" tabindex="-1"><svg class="icon" aria-hidden="true"><use href="/icons.svg#i-close"></use></svg></button>' +
            '</div>';
    }

    function recentItem(r) {
        return '<div class="palette-item" role="option" data-href="' + escHtml(r.h) + '">' +
            '<span class="palette-thumb palette-thumb-initials" aria-hidden="true">' + escHtml(initials(r.t)) + '</span>' +
            '<a class="palette-main" href="' + escHtml(r.h) + '" tabindex="-1"><span class="palette-title">' + escHtml(r.t) + '</span>' +
            (r.y ? '<span class="palette-meta">' + escHtml(r.y) + '</span>' : '') + '</a>' +
            '</div>';
    }

    function showItem(item) {
        var href = item.id ? '/show/' + item.id : '/show/' + item.imdbId;
        var poster = item.poster && item.poster !== 'N/A' ? item.poster
            : (item.imdbId ? 'https://images.metahub.space/poster/medium/' + item.imdbId + '/img.jpg' : '');
        var cov = item.coverage || {};
        var meta;
        if (cov.episodesTracked > 0) {
            meta = (item.year ? item.year + ' · ' : '') + Number(cov.episodesWithSkips || 0).toLocaleString('en-US') +
                ' of ' + Number(cov.episodesTracked).toLocaleString('en-US') + ' episodes timed';
        } else {
            meta = (item.year ? item.year + ' · ' : '') + 'Not timed yet';
        }
        var thumb = poster
            ? '<span class="palette-thumb"><span class="palette-thumb-initials" aria-hidden="true">' + escHtml(initials(item.title)) + '</span>' +
              '<img src="' + escHtml(poster) + '" alt="" loading="lazy" /></span>'
            : '<span class="palette-thumb palette-thumb-initials" aria-hidden="true">' + escHtml(initials(item.title)) + '</span>';
        var action = item.imdbId
            ? '<a class="palette-action" href="/contribute.html?imdb=' + encodeURIComponent(item.imdbId) + '" tabindex="-1">Add a timing</a>'
            : '';
        return '<div class="palette-item" role="option" data-href="' + escHtml(href) + '" data-title="' + escHtml(item.title || '') + '">' +
            thumb +
            '<a class="palette-main" href="' + escHtml(href) + '" tabindex="-1"><span class="palette-title">' + escHtml(item.title || 'Untitled') + '</span>' +
            '<span class="palette-meta">' + escHtml(meta) + '</span></a>' +
            action +
            '</div>';
    }

    function collectItems() {
        items = [];
        // A poster that fails leaves the initials tile behind it,
        // the same fallback as the homepage rails. (A listener,
        // not an inline handler: the site CSP blocks those.)
        resultsEl.querySelectorAll('.palette-thumb img').forEach(function (img) {
            img.addEventListener('error', function () { img.remove(); });
        });
        resultsEl.querySelectorAll('.palette-item').forEach(function (el, i) {
            el.id = 'ih-palette-item-' + i;
            var entry = { el: el, href: el.getAttribute('data-href') };
            if (el.getAttribute('data-title')) {
                entry.recent = { t: el.getAttribute('data-title'), h: entry.href };
            }
            if (el.getAttribute('data-search') != null) {
                entry.search = el.getAttribute('data-search');
            }
            items.push(entry);
            el.addEventListener('mousemove', function () { if (activeIdx !== i) setActive(i); });
            el.addEventListener('click', function (e) {
                if (e.target.closest('.palette-action')) return; // the mini action navigates itself
                if (e.target.closest('.palette-recent-remove')) return; // the remove button handles itself
                e.preventDefault();
                activate(entry);
            });
        });
        // Recent-search removal (arm136): one tap drops the
        // entry from the local list and the home view re-renders
        // without it. The store lives in site.js; this only
        // calls it.
        resultsEl.querySelectorAll('.palette-recent-remove').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                if (typeof window.ihRecentSearches === 'object' && window.ihRecentSearches) {
                    window.ihRecentSearches.remove(btn.getAttribute('data-remove-search'));
                }
                renderHome();
            });
        });
        setActive(items.length ? 0 : -1);
    }

    function renderHome() {
        seq++;
        lastQuery = '';
        var html = '';
        // Recent searches (arm136) sit above the recent picks:
        // re-running a search is the more common errand.
        var searches = (typeof window.ihRecentSearches === 'object' && window.ihRecentSearches)
            ? window.ihRecentSearches.list() : [];
        if (searches.length) {
            html += groupHtml('Recent searches');
            html += searches.map(recentSearchItem).join('');
        }
        var recents = readRecents();
        if (recents.length) {
            html += groupHtml('Recent');
            html += recents.map(recentItem).join('');
        }
        html += groupHtml('Go to');
        html += PAGES.map(pageItem).join('');
        resultsEl.innerHTML = html;
        collectItems();
    }

    function renderResults(shows, q, failed) {
        var html = '';
        if (shows.length) {
            html += groupHtml('Shows');
            html += shows.map(showItem).join('');
        } else if (!failed) {
            html += '<div class="palette-empty">No shows match “' + escHtml(q) + '” yet. It may not be timed, or not in the catalog.</div>';
        }
        if (failed) {
            html += '<div class="palette-empty">Search did not answer just now. The pages below still work.</div>';
        }
        var ql = q.toLowerCase();
        var pages = PAGES.filter(function (p) {
            return p.t.toLowerCase().includes(ql) || p.k.split(' ').some(function (w) { return w.startsWith(ql) || ql.startsWith(w); });
        });
        if (pages.length) {
            html += groupHtml('Go to');
            html += pages.map(pageItem).join('');
        }
        resultsEl.innerHTML = html;
        collectItems();
    }

    function runSearch(q) {
        lastQuery = q;
        var mySeq = ++seq;
        fetch('/api/v1/search?q=' + encodeURIComponent(q) + '&limit=8')
            .then(function (r) { if (!r.ok) throw new Error('search ' + r.status); return r.json(); })
            .then(function (data) {
                if (mySeq !== seq || !overlay || overlay.hidden) return;
                renderResults((data && data.results) || [], q, false);
            })
            .catch(function () {
                if (mySeq !== seq || !overlay || overlay.hidden) return;
                renderResults([], q, true);
            });
    }

    function open() {
        build();
        lastFocus = document.activeElement;
        overlay.hidden = false;
        document.body.style.overflow = 'hidden';
        input.value = '';
        renderHome();
        input.focus();
        input.select();
    }

    function close() {
        if (!overlay || overlay.hidden) return;
        overlay.hidden = true;
        document.body.style.overflow = '';
        if (lastFocus && lastFocus.focus) lastFocus.focus();
    }

    window.ihOpenPalette = open;
    window.ihClosePalette = close;

    document.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-ih-palette-open]') : null;
        if (!btn) return;
        e.preventDefault();
        // From the phone drawer: close it first so the palette
        // opens over the page, not over the drawer.
        var drawer = document.getElementById('siteDrawer');
        var toggle = document.getElementById('menuToggle');
        if (drawer && toggle && !drawer.hidden && drawer.contains(btn)) toggle.click();
        open();
    });

    document.addEventListener('keydown', function (e) {
        var k = e.key ? e.key.toLowerCase() : '';
        if ((e.metaKey || e.ctrlKey) && k === 'k') {
            e.preventDefault();
            if (overlay && !overlay.hidden) close(); else open();
            return;
        }
        if (e.key === 'Escape' && overlay && !overlay.hidden) {
            close();
            return;
        }
        // "/" focuses the page's own search field (audit 4.7),
        // unless the keystroke is already going into a field or
        // the palette is the thing open.
        if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
            if (overlay && !overlay.hidden) return;
            var t = e.target;
            var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
            if (typing) return;
            var field = document.querySelector('[data-ih-search]');
            if (field) {
                e.preventDefault();
                field.focus();
                if (field.select) field.select();
            }
        }
    });
})();
