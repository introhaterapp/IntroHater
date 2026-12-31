(function () {
    'use strict';

    window.API_BASE_URL = '';

    window.esc = function (value) {
        return String(value ?? '').replace(/[&<>"']/g, function (c) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
        });
    };

    window.createSkeleton = function (type, count) {
        var html = '';
        for (var i = 0; i < (count || 1); i++) {
            html += '<div class="skeleton skeleton-' + (type || 'text') + '"></div>';
        }
        return html;
    };

    var DEBRID_PROVIDERS = {
        realdebrid: { name: 'Real-Debrid', shortName: 'RD', keyUrl: 'https://real-debrid.com/apitoken' },
        torbox: { name: 'TorBox', shortName: 'TB', keyUrl: 'https://torbox.app/settings' },
        premiumize: { name: 'Premiumize', shortName: 'PM', keyUrl: 'https://www.premiumize.me/account' },
        alldebrid: { name: 'AllDebrid', shortName: 'AD', keyUrl: 'https://alldebrid.com/apikeys/' }
    };

    function getDebridConfig() {
        var provider = localStorage.getItem('introhater_provider');
        var debridKey = localStorage.getItem('introhater_debridkey');
        var externalScraper = localStorage.getItem('introhater_external_scraper');
        var proxyUrl = localStorage.getItem('introhater_proxy_url');
        var proxyPassword = sessionStorage.getItem('introhater_proxy_password');
        if (!proxyPassword) {
            proxyPassword = localStorage.getItem('introhater_proxy_password');
            if (proxyPassword) {
                sessionStorage.setItem('introhater_proxy_password', proxyPassword);
                localStorage.removeItem('introhater_proxy_password');
            }
        }
        var secondaryProviders = [];
        try {
            var stored = localStorage.getItem('introhater_secondary_providers');
            if (stored) secondaryProviders = JSON.parse(stored);
        } catch (e) { }
        if (!debridKey) {
            var oldKey = localStorage.getItem('introhater_rdkey');
            if (oldKey) {
                provider = 'realdebrid';
                debridKey = oldKey;
                localStorage.setItem('introhater_provider', 'realdebrid');
                localStorage.setItem('introhater_debridkey', oldKey);
            }
        }
        return { provider: provider, debridKey: debridKey, secondaryProviders: secondaryProviders, externalScraper: externalScraper, proxyUrl: proxyUrl, proxyPassword: proxyPassword };
    }

    function setDebridConfig(provider, debridKey, options) {
        options = options || {};
        localStorage.setItem('introhater_provider', provider);
        localStorage.setItem('introhater_debridkey', debridKey);
        if (options.externalScraper) localStorage.setItem('introhater_external_scraper', options.externalScraper);
        else localStorage.removeItem('introhater_external_scraper');
        if (options.proxyUrl) localStorage.setItem('introhater_proxy_url', options.proxyUrl);
        else localStorage.removeItem('introhater_proxy_url');
        if (options.proxyPassword) sessionStorage.setItem('introhater_proxy_password', options.proxyPassword);
        else sessionStorage.removeItem('introhater_proxy_password');
        localStorage.removeItem('introhater_proxy_password');
        if (options.secondaryProviders && options.secondaryProviders.length > 0) {
            localStorage.setItem('introhater_secondary_providers', JSON.stringify(options.secondaryProviders));
        } else {
            localStorage.removeItem('introhater_secondary_providers');
        }
    }

    function clearDebridConfig() {
        localStorage.removeItem('introhater_provider');
        localStorage.removeItem('introhater_debridkey');
        localStorage.removeItem('introhater_external_scraper');
        localStorage.removeItem('introhater_proxy_url');
        localStorage.removeItem('introhater_proxy_password');
        sessionStorage.removeItem('introhater_proxy_password');
        localStorage.removeItem('introhater_secondary_providers');
        localStorage.removeItem('introhater_rdkey');
    }

    window.DEBRID_PROVIDERS = DEBRID_PROVIDERS;
    window.getDebridConfig = getDebridConfig;
    window.setDebridConfig = setDebridConfig;
    window.clearDebridConfig = clearDebridConfig;
})();

