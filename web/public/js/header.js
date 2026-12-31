/* Session-aware header account (arm120, round 3 audit M1).
   The header used to be byte-for-byte identical signed in and
   signed out: no sign-in link, no account presence, and sign-out
   buried inside the Profile page and the API console. This
   script probes /api/auth/session once and fills the two slots
   SiteHeader renders (the desktop nav's #headerAccount and the
   phone drawer's #drawerAccount). Until the probe resolves, the
   slots hold a neutral placeholder of the same height, so the
   header never flashes the wrong state and nothing shifts. */
(function () {
    'use strict';

    // [header-initials:start]
    // Avatar initials come from the person's name (first letters
    // of the first two words), falling back to the email's local
    // part, never to the opaque account ID.
    function ihInitials(name, email) {
        var source = String(name || '').trim();
        if (!source && email) {
            source = String(email).split('@')[0].replace(/[._-]+/g, ' ').trim();
        }
        if (!source) return '?';
        var words = source.split(/\s+/).filter(Boolean);
        if (!words.length) return '?';
        if (words.length >= 2) return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
        return words[0].slice(0, 2).toUpperCase();
    }
    // [header-initials:end]
    window.ihInitials = ihInitials;

    var slot = document.getElementById('headerAccount');
    var drawerSlot = document.getElementById('drawerAccount');
    if (!slot && !drawerSlot) return;

    function escHtml(v) {
        if (typeof window.esc === 'function') return window.esc(v);
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function noteSession(signedIn) {
        try { window.localStorage.setItem('ih-signed-in', signedIn ? '1' : '0'); } catch { /* ignore */ }
    }

    function renderSignedOut() {
        noteSession(false);
        if (slot) slot.innerHTML = '<a href="/login" data-astro-prefetch="false">Sign in</a>';
        if (drawerSlot) drawerSlot.innerHTML = '<a href="/login" data-astro-prefetch="false">Sign in</a>';
    }

    function renderSignedIn(user) {
        noteSession(true);
        var name = (user && (user.name || user.email)) || 'Account';
        var initials = ihInitials(user && user.name, user && user.email);
        if (slot) {
            slot.innerHTML =
                '<span class="account-menu-wrap">' +
                '<button type="button" class="account-chip" id="accountChip" aria-haspopup="true" aria-expanded="false">' +
                '<span class="account-avatar" aria-hidden="true">' + escHtml(initials) + '</span>' +
                '<span class="account-name">' + escHtml(name) + '</span>' +
                '</button>' +
                '<span class="account-menu" id="accountMenu">' +
                '<span class="account-menu-head"><span class="nm">' + escHtml(name) + '</span>' +
                (user && user.email && user.name ? '<br><span class="em">' + escHtml(user.email) + '</span>' : '') +
                '</span>' +
                '<a href="/profile.html">Profile</a>' +
                '<a href="/api-keys.html">API keys</a>' +
                '<a href="/logout" data-astro-prefetch="false">Sign out</a>' +
                '</span></span>';
            var chip = document.getElementById('accountChip');
            var menu = document.getElementById('accountMenu');
            var closeTimer = null;
            var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            function setOpen(open) {
                // Enter and exit share the house recipe (arm126,
                // design audit section 3): opening runs the rise
                // animation in CSS; closing plays it out before
                // the menu hides, unless reduced motion is on.
                if (open) {
                    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
                    menu.classList.remove('closing');
                    menu.classList.add('open');
                } else if (menu.classList.contains('open')) {
                    if (reduced) {
                        menu.classList.remove('open');
                    } else {
                        menu.classList.add('closing');
                        closeTimer = setTimeout(function () {
                            menu.classList.remove('open');
                            menu.classList.remove('closing');
                            closeTimer = null;
                        }, 180);
                    }
                }
                chip.setAttribute('aria-expanded', open ? 'true' : 'false');
            }
            chip.addEventListener('click', function (e) {
                e.stopPropagation();
                setOpen(!menu.classList.contains('open'));
            });
            document.addEventListener('click', function (e) {
                if (menu.classList.contains('open') && !menu.contains(e.target)) setOpen(false);
            });
            document.addEventListener('keydown', function (e) {
                if (e.key === 'Escape' && menu.classList.contains('open')) { setOpen(false); chip.focus(); }
            });
        }
        if (drawerSlot) {
            drawerSlot.innerHTML =
                '<div class="drawer-account-id"><span class="account-avatar" aria-hidden="true">' + escHtml(initials) + '</span>' +
                '<span class="account-name">' + escHtml(name) + '</span></div>' +
                '<a href="/profile.html">Profile</a>' +
                '<a href="/api-keys.html">API keys</a>' +
                '<a href="/logout" data-astro-prefetch="false">Sign out</a>';
            // These links land after nav.js bound the drawer's
            // close-on-click handlers, so bind the same behavior
            // here: following one closes the drawer behind it.
            drawerSlot.querySelectorAll('a').forEach(function (a) {
                a.addEventListener('click', function () {
                    var toggle = document.getElementById('menuToggle');
                    var drawer = document.getElementById('siteDrawer');
                    if (toggle && drawer && !drawer.hidden) toggle.click();
                });
            });
        }
    }

    fetch('/api/auth/session')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (s) {
            if (s && s.authenticated && s.user) renderSignedIn(s.user);
            else renderSignedOut();
        })
        .catch(function () { renderSignedOut(); });
})();