/* Scroll reveal: flag the document first (CSS only hides .reveal
   elements under .js-reveal, so no-JS views stay complete), then
   reveal each element as it approaches the viewport. Reduced-motion
   users get the content immediately, with no flag and no hiding. */
(function () {
    'use strict';
    function init() {
        if (!('IntersectionObserver' in window)) return;
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        var els = document.querySelectorAll('.reveal');
        if (!els.length) return;
        document.documentElement.classList.add('js-reveal');
        // arm127 (design audit section 2, Homepage): sections now
        // reveal as they approach, with a positive margin, instead
        // of waiting until they are already on screen; and a
        // safety timer settles anything still hidden shortly after
        // load, so a fast scroller or a full-page capture never
        // meets a large empty band where a section should be. The
        // motion itself is unchanged for the sections a reader
        // actually watches arrive.
        var io = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add('in');
                    io.unobserve(entry.target);
                }
            });
        }, { rootMargin: '0px 0px 20% 0px' });
        els.forEach(function (el) { io.observe(el); });
        window.setTimeout(function () {
            els.forEach(function (el) { el.classList.add('in'); });
            io.disconnect();
        }, 2800);
    }
    /* site.js loads in the head, before the body exists. */
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();

/* Recent searches (arm136): the last few show searches a
   visitor actually made, kept in this browser only
   (localStorage), shown back in the command palette and under
   the catalog search box so a returning visitor can re-run one
   with a tap. Entries are removable one by one. Nothing here
   is ever sent anywhere: the list is read and written locally
   and no fetch ever carries it. The hero search form records
   its query on submit (below); the palette and the catalog
   record through the same helper. */
(function () {
    'use strict';
    var KEY = 'ih-recent-searches-v1';
    var MAX = 6;

    function list() {
        try {
            var raw = JSON.parse(localStorage.getItem(KEY) || '[]');
            if (!Array.isArray(raw)) return [];
            return raw.filter(function (q) { return typeof q === 'string' && q.trim().length >= 2; }).slice(0, MAX);
        } catch (e) { return []; }
    }

    function save(entries) {
        try { localStorage.setItem(KEY, JSON.stringify(entries.slice(0, MAX))); } catch (e) { /* private mode: recents are a nicety */ }
    }

    function add(query) {
        var q = String(query || '').trim();
        if (q.length < 2) return;
        var entries = list().filter(function (entry) { return entry.toLowerCase() !== q.toLowerCase(); });
        entries.unshift(q);
        save(entries);
    }

    function remove(query) {
        var q = String(query || '').trim().toLowerCase();
        save(list().filter(function (entry) { return entry.toLowerCase() !== q; }));
    }

    function clear() {
        try { localStorage.removeItem(KEY); } catch (e) { /* same */ }
    }

    window.ihRecentSearches = { list: list, add: add, remove: remove, clear: clear };

    function init() {
        var form = document.querySelector('form.hero-search');
        if (!form) return;
        form.addEventListener('submit', function () {
            var input = form.querySelector('input[name="q"]');
            if (input) add(input.value);
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();

/* Native sharing (arm136): share buttons hand the page to the
   device's own share sheet where the browser offers one
   (navigator.share, mostly phones), and fall back to copying
   the link with a toast where it does not. A dismissed share
   sheet is a choice, not an error, and stays silent. No
   tracking and no network call either way. */
(function () {
    'use strict';
    window.ihShare = function (data) {
        var payload = {
            title: String((data && data.title) || document.title || 'IntroHater'),
            url: String((data && data.url) || window.location.href)
        };
        if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
            return navigator.share(payload).catch(function () { /* dismissed sheet: nothing to do */ });
        }
        function copied() {
            if (window.Toast && typeof window.Toast.success === 'function') window.Toast.success('Link copied.');
        }
        function failed() {
            if (window.Toast && typeof window.Toast.error === 'function') window.Toast.error('Copying did not work. The address bar has the link.');
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return navigator.clipboard.writeText(payload.url).then(copied, failed);
        }
        try {
            var ta = document.createElement('textarea');
            ta.value = payload.url;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            var ok = document.execCommand('copy');
            ta.remove();
            if (ok) copied(); else failed();
        } catch (e) { failed(); }
        return Promise.resolve();
    };
})();

/* Motion pass helpers (arm134), shared by the plain-script
   surfaces (the homepage rails, the palette). The Preact
   islands carry the same logic in web/src/islands/fadeImg.ts;
   the two implementations must keep the same contract:
   .ih-fade-img starts transparent over the poster's paper
   placeholder, .is-in fades it in on load, and a poster that
   is already cached gets .is-in.is-cached and shows at once. */
(function () {
    'use strict';

    window.ihFadeImg = function (img) {
        if (!img) return;
        if (img.complete && img.naturalWidth > 0) {
            img.classList.add('is-in', 'is-cached');
            return;
        }
        img.addEventListener('load', function () { img.classList.add('is-in'); });
        img.addEventListener('error', function () { img.classList.add('is-in'); });
    };

    /* Poster morph arming: name ONLY the poster that was
       clicked (duplicate posters of the same show elsewhere on
       the page stay unnamed, so transition names never clash),
       and leave the show's ID in sessionStorage for the show
       page, which names its own poster only when the note
       matches the show it renders. Where cross-page view
       transitions do not exist, both halves are inert and the
       click is an ordinary navigation. */
    window.ihArmPosterMorph = function (img, showId) {
        try {
            if (img) img.style.viewTransitionName = 'ih-poster';
            if (showId) sessionStorage.setItem('ih-vt-poster', String(showId));
        } catch (e) { /* private mode: the morph is a nicety */ }
    };
})();

/* Dialog scroll lock (arm123): while any dialog is open, the page
   behind it must not scroll. iOS Safari does not honor
   overflow: hidden on the body for touch scrolling, so the lock
   fixes the body in place at the current scroll offset (the CSS in
   global.css carries the .scroll-locked rule) and restores the
   offset when the last dialog closes. Dialogs are detected by their
   open states: a visible .modal (contribute submit, profile refine,
   the catalog quick-look), the API keys dialogs without .hidden,
   the profile login overlay shown, and the player backdrop mounted. */
(function () {
    'use strict';
    var locked = false;
    var savedY = 0;
    var queued = false;

    function anyDialogOpen() {
        var modals = document.querySelectorAll('.modal');
        for (var i = 0; i < modals.length; i++) {
            if (window.getComputedStyle(modals[i]).display !== 'none') return true;
        }
        var mc = document.getElementById('modal-container');
        if (mc && !mc.classList.contains('hidden')) return true;
        var sm = document.getElementById('success-modal');
        if (sm && !sm.classList.contains('hidden')) return true;
        var lo = document.getElementById('login-overlay');
        if (lo && lo.style.display !== 'none') return true;
        if (document.querySelector('.ihp .modalBack')) return true;
        return false;
    }

    function lock() {
        savedY = window.scrollY || document.documentElement.scrollTop || 0;
        document.body.style.top = (-savedY) + 'px';
        document.body.classList.add('scroll-locked');
        locked = true;
    }

    function unlock() {
        document.body.classList.remove('scroll-locked');
        document.body.style.top = '';
        window.scrollTo(0, savedY);
        locked = false;
    }

    function sync() {
        queued = false;
        if (!document.body) return;
        var open = anyDialogOpen();
        if (open && !locked) lock();
        else if (!open && locked) unlock();
    }

    function schedule() {
        if (queued) return;
        queued = true;
        window.requestAnimationFrame(sync);
    }

    function init() {
        if (!('MutationObserver' in window) || !document.body) return;
        var mo = new MutationObserver(schedule);
        mo.observe(document.body, {
            attributes: true, attributeFilter: ['class', 'style'],
            childList: true, subtree: true
        });
        sync();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
